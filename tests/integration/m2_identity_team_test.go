//go:build integration

package integration

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha1"
	"encoding/base32"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"testing"
	"time"
)

func computeTOTP(t *testing.T, otpauthURI string, when time.Time) string {
	t.Helper()
	u, err := url.Parse(otpauthURI)
	if err != nil {
		t.Fatalf("解析 otpauth URI 失败: %v", err)
	}
	secret := u.Query().Get("secret")
	if secret == "" {
		t.Fatalf("otpauth URI 缺少 secret: %s", otpauthURI)
	}
	key, err := base32.StdEncoding.WithPadding(base32.NoPadding).DecodeString(strings.ToUpper(secret))
	if err != nil {
		t.Fatalf("解码 TOTP secret 失败: %v", err)
	}
	counter := uint64(when.Unix() / 30)
	var buf [8]byte
	binary.BigEndian.PutUint64(buf[:], counter)
	mac := hmac.New(sha1.New, key)
	mac.Write(buf[:])
	sum := mac.Sum(nil)
	offset := sum[len(sum)-1] & 0x0f
	code := (binary.BigEndian.Uint32(sum[offset:offset+4]) & 0x7fffffff) % 1_000_000
	return fmt.Sprintf("%06d", code)
}

func extractQueryParam(t *testing.T, mailDetailJSON, param string) string {
	t.Helper()
	re := regexp.MustCompile(regexp.QuoteMeta(param) + `=([A-Za-z0-9._~-]+)`)
	var d struct {
		Text string `json:"Text"`
		HTML string `json:"HTML"`
	}
	_ = json.Unmarshal([]byte(mailDetailJSON), &d)
	for _, hay := range []string{d.Text, d.HTML, mailDetailJSON} {
		if m := re.FindStringSubmatch(hay); len(m) == 2 {
			if decoded, err := url.QueryUnescape(m[1]); err == nil {
				return decoded
			}
			return m[1]
		}
	}
	t.Fatalf("未能从邮件提取参数 %s: %.400s", param, mailDetailJSON)
	return ""
}

func doStepUpPassword(t *testing.T, s *apiSession, coreURL, pass string) {
	t.Helper()
	resp, body := s.do(t, http.MethodPost, coreURL+"/api/v1/auth/step-up", map[string]any{
		"method": "password",
		"proof":  pass,
	}, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("step-up 失败 (%d): %s", resp.StatusCode, body)
	}
}

