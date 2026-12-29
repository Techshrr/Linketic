package captcha

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"
)

const (
	defaultTurnstileURL = "https://challenges.cloudflare.com/turnstile/v0/siteverify"
	defaultReCAPTCHAURL = "https://www.google.com/recaptcha/api/siteverify"
	defaultHCaptchaURL  = "https://api.hcaptcha.com/siteverify"
	defaultGeetestURL   = "https://gcaptcha4.geetest.com/validate"
)

func (s *Service) postVerifyForm(ctx context.Context, endpoint string, form url.Values, out any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	cli := s.HTTPClient
	if cli == nil {
		cli = http.DefaultClient
	}
	resp, err := cli.Do(req)
	if err != nil {
		return ErrCaptchaFailed
	}
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
	if err != nil || resp.StatusCode != http.StatusOK {
		return ErrCaptchaFailed
	}
	if err := json.Unmarshal(body, out); err != nil {
		return ErrCaptchaFailed
	}
	return nil
}

func (s *Service) verifyTurnstile(ctx context.Context, secret, token, remoteIP string) error {
	token = strings.TrimSpace(token)
	if strings.TrimSpace(secret) == "" || token == "" {
		return ErrCaptchaRequired
	}
	endpoint := strings.TrimSpace(s.Endpoints.TurnstileURL)
	if endpoint == "" {
		endpoint = defaultTurnstileURL
	}
	form := url.Values{}
	form.Set("secret", secret)
	form.Set("response", token)
	if remoteIP != "" {
		form.Set("remoteip", remoteIP)
	}
	var out struct {
		Success bool `json:"success"`
	}
	if err := s.postVerifyForm(ctx, endpoint, form, &out); err != nil || !out.Success {
		return ErrCaptchaFailed
	}
	return nil
}

func (s *Service) verifyReCAPTCHA(ctx context.Context, secret, token, remoteIP, mode, expectedAction string, minScore float64) error {
	token = strings.TrimSpace(token)
	if strings.TrimSpace(secret) == "" || token == "" {
		return ErrCaptchaRequired
	}
	endpoint := strings.TrimSpace(s.Endpoints.ReCAPTCHAURL)
	if endpoint == "" {
		endpoint = defaultReCAPTCHAURL
	}
	form := url.Values{}
	form.Set("secret", secret)
	form.Set("response", token)
	if remoteIP != "" {
		form.Set("remoteip", remoteIP)
	}
	var out struct {
		Success bool    `json:"success"`
		Score   float64 `json:"score"`
		Action  string  `json:"action"`
	}
	if err := s.postVerifyForm(ctx, endpoint, form, &out); err != nil || !out.Success {
		return ErrCaptchaFailed
	}
	if mode == "v3" {
		if want := strings.TrimSpace(expectedAction); want != "" {
			if !strings.EqualFold(strings.TrimSpace(out.Action), want) {
				return ErrCaptchaFailed
			}
		}
		threshold := minScore
		if threshold <= 0 {
			threshold = 0.5
		}
		if out.Score < threshold {
			return ErrCaptchaFailed
		}
	}
	return nil
}

func (s *Service) verifyHCaptcha(ctx context.Context, secret, token, remoteIP string) error {
	token = strings.TrimSpace(token)
	if strings.TrimSpace(secret) == "" || token == "" {
		return ErrCaptchaRequired
	}
	endpoint := strings.TrimSpace(s.Endpoints.HCaptchaURL)
	if endpoint == "" {
		endpoint = defaultHCaptchaURL
	}
	form := url.Values{}
	form.Set("secret", secret)
	form.Set("response", token)
	if remoteIP != "" {
		form.Set("remoteip", remoteIP)
	}
	var out struct {
		Success bool `json:"success"`
	}
	if err := s.postVerifyForm(ctx, endpoint, form, &out); err != nil || !out.Success {
		return ErrCaptchaFailed
	}
	return nil
}

func (s *Service) verifyGeetest(ctx context.Context, captchaID, captchaKey string, sub *Submission) error {
	captchaID = strings.TrimSpace(captchaID)
	captchaKey = strings.TrimSpace(captchaKey)
	lotNumber := strings.TrimSpace(sub.LotNumber)
	captchaOutput := strings.TrimSpace(sub.CaptchaOutput)
	passToken := strings.TrimSpace(sub.PassToken)
	genTime := strings.TrimSpace(sub.GenTime)
	if captchaID == "" || captchaKey == "" || lotNumber == "" || captchaOutput == "" || passToken == "" || genTime == "" {
		return ErrCaptchaRequired
	}

	mac := hmac.New(sha256.New, []byte(captchaKey))
	mac.Write([]byte(lotNumber))
	signToken := hex.EncodeToString(mac.Sum(nil))

	base := strings.TrimSpace(s.Endpoints.GeetestURL)
	if base == "" {
		base = defaultGeetestURL
	}
	endpoint := base + "?captcha_id=" + url.QueryEscape(captchaID)

	form := url.Values{}
	form.Set("lot_number", lotNumber)
	form.Set("captcha_output", captchaOutput)
	form.Set("pass_token", passToken)
	form.Set("gen_time", genTime)
	form.Set("sign_token", signToken)

	var out struct {
		Result string `json:"result"`
	}
	if err := s.postVerifyForm(ctx, endpoint, form, &out); err != nil || out.Result != "success" {
		return ErrCaptchaFailed
	}
	return nil
}
