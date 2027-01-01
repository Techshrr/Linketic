package messaging

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/platform/tx"
)

// TransientRetryBackoff 定义邮件暂时失败（Delay / Soft Bounce）的标准退避序列（docs/19-messaging.md）。
var TransientRetryBackoff = []time.Duration{
	1 * time.Minute,
	5 * time.Minute,
	30 * time.Minute,
}

// SESCallbackEvent 表示标准化的 SES 邮件事件回调载荷。
type SESCallbackEvent struct {
	ProviderEvent string `json:"provider_event"`
	ProviderRef   string `json:"provider_ref"`
	EventType     string `json:"event_type"`  // Send | Delivery | Delay | Bounce | Complaint | Reject | RenderingFailure
	BounceType    string `json:"bounce_type"` // Permanent | Transient
	ReasonCode    string `json:"reason_code,omitempty"`
	Category      string `json:"category,omitempty"`
	OccurredAt    string `json:"occurred_at,omitempty"`
}

// SESCallbackProcessor 实现邮件回调核心状态机与退避抑制逻辑（同时支持自定义 HMAC 与 AWS SNS/SES）。
type SESCallbackProcessor struct {
	Pool          *pgxpool.Pool
	WebhookSecret string
	SNSAllowlist  []string
	AppEnv        string
	Logger        *slog.Logger
	HTTPClient    *http.Client
	verifySNS     func(ctx context.Context, m SNSMessage, client *http.Client) error
}

// NewSESCallbackHandler 返回可直接挂载至 POST /callbacks/ses 的独立回调 HTTP Handler。
// 校验原始字节 HMAC-SHA256 签名（头 X-Linketic-SES-Signature），拒绝未签名或篡改请求。
func NewSESCallbackHandler(pool *pgxpool.Pool, webhookSecret, appEnv string, logger *slog.Logger) http.Handler {
	return NewSESCallbackHandlerWithSNS(pool, webhookSecret, nil, appEnv, logger)
}

// NewSESCallbackHandlerWithSNS 返回同时支持自定义 HMAC（X-Linketic-SES-Signature）与 AWS SNS/SES 回调
// （X-Amz-Sns-Message-Type、TopicArn 白名单、AWS 证书验签、SubscriptionConfirmation 防 SSRF 与退信/投诉自动处理）的 Handler。
// snsAllowlist 对应 config.Config.SNSTopicARNAllowlist（逗号分隔字符串切分后的切片）。
func NewSESCallbackHandlerWithSNS(pool *pgxpool.Pool, webhookSecret string, snsAllowlist []string, appEnv string, logger *slog.Logger) http.Handler {
	cleanAllowlist := make([]string, 0, len(snsAllowlist))
	for _, raw := range snsAllowlist {
		for _, part := range strings.Split(raw, ",") {
			if trimmed := strings.TrimSpace(part); trimmed != "" {
				cleanAllowlist = append(cleanAllowlist, trimmed)
			}
		}
	}
	return &SESCallbackProcessor{
		Pool:          pool,
		WebhookSecret: strings.TrimSpace(webhookSecret),
		SNSAllowlist:  cleanAllowlist,
		AppEnv:        strings.ToLower(strings.TrimSpace(appEnv)),
		Logger:        logger,
	}
}

// ValidateSNSSubscribeURL 严格校验 AWS SNS SubscriptionConfirmation 的 SubscribeURL 必须为合法 HTTPS AWS SNS 域名，防止 SSRF。
func ValidateSNSSubscribeURL(rawURL string) error {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return errors.New("SubscribeURL 格式无效")
	}
	if u.User != nil {
		return errors.New("SubscribeURL 不允许包含用户信息")
	}
	if !strings.EqualFold(u.Scheme, "https") {
		return errors.New("SubscribeURL 必须使用 HTTPS")
	}
	host := strings.ToLower(u.Hostname())
	if !snsCertHostRe.MatchString(host) {
		return fmt.Errorf("拒绝非 AWS SNS 订阅确认域名: %s", host)
	}
	return nil
}

