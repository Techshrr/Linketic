package captcha

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/linketic/linketic/internal/platform/crypto"
)

func TestRenderBuiltinSVGAndHash(t *testing.T) {
	svg := RenderBuiltinSVG("AB7K")
	if !strings.HasPrefix(svg, "<svg ") || !strings.HasSuffix(svg, "</svg>") {
		t.Fatalf("SVG 格式异常: %.100s", svg)
	}
	if strings.Contains(strings.ToLower(svg), "<script") {
		t.Fatal("SVG 绝不能包含 script 标签")
	}
	h1 := HashBuiltinAnswer("ab7k")
	h2 := HashBuiltinAnswer(" AB7K ")
	if string(h1) != string(h2) {
		t.Fatal("验证码答案哈希应忽略大小写与首尾空格")
	}
}

func TestMergeSettingsValidationAndSecretRetention(t *testing.T) {
	cur := StoredSettings{
		ActiveProvider: ProviderBuiltin,
		Providers: map[string]ProviderPublicMeta{
			ProviderTurnstile: {SiteKey: "site_old"},
		},
		Secrets: ProviderSecrets{
			TurnstileSecret: "secret_old",
		},
		Version: 1,
	}

	// 留空 secret 必须保留已存密钥
	merged, err := mergeSettings(cur, ProviderTurnstile, UpdateSettingsInput{
		ActiveProvider:   ProviderTurnstile,
		EnableLogin:      true,
		EnableRegister:   true,
		EnableStaffLogin: true,
		Providers: map[string]UpdateProviderInput{
			ProviderTurnstile: {SiteKey: "site_new", Secret: ""},
		},
		ExpectedVersion: 1,
	})
	if err != nil {
		t.Fatalf("保留密钥合并失败: %v", err)
	}
	if merged.Secrets.TurnstileSecret != "secret_old" {
		t.Fatalf("空密钥覆盖了原有密钥: %q", merged.Secrets.TurnstileSecret)
	}
	if merged.Providers[ProviderTurnstile].SiteKey != "site_new" {
		t.Fatalf("site_key 未更新: %q", merged.Providers[ProviderTurnstile].SiteKey)
	}
	view := merged.ToAdminView()
	if !view.Providers[ProviderTurnstile].HasSecret {
		t.Fatal("ToAdminView 应返回 has_secret=true")
	}

	// 启用无密钥的第三方引擎必须拒绝
	_, err = mergeSettings(cur, ProviderHCaptcha, UpdateSettingsInput{
		ActiveProvider: ProviderHCaptcha,
		Providers: map[string]UpdateProviderInput{
			ProviderHCaptcha: {SiteKey: "hc_site", Secret: ""},
		},
		ExpectedVersion: 1,
	})
	if !errors.Is(err, ErrValidation) {
		t.Fatalf("缺少密钥时应返回 ErrValidation，实际: %v", err)
	}

	// AEAD 加解密往返
	rawKey := make([]byte, 32)
	for i := range rawKey {
		rawKey[i] = byte(i + 1)
	}
	cipher, err := crypto.NewCipher(rawKey)
	if err != nil {
		t.Fatalf("创建加密器失败: %v", err)
	}
	plain, _ := json.Marshal(merged.Secrets)
	sealed, err := cipher.Encrypt(plain, []byte(settingsAAD))
	if err != nil {
		t.Fatalf("加密失败: %v", err)
	}
	unsealed, err := cipher.Decrypt(sealed, []byte(settingsAAD))
	if err != nil {
		t.Fatalf("解密失败: %v", err)
	}
	var decoded ProviderSecrets
	if err := json.Unmarshal(unsealed, &decoded); err != nil || decoded.TurnstileSecret != "secret_old" {
		t.Fatalf("往返解密结果不符: %+v err=%v", decoded, err)
	}
}