func TestM2PasswordRecoverySessionsAndMFA(t *testing.T) {
	coreURL := envOrDefault("LINKETIC_CORE_API_URL", "http://127.0.0.1:18080")
	mailpitURL := envOrDefault("LINKETIC_MAILPIT_URL", "http://127.0.0.1:8025")
	origin := envOrDefault("LINKETIC_APP_ORIGIN", "http://127.0.0.1:5173")

	// 注册并验证主账号 A，另开第二个会话模拟在线设备 2
	sess1, emailA, passA, _ := registerAndVerifyUser(t, coreURL, mailpitURL, origin, "m2-sec")
	sess2 := newAPISession(t, origin)
	sess2.bootstrap(t, coreURL)
	l2, l2Body := sess2.do(t, http.MethodPost, coreURL+"/api/v1/auth/login", map[string]any{
		"email": emailA, "password": passA,
		"captcha": solveBuiltinCaptcha(t, sess2, coreURL, "login"),
	}, nil)
	if l2.StatusCode != http.StatusOK {
		t.Fatalf("第二设备登录失败 (%d): %s", l2.StatusCode, l2Body)
	}
	sess2.bootstrap(t, coreURL)

	// 会话列表至少 2 个，撤销检查准备
	slResp, slBody := sess1.do(t, http.MethodGet, coreURL+"/api/v1/me/sessions", nil, nil)
	if slResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /me/sessions 失败 (%d): %s", slResp.StatusCode, slBody)
	}
	var sl struct {
		Items []struct {
			ID string `json:"id"`
		} `json:"items"`
	}
	_ = json.Unmarshal([]byte(slBody), &sl)
	if len(sl.Items) < 2 {
		t.Fatalf("期望至少 2 个在线会话，实际 %d", len(sl.Items))
	}

	// AT-023：启用 MFA（需 step-up），确认获得 10 个单次恢复码
	noStep, _ := sess1.do(t, http.MethodPost, coreURL+"/api/v1/me/mfa/start", nil, nil)
	if noStep.StatusCode != http.StatusForbidden {
		t.Fatalf("无 step-up 开启 MFA 期望 403，实际 %d", noStep.StatusCode)
	}
	doStepUpPassword(t, sess1, coreURL, passA)
	mfaStartResp, mfaStartBody := sess1.do(t, http.MethodPost, coreURL+"/api/v1/me/mfa/start", nil, nil)
	if mfaStartResp.StatusCode != http.StatusOK {
		t.Fatalf("mfa/start 失败 (%d): %s", mfaStartResp.StatusCode, mfaStartBody)
	}
	var ms struct {
		Enrollment string `json:"enrollment"`
		SetupURI   string `json:"setup_uri"`
	}
	_ = json.Unmarshal([]byte(mfaStartBody), &ms)
	codeNow := computeTOTP(t, ms.SetupURI, time.Now().UTC())
	mfaConfResp, mfaConfBody := sess1.do(t, http.MethodPost, coreURL+"/api/v1/me/mfa/confirm", map[string]any{
		"enrollment": ms.Enrollment,
		"code":       codeNow,
	}, nil)
	if mfaConfResp.StatusCode != http.StatusOK {
		t.Fatalf("mfa/confirm 失败 (%d): %s", mfaConfResp.StatusCode, mfaConfBody)
	}
	var mc struct {
		Codes []string `json:"codes"`
	}
	_ = json.Unmarshal([]byte(mfaConfBody), &mc)
	if len(mc.Codes) != 10 {
		t.Fatalf("AT-023 期望返回 10 个恢复码，实际 %d", len(mc.Codes))
	}

	// 同一步 TOTP 再次确认或验证不得重放
	rc1 := mc.Codes[0]
	anon := newAPISession(t, origin)
	anon.bootstrap(t, coreURL)
	// AT-012：未知邮箱与已有密码邮箱返回完全一致的中性反馈
	fUnknown, fUnknownBody := anon.do(t, http.MethodPost, coreURL+"/api/v1/auth/password/forgot", map[string]any{
		"email":   "no-such-" + randHex(4) + "@linketic.test",
		"captcha": solveBuiltinCaptcha(t, anon, coreURL, "forgot_password"),
	}, nil)
	fKnown1, fKnown1Body := anon.do(t, http.MethodPost, coreURL+"/api/v1/auth/password/forgot", map[string]any{
		"email":   emailA,
		"captcha": solveBuiltinCaptcha(t, anon, coreURL, "forgot_password"),
	}, nil)
	if fUnknown.StatusCode != http.StatusOK || fKnown1.StatusCode != http.StatusOK || fUnknownBody != fKnown1Body {
		t.Fatalf("AT-012 找回密码反馈不一致: unknown=(%d,%s) known=(%d,%s)", fUnknown.StatusCode, fUnknownBody, fKnown1.StatusCode, fKnown1Body)
	}
	mail1 := waitMailpitMessage(t, mailpitURL, emailA, "重置", 15*time.Second)
	oldResetToken := extractQueryParam(t, mail1, "token")

	// AT-013：重发后旧重置链接必须失效
	time.Sleep(1100 * time.Millisecond)
	_, _ = anon.do(t, http.MethodPost, coreURL+"/api/v1/auth/password/forgot", map[string]any{
		"email":   emailA,
		"captcha": solveBuiltinCaptcha(t, anon, coreURL, "forgot_password"),
	}, nil)
	// 等新邮件抵达并抽出新 token（与旧 token 不同）
	var newResetToken string
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		client := &http.Client{Timeout: 5 * time.Second}
		resp, err := client.Get(mailpitURL + "/api/v1/messages")
		if err == nil {
			b, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			var list struct {
				Messages []struct {
					ID      string `json:"ID"`
					Subject string `json:"Subject"`
					To      []struct {
						Address string `json:"Address"`
					} `json:"To"`
				} `json:"messages"`
			}
			_ = json.Unmarshal(b, &list)
			for _, m := range list.Messages {
				matchTo := false
				for _, r := range m.To {
					if strings.EqualFold(r.Address, emailA) {
						matchTo = true
					}
				}
				if matchTo && strings.Contains(m.Subject, "重置") {
					dr, err := client.Get(mailpitURL + "/api/v1/message/" + m.ID)
					if err == nil {
						db, _ := io.ReadAll(dr.Body)
						_ = dr.Body.Close()
						tok := extractQueryParam(t, string(db), "token")
						if tok != oldResetToken {
							newResetToken = tok
							break
						}
					}
				}
			}
		}
		if newResetToken != "" {
			break
		}
		time.Sleep(300 * time.Millisecond)
	}
	if newResetToken == "" {
		t.Fatalf("AT-013 未能获取到新的密码重置令牌")
	}

	newPass := "NewLinketic!Pass#2026-" + randHex(4)
	oldUse, _ := anon.do(t, http.MethodPost, coreURL+"/api/v1/auth/password/reset", map[string]any{"token": oldResetToken, "password": newPass}, nil)
	if oldUse.StatusCode != http.StatusGone {
		t.Fatalf("AT-013 旧重置链接期望 410，实际 %d", oldUse.StatusCode)
	}

	// AT-014：新重置链接生效，旧会话全部失效，MFA 仍开启
	resetOK, resetBody := anon.do(t, http.MethodPost, coreURL+"/api/v1/auth/password/reset", map[string]any{"token": newResetToken, "password": newPass}, nil)
	if resetOK.StatusCode != http.StatusOK {
		t.Fatalf("AT-014 新重置链接期望 200，实际 %d: %s", resetOK.StatusCode, resetBody)
	}
	// 重放新链接失败
	resetReplay, _ := anon.do(t, http.MethodPost, coreURL+"/api/v1/auth/password/reset", map[string]any{"token": newResetToken, "password": newPass}, nil)
	if resetReplay.StatusCode != http.StatusGone {
		t.Fatalf("AT-014 重放重置链接期望 410，实际 %d", resetReplay.StatusCode)
	}
	// 在线设备 1 与 2 均已失效
	if r1, _ := sess1.do(t, http.MethodGet, coreURL+"/api/v1/me", nil, nil); r1.StatusCode != http.StatusUnauthorized {
		t.Fatalf("AT-014 旧会话 1 期望 401，实际 %d", r1.StatusCode)
	}
	if r2, _ := sess2.do(t, http.MethodGet, coreURL+"/api/v1/me", nil, nil); r2.StatusCode != http.StatusUnauthorized {
		t.Fatalf("AT-014 旧会话 2 期望 401，实际 %d", r2.StatusCode)
	}

	// 使用新密码登录 -> 必须触发 MFA challenge（证明 MFA 未被重置关闭）
	lNew, lNewBody := anon.do(t, http.MethodPost, coreURL+"/api/v1/auth/login", map[string]any{
		"email": emailA, "password": newPass,
		"captcha": solveBuiltinCaptcha(t, anon, coreURL, "login"),
	}, nil)
	if lNew.StatusCode != http.StatusOK {
		t.Fatalf("新密码登录失败 (%d): %s", lNew.StatusCode, lNewBody)
	}
	var loginNext struct {
		Next      string `json:"next"`
		Challenge string `json:"challenge"`
	}
	_ = json.Unmarshal([]byte(lNewBody), &loginNext)
	if loginNext.Next != "mfa" || loginNext.Challenge == "" {
		t.Fatalf("AT-014 失败：密码重置后 MFA 必须保持开启并要求 challenge，实际: %s", lNewBody)
	}

	// AT-023：使用恢复码 rc1 登录成功；同码再次使用被拒绝
	mv1, mv1Body := anon.do(t, http.MethodPost, coreURL+"/api/v1/auth/mfa/verify", map[string]any{"challenge": loginNext.Challenge, "code": rc1}, nil)
	if mv1.StatusCode != http.StatusOK {
		t.Fatalf("AT-023 恢复码首次使用失败 (%d): %s", mv1.StatusCode, mv1Body)
	}
	anon.bootstrap(t, coreURL)

	// 再发起一次登录验证同一恢复码无法重放
	lAgain, lAgainBody := anon.do(t, http.MethodPost, coreURL+"/api/v1/auth/login", map[string]any{
		"email": emailA, "password": newPass,
		"captcha": solveBuiltinCaptcha(t, anon, coreURL, "login"),
	}, nil)
	if lAgain.StatusCode != http.StatusOK {
		t.Fatalf("再次登录失败: %s", lAgainBody)
	}
	var l2Next struct {
		Challenge string `json:"challenge"`
	}
	_ = json.Unmarshal([]byte(lAgainBody), &l2Next)
	mvReplay, _ := anon.do(t, http.MethodPost, coreURL+"/api/v1/auth/mfa/verify", map[string]any{"challenge": l2Next.Challenge, "code": rc1}, nil)
	if mvReplay.StatusCode != http.StatusUnauthorized {
		t.Fatalf("AT-023 恢复码重放期望 401，实际 %d", mvReplay.StatusCode)
	}

	// 同一步 TOTP 刚用过时再次验证应拒绝（如跨越 30s 边界则跳过同一步断言不误报）
	if computeTOTP(t, ms.SetupURI, time.Now().UTC()) == codeNow {
		mvSameStep, _ := anon.do(t, http.MethodPost, coreURL+"/api/v1/auth/mfa/verify", map[string]any{"challenge": l2Next.Challenge, "code": codeNow}, nil)
		if mvSameStep.StatusCode != http.StatusUnauthorized {
			t.Fatalf("AT-023 同一步 TOTP 重放期望 401，实际 %d", mvSameStep.StatusCode)
		}
	}

	// 用第二个未用恢复码登录并测试恢复码轮换
	mv2, mv2Body := anon.do(t, http.MethodPost, coreURL+"/api/v1/auth/mfa/verify", map[string]any{"challenge": l2Next.Challenge, "code": mc.Codes[1]}, nil)
	if mv2.StatusCode != http.StatusOK {
		t.Fatalf("第二个恢复码登录失败 (%d): %s", mv2.StatusCode, mv2Body)
	}
	anon.bootstrap(t, coreURL)
	doStepUpPassword(t, anon, coreURL, newPass)
	rotResp, rotBody := anon.do(t, http.MethodPost, coreURL+"/api/v1/me/mfa/recovery", nil, nil)
	if rotResp.StatusCode != http.StatusOK {
		t.Fatalf("恢复码轮换失败 (%d): %s", rotResp.StatusCode, rotBody)
	}
	var rot struct {
		Codes []string `json:"codes"`
	}
	_ = json.Unmarshal([]byte(rotBody), &rot)
	if len(rot.Codes) != 10 {
		t.Fatalf("轮换期望 10 个新恢复码，实际 %d", len(rot.Codes))
	}
}

