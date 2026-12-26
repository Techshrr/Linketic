//go:build integration

package integration

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"
)

type apiSession struct {
	client *http.Client
	origin string
	csrf   string
}

func newAPISession(t *testing.T, origin string) *apiSession {
	t.Helper()
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatalf("创建 CookieJar 失败: %v", err)
	}
	return &apiSession{
		client: &http.Client{
			Jar:     jar,
			Timeout: 10 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
		origin: origin,
	}
}

func (s *apiSession) bootstrap(t *testing.T, baseURL string) {
	t.Helper()
	resp, body := s.do(t, http.MethodGet, baseURL+"/api/v1/auth/bootstrap", nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("bootstrap 期望 200，实际 %d: %s", resp.StatusCode, body)
	}
	var out struct {
		CSRF string `json:"csrf"`
	}
	if err := json.Unmarshal([]byte(body), &out); err != nil || out.CSRF == "" {
		t.Fatalf("bootstrap 响应缺少 csrf: %v body=%s", err, body)
	}
	s.csrf = out.CSRF
}

func randHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func (s *apiSession) do(t *testing.T, method, rawURL string, payload any, extraHeaders map[string]string) (*http.Response, string) {
	t.Helper()
	var bodyReader io.Reader
	if payload != nil {
		raw, err := json.Marshal(payload)
		if err != nil {
			t.Fatalf("序列化请求体失败: %v", err)
		}
		bodyReader = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, rawURL, bodyReader)
	if err != nil {
		t.Fatalf("构造请求失败: %v", err)
	}
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if s.origin != "" {
		req.Header.Set("Origin", s.origin)
	}
	if method != http.MethodGet && method != http.MethodHead {
		if s.csrf != "" {
			req.Header.Set("X-CSRF-Token", s.csrf)
		}
		if _, ok := extraHeaders["Idempotency-Key"]; !ok {
			req.Header.Set("Idempotency-Key", "qa-"+randHex(12))
		}
	}
	for k, v := range extraHeaders {
		req.Header.Set(k, v)
	}
	resp, err := s.client.Do(req)
	if err != nil {
		t.Fatalf("请求失败 %s %s: %v", method, rawURL, err)
	}
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
	_ = resp.Body.Close()
	return resp, string(b)
}

func waitMailpitMessage(t *testing.T, mailpitURL, toEmail, subjectContains string, timeout time.Duration) string {
	t.Helper()
	client := &http.Client{Timeout: 5 * time.Second}
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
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
			if json.Unmarshal(b, &list) == nil {
				for _, m := range list.Messages {
					matchedTo := false
					for _, r := range m.To {
						if strings.EqualFold(r.Address, toEmail) {
							matchedTo = true
							break
						}
					}
					if matchedTo && strings.Contains(m.Subject, subjectContains) {
						detailResp, err := client.Get(mailpitURL + "/api/v1/message/" + m.ID)
						if err == nil {
							db, _ := io.ReadAll(detailResp.Body)
							_ = detailResp.Body.Close()
							return string(db)
						}
					}
				}
			}
		}
		time.Sleep(300 * time.Millisecond)
	}
	t.Fatalf("等待 Mailpit 邮件超时: to=%s subject=%q", toEmail, subjectContains)
	return ""
}

func countMailpitMessages(t *testing.T, mailpitURL, toEmail, subjectContains string) int {
	t.Helper()
	client := &http.Client{Timeout: 5 * time.Second}
	resp, err := client.Get(mailpitURL + "/api/v1/messages")
	if err != nil {
		t.Fatalf("请求 Mailpit 失败: %v", err)
	}
	b, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	var list struct {
		Messages []struct {
			Subject string `json:"Subject"`
			To      []struct {
				Address string `json:"Address"`
			} `json:"To"`
		} `json:"messages"`
	}
	_ = json.Unmarshal(b, &list)
	count := 0
	for _, m := range list.Messages {
		for _, r := range m.To {
			if strings.EqualFold(r.Address, toEmail) && strings.Contains(m.Subject, subjectContains) {
				count++
			}
		}
	}
	return count
}

