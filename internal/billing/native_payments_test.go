package billing

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/settings"
)

type testRSAKeyPair struct {
	Priv     *rsa.PrivateKey
	Pub      *rsa.PublicKey
	PKCS1PEM string
	PKCS8PEM string
	PKCS8Raw string // 无 PEM 头尾裸 Base64
	PKIXPEM  string
	PKIXRaw  string // 无 PEM 头尾裸 Base64
	PKCS1Pub string
}

func generateTestRSAKeyPair(t *testing.T) testRSAKeyPair {
	t.Helper()
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("生成测试 2048-bit RSA 密钥失败: %v", err)
	}
	pkcs1DER := x509.MarshalPKCS1PrivateKey(priv)
	pkcs8DER, err := x509.MarshalPKCS8PrivateKey(priv)
	if err != nil {
		t.Fatal(err)
	}
	pkixDER, err := x509.MarshalPKIXPublicKey(&priv.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	pkcs1PubDER := x509.MarshalPKCS1PublicKey(&priv.PublicKey)
	return testRSAKeyPair{
		Priv:     priv,
		Pub:      &priv.PublicKey,
		PKCS1PEM: string(pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: pkcs1DER})),
		PKCS8PEM: string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: pkcs8DER})),
		PKCS8Raw: base64.StdEncoding.EncodeToString(pkcs8DER),
		PKIXPEM:  string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: pkixDER})),
		PKIXRaw:  base64.StdEncoding.EncodeToString(pkixDER),
		PKCS1Pub: string(pem.EncodeToMemory(&pem.Block{Type: "RSA PUBLIC KEY", Bytes: pkcs1PubDER})),
	}
}

func signAlipayForm(t *testing.T, priv *rsa.PrivateKey, params map[string]string) url.Values {
	t.Helper()
	content := buildAlipaySignContent(params, true)
	sig, err := signRSA2SHA256(priv, []byte(content))
	if err != nil {
		t.Fatal(err)
	}
	vals := url.Values{}
	for k, v := range params {
		vals.Set(k, v)
	}
	vals.Set("sign_type", "RSA2")
	vals.Set("sign", sig)
	return vals
}

