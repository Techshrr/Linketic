package captcha

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/platform/crypto"
)

const (
	// ProviderNone 关闭人机验证。
	ProviderNone = "none"
	// ProviderBuiltin 内置一次性 SVG 图形验证码（零外部依赖，默认启用）。
	ProviderBuiltin = "builtin"
	// ProviderTurnstile Cloudflare Turnstile。
	ProviderTurnstile = "turnstile"
	// ProviderReCAPTCHA Google reCAPTCHA v2 / v3。
	ProviderReCAPTCHA = "recaptcha"
	// ProviderHCaptcha hCaptcha。
	ProviderHCaptcha = "hcaptcha"
	// ProviderGeetest 极验 GeeTest v4。
	ProviderGeetest = "geetest"

	// SceneLogin 客户登录。
	SceneLogin = "login"
	// SceneRegister 客户注册。
	SceneRegister = "register"
	// SceneForgotPassword 客户找回密码。
	SceneForgotPassword = "forgot_password"
	// SceneStaffLogin 运营后台员工登录。
	SceneStaffLogin = "staff_login"

	settingsAAD = "captcha:settings:v1"
)

var (
	// ErrInvalidScene 表示不支持的验证码场景。
	ErrInvalidScene = errors.New("不支持的安全校验场景")
	// ErrInvalidProvider 表示不支持的验证码引擎。
	ErrInvalidProvider = errors.New("不支持的安全校验引擎")
	// ErrCaptchaRequired 表示缺少验证码提交数据。
	ErrCaptchaRequired = errors.New("请先完成安全校验后再提交")
	// ErrCaptchaFailed 表示验证码核验未通过。
	ErrCaptchaFailed = errors.New("安全校验未通过或已过期，请刷新重试")
	// ErrVersionConflict 表示乐观锁版本冲突。
	ErrVersionConflict = errors.New("验证码配置已被其他人修改，请刷新后重试")
	// ErrValidation 表示配置校验失败。
	ErrValidation = errors.New("验证码配置参数无效")
)

var validProviders = map[string]bool{
	ProviderNone:      true,
	ProviderBuiltin:   true,
	ProviderTurnstile: true,
	ProviderReCAPTCHA: true,
	ProviderHCaptcha:  true,
	ProviderGeetest:   true,
}

var validScenes = map[string]bool{
	SceneLogin:          true,
	SceneRegister:       true,
	SceneForgotPassword: true,
	SceneStaffLogin:     true,
}

// Submission 表示前端提交的人机验证载荷（兼容 builtin / Turnstile / reCAPTCHA / hCaptcha / GeeTest v4）。
type Submission struct {
	Provider      string `json:"provider"`
	ChallengeID   string `json:"challenge_id,omitempty"`
	Answer        string `json:"answer,omitempty"`
	Token         string `json:"token,omitempty"`
	LotNumber     string `json:"lot_number,omitempty"`
	CaptchaOutput string `json:"captcha_output,omitempty"`
	PassToken     string `json:"pass_token,omitempty"`
	GenTime       string `json:"gen_time,omitempty"`
}

// ProviderPublicMeta 表示各第三方验证码引擎的非敏感公开配置。
type ProviderPublicMeta struct {
	SiteKey       string  `json:"site_key,omitempty"`
	CaptchaID     string  `json:"captcha_id,omitempty"`
	ReCAPTCHAMode string  `json:"recaptcha_mode,omitempty"` // v2 | v3
	MinScore      float64 `json:"min_score,omitempty"`
}

// ProviderSecrets 保存经 AEAD 加密入库的各家密钥（绝不直接回传前端）。
type ProviderSecrets struct {
	TurnstileSecret   string `json:"turnstile_secret,omitempty"`
	ReCAPTCHASecret   string `json:"recaptcha_secret,omitempty"`
	HCaptchaSecret    string `json:"hcaptcha_secret,omitempty"`
	GeetestCaptchaKey string `json:"geetest_captcha_key,omitempty"`
}

// StoredSettings 为数据库读取出的完整内部配置。
type StoredSettings struct {
	ActiveProvider       string                        `json:"active_provider"`
	EnableLogin          bool                          `json:"enable_login"`
	EnableRegister       bool                          `json:"enable_register"`
	EnableForgotPassword bool                          `json:"enable_forgot_password"`
	EnableStaffLogin     bool                          `json:"enable_staff_login"`
	Providers            map[string]ProviderPublicMeta `json:"providers"`
	Secrets              ProviderSecrets               `json:"-"`
	Version              int                           `json:"version"`
	UpdatedAt            time.Time                     `json:"updated_at"`
}