var verifyTokenRe = regexp.MustCompile(`token=([A-Za-z0-9._~-]+)`)
var svgCaptchaCharRe = regexp.MustCompile(`>([A-Z0-9])</text>`)

// solveBuiltinCaptcha 调用真实人机验证挑战端点并解析内置 SVG 图形验证码（仅限测试 helper，零业务后门）。
func solveBuiltinCaptcha(t *testing.T, s *apiSession, coreURL, scene string) map[string]any {
	t.Helper()
	resp, body := s.do(t, http.MethodPost, coreURL+"/api/v1/auth/captcha/challenge", map[string]any{"scene": scene}, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("获取图形验证码挑战失败 (%d): %s", resp.StatusCode, body)
	}
	var out struct {
		ChallengeID string `json:"challenge_id"`
		SVGDataURI  string `json:"svg_data_uri"`
	}
	if err := json.Unmarshal([]byte(body), &out); err != nil || out.ChallengeID == "" {
		t.Fatalf("解析验证码挑战失败: %v body=%s", err, body)
	}
	rawB64 := strings.TrimPrefix(out.SVGDataURI, "data:image/svg+xml;base64,")
	svgBytes, err := base64.StdEncoding.DecodeString(rawB64)
	if err != nil {
		t.Fatalf("解码 SVG 验证码失败: %v", err)
	}
	matches := svgCaptchaCharRe.FindAllStringSubmatch(string(svgBytes), -1)
	if len(matches) != 4 {
		t.Fatalf("解析 SVG 验证码字符数异常: %d svg=%s", len(matches), string(svgBytes))
	}
	var code strings.Builder
	for _, m := range matches {
		code.WriteString(m[1])
	}
	return map[string]any{
		"provider":     "builtin",
		"challenge_id": out.ChallengeID,
		"answer":       code.String(),
	}
}

func extractVerifyToken(t *testing.T, mailDetailJSON string) string {
	t.Helper()
	var d struct {
		Text string `json:"Text"`
		HTML string `json:"HTML"`
	}
	_ = json.Unmarshal([]byte(mailDetailJSON), &d)
	for _, hay := range []string{d.Text, d.HTML, mailDetailJSON} {
		if m := verifyTokenRe.FindStringSubmatch(hay); len(m) == 2 {
			if decoded, err := url.QueryUnescape(m[1]); err == nil {
				return decoded
			}
			return m[1]
		}
	}
	t.Fatalf("未能从验证邮件中提取 token，内容片段: %.400s", mailDetailJSON)
	return ""
}

func getLegalIDs(t *testing.T, s *apiSession, coreURL string) (termsID, privacyID string) {
	t.Helper()
	resp, body := s.do(t, http.MethodGet, coreURL+"/api/v1/legal", nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/legal 期望 200，实际 %d: %s", resp.StatusCode, body)
	}
	var out struct {
		Items []struct {
			ID       string `json:"id"`
			Document string `json:"document"`
		} `json:"items"`
	}
	if err := json.Unmarshal([]byte(body), &out); err != nil {
		t.Fatalf("解析 /legal 失败: %v", err)
	}
	for _, item := range out.Items {
		switch item.Document {
		case "terms":
			termsID = item.ID
		case "privacy":
			privacyID = item.ID
		}
	}
	if termsID == "" || privacyID == "" {
		t.Fatalf("缺少生效中的 terms/privacy 版本: %s", body)
	}
	return termsID, privacyID
}

func registerAndVerifyUser(t *testing.T, coreURL, mailpitURL, origin, prefix string) (*apiSession, string, string, string) {
	t.Helper()
	return registerAndVerifyUserWithSession(t, newAPISession(t, origin), coreURL, mailpitURL, prefix)
}