func (p *SESCallbackProcessor) snsHTTPClient() *http.Client {
	if p.HTTPClient != nil {
		cloned := *p.HTTPClient
		cloned.CheckRedirect = func(*http.Request, []*http.Request) error {
			return errors.New("拒绝跟随 SNS 请求重定向")
		}
		return &cloned
	}
	return &http.Client{
		Timeout: 5 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return errors.New("拒绝跟随 SNS 请求重定向")
		},
	}
}

func (p *SESCallbackProcessor) confirmSNSSubscription(ctx context.Context, rawURL string) error {
	if err := ValidateSNSSubscribeURL(rawURL); err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimSpace(rawURL), nil)
	if err != nil {
		return err
	}
	resp, err := p.snsHTTPClient().Do(req)
	if err != nil {
		return fmt.Errorf("确认 SNS 订阅失败: %w", err)
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 16*1024))
		_ = resp.Body.Close()
	}()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("确认 SNS 订阅返回 HTTP %d", resp.StatusCode)
	}
	return nil
}

func (p *SESCallbackProcessor) serveSNS(w http.ResponseWriter, r *http.Request, headerMsgType string) {
	if len(p.SNSAllowlist) == 0 {
		w.WriteHeader(http.StatusServiceUnavailable)
		_ = json.NewEncoder(w).Encode(map[string]any{"error": "SNS TopicArn 白名单未配置"})
		return
	}
	rawBody, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 256*1024))
	if err != nil {
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(map[string]any{"error": "读取 SNS 请求体失败"})
		return
	}
	var msg SNSMessage
	if err := json.Unmarshal(rawBody, &msg); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(map[string]any{"error": "SNS 消息 JSON 格式无效"})
		return
	}
	if strings.TrimSpace(msg.Type) == "" {
		msg.Type = headerMsgType
	} else if !strings.EqualFold(strings.TrimSpace(msg.Type), headerMsgType) {
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(map[string]any{"error": "SNS 消息类型头与载荷不一致"})
		return
	}
	if !IsTopicARNAllowed(msg.TopicArn, strings.Join(p.SNSAllowlist, ",")) {
		w.WriteHeader(http.StatusForbidden)
		_ = json.NewEncoder(w).Encode(map[string]any{"error": "SNS TopicArn 不在白名单内"})
		return
	}
	verifier := p.verifySNS
	if verifier == nil {
		verifier = VerifySNSWithCertFetch
	}
	if err := verifier(r.Context(), msg, p.HTTPClient); err != nil {
		if p.Logger != nil {
			p.Logger.Warn("AWS SNS 回调验签失败", slog.String("topic_arn", msg.TopicArn), slog.String("err", err.Error()))
		}
		w.WriteHeader(http.StatusUnauthorized)
		_ = json.NewEncoder(w).Encode(map[string]any{"error": "SNS 签名校验未通过"})
		return
	}

	switch msg.Type {
	case "SubscriptionConfirmation":
		if err := ValidateSNSSubscribeURL(msg.SubscribeURL); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": err.Error()})
			return
		}
		if err := p.confirmSNSSubscription(r.Context(), msg.SubscribeURL); err != nil {
			if p.Logger != nil {
				p.Logger.Warn("确认 AWS SNS 订阅失败", slog.String("topic_arn", msg.TopicArn), slog.String("err", err.Error()))
			}
			w.WriteHeader(http.StatusBadGateway)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": "确认 SNS 订阅失败"})
			return
		}
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(ProcessResult{Accepted: true, Action: "subscription_confirmed"})
	case "UnsubscribeConfirmation":
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(ProcessResult{Accepted: true, Action: "unsubscribe_acknowledged"})
	case "Notification":
		ev, err := ParseSNSMailEvent(msg)
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": err.Error()})
			return
		}
		res, err := p.ProcessEvent(r.Context(), ev)
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": err.Error()})
			return
		}
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(res)
	default:
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(map[string]any{"error": "不支持的 SNS 消息类型"})
	}
}

