package secrets

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"unicode"
)

// DevSecrets 保存仅限 development/test 使用的随机本地密钥（位于 .local/dev-secrets.json，绝不提交）。
type DevSecrets struct {
	AppEnv             string            `json:"app_env"`
	GeneratedAt        string            `json:"generated_at"`
	SessionSecret      string            `json:"session_secret"`
	FieldEncryptionKey string            `json:"field_encryption_key"`
	AnalyticsDailyKey  string            `json:"analytics_daily_key"`
	SeedPasswords      map[string]string `json:"seed_passwords"`
}

// Store 提供线程安全的本地密钥文件读取。
type Store struct {
	mu      sync.RWMutex
	path    string
	loaded  bool
	secrets DevSecrets
}

// NewStore 创建读取指定 JSON 文件的 Store。
func NewStore(path string) *Store {
	return &Store{path: path}
}

// Load 读取并解析 dev-secrets.json（禁止用于 production）。
func (s *Store) Load() (DevSecrets, error) {
	s.mu.RLock()
	if s.loaded {
		out := s.secrets
		s.mu.RUnlock()
		return out, nil
	}
	s.mu.RUnlock()

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.loaded {
		return s.secrets, nil
	}
	raw, err := os.ReadFile(s.path)
	if err != nil {
		return DevSecrets{}, fmt.Errorf("无法读取本地密钥文件 %s: %w", s.path, err)
	}
	var ds DevSecrets
	if err := json.Unmarshal(raw, &ds); err != nil {
		return DevSecrets{}, errors.New("本地密钥文件 JSON 格式无效")
	}
	s.secrets = ds
	s.loaded = true
	return ds, nil
}

// EnsureDevSecretsFile 在文件不存在或字段缺失时生成随机本地开发密钥，已存在则保留复用（幂等）。
func EnsureDevSecretsFile(path, appEnv, nowRFC3339 string, passwordKeys []string) (DevSecrets, bool, error) {
	if appEnv != "development" && appEnv != "test" {
		return DevSecrets{}, false, fmt.Errorf("严禁在 %s 环境生成本地开发密钥文件", appEnv)
	}
	var ds DevSecrets
	existed := false
	if raw, err := os.ReadFile(path); err == nil {
		if err := json.Unmarshal(raw, &ds); err == nil {
			existed = true
		}
	}
	changed := !existed
	if ds.AppEnv == "" {
		ds.AppEnv = appEnv
		changed = true
	}
	if ds.GeneratedAt == "" {
		ds.GeneratedAt = nowRFC3339
		changed = true
	}
	if ds.SessionSecret == "" {
		v, err := randomB64(32)
		if err != nil {
			return DevSecrets{}, false, err
		}
		ds.SessionSecret = v
		changed = true
	}
	if ds.FieldEncryptionKey == "" {
		v, err := randomB64(32)
		if err != nil {
			return DevSecrets{}, false, err
		}
		ds.FieldEncryptionKey = v
		changed = true
	}
	if ds.AnalyticsDailyKey == "" {
		v, err := randomB64(32)
		if err != nil {
			return DevSecrets{}, false, err
		}
		ds.AnalyticsDailyKey = v
		changed = true
	}
	if ds.SeedPasswords == nil {
		ds.SeedPasswords = make(map[string]string)
		changed = true
	}
	for _, k := range passwordKeys {
		if ds.SeedPasswords[k] == "" {
			v, err := randomStrongPassword()
			if err != nil {
				return DevSecrets{}, false, err
			}
			ds.SeedPasswords[k] = v
			changed = true
		}
	}
	if changed {
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			return DevSecrets{}, false, fmt.Errorf("创建密钥目录失败: %w", err)
		}
		out, err := json.MarshalIndent(ds, "", "  ")
		if err != nil {
			return DevSecrets{}, false, err
		}
		if err := os.WriteFile(path, append(out, '\n'), 0o600); err != nil {
			return DevSecrets{}, false, fmt.Errorf("写入本地密钥文件失败: %w", err)
		}
	}
	return ds, changed, nil
}

func randomB64(n int) (string, error) {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("生成随机密钥失败: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// randomStrongPassword 生成满足强密码策略（含大小写字母、数字、特殊符号且无连续 4 个相同字符）的本地种子口令。
func randomStrongPassword() (string, error) {
	const (
		upper  = "ABCDEFGHJKLMNPQRSTUVWXYZ"
		lower  = "abcdefghijkmnopqrstuvwxyz"
		digits = "23456789"
		symbol = "-_!@#*"
	)
	pick := func(alphabet string) (byte, error) {
		var b [1]byte
		if _, err := rand.Read(b[:]); err != nil {
			return 0, fmt.Errorf("生成随机口令失败: %w", err)
		}
		return alphabet[int(b[0])%len(alphabet)], nil
	}
	for range 16 {
		u, err := pick(upper)
		if err != nil {
			return "", err
		}
		l, err := pick(lower)
		if err != nil {
			return "", err
		}
		d, err := pick(digits)
		if err != nil {
			return "", err
		}
		s, err := pick(symbol)
		if err != nil {
			return "", err
		}
		tail, err := randomB64(16)
		if err != nil {
			return "", err
		}
		cand := "Lk" + string([]byte{u, l, d, s}) + "-" + tail
		if hasAllClasses(cand) && !hasRepeatedRun(cand, 4) {
			return cand, nil
		}
	}
	return "", errors.New("无法生成满足强密码策略的随机口令")
}

func hasAllClasses(s string) bool {
	var u, l, d, sym bool
	for _, r := range s {
		switch {
		case unicode.IsUpper(r):
			u = true
		case unicode.IsLower(r):
			l = true
		case unicode.IsDigit(r):
			d = true
		case !unicode.IsSpace(r):
			sym = true
		}
	}
	return u && l && d && sym && !strings.ContainsAny(s, " \t\r\n")
}

func hasRepeatedRun(s string, runLen int) bool {
	var prev rune
	count := 0
	for _, r := range s {
		if r == prev {
			count++
			if count >= runLen {
				return true
			}
		} else {
			prev = r
			count = 1
		}
	}
	return false
}