func registerAndVerifyUserWithSession(t *testing.T, s *apiSession, coreURL, mailpitURL, prefix string) (*apiSession, string, string, string) {
	t.Helper()
	s.bootstrap(t, coreURL)
	termsID, privacyID := getLegalIDs(t, s, coreURL)

	email := fmt.Sprintf("%s-%s@linketic.test", prefix, randHex(4))
	pass := "Linketic!Test#2026-" + randHex(4)

	regResp, regBody := s.do(t, http.MethodPost, coreURL+"/api/v1/auth/register", map[string]any{
		"email":            email,
		"password":         pass,
		"confirm_password": pass,
		"captcha":          solveBuiltinCaptcha(t, s, coreURL, "register"),
		"legal": map[string]any{
			"terms_id":     termsID,
			"privacy_id":   privacyID,
			"accept_terms": true,
			"marketing":    false,
		},
	}, nil)
	if regResp.StatusCode != http.StatusAccepted && regResp.StatusCode != http.StatusOK && regResp.StatusCode != http.StatusCreated {
		t.Fatalf("注册期望 202/200/201，实际 %d: %s", regResp.StatusCode, regBody)
	}

	mailJSON := waitMailpitMessage(t, mailpitURL, email, "验证", 15*time.Second)
	token := extractVerifyToken(t, mailJSON)

	// AT-006：模拟邮件预取器 GET 不得激活（对 API GET 应拒绝 405/404）
	prefetchResp, _ := s.do(t, http.MethodGet, coreURL+"/api/v1/auth/email/verify?token="+url.QueryEscape(token), nil, nil)
	if prefetchResp.StatusCode == http.StatusOK {
		t.Fatalf("AT-006 失败：GET /api/v1/auth/email/verify 不得直接激活邮箱")
	}

	// AT-007：并发 2 次 POST 验证同一 token，仅 1 次成功
	var wg sync.WaitGroup
	codes := make([]int, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			r, _ := s.do(t, http.MethodPost, coreURL+"/api/v1/auth/email/verify", map[string]any{"token": token}, nil)
			codes[idx] = r.StatusCode
		}(i)
	}
	wg.Wait()
	okCount := 0
	for _, c := range codes {
		if c >= 200 && c < 300 {
			okCount++
		}
	}
	if okCount != 1 {
		t.Fatalf("AT-007 失败：并发两次验证期望恰好 1 次成功，实际状态码=%v", codes)
	}

	// 登录后拉取最新 CSRF 与默认空间
	s.bootstrap(t, coreURL)
	loginResp, loginBody := s.do(t, http.MethodPost, coreURL+"/api/v1/auth/login", map[string]any{
		"email":    email,
		"password": pass,
		"captcha":  solveBuiltinCaptcha(t, s, coreURL, "login"),
	}, nil)
	if loginResp.StatusCode != http.StatusOK {
		t.Fatalf("登录期望 200，实际 %d: %s", loginResp.StatusCode, loginBody)
	}
	s.bootstrap(t, coreURL)

	// 校验欢迎信存在且仅 1 封
	_ = waitMailpitMessage(t, mailpitURL, email, "欢迎", 15*time.Second)
	time.Sleep(1 * time.Second)
	if cnt := countMailpitMessages(t, mailpitURL, email, "欢迎"); cnt != 1 {
		t.Fatalf("AT-006/007 失败：期望欢迎信仅 1 封，实际 %d 封", cnt)
	}

	wsResp, wsBody := s.do(t, http.MethodGet, coreURL+"/api/v1/workspaces", nil, nil)
	if wsResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /workspaces 期望 200，实际 %d: %s", wsResp.StatusCode, wsBody)
	}
	var wsPage struct {
		Items []struct {
			ID string `json:"id"`
		} `json:"items"`
	}
	if err := json.Unmarshal([]byte(wsBody), &wsPage); err != nil || len(wsPage.Items) != 1 {
		t.Fatalf("AT-007 失败：新用户期望恰好 1 个个人空间，实际: %s", wsBody)
	}
	return s, email, pass, wsPage.Items[0].ID
}

func firstShortDomainID(t *testing.T, s *apiSession, coreURL, wid string) (string, string) {
	t.Helper()
	resp, body := s.do(t, http.MethodGet, coreURL+"/api/v1/workspaces/"+wid+"/domains", nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /domains 期望 200，实际 %d: %s", resp.StatusCode, body)
	}
	var page struct {
		Items []struct {
			ID       string `json:"id"`
			Hostname string `json:"hostname"`
			Purpose  string `json:"purpose"`
		} `json:"items"`
	}
	if err := json.Unmarshal([]byte(body), &page); err != nil {
		t.Fatalf("解析 domains 失败: %v", err)
	}
	for _, d := range page.Items {
		if d.Purpose == "short" || strings.HasPrefix(d.Hostname, "s.") {
			return d.ID, d.Hostname
		}
	}
	t.Fatalf("未找到可用短域名: %s", body)
	return "", ""
}