// ComputeSESSignature 计算原始请求体的 HMAC-SHA256 十六进制签名。
func ComputeSESSignature(secret string, rawBody []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(rawBody)
	return hex.EncodeToString(mac.Sum(nil))
}

func (p *SESCallbackProcessor) verifySignature(rawBody []byte, sigHeader string) bool {
	if p.WebhookSecret == "" {
		return false
	}
	sig := strings.TrimSpace(strings.TrimPrefix(sigHeader, "sha256="))
	if sig == "" {
		return false
	}
	got, err := hex.DecodeString(sig)
	if err != nil {
		return false
	}
	mac := hmac.New(sha256.New, []byte(p.WebhookSecret))
	mac.Write(rawBody)
	expected := mac.Sum(nil)
	return hmac.Equal(expected, got)
}

// ServeHTTP 处理 POST /callbacks/ses。
func (p *SESCallbackProcessor) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		_ = json.NewEncoder(w).Encode(map[string]any{"error": "仅支持 POST 请求"})
		return
	}
	if snsMsgType := strings.TrimSpace(r.Header.Get("X-Amz-Sns-Message-Type")); snsMsgType != "" {
		p.serveSNS(w, r, snsMsgType)
		return
	}
	if p.WebhookSecret == "" {
		w.WriteHeader(http.StatusServiceUnavailable)
		_ = json.NewEncoder(w).Encode(map[string]any{"error": "邮件回调签名密钥未配置"})
		return
	}

	rawBody, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 64*1024))
	if err != nil {
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(map[string]any{"error": "读取回调请求体失败"})
		return
	}

	sigHeader := r.Header.Get("X-Linketic-SES-Signature")
	if !p.verifySignature(rawBody, sigHeader) {
		w.WriteHeader(http.StatusUnauthorized)
		_ = json.NewEncoder(w).Encode(map[string]any{"error": "回调签名无效"})
		return
	}

	var ev SESCallbackEvent
	if err := json.Unmarshal(rawBody, &ev); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(map[string]any{"error": "回调 JSON 格式无效"})
		return
	}

	res, err := p.ProcessEvent(r.Context(), ev)
	if err != nil {
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(map[string]any{"error": err.Error()})
		return
	}
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(res)
}

// ProcessResult 描述单条 SES 回调事件处理结果。
type ProcessResult struct {
	Accepted   bool   `json:"accepted"`
	Duplicate  bool   `json:"duplicate,omitempty"`
	Action     string `json:"action"`
	RetryAfter string `json:"retry_after,omitempty"`
}

