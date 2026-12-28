package billing

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/audit"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/jsonx"
	"github.com/linketic/linketic/internal/platform/logx"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/platform/tx"
	"github.com/linketic/linketic/internal/settings"
)

const (
	stepUpTTL            = 10 * time.Minute
	sandboxPortalBaseURL = "https://billing-sandbox.linketic.test"
	freePlanIDStr        = "00000000-0000-4000-8000-000000000051"
)

// UsageDTO 严格对齐 contracts/openapi.yaml Usage。
type UsageDTO struct {
	Metric   string  `json:"metric"`
	Used     int64   `json:"used"`
	Reserved int64   `json:"reserved"`
	Limit    *int64  `json:"limit"`
	ResetsAt *string `json:"resets_at,omitempty"`
}

// BillDTO 严格对齐 contracts/openapi.yaml Bill。
type BillDTO struct {
	Tier    string     `json:"tier"`
	Mode    string     `json:"mode"`
	Status  string     `json:"status"`
	RenewAt *string    `json:"renew_at,omitempty"`
	EndAt   *string    `json:"end_at,omitempty"`
	Usage   []UsageDTO `json:"usage"`
}

// InvoiceDTO 严格对齐 contracts/openapi.yaml Invoice。
type InvoiceDTO struct {
	ID          string `json:"id"`
	AmountMinor int64  `json:"amount_minor"`
	Currency    string `json:"currency"`
	State       string `json:"state"`
	CreatedAt   string `json:"created_at"`
}

// CheckoutInput 严格对齐 contracts/openapi.yaml CheckoutInput。
type CheckoutInput struct {
	PlanID   string `json:"plan_id"`
	Period   string `json:"period"`
	Currency string `json:"currency"`
	Method   string `json:"method"`
	Mode     string `json:"mode"`
	PolicyID string `json:"policy_id"`
}

// RequestRefundInput 严格对齐 contracts/openapi.yaml RequestRefundInput。
type RequestRefundInput struct {
	InvoiceID string `json:"invoice_id"`
	Reason    string `json:"reason"`
}

// Service 提供计费视图、结账/取消/恢复/退款申请与 Stripe 客户端/签名回调处理（docs/18-billing-ops.md）。
type Service struct {
	Pool          *pgxpool.Pool
	Config        config.Config
	Cipher        *crypto.Cipher
	WebhookSecret string
	Stripe        *StripeClient
	Settings      *settings.Service
	Now           func() time.Time
}

func (s *Service) nowUTC() time.Time {
	if s != nil && s.Now != nil {
		return s.Now().UTC()
	}
	return time.Now().UTC()
}

func (s *Service) effectivePayments(ctx context.Context) settings.PaymentsRuntime {
	if s.Settings != nil {
		return s.Settings.EffectivePayments(ctx)
	}
	mode := strings.ToLower(strings.TrimSpace(s.Config.BillingMode))
	rt := settings.PaymentsRuntime{
		BillingMode:          mode,
		EffectiveMode:        "disabled",
		DBAllowPaidCheckout:  s.Config.AllowPaidCheckout,
		EnvAllowPaidCheckout: s.Config.AllowPaidCheckout,
		StripeSecretKey:      s.Config.StripeSecretKey,
		StripeWebhookSecret:  s.WebhookSecret,
		StripeAPIBaseURL:     s.Config.StripeAPIBaseURL,
	}
	switch {
	case (mode == "fixture" || mode == "sandbox") && s.Config.IsDevOrTest():
		rt.EffectiveMode = "sandbox"
		rt.EffectiveAllowPaid = true
		rt.EnabledMethods = []string{"alipay", "wechat_pay", "card"}
	case (mode == "live" || mode == "stripe") && s.Config.AllowPaidCheckout && s.Stripe != nil:
		rt.StripeEnabled = true
		rt.StripeReady = true
		rt.EnabledMethods = []string{"card"}
		rt.EffectiveMode = "live"
		rt.EffectiveAllowPaid = true
	default:
		rt.DisabledReason = "当前环境未开启结账功能。"
	}
	return rt
}

func (s *Service) effectiveStripeClient(ctx context.Context, rt settings.PaymentsRuntime) (*StripeClient, error) {
	if s.Stripe != nil && s.Settings == nil {
		return s.Stripe, nil
	}
	if rt.StripeSecretKey == "" {
		if s.Stripe != nil {
			return s.Stripe, nil
		}
		return nil, errors.New("缺少 Stripe Secret Key")
	}
	if s.Stripe != nil && s.Stripe.SecretKey == rt.StripeSecretKey &&
		strings.TrimRight(s.Stripe.BaseURL, "/") == strings.TrimRight(nonEmptyStr(rt.StripeAPIBaseURL, defaultStripeAPIBaseURL), "/") {
		if len(rt.StripePriceMap) > 0 {
			s.Stripe.PriceMap = rt.StripePriceMap
		}
		return s.Stripe, nil
	}
	pmBytes, _ := json.Marshal(rt.StripePriceMap)
	cli, err := NewStripeClient(rt.StripeSecretKey, rt.StripeAPIBaseURL, string(pmBytes))
	if err != nil {
		return nil, err
	}
	return cli, nil
}

func nonEmptyStr(a, b string) string {
	if strings.TrimSpace(a) != "" {
		return strings.TrimSpace(a)
	}
	return b
}

