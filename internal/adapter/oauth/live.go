package oauth

import (
	"context"
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/linketic/linketic/internal/platform/domainx"
)

const (
	defaultGoogleJWKSURL      = "https://www.googleapis.com/oauth2/v3/certs"
	defaultGoogleTokenInfoURL = "https://oauth2.googleapis.com/tokeninfo"
	defaultGoogleUserInfoURL  = "https://www.googleapis.com/oauth2/v3/userinfo"
	defaultGitHubTokenURL     = "https://github.com/login/oauth/access_token"
	defaultGitHubAPIBaseURL   = "https://api.github.com"
	defaultJWKSCacheTTL       = 1 * time.Hour
	jwksRefreshCooldown       = 30 * time.Second
	minGoogleRSAModulusBits   = 2048
	clockSkewTolerance        = 30 * time.Second
)

var maxAgeRe = regexp.MustCompile(`max-age=(\d+)`)

// LiveConfig 定义真实 Google / GitHub OAuth 适配器参数。
type LiveConfig struct {
	GoogleClientID               string
	GoogleJWKSURL                string // 默认 https://www.googleapis.com/oauth2/v3/certs
	GoogleTokenInfoURL           string // 默认 https://oauth2.googleapis.com/tokeninfo
	GoogleUserInfoURL            string // 默认 https://www.googleapis.com/oauth2/v3/userinfo
	AllowAccessTokenWithoutNonce bool   // 仅在显式允许无 nonce access_token 校验时开启
	GitHubClientID               string
	GitHubClientSecret           string
	GitHubRedirectURL            string
	GitHubTokenURL               string // 默认 https://github.com/login/oauth/access_token
	GitHubAPIBaseURL             string // 默认 https://api.github.com
	HTTPClient                   *http.Client
}

type jwkDoc struct {
	Keys []jwkKey `json:"keys"`
}

type jwkKey struct {
	Kty string `json:"kty"`
	Kid string `json:"kid"`
	Use string `json:"use"`
	Alg string `json:"alg"`
	N   string `json:"n"`
	E   string `json:"e"`
}

// LiveProvider 实现真实 Google ID Token (RS256/JWKS) 与 GitHub OAuth PKCE 校验。
type LiveProvider struct {
	cfg        LiveConfig
	httpClient *http.Client

	mu            sync.RWMutex
	refreshMu     sync.Mutex
	jwks          map[string]*rsa.PublicKey
	jwksExpAt     time.Time
	jwksLastFetch time.Time
}

// NewLiveProvider 创建真实 OAuth 适配器；至少需配置 Google 或 GitHub 一组凭证。
func NewLiveProvider(cfg LiveConfig) (*LiveProvider, error) {
	cfg.GoogleClientID = strings.TrimSpace(cfg.GoogleClientID)
	cfg.GoogleJWKSURL = strings.TrimSpace(cfg.GoogleJWKSURL)
	if cfg.GoogleJWKSURL == "" {
		cfg.GoogleJWKSURL = defaultGoogleJWKSURL
	}
	cfg.GoogleTokenInfoURL = strings.TrimRight(strings.TrimSpace(cfg.GoogleTokenInfoURL), "/")
	if cfg.GoogleTokenInfoURL == "" {
		cfg.GoogleTokenInfoURL = defaultGoogleTokenInfoURL
	}
	cfg.GoogleUserInfoURL = strings.TrimRight(strings.TrimSpace(cfg.GoogleUserInfoURL), "/")
	if cfg.GoogleUserInfoURL == "" {
		cfg.GoogleUserInfoURL = defaultGoogleUserInfoURL
	}
	cfg.GitHubClientID = strings.TrimSpace(cfg.GitHubClientID)
	cfg.GitHubClientSecret = strings.TrimSpace(cfg.GitHubClientSecret)
	cfg.GitHubRedirectURL = strings.TrimSpace(cfg.GitHubRedirectURL)
	cfg.GitHubTokenURL = strings.TrimRight(strings.TrimSpace(cfg.GitHubTokenURL), "/")
	if cfg.GitHubTokenURL == "" {
		cfg.GitHubTokenURL = defaultGitHubTokenURL
	}
	cfg.GitHubAPIBaseURL = strings.TrimRight(strings.TrimSpace(cfg.GitHubAPIBaseURL), "/")
	if cfg.GitHubAPIBaseURL == "" {
		cfg.GitHubAPIBaseURL = defaultGitHubAPIBaseURL
	}

	if cfg.GoogleClientID == "" && (cfg.GitHubClientID == "" || cfg.GitHubClientSecret == "") {
		return nil, errors.New("live OAuth 适配器至少需要配置 GoogleClientID 或 GitHubClientID/GitHubClientSecret")
	}

	hc := cfg.HTTPClient
	if hc == nil {
		hc = domainx.NewSSRFSafeHTTPClient(nil, 10*time.Second, nil)
	}
	return &LiveProvider{
		cfg:        cfg,
		httpClient: hc,
		jwks:       make(map[string]*rsa.PublicKey),
	}, nil
}