func encryptWechatResource(t *testing.T, apiV3Key, associatedData, nonce string, plain []byte) string {
	t.Helper()
	block, err := aes.NewCipher([]byte(apiV3Key))
	if err != nil {
		t.Fatal(err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		t.Fatal(err)
	}
	ct := gcm.Seal(nil, []byte(nonce), plain, []byte(associatedData))
	return base64.StdEncoding.EncodeToString(ct)
}

func TestAlipayRSA2FormatsAndPagePayURL(t *testing.T) {
	appKP := generateTestRSAKeyPair(t)
	aliKP := generateTestRSAKeyPair(t)

	// 验证 PKCS#1、PKCS#8、无 PEM 头尾裸 Base64 私钥与公钥均可解析
	cases := []struct {
		name string
		priv string
		pub  string
	}{
		{"PKCS8_PEM+PKIX_PEM", appKP.PKCS8PEM, aliKP.PKIXPEM},
		{"PKCS1_PEM+PKCS1_PUB", appKP.PKCS1PEM, aliKP.PKCS1Pub},
		{"PKCS8_RAW+PKIX_RAW", appKP.PKCS8Raw, aliKP.PKIXRaw},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cli, err := NewAlipayClient("2021000000000001", tc.priv, tc.pub, "https://openapi-sandbox.dl.alipaydev.com/gateway.do")
			if err != nil {
				t.Fatalf("初始化 AlipayClient 失败: %v", err)
			}
			fixedNow := time.Date(2026, 12, 28, 5, 0, 0, 0, time.UTC)
			cli.Now = func() time.Time { return fixedNow }

			payURL, err := cli.CreatePagePayURL(AlipayPagePayParams{
				OutTradeNo:  "lkali_testorder001",
				AmountMinor: 12900,
				Subject:     "Linketic PRO 套餐（月付）",
				NotifyURL:   "https://app.linketic.test/callbacks/alipay",
				ReturnURL:   "https://app.linketic.test/w/demo/billing?checkout=success",
			})
			if err != nil {
				t.Fatalf("CreatePagePayURL 失败: %v", err)
			}
			parsed, err := url.Parse(payURL)
			if err != nil {
				t.Fatalf("返回 URL 无效: %v", err)
			}
			if parsed.Host != "openapi-sandbox.dl.alipaydev.com" {
				t.Fatalf("未应用自定义网关地址: %s", parsed.Host)
			}
			q := parsed.Query()
			if q.Get("method") != "alipay.trade.page.pay" || q.Get("sign_type") != "RSA2" {
				t.Fatalf("公共参数错误: %v", q)
			}
			if q.Get("timestamp") != "2026-12-28 13:00:00" {
				t.Fatalf("期望东八区时间戳 2026-12-28 13:00:00，实际 %s", q.Get("timestamp"))
			}
			var biz map[string]string
			if err := json.Unmarshal([]byte(q.Get("biz_content")), &biz); err != nil {
				t.Fatalf("biz_content 非合法 JSON: %v", err)
			}
			if biz["total_amount"] != "129.00" || biz["product_code"] != "FAST_INSTANT_TRADE_PAY" {
				t.Fatalf("biz_content 参数错误: %+v", biz)
			}

			// 严格按支付宝请求加签规范（包含 sign_type=RSA2、仅排除 sign）反向校验 URL 签名
			verifier, err := NewAlipayVerifierClient("2021000000000001", appKP.PKIXRaw)
			if err != nil {
				t.Fatal(err)
			}
			verifyRequestSig := func(vals url.Values) error {
				flat := make(map[string]string, len(vals))
				for k, v := range vals {
					if len(v) > 0 {
						flat[k] = v[0]
					}
				}
				return verifyRSA2SHA256(verifier.PublicKey, []byte(buildAlipaySignContent(flat, false)), vals.Get("sign"))
			}
			if err := verifyRequestSig(q); err != nil {
				t.Fatalf("URL RSA2 请求签名（含 sign_type）校验失败: %v", err)
			}
			// 若错误地排除 sign_type，官方网关验签必须失败（防止回归旧 Bug）
			if err := verifier.VerifyCallback(q); err == nil {
				t.Fatal("请求加签串未包含 sign_type，支付宝官方网关将验签失败！")
			}

			// 篡改金额后验签必须失败
			tampered := url.Values{}
			for k, v := range q {
				tampered[k] = append([]string(nil), v...)
			}
			tampered.Set("biz_content", strings.ReplaceAll(q.Get("biz_content"), "129.00", "0.01"))
			if err := verifyRequestSig(tampered); err == nil {
				t.Fatal("篡改 biz_content 后验签竟然通过！")
			}
		})
	}
}

func TestParseCNYToMinor(t *testing.T) {
	valid := map[string]int64{
		"129.00": 12900,
		"129.5":  12950,
		"0.01":   1,
		"100":    10000,
		"0.00":   0,
	}
	for raw, want := range valid {
		got, err := parseCNYToMinor(raw)
		if err != nil || got != want {
			t.Fatalf("parseCNYToMinor(%q) = (%d, %v), want (%d, nil)", raw, got, err, want)
		}
	}
	invalid := []string{"", "-1.00", "+1.00", "1.234", "1.", "12.3a", "1.2.3", "1e2"}
	for _, raw := range invalid {
		if got, err := parseCNYToMinor(raw); err == nil {
			t.Fatalf("parseCNYToMinor(%q) 应失败，实际返回 %d", raw, got)
		}
	}
}

