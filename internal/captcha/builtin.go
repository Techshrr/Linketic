package captcha

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"math/big"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
)

const (
	// BuiltinTTL 为内置图形验证码有效期（300 秒）。
	BuiltinTTL = 300 * time.Second
	// 无歧义字符集（去除 0/O/1/I/L）。
	builtinAlphabet = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"
)

// ChallengeResponse 为 POST .../captcha/challenge 的响应体。
type ChallengeResponse struct {
	ChallengeID string `json:"challenge_id"`
	SVGDataURI  string `json:"svg_data_uri"`
	ExpiresIn   int    `json:"expires_in"`
}

func randomInt(max int) (int, error) {
	if max <= 0 {
		return 0, nil
	}
	n, err := rand.Int(rand.Reader, big.NewInt(int64(max)))
	if err != nil {
		return 0, err
	}
	return int(n.Int64()), nil
}

func randomCaptchaCode(length int) (string, error) {
	var b strings.Builder
	b.Grow(length)
	for i := 0; i < length; i++ {
		idx, err := randomInt(len(builtinAlphabet))
		if err != nil {
			return "", err
		}
		b.WriteByte(builtinAlphabet[idx])
	}
	return b.String(), nil
}

// HashBuiltinAnswer 规范化答案（去空格、转大写）后计算 SHA-256 摘要。
func HashBuiltinAnswer(answer string) []byte {
	norm := strings.ToUpper(strings.TrimSpace(answer))
	return crypto.SHA256Bytes([]byte("lk-captcha:" + norm))
}

// RenderBuiltinSVG 生成高对比、带柔和干扰曲线与微旋转字符的纯净 SVG 图形验证码（无外部依赖、无脚本）。
func RenderBuiltinSVG(code string) string {
	var sb strings.Builder
	sb.WriteString(`<svg xmlns="http://www.w3.org/2000/svg" width="132" height="44" viewBox="0 0 132 44" role="img" aria-label="图形验证码">`)
	sb.WriteString(`<rect width="132" height="44" rx="8" fill="#f3f5f8"/>`)

	// 柔和干扰背景网格点
	for i := 0; i < 18; i++ {
		cx, _ := randomInt(124)
		cy, _ := randomInt(36)
		r := 1 + (i % 2)
		sb.WriteString(fmt.Sprintf(`<circle cx="%d" cy="%d" r="%d" fill="#cbd5e1" opacity="0.55"/>`, cx+4, cy+4, r))
	}

	// 2 条柔和贝塞尔干扰线
	lineColors := []string{"#94a3b8", "#64748b"}
	for i := 0; i < 2; i++ {
		y1, _ := randomInt(26)
		y2, _ := randomInt(26)
		cy1, _ := randomInt(34)
		cy2, _ := randomInt(34)
		sb.WriteString(fmt.Sprintf(
			`<path d="M4 %d C 44 %d, 88 %d, 128 %d" fill="none" stroke="%s" stroke-width="1.35" stroke-linecap="round" opacity="0.48"/>`,
			y1+9, cy1+5, cy2+5, y2+9, lineColors[i],
		))
	}

	// 4 位字符：逐字符偏移与微旋转
	colors := []string{"#0f172a", "#1e293b", "#1e3a5f", "#0f172a"}
	for i, ch := range code {
		x := 20 + i*27
		jitY, _ := randomInt(5)
		y := 28 + jitY
		deg, _ := randomInt(25)
		deg -= 12
		sb.WriteString(fmt.Sprintf(
			`<text x="%d" y="%d" font-family="ui-monospace,SFMono-Regular,Menlo,Consolas,monospace" font-size="22" font-weight="700" fill="%s" text-anchor="middle" transform="rotate(%d %d %d)">%c</text>`,
			x, y, colors[i%len(colors)], deg, x, y-6, ch,
		))
	}
	sb.WriteString(`</svg>`)
	return sb.String()
}

// CreateBuiltinChallenge 生成并持久化 4 位一次性图形验证码挑战。
func (s *Service) CreateBuiltinChallenge(ctx context.Context, scene string) (ChallengeResponse, error) {
	if !validScenes[scene] {
		return ChallengeResponse{}, ErrInvalidScene
	}
	st, err := s.LoadSettings(ctx)
	if err != nil {
		return ChallengeResponse{}, err
	}
	if st.ActiveProvider != ProviderBuiltin {
		return ChallengeResponse{}, ErrInvalidProvider
	}
	code, err := randomCaptchaCode(4)
	if err != nil {
		return ChallengeResponse{}, err
	}
	chalID := id.NewV7()
	answerHash := HashBuiltinAnswer(code)
	expiresAt := s.currentTime().Add(BuiltinTTL)

	if _, err := s.Pool.Exec(ctx, `
		INSERT INTO captcha_challenges (id, scene, answer_hash, expires_at)
		VALUES ($1, $2, $3, $4)
	`, chalID, scene, answerHash, expiresAt); err != nil {
		return ChallengeResponse{}, err
	}

	// 轻量清理过期挑战（忽略非关键清理错误）
	_, _ = s.Pool.Exec(ctx, `DELETE FROM captcha_challenges WHERE expires_at < now() - interval '1 hour'`)

	svg := RenderBuiltinSVG(code)
	return ChallengeResponse{
		ChallengeID: chalID.String(),
		SVGDataURI:  "data:image/svg+xml;base64," + base64.StdEncoding.EncodeToString([]byte(svg)),
		ExpiresIn:   int(BuiltinTTL.Seconds()),
	}, nil
}

// VerifyBuiltin 原子消费一次性图形验证码并恒定时间校验答案哈希。
func (s *Service) VerifyBuiltin(ctx context.Context, scene, challengeID, answer string) error {
	cid, err := uuid.Parse(strings.TrimSpace(challengeID))
	if err != nil {
		return ErrCaptchaFailed
	}
	normAnswer := strings.ToUpper(strings.TrimSpace(answer))
	if len(normAnswer) != 4 {
		return ErrCaptchaFailed
	}

	var storedHash []byte
	err = s.Pool.QueryRow(ctx, `
		UPDATE captcha_challenges
		SET consumed_at = now()
		WHERE id = $1 AND scene = $2 AND consumed_at IS NULL AND expires_at > now()
		RETURNING answer_hash
	`, cid, scene).Scan(&storedHash)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrCaptchaFailed
		}
		return err
	}

	gotHash := HashBuiltinAnswer(normAnswer)
	if len(storedHash) != len(gotHash) || subtle.ConstantTimeCompare(storedHash, gotHash) != 1 {
		return ErrCaptchaFailed
	}
	return nil
}