func (p *LiveProvider) Mode() string { return "live" }

// PKCEChallengeS256 将随机 code_verifier 转为符合 RFC 7636 的 S256 code_challenge（BASE64URL-no-pad(SHA256(verifier))）。
func PKCEChallengeS256(verifier string) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(verifier)))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

// BuildAuthURL 构造真实的 Google / GitHub OAuth 授权跳转地址。
func (p *LiveProvider) BuildAuthURL(provider, state, nonce, codeChallenge string) (string, error) {
	state = strings.TrimSpace(state)
	if state == "" {
		return "", errors.New("缺少 OAuth state 参数")
	}
	switch strings.ToLower(strings.TrimSpace(provider)) {
	case "github":
		if p.cfg.GitHubClientID == "" {
			return "", errors.New("未配置 GitHub OAuth Client ID")
		}
		q := url.Values{}
		q.Set("client_id", p.cfg.GitHubClientID)
		q.Set("state", state)
		q.Set("scope", "read:user user:email")
		if p.cfg.GitHubRedirectURL != "" {
			q.Set("redirect_uri", p.cfg.GitHubRedirectURL)
		}
		if strings.TrimSpace(codeChallenge) != "" {
			q.Set("code_challenge", strings.TrimSpace(codeChallenge))
			q.Set("code_challenge_method", "S256")
		}
		return "https://github.com/login/oauth/authorize?" + q.Encode(), nil
	case "google":
		if p.cfg.GoogleClientID == "" {
			return "", errors.New("未配置 Google OAuth Client ID")
		}
		q := url.Values{}
		q.Set("client_id", p.cfg.GoogleClientID)
		q.Set("response_type", "code")
		q.Set("scope", "openid email profile")
		q.Set("state", state)
		if strings.TrimSpace(nonce) != "" {
			q.Set("nonce", strings.TrimSpace(nonce))
		}
		if strings.TrimSpace(codeChallenge) != "" {
			q.Set("code_challenge", strings.TrimSpace(codeChallenge))
			q.Set("code_challenge_method", "S256")
		}
		return "https://accounts.google.com/o/oauth2/v2/auth?" + q.Encode(), nil
	default:
		return "", fmt.Errorf("不支持的社交登录提供商: %s", provider)
	}
}

