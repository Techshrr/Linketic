package auth

import (
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/linketic/linketic/internal/captcha"
	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/jsonx"
)

// HandleCaptchaConfig 处理 GET /api/v1/auth/captcha/config?scene=login|register|forgot_password。
func (s *Service) HandleCaptchaConfig(w http.ResponseWriter, r *http.Request) {
	scene := strings.TrimSpace(r.URL.Query().Get("scene"))
	if scene == "" {
		scene = captcha.SceneLogin
	}
	if s.Captcha == nil {
		httpx.WriteJSON(w, http.StatusOK, captcha.PublicConfig{
			Provider:       captcha.ProviderNone,
			ActiveProvider: captcha.ProviderNone,
			Enabled:        false,
			Scenes:         map[string]bool{},
		})
		return
	}
	cfg, err := s.Captcha.GetPublicConfig(r.Context(), scene)
	if err != nil {
		if errors.Is(err, captcha.ErrInvalidScene) {
			httpapi.WriteBadRequest(w, r, err.Error(), nil)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, cfg)
}

// CaptchaChallengeInput 为 POST /api/v1/auth/captcha/challenge 入参。
type CaptchaChallengeInput struct {
	Scene string `json:"scene"`
}

// HandleCaptchaChallenge 处理 POST /api/v1/auth/captcha/challenge（返回一次性 SVG 图形验证码）。
func (s *Service) HandleCaptchaChallenge(w http.ResponseWriter, r *http.Request) {
	if !s.checkRateLimit(w, r, "captcha_chal_ip", clientIPKey(r), 60, time.Minute) {
		return
	}
	if s.Captcha == nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	scene := strings.TrimSpace(r.URL.Query().Get("scene"))
	if r.Body != nil && r.ContentLength != 0 {
		var input CaptchaChallengeInput
		if err := jsonx.DecodeStrict(r.Body, &input); err == nil && strings.TrimSpace(input.Scene) != "" {
			scene = strings.TrimSpace(input.Scene)
		}
	}
	if scene == "" {
		scene = captcha.SceneLogin
	}
	chal, err := s.Captcha.CreateBuiltinChallenge(r.Context(), scene)
	if err != nil {
		if errors.Is(err, captcha.ErrInvalidScene) || errors.Is(err, captcha.ErrInvalidProvider) {
			httpapi.WriteBadRequest(w, r, err.Error(), nil)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, chal)
}