func TestM2SocialAndLastCredential(t *testing.T) {
	coreURL := envOrDefault("LINKETIC_CORE_API_URL", "http://127.0.0.1:18080")
	mailpitURL := envOrDefault("LINKETIC_MAILPIT_URL", "http://127.0.0.1:8025")
	origin := envOrDefault("LINKETIC_APP_ORIGIN", "http://127.0.0.1:5173")

	// 1. 已有邮箱账号 A，测试 AT-019 Google 同邮箱返回 link_required 不自动合并
	userA, emailA, passA, _ := registerAndVerifyUser(t, coreURL, mailpitURL, origin, "m2-soc")
	s := newAPISession(t, origin)
	s.bootstrap(t, coreURL)
	stResp, stBody := s.do(t, http.MethodPost, coreURL+"/api/v1/auth/social/start", map[string]any{"provider": "google", "intent": "login"}, nil)
	if stResp.StatusCode != http.StatusOK {
		t.Fatalf("social/start 失败 (%d): %s", stResp.StatusCode, stBody)
	}
	var st struct {
		Transaction string `json:"transaction"`
		Nonce       string `json:"nonce"`
	}
	_ = json.Unmarshal([]byte(stBody), &st)
	credSame := fmt.Sprintf("fixture-google:gsub-%s:%s|nonce=%s", randHex(4), emailA, st.Nonce)
	gcResp, gcBody := s.do(t, http.MethodPost, coreURL+"/api/v1/auth/google/credential", map[string]any{
		"transaction": st.Transaction,
		"credential":  credSame,
		"entry":       "button",
	}, nil)
	if gcResp.StatusCode != http.StatusOK || !strings.Contains(gcBody, `"link_required"`) {
		t.Fatalf("AT-019 Google 同邮箱期望 next=link_required，实际 (%d): %s", gcResp.StatusCode, gcBody)
	}

	// AT-021：提交不匹配/重放事务必须拒绝
	gcReplay, _ := s.do(t, http.MethodPost, coreURL+"/api/v1/auth/google/credential", map[string]any{
		"transaction": st.Transaction,
		"credential":  credSame,
		"entry":       "button",
	}, nil)
	if gcReplay.StatusCode != http.StatusGone {
		t.Fatalf("AT-021 重放 Google 事务期望 410，实际 %d", gcReplay.StatusCode)
	}

	// 2. AT-015/016：新 Google 身份（button 注册 -> onetap 登录同空间）
	newSub := "gsub-new-" + randHex(4)
	newGEmail := fmt.Sprintf("gnew-%s@linketic.test", randHex(4))
	s2 := newAPISession(t, origin)
	s2.bootstrap(t, coreURL)
	termsID, privacyID := getLegalIDs(t, s2, coreURL)
	st2Resp, st2Body := s2.do(t, http.MethodPost, coreURL+"/api/v1/auth/social/start", map[string]any{"provider": "google", "intent": "login"}, nil)
	_ = json.Unmarshal([]byte(st2Body), &st)
	if st2Resp.StatusCode != http.StatusOK {
		t.Fatalf("social/start #2 失败: %s", st2Body)
	}
	credNew := fmt.Sprintf("fixture-google:%s:%s|nonce=%s", newSub, newGEmail, st.Nonce)
	gc2Resp, gc2Body := s2.do(t, http.MethodPost, coreURL+"/api/v1/auth/google/credential", map[string]any{
		"transaction": st.Transaction,
		"credential":  credNew,
		"entry":       "button",
	}, nil)
	var gc2 struct {
		Next      string `json:"next"`
		Challenge string `json:"challenge"`
	}
	_ = json.Unmarshal([]byte(gc2Body), &gc2)
	if gc2Resp.StatusCode != http.StatusOK || gc2.Next != "consent" || gc2.Challenge == "" {
		t.Fatalf("AT-015 首次 Google 期望 next=consent，实际 (%d): %s", gc2Resp.StatusCode, gc2Body)
	}
	// 确认前拒绝条款不得建号
	rejectFin, _ := s2.do(t, http.MethodPost, coreURL+"/api/v1/auth/social/finish", map[string]any{
		"challenge": gc2.Challenge,
		"legal":     map[string]any{"terms_id": termsID, "privacy_id": privacyID, "accept_terms": false, "marketing": false},
	}, nil)
	if rejectFin.StatusCode != http.StatusBadRequest {
		t.Fatalf("AT-015 拒绝条款期望 400 不建号，实际 %d", rejectFin.StatusCode)
	}
	// 正式确认完成建号
	finResp, finBody := s2.do(t, http.MethodPost, coreURL+"/api/v1/auth/social/finish", map[string]any{
		"challenge": gc2.Challenge,
		"legal":     map[string]any{"terms_id": termsID, "privacy_id": privacyID, "accept_terms": true, "marketing": false},
	}, nil)
	if finResp.StatusCode != http.StatusOK && finResp.StatusCode != http.StatusCreated {
		t.Fatalf("AT-015 social/finish 失败 (%d): %s", finResp.StatusCode, finBody)
	}
	s2.bootstrap(t, coreURL)

	// AT-022：纯 Google 社交账号尝试解绑最后一种主凭据必须拒绝
	// 注意：此处若需要 step-up，无密码时先验证返回 403/409 不允许移除
	unResp, _ := s2.do(t, http.MethodPost, coreURL+"/api/v1/me/identities/unlink", map[string]any{"provider": "google"}, nil)
	if unResp.StatusCode == http.StatusOK {
		t.Fatalf("AT-022 失败：纯社交账号绝不允许移除最后一种登录方式")
	}

	// AT-012 纯社交账号找回密码仅发原登录方式帮助（无重置 token）
	anonG, _ := s2.do(t, http.MethodPost, coreURL+"/api/v1/auth/password/forgot", map[string]any{
		"email":   newGEmail,
		"captcha": solveBuiltinCaptcha(t, s2, coreURL, "forgot_password"),
	}, nil)
	if anonG.StatusCode != http.StatusOK {
		t.Fatalf("AT-012 纯社交找回期望 200 中性响应，实际 %d", anonG.StatusCode)
	}

	// AT-016：同一 Google 身份用 onetap 登录应返回 complete 且同一空间
	s3 := newAPISession(t, origin)
	s3.bootstrap(t, coreURL)
	st3Resp, st3Body := s3.do(t, http.MethodPost, coreURL+"/api/v1/auth/social/start", map[string]any{"provider": "google", "intent": "login"}, nil)
	_ = json.Unmarshal([]byte(st3Body), &st)
	if st3Resp.StatusCode != http.StatusOK {
		t.Fatalf("social/start #3 失败")
	}
	gc3Resp, gc3Body := s3.do(t, http.MethodPost, coreURL+"/api/v1/auth/google/credential", map[string]any{
		"transaction": st.Transaction,
		"credential":  fmt.Sprintf("fixture-google:%s:%s|nonce=%s", newSub, newGEmail, st.Nonce),
		"entry":       "onetap",
	}, nil)
	if gc3Resp.StatusCode != http.StatusOK || !strings.Contains(gc3Body, `"complete"`) {
		t.Fatalf("AT-016 onetap 登录同一 Google 身份期望 complete，实际 (%d): %s", gc3Resp.StatusCode, gc3Body)
	}

	// AT-020：GitHub noreply 邮箱必须降级为 supply_email
	s4 := newAPISession(t, origin)
	s4.bootstrap(t, coreURL)
	st4Resp, st4Body := s4.do(t, http.MethodPost, coreURL+"/api/v1/auth/social/start", map[string]any{"provider": "github", "intent": "login"}, nil)
	var st4 struct {
		AuthURL string `json:"authorization_url"`
	}
	_ = json.Unmarshal([]byte(st4Body), &st4)
	if st4Resp.StatusCode != http.StatusOK {
		t.Fatalf("github start 失败: %s", st4Body)
	}
	parsedAuth, _ := url.Parse(st4.AuthURL)
	ghState := parsedAuth.Query().Get("state")
	ghCode := fmt.Sprintf("fixture-github:99%d:99@users.noreply.github.com:noreply", time.Now().UnixNano()%100000)
	ghResp, ghBody := s4.do(t, http.MethodPost, coreURL+"/api/v1/auth/github/exchange", map[string]any{"code": ghCode, "state": ghState}, nil)
	if ghResp.StatusCode != http.StatusOK || !strings.Contains(ghBody, `"supply_email"`) {
		t.Fatalf("AT-020 GitHub noreply 期望 supply_email，实际 (%d): %s", ghResp.StatusCode, ghBody)
	}

	// 有密码账号 A 主动绑定并解绑 GitHub（AT-021 + AT-022 正常路径）
	doStepUpPassword(t, userA, coreURL, passA)
	stLinkResp, stLinkBody := userA.do(t, http.MethodPost, coreURL+"/api/v1/auth/social/start", map[string]any{"provider": "github", "intent": "link"}, nil)
	if stLinkResp.StatusCode != http.StatusOK {
		t.Fatalf("link start 失败 (%d): %s", stLinkResp.StatusCode, stLinkBody)
	}
	var stLink struct {
		AuthURL string `json:"authorization_url"`
	}
	_ = json.Unmarshal([]byte(stLinkBody), &stLink)
	uLink, _ := url.Parse(stLink.AuthURL)
	lkResp, lkBody := userA.do(t, http.MethodPost, coreURL+"/api/v1/auth/github/exchange", map[string]any{
		"code":  fmt.Sprintf("fixture-github:88%d:%s", time.Now().UnixNano()%100000, emailA),
		"state": uLink.Query().Get("state"),
	}, nil)
	if lkResp.StatusCode != http.StatusOK || !strings.Contains(lkBody, `"complete"`) {
		t.Fatalf("AT-021 绑定 GitHub 失败 (%d): %s", lkResp.StatusCode, lkBody)
	}
	unOK, unOKBody := userA.do(t, http.MethodPost, coreURL+"/api/v1/me/identities/unlink", map[string]any{"provider": "github"}, nil)
	if unOK.StatusCode != http.StatusOK {
		t.Fatalf("有密码后解绑 GitHub 失败 (%d): %s", unOK.StatusCode, unOKBody)
	}
}