// VerifyGoogle 验证 Google 凭据（双通道）：
// 1. 三段式 ID Token (JWT)：RS256 + JWKS + iss/aud/exp/nbf/nonce；
// 2. Access Token（ya29. 或 access_token: 前缀）：tokeninfo 校验 aud/azp 与过期时间 + userinfo 读取身份。
func (p *LiveProvider) VerifyGoogle(ctx context.Context, credential, expectedNonce string) (VerifiedIdentity, error) {
	if p.cfg.GoogleClientID == "" {
		return VerifiedIdentity{}, errors.New("未配置 Google Client ID")
	}
	raw := strings.TrimSpace(credential)
	if strings.HasPrefix(raw, "access_token:") {
		if strings.TrimSpace(expectedNonce) != "" && !p.cfg.AllowAccessTokenWithoutNonce {
			return VerifiedIdentity{}, errors.New("当前流程要求携带 nonce 的 Google ID Token，拒绝使用无 nonce access_token")
		}
		token := strings.TrimSpace(strings.TrimPrefix(raw, "access_token:"))
		return p.verifyGoogleAccessToken(ctx, token)
	}
	if strings.HasPrefix(raw, "ya29.") {
		if strings.TrimSpace(expectedNonce) != "" && !p.cfg.AllowAccessTokenWithoutNonce {
			return VerifiedIdentity{}, errors.New("当前流程要求携带 nonce 的 Google ID Token，拒绝使用无 nonce access_token")
		}
		return p.verifyGoogleAccessToken(ctx, raw)
	}
	parts := strings.Split(raw, ".")
	if len(parts) != 3 {
		return VerifiedIdentity{}, errors.New("Google ID Token 格式无效")
	}

	hdrBytes, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return VerifiedIdentity{}, errors.New("Google ID Token 头部解码失败")
	}
	var hdr struct {
		Alg string `json:"alg"`
		Kid string `json:"kid"`
	}
	if err := json.Unmarshal(hdrBytes, &hdr); err != nil {
		return VerifiedIdentity{}, errors.New("Google ID Token 头部解析失败")
	}
	if hdr.Alg != "RS256" || strings.TrimSpace(hdr.Kid) == "" {
		return VerifiedIdentity{}, errors.New("Google ID Token 仅支持 RS256 且必须包含 kid")
	}

	pubKey, err := p.getGooglePublicKey(ctx, hdr.Kid)
	if err != nil {
		return VerifiedIdentity{}, err
	}

	sigBytes, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return VerifiedIdentity{}, errors.New("Google ID Token 签名解码失败")
	}
	signedDigest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if err := rsa.VerifyPKCS1v15(pubKey, crypto.SHA256, signedDigest[:], sigBytes); err != nil {
		return VerifiedIdentity{}, errors.New("Google ID Token 签名校验失败")
	}

	payloadBytes, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return VerifiedIdentity{}, errors.New("Google ID Token 载荷解码失败")
	}
	var claims struct {
		Iss           string          `json:"iss"`
		Aud           json.RawMessage `json:"aud"`
		Sub           string          `json:"sub"`
		Email         string          `json:"email"`
		EmailVerified bool            `json:"email_verified"`
		Name          string          `json:"name"`
		Nonce         string          `json:"nonce"`
		Exp           int64           `json:"exp"`
		Nbf           int64           `json:"nbf"`
	}
	if err := json.Unmarshal(payloadBytes, &claims); err != nil {
		return VerifiedIdentity{}, errors.New("Google ID Token 载荷解析失败")
	}

	if claims.Iss != "accounts.google.com" && claims.Iss != "https://accounts.google.com" {
		return VerifiedIdentity{}, errors.New("Google ID Token iss 无效")
	}
	if !matchAudience(claims.Aud, p.cfg.GoogleClientID) {
		return VerifiedIdentity{}, errors.New("Google ID Token aud 不匹配")
	}
	now := time.Now().UTC()
	if claims.Exp <= 0 || now.After(time.Unix(claims.Exp, 0).Add(clockSkewTolerance)) {
		return VerifiedIdentity{}, errors.New("Google ID Token 已过期")
	}
	if claims.Nbf > 0 && now.Before(time.Unix(claims.Nbf, 0).Add(-clockSkewTolerance)) {
		return VerifiedIdentity{}, errors.New("Google ID Token 尚未生效")
	}
	if expectedNonce != "" && claims.Nonce != expectedNonce {
		return VerifiedIdentity{}, errors.New("Google ID Token nonce 不匹配")
	}
	sub := strings.TrimSpace(claims.Sub)
	if sub == "" {
		return VerifiedIdentity{}, errors.New("Google ID Token 缺少 sub")
	}

	email := strings.ToLower(strings.TrimSpace(claims.Email))
	verified := claims.EmailVerified && email != ""
	authoritative := false
	if verified {
		if idx := strings.LastIndex(email, "@"); idx > 0 {
			domain := email[idx+1:]
			if domain == "gmail.com" || domain == "googlemail.com" {
				authoritative = true
			}
		}
	}
	displayName := strings.TrimSpace(claims.Name)
	if displayName == "" && email != "" {
		displayName = strings.Split(email, "@")[0]
	}
	if displayName == "" {
		displayName = sub
	}

	return VerifiedIdentity{
		Provider:           "google",
		Subject:            sub,
		Email:              email,
		EmailVerified:      verified,
		AuthoritativeEmail: authoritative,
		DisplayName:        displayName,
	}, nil
}