func edgeGet(t *testing.T, edgeURL, host, path string) (*http.Response, string) {
	t.Helper()
	client := &http.Client{
		Timeout: 5 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	req, err := http.NewRequest(http.MethodGet, edgeURL+path, nil)
	if err != nil {
		t.Fatalf("构造 edge 请求失败: %v", err)
	}
	req.Host = host
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("请求 edge 失败: %v", err)
	}
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
	_ = resp.Body.Close()
	return resp, string(b)
}

func waitResourceReview(t *testing.T, s *apiSession, coreURL, wid, resID string, timeout time.Duration) (map[string]any, string) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		resp, body := s.do(t, http.MethodGet, fmt.Sprintf("%s/api/v1/workspaces/%s/resources/%s", coreURL, wid, resID), nil, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET resource 期望 200，实际 %d: %s", resp.StatusCode, body)
		}
		var detail map[string]any
		_ = json.Unmarshal([]byte(body), &detail)
		if review, _ := detail["review"].(string); review != "pending" && review != "" {
			return detail, resp.Header.Get("ETag")
		}
		time.Sleep(300 * time.Millisecond)
	}
	t.Fatalf("等待资源审核结果超时: resource=%s", resID)
	return nil, ""
}

// TestM1CoreFlow 覆盖 AT-005 ~ AT-011 全链路闭环（需真实运行 core-api/edge-router/worker/Mailpit）。
func TestM1CoreFlow(t *testing.T) {
	coreURL := envOrDefault("LINKETIC_CORE_API_URL", "http://127.0.0.1:18080")
	edgeURL := envOrDefault("LINKETIC_EDGE_ROUTER_URL", "http://127.0.0.1:18081")
	mailpitURL := envOrDefault("LINKETIC_MAILPIT_URL", "http://127.0.0.1:8025")
	origin := envOrDefault("LINKETIC_APP_ORIGIN", "http://127.0.0.1:5173")

	// AT-005：匿名草稿交接（ticket 不含原 URL，单次兑换）
	handoffTarget := "https://example.org/qa-handoff-" + randHex(3)
	anon := newAPISession(t, origin)
	anon.bootstrap(t, coreURL)
	hResp, hBody := anon.do(t, http.MethodPost, coreURL+"/api/v1/handoffs", map[string]any{"target_url": handoffTarget}, nil)
	if hResp.StatusCode != http.StatusCreated && hResp.StatusCode != http.StatusOK {
		t.Fatalf("AT-005 创建 handoff 期望 201/200，实际 %d: %s", hResp.StatusCode, hBody)
	}
	var handoff struct {
		Ticket string `json:"ticket"`
	}
	_ = json.Unmarshal([]byte(hBody), &handoff)
	if handoff.Ticket == "" || strings.Contains(handoff.Ticket, "example.org") {
		t.Fatalf("AT-005 handoff ticket 无效或泄露明文: %s", hBody)
	}

	// AT-006 + AT-007：同一浏览器事务（共享 CookieJar）完成用户 A 注册、预取防护、并发验证、欢迎信仅一次、单一个人空间
	userA, _, _, widA := registerAndVerifyUserWithSession(t, anon, coreURL, mailpitURL, "qa-a")

	// 兑换 AT-005 票据（一次成功，二次失败）
	rd1, rd1Body := userA.do(t, http.MethodPost, coreURL+"/api/v1/handoffs/redeem", map[string]any{"ticket": handoff.Ticket}, nil)
	if rd1.StatusCode != http.StatusOK || !strings.Contains(rd1Body, handoffTarget) {
		t.Fatalf("AT-005 首次兑换失败 (%d): %s", rd1.StatusCode, rd1Body)
	}
	rd2, _ := userA.do(t, http.MethodPost, coreURL+"/api/v1/handoffs/redeem", map[string]any{"ticket": handoff.Ticket}, nil)
	if rd2.StatusCode == http.StatusOK {
		t.Fatalf("AT-005 失败：handoff 票据二次兑换不得成功")
	}

	// AT-008：同 Idempotency-Key 创建短链仅产单一资源，审核通过后 302 跳转
	domainID, shortHost := firstShortDomainID(t, userA, coreURL, widA)
	targetURL := "https://example.org/m1-ok-" + randHex(3)
	idemKey := "m1-create-" + randHex(8)
	createBody := map[string]any{
		"domain_id":     domainID,
		"resource_type": "url",
		"target_url":    targetURL,
	}
	c1, c1Body := userA.do(t, http.MethodPost, coreURL+"/api/v1/workspaces/"+widA+"/resources", createBody, map[string]string{"Idempotency-Key": idemKey})
	if c1.StatusCode != http.StatusCreated {
		t.Fatalf("AT-008 创建短链期望 201，实际 %d: %s", c1.StatusCode, c1Body)
	}
	c2, c2Body := userA.do(t, http.MethodPost, coreURL+"/api/v1/workspaces/"+widA+"/resources", createBody, map[string]string{"Idempotency-Key": idemKey})
	if c2.StatusCode != http.StatusCreated && c2.StatusCode != http.StatusOK {
		t.Fatalf("AT-008 幂等重放失败 (%d): %s", c2.StatusCode, c2Body)
	}
	var r1, r2 struct {
		ID   string `json:"id"`
		Slug string `json:"slug"`
	}
	_ = json.Unmarshal([]byte(c1Body), &r1)
	_ = json.Unmarshal([]byte(c2Body), &r2)
	if r1.ID == "" || r1.ID != r2.ID {
		t.Fatalf("AT-008 幂等失败：期望同一资源 ID，实际 %s vs %s", r1.ID, r2.ID)
	}

	detail, etag := waitResourceReview(t, userA, coreURL, widA, r1.ID, 15*time.Second)
	if detail["review"] != "approved" || detail["status"] != "active" {
		t.Fatalf("AT-008 期望审核通过且 active，实际: %v", detail)
	}
	eResp, _ := edgeGet(t, edgeURL, shortHost, "/"+r1.Slug)
	if eResp.StatusCode != http.StatusFound || eResp.Header.Get("Location") != targetURL {
		t.Fatalf("AT-008 edge 跳转失败: status=%d location=%q expect=%q", eResp.StatusCode, eResp.Header.Get("Location"), targetURL)
	}

	// AT-009：用户 B 读写用户 A 的资源 ID，统一通用拒绝（404）
	userB, _, _, widB := registerAndVerifyUser(t, coreURL, mailpitURL, origin, "qa-b")
	bGet, _ := userB.do(t, http.MethodGet, fmt.Sprintf("%s/api/v1/workspaces/%s/resources/%s", coreURL, widA, r1.ID), nil, nil)
	if bGet.StatusCode != http.StatusNotFound {
		t.Fatalf("AT-009 B 读取 A 空间资源期望 404，实际 %d", bGet.StatusCode)
	}
	bGetWrongWS, _ := userB.do(t, http.MethodGet, fmt.Sprintf("%s/api/v1/workspaces/%s/resources/%s", coreURL, widB, r1.ID), nil, nil)
	if bGetWrongWS.StatusCode != http.StatusNotFound {
		t.Fatalf("AT-009 B 用自己空间读 A 资源 ID 期望 404，实际 %d", bGetWrongWS.StatusCode)
	}
	bPatch, _ := userB.do(t, http.MethodPatch, fmt.Sprintf("%s/api/v1/workspaces/%s/resources/%s", coreURL, widA, r1.ID), map[string]any{"status": "paused"}, map[string]string{"If-Match": etag})
	if bPatch.StatusCode != http.StatusNotFound {
		t.Fatalf("AT-009 B 修改 A 空间资源期望 404，实际 %d", bPatch.StatusCode)
	}
	bPatchWrongWS, _ := userB.do(t, http.MethodPatch, fmt.Sprintf("%s/api/v1/workspaces/%s/resources/%s", coreURL, widB, r1.ID), map[string]any{"status": "paused"}, map[string]string{"If-Match": etag})
	if bPatchWrongWS.StatusCode != http.StatusNotFound {
		t.Fatalf("AT-009 B 用自己空间修改 A 资源 ID 期望 404，实际 %d", bPatchWrongWS.StatusCode)
	}

	// AT-010：先预热边缘缓存，验证 If-Match 428/412，暂停后窗口内(<=5s)停止分发，恢复后地址不变
	for i := 0; i < 3; i++ {
		warm, _ := edgeGet(t, edgeURL, shortHost, "/"+r1.Slug)
		if warm.StatusCode != http.StatusFound || warm.Header.Get("Location") != targetURL {
			t.Fatalf("AT-010 预热 #%d 失败: status=%d location=%q", i+1, warm.StatusCode, warm.Header.Get("Location"))
		}
	}
	missIM, _ := userA.do(t, http.MethodPatch, fmt.Sprintf("%s/api/v1/workspaces/%s/resources/%s", coreURL, widA, r1.ID), map[string]any{"status": "paused"}, nil)
	if missIM.StatusCode != http.StatusPreconditionRequired {
		t.Fatalf("AT-010 缺少 If-Match 期望 428，实际 %d", missIM.StatusCode)
	}
	wrongIM, _ := userA.do(t, http.MethodPatch, fmt.Sprintf("%s/api/v1/workspaces/%s/resources/%s", coreURL, widA, r1.ID), map[string]any{"status": "paused"}, map[string]string{"If-Match": `"9999"`})
	if wrongIM.StatusCode != http.StatusPreconditionFailed {
		t.Fatalf("AT-010 错误 If-Match 期望 412，实际 %d", wrongIM.StatusCode)
	}

	pauseStart := time.Now()
	pResp, pBody := userA.do(t, http.MethodPatch, fmt.Sprintf("%s/api/v1/workspaces/%s/resources/%s", coreURL, widA, r1.ID), map[string]any{"status": "paused"}, map[string]string{"If-Match": etag})
	if pResp.StatusCode != http.StatusOK {
		t.Fatalf("AT-010 暂停期望 200，实际 %d: %s", pResp.StatusCode, pBody)
	}
	newETag := pResp.Header.Get("ETag")
	stopped := false
	var pauseLatency time.Duration
	for time.Since(pauseStart) < 5*time.Second {
		pausedEdge, _ := edgeGet(t, edgeURL, shortHost, "/"+r1.Slug)
		if pausedEdge.StatusCode != http.StatusFound && pausedEdge.Header.Get("Location") == "" {
			stopped = true
			pauseLatency = time.Since(pauseStart)
			t.Logf("AT-010 暂停停发实测耗时: %v (HTTP %d)", pauseLatency, pausedEdge.StatusCode)
			break
		}
		time.Sleep(150 * time.Millisecond)
	}
	if !stopped {
		t.Fatalf("AT-010 失败：暂停后 5s 内仍返回 302 或 Location")
	}

	resumeStart := time.Now()
	resResp, resBody := userA.do(t, http.MethodPatch, fmt.Sprintf("%s/api/v1/workspaces/%s/resources/%s", coreURL, widA, r1.ID), map[string]any{"status": "active"}, map[string]string{"If-Match": newETag})
	if resResp.StatusCode != http.StatusOK {
		t.Fatalf("AT-010 恢复期望 200，实际 %d: %s", resResp.StatusCode, resBody)
	}
	resumed := false
	for time.Since(resumeStart) < 5*time.Second {
		resEdge, _ := edgeGet(t, edgeURL, shortHost, "/"+r1.Slug)
		if resEdge.StatusCode == http.StatusFound && resEdge.Header.Get("Location") == targetURL {
			resumed = true
			t.Logf("AT-010 恢复复通实测耗时: %v (HTTP 302 -> %s)", time.Since(resumeStart), targetURL)
			break
		}
		time.Sleep(150 * time.Millisecond)
	}
	if !resumed {
		t.Fatalf("AT-010 恢复后 5s 内未恢复 302 到 %s", targetURL)
	}

	// AT-011：模拟拦截、审核故障与旧版本迟到扫描不覆盖新版本
	for _, tc := range []struct {
		name string
		url  string
	}{
		{"blocked", "https://blocked.test/phishing"},
		{"timeout", "https://timeout.test/slow"},
	} {
		resp, body := userA.do(t, http.MethodPost, coreURL+"/api/v1/workspaces/"+widA+"/resources", map[string]any{
			"domain_id":     domainID,
			"resource_type": "url",
			"target_url":    tc.url,
		}, nil)
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("AT-011 (%s) 创建失败 (%d): %s", tc.name, resp.StatusCode, body)
		}
		var rr struct {
			ID   string `json:"id"`
			Slug string `json:"slug"`
		}
		_ = json.Unmarshal([]byte(body), &rr)
		d, _ := waitResourceReview(t, userA, coreURL, widA, rr.ID, 15*time.Second)
		if d["review"] == "approved" {
			t.Fatalf("AT-011 (%s) 不得被审核通过: %v", tc.name, d)
		}
		er, _ := edgeGet(t, edgeURL, shortHost, "/"+rr.Slug)
		if er.StatusCode == http.StatusFound || er.Header.Get("Location") != "" {
			t.Fatalf("AT-011 (%s) 未通过审核不得返回 302/Location (%d, %q)", tc.name, er.StatusCode, er.Header.Get("Location"))
		}
	}

	// AT-011 迟到扫描：先创建 delay.test (v1)，立即改为新目标 v2，确保 v1 迟到结果不覆盖 v2
	v2Target := "https://example.org/v2-wins-" + randHex(3)
	dResp, dBody := userA.do(t, http.MethodPost, coreURL+"/api/v1/workspaces/"+widA+"/resources", map[string]any{
		"domain_id":     domainID,
		"resource_type": "url",
		"target_url":    "https://delay.test/v1-slow",
	}, nil)
	if dResp.StatusCode != http.StatusCreated {
		t.Fatalf("AT-011 delay 创建失败 (%d): %s", dResp.StatusCode, dBody)
	}
	var dr struct {
		ID   string `json:"id"`
		Slug string `json:"slug"`
	}
	_ = json.Unmarshal([]byte(dBody), &dr)
	v1ETag := dResp.Header.Get("ETag")
	pV2, pV2Body := userA.do(t, http.MethodPatch, fmt.Sprintf("%s/api/v1/workspaces/%s/resources/%s", coreURL, widA, dr.ID), map[string]any{
		"target_url": v2Target,
	}, map[string]string{"If-Match": v1ETag})
	if pV2.StatusCode != http.StatusOK {
		t.Fatalf("AT-011 更新 v2 失败 (%d): %s", pV2.StatusCode, pV2Body)
	}
	// 立即验证改 target_url 后处于停发状态（无 302）
	midEdge, _ := edgeGet(t, edgeURL, shortHost, "/"+dr.Slug)
	if midEdge.StatusCode == http.StatusFound || midEdge.Header.Get("Location") != "" {
		t.Fatalf("AT-010/011 失败：修改 target_url 后未立即停发重审 (%d, %q)", midEdge.StatusCode, midEdge.Header.Get("Location"))
	}
	// 等待超过 delay.test 延迟窗口（1.5s）后核验仍指向 v2
	time.Sleep(2500 * time.Millisecond)
	finalD, _ := waitResourceReview(t, userA, coreURL, widA, dr.ID, 15*time.Second)
	if gotTarget, _ := finalD["target_url"].(string); gotTarget != v2Target {
		t.Fatalf("AT-011 失败：期望保留 v2 目标 %s，实际 %s", v2Target, gotTarget)
	}
	if finalD["review"] == "approved" {
		er, _ := edgeGet(t, edgeURL, shortHost, "/"+dr.Slug)
		if er.StatusCode != http.StatusFound || er.Header.Get("Location") != v2Target {
			t.Fatalf("AT-011 v2 生效后 edge 期望 302 -> %s，实际 %d -> %q", v2Target, er.StatusCode, er.Header.Get("Location"))
		}
	}
}