func TestWechatV3NativeOrderAndCallbackCrypto(t *testing.T) {
	mchKP := generateTestRSAKeyPair(t)
	platformKP := generateTestRSAKeyPair(t)
	apiV3Key := "0123456789abcdef0123456789abcdef" // 32 字节测试密钥
	pubKeyID := "PUB_KEY_ID_TEST_001"
	mchSerial := "MCH_SERIAL_TEST_001"

	var capturedAuth, capturedPath string
	var capturedBody []byte
	mockSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		capturedPath = r.URL.RequestURI()
		capturedAuth = r.Header.Get("Authorization")
		capturedBody, _ = io.ReadAll(r.Body)
		if r.Method != http.MethodPost || capturedPath != "/v3/pay/transactions/native" {
			http.Error(w, "bad path", http.StatusNotFound)
			return
		}
		var req map[string]any
		if err := json.Unmarshal(capturedBody, &req); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
		amt := req["amount"].(map[string]any)
		if int64(amt["total"].(float64)) != 12900 || amt["currency"] != "CNY" {
			http.Error(w, "bad amount", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"code_url":"weixin://wxpay/bizpayurl?pr=TESTCODEURL"}`))
	}))
	defer mockSrv.Close()

	cli, err := NewWechatPayClient(WechatPayConfig{
		MchID:       "1900000109",
		AppID:       "wx8888888888888888",
		MchSerialNo: mchSerial,
		PrivateKey:  mchKP.PKCS8PEM,
		APIV3Key:    apiV3Key,
		PublicKeyID: pubKeyID,
		PublicKey:   platformKP.PKIXRaw,
		BaseURL:     mockSrv.URL,
	})
	if err != nil {
		t.Fatalf("NewWechatPayClient 失败: %v", err)
	}
	cli.HTTPClient = mockSrv.Client()
	fixedNow := time.Date(2026, 12, 28, 5, 0, 0, 0, time.UTC)
	cli.Now = func() time.Time { return fixedNow }

	codeURL, err := cli.CreateNativeOrder(context.Background(), WechatNativeOrderParams{
		OutTradeNo:  "lkwx_testorder001",
		Description: "Linketic PRO 套餐（月付）",
		AmountMinor: 12900,
		NotifyURL:   "https://app.linketic.test/callbacks/wechat",
	})
	if err != nil {
		t.Fatalf("CreateNativeOrder 失败: %v", err)
	}
	if codeURL != "weixin://wxpay/bizpayurl?pr=TESTCODEURL" {
		t.Fatalf("返回 code_url 不符: %s", codeURL)
	}
	if !strings.HasPrefix(capturedAuth, "WECHATPAY2-SHA256-RSA2048 ") {
		t.Fatalf("Authorization 头格式错误: %s", capturedAuth)
	}
	// 提取 Authorization 字段并使用商户公钥验证签名串
	authFields := map[string]string{}
	trimmed := strings.TrimPrefix(capturedAuth, "WECHATPAY2-SHA256-RSA2048 ")
	for _, part := range strings.Split(trimmed, ",") {
		kv := strings.SplitN(part, "=", 2)
		if len(kv) == 2 {
			authFields[kv[0]] = strings.Trim(kv[1], `"`)
		}
	}
	if authFields["mchid"] != "1900000109" || authFields["serial_no"] != mchSerial {
		t.Fatalf("Authorization 字段错误: %+v", authFields)
	}
	reqSignMsg := "POST\n" + capturedPath + "\n" + authFields["timestamp"] + "\n" + authFields["nonce_str"] + "\n" + string(capturedBody) + "\n"
	if err := verifyRSA2SHA256(mchKP.Pub, []byte(reqSignMsg), authFields["signature"]); err != nil {
		t.Fatalf("微信请求签名验证失败: %v", err)
	}

	// 验证回调签名（正常 + 防重放 + 序列号不匹配 + 篡改）
	plainTx := []byte(`{"appid":"wx8888888888888888","mchid":"1900000109","out_trade_no":"lkwx_testorder001","transaction_id":"4200000001","trade_state":"SUCCESS","amount":{"total":12900,"currency":"CNY"}}`)
	nonceGCM := "nonce1234567"
	aad := "transaction"
	cipherB64 := encryptWechatResource(t, apiV3Key, aad, nonceGCM, plainTx)
	bodyBytes, _ := json.Marshal(map[string]any{
		"id":         "EV_WX_001",
		"event_type": "TRANSACTION.SUCCESS",
		"resource": map[string]string{
			"algorithm":       "AEAD_AES_256_GCM",
			"ciphertext":      cipherB64,
			"associated_data": aad,
			"nonce":           nonceGCM,
		},
	})
	tsStr := strconv.FormatInt(fixedNow.Unix(), 10)
	cbNonce := "cbnonce123"
	cbMsg := tsStr + "\n" + cbNonce + "\n" + string(bodyBytes) + "\n"
	cbSig, err := signRSA2SHA256(platformKP.Priv, []byte(cbMsg))
	if err != nil {
		t.Fatal(err)
	}
	if err := cli.VerifyCallbackSignature(tsStr, cbNonce, cbSig, pubKeyID, bodyBytes, fixedNow); err != nil {
		t.Fatalf("正常回调验签失败: %v", err)
	}
	if err := cli.VerifyCallbackSignature(tsStr, cbNonce, cbSig, "WRONG_SERIAL", bodyBytes, fixedNow); err == nil {
		t.Fatal("序列号不匹配应被拦截")
	}
	if err := cli.VerifyCallbackSignature(tsStr, cbNonce, cbSig, pubKeyID, bodyBytes, fixedNow.Add(6*time.Minute)); err == nil {
		t.Fatal("超过 5 分钟防重放窗口应被拦截")
	}
	if err := cli.VerifyCallbackSignature(tsStr, cbNonce, cbSig, pubKeyID, append(bytes.Clone(bodyBytes), ' '), fixedNow); err == nil {
		t.Fatal("篡改响应体应验签失败")
	}
	decrypted, err := cli.DecryptResource(aad, nonceGCM, cipherB64)
	if err != nil {
		t.Fatalf("AES-256-GCM 解密失败: %v", err)
	}
	if string(decrypted) != string(plainTx) {
		t.Fatalf("解密明文不符: %s", string(decrypted))
	}
	if _, err := cli.DecryptResource("wrong_aad", nonceGCM, cipherB64); err == nil {
		t.Fatal("AAD 不匹配时解密必须失败")
	}
}