// verifyGoogleAccessToken 通过 Google tokeninfo + userinfo 双重校验 access_token 并严格核对 aud/azp 与过期。
func (p *LiveProvider) verifyGoogleAccessToken(ctx context.Context, accessToken string) (VerifiedIdentity, error) {
	if accessToken == "" {
		return VerifiedIdentity{}, errors.New("Google access_token 不能为空")
	}
	tiURL := p.cfg.GoogleTokenInfoURL + "?access_token=" + url.QueryEscape(accessToken)
	tiReq, err := http.NewRequestWithContext(ctx, http.MethodGet, tiURL, nil)
	if err != nil {
		return VerifiedIdentity{}, err
	}
	tiResp, err := p.httpClient.Do(tiReq)
	if err != nil {
		return VerifiedIdentity{}, fmt.Errorf("校验 Google access_token 失败: %w", err)
	}
	defer func() { _ = tiResp.Body.Close() }()
	if tiResp.StatusCode != http.StatusOK {
		return VerifiedIdentity{}, errors.New("Google access_token 无效或已过期")
	}
	var ti struct {
		Aud           string `json:"aud"`
		Azp           string `json:"azp"`
		Exp           string `json:"exp"`
		ExpiresIn     string `json:"expires_in"`
		Sub           string `json:"sub"`
		Email         string `json:"email"`
		EmailVerified string `json:"email_verified"`
	}
	if err := json.NewDecoder(io.LimitReader(tiResp.Body, 64*1024)).Decode(&ti); err != nil {
		return VerifiedIdentity{}, errors.New("解析 Google tokeninfo 响应失败")
	}
	audMatched := strings.TrimSpace(ti.Aud) == p.cfg.GoogleClientID || strings.TrimSpace(ti.Azp) == p.cfg.GoogleClientID
	if !audMatched {
		return VerifiedIdentity{}, errors.New("Google access_token aud/azp 不匹配")
	}
	now := time.Now().UTC()
	if expUnix, eErr := strconv.ParseInt(strings.TrimSpace(ti.Exp), 10, 64); eErr == nil && expUnix > 0 {
		if now.After(time.Unix(expUnix, 0).Add(clockSkewTolerance)) {
			return VerifiedIdentity{}, errors.New("Google access_token 已过期")
		}
	} else if expIn, eErr := strconv.ParseInt(strings.TrimSpace(ti.ExpiresIn), 10, 64); eErr == nil && expIn <= 0 {
		return VerifiedIdentity{}, errors.New("Google access_token 已过期")
	}

	uiReq, err := http.NewRequestWithContext(ctx, http.MethodGet, p.cfg.GoogleUserInfoURL, nil)
	if err != nil {
		return VerifiedIdentity{}, err
	}
	uiReq.Header.Set("Authorization", "Bearer "+accessToken)
	uiResp, err := p.httpClient.Do(uiReq)
	if err != nil {
		return VerifiedIdentity{}, fmt.Errorf("读取 Google 用户信息失败: %w", err)
	}
	defer func() { _ = uiResp.Body.Close() }()
	if uiResp.StatusCode != http.StatusOK {
		return VerifiedIdentity{}, fmt.Errorf("Google userinfo 返回 HTTP %d", uiResp.StatusCode)
	}
	var ui struct {
		Sub           string `json:"sub"`
		Email         string `json:"email"`
		EmailVerified bool   `json:"email_verified"`
		Name          string `json:"name"`
	}
	if err := json.NewDecoder(io.LimitReader(uiResp.Body, 64*1024)).Decode(&ui); err != nil {
		return VerifiedIdentity{}, errors.New("解析 Google userinfo 响应失败")
	}
	sub := strings.TrimSpace(ui.Sub)
	if sub == "" {
		sub = strings.TrimSpace(ti.Sub)
	}
	if sub == "" {
		return VerifiedIdentity{}, errors.New("Google userinfo 缺少 sub")
	}
	email := strings.ToLower(strings.TrimSpace(ui.Email))
	if email == "" {
		email = strings.ToLower(strings.TrimSpace(ti.Email))
	}
	emailVerified := ui.EmailVerified || strings.EqualFold(strings.TrimSpace(ti.EmailVerified), "true")
	verified := emailVerified && email != ""
	authoritative := false
	if verified {
		if idx := strings.LastIndex(email, "@"); idx > 0 {
			domain := email[idx+1:]
			if domain == "gmail.com" || domain == "googlemail.com" {
				authoritative = true
			}
		}
	}
	displayName := strings.TrimSpace(ui.Name)
	if displayName == "" && email != "" {
		displayName = strings.Split(email, "@")[0]
	}
	if displayName == "" {
		displayName = sub
	}
	return VerifiedIdentity{
		Provider:           "google",
		Subject:            sub,
		Email:              email,
		EmailVerified:      verified,
		AuthoritativeEmail: authoritative,
		DisplayName:        displayName,
	}, nil
}