func TestThirdPartyProvidersHTTPVerify(t *testing.T) {
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/turnstile":
			if r.FormValue("secret") == "ts_sec" && r.FormValue("response") == "ok" {
				_, _ = w.Write([]byte(`{"success":true}`))
				return
			}
			_, _ = w.Write([]byte(`{"success":false}`))
		case "/recaptcha":
			if r.FormValue("secret") == "rc_sec" && r.FormValue("response") == "v3_high" {
				_, _ = w.Write([]byte(`{"success":true,"score":0.85,"action":"login"}`))
				return
			}
			if r.FormValue("secret") == "rc_sec" && r.FormValue("response") == "v3_low" {
				_, _ = w.Write([]byte(`{"success":true,"score":0.2,"action":"login"}`))
				return
			}
			if r.FormValue("secret") == "rc_sec" && r.FormValue("response") == "v3_wrong_action" {
				_, _ = w.Write([]byte(`{"success":true,"score":0.95,"action":"register"}`))
				return
			}
			if r.FormValue("secret") == "rc_sec" && r.FormValue("response") == "v3_empty_action" {
				_, _ = w.Write([]byte(`{"success":true,"score":0.95}`))
				return
			}
			_, _ = w.Write([]byte(`{"success":false}`))
		case "/hcaptcha":
			if r.FormValue("secret") == "hc_sec" && r.FormValue("response") == "ok" {
				_, _ = w.Write([]byte(`{"success":true}`))
				return
			}
			_, _ = w.Write([]byte(`{"success":false}`))
		case "/geetest":
			mac := hmac.New(sha256.New, []byte("gt_key"))
			mac.Write([]byte("lot_123"))
			expectSig := hex.EncodeToString(mac.Sum(nil))
			if r.URL.Query().Get("captcha_id") == "gt_id" &&
				r.FormValue("lot_number") == "lot_123" &&
				r.FormValue("sign_token") == expectSig &&
				r.FormValue("captcha_output") == "out_ok" {
				_, _ = w.Write([]byte(`{"result":"success"}`))
				return
			}
			_, _ = w.Write([]byte(`{"result":"fail"}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer ts.Close()

	svc := NewService(nil, nil)
	svc.HTTPClient = ts.Client()
	svc.Endpoints = Endpoints{
		TurnstileURL: ts.URL + "/turnstile",
		ReCAPTCHAURL: ts.URL + "/recaptcha",
		HCaptchaURL:  ts.URL + "/hcaptcha",
		GeetestURL:   ts.URL + "/geetest",
	}
	ctx := context.Background()

	if err := svc.verifyTurnstile(ctx, "ts_sec", "ok", "127.0.0.1"); err != nil {
		t.Fatalf("turnstile 有效应通过: %v", err)
	}
	if err := svc.verifyTurnstile(ctx, "ts_sec", "bad", "127.0.0.1"); !errors.Is(err, ErrCaptchaFailed) {
		t.Fatalf("turnstile 无效应拒绝: %v", err)
	}

	if err := svc.verifyReCAPTCHA(ctx, "rc_sec", "v3_high", "127.0.0.1", "v3", SceneLogin, 0.5); err != nil {
		t.Fatalf("recaptcha v3 高分且 action 匹配应通过: %v", err)
	}
	if err := svc.verifyReCAPTCHA(ctx, "rc_sec", "v3_low", "127.0.0.1", "v3", SceneLogin, 0.5); !errors.Is(err, ErrCaptchaFailed) {
		t.Fatalf("recaptcha v3 低分应拒绝: %v", err)
	}

	if err := svc.verifyHCaptcha(ctx, "hc_sec", "ok", "127.0.0.1"); err != nil {
		t.Fatalf("hcaptcha 有效应通过: %v", err)
	}
	if err := svc.verifyHCaptcha(ctx, "hc_sec", "bad", "127.0.0.1"); !errors.Is(err, ErrCaptchaFailed) {
		t.Fatalf("hcaptcha 无效应拒绝: %v", err)
	}

	if err := svc.verifyGeetest(ctx, "gt_id", "gt_key", &Submission{
		Provider: ProviderGeetest, LotNumber: "lot_123", CaptchaOutput: "out_ok", PassToken: "pt", GenTime: "123",
	}); err != nil {
		t.Fatalf("geetest 有效应通过: %v", err)
	}
	if err := svc.verifyGeetest(ctx, "gt_id", "gt_key", &Submission{
		Provider: ProviderGeetest, LotNumber: "lot_123", CaptchaOutput: "out_bad", PassToken: "pt", GenTime: "123",
	}); !errors.Is(err, ErrCaptchaFailed) {
		t.Fatalf("geetest 无效应拒绝: %v", err)
	}
}

func TestVerifyReCAPTCHAv3ActionMismatch(t *testing.T) {
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		w.Header().Set("Content-Type", "application/json")
		switch r.FormValue("response") {
		case "match":
			_, _ = w.Write([]byte(`{"success":true,"score":0.9,"action":"login"}`))
		case "match_case":
			_, _ = w.Write([]byte(`{"success":true,"score":0.9,"action":"LOGIN"}`))
		case "mismatch":
			_, _ = w.Write([]byte(`{"success":true,"score":0.95,"action":"register"}`))
		case "empty":
			_, _ = w.Write([]byte(`{"success":true,"score":0.95,"action":""}`))
		default:
			_, _ = w.Write([]byte(`{"success":false}`))
		}
	}))
	defer ts.Close()

	svc := NewService(nil, nil)
	svc.HTTPClient = ts.Client()
	svc.Endpoints.ReCAPTCHAURL = ts.URL

	ctx := context.Background()
	if err := svc.verifyReCAPTCHA(ctx, "sec", "match", "203.0.113.1", "v3", SceneLogin, 0.5); err != nil {
		t.Fatalf("action 匹配应通过: %v", err)
	}
	if err := svc.verifyReCAPTCHA(ctx, "sec", "match_case", "203.0.113.1", "v3", SceneLogin, 0.5); err != nil {
		t.Fatalf("action 大小写不敏感匹配应通过: %v", err)
	}
	if err := svc.verifyReCAPTCHA(ctx, "sec", "mismatch", "203.0.113.1", "v3", SceneLogin, 0.5); !errors.Is(err, ErrCaptchaFailed) {
		t.Fatalf("action 不匹配应拒绝防重放: %v", err)
	}
	if err := svc.verifyReCAPTCHA(ctx, "sec", "empty", "203.0.113.1", "v3", SceneLogin, 0.5); !errors.Is(err, ErrCaptchaFailed) {
		t.Fatalf("空 action 应拒绝: %v", err)
	}
	// v2 模式不校验 action
	if err := svc.verifyReCAPTCHA(ctx, "sec", "mismatch", "203.0.113.1", "v2", SceneLogin, 0.5); err != nil {
		t.Fatalf("v2 模式不应因 action 不匹配拒绝: %v", err)
	}
}