// PublicConfig 返回指定场景的安全公开配置（零密钥泄露）。
type PublicConfig struct {
	Provider       string          `json:"provider"`
	ActiveProvider string          `json:"active_provider"`
	Enabled        bool            `json:"enabled"`
	SiteKey        string          `json:"site_key,omitempty"`
	CaptchaID      string          `json:"captcha_id,omitempty"`
	ReCAPTCHAMode  string          `json:"recaptcha_mode,omitempty"`
	Scenes         map[string]bool `json:"scenes"`
}

// AdminProviderView 供员工后台展示各引擎脱敏配置。
type AdminProviderView struct {
	SiteKey       string  `json:"site_key,omitempty"`
	CaptchaID     string  `json:"captcha_id,omitempty"`
	ReCAPTCHAMode string  `json:"recaptcha_mode,omitempty"`
	MinScore      float64 `json:"min_score,omitempty"`
	HasSecret     bool    `json:"has_secret"`
}

// AdminSettingsView 为 GET/PUT /api/v1/staff/captcha 响应体（密钥仅返回 has_secret）。
type AdminSettingsView struct {
	ActiveProvider       string                       `json:"active_provider"`
	EnableLogin          bool                         `json:"enable_login"`
	EnableRegister       bool                         `json:"enable_register"`
	EnableForgotPassword bool                         `json:"enable_forgot_password"`
	EnableStaffLogin     bool                         `json:"enable_staff_login"`
	Providers            map[string]AdminProviderView `json:"providers"`
	Version              int                          `json:"version"`
	UpdatedAt            string                       `json:"updated_at"`
}

// UpdateProviderInput 为管理员更新单个引擎的输入（secret 为空字符串时保留已存密钥）。
type UpdateProviderInput struct {
	SiteKey       string  `json:"site_key,omitempty"`
	CaptchaID     string  `json:"captcha_id,omitempty"`
	ReCAPTCHAMode string  `json:"recaptcha_mode,omitempty"`
	MinScore      float64 `json:"min_score,omitempty"`
	Secret        string  `json:"secret,omitempty"`
	ClearSecret   bool    `json:"clear_secret,omitempty"`
}

// UpdateSettingsInput 为 PUT /api/v1/staff/captcha 请求体。
type UpdateSettingsInput struct {
	ActiveProvider       string                         `json:"active_provider"`
	EnableLogin          bool                           `json:"enable_login"`
	EnableRegister       bool                           `json:"enable_register"`
	EnableForgotPassword bool                           `json:"enable_forgot_password"`
	EnableStaffLogin     bool                           `json:"enable_staff_login"`
	Providers            map[string]UpdateProviderInput `json:"providers"`
	ExpectedVersion      int                            `json:"expected_version"`
}

// Endpoints 保存第三方验证端点（可于单测替换为 httptest.Server URL）。
type Endpoints struct {
	TurnstileURL string
	ReCAPTCHAURL string
	HCaptchaURL  string
	GeetestURL   string
}

// Service 提供人机验证配置管理、一次性 SVG 图形验证码与 4 家第三方官方验签。
type Service struct {
	Pool       *pgxpool.Pool
	Cipher     *crypto.Cipher
	HTTPClient *http.Client
	Endpoints  Endpoints
	now        func() time.Time
}

// NewService 初始化人机验证服务。
func NewService(pool *pgxpool.Pool, cipher *crypto.Cipher) *Service {
	return &Service{
		Pool:       pool,
		Cipher:     cipher,
		HTTPClient: &http.Client{Timeout: 6 * time.Second},
		Endpoints: Endpoints{
			TurnstileURL: defaultTurnstileURL,
			ReCAPTCHAURL: defaultReCAPTCHAURL,
			HCaptchaURL:  defaultHCaptchaURL,
			GeetestURL:   defaultGeetestURL,
		},
		now: time.Now,
	}
}

func (s *Service) currentTime() time.Time {
	if s.now != nil {
		return s.now().UTC()
	}
	return time.Now().UTC()
}