func TestNativeCallbacksRejectUnconfiguredOrTampered(t *testing.T) {
	cfg := config.Config{
		AppEnv:            "test",
		Region:            "cn",
		AppOrigin:         "http://127.0.0.1:5173",
		AllowPaidCheckout: false,
		BillingMode:       "live",
	}
	svc := &Service{Config: cfg}

	// 支付宝未配置必须返 401 且绝不返 success
	aliReq := httptest.NewRequest(http.MethodPost, "/callbacks/alipay", strings.NewReader("out_trade_no=x&total_amount=1.00"))
	aliReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	aliRec := httptest.NewRecorder()
	svc.HandleAlipayCallback(aliRec, aliReq)
	if aliRec.Code != http.StatusUnauthorized || strings.Contains(aliRec.Body.String(), "success") {
		t.Fatalf("支付宝未配置应返 401 非 success，实际 %d %q", aliRec.Code, aliRec.Body.String())
	}

	// 微信未配置必须返 401
	wxReq := httptest.NewRequest(http.MethodPost, "/callbacks/wechat", strings.NewReader(`{}`))
	wxRec := httptest.NewRecorder()
	svc.HandleWechatCallback(wxRec, wxReq)
	if wxRec.Code != http.StatusUnauthorized {
		t.Fatalf("微信未配置应返 401，实际 %d %q", wxRec.Code, wxRec.Body.String())
	}
}

func TestEffectivePaymentsIndependentChannels(t *testing.T) {
	// 无 Pool 时使用默认 Config 验证 ALLOW_PAID_CHECKOUT 拦截逻辑
	cfgLocked := config.Config{
		AppEnv:            "production",
		AllowPaidCheckout: false,
		BillingMode:       "live",
	}
	ss := settings.NewService(nil, nil, cfgLocked)
	rt := ss.EffectivePayments(context.Background())
	if rt.EffectiveAllowPaid || rt.EffectiveMode != "disabled" || !rt.EnvLocked {
		t.Fatalf("ALLOW_PAID_CHECKOUT=false 必须锁死: %+v", rt)
	}
	if got, ok := resolveAuthoritativePrice([]byte(`{"CNY":{"month":12900,"year":123840},"USD":{"month":1900}}`), "cny", "month"); !ok || got != 12900 {
		t.Fatalf("resolveAuthoritativePrice 失败: %d %v", got, ok)
	}
}

