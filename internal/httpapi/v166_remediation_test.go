package httpapi

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/linketic/linketic/internal/platform/config"
)

func TestMailUnsubscribeCSRFExemptViaCustomerRouter(t *testing.T) {
	var hitCount int
	var lastCT string
	var lastBody string

	router := NewCustomerRouter(RouterDeps{
		Config: config.Config{
			AppEnv:      "test",
			Region:      "global",
			WebOrigin:   "https://www.example.com",
			AppOrigin:   "https://app.example.com",
			StaffOrigin: "https://staff.example.com",
		},
		Auth: &stubAuthHandlers{},
		MailUnsubscribe: func(w http.ResponseWriter, r *http.Request) {
			hitCount++
			lastCT = r.Header.Get("Content-Type")
			b, _ := io.ReadAll(r.Body)
			lastBody = string(b)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
		},
	})

	// 1. JSON credentials: omit（无 CSRF Cookie、无 X-CSRF-Token）
	reqJSON := httptest.NewRequest(http.MethodPost, "/api/v1/mail/unsubscribe", bytes.NewBufferString(`{"token":"tok","scope":"category"}`))
	reqJSON.Header.Set("Content-Type", "application/json")
	reqJSON.Header.Set("Origin", "https://app.example.com")
	recJSON := httptest.NewRecorder()
	router.ServeHTTP(recJSON, reqJSON)
	if recJSON.Code != http.StatusOK {
		t.Fatalf("JSON 退订被错误拦截: code=%d body=%s", recJSON.Code, recJSON.Body.String())
	}

	// 2. RFC 8058 One-Click form-urlencoded（无 Origin、无 CSRF Cookie）
	reqForm := httptest.NewRequest(http.MethodPost, "/api/v1/mail/unsubscribe?token=tok", strings.NewReader("List-Unsubscribe=One-Click"))
	reqForm.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	recForm := httptest.NewRecorder()
	router.ServeHTTP(recForm, reqForm)
	if recForm.Code != http.StatusOK {
		t.Fatalf("RFC 8058 表单退订被错误拦截: code=%d body=%s", recForm.Code, recForm.Body.String())
	}
	if hitCount != 2 || !strings.Contains(lastCT, "form-urlencoded") || !strings.Contains(lastBody, "One-Click") {
		t.Fatalf("退订处理器调用异常: hit=%d ct=%q body=%q", hitCount, lastCT, lastBody)
	}
}

func TestClientIPPrefersXFFOverXRealIP(t *testing.T) {
	SetTrustedProxyCIDRs("10.0.0.0/8")
	t.Cleanup(func() { SetTrustedProxyCIDRs("") })

	r := httptest.NewRequest(http.MethodGet, "/", nil)
	r.RemoteAddr = "10.0.0.2:12345"
	r.Header.Set("X-Real-IP", "198.51.100.99")
	r.Header.Set("X-Forwarded-For", "203.0.113.1, 203.0.113.20, 10.0.0.1")
	if got := ClientIP(r); got != "203.0.113.20" {
		t.Fatalf("同时存在 XFF 与 X-Real-IP 时应优先从右向左解析 XFF，期望 203.0.113.20，实际 %q", got)
	}

	// 仅在无 XFF 时回退 X-Real-IP
	rFallback := httptest.NewRequest(http.MethodGet, "/", nil)
	rFallback.RemoteAddr = "10.0.0.2:12345"
	rFallback.Header.Set("X-Real-IP", "198.51.100.88")
	if got := ClientIP(rFallback); got != "198.51.100.88" {
		t.Fatalf("无 XFF 时应回退 X-Real-IP，期望 198.51.100.88，实际 %q", got)
	}
}

func TestIdempotencyReleasesOn401And403(t *testing.T) {
	store := NewMemoryIdempotencyStore()
	calls := 0
	h := Idempotency(store, IdempotencyConfig{})(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		switch calls {
		case 1:
			w.WriteHeader(http.StatusUnauthorized)
		case 2:
			w.WriteHeader(http.StatusForbidden)
		default:
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
		}
	}))

	send := func() *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/api/v1/workspaces/w/resources", strings.NewReader(`{"a":1}`))
		req.Header.Set(IdempotencyHeaderName, "idem-key-123456")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}
	if rec := send(); rec.Code != http.StatusUnauthorized {
		t.Fatalf("第 1 次期望 401，实际 %d", rec.Code)
	}
	if rec := send(); rec.Code != http.StatusForbidden {
		t.Fatalf("401 后幂等键应已释放，第 2 次期望 403，实际 %d", rec.Code)
	}
	if rec := send(); rec.Code != http.StatusOK || rec.Header().Get("X-Idempotency-Replay") != "" {
		t.Fatalf("403 后幂等键应已释放，第 3 次期望新执行 200，实际 %d replay=%q", rec.Code, rec.Header().Get("X-Idempotency-Replay"))
	}
	// 第 4 次 200 已缓存应重放
	if rec := send(); rec.Code != http.StatusOK || rec.Header().Get("X-Idempotency-Replay") != "true" {
		t.Fatalf("200 后幂等键应重放，实际 %d replay=%q", rec.Code, rec.Header().Get("X-Idempotency-Replay"))
	}
	_ = context.Background()
}

type stubAuthHandlers struct {
	AuthHandlers
}