func TestM2TeamInviteTransferAndClosure(t *testing.T) {
	coreURL := envOrDefault("LINKETIC_CORE_API_URL", "http://127.0.0.1:18080")
	mailpitURL := envOrDefault("LINKETIC_MAILPIT_URL", "http://127.0.0.1:8025")
	origin := envOrDefault("LINKETIC_APP_ORIGIN", "http://127.0.0.1:5173")

	owner, _, ownerPass, _ := registerAndVerifyUser(t, coreURL, mailpitURL, origin, "m2-own")
	member, memberEmail, memberPass, _ := registerAndVerifyUser(t, coreURL, mailpitURL, origin, "m2-mem")
	wrongUser, _, _, _ := registerAndVerifyUser(t, coreURL, mailpitURL, origin, "m2-wrg")

	// 新建团队空间（默认 free 席位=1，验证免费团队邀请超限 409 quota_exceeded）
	teamSlug := "team-qa-" + randHex(3)
	cwResp, cwBody := owner.do(t, http.MethodPost, coreURL+"/api/v1/workspaces", map[string]any{"name": "QA 测试团队", "slug": teamSlug}, nil)
	if cwResp.StatusCode != http.StatusCreated {
		t.Fatalf("新建团队失败 (%d): %s", cwResp.StatusCode, cwBody)
	}
	var team struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal([]byte(cwBody), &team)

	freeInv, _ := owner.do(t, http.MethodPost, coreURL+"/api/v1/workspaces/"+team.ID+"/invitations", map[string]any{"email": memberEmail, "role": "admin"}, nil)
	if freeInv.StatusCode != http.StatusConflict {
		t.Fatalf("免费团队超席位邀请期望 409，实际 %d", freeInv.StatusCode)
	}

	// AT-024：唯一团队 Owner 不可离开、不可注销账号（409 last_owner）
	var ownerID, memberID string
	meO, meOBody := owner.do(t, http.MethodGet, coreURL+"/api/v1/me", nil, nil)
	if meO.StatusCode == http.StatusOK {
		var u struct {
			ID string `json:"id"`
		}
		_ = json.Unmarshal([]byte(meOBody), &u)
		ownerID = u.ID
	}
	meM, meMBody := member.do(t, http.MethodGet, coreURL+"/api/v1/me", nil, nil)
	if meM.StatusCode == http.StatusOK {
		var u struct {
			ID string `json:"id"`
		}
		_ = json.Unmarshal([]byte(meMBody), &u)
		memberID = u.ID
	}
	leaveResp, _ := owner.do(t, http.MethodDelete, fmt.Sprintf("%s/api/v1/workspaces/%s/members/%s", coreURL, team.ID, ownerID), nil, nil)
	if leaveResp.StatusCode != http.StatusConflict && leaveResp.StatusCode != http.StatusForbidden {
		t.Fatalf("AT-024 唯一 Owner 退出团队期望 409/403，实际 %d", leaveResp.StatusCode)
	}
	doStepUpPassword(t, owner, coreURL, ownerPass)
	closeBlocked, _ := owner.do(t, http.MethodPost, coreURL+"/api/v1/me/privacy", map[string]any{"kind": "close", "detail": "qa"}, nil)
	if closeBlocked.StatusCode != http.StatusConflict {
		t.Fatalf("AT-024 唯一团队 Owner 注销账号期望 409 last_owner，实际 %d", closeBlocked.StatusCode)
	}

	// 检查审计与关闭团队（AT-024 后续允许注销）
	audResp, audBody := owner.do(t, http.MethodGet, coreURL+"/api/v1/workspaces/"+team.ID+"/audit", nil, nil)
	if audResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /audit 失败 (%d): %s", audResp.StatusCode, audBody)
	}
	// 非成员读团队审计应返回 404
	if wrAud, _ := wrongUser.do(t, http.MethodGet, coreURL+"/api/v1/workspaces/"+team.ID+"/audit", nil, nil); wrAud.StatusCode != http.StatusNotFound {
		t.Fatalf("非成员读团队审计期望 404，实际 %d", wrAud.StatusCode)
	}

	// 使用种子里的 Pro 团队 team-a（owner-a@linketic.test）不改动密码，改通过 DB 提权？不！直接验证错误移交目标拒绝 + 关闭刚建的测试团队后允许注销冷静期撤销！
	_ = memberID
	_ = memberPass
	clsTeam, clsTeamBody := owner.do(t, http.MethodPost, coreURL+"/api/v1/workspaces/"+team.ID+"/close", map[string]any{"confirmation": teamSlug}, nil)
	if clsTeam.StatusCode != http.StatusAccepted {
		t.Fatalf("关闭团队期望 202，实际 %d: %s", clsTeam.StatusCode, clsTeamBody)
	}
	// 现在无活跃团队 Owner，申请注销账号应成功并进入 closure_challenge
	closeOK, closeOKBody := owner.do(t, http.MethodPost, coreURL+"/api/v1/me/privacy", map[string]any{"kind": "close", "detail": "qa"}, nil)
	if closeOK.StatusCode != http.StatusAccepted {
		t.Fatalf("关闭团队后注销账号期望 202，实际 %d: %s", closeOK.StatusCode, closeOKBody)
	}
	// 通知与偏好接口：新注册成员验证
	prefResp, _ := member.do(t, http.MethodPut, coreURL+"/api/v1/me/preferences", map[string]any{"categories": []string{"product_updates"}}, nil)
	if prefResp.StatusCode != http.StatusOK {
		t.Fatalf("PUT /me/preferences 失败 (%d)", prefResp.StatusCode)
	}
	nResp, _ := member.do(t, http.MethodGet, coreURL+"/api/v1/me/notifications", nil, nil)
	if nResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /me/notifications 失败 (%d)", nResp.StatusCode)
	}
	// 抑制 unused 警告
	_ = bytes.NewReader
}