// NewService 初始化计费服务；生产模式禁止使用 fixture 或缺失 STRIPE_WEBHOOK_SECRET/STRIPE_SECRET_KEY。
func NewService(pool *pgxpool.Pool, cfg config.Config) (*Service, error) {
	cipher, err := crypto.NewCipherFromEncoded(cfg.FieldEncryptionKey)
	if err != nil {
		return nil, err
	}
	whSecret := strings.TrimSpace(cfg.StripeWebhookSecret)
	if whSecret == "" {
		whSecret = strings.TrimSpace(os.Getenv("STRIPE_WEBHOOK_SECRET"))
	}
	if whSecret == "" && cfg.IsDevOrTest() && cfg.BillingMode == "fixture" {
		// 仅开发/测试沙箱允许由 session_secret 派生固定本地验签密钥，绝不进入生产路径
		sum := crypto.SHA256Bytes([]byte("linketic-dev-stripe-webhook:" + cfg.SessionSecret))
		whSecret = fmt.Sprintf("whsec_dev_%x", sum[:16])
	}
	var stripeCli *StripeClient
	if strings.EqualFold(cfg.BillingMode, "stripe") && strings.TrimSpace(cfg.StripeSecretKey) != "" {
		sc, err := NewStripeClient(cfg.StripeSecretKey, cfg.StripeAPIBaseURL, cfg.StripePriceMapJSON)
		if err != nil {
			return nil, err
		}
		stripeCli = sc
	}
	return &Service{
		Pool:          pool,
		Config:        cfg,
		Cipher:        cipher,
		WebhookSecret: whSecret,
		Stripe:        stripeCli,
	}, nil
}

func (s *Service) requireOwner(w http.ResponseWriter, r *http.Request) (httpapi.AuthPrincipal, uuid.UUID, bool) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return p, uuid.Nil, false
	}
	wid, err := uuid.Parse(chi.URLParam(r, "wid"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return p, uuid.Nil, false
	}
	var role string
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT m.role FROM members m JOIN workspaces w ON w.id = m.workspace_id
		WHERE m.workspace_id = $1 AND m.user_id = $2 AND w.region = $3
	`, wid, p.UserID, s.Config.Region).Scan(&role); err != nil {
		httpapi.WriteNotFound(w, r)
		return p, uuid.Nil, false
	}
	if role != "owner" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅空间所有者可查看或管理账单与订阅。")
		return p, uuid.Nil, false
	}
	return p, wid, true
}

func (s *Service) requireStepUp(w http.ResponseWriter, r *http.Request, p httpapi.AuthPrincipal) bool {
	var stepUpAt *time.Time
	err := s.Pool.QueryRow(r.Context(), `
		SELECT step_up_at FROM sessions WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
	`, p.SessionID, p.UserID).Scan(&stepUpAt)
	if err != nil || stepUpAt == nil || time.Since(*stepUpAt) > stepUpTTL {
		httpapi.WriteForbidden(w, r, "step_up_required", "需要近期身份验证", "此操作涉及计费与资金安全，请先完成二次身份验证后继续。")
		return false
	}
	return true
}

func (s *Service) buildBill(ctx context.Context, wid uuid.UUID) (BillDTO, error) {
	var tier string
	var limitsBytes []byte
	if err := s.Pool.QueryRow(ctx, `
		SELECT p.tier, p.limits
		FROM workspaces w
		JOIN plan_versions p ON p.id = w.plan_id
		WHERE w.id = $1
	`, wid).Scan(&tier, &limitsBytes); err != nil {
		return BillDTO{}, err
	}

	var limits struct {
		Creations   *int64 `json:"creations"`
		BytesStored *int64 `json:"bytes_stored"`
		BytesEgress *int64 `json:"bytes_egress"`
		Domains     *int64 `json:"domains"`
		Bio         *int64 `json:"bio"`
		Seats       *int64 `json:"seats"`
	}
	_ = json.Unmarshal(limitsBytes, &limits)

	now := s.nowUTC()
	mode := "prepaid"
	status := "active"
	var renewAt, endAt *string

	var subMode, subStatus string
	var periodEnd time.Time
	var cancelAtEnd bool
	err := s.Pool.QueryRow(ctx, `
		SELECT mode, status, period_end, cancel_at_end
		FROM subscriptions
		WHERE workspace_id = $1
		  AND status IN ('active', 'trialing', 'past_due')
		  AND period_end > $2
		ORDER BY period_end DESC
		LIMIT 1
	`, wid, now).Scan(&subMode, &subStatus, &periodEnd, &cancelAtEnd)
	if err == nil {
		mode = subMode
		status = subStatus
		if (subStatus == "active" || subStatus == "trialing") && cancelAtEnd {
			status = "cancelling"
		}
		endStr := periodEnd.UTC().Format(time.RFC3339)
		if cancelAtEnd || subMode == "prepaid" || subStatus == "canceled" {
			endAt = &endStr
		} else {
			renewAt = &endStr
		}
	} else {
		// 无活跃订阅时仅从真正覆盖 now 的非过期/未退款预付权益取最高 tier，并连续拼接后续同 tier 权益（遇到空隙停止）
		rows, qErr := s.Pool.Query(ctx, `
			SELECT e.starts_at, e.ends_at, COALESCE(pv.tier, e.benefits->>'tier', '')
			FROM entitlements e
			LEFT JOIN plan_versions pv ON pv.id::text = e.benefits->>'plan_id'
			WHERE e.workspace_id = $1
			  AND COALESCE(e.benefits->>'mode', '') = 'prepaid'
			  AND COALESCE(e.benefits->>'status', '') NOT IN ('expired', 'refunded')
			  AND (e.ends_at IS NULL OR e.ends_at > $2)
			ORDER BY e.starts_at ASC, e.ends_at ASC NULLS LAST
		`, wid, now)
		if qErr == nil {
			type entSpan struct {
				startsAt time.Time
				endsAt   *time.Time
				tier     string
			}
			var spans []entSpan
			for rows.Next() {
				var sp entSpan
				if rows.Scan(&sp.startsAt, &sp.endsAt, &sp.tier) == nil {
					sp.startsAt = sp.startsAt.UTC()
					if sp.endsAt != nil {
						eu := sp.endsAt.UTC()
						sp.endsAt = &eu
					}
					sp.tier = strings.ToLower(strings.TrimSpace(sp.tier))
					spans = append(spans, sp)
				}
			}
			rows.Close()

			bestRank := 0
			bestTier := ""
			var curEnd *time.Time
			infinite := false
			for _, sp := range spans {
				if !sp.startsAt.After(now) {
					r := tierRank(sp.tier)
					if r > bestRank {
						bestRank = r
						bestTier = sp.tier
						curEnd = sp.endsAt
						infinite = sp.endsAt == nil
					} else if r == bestRank && bestTier != "" {
						if sp.endsAt == nil {
							infinite = true
							curEnd = nil
						} else if !infinite && (curEnd == nil || sp.endsAt.After(*curEnd)) {
							curEnd = sp.endsAt
						}
					}
				}
			}
			if bestTier != "" && !infinite && curEnd != nil {
				// 连续拼接同 tier 的未来已购权益（e.starts_at <= curEnd，遇空隙立即停止）
				for _, sp := range spans {
					if sp.tier != bestTier || !sp.startsAt.After(now) {
						continue
					}
					if !sp.startsAt.After(*curEnd) {
						if sp.endsAt == nil {
							infinite = true
							curEnd = nil
							break
						}
						if sp.endsAt.After(*curEnd) {
							curEnd = sp.endsAt
						}
					}
				}
			}
			if bestTier != "" {
				mode = "prepaid"
				status = "active"
				if !infinite && curEnd != nil {
					endStr := curEnd.UTC().Format(time.RFC3339)
					endAt = &endStr
				}
			}
		}
	}

	periodKey := now.Format("2006-01")
	nextMonth := time.Date(now.Year(), now.Month()+1, 1, 0, 0, 0, 0, time.UTC).Format(time.RFC3339)

	var cUsed, cRes, bsUsed, bsRes, beUsed, beRes int64
	_ = s.Pool.QueryRow(ctx, `SELECT used, reserved FROM usage_buckets WHERE workspace_id=$1 AND metric='creations' AND period_key=$2`, wid, periodKey).Scan(&cUsed, &cRes)
	_ = s.Pool.QueryRow(ctx, `SELECT used, reserved FROM usage_buckets WHERE workspace_id=$1 AND metric='bytes_stored' AND period_key='lifetime'`, wid).Scan(&bsUsed, &bsRes)
	_ = s.Pool.QueryRow(ctx, `SELECT used, reserved FROM usage_buckets WHERE workspace_id=$1 AND metric='bytes_egress' AND period_key=$2`, wid, periodKey).Scan(&beUsed, &beRes)

	var domCount, bioCount, seatCount int64
	_ = s.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM domains WHERE workspace_id=$1 AND state NOT IN ('released','detaching')`, wid).Scan(&domCount)
	_ = s.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM resources WHERE workspace_id=$1 AND kind='bio' AND deleted_at IS NULL`, wid).Scan(&bioCount)
	_ = s.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM members WHERE workspace_id=$1`, wid).Scan(&seatCount)

	return BillDTO{
		Tier:    tier,
		Mode:    mode,
		Status:  status,
		RenewAt: renewAt,
		EndAt:   endAt,
		Usage: []UsageDTO{
			{Metric: "creations", Used: cUsed, Reserved: cRes, Limit: limits.Creations, ResetsAt: &nextMonth},
			{Metric: "bytes_stored", Used: bsUsed, Reserved: bsRes, Limit: limits.BytesStored},
			{Metric: "bytes_egress", Used: beUsed, Reserved: beRes, Limit: limits.BytesEgress, ResetsAt: &nextMonth},
			{Metric: "domains", Used: domCount, Reserved: 0, Limit: limits.Domains},
			{Metric: "bio", Used: bioCount, Reserved: 0, Limit: limits.Bio},
			{Metric: "seats", Used: seatCount, Reserved: 0, Limit: limits.Seats},
		},
	}, nil
}