func matchAudience(raw json.RawMessage, want string) bool {
	var single string
	if err := json.Unmarshal(raw, &single); err == nil {
		return single == want
	}
	var list []string
	if err := json.Unmarshal(raw, &list); err == nil {
		for _, a := range list {
			if a == want {
				return true
			}
		}
	}
	return false
}

func (p *LiveProvider) getGooglePublicKey(ctx context.Context, kid string) (*rsa.PublicKey, error) {
	now := time.Now().UTC()
	p.mu.RLock()
	if now.Before(p.jwksExpAt) {
		if k, ok := p.jwks[kid]; ok {
			p.mu.RUnlock()
			return k, nil
		}
	}
	lastFetch := p.jwksLastFetch
	p.mu.RUnlock()

	// 单飞锁 + 刷新冷却，防止未知 kid 触发上游 JWKS 放大打击
	p.refreshMu.Lock()
	defer p.refreshMu.Unlock()

	now = time.Now().UTC()
	p.mu.RLock()
	if now.Before(p.jwksExpAt) {
		if k, ok := p.jwks[kid]; ok {
			p.mu.RUnlock()
			return k, nil
		}
	}
	recentFetch := !p.jwksLastFetch.IsZero() && now.Sub(p.jwksLastFetch) < jwksRefreshCooldown
	p.mu.RUnlock()
	if recentFetch && lastFetch.Equal(p.jwksLastFetch) {
		return nil, errors.New("未在 Google JWKS 中找到匹配的签名公钥（刷新冷却中）")
	}
	if recentFetch {
		p.mu.RLock()
		k, ok := p.jwks[kid]
		p.mu.RUnlock()
		if ok {
			return k, nil
		}
		return nil, errors.New("未在 Google JWKS 中找到匹配的签名公钥（刷新冷却中）")
	}

	if err := p.refreshGoogleJWKS(ctx); err != nil {
		// 刷新失败同样记录冷却时间戳，防止上游故障期间未知 kid 持续串行击穿上游
		p.mu.Lock()
		p.jwksLastFetch = time.Now().UTC()
		p.mu.Unlock()
		return nil, err
	}
	p.mu.RLock()
	defer p.mu.RUnlock()
	k, ok := p.jwks[kid]
	if !ok {
		return nil, errors.New("未在 Google JWKS 中找到匹配的签名公钥")
	}
	return k, nil
}

