package moderation

import (
	"context"
	"log/slog"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	goredis "github.com/redis/go-redis/v9"

	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/privacy"
)

// PrivacyCloser 定期完成已过冷静期的账号注销请求，统一调用 internal/privacy 闭环与边缘失效。
type PrivacyCloser struct {
	Pool      *pgxpool.Pool
	Redis     *goredis.Client
	Cipher    *crypto.Cipher
	AppOrigin string
	WebOrigin string
	Logger    *slog.Logger
}

// FinalizeDueClosuresOnce 扫描并处理到期注销请求，返回本次完成关户的数量。
func (c *PrivacyCloser) FinalizeDueClosuresOnce(ctx context.Context) (int, error) {
	rows, err := c.Pool.Query(ctx, `
		SELECT id
		FROM privacy_requests
		WHERE kind = 'close'
		  AND state = 'pending'
		  AND due_at IS NOT NULL
		  AND due_at <= now()
		ORDER BY due_at ASC
		LIMIT 100
	`)
	if err != nil {
		return 0, err
	}
	var ids []uuid.UUID
	for rows.Next() {
		var rid uuid.UUID
		if err := rows.Scan(&rid); err == nil {
			ids = append(ids, rid)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}

	contactBase := strings.TrimRight(strings.TrimSpace(c.WebOrigin), "/")
	if contactBase == "" {
		contactBase = strings.TrimRight(strings.TrimSpace(c.AppOrigin), "/")
	}
	if contactBase == "" {
		contactBase = "http://127.0.0.1:4321"
	}
	contactURL := contactBase + "/contact"

	completed := 0
	for _, reqID := range ids {
		res, err := privacy.FinalizeCloseRequest(ctx, c.Pool, c.Redis, c.Cipher, privacy.CloseOptions{
			RequestID:  reqID,
			RequireDue: true,
			ActorKind:  "system",
			ActionURL:  contactURL,
		})
		if err != nil {
			if c.Logger != nil {
				c.Logger.Warn("完成到期注销请求失败", slog.String("request_id", reqID.String()), slog.String("error", err.Error()))
			}
			continue
		}
		if res.Completed {
			completed++
		}
	}
	if c.Logger != nil && completed > 0 {
		c.Logger.Info("到期注销请求批量完成", slog.Int("completed", completed))
	}
	return completed, nil
}