// HandleGetBill 处理 GET /api/v1/workspaces/{wid}/billing（仅 owner）。
func (s *Service) HandleGetBill(w http.ResponseWriter, r *http.Request) {
	_, wid, ok := s.requireOwner(w, r)
	if !ok {
		return
	}
	bill, err := s.buildBill(r.Context(), wid)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, bill)
}

// HandleListInvoices 处理 GET /api/v1/workspaces/{wid}/billing/invoices（仅 owner）。
func (s *Service) HandleListInvoices(w http.ResponseWriter, r *http.Request) {
	_, wid, ok := s.requireOwner(w, r)
	if !ok {
		return
	}
	rows, err := s.Pool.Query(r.Context(), `
		SELECT id, amount_minor, currency, status, created_at
		FROM invoices
		WHERE workspace_id = $1
		ORDER BY created_at DESC, id DESC
		LIMIT 50
	`, wid)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()

	items := make([]InvoiceDTO, 0)
	for rows.Next() {
		var invID uuid.UUID
		var amount int64
		var cur, st string
		var ts time.Time
		if rows.Scan(&invID, &amount, &cur, &st, &ts) == nil {
			items = append(items, InvoiceDTO{
				ID:          invID.String(),
				AmountMinor: amount,
				Currency:    strings.TrimSpace(cur),
				State:       st,
				CreatedAt:   ts.UTC().Format(time.RFC3339),
			})
		}
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"items":       items,
		"next_cursor": nil,
	})
}