// ProcessEvent 幂等落库 mail_events，并根据事件类型执行抑制名单更新或退避调度。
func (p *SESCallbackProcessor) ProcessEvent(ctx context.Context, ev SESCallbackEvent) (ProcessResult, error) {
	pe := strings.TrimSpace(ev.ProviderEvent)
	ref := strings.TrimSpace(ev.ProviderRef)
	kind := normalizeSESEventType(ev.EventType)
	if pe == "" || ref == "" || kind == "" {
		return ProcessResult{}, errors.New("缺少 provider_event、provider_ref 或无效 event_type")
	}

	occurredAt := time.Now().UTC()
	if strings.TrimSpace(ev.OccurredAt) != "" {
		if t, err := time.Parse(time.RFC3339, strings.TrimSpace(ev.OccurredAt)); err == nil {
			occurredAt = t.UTC()
		}
	}

	var result ProcessResult
	err := tx.WithRetry(ctx, p.Pool, 3, func(pgtx pgx.Tx) error {
		// 查找关联 mail_messages
		var (
			msgID     uuid.UUID
			digest    []byte
			dedupeKey string
			tplKey    string
			expiresAt *time.Time
			foundMsg  bool
		)
		mErr := pgtx.QueryRow(ctx, `
			SELECT id, recipient_digest, dedupe_key, template_key, expires_at
			FROM mail_messages
			WHERE provider_ref = $1
		`, ref).Scan(&msgID, &digest, &dedupeKey, &tplKey, &expiresAt)
		if mErr == nil {
			foundMsg = true
		} else if !errors.Is(mErr, pgx.ErrNoRows) {
			return mErr
		}

		var msgIDArg any
		if foundMsg {
			msgIDArg = msgID
		}
		var reasonArg any
		if rc := strings.TrimSpace(ev.ReasonCode); rc != "" {
			reasonArg = rc
		}

		// 幂等登记 mail_events(provider_event UNIQUE)，使用 ON CONFLICT DO NOTHING 避免中止事务
		tag, insErr := pgtx.Exec(ctx, `
			INSERT INTO mail_events (id, message_id, provider_event, kind, reason_code, occurred_at)
			VALUES ($1, $2, $3, $4, $5, $6)
			ON CONFLICT (provider_event) DO NOTHING
		`, id.NewV7(), msgIDArg, pe, kind, reasonArg, occurredAt)
		if insErr != nil {
			return insErr
		}
		if tag.RowsAffected() == 0 {
			result = ProcessResult{Accepted: true, Duplicate: true, Action: "duplicate_ignored"}
			return nil
		}

		if !foundMsg {
			result = ProcessResult{Accepted: true, Action: "recorded_unmatched"}
			return nil
		}

		category := strings.TrimSpace(ev.Category)
		if category == "" {
			category = "transactional"
		}
		reason := strings.TrimSpace(ev.ReasonCode)
		if reason == "" {
			reason = kind
		}

		bounceType := strings.ToLower(strings.TrimSpace(ev.BounceType))
		switch kind {
		case "send":
			result = ProcessResult{Accepted: true, Action: "send_recorded"}
		case "delivery":
			_, _ = pgtx.Exec(ctx, `UPDATE mail_messages SET state = 'delivered' WHERE id = $1`, msgID)
			result = ProcessResult{Accepted: true, Action: "delivered"}
		case "complaint", "reject":
			if err := upsertSuppression(ctx, pgtx, digest, category, reason); err != nil {
				return err
			}
			_, _ = pgtx.Exec(ctx, `UPDATE mail_messages SET state = 'suppressed' WHERE id = $1`, msgID)
			result = ProcessResult{Accepted: true, Action: "suppressed"}
		case "bounce":
			if bounceType == "transient" {
				delay, canRetry := computeTransientRetry(ctx, pgtx, msgID, expiresAt)
				if canRetry {
					_, _ = pgtx.Exec(ctx, `UPDATE mail_messages SET state = 'retrying' WHERE id = $1`, msgID)
					_, _ = pgtx.Exec(ctx, `
						UPDATE outbox
						SET finished_at = NULL, lease_until = NULL, available_at = $2, last_error_code = 'soft_bounce'
						WHERE topic = 'mail.send' AND business_key = $1
					`, dedupeKey, time.Now().UTC().Add(delay))
					result = ProcessResult{Accepted: true, Action: "retry_scheduled", RetryAfter: delay.String()}
				} else {
					_, _ = pgtx.Exec(ctx, `UPDATE mail_messages SET state = 'failed' WHERE id = $1`, msgID)
					result = ProcessResult{Accepted: true, Action: "retry_exhausted_failed"}
				}
			} else {
				// 永久退信（或未注明类型的硬退信）写入抑制名单（AT-060）
				if err := upsertSuppression(ctx, pgtx, digest, category, reason); err != nil {
					return err
				}
				_, _ = pgtx.Exec(ctx, `UPDATE mail_messages SET state = 'suppressed' WHERE id = $1`, msgID)
				result = ProcessResult{Accepted: true, Action: "suppressed"}
			}
		case "delay":
			delay, canRetry := computeTransientRetry(ctx, pgtx, msgID, expiresAt)
			if canRetry {
				_, _ = pgtx.Exec(ctx, `UPDATE mail_messages SET state = 'delayed' WHERE id = $1`, msgID)
				_, _ = pgtx.Exec(ctx, `
					UPDATE outbox
					SET finished_at = NULL, lease_until = NULL, available_at = $2, last_error_code = 'mail_delayed'
					WHERE topic = 'mail.send' AND business_key = $1
				`, dedupeKey, time.Now().UTC().Add(delay))
				result = ProcessResult{Accepted: true, Action: "retry_scheduled", RetryAfter: delay.String()}
			} else {
				_, _ = pgtx.Exec(ctx, `UPDATE mail_messages SET state = 'failed' WHERE id = $1`, msgID)
				result = ProcessResult{Accepted: true, Action: "retry_exhausted_failed"}
			}
		case "rendering_failure":
			_, _ = pgtx.Exec(ctx, `UPDATE mail_messages SET state = 'failed' WHERE id = $1`, msgID)
			result = ProcessResult{Accepted: true, Action: "failed_manual_queue"}
		default:
			result = ProcessResult{Accepted: true, Action: "recorded"}
		}
		return nil
	})
	if err != nil {
		return ProcessResult{}, fmt.Errorf("处理邮件事件失败: %w", err)
	}
	if p.Logger != nil {
		p.Logger.Info("SES 邮件事件已处理",
			slog.String("provider_event", pe),
			slog.String("kind", kind),
			slog.String("action", result.Action),
			slog.Bool("duplicate", result.Duplicate),
		)
	}
	return result, nil
}