func (p *LiveProvider) refreshGoogleJWKS(ctx context.Context) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, p.cfg.GoogleJWKSURL, nil)
	if err != nil {
		return err
	}
	resp, err := p.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("拉取 Google JWKS 失败: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("Google JWKS 返回 HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 512*1024))
	if err != nil {
		return err
	}
	var doc jwkDoc
	if err := json.Unmarshal(body, &doc); err != nil {
		return fmt.Errorf("解析 Google JWKS 失败: %w", err)
	}
	nextKeys := make(map[string]*rsa.PublicKey, len(doc.Keys))
	for _, k := range doc.Keys {
		if k.Kty != "RSA" || strings.TrimSpace(k.Kid) == "" || k.N == "" || k.E == "" {
			continue
		}
		if k.Use != "" && k.Use != "sig" {
			continue
		}
		if k.Alg != "" && k.Alg != "RS256" {
			continue
		}
		nb, err := base64.RawURLEncoding.DecodeString(k.N)
		if err != nil {
			continue
		}
		eb, err := base64.RawURLEncoding.DecodeString(k.E)
		if err != nil {
			continue
		}
		eVal := 0
		for _, b := range eb {
			eVal = (eVal << 8) | int(b)
		}
		if eVal <= 1 {
			continue
		}
		mod := new(big.Int).SetBytes(nb)
		if mod.BitLen() < minGoogleRSAModulusBits {
			continue
		}
		nextKeys[k.Kid] = &rsa.PublicKey{
			N: mod,
			E: eVal,
		}
	}
	if len(nextKeys) == 0 {
		return errors.New("Google JWKS 未包含可用 RSA 公钥")
	}

	ttl := defaultJWKSCacheTTL
	if cc := resp.Header.Get("Cache-Control"); cc != "" {
		if m := maxAgeRe.FindStringSubmatch(cc); len(m) == 2 {
			if sec, err := strconv.Atoi(m[1]); err == nil && sec > 0 {
				ttl = time.Duration(sec) * time.Second
			}
		}
	}
	now := time.Now().UTC()
	p.mu.Lock()
	p.jwks = nextKeys
	p.jwksExpAt = now.Add(ttl)
	p.jwksLastFetch = now
	p.mu.Unlock()
	return nil
}