// HandleGetInvoiceReceipt 处理 GET /api/v1/workspaces/{wid}/billing/invoices/{id}（仅 owner）。
func (s *Service) HandleGetInvoiceReceipt(w http.ResponseWriter, r *http.Request) {
	_, wid, ok := s.requireOwner(w, r)
	if !ok {
		return
	}
	invID, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var providerRef string
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT provider_ref FROM invoices WHERE id = $1 AND workspace_id = $2
	`, invID, wid).Scan(&providerRef); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if strings.EqualFold(s.Config.BillingMode, "stripe") && s.Stripe != nil {
		u, err := s.Stripe.GetInvoiceHostedURL(r.Context(), providerRef)
		if err != nil {
			httpx.WriteProblem(w, r, http.StatusBadGateway, "provider_error", "获取凭证失败", "支付渠道暂未返回凭证链接，请稍后重试。", nil)
			return
		}
		httpx.WriteJSON(w, http.StatusOK, map[string]string{"url": u})
		return
	}
	if s.Config.IsDevOrTest() && s.Config.BillingMode == "fixture" {
		httpx.WriteJSON(w, http.StatusOK, map[string]string{
			"url": fmt.Sprintf("%s/receipts/%s", sandboxPortalBaseURL, invID.String()),
		})
		return
	}
	httpx.WriteProblem(w, r, http.StatusServiceUnavailable, "temporarily_unavailable", "凭证查询暂不可用", "当前环境未配置真实支付凭证渠道。", nil)
}

// HandleCheckout 处理 POST /api/v1/workspaces/{wid}/billing/checkout（owner+stepup）。
// AT-056：alipay/wechat_pay 选择 recurring 一律返回 422 invalid_mode。
func (s *Service) HandleCheckout(w http.ResponseWriter, r *http.Request) {
	p, wid, ok := s.requireOwner(w, r)
	if !ok {
		return
	}
	if !s.requireStepUp(w, r, p) {
		return
	}
	var input CheckoutInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "结账参数无效："+err.Error(), nil)
		return
	}
	if input.Period != "month" && input.Period != "year" {
		httpapi.WriteBadRequest(w, r, "计费周期仅支持 month 或 year。", nil)
		return
	}
	cur := strings.ToUpper(strings.TrimSpace(input.Currency))
	if cur != "USD" && cur != "CNY" {
		httpapi.WriteBadRequest(w, r, "暂仅支持 USD 或 CNY 结算币种。", nil)
		return
	}
	if input.Method != "card" && input.Method != "alipay" && input.Method != "wechat_pay" {
		httpapi.WriteBadRequest(w, r, "不支持的支付方式。", nil)
		return
	}
	if input.Mode != "recurring" && input.Mode != "prepaid" {
		httpapi.WriteBadRequest(w, r, "不支持的计费模式。", nil)
		return
	}

	// AT-056：支付宝与微信支付仅支持单次预付，严禁自动续费
	if (input.Method == "alipay" || input.Method == "wechat_pay") && input.Mode == "recurring" {
		httpx.WriteProblem(w, r, http.StatusUnprocessableEntity, "invalid_mode",
			"不支持的续费方式", "微信支付与支付宝仅支持单次预付，不支持自动续费。", map[string]string{
				"mode": "请切换为单次预付（prepaid）或改用银行卡自动续费",
			})
		return
	}

	planID, err1 := uuid.Parse(strings.TrimSpace(input.PlanID))
	policyID, err2 := uuid.Parse(strings.TrimSpace(input.PolicyID))
	if err1 != nil || err2 != nil {
		httpapi.WriteBadRequest(w, r, "套餐或协议版本标识无效。", nil)
		return
	}

	var tier string
	var pricesBytes []byte
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT tier, prices FROM plan_versions WHERE id = $1
	`, planID).Scan(&tier, &pricesBytes); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if tier == "free" || tier == "enterprise" {
		httpapi.WriteBadRequest(w, r, "该套餐不支持在线自助结账。", nil)
		return
	}
	var policyExists bool
	_ = s.Pool.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM legal_versions WHERE id = $1)`, policyID).Scan(&policyExists)
	if !policyExists {
		httpapi.WriteBadRequest(w, r, "服务协议版本无效，请刷新页面后重试。", nil)
		return
	}

	var wsSlug string
	_ = s.Pool.QueryRow(r.Context(), `SELECT slug FROM workspaces WHERE id = $1`, wid).Scan(&wsSlug)
	appOrigin := strings.TrimRight(s.Config.AppOrigin, "/")
	billingURL := appOrigin + "/w/" + wsSlug + "/billing"

	rt := s.effectivePayments(r.Context())
	if !rt.EffectiveAllowPaid || rt.EffectiveMode == "disabled" {
		httpapi.WriteForbidden(w, r, "checkout_disabled", "暂未开放结账", nonEmptyStr(rt.DisabledReason, "当前环境或后台设置未开启结账功能。"))
		return
	}

	amountMinor, priceOK := resolveAuthoritativePrice(pricesBytes, cur, input.Period)
	if !priceOK || amountMinor <= 0 {
		httpapi.WriteBadRequest(w, r, "当前套餐/币种/周期未配置有效定价。", nil)
		return
	}

	planLabel := fmt.Sprintf("Linketic %s 套餐（%s）", strings.ToUpper(tier), map[string]string{"month": "月付", "year": "年付"}[input.Period])

	if rt.EffectiveMode == "live" {
		// 1. 原生支付宝直连优先（method=alipay 且支付宝通道就绪）
		if input.Method == "alipay" && rt.AlipayReady {
			if cur != "CNY" {
				httpapi.WriteBadRequest(w, r, "原生支付宝直连仅支持人民币（CNY）结算，请切换为 CNY 后重试。", nil)
				return
			}
			aliCli, err := NewAlipayClient(rt.AlipayAppID, rt.AlipayPrivateKey, rt.AlipayPublicKey, rt.AlipayGatewayURL)
			if err != nil {
				httpx.WriteProblem(w, r, http.StatusServiceUnavailable, "temporarily_unavailable",
					"支付宝通道配置无效", "支付宝直连凭据校验失败，请联系管理员。", nil)
				return
			}
			sessionRef := generateNativeOrderRef("lkali")
			payURL, err := aliCli.CreatePagePayURL(AlipayPagePayParams{
				OutTradeNo:  sessionRef,
				AmountMinor: amountMinor,
				Subject:     planLabel,
				NotifyURL:   appOrigin + "/callbacks/alipay",
				ReturnURL:   billingURL + "?checkout=success&session_ref=" + sessionRef,
			})
			if err != nil {
				httpx.WriteProblem(w, r, http.StatusBadGateway, "provider_error", "创建支付宝订单失败", "支付宝支付链接生成失败，请稍后重试。", nil)
				return
			}
			if _, err := s.Pool.Exec(r.Context(), `
				INSERT INTO billing_checkout_sessions (
					id, workspace_id, plan_id, provider, session_ref, mode, period, currency, method, amount_minor, status, created_by
				) VALUES ($1,$2,$3,'alipay',$4,$5,$6,$7,'alipay',$8,'open',$9)
			`, id.NewV7(), wid, planID, sessionRef, input.Mode, input.Period, cur, amountMinor, p.UserID); err != nil {
				httpapi.WriteInternal(w, r)
				return
			}
			_, _ = audit.Record(r.Context(), s.Pool, audit.Entry{
				WorkspaceID: &wid, ActorKind: "user", ActorID: &p.UserID,
				Event: "billing.checkout_created", ObjectKind: "workspace", ObjectID: &wid,
				RequestID: logx.RequestIDFromContext(r.Context()),
				Facts: map[string]any{
					"tier": tier, "period": input.Period, "currency": cur,
					"method": "alipay", "provider": "alipay", "mode": input.Mode,
					"amount_minor": amountMinor, "session_ref": sessionRef, "sandbox": false,
				},
			})
			httpx.WriteJSON(w, http.StatusOK, map[string]any{
				"url":          payURL,
				"action_type":  "redirect",
				"qr_code_url":  "",
				"session_ref":  sessionRef,
				"provider":     "alipay",
				"amount_minor": amountMinor,
				"currency":     cur,
			})
			return
		}

		// 2. 原生微信支付 v3 Native 扫码直连优先（method=wechat_pay 且微信通道就绪）
		if input.Method == "wechat_pay" && rt.WechatReady {
			if cur != "CNY" {
				httpapi.WriteBadRequest(w, r, "原生微信支付仅支持人民币（CNY）结算，请切换为 CNY 后重试。", nil)
				return
			}
			wxCli, err := NewWechatPayClient(WechatPayConfig{
				MchID:       rt.WechatMchID,
				AppID:       rt.WechatAppID,
				MchSerialNo: rt.WechatMchSerialNo,
				PrivateKey:  rt.WechatPrivateKey,
				APIV3Key:    rt.WechatAPIV3Key,
				PublicKeyID: rt.WechatPublicKeyID,
				PublicKey:   rt.WechatPublicKey,
				BaseURL:     rt.WechatAPIBaseURL,
			})
			if err != nil {
				httpx.WriteProblem(w, r, http.StatusServiceUnavailable, "temporarily_unavailable",
					"微信支付通道配置无效", "微信支付 v3 凭据校验失败，请联系管理员。", nil)
				return
			}
			sessionRef := generateNativeOrderRef("lkwx")
			codeURL, err := wxCli.CreateNativeOrder(r.Context(), WechatNativeOrderParams{
				OutTradeNo:  sessionRef,
				Description: planLabel,
				AmountMinor: amountMinor,
				NotifyURL:   appOrigin + "/callbacks/wechat",
			})
			if err != nil {
				httpx.WriteProblem(w, r, http.StatusBadGateway, "provider_error", "创建微信支付订单失败", "微信支付渠道暂时不可用，请稍后重试。", nil)
				return
			}
			if _, err := s.Pool.Exec(r.Context(), `
				INSERT INTO billing_checkout_sessions (
					id, workspace_id, plan_id, provider, session_ref, mode, period, currency, method, amount_minor, code_url, status, created_by
				) VALUES ($1,$2,$3,'wechat_pay',$4,$5,$6,$7,'wechat_pay',$8,$9,'open',$10)
			`, id.NewV7(), wid, planID, sessionRef, input.Mode, input.Period, cur, amountMinor, codeURL, p.UserID); err != nil {
				httpapi.WriteInternal(w, r)
				return
			}
			_, _ = audit.Record(r.Context(), s.Pool, audit.Entry{
				WorkspaceID: &wid, ActorKind: "user", ActorID: &p.UserID,
				Event: "billing.checkout_created", ObjectKind: "workspace", ObjectID: &wid,
				RequestID: logx.RequestIDFromContext(r.Context()),
				Facts: map[string]any{
					"tier": tier, "period": input.Period, "currency": cur,
					"method": "wechat_pay", "provider": "wechat_pay", "mode": input.Mode,
					"amount_minor": amountMinor, "session_ref": sessionRef, "sandbox": false,
				},
			})
			httpx.WriteJSON(w, http.StatusOK, map[string]any{
				"url":          codeURL,
				"action_type":  "qrcode",
				"qr_code_url":  codeURL,
				"session_ref":  sessionRef,
				"provider":     "wechat_pay",
				"amount_minor": amountMinor,
				"currency":     cur,
			})
			return
		}

		// 3. 银行卡或未启用原生直连时的 Stripe 通道
		if !rt.StripeReady {
			httpapi.WriteBadRequest(w, r, "当前暂未启用所选支付通道，请改用其他已就绪的支付方式。", nil)
			return
		}
		stripeCli, err := s.effectiveStripeClient(r.Context(), rt)
		if err != nil || stripeCli == nil {
			httpx.WriteProblem(w, r, http.StatusServiceUnavailable, "temporarily_unavailable",
				"支付渠道未就绪", "当前环境尚未配置有效的 Stripe 凭据，请联系管理员。", nil)
			return
		}
		priceID, ok := stripeCli.ResolvePriceID(tier, cur, input.Period)
		if !ok {
			httpapi.WriteBadRequest(w, r, "当前套餐/币种/周期未配置对应的 Stripe 价格标识。", nil)
			return
		}
		var custRef string
		_ = s.Pool.QueryRow(r.Context(), `SELECT customer_ref FROM subscriptions WHERE workspace_id = $1 AND provider = 'stripe' ORDER BY period_end DESC LIMIT 1`, wid).Scan(&custRef)
		idempKey := strings.TrimSpace(r.Header.Get(httpapi.IdempotencyHeaderName))
		if idempKey == "" {
			idempKey = id.NewV7().String()
		}
		sessionID, checkoutURL, err := stripeCli.CreateCheckoutSessionWithID(r.Context(), CheckoutSessionParams{
			WorkspaceID: wid.String(),
			PlanID:      planID.String(),
			PriceID:     priceID,
			CustomerRef: custRef,
			Method:      input.Method,
			Mode:        input.Mode,
			Period:      input.Period,
			SuccessURL:  billingURL + "?checkout=success",
			CancelURL:   billingURL + "?checkout=cancelled",
		}, idempKey)
		if err != nil {
			httpx.WriteProblem(w, r, http.StatusBadGateway, "provider_error", "创建结账会话失败", "支付渠道暂时不可用，请稍后重试。", nil)
			return
		}
		if sessionID != "" {
			_, _ = s.Pool.Exec(r.Context(), `
				INSERT INTO billing_checkout_sessions (
					id, workspace_id, plan_id, provider, session_ref, customer_ref, mode, period, currency, method, amount_minor, status, created_by
				) VALUES ($1,$2,$3,'stripe',$4,$5,$6,$7,$8,$9,$10,'open',$11)
				ON CONFLICT (session_ref) DO NOTHING
			`, id.NewV7(), wid, planID, sessionID, custRef, input.Mode, input.Period, cur, input.Method, amountMinor, p.UserID)
		}
		_, _ = audit.Record(r.Context(), s.Pool, audit.Entry{
			WorkspaceID: &wid, ActorKind: "user", ActorID: &p.UserID,
			Event: "billing.checkout_created", ObjectKind: "workspace", ObjectID: &wid,
			RequestID: logx.RequestIDFromContext(r.Context()),
			Facts: map[string]any{
				"tier": tier, "period": input.Period, "currency": cur,
				"method": input.Method, "provider": "stripe", "mode": input.Mode,
				"amount_minor": amountMinor, "sandbox": false, "session_ref": sessionID,
			},
		})
		httpx.WriteJSON(w, http.StatusOK, map[string]any{
			"url":          checkoutURL,
			"action_type":  "redirect",
			"qr_code_url":  "",
			"session_ref":  sessionID,
			"provider":     "stripe",
			"amount_minor": amountMinor,
			"currency":     cur,
		})
		return
	}

	if !s.Config.IsDevOrTest() || rt.EffectiveMode != "sandbox" {
		httpx.WriteProblem(w, r, http.StatusServiceUnavailable, "temporarily_unavailable",
			"支付渠道未就绪", "当前环境尚未配置真实支付渠道，请联系管理员。", nil)
		return
	}

	sessionRef := id.NewV7().String()
	sandboxURL := fmt.Sprintf("%s/checkout/%s?tier=%s&period=%s&currency=%s&method=%s&mode=%s",
		sandboxPortalBaseURL, sessionRef, tier, input.Period, cur, input.Method, input.Mode)
	actionType := "redirect"
	qrURL := ""
	if input.Method == "wechat_pay" {
		actionType = "qrcode"
		qrURL = sandboxURL
	}
	_, _ = audit.Record(r.Context(), s.Pool, audit.Entry{
		WorkspaceID: &wid, ActorKind: "user", ActorID: &p.UserID,
		Event: "billing.checkout_created", ObjectKind: "workspace", ObjectID: &wid,
		RequestID: logx.RequestIDFromContext(r.Context()),
		Facts: map[string]any{
			"tier": tier, "period": input.Period, "currency": cur,
			"method": input.Method, "provider": "sandbox", "mode": input.Mode,
			"amount_minor": amountMinor, "sandbox": true, "session_ref": sessionRef,
		},
	})
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"url":          sandboxURL,
		"action_type":  actionType,
		"qr_code_url":  qrURL,
		"session_ref":  sessionRef,
		"provider":     "sandbox",
		"amount_minor": amountMinor,
		"currency":     cur,
	})
}

// HandlePortal 处理 POST /api/v1/workspaces/{wid}/billing/portal（owner+stepup）。
func (s *Service) HandlePortal(w http.ResponseWriter, r *http.Request) {
	p, wid, ok := s.requireOwner(w, r)
	if !ok {
		return
	}
	if !s.requireStepUp(w, r, p) {
		return
	}
	rt := s.effectivePayments(r.Context())
	if rt.EffectiveMode == "live" {
		stripeCli, err := s.effectiveStripeClient(r.Context(), rt)
		if err != nil || stripeCli == nil {
			httpx.WriteProblem(w, r, http.StatusServiceUnavailable, "temporarily_unavailable",
				"支付管理暂不可用", "当前环境尚未配置有效的 Stripe 凭据。", nil)
			return
		}
		var custRef, wsSlug string
		err = s.Pool.QueryRow(r.Context(), `
			SELECT s.customer_ref, w.slug FROM subscriptions s
			JOIN workspaces w ON w.id = s.workspace_id
			WHERE s.workspace_id = $1 AND s.provider = 'stripe' AND s.customer_ref <> ''
			ORDER BY s.period_end DESC LIMIT 1
		`, wid).Scan(&custRef, &wsSlug)
		if err != nil {
			httpapi.WriteConflict(w, r, "no_billing_customer", "暂无外部支付档案", "请先完成一次付费订阅后再打开支付管理门户。")
			return
		}
		retURL := strings.TrimRight(s.Config.AppOrigin, "/") + "/w/" + wsSlug + "/billing"
		idempKey := strings.TrimSpace(r.Header.Get(httpapi.IdempotencyHeaderName))
		if idempKey == "" {
			idempKey = id.NewV7().String()
		}
		portalURL, err := stripeCli.CreatePortalSession(r.Context(), custRef, retURL, idempKey)
		if err != nil {
			httpx.WriteProblem(w, r, http.StatusBadGateway, "provider_error", "打开支付门户失败", "支付渠道暂时不可用，请稍后重试。", nil)
			return
		}
		httpx.WriteJSON(w, http.StatusOK, map[string]string{"url": portalURL})
		return
	}
	if !s.Config.IsDevOrTest() || rt.EffectiveMode != "sandbox" {
		httpx.WriteProblem(w, r, http.StatusServiceUnavailable, "temporarily_unavailable",
			"支付管理暂不可用", nonEmptyStr(rt.DisabledReason, "当前环境尚未接入真实支付渠道。"), nil)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]string{
		"url": fmt.Sprintf("%s/portal/%s", sandboxPortalBaseURL, wid.String()),
	})
}

// HandleCancelPlan 处理 POST /api/v1/workspaces/{wid}/billing/cancel（owner+stepup，期末取消）。
func (s *Service) HandleCancelPlan(w http.ResponseWriter, r *http.Request) {
	p, wid, ok := s.requireOwner(w, r)
	if !ok {
		return
	}
	if !s.requireStepUp(w, r, p) {
		return
	}
	var subID uuid.UUID
	var periodEnd time.Time
	var extID, provider string
	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		if err := tx.Acquire(r.Context(), pgtx, tx.LockSet{Workspaces: []uuid.UUID{wid}}); err != nil {
			return err
		}
		err := pgtx.QueryRow(r.Context(), `
			SELECT id, period_end, provider, external_id FROM subscriptions
			WHERE workspace_id = $1 AND status IN ('active','trialing')
			ORDER BY period_end DESC LIMIT 1 FOR UPDATE
		`, wid).Scan(&subID, &periodEnd, &provider, &extID)
		if err != nil {
			return err
		}
		rt := s.effectivePayments(r.Context())
		if rt.EffectiveMode == "live" && provider == "stripe" && extID != "" {
			if stripeCli, sErr := s.effectiveStripeClient(r.Context(), rt); sErr == nil && stripeCli != nil {
				if err := stripeCli.SetCancelAtPeriodEnd(r.Context(), extID, true, "cancel:"+subID.String()); err != nil {
					return err
				}
			} else if sErr != nil {
				return sErr
			}
		}
		if _, err := pgtx.Exec(r.Context(), `UPDATE subscriptions SET cancel_at_end = true WHERE id = $1`, subID); err != nil {
			return err
		}
		_, err = audit.Record(r.Context(), pgtx, audit.Entry{
			WorkspaceID: &wid, ActorKind: "user", ActorID: &p.UserID,
			Event: "billing.cancel_scheduled", ObjectKind: "subscription", ObjectID: &subID,
			RequestID: logx.RequestIDFromContext(r.Context()),
			Facts:     map[string]any{"period_end": periodEnd.UTC().Format(time.RFC3339)},
		})
		if err == nil {
			s.enqueueOwnerBillingMail(r.Context(), pgtx, wid, "cancelled", "billing_cancel:"+subID.String()+":"+periodEnd.UTC().Format("20060102"), map[string]string{
				"expires": periodEnd.UTC().Format("2006-01-02"),
			})
		}
		return err
	})
	if txErr != nil {
		if errors.Is(txErr, pgx.ErrNoRows) {
			httpapi.WriteConflict(w, r, "no_active_subscription", "当前无有效自动续费订阅", "此空间当前处于免费版或单次预付状态，无需取消续费。")
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	bill, err := s.buildBill(r.Context(), wid)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, bill)
}

// HandleResumePlan 处理 POST /api/v1/workspaces/{wid}/billing/resume（owner+stepup，撤销取消）。
func (s *Service) HandleResumePlan(w http.ResponseWriter, r *http.Request) {
	p, wid, ok := s.requireOwner(w, r)
	if !ok {
		return
	}
	if !s.requireStepUp(w, r, p) {
		return
	}
	var subID uuid.UUID
	var provider, extID string
	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		if err := tx.Acquire(r.Context(), pgtx, tx.LockSet{Workspaces: []uuid.UUID{wid}}); err != nil {
			return err
		}
		if err := pgtx.QueryRow(r.Context(), `
			SELECT id, provider, external_id FROM subscriptions
			WHERE workspace_id = $1 AND status IN ('active','trialing')
			ORDER BY period_end DESC LIMIT 1 FOR UPDATE
		`, wid).Scan(&subID, &provider, &extID); err != nil {
			return err
		}
		rt := s.effectivePayments(r.Context())
		if rt.EffectiveMode == "live" && provider == "stripe" && extID != "" {
			if stripeCli, sErr := s.effectiveStripeClient(r.Context(), rt); sErr == nil && stripeCli != nil {
				if err := stripeCli.SetCancelAtPeriodEnd(r.Context(), extID, false, "resume:"+subID.String()); err != nil {
					return err
				}
			} else if sErr != nil {
				return sErr
			}
		}
		if _, err := pgtx.Exec(r.Context(), `UPDATE subscriptions SET cancel_at_end = false WHERE id = $1`, subID); err != nil {
			return err
		}
		_, err := audit.Record(r.Context(), pgtx, audit.Entry{
			WorkspaceID: &wid, ActorKind: "user", ActorID: &p.UserID,
			Event: "billing.cancel_resumed", ObjectKind: "subscription", ObjectID: &subID,
			RequestID: logx.RequestIDFromContext(r.Context()),
		})
		return err
	})
	if txErr != nil {
		if errors.Is(txErr, pgx.ErrNoRows) {
			httpapi.WriteConflict(w, r, "no_active_subscription", "当前无待取消订阅", "未找到可恢复续费的订阅。")
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	bill, err := s.buildBill(r.Context(), wid)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, bill)
}

// HandleRequestRefund 处理 POST /api/v1/workspaces/{wid}/billing/refund（owner+stepup，202 Job）。
func (s *Service) HandleRequestRefund(w http.ResponseWriter, r *http.Request) {
	p, wid, ok := s.requireOwner(w, r)
	if !ok {
		return
	}
	if !s.requireStepUp(w, r, p) {
		return
	}
	var input RequestRefundInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "退款申请参数无效。", nil)
		return
	}
	invID, err := uuid.Parse(strings.TrimSpace(input.InvoiceID))
	reason := strings.TrimSpace(input.Reason)
	if err != nil || reason == "" {
		httpapi.WriteBadRequest(w, r, "请选择有效账单并填写退款原因。", nil)
		return
	}

	jobID := id.NewV7()
	refundID := id.NewV7()
	errNotPaid := errors.New("invoice_not_refundable")
	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		var amount int64
		var st string
		if err := pgtx.QueryRow(r.Context(), `
			SELECT amount_minor, status FROM invoices WHERE id = $1 AND workspace_id = $2 FOR UPDATE
		`, invID, wid).Scan(&amount, &st); err != nil {
			return err
		}
		if amount <= 0 || (st != "paid" && st != "partially_refunded") {
			return errNotPaid
		}
		var already int64
		_ = pgtx.QueryRow(r.Context(), `
			SELECT COALESCE(SUM(amount_minor), 0) FROM refunds WHERE invoice_id = $1 AND status IN ('pending','succeeded')
		`, invID).Scan(&already)
		remain := amount - already
		if remain <= 0 {
			return errNotPaid
		}
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO refunds (id, invoice_id, amount_minor, reason, status)
			VALUES ($1, $2, $3, $4, 'pending')
		`, refundID, invID, remain, reason); err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO jobs (id, workspace_id, user_id, kind, state, progress)
			VALUES ($1, $2, $3, 'billing.refund', 'queued', 0)
		`, jobID, wid, p.UserID); err != nil {
			return err
		}
		_, err := audit.Record(r.Context(), pgtx, audit.Entry{
			WorkspaceID: &wid, ActorKind: "user", ActorID: &p.UserID,
			Event: "billing.refund_requested", ObjectKind: "invoice", ObjectID: &invID,
			RequestID: logx.RequestIDFromContext(r.Context()),
			Facts:     map[string]any{"refund_id": refundID.String(), "amount_minor": remain, "reason": reason},
		})
		return err
	})
	if txErr != nil {
		if errors.Is(txErr, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		if errors.Is(txErr, errNotPaid) {
			httpapi.WriteConflict(w, r, "invoice_not_refundable", "当前账单不可申请退款", "仅已支付且仍有可退余额的账单可提交退款申请。")
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusAccepted, map[string]any{
		"id":       jobID.String(),
		"kind":     "billing.refund",
		"state":    "queued",
		"progress": 0,
	})
}

func (s *Service) enqueueOwnerBillingMail(ctx context.Context, pgtx pgx.Tx, wid uuid.UUID, templateKey, bizKey string, vars map[string]string) {
	if s.Cipher == nil {
		return
	}
	var ownerEmail, emailKey, wsSlug string
	if err := pgtx.QueryRow(ctx, `
		SELECT ue.address, ue.email_key, w.slug
		FROM members m
		JOIN user_emails ue ON ue.user_id = m.user_id AND ue.is_primary = true
		JOIN workspaces w ON w.id = m.workspace_id
		WHERE m.workspace_id = $1 AND m.role = 'owner'
		LIMIT 1
	`, wid).Scan(&ownerEmail, &emailKey, &wsSlug); err != nil {
		return
	}
	actionURL := strings.TrimRight(s.Config.AppOrigin, "/") + "/account/profile"
	if strings.TrimSpace(wsSlug) != "" {
		actionURL = strings.TrimRight(s.Config.AppOrigin, "/") + "/w/" + strings.TrimSpace(wsSlug) + "/billing"
	}
	mailID := id.NewV7()
	aad := "mail:" + mailID.String()
	rc, err := s.Cipher.Encrypt([]byte(ownerEmail), []byte(aad))
	if err != nil {
		return
	}
	wsCopy := wid
	_, _ = outbox.Enqueue(ctx, pgtx, outbox.Event{
		WorkspaceID: &wsCopy,
		Topic:       "mail.send",
		BusinessKey: bizKey,
		Payload: map[string]any{
			"template_key":     templateKey,
			"mail_id":          mailID.String(),
			"recipient_cipher": base64.StdEncoding.EncodeToString(rc),
			"recipient_digest": base64.StdEncoding.EncodeToString(crypto.SHA256Bytes([]byte(emailKey))),
			"aad":              aad,
			"action_url":       actionURL,
			"vars":             vars,
		},
	})
}

func formatMoneyMinor(currency string, amountMinor int64) string {
	cur := strings.ToUpper(strings.TrimSpace(currency))
	if cur == "" {
		cur = "USD"
	}
	return fmt.Sprintf("%s %.2f", cur, float64(amountMinor)/100.0)
}