func upsertSuppression(ctx context.Context, pgtx pgx.Tx, digest []byte, category, reason string) error {
	_, err := pgtx.Exec(ctx, `
		INSERT INTO suppressions (recipient_digest, category, reason)
		VALUES ($1, $2, $3)
		ON CONFLICT (recipient_digest) DO UPDATE
		SET category = EXCLUDED.category,
		    reason = EXCLUDED.reason,
		    created_at = now()
	`, digest, category, reason)
	return err
}

// computeTransientRetry 按 1m / 5m / 30m 序列退避，且绝不超过邮件令牌 expires_at。
func computeTransientRetry(ctx context.Context, pgtx pgx.Tx, msgID uuid.UUID, expiresAt *time.Time) (time.Duration, bool) {
	var priorCount int
	_ = pgtx.QueryRow(ctx, `
		SELECT COUNT(*) FROM mail_events
		WHERE message_id = $1 AND kind IN ('delay', 'bounce')
	`, msgID).Scan(&priorCount)
	idx := priorCount - 1
	if idx < 0 {
		idx = 0
	}
	if idx >= len(TransientRetryBackoff) {
		return 0, false
	}
	delay := TransientRetryBackoff[idx]
	if expiresAt != nil && !time.Now().UTC().Add(delay).Before(*expiresAt) {
		return 0, false
	}
	return delay, true
}

// MailRetryDelay 返回 worker 遇到临时 SMTP 故障时使用的退避时长（1m / 5m / 30m）。
func MailRetryDelay(attempts int) (time.Duration, bool) {
	idx := attempts - 1
	if idx < 0 {
		idx = 0
	}
	if idx >= len(TransientRetryBackoff) {
		return 0, false
	}
	return TransientRetryBackoff[idx], true
}

func normalizeSESEventType(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "send":
		return "send"
	case "delivery":
		return "delivery"
	case "delay":
		return "delay"
	case "bounce":
		return "bounce"
	case "complaint":
		return "complaint"
	case "reject":
		return "reject"
	case "renderingfailure", "rendering_failure":
		return "rendering_failure"
	default:
		return ""
	}
}

// MarkExhausted 用于在 mail.send 重试耗尽后记录 failed 态。
func MarkExhausted(ctx context.Context, pool *pgxpool.Pool, rec outbox.Record) {
	_, _ = pool.Exec(ctx, `UPDATE mail_messages SET state = 'failed' WHERE dedupe_key = $1`, rec.BusinessKey)
}