// LoadSettings 从数据库加载并解密内部配置。若无行则返回默认 builtin 全开启配置。
func (s *Service) LoadSettings(ctx context.Context) (StoredSettings, error) {
	def := StoredSettings{
		ActiveProvider:       ProviderBuiltin,
		EnableLogin:          true,
		EnableRegister:       true,
		EnableForgotPassword: true,
		EnableStaffLogin:     true,
		Providers:            map[string]ProviderPublicMeta{},
		Version:              1,
		UpdatedAt:            s.currentTime(),
	}
	if s.Pool == nil {
		return def, nil
	}
	var providersRaw []byte
	var secretsCipher []byte
	err := s.Pool.QueryRow(ctx, `
		SELECT active_provider, enable_login, enable_register, enable_forgot_password, enable_staff_login,
		       providers, secrets_cipher, version, updated_at
		FROM captcha_settings
		WHERE id = 1
	`).Scan(
		&def.ActiveProvider,
		&def.EnableLogin,
		&def.EnableRegister,
		&def.EnableForgotPassword,
		&def.EnableStaffLogin,
		&providersRaw,
		&secretsCipher,
		&def.Version,
		&def.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return def, nil
		}
		return StoredSettings{}, err
	}
	if len(providersRaw) > 0 {
		_ = json.Unmarshal(providersRaw, &def.Providers)
	}
	if def.Providers == nil {
		def.Providers = map[string]ProviderPublicMeta{}
	}
	if len(secretsCipher) > 0 && s.Cipher != nil {
		plain, err := s.Cipher.Decrypt(secretsCipher, []byte(settingsAAD))
		if err != nil {
			return StoredSettings{}, fmt.Errorf("解密人机验证密钥失败: %w", err)
		}
		if err := json.Unmarshal(plain, &def.Secrets); err != nil {
			return StoredSettings{}, fmt.Errorf("解析人机验证密钥失败: %w", err)
		}
	}
	return def, nil
}

// SceneEnabled 判断指定场景是否要求校验。
func (st StoredSettings) SceneEnabled(scene string) bool {
	if st.ActiveProvider == ProviderNone || st.ActiveProvider == "" {
		return false
	}
	switch scene {
	case SceneLogin:
		return st.EnableLogin
	case SceneRegister:
		return st.EnableRegister
	case SceneForgotPassword:
		return st.EnableForgotPassword
	case SceneStaffLogin:
		return st.EnableStaffLogin
	default:
		return false
	}
}

// GetPublicConfig 返回指定场景的非敏感公开配置。
func (s *Service) GetPublicConfig(ctx context.Context, scene string) (PublicConfig, error) {
	if scene == "" {
		scene = SceneLogin
	}
	if !validScenes[scene] {
		return PublicConfig{}, ErrInvalidScene
	}
	st, err := s.LoadSettings(ctx)
	if err != nil {
		return PublicConfig{}, err
	}
	scenes := map[string]bool{
		SceneLogin:          st.EnableLogin,
		SceneRegister:       st.EnableRegister,
		SceneForgotPassword: st.EnableForgotPassword,
		SceneStaffLogin:     st.EnableStaffLogin,
	}
	enabled := st.SceneEnabled(scene)
	cfg := PublicConfig{
		Provider:       st.ActiveProvider,
		ActiveProvider: st.ActiveProvider,
		Enabled:        enabled,
		Scenes:         scenes,
	}
	if st.ActiveProvider != ProviderNone && st.ActiveProvider != ProviderBuiltin {
		meta := st.Providers[st.ActiveProvider]
		cfg.SiteKey = meta.SiteKey
		cfg.CaptchaID = meta.CaptchaID
		if st.ActiveProvider == ProviderReCAPTCHA {
			if meta.ReCAPTCHAMode == "v3" {
				cfg.ReCAPTCHAMode = "v3"
			} else {
				cfg.ReCAPTCHAMode = "v2"
			}
		}
	}
	return cfg, nil
}

// ToAdminView 脱敏转换为后台管理视图。
func (st StoredSettings) ToAdminView() AdminSettingsView {
	views := make(map[string]AdminProviderView, 4)
	for _, p := range []string{ProviderTurnstile, ProviderReCAPTCHA, ProviderHCaptcha, ProviderGeetest} {
		meta := st.Providers[p]
		v := AdminProviderView{
			SiteKey:       meta.SiteKey,
			CaptchaID:     meta.CaptchaID,
			ReCAPTCHAMode: meta.ReCAPTCHAMode,
			MinScore:      meta.MinScore,
		}
		switch p {
		case ProviderTurnstile:
			v.HasSecret = strings.TrimSpace(st.Secrets.TurnstileSecret) != ""
		case ProviderReCAPTCHA:
			v.HasSecret = strings.TrimSpace(st.Secrets.ReCAPTCHASecret) != ""
			if v.ReCAPTCHAMode == "" {
				v.ReCAPTCHAMode = "v2"
			}
		case ProviderHCaptcha:
			v.HasSecret = strings.TrimSpace(st.Secrets.HCaptchaSecret) != ""
		case ProviderGeetest:
			v.HasSecret = strings.TrimSpace(st.Secrets.GeetestCaptchaKey) != ""
		}
		views[p] = v
	}
	return AdminSettingsView{
		ActiveProvider:       st.ActiveProvider,
		EnableLogin:          st.EnableLogin,
		EnableRegister:       st.EnableRegister,
		EnableForgotPassword: st.EnableForgotPassword,
		EnableStaffLogin:     st.EnableStaffLogin,
		Providers:            views,
		Version:              st.Version,
		UpdatedAt:            st.UpdatedAt.UTC().Format(time.RFC3339),
	}
}