// ExchangeGitHub 使用授权码与 PKCE code_verifier 换取 GitHub token 并读取权威邮箱。
func (p *LiveProvider) ExchangeGitHub(ctx context.Context, code, codeVerifier string) (VerifiedIdentity, error) {
	if p.cfg.GitHubClientID == "" || p.cfg.GitHubClientSecret == "" {
		return VerifiedIdentity{}, errors.New("未配置 GitHub OAuth 凭证")
	}
	code = strings.TrimSpace(code)
	codeVerifier = strings.TrimSpace(codeVerifier)
	if code == "" || codeVerifier == "" {
		return VerifiedIdentity{}, errors.New("缺少 GitHub 授权码或 PKCE verifier")
	}

	form := url.Values{}
	form.Set("client_id", p.cfg.GitHubClientID)
	form.Set("client_secret", p.cfg.GitHubClientSecret)
	form.Set("code", code)
	form.Set("code_verifier", codeVerifier)
	if p.cfg.GitHubRedirectURL != "" {
		form.Set("redirect_uri", p.cfg.GitHubRedirectURL)
	}
	tReq, err := http.NewRequestWithContext(ctx, http.MethodPost, p.cfg.GitHubTokenURL, strings.NewReader(form.Encode()))
	if err != nil {
		return VerifiedIdentity{}, err
	}
	tReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	tReq.Header.Set("Accept", "application/json")

	tResp, err := p.httpClient.Do(tReq)
	if err != nil {
		return VerifiedIdentity{}, fmt.Errorf("交换 GitHub token 失败: %w", err)
	}
	defer func() { _ = tResp.Body.Close() }()
	if tResp.StatusCode != http.StatusOK {
		return VerifiedIdentity{}, fmt.Errorf("GitHub token 端点返回 HTTP %d", tResp.StatusCode)
	}
	var tokenRes struct {
		AccessToken string `json:"access_token"`
		Error       string `json:"error"`
		ErrorDesc   string `json:"error_description"`
	}
	if err := json.NewDecoder(io.LimitReader(tResp.Body, 64*1024)).Decode(&tokenRes); err != nil {
		return VerifiedIdentity{}, errors.New("解析 GitHub token 响应失败")
	}
	if tokenRes.AccessToken == "" {
		msg := strings.TrimSpace(tokenRes.ErrorDesc)
		if msg == "" {
			msg = strings.TrimSpace(tokenRes.Error)
		}
		if msg == "" {
			msg = "未返回 access_token"
		}
		return VerifiedIdentity{}, fmt.Errorf("GitHub 授权失败: %s", msg)
	}

	// 读取 /user
	uReq, err := http.NewRequestWithContext(ctx, http.MethodGet, p.cfg.GitHubAPIBaseURL+"/user", nil)
	if err != nil {
		return VerifiedIdentity{}, err
	}
	uReq.Header.Set("Authorization", "Bearer "+tokenRes.AccessToken)
	uReq.Header.Set("Accept", "application/vnd.github+json")
	uResp, err := p.httpClient.Do(uReq)
	if err != nil {
		return VerifiedIdentity{}, fmt.Errorf("读取 GitHub 用户资料失败: %w", err)
	}
	defer func() { _ = uResp.Body.Close() }()
	if uResp.StatusCode != http.StatusOK {
		return VerifiedIdentity{}, fmt.Errorf("GitHub /user 返回 HTTP %d", uResp.StatusCode)
	}
	var ghUser struct {
		ID    int64  `json:"id"`
		Login string `json:"login"`
		Name  string `json:"name"`
	}
	if err := json.NewDecoder(io.LimitReader(uResp.Body, 64*1024)).Decode(&ghUser); err != nil {
		return VerifiedIdentity{}, errors.New("解析 GitHub /user 响应失败")
	}
	if ghUser.ID <= 0 {
		return VerifiedIdentity{}, errors.New("GitHub 用户 ID 无效")
	}

	// 读取 /user/emails，仅接受 primary && verified 且非 noreply
	eReq, err := http.NewRequestWithContext(ctx, http.MethodGet, p.cfg.GitHubAPIBaseURL+"/user/emails", nil)
	if err != nil {
		return VerifiedIdentity{}, err
	}
	eReq.Header.Set("Authorization", "Bearer "+tokenRes.AccessToken)
	eReq.Header.Set("Accept", "application/vnd.github+json")
	eResp, err := p.httpClient.Do(eReq)
	var chosenEmail string
	if err == nil {
		defer func() { _ = eResp.Body.Close() }()
		if eResp.StatusCode == http.StatusOK {
			var emails []struct {
				Email    string `json:"email"`
				Primary  bool   `json:"primary"`
				Verified bool   `json:"verified"`
			}
			if decErr := json.NewDecoder(io.LimitReader(eResp.Body, 128*1024)).Decode(&emails); decErr == nil {
				for _, em := range emails {
					addr := strings.ToLower(strings.TrimSpace(em.Email))
					if em.Primary && em.Verified && addr != "" && !strings.HasSuffix(addr, "@users.noreply.github.com") {
						chosenEmail = addr
						break
					}
				}
			}
		}
	}

	displayName := strings.TrimSpace(ghUser.Name)
	if displayName == "" {
		displayName = strings.TrimSpace(ghUser.Login)
	}
	if displayName == "" {
		displayName = fmt.Sprintf("github-%d", ghUser.ID)
	}

	return VerifiedIdentity{
		Provider:           "github",
		Subject:            strconv.FormatInt(ghUser.ID, 10),
		Email:              chosenEmail,
		EmailVerified:      chosenEmail != "",
		AuthoritativeEmail: chosenEmail != "",
		DisplayName:        displayName,
	}, nil
}