func (s *stubAuthHandlers) RequireSession(next http.Handler) http.Handler { return next }
func (s *stubAuthHandlers) RequireScope(string) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler { return next }
}
func (s *stubAuthHandlers) HandleBootstrap(http.ResponseWriter, *http.Request)              {}
func (s *stubAuthHandlers) HandleGetSession(http.ResponseWriter, *http.Request)             {}
func (s *stubAuthHandlers) HandleCaptchaConfig(http.ResponseWriter, *http.Request)          {}
func (s *stubAuthHandlers) HandleCaptchaChallenge(http.ResponseWriter, *http.Request)       {}
func (s *stubAuthHandlers) HandleListPolicies(http.ResponseWriter, *http.Request)           {}
func (s *stubAuthHandlers) HandleRegister(http.ResponseWriter, *http.Request)               {}
func (s *stubAuthHandlers) HandleVerifyEmail(http.ResponseWriter, *http.Request)            {}
func (s *stubAuthHandlers) HandleCheckEmailVerifyStatus(http.ResponseWriter, *http.Request) {}
func (s *stubAuthHandlers) HandleResendVerification(http.ResponseWriter, *http.Request)     {}
func (s *stubAuthHandlers) HandleLogin(http.ResponseWriter, *http.Request)                  {}
func (s *stubAuthHandlers) HandleLogout(http.ResponseWriter, *http.Request)                 {}
func (s *stubAuthHandlers) HandleLogoutAll(http.ResponseWriter, *http.Request)              {}
func (s *stubAuthHandlers) HandleForgotPassword(http.ResponseWriter, *http.Request)         {}
func (s *stubAuthHandlers) HandleResetPassword(http.ResponseWriter, *http.Request)          {}
func (s *stubAuthHandlers) HandleStepUp(http.ResponseWriter, *http.Request)                 {}
func (s *stubAuthHandlers) HandleVerifyMFA(http.ResponseWriter, *http.Request)              {}
func (s *stubAuthHandlers) HandleCancelClosure(http.ResponseWriter, *http.Request)          {}
func (s *stubAuthHandlers) HandleStartSocial(http.ResponseWriter, *http.Request)            {}
func (s *stubAuthHandlers) HandleGoogleCredential(http.ResponseWriter, *http.Request)       {}
func (s *stubAuthHandlers) HandleGithubExchange(http.ResponseWriter, *http.Request)         {}
func (s *stubAuthHandlers) HandleFinishSignup(http.ResponseWriter, *http.Request)           {}
func (s *stubAuthHandlers) HandleGetMe(http.ResponseWriter, *http.Request)                  {}
func (s *stubAuthHandlers) HandleEditMe(http.ResponseWriter, *http.Request)                 {}
func (s *stubAuthHandlers) HandleChangeEmail(http.ResponseWriter, *http.Request)            {}
func (s *stubAuthHandlers) HandleChangePassword(http.ResponseWriter, *http.Request)         {}
func (s *stubAuthHandlers) HandleUnlinkIdentity(http.ResponseWriter, *http.Request)         {}
func (s *stubAuthHandlers) HandleListSessions(http.ResponseWriter, *http.Request)           {}
func (s *stubAuthHandlers) HandleRevokeSession(http.ResponseWriter, *http.Request)          {}
func (s *stubAuthHandlers) HandleStartMFA(http.ResponseWriter, *http.Request)               {}
func (s *stubAuthHandlers) HandleConfirmMFA(http.ResponseWriter, *http.Request)             {}
func (s *stubAuthHandlers) HandleDisableMFA(http.ResponseWriter, *http.Request)             {}
func (s *stubAuthHandlers) HandleRotateRecoveryCodes(http.ResponseWriter, *http.Request)    {}
func (s *stubAuthHandlers) HandleListNotifications(http.ResponseWriter, *http.Request)      {}
func (s *stubAuthHandlers) HandleReadNotification(http.ResponseWriter, *http.Request)       {}
func (s *stubAuthHandlers) HandleReadAllNotifications(http.ResponseWriter, *http.Request)   {}
func (s *stubAuthHandlers) HandleGetPreferences(http.ResponseWriter, *http.Request)         {}
func (s *stubAuthHandlers) HandleUpdatePreferences(http.ResponseWriter, *http.Request)      {}
func (s *stubAuthHandlers) HandleConsent(http.ResponseWriter, *http.Request)                {}
func (s *stubAuthHandlers) HandlePrivacyRequest(http.ResponseWriter, *http.Request)         {}
func (s *stubAuthHandlers) HandleListPrivacyExports(http.ResponseWriter, *http.Request)     {}
func (s *stubAuthHandlers) HandleDownloadPrivacyExport(http.ResponseWriter, *http.Request)  {}
func (s *stubAuthHandlers) HandleRetryPrivacyExport(http.ResponseWriter, *http.Request)     {}
func (s *stubAuthHandlers) HandlePersonalJob(http.ResponseWriter, *http.Request)            {}
func (s *stubAuthHandlers) HandleCreateAppeal(http.ResponseWriter, *http.Request)           {}
func (s *stubAuthHandlers) HandleListAppeals(http.ResponseWriter, *http.Request)            {}
func (s *stubAuthHandlers) HandleListKeys(http.ResponseWriter, *http.Request)               {}
func (s *stubAuthHandlers) HandleIssueKey(http.ResponseWriter, *http.Request)               {}
func (s *stubAuthHandlers) HandleRevokeKey(http.ResponseWriter, *http.Request)              {}
func (s *stubAuthHandlers) HandleListHooks(http.ResponseWriter, *http.Request)              {}
func (s *stubAuthHandlers) HandleCreateHook(http.ResponseWriter, *http.Request)             {}
func (s *stubAuthHandlers) HandleDeleteHook(http.ResponseWriter, *http.Request)             {}
func (s *stubAuthHandlers) HandleCreateHandoff(http.ResponseWriter, *http.Request)          {}
func (s *stubAuthHandlers) HandleRedeemHandoff(http.ResponseWriter, *http.Request)          {}