// GetAdminSettings 返回脱敏后的管理员配置视图。
func (s *Service) GetAdminSettings(ctx context.Context) (AdminSettingsView, error) {
	st, err := s.LoadSettings(ctx)
	if err != nil {
		return AdminSettingsView{}, err
	}
	return st.ToAdminView(), nil
}

// UpdateSettings 校验并以乐观锁更新人机验证配置（密钥留空保留原值）。
func (s *Service) UpdateSettings(ctx context.Context, staffID uuid.UUID, input UpdateSettingsInput) (AdminSettingsView, error) {
	provider := strings.ToLower(strings.TrimSpace(input.ActiveProvider))
	if !validProviders[provider] {
		return AdminSettingsView{}, ErrInvalidProvider
	}
	if input.ExpectedVersion < 1 {
		return AdminSettingsView{}, fmt.Errorf("%w：请提供当前配置版本号", ErrValidation)
	}
	if s.Cipher == nil {
		return AdminSettingsView{}, errors.New("加密器未初始化，无法保存验证码密钥")
	}

	cur, err := s.LoadSettings(ctx)
	if err != nil {
		return AdminSettingsView{}, err
	}
	if cur.Version != input.ExpectedVersion {
		return AdminSettingsView{}, ErrVersionConflict
	}

	merged, err := mergeSettings(cur, provider, input)
	if err != nil {
		return AdminSettingsView{}, err
	}

	providersJSON, err := json.Marshal(merged.Providers)
	if err != nil {
		return AdminSettingsView{}, err
	}
	secretsPlain, err := json.Marshal(merged.Secrets)
	if err != nil {
		return AdminSettingsView{}, err
	}
	secretsCipher, err := s.Cipher.Encrypt(secretsPlain, []byte(settingsAAD))
	if err != nil {
		return AdminSettingsView{}, err
	}

	var updatedAt time.Time
	var newVersion int
	err = s.Pool.QueryRow(ctx, `
		UPDATE captcha_settings
		SET active_provider = $1,
		    enable_login = $2,
		    enable_register = $3,
		    enable_forgot_password = $4,
		    enable_staff_login = $5,
		    providers = $6,
		    secrets_cipher = $7,
		    version = version + 1,
		    updated_by = $8,
		    updated_at = now()
		WHERE id = 1 AND version = $9
		RETURNING version, updated_at
	`, merged.ActiveProvider, merged.EnableLogin, merged.EnableRegister, merged.EnableForgotPassword, merged.EnableStaffLogin,
		providersJSON, secretsCipher, staffID, input.ExpectedVersion).Scan(&newVersion, &updatedAt)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return AdminSettingsView{}, ErrVersionConflict
		}
		return AdminSettingsView{}, err
	}
	merged.Version = newVersion
	merged.UpdatedAt = updatedAt
	return merged.ToAdminView(), nil
}

