package oauth

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
)

// VerifiedIdentity 表示经过 Google / GitHub 校验后的规范化外部身份。
type VerifiedIdentity struct {
	Provider           string
	Subject            string
	Email              string
	EmailVerified      bool
	AuthoritativeEmail bool
	DisplayName        string
}

// Provider 抽象 Google 凭证验证与 GitHub 授权码交换接口。
type Provider interface {
	VerifyGoogle(ctx context.Context, credential, expectedNonce string) (VerifiedIdentity, error)
	ExchangeGitHub(ctx context.Context, code, codeVerifier string) (VerifiedIdentity, error)
	Mode() string
}

// LocalFixtureProvider 为仅限 development/test 使用的确定性本地社交身份模拟器。
// 生产环境强制拒绝构造（AT-004）。
//
// 测试格式约定：
//   - Google credential:
//     "fixture-google:<subject>:<email>"
//     可选后缀: ":unverified"（EmailVerified=false）或 ":noemail"（无权威邮箱 -> supply_email）
//   - GitHub code:
//     "fixture-github:<numeric_id>:<email>"
//     可选后缀: ":noreply"（noreply 地址 -> supply_email）或 ":noemail"（隐藏邮箱 -> supply_email）
type LocalFixtureProvider struct{}

// NewLocalFixtureProvider 创建本地社交身份模拟器；APP_ENV=production 时拒绝启用。
func NewLocalFixtureProvider(appEnv string) (*LocalFixtureProvider, error) {
	if appEnv == "production" {
		return nil, errors.New("生产环境禁止启用 local_fixture 社交登录适配器")
	}
	return &LocalFixtureProvider{}, nil
}

func (p *LocalFixtureProvider) Mode() string { return "local_fixture" }

// VerifyGoogle 解析并校验本地模拟 Google ID Token。
func (p *LocalFixtureProvider) VerifyGoogle(_ context.Context, credential, expectedNonce string) (VerifiedIdentity, error) {
	raw := strings.TrimSpace(credential)
	if !strings.HasPrefix(raw, "fixture-google:") {
		return VerifiedIdentity{}, errors.New("Google 凭证校验失败（本地适配器仅接受 fixture-google: 格式）")
	}
	// 可选支持 |nonce=<value> 后缀校验 nonce 绑定
	if idx := strings.Index(raw, "|nonce="); idx >= 0 {
		gotNonce := raw[idx+len("|nonce="):]
		raw = raw[:idx]
		if expectedNonce != "" && gotNonce != expectedNonce {
			return VerifiedIdentity{}, errors.New("Google 凭证 nonce 不匹配")
		}
	}

	parts := strings.Split(strings.TrimPrefix(raw, "fixture-google:"), ":")
	if len(parts) < 2 || strings.TrimSpace(parts[0]) == "" {
		return VerifiedIdentity{}, errors.New("Google 测试凭证缺少 subject 或邮箱")
	}
	sub := strings.TrimSpace(parts[0])
	email := strings.TrimSpace(parts[1])
	flag := ""
	if len(parts) >= 3 {
		flag = strings.ToLower(strings.TrimSpace(parts[2]))
	}

	authoritative := true
	verified := true
	if flag == "noemail" || email == "" {
		email = ""
		verified = false
		authoritative = false
	} else if flag == "unverified" {
		verified = false
		authoritative = false
	}
	// 非 gmail 第三方托管域名默认不能单凭 email_verified 永久证明控制权（见 docs/07-identity.md）
	if email != "" && strings.Contains(email, "@") {
		domain := strings.ToLower(strings.Split(email, "@")[1])
		if domain != "gmail.com" && domain != "googlemail.com" && domain != "linketic.test" {
			authoritative = false
		}
	}

	displayName := sub
	if email != "" && strings.Contains(email, "@") {
		displayName = strings.Split(email, "@")[0]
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

// ExchangeGitHub 解析并校验本地模拟 GitHub 授权码。
func (p *LocalFixtureProvider) ExchangeGitHub(_ context.Context, code, codeVerifier string) (VerifiedIdentity, error) {
	if strings.TrimSpace(codeVerifier) == "" {
		return VerifiedIdentity{}, errors.New("缺少 PKCE verifier")
	}
	raw := strings.TrimSpace(code)
	if !strings.HasPrefix(raw, "fixture-github:") {
		return VerifiedIdentity{}, errors.New("GitHub 授权码无效（本地适配器仅接受 fixture-github: 格式）")
	}
	parts := strings.Split(strings.TrimPrefix(raw, "fixture-github:"), ":")
	if len(parts) < 2 || strings.TrimSpace(parts[0]) == "" {
		return VerifiedIdentity{}, errors.New("GitHub 测试授权码缺少 ID 或邮箱")
	}
	sub := strings.TrimSpace(parts[0])
	email := strings.TrimSpace(parts[1])
	flag := ""
	if len(parts) >= 3 {
		flag = strings.ToLower(strings.TrimSpace(parts[2]))
	}
	if flag == "noemail" || flag == "noreply" || strings.HasSuffix(strings.ToLower(email), "@users.noreply.github.com") {
		return VerifiedIdentity{
			Provider:           "github",
			Subject:            sub,
			Email:              "",
			EmailVerified:      false,
			AuthoritativeEmail: false,
			DisplayName:        "github-" + sub,
		}, nil
	}
	displayName := "github-" + sub
	if strings.Contains(email, "@") {
		displayName = strings.Split(email, "@")[0]
	}
	return VerifiedIdentity{
		Provider:           "github",
		Subject:            sub,
		Email:              email,
		EmailVerified:      email != "",
		AuthoritativeEmail: email != "",
		DisplayName:        displayName,
	}, nil
}

// PKCEChallenge 计算 RFC 7636 S256 code_challenge。
func PKCEChallenge(verifier string) string {
	sum := sha256.Sum256([]byte(verifier))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

// BuildLocalAuthURL 构造测试环境安全占位授权地址（仅 https 满足 OpenAPI schema）。
func BuildLocalAuthURL(provider, state string) string {
	switch provider {
	case "github":
		return fmt.Sprintf("https://github.com/login/oauth/authorize?client_id=local-fixture&state=%s&scope=user%%3Aemail", state)
	default:
		return fmt.Sprintf("https://accounts.google.com/o/oauth2/v2/auth?client_id=local-fixture&state=%s", state)
	}
}