func TestNativePaymentsIntegrationFlow(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("跳过原生支付集成测试：未设置 POSTGRES_DSN")
	}
	if !strings.Contains(dsn, "linketic_test") {
		t.Fatalf("安全拦截：仅允许 linketic_test 库，当前 DSN=%q", dsn)
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	// 检查迁移 011 字段是否已就绪，未应用则跳过避免误报
	var hasCol bool
	_ = pool.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM information_schema.columns
			WHERE table_name='billing_checkout_sessions' AND column_name='amount_minor'
		)
	`).Scan(&hasCol)
	if !hasCol {
		t.Skip("跳过原生支付集成测试：当前测试库尚未应用迁移 011")
	}

	// 全局单例 system_settings 互斥锁
	lockConn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := lockConn.Exec(ctx, `SELECT pg_advisory_lock(781234901234567)`); err != nil {
		lockConn.Release()
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = lockConn.Exec(context.Background(), `SELECT pg_advisory_unlock(781234901234567)`)
		lockConn.Release()
	})
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM system_settings WHERE key='payments'`)
	})

	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(i + 77)
	}
	cip, err := crypto.NewCipher(key)
	if err != nil {
		t.Fatal(err)
	}

	appKP := generateTestRSAKeyPair(t)
	aliPlatformKP := generateTestRSAKeyPair(t)
	wxMchKP := generateTestRSAKeyPair(t)
	wxPlatformKP := generateTestRSAKeyPair(t)
	wxV3Key := "abcdef0123456789abcdef0123456789"
	wxPubKeyID := "PUB_KEY_ID_IT_001"
	wxMchSerial := "MCH_SERIAL_IT_001"

	wxSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"code_url":"weixin://wxpay/bizpayurl?pr=ITNATIVE01"}`))
	}))
	defer wxSrv.Close()

	cfg := config.Config{
		AppEnv:            "test",
		Region:            "cn",
		AppOrigin:         "http://127.0.0.1:5173",
		AllowPaidCheckout: true,
		BillingMode:       "live",
	}
	ss := settings.NewService(pool, cip, cfg)
	svc := &Service{Pool: pool, Config: cfg, Cipher: cip, Settings: ss}
	fixedNow := time.Date(2026, 12, 28, 6, 0, 0, 0, time.UTC)
	svc.Now = func() time.Time { return fixedNow }

	// 不配置任何 Stripe Secret Key，仅启用原生支付宝与微信支付！
	strP := func(s string) *string { return &s }
	_, _, err = ss.SavePaymentsWithSecrets(ctx, settings.PaymentsValue{
		BillingMode:       "live",
		AllowPaidCheckout: true,
		StripeEnabled:     false,
		AlipayEnabled:     true,
		AlipayAppID:       "2021000099998888",
		AlipayGatewayURL:  "https://openapi-sandbox.dl.alipaydev.com/gateway.do",
		WechatEnabled:     true,
		WechatMchID:       "1900000999",
		WechatAppID:       "wx9999888877776666",
		WechatMchSerialNo: wxMchSerial,
		WechatPublicKeyID: wxPubKeyID,
		WechatAPIBaseURL:  wxSrv.URL,
	}, settings.PaymentsSecretPatch{
		AlipayPrivateKey: strP(appKP.PKCS8PEM),
		AlipayPublicKey:  strP(aliPlatformKP.PKIXPEM),
		WechatPrivateKey: strP(wxMchKP.PKCS8PEM),
		WechatPublicKey:  strP(wxPlatformKP.PKIXPEM),
		WechatAPIV3Key:   strP(wxV3Key),
	}, nil)
	if err != nil {
		t.Fatalf("保存平级原生支付设置失败: %v", err)
	}

	rt := ss.EffectivePayments(ctx)
	if rt.EffectiveMode != "live" || !rt.EffectiveAllowPaid || !rt.AlipayReady || !rt.WechatReady || rt.StripeReady {
		t.Fatalf("无 Stripe 仅开支付宝+微信就绪态错误: %+v", rt)
	}
	if len(rt.EnabledMethods) != 2 || rt.EnabledMethods[0] != "alipay" || rt.EnabledMethods[1] != "wechat_pay" {
		t.Fatalf("EnabledMethods 异常: %+v", rt.EnabledMethods)
	}

	// 验证 ALLOW_PAID_CHECKOUT=false 依然拦截
	lockedSS := settings.NewService(pool, cip, config.Config{AppEnv: "test", Region: "cn", AllowPaidCheckout: false})
	if lrt := lockedSS.EffectivePayments(ctx); lrt.EffectiveAllowPaid || lrt.EffectiveMode != "disabled" || !lrt.EnvLocked {
		t.Fatalf("环境锁未生效: %+v", lrt)
	}

	// 创建测试用户（owner + member）、工作空间（含 step-up session）与清理
	ownerID := id.NewV7()
	memberID := id.NewV7()
	otherOwnerID := id.NewV7()
	ownerSessID := id.NewV7()
	wsID := id.NewV7()
	otherWSID := id.NewV7()
	sfx := ownerID.String()[:8]
	freePlanID := uuid.MustParse(freePlanIDStr)
	proPlanID := "00000000-0000-4000-8000-000000000053"
	var policyID string
	_ = pool.QueryRow(ctx, `SELECT id::text FROM legal_versions WHERE document='terms' ORDER BY effective_at DESC LIMIT 1`).Scan(&policyID)
	if policyID == "" {
		t.Skip("缺少 legal_versions 种子数据")
	}

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("SQL 执行失败: %v (%s)", err, sql)
		}
	}
	mustExec(`INSERT INTO users (id, display_name, state) VALUES ($1,'PayOwner','active'),($2,'PayMember','active'),($3,'OtherOwner','active')`, ownerID, memberID, otherOwnerID)
	mustExec(`INSERT INTO user_emails (id, user_id, address, email_key, is_primary, verified_at) VALUES ($1,$2,$3,$3,true,now())`, id.NewV7(), ownerID, "payowner_"+sfx+"@example.test")
	mustExec(`INSERT INTO sessions (id, user_id, digest, epoch, device_label, expires_at, step_up_at) VALUES ($1,$2,$3,1,'test',now()+interval '1 hour', now())`, ownerSessID, ownerID, crypto.SHA256Bytes([]byte("tok_"+sfx)))
	mustExec(`INSERT INTO workspaces (id, name, slug, plan_id, region, state) VALUES ($1,'PayWS',$2,$3,'cn','active'),($4,'OtherWS',$5,$3,'cn','active')`,
		wsID, "payws-"+sfx, freePlanID, otherWSID, "otherws-"+sfx)
	mustExec(`INSERT INTO members (workspace_id, user_id, role) VALUES ($1,$2,'owner'),($1,$3,'member'),($4,$5,'owner')`, wsID, ownerID, memberID, otherWSID, otherOwnerID)

	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM provider_events WHERE object_ref LIKE 'lkali_%' OR object_ref LIKE 'lkwx_%'`)
		_, _ = pool.Exec(bg, `DELETE FROM legal_events WHERE user_id IN ($1,$2,$3)`, ownerID, memberID, otherOwnerID)
		_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE workspace_id IN ($1,$2)`, wsID, otherWSID)
		_, _ = pool.Exec(bg, `DELETE FROM outbox WHERE workspace_id IN ($1,$2)`, wsID, otherWSID)
		_, _ = pool.Exec(bg, `DELETE FROM entitlements WHERE workspace_id IN ($1,$2)`, wsID, otherWSID)
		_, _ = pool.Exec(bg, `DELETE FROM invoices WHERE workspace_id IN ($1,$2)`, wsID, otherWSID)
		_, _ = pool.Exec(bg, `DELETE FROM billing_checkout_sessions WHERE workspace_id IN ($1,$2)`, wsID, otherWSID)
		_, _ = pool.Exec(bg, `DELETE FROM members WHERE workspace_id IN ($1,$2)`, wsID, otherWSID)
		_, _ = pool.Exec(bg, `DELETE FROM workspaces WHERE id IN ($1,$2)`, wsID, otherWSID)
		_, _ = pool.Exec(bg, `DELETE FROM sessions WHERE id=$1`, ownerSessID)
		_, _ = pool.Exec(bg, `DELETE FROM user_emails WHERE user_id=$1`, ownerID)
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id IN ($1,$2,$3)`, ownerID, memberID, otherOwnerID)
	})

	doCheckout := func(body map[string]any) *httptest.ResponseRecorder {
		raw, _ := json.Marshal(body)
		req := httptest.NewRequest(http.MethodPost, "/api/v1/workspaces/"+wsID.String()+"/billing/checkout", bytes.NewReader(raw))
		rctx := chi.NewRouteContext()
		rctx.URLParams.Add("wid", wsID.String())
		req = req.WithContext(context.WithValue(httpapi.WithAuthPrincipal(req.Context(), httpapi.AuthPrincipal{
			UserID: ownerID, SessionID: ownerSessID, Email: "payowner_" + sfx + "@example.test",
		}), chi.RouteCtxKey, rctx))
		rec := httptest.NewRecorder()
		svc.HandleCheckout(rec, req)
		return rec
	}

	// 1. 原生支付宝仅支持 CNY
	if rec := doCheckout(map[string]any{"plan_id": proPlanID, "period": "month", "currency": "USD", "method": "alipay", "mode": "prepaid", "policy_id": policyID}); rec.Code != http.StatusBadRequest {
		t.Fatalf("支付宝选 USD 应返 400，实际 %d %s", rec.Code, rec.Body.String())
	}

	// 2. 创建两笔支付宝单（测金额篡改、幂等与同套餐顺延）
	aliRec1 := doCheckout(map[string]any{"plan_id": proPlanID, "period": "month", "currency": "CNY", "method": "alipay", "mode": "prepaid", "policy_id": policyID})
	if aliRec1.Code != http.StatusOK {
		t.Fatalf("支付宝首单结账失败: %d %s", aliRec1.Code, aliRec1.Body.String())
	}
	var aliResp1 map[string]any
	_ = json.Unmarshal(aliRec1.Body.Bytes(), &aliResp1)
	aliRef1 := aliResp1["session_ref"].(string)
	if aliResp1["provider"] != "alipay" || aliResp1["action_type"] != "redirect" || int64(aliResp1["amount_minor"].(float64)) != 12900 {
		t.Fatalf("支付宝结账响应异常: %+v", aliResp1)
	}

	// 金额篡改回调必须返 400 且不返 success
	badAliForm := signAlipayForm(t, aliPlatformKP.Priv, map[string]string{
		"app_id":       "2021000099998888",
		"out_trade_no": aliRef1,
		"trade_no":     "20261228_BAD_" + sfx,
		"trade_status": "TRADE_SUCCESS",
		"total_amount": "0.01",
	})
	badReq := httptest.NewRequest(http.MethodPost, "/callbacks/alipay", strings.NewReader(badAliForm.Encode()))
	badReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	badRec := httptest.NewRecorder()
	svc.HandleAlipayCallback(badRec, badReq)
	if badRec.Code != http.StatusBadRequest || strings.Contains(badRec.Body.String(), "success") {
		t.Fatalf("金额篡改应被拦截返 400: %d %q", badRec.Code, badRec.Body.String())
	}

	// 正常支付宝回调 + 重复回调幂等
	okAliForm := signAlipayForm(t, aliPlatformKP.Priv, map[string]string{
		"app_id":       "2021000099998888",
		"out_trade_no": aliRef1,
		"trade_no":     "20261228_ALI1_" + sfx,
		"trade_status": "TRADE_SUCCESS",
		"total_amount": "129.00",
		"gmt_payment":  "2026-12-28 14:00:00",
	})
	for i := 0; i < 2; i++ {
		req := httptest.NewRequest(http.MethodPost, "/callbacks/alipay", strings.NewReader(okAliForm.Encode()))
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		rec := httptest.NewRecorder()
		svc.HandleAlipayCallback(rec, req)
		if rec.Code != http.StatusOK || rec.Body.String() != "success" {
			t.Fatalf("支付宝回调第 %d 次失败: %d %q", i+1, rec.Code, rec.Body.String())
		}
	}

	var invCount int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM invoices WHERE workspace_id=$1 AND provider_ref=$2`, wsID, "alipay:20261228_ALI1_"+sfx).Scan(&invCount)
	if invCount != 1 {
		t.Fatalf("重复回调后发票数应为 1，实际 %d", invCount)
	}

	// 3. 第二笔走微信支付 Native 扫码，验证同套餐未到期预付权益顺延！
	wxRec := doCheckout(map[string]any{"plan_id": proPlanID, "period": "month", "currency": "CNY", "method": "wechat_pay", "mode": "prepaid", "policy_id": policyID})
	if wxRec.Code != http.StatusOK {
		t.Fatalf("微信结账失败: %d %s", wxRec.Code, wxRec.Body.String())
	}
	var wxResp map[string]any
	_ = json.Unmarshal(wxRec.Body.Bytes(), &wxResp)
	wxRef := wxResp["session_ref"].(string)
	if wxResp["provider"] != "wechat_pay" || wxResp["action_type"] != "qrcode" || wxResp["qr_code_url"] != "weixin://wxpay/bizpayurl?pr=ITNATIVE01" {
		t.Fatalf("微信结账响应异常: %+v", wxResp)
	}

	// 轮询接口权限校验：owner 可查、member 403、跨空间 404
	poll := func(uid, targetWS uuid.UUID, ref string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/workspaces/"+targetWS.String()+"/billing/checkout/"+ref, nil)
		rctx := chi.NewRouteContext()
		rctx.URLParams.Add("wid", targetWS.String())
		rctx.URLParams.Add("sessionRef", ref)
		req = req.WithContext(context.WithValue(httpapi.WithAuthPrincipal(req.Context(), httpapi.AuthPrincipal{UserID: uid}), chi.RouteCtxKey, rctx))
		rec := httptest.NewRecorder()
		svc.HandleGetCheckoutStatus(rec, req)
		return rec
	}
	if rec := poll(memberID, wsID, wxRef); rec.Code != http.StatusForbidden {
		t.Fatalf("非 owner 查结账状态应返 403，实际 %d", rec.Code)
	}
	if rec := poll(otherOwnerID, otherWSID, wxRef); rec.Code != http.StatusNotFound {
		t.Fatalf("跨空间查结账状态应返 404，实际 %d", rec.Code)
	}
	if rec := poll(ownerID, wsID, wxRef); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"status":"open"`) {
		t.Fatalf("owner 查微信待支付状态失败: %d %s", rec.Code, rec.Body.String())
	}

	// 发送合法微信 v3 回调
	wxPlain, _ := json.Marshal(map[string]any{
		"appid":          "wx9999888877776666",
		"mchid":          "1900000999",
		"out_trade_no":   wxRef,
		"transaction_id": "4200009999_" + sfx,
		"trade_state":    "SUCCESS",
		"success_time":   fixedNow.Add(time.Minute).Format(time.RFC3339),
		"amount":         map[string]any{"total": 12900, "currency": "CNY"},
	})
	nonceGCM := "gcmnonce1234"
	aad := "transaction"
	wxBody, _ := json.Marshal(map[string]any{
		"id":         "EVT_WX_" + sfx,
		"event_type": "TRANSACTION.SUCCESS",
		"resource": map[string]string{
			"algorithm":       "AEAD_AES_256_GCM",
			"ciphertext":      encryptWechatResource(t, wxV3Key, aad, nonceGCM, wxPlain),
			"associated_data": aad,
			"nonce":           nonceGCM,
		},
	})
	tsStr := strconv.FormatInt(fixedNow.Unix(), 10)
	cbNonce := "wxnonce_" + sfx
	cbSig, err := signRSA2SHA256(wxPlatformKP.Priv, []byte(tsStr+"\n"+cbNonce+"\n"+string(wxBody)+"\n"))
	if err != nil {
		t.Fatal(err)
	}
	wxCBReq := httptest.NewRequest(http.MethodPost, "/callbacks/wechat", bytes.NewReader(wxBody))
	wxCBReq.Header.Set("Wechatpay-Timestamp", tsStr)
	wxCBReq.Header.Set("Wechatpay-Nonce", cbNonce)
	wxCBReq.Header.Set("Wechatpay-Signature", cbSig)
	wxCBReq.Header.Set("Wechatpay-Serial", wxPubKeyID)
	wxCBRec := httptest.NewRecorder()
	svc.HandleWechatCallback(wxCBRec, wxCBReq)
	if wxCBRec.Code != http.StatusOK || !strings.Contains(wxCBRec.Body.String(), `"SUCCESS"`) {
		t.Fatalf("微信回调失败: %d %s", wxCBRec.Code, wxCBRec.Body.String())
	}

	// 轮询状态变为 completed，且同套餐顺延至 2027-02-28
	if rec := poll(ownerID, wsID, wxRef); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"status":"completed"`) {
		t.Fatalf("微信支付完成后状态应为 completed: %d %s", rec.Code, rec.Body.String())
	}
	bill := getBillJSON(t, svc, ownerID, wsID, "payowner_"+sfx+"@example.test")
	if bill.Tier != "pro" || bill.Mode != "prepaid" || bill.EndAt == nil || !strings.HasPrefix(*bill.EndAt, "2027-02-28") {
		t.Fatalf("支付宝+微信同套餐连续预付后应顺延至 2027-02-28，实际: %+v", bill)
	}
	_ = fmt.Sprintf("verified %s %s", aliRef1, wxRef)
}