func mergeSettings(cur StoredSettings, activeProvider string, input UpdateSettingsInput) (StoredSettings, error) {
	out := cur
	out.ActiveProvider = activeProvider
	out.EnableLogin = input.EnableLogin
	out.EnableRegister = input.EnableRegister
	out.EnableForgotPassword = input.EnableForgotPassword
	out.EnableStaffLogin = input.EnableStaffLogin
	if out.Providers == nil {
		out.Providers = map[string]ProviderPublicMeta{}
	}

	for name, upd := range input.Providers {
		p := strings.ToLower(strings.TrimSpace(name))
		if p != ProviderTurnstile && p != ProviderReCAPTCHA && p != ProviderHCaptcha && p != ProviderGeetest {
			continue
		}
		meta := out.Providers[p]
		meta.SiteKey = strings.TrimSpace(upd.SiteKey)
		meta.CaptchaID = strings.TrimSpace(upd.CaptchaID)
		if p == ProviderReCAPTCHA {
			mode := strings.ToLower(strings.TrimSpace(upd.ReCAPTCHAMode))
			if mode != "v3" {
				mode = "v2"
			}
			meta.ReCAPTCHAMode = mode
			if upd.MinScore > 0 && upd.MinScore <= 1 {
				meta.MinScore = upd.MinScore
			} else if meta.MinScore <= 0 {
				meta.MinScore = 0.5
			}
		}
		out.Providers[p] = meta

		sec := strings.TrimSpace(upd.Secret)
		if upd.ClearSecret {
			setProviderSecret(&out.Secrets, p, "")
		} else if sec != "" {
			setProviderSecret(&out.Secrets, p, sec)
		}
	}

	// 启用第三方引擎时强制要求公开键与密钥均就绪
	switch activeProvider {
	case ProviderTurnstile:
		if strings.TrimSpace(out.Providers[ProviderTurnstile].SiteKey) == "" || strings.TrimSpace(out.Secrets.TurnstileSecret) == "" {
			return StoredSettings{}, fmt.Errorf("%w：启用 Cloudflare Turnstile 必须填写 Site Key 和 Secret Key", ErrValidation)
		}
	case ProviderReCAPTCHA:
		if strings.TrimSpace(out.Providers[ProviderReCAPTCHA].SiteKey) == "" || strings.TrimSpace(out.Secrets.ReCAPTCHASecret) == "" {
			return StoredSettings{}, fmt.Errorf("%w：启用 Google reCAPTCHA 必须填写 Site Key 和 Secret Key", ErrValidation)
		}
	case ProviderHCaptcha:
		if strings.TrimSpace(out.Providers[ProviderHCaptcha].SiteKey) == "" || strings.TrimSpace(out.Secrets.HCaptchaSecret) == "" {
			return StoredSettings{}, fmt.Errorf("%w：启用 hCaptcha 必须填写 Site Key 和 Secret Key", ErrValidation)
		}
	case ProviderGeetest:
		if strings.TrimSpace(out.Providers[ProviderGeetest].CaptchaID) == "" || strings.TrimSpace(out.Secrets.GeetestCaptchaKey) == "" {
			return StoredSettings{}, fmt.Errorf("%w：启用极验 GeeTest v4 必须填写 Captcha ID 和 Captcha Key", ErrValidation)
		}
	}
	return out, nil
}

func setProviderSecret(s *ProviderSecrets, provider, val string) {
	switch provider {
	case ProviderTurnstile:
		s.TurnstileSecret = val
	case ProviderReCAPTCHA:
		s.ReCAPTCHASecret = val
	case ProviderHCaptcha:
		s.HCaptchaSecret = val
	case ProviderGeetest:
		s.GeetestCaptchaKey = val
	}
}

// Verify 按当前数据库配置核验指定场景的人机验证提交。
func (s *Service) Verify(ctx context.Context, scene string, sub *Submission, remoteIP string) error {
	if !validScenes[scene] {
		return ErrInvalidScene
	}
	st, err := s.LoadSettings(ctx)
	if err != nil {
		return fmt.Errorf("读取人机验证配置失败: %w", err)
	}
	if !st.SceneEnabled(scene) {
		return nil
	}
	if sub == nil {
		return ErrCaptchaRequired
	}
	subProvider := strings.ToLower(strings.TrimSpace(sub.Provider))
	if subProvider == "" {
		subProvider = st.ActiveProvider
	}
	if subProvider != st.ActiveProvider {
		return ErrCaptchaFailed
	}

	switch st.ActiveProvider {
	case ProviderNone:
		return nil
	case ProviderBuiltin:
		return s.VerifyBuiltin(ctx, scene, sub.ChallengeID, sub.Answer)
	case ProviderTurnstile:
		return s.verifyTurnstile(ctx, st.Secrets.TurnstileSecret, sub.Token, remoteIP)
	case ProviderReCAPTCHA:
		meta := st.Providers[ProviderReCAPTCHA]
		return s.verifyReCAPTCHA(ctx, st.Secrets.ReCAPTCHASecret, sub.Token, remoteIP, meta.ReCAPTCHAMode, scene, meta.MinScore)
	case ProviderHCaptcha:
		return s.verifyHCaptcha(ctx, st.Secrets.HCaptchaSecret, sub.Token, remoteIP)
	case ProviderGeetest:
		meta := st.Providers[ProviderGeetest]
		return s.verifyGeetest(ctx, meta.CaptchaID, st.Secrets.GeetestCaptchaKey, sub)
	default:
		return ErrInvalidProvider
	}
}
