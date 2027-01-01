package billing

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/audit"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/domainx"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/jsonx"
	"github.com/linketic/linketic/internal/platform/logx"
	"github.com/linketic/linketic/internal/platform/tx"
	"github.com/linketic/linketic/internal/settings"
)

// InvoiceItem 表示账单行项目明细（同时承载可选履约元数据，兼容后台 plan_tier/quantity/unit_price_minor 字段）。
type InvoiceItem struct {
	Description    string `json:"description"`
	Kind           string `json:"kind,omitempty"`    // plan | topup | manual
	PlanID         string `json:"plan_id,omitempty"` // plan 履约用
	Tier           string `json:"tier,omitempty"`
	PlanTier       string `json:"plan_tier,omitempty"`
	Period         string `json:"period,omitempty"` // month | year
	Mode           string `json:"mode,omitempty"`   // prepaid | recurring
	UserID         string `json:"user_id,omitempty"`
	Qty            int    `json:"qty"`
	Quantity       int    `json:"quantity,omitempty"`
	UnitMinor      int64  `json:"unit_minor"`
	UnitPriceMinor int64  `json:"unit_price_minor,omitempty"`
	AmountMinor    int64  `json:"amount_minor"`
}

// UnmarshalJSON 兼容 tier/plan_tier、qty/quantity 与 unit_minor/unit_price_minor 两种字段命名。
func (it *InvoiceItem) UnmarshalJSON(data []byte) error {
	var raw struct {
		Description    string `json:"description"`
		Kind           string `json:"kind"`
		PlanID         string `json:"plan_id"`
		Tier           string `json:"tier"`
		PlanTier       string `json:"plan_tier"`
		Period         string `json:"period"`
		Mode           string `json:"mode"`
		UserID         string `json:"user_id"`
		Qty            int    `json:"qty"`
		Quantity       int    `json:"quantity"`
		UnitMinor      int64  `json:"unit_minor"`
		UnitPriceMinor int64  `json:"unit_price_minor"`
		AmountMinor    int64  `json:"amount_minor"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	tier := strings.ToLower(strings.TrimSpace(raw.Tier))
	if tier == "" {
		tier = strings.ToLower(strings.TrimSpace(raw.PlanTier))
	}
	qty := raw.Qty
	if qty <= 0 {
		qty = raw.Quantity
	}
	if qty <= 0 {
		qty = 1
	}
	unit := raw.UnitMinor
	if unit == 0 && raw.UnitPriceMinor > 0 {
		unit = raw.UnitPriceMinor
	}
	amt := raw.AmountMinor
	if amt == 0 && unit > 0 {
		amt = unit * int64(qty)
	}
	*it = InvoiceItem{
		Description:    raw.Description,
		Kind:           strings.ToLower(strings.TrimSpace(raw.Kind)),
		PlanID:         strings.TrimSpace(raw.PlanID),
		Tier:           tier,
		PlanTier:       tier,
		Period:         strings.ToLower(strings.TrimSpace(raw.Period)),
		Mode:           strings.ToLower(strings.TrimSpace(raw.Mode)),
		UserID:         strings.TrimSpace(raw.UserID),
		Qty:            qty,
		Quantity:       raw.Quantity,
		UnitMinor:      unit,
		UnitPriceMinor: raw.UnitPriceMinor,
		AmountMinor:    amt,
	}
	return nil
}

// InvoiceRefundDTO 表示账单收据内附带的退款明细。
type InvoiceRefundDTO struct {
	ID          string `json:"id"`
	AmountMinor int64  `json:"amount_minor"`
	ProviderRef string `json:"provider_ref,omitempty"`
	Reason      string `json:"reason"`
	Status      string `json:"status"`
	Destination string `json:"destination"`
	CreatedAt   string `json:"created_at"`
}

// PayInvoiceInput 表示客户对待付/逾期账单继续支付的请求体。
type PayInvoiceInput struct {
	Method    string `json:"method"`
	UseCredit *bool  `json:"use_credit,omitempty"`
}

// CancelInvoiceInput 表示客户取消待付账单的可选说明。
type CancelInvoiceInput struct {
	Reason string `json:"reason,omitempty"`
}

type gatewayPayParams struct {
	WorkspaceID uuid.UUID
	PlanID      uuid.UUID
	Tier        string
	Period      string
	Currency    string
	Method      string
	Mode        string
	Label       string
	AmountMinor int64
	BillingURL  string
	CustomerRef string
	IsTopup     bool
	HasDiscount bool
	IdempKey    string
}

type gatewayPayResult struct {
	URL        string
	ActionType string
	QRCodeURL  string
	SessionRef string
	Provider   string
}

func (s *Service) loadBillingConfig(ctx context.Context) settings.BillingConfigValue {
	if s.Settings != nil {
		cfg, _, _ := s.Settings.LoadBillingConfig(ctx)
		return cfg
	}
	return settings.DefaultBillingConfig()
}

func (s *Service) resolvePromoDiscount(ctx context.Context, rawSlug, tier, currency, period string, baseMinor int64, now time.Time) (appliedSlug string, discountMinor int64) {
	slug := strings.ToLower(strings.TrimSpace(rawSlug))
	if slug == "" || s.Settings == nil {
		return "", 0
	}
	if !settings.IsFlagEnabled(ctx, s.Pool, settings.FlagPromoCampaignsEnabled, true) {
		return "", 0
	}
	camp, status, ok := s.Settings.ResolveActivePromo(ctx, slug, now)
	if !ok || status != "active" {
		return "", 0
	}
	finalMinor := settings.ApplyPromoPrice(camp, tier, currency, period, baseMinor)
	if finalMinor >= baseMinor {
		return camp.Slug, 0
	}
	return camp.Slug, baseMinor - finalMinor
}

func (s *Service) shouldApplyCredit(ctx context.Context, explicit *bool, invoiceType string) bool {
	if invoiceType == "topup" {
		return false
	}
	if explicit != nil {
		return *explicit
	}
	return settings.IsFlagEnabled(ctx, s.Pool, settings.FlagCreditAutoApply, false)
}

func (s *Service) createGatewayPayment(ctx context.Context, rt settings.PaymentsRuntime, p gatewayPayParams) (gatewayPayResult, string, string, string, int) {
	if p.AmountMinor <= 0 {
		return gatewayPayResult{}, "invalid_amount", "应付金额无效", "待支付金额必须大于 0。", http.StatusBadRequest
	}
	if rt.EffectiveMode == "live" {
		// 1. 原生支付宝直连
		if p.Method == "alipay" && rt.AlipayReady {
			if p.Currency != "CNY" {
				return gatewayPayResult{}, "invalid_currency", "币种不支持", "原生支付宝直连仅支持人民币（CNY）结算，请切换为 CNY 后重试。", http.StatusBadRequest
			}
			aliCli, err := NewAlipayClient(rt.AlipayAppID, rt.AlipayPrivateKey, rt.AlipayPublicKey, rt.AlipayGatewayURL)
			if err != nil {
				return gatewayPayResult{}, "temporarily_unavailable", "支付宝通道配置无效", "支付宝直连凭据校验失败，请联系管理员。", http.StatusServiceUnavailable
			}
			sessionRef := generateNativeOrderRef("lkali")
			appOrigin := strings.TrimRight(s.Config.AppOrigin, "/")
			payURL, err := aliCli.CreatePagePayURL(AlipayPagePayParams{
				OutTradeNo:  sessionRef,
				AmountMinor: p.AmountMinor,
				Subject:     p.Label,
				NotifyURL:   appOrigin + "/callbacks/alipay",
				ReturnURL:   p.BillingURL + "?checkout=success&session_ref=" + sessionRef,
			})
			if err != nil {
				return gatewayPayResult{}, "provider_error", "创建支付宝订单失败", "支付宝支付链接生成失败，请稍后重试。", http.StatusBadGateway
			}
			return gatewayPayResult{
				URL:        payURL,
				ActionType: "redirect",
				SessionRef: sessionRef,
				Provider:   "alipay",
			}, "", "", "", 0
		}

		// 2. 原生微信支付 v3 Native 扫码直连
		if p.Method == "wechat_pay" && rt.WechatReady {
			if p.Currency != "CNY" {
				return gatewayPayResult{}, "invalid_currency", "币种不支持", "原生微信支付仅支持人民币（CNY）结算，请切换为 CNY 后重试。", http.StatusBadRequest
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
				return gatewayPayResult{}, "temporarily_unavailable", "微信支付通道配置无效", "微信支付 v3 凭据校验失败，请联系管理员。", http.StatusServiceUnavailable
			}
			if s.Config.IsDevOrTest() && strings.TrimSpace(rt.WechatAPIBaseURL) != "" {
				if u, uErr := url.Parse(strings.TrimSpace(rt.WechatAPIBaseURL)); uErr == nil && u.Hostname() != "" {
					wxCli.HTTPClient = domainx.NewSSRFSafeHTTPClient(nil, 12*time.Second, map[string]bool{strings.ToLower(u.Hostname()): true})
				}
			}
			sessionRef := generateNativeOrderRef("lkwx")
			appOrigin := strings.TrimRight(s.Config.AppOrigin, "/")
			codeURL, err := wxCli.CreateNativeOrder(ctx, WechatNativeOrderParams{
				OutTradeNo:  sessionRef,
				Description: p.Label,
				AmountMinor: p.AmountMinor,
				NotifyURL:   appOrigin + "/callbacks/wechat",
			})
			if err != nil {
				return gatewayPayResult{}, "provider_error", "创建微信支付订单失败", "微信支付渠道暂时不可用，请稍后重试。", http.StatusBadGateway
			}
			return gatewayPayResult{
				URL:        codeURL,
				ActionType: "qrcode",
				QRCodeURL:  codeURL,
				SessionRef: sessionRef,
				Provider:   "wechat_pay",
			}, "", "", "", 0
		}

		// 3. Stripe 通道
		if !rt.StripeReady {
			return gatewayPayResult{}, "method_unavailable", "支付方式未启用", "当前暂未启用所选支付通道，请改用其他已就绪的支付方式。", http.StatusBadRequest
		}
		if p.IsTopup {
			return gatewayPayResult{}, "method_unavailable", "暂不支持银行卡充值", "账号余额充值当前支持支付宝或微信支付。", http.StatusBadRequest
		}
		if p.HasDiscount {
			return gatewayPayResult{}, "method_unavailable", "金额不匹配", "当前银行卡通道使用固定价格 ID，暂不支持活动折扣或部分余额抵扣，请全额余额支付或改用支付宝/微信支付。", http.StatusBadRequest
		}
		stripeCli, err := s.effectiveStripeClient(ctx, rt)
		if err != nil || stripeCli == nil {
			return gatewayPayResult{}, "temporarily_unavailable", "支付渠道未就绪", "当前环境尚未配置有效的 Stripe 凭据，请联系管理员。", http.StatusServiceUnavailable
		}
		priceID, ok := stripeCli.ResolvePriceID(p.Tier, p.Currency, p.Period)
		if !ok {
			return gatewayPayResult{}, "price_missing", "价格配置缺失", "当前套餐/币种/周期未配置对应的 Stripe 价格标识。", http.StatusBadRequest
		}
		idempKey := strings.TrimSpace(p.IdempKey)
		if idempKey == "" {
			idempKey = id.NewV7().String()
		}
		sessionID, checkoutURL, err := stripeCli.CreateCheckoutSessionWithID(ctx, CheckoutSessionParams{
			WorkspaceID: p.WorkspaceID.String(),
			PlanID:      p.PlanID.String(),
			PriceID:     priceID,
			CustomerRef: p.CustomerRef,
			Method:      p.Method,
			Mode:        p.Mode,
			Period:      p.Period,
			SuccessURL:  p.BillingURL + "?checkout=success",
			CancelURL:   p.BillingURL + "?checkout=cancelled",
		}, idempKey)
		if err != nil {
			return gatewayPayResult{}, "provider_error", "创建结账会话失败", "支付渠道暂时不可用，请稍后重试。", http.StatusBadGateway
		}
		if sessionID == "" {
			sessionID = id.NewV7().String()
		}
		return gatewayPayResult{
			URL:        checkoutURL,
			ActionType: "redirect",
			SessionRef: sessionID,
			Provider:   "stripe",
		}, "", "", "", 0
	}

	if !s.Config.IsDevOrTest() || rt.EffectiveMode != "sandbox" {
		return gatewayPayResult{}, "temporarily_unavailable", "支付渠道未就绪", "当前环境尚未配置真实支付渠道，请联系管理员。", http.StatusServiceUnavailable
	}
	sessionRef := id.NewV7().String()
	sandboxURL := fmt.Sprintf("%s/checkout/%s?tier=%s&period=%s&currency=%s&method=%s&mode=%s&amount_minor=%d",
		sandboxPortalBaseURL, sessionRef, p.Tier, p.Period, p.Currency, p.Method, p.Mode, p.AmountMinor)
	actionType := "redirect"
	qrURL := ""
	if p.Method == "wechat_pay" {
		actionType = "qrcode"
		qrURL = sandboxURL
	}
	return gatewayPayResult{
		URL:        sandboxURL,
		ActionType: actionType,
		QRCodeURL:  qrURL,
		SessionRef: sessionRef,
		Provider:   "sandbox",
	}, "", "", "", 0
}

// HandleListInvoices 处理 GET /api/v1/workspaces/{wid}/billing/invoices（仅 owner）。
func (s *Service) HandleListInvoices(w http.ResponseWriter, r *http.Request) {
	_, wid, ok := s.requireOwner(w, r)
	if !ok {
		return
	}
	rows, err := s.Pool.Query(r.Context(), `
		SELECT i.id, i.invoice_no, i.invoice_type, i.items,
		       i.subtotal_minor, i.discount_minor, i.credit_applied_minor,
		       i.amount_minor, i.paid_minor,
		       COALESCE((SELECT SUM(r.amount_minor) FROM refunds r WHERE r.invoice_id = i.id AND r.status = 'succeeded'), 0),
		       i.currency, i.status, i.payment_method, i.provider_ref,
		       i.promo_slug, i.due_at, i.paid_at, i.cancelled_at, i.created_at
		FROM invoices i
		WHERE i.workspace_id = $1
		ORDER BY i.created_at DESC, i.id DESC
		LIMIT 100
	`, wid)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()

	items := make([]InvoiceDTO, 0)
	for rows.Next() {
		var (
			invID                              uuid.UUID
			invNo, invType, cur, st, payMethod string
			provRef, promoSlug                 string
			rawItems                           []byte
			subtotal, discount, creditApplied  int64
			amount, paid, refunded             int64
			dueAt, paidAt, cancelledAt         *time.Time
			createdAt                          time.Time
		)
		if err := rows.Scan(&invID, &invNo, &invType, &rawItems,
			&subtotal, &discount, &creditApplied,
			&amount, &paid, &refunded,
			&cur, &st, &payMethod, &provRef,
			&promoSlug, &dueAt, &paidAt, &cancelledAt, &createdAt); err != nil {
			continue
		}
		dto := InvoiceDTO{
			ID:                 invID.String(),
			InvoiceNo:          invNo,
			InvoiceType:        invType,
			Items:              decodeInvoiceItems(rawItems),
			SubtotalMinor:      subtotal,
			DiscountMinor:      discount,
			CreditAppliedMinor: creditApplied,
			AmountMinor:        amount,
			PaidMinor:          paid,
			RefundedMinor:      refunded,
			Currency:           strings.TrimSpace(cur),
			State:              st,
			PaymentMethod:      payMethod,
			ProviderRef:        provRef,
			PromoSlug:          promoSlug,
			CreatedAt:          createdAt.UTC().Format(time.RFC3339),
		}
		if dueAt != nil {
			v := dueAt.UTC().Format(time.RFC3339)
			dto.DueAt = &v
		}
		if paidAt != nil {
			v := paidAt.UTC().Format(time.RFC3339)
			dto.PaidAt = &v
		}
		if cancelledAt != nil {
			v := cancelledAt.UTC().Format(time.RFC3339)
			dto.CancelledAt = &v
		}
		items = append(items, dto)
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"items":       items,
		"next_cursor": nil,
	})
}

// HandleGetInvoiceReceipt 处理 GET /api/v1/workspaces/{wid}/billing/invoices/{id}（仅 owner）。
// 彻底修复原 503 缺陷：支付宝/微信/余额/免单/人工入账/Stripe/沙箱全部返回 200 标准账单/收据 JSON。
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

	var (
		invNo, invType, st, wsName, wsSlug string
		rawItems                           []byte
		subtotal, discount, creditApplied  int64
		amount, paid, refunded             int64
		cur, payMethod, provRef, promoSlug string
		waiveReason, notes                 string
		dueAt, paidAt, cancelledAt         *time.Time
		createdAt                          time.Time
		customerName, customerEmail        string
	)
	err = s.Pool.QueryRow(r.Context(), `
		SELECT i.invoice_no, i.invoice_type, i.status, w.name, w.slug,
		       i.items, i.subtotal_minor, i.discount_minor, i.credit_applied_minor,
		       i.amount_minor, i.paid_minor,
		       COALESCE((SELECT SUM(r.amount_minor) FROM refunds r WHERE r.invoice_id = i.id AND r.status = 'succeeded'), 0),
		       i.currency, i.payment_method, i.provider_ref, i.promo_slug,
		       i.waive_reason, i.notes, i.due_at, i.paid_at, i.cancelled_at, i.created_at
		FROM invoices i
		JOIN workspaces w ON w.id = i.workspace_id
		WHERE i.id = $1 AND i.workspace_id = $2
	`, invID, wid).Scan(&invNo, &invType, &st, &wsName, &wsSlug,
		&rawItems, &subtotal, &discount, &creditApplied,
		&amount, &paid, &refunded,
		&cur, &payMethod, &provRef, &promoSlug,
		&waiveReason, &notes, &dueAt, &paidAt, &cancelledAt, &createdAt)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}

	_ = s.Pool.QueryRow(r.Context(), `
		SELECT u.display_name, COALESCE(ue.address, '')
		FROM members m
		JOIN users u ON u.id = m.user_id
		LEFT JOIN user_emails ue ON ue.user_id = u.id AND ue.is_primary = true
		WHERE m.workspace_id = $1 AND m.role = 'owner'
		LIMIT 1
	`, wid).Scan(&customerName, &customerEmail)

	refunds := make([]InvoiceRefundDTO, 0)
	if rRows, rErr := s.Pool.Query(r.Context(), `
		SELECT id, amount_minor, COALESCE(provider_ref, ''), reason, status, COALESCE(destination, 'original'), created_at
		FROM refunds
		WHERE invoice_id = $1
		ORDER BY created_at ASC
	`, invID); rErr == nil {
		for rRows.Next() {
			var rid uuid.UUID
			var rAmt int64
			var rRef, rReason, rStatus, rDest string
			var rAt time.Time
			if rRows.Scan(&rid, &rAmt, &rRef, &rReason, &rStatus, &rDest, &rAt) == nil {
				refunds = append(refunds, InvoiceRefundDTO{
					ID:          rid.String(),
					AmountMinor: rAmt,
					ProviderRef: rRef,
					Reason:      rReason,
					Status:      rStatus,
					Destination: rDest,
					CreatedAt:   rAt.UTC().Format(time.RFC3339),
				})
			}
		}
		rRows.Close()
	}

	appOrigin := strings.TrimRight(s.Config.AppOrigin, "/")
	receiptURL := fmt.Sprintf("%s/w/%s/billing/invoices/%s", appOrigin, wsSlug, invID.String())
	hostedURL := ""
	if strings.HasPrefix(provRef, "in_") {
		rt := s.effectivePayments(r.Context())
		if rt.EffectiveMode == "live" && rt.StripeReady {
			if cli, cErr := s.effectiveStripeClient(r.Context(), rt); cErr == nil && cli != nil {
				if u, uErr := cli.GetInvoiceHostedURL(r.Context(), provRef); uErr == nil {
					hostedURL = u
				}
			}
		}
	}

	resp := map[string]any{
		"id":                   invID.String(),
		"invoice_no":           invNo,
		"invoice_type":         invType,
		"state":                st,
		"workspace_name":       wsName,
		"workspace_slug":       wsSlug,
		"customer_name":        customerName,
		"customer_email":       customerEmail,
		"items":                decodeInvoiceItems(rawItems),
		"subtotal_minor":       subtotal,
		"discount_minor":       discount,
		"credit_applied_minor": creditApplied,
		"amount_minor":         amount,
		"paid_minor":           paid,
		"refunded_minor":       refunded,
		"currency":             strings.TrimSpace(cur),
		"payment_method":       payMethod,
		"provider_ref":         provRef,
		"promo_slug":           promoSlug,
		"waive_reason":         waiveReason,
		"notes":                notes,
		"due_at":               formatTimePtr(dueAt),
		"paid_at":              formatTimePtr(paidAt),
		"cancelled_at":         formatTimePtr(cancelledAt),
		"created_at":           createdAt.UTC().Format(time.RFC3339),
		"refunds":              refunds,
		"url":                  receiptURL,
		"hosted_url":           hostedURL,
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
}

// HandlePayInvoice 处理 POST /api/v1/workspaces/{wid}/billing/invoices/{id}/pay（Owner + Step-Up）。
func (s *Service) HandlePayInvoice(w http.ResponseWriter, r *http.Request) {
	p, wid, ok := s.requireOwner(w, r)
	if !ok {
		return
	}
	if !s.requireStepUp(w, r, p) {
		return
	}
	invID, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var input PayInvoiceInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "支付参数无效。", nil)
		return
	}
	method := strings.ToLower(strings.TrimSpace(input.Method))
	if method == "" {
		method = "alipay"
	}
	if method != "alipay" && method != "wechat_pay" && method != "card" {
		httpapi.WriteBadRequest(w, r, "不支持的支付方式。", nil)
		return
	}

	var (
		invNo, invType, st, cur, wsSlug string
		rawItems                        []byte
		amount, discount, creditApplied int64
	)
	err = s.Pool.QueryRow(r.Context(), `
		SELECT i.invoice_no, i.invoice_type, i.status, i.currency, i.items,
		       i.amount_minor, i.discount_minor, i.credit_applied_minor, w.slug
		FROM invoices i
		JOIN workspaces w ON w.id = i.workspace_id
		WHERE i.id = $1 AND i.workspace_id = $2
	`, invID, wid).Scan(&invNo, &invType, &st, &cur, &rawItems, &amount, &discount, &creditApplied, &wsSlug)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	if st != "unpaid" && st != "overdue" {
		httpapi.WriteConflict(w, r, "invoice_not_payable", "当前账单不可支付", "仅待支付或逾期账单可发起继续支付。")
		return
	}
	cur = strings.ToUpper(strings.TrimSpace(cur))
	items := decodeInvoiceItems(rawItems)
	label := fmt.Sprintf("%s 账单 %s", s.effectiveBrandName(r.Context()), invNo)
	planID := uuid.MustParse(freePlanIDStr)
	tier := ""
	period := "month"
	mode := "prepaid"
	if len(items) > 0 {
		if strings.TrimSpace(items[0].Description) != "" {
			label = items[0].Description
		}
		if pid, pErr := uuid.Parse(strings.TrimSpace(items[0].PlanID)); pErr == nil {
			planID = pid
		}
		tier = strings.TrimSpace(items[0].Tier)
		if items[0].Period == "year" {
			period = "year"
		}
		if items[0].Mode == "recurring" {
			mode = "recurring"
		}
	}
	// AT-056：alipay/wechat_pay 仅限一次性 prepaid，严禁切换支付方式用于 recurring 订阅账单
	if mode == "recurring" && method != "card" {
		httpx.WriteProblem(w, r, http.StatusUnprocessableEntity, "invalid_mode", "该支付方式不支持自动续费", "支付宝与微信支付仅支持一次性预付周期，请改用银行卡支付该自动续费账单。", nil)
		return
	}

	remaining := amount - creditApplied
	if remaining < 0 {
		remaining = 0
	}
	wantCredit := s.shouldApplyCredit(r.Context(), input.UseCredit, invType)
	now := s.nowUTC()

	// 若余额可全额覆盖或剩余应付为 0，则直接事务内原子扣减并履约秒结
	if remaining == 0 || wantCredit {
		var paidByCredit bool
		var appliedNow int64
		var newBalance int64
		errNotPayable := errors.New("invoice_not_payable")
		errNeedGateway := errors.New("need_gateway")

		txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
			if err := tx.Acquire(r.Context(), pgtx, tx.LockSet{Workspaces: []uuid.UUID{wid}}); err != nil {
				return err
			}
			var curSt string
			var curAmt, curApplied int64
			if err := pgtx.QueryRow(r.Context(), `
				SELECT status, amount_minor, credit_applied_minor
				FROM invoices WHERE id = $1 AND workspace_id = $2 FOR UPDATE
			`, invID, wid).Scan(&curSt, &curAmt, &curApplied); err != nil {
				return err
			}
			if curSt != "unpaid" && curSt != "overdue" {
				return errNotPayable
			}
			rem := curAmt - curApplied
			if rem < 0 {
				rem = 0
			}
			if rem > 0 {
				var bal int64
				_ = pgtx.QueryRow(r.Context(), `
					SELECT balance_minor FROM credit_accounts WHERE user_id = $1 AND currency = $2 FOR UPDATE
				`, p.UserID, cur).Scan(&bal)
				if bal < rem {
					return errNeedGateway
				}
				nb, _, err := AdjustUserCreditTx(r.Context(), pgtx, p.UserID, &wid, &invID, cur, -rem, "invoice_apply", "抵扣账单 "+invNo, "user", &p.UserID)
				if err != nil {
					return err
				}
				appliedNow = rem
				newBalance = nb
			}
			if _, err := pgtx.Exec(r.Context(), `
				UPDATE invoices
				SET status = 'paid',
				    credit_applied_minor = credit_applied_minor + $2,
				    paid_minor = 0,
				    payment_method = 'credit',
				    paid_at = $3
				WHERE id = $1
			`, invID, appliedNow, now); err != nil {
				return err
			}
			_, _ = pgtx.Exec(r.Context(), `
				UPDATE billing_checkout_sessions
				SET status = 'expired'
				WHERE workspace_id = $1
				  AND status = 'open'
				  AND (invoice_id = $2 OR session_ref = (SELECT checkout_session_ref FROM invoices WHERE id = $2))
			`, wid, invID)
			if err := FulfillInvoicePlanTx(r.Context(), pgtx, invID, now, s.Cipher, s.Config.AppOrigin); err != nil {
				return err
			}
			var periodEnd time.Time
			_ = pgtx.QueryRow(r.Context(), `
				SELECT ends_at FROM entitlements WHERE workspace_id = $1 AND source_key = $2
			`, wid, "inv:"+invID.String()).Scan(&periodEnd)
			expStr := periodEnd.UTC().Format("2006-01-02")
			if periodEnd.IsZero() {
				expStr = now.AddDate(0, 1, 0).Format("2006-01-02")
			}
			s.enqueueOwnerBillingMail(r.Context(), pgtx, wid, "paid", "billing_paid_credit:"+invID.String(), map[string]string{
				"amount":  formatMoneyMinor(cur, curAmt),
				"ref":     invNo,
				"expires": expStr,
			})
			if appliedNow > 0 {
				s.enqueueUserMailTx(r.Context(), pgtx, p.UserID, &wid, wsSlug, "credit_adjusted", "credit_apply:"+invID.String(), map[string]string{
					"change":  formatSignedMoneyMinor(cur, -appliedNow),
					"balance": formatMoneyMinor(cur, newBalance),
					"reason":  "支付账单 " + invNo,
				})
			}
			payReqID := logx.RequestIDFromContext(r.Context())
			if payReqID == "" {
				payReqID = "inv_pay_credit:" + invID.String()
			}
			_, _ = audit.Record(r.Context(), pgtx, audit.Entry{
				WorkspaceID: &wid, ActorKind: "user", ActorID: &p.UserID,
				Event: "billing.invoice_paid_by_credit", ObjectKind: "invoice", ObjectID: &invID,
				RequestID: payReqID,
				Facts:     map[string]any{"invoice_no": invNo, "credit_applied_minor": appliedNow},
			})
			paidByCredit = true
			return nil
		})
		if txErr == nil && paidByCredit {
			httpx.WriteJSON(w, http.StatusOK, map[string]any{
				"invoice_id":           invID.String(),
				"invoice_no":           invNo,
				"paid_by_credit":       true,
				"credit_applied_minor": creditApplied + appliedNow,
				"amount_minor":         amount,
				"payable_minor":        0,
				"currency":             cur,
			})
			return
		}
		if errors.Is(txErr, errNotPayable) {
			httpapi.WriteConflict(w, r, "invoice_not_payable", "当前账单不可支付", "该账单状态已变更。")
			return
		}
		if txErr != nil && !errors.Is(txErr, errNeedGateway) {
			httpapi.WriteInternal(w, r)
			return
		}
	}

	// 需要外部支付通道补足差额
	rt := s.effectivePayments(r.Context())
	if !rt.EffectiveAllowPaid || rt.EffectiveMode == "disabled" {
		httpapi.WriteForbidden(w, r, "checkout_disabled", "暂未开放支付", nonEmptyStr(rt.DisabledReason, "当前环境或后台设置未开启支付功能。"))
		return
	}

	var partialApply int64
	if wantCredit && remaining > 0 {
		var bal int64
		_ = s.Pool.QueryRow(r.Context(), `
			SELECT balance_minor FROM credit_accounts WHERE user_id = $1 AND currency = $2
		`, p.UserID, cur).Scan(&bal)
		if bal > 0 && bal < remaining {
			partialApply = bal
		}
	}
	payableMinor := remaining - partialApply

	appOrigin := strings.TrimRight(s.Config.AppOrigin, "/")
	billingURL := appOrigin + "/w/" + wsSlug + "/billing"
	payRes, code, title, detail, sc := s.createGatewayPayment(r.Context(), rt, gatewayPayParams{
		WorkspaceID: wid,
		PlanID:      planID,
		Tier:        tier,
		Period:      period,
		Currency:    cur,
		Method:      method,
		Mode:        mode,
		Label:       label,
		AmountMinor: payableMinor,
		BillingURL:  billingURL,
		IsTopup:     invType == "topup",
		HasDiscount: discount > 0 || creditApplied > 0 || partialApply > 0,
		IdempKey:    strings.TrimSpace(r.Header.Get(httpapi.IdempotencyHeaderName)),
	})
	if sc != 0 {
		if sc == http.StatusBadRequest {
			httpapi.WriteBadRequest(w, r, detail, nil)
			return
		}
		httpx.WriteProblem(w, r, sc, code, title, detail, nil)
		return
	}

	var settledInline bool
	var settledAppliedTotal int64
	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		if err := tx.Acquire(r.Context(), pgtx, tx.LockSet{Workspaces: []uuid.UUID{wid}}); err != nil {
			return err
		}
		var curSt string
		var curAmt, curApplied int64
		if err := pgtx.QueryRow(r.Context(), `
			SELECT status, amount_minor, credit_applied_minor
			FROM invoices WHERE id = $1 AND workspace_id = $2 FOR UPDATE
		`, invID, wid).Scan(&curSt, &curAmt, &curApplied); err != nil {
			return err
		}
		if curSt != "unpaid" && curSt != "overdue" {
			return errors.New("invoice_not_payable")
		}
		// 若事务内发现部分抵扣加上既有抵扣已可全额结清，直接原地完结履约，绝不再返外部支付单导致用户多付
		if partialApply > 0 && curApplied+partialApply >= curAmt {
			applyNow := curAmt - curApplied
			if applyNow < 0 {
				applyNow = 0
			}
			var newBal int64
			if applyNow > 0 {
				nb, _, err := AdjustUserCreditTx(r.Context(), pgtx, p.UserID, &wid, &invID, cur, -applyNow, "invoice_apply", "抵扣账单 "+invNo, "user", &p.UserID)
				if err != nil {
					return err
				}
				newBal = nb
			}
			if _, err := pgtx.Exec(r.Context(), `
				UPDATE invoices
				SET status = 'paid',
				    credit_applied_minor = credit_applied_minor + $2,
				    paid_minor = 0,
				    payment_method = 'credit',
				    paid_at = $3
				WHERE id = $1
			`, invID, applyNow, now); err != nil {
				return err
			}
			_, _ = pgtx.Exec(r.Context(), `
				UPDATE billing_checkout_sessions
				SET status = 'expired'
				WHERE workspace_id = $1
				  AND status = 'open'
				  AND (invoice_id = $2 OR session_ref = (SELECT checkout_session_ref FROM invoices WHERE id = $2))
			`, wid, invID)
			if err := FulfillInvoicePlanTx(r.Context(), pgtx, invID, now, s.Cipher, s.Config.AppOrigin); err != nil {
				return err
			}
			var periodEnd time.Time
			_ = pgtx.QueryRow(r.Context(), `
				SELECT ends_at FROM entitlements WHERE workspace_id = $1 AND source_key = $2
			`, wid, "inv:"+invID.String()).Scan(&periodEnd)
			expStr := periodEnd.UTC().Format("2006-01-02")
			if periodEnd.IsZero() {
				expStr = now.AddDate(0, 1, 0).Format("2006-01-02")
			}
			s.enqueueOwnerBillingMail(r.Context(), pgtx, wid, "paid", "billing_paid_credit:"+invID.String(), map[string]string{
				"amount":  formatMoneyMinor(cur, curAmt),
				"ref":     invNo,
				"expires": expStr,
			})
			if applyNow > 0 {
				s.enqueueUserMailTx(r.Context(), pgtx, p.UserID, &wid, wsSlug, "credit_adjusted", "credit_apply:"+invID.String(), map[string]string{
					"change":  formatSignedMoneyMinor(cur, -applyNow),
					"balance": formatMoneyMinor(cur, newBal),
					"reason":  "支付账单 " + invNo,
				})
			}
			payReqID := logx.RequestIDFromContext(r.Context())
			if payReqID == "" {
				payReqID = "inv_pay_credit:" + invID.String()
			}
			_, _ = audit.Record(r.Context(), pgtx, audit.Entry{
				WorkspaceID: &wid, ActorKind: "user", ActorID: &p.UserID,
				Event: "billing.invoice_paid_by_credit", ObjectKind: "invoice", ObjectID: &invID,
				RequestID: payReqID,
				Facts:     map[string]any{"invoice_no": invNo, "credit_applied_minor": applyNow, "settled_inline": true},
			})
			settledInline = true
			settledAppliedTotal = curApplied + applyNow
			return nil
		}
		var newBal int64
		if partialApply > 0 {
			nb, _, err := AdjustUserCreditTx(r.Context(), pgtx, p.UserID, &wid, &invID, cur, -partialApply, "invoice_apply", "部分抵扣账单 "+invNo, "user", &p.UserID)
			if err != nil {
				return err
			}
			newBal = nb
		}
		_, _ = pgtx.Exec(r.Context(), `
			UPDATE billing_checkout_sessions
			SET status = 'expired'
			WHERE workspace_id = $1
			  AND status = 'open'
			  AND (invoice_id = $2 OR session_ref = (SELECT checkout_session_ref FROM invoices WHERE id = $2))
		`, wid, invID)
		if _, err := pgtx.Exec(r.Context(), `
			UPDATE invoices
			SET checkout_session_ref = $2,
			    payment_method = $3,
			    credit_applied_minor = credit_applied_minor + $4
			WHERE id = $1
		`, invID, payRes.SessionRef, method, partialApply); err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO billing_checkout_sessions (
				id, workspace_id, plan_id, invoice_id, provider, session_ref, mode, period, currency, method, amount_minor, code_url, status, created_by
			) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'open',$13)
			ON CONFLICT (session_ref) DO NOTHING
		`, id.NewV7(), wid, planID, invID, payRes.Provider, payRes.SessionRef, mode, period, cur, method, payableMinor, payRes.QRCodeURL, p.UserID); err != nil {
			return err
		}
		if partialApply > 0 {
			s.enqueueUserMailTx(r.Context(), pgtx, p.UserID, &wid, wsSlug, "credit_adjusted", "credit_apply_part:"+invID.String()+":"+payRes.SessionRef, map[string]string{
				"change":  formatSignedMoneyMinor(cur, -partialApply),
				"balance": formatMoneyMinor(cur, newBal),
				"reason":  "部分抵扣账单 " + invNo,
			})
		}
		return nil
	})
	if txErr != nil {
		if errors.Is(txErr, ErrInsufficientCredit) {
			httpapi.WriteConflict(w, r, "credit_balance_changed", "余额发生变动", "你的可用余额不足以完成本次抵扣，请刷新后重试。")
			return
		}
		if txErr.Error() == "invoice_not_payable" {
			httpapi.WriteConflict(w, r, "invoice_not_payable", "当前账单不可支付", "该账单状态已变更。")
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	if settledInline {
		httpx.WriteJSON(w, http.StatusOK, map[string]any{
			"invoice_id":           invID.String(),
			"invoice_no":           invNo,
			"paid_by_credit":       true,
			"credit_applied_minor": settledAppliedTotal,
			"amount_minor":         amount,
			"payable_minor":        0,
			"currency":             cur,
		})
		return
	}

	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"invoice_id":           invID.String(),
		"invoice_no":           invNo,
		"url":                  payRes.URL,
		"action_type":          payRes.ActionType,
		"qr_code_url":          payRes.QRCodeURL,
		"session_ref":          payRes.SessionRef,
		"provider":             payRes.Provider,
		"amount_minor":         amount,
		"credit_applied_minor": creditApplied + partialApply,
		"payable_minor":        payableMinor,
		"paid_by_credit":       false,
		"currency":             cur,
	})
}

// HandleCancelInvoice 处理 POST /api/v1/workspaces/{wid}/billing/invoices/{id}/cancel（Owner + Step-Up）。
func (s *Service) HandleCancelInvoice(w http.ResponseWriter, r *http.Request) {
	p, wid, ok := s.requireOwner(w, r)
	if !ok {
		return
	}
	if !s.requireStepUp(w, r, p) {
		return
	}
	invID, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var input CancelInvoiceInput
	if r.Body != nil {
		_ = jsonx.DecodeStrict(r.Body, &input)
	}
	reason := strings.TrimSpace(input.Reason)
	if reason == "" {
		reason = "客户主动取消待付账单"
	}

	var invNo string
	var releasedMinor int64
	errNotCancellable := errors.New("invoice_not_cancellable")
	now := s.nowUTC()
	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		if err := tx.Acquire(r.Context(), pgtx, tx.LockSet{Workspaces: []uuid.UUID{wid}}); err != nil {
			return err
		}
		var st, sessRef string
		if err := pgtx.QueryRow(r.Context(), `
			SELECT invoice_no, status, COALESCE(checkout_session_ref, '')
			FROM invoices WHERE id = $1 AND workspace_id = $2 FOR UPDATE
		`, invID, wid).Scan(&invNo, &st, &sessRef); err != nil {
			return err
		}
		if st != "unpaid" && st != "overdue" {
			return errNotCancellable
		}
		released, err := ReleaseInvoiceCreditTx(r.Context(), pgtx, invID, "user", &p.UserID, reason)
		if err != nil {
			return err
		}
		releasedMinor = released
		if _, err := pgtx.Exec(r.Context(), `
			UPDATE invoices
			SET status = 'cancelled',
			    cancelled_at = $2,
			    notes = CASE WHEN notes = '' THEN $3 ELSE notes || E'\n' || $3 END
			WHERE id = $1
		`, invID, now, reason); err != nil {
			return err
		}
		if sessRef != "" {
			_, _ = pgtx.Exec(r.Context(), `
				UPDATE billing_checkout_sessions SET status = 'expired'
				WHERE session_ref = $1 AND workspace_id = $2 AND status = 'open'
			`, sessRef, wid)
		}
		cancelReqID := logx.RequestIDFromContext(r.Context())
		if cancelReqID == "" {
			cancelReqID = "inv_cancel:" + invID.String()
		}
		_, _ = audit.Record(r.Context(), pgtx, audit.Entry{
			WorkspaceID: &wid, ActorKind: "user", ActorID: &p.UserID,
			Event: "billing.invoice_cancelled", ObjectKind: "invoice", ObjectID: &invID,
			RequestID: cancelReqID,
			Facts:     map[string]any{"invoice_no": invNo, "reason": reason, "released_credit_minor": releasedMinor},
		})
		s.enqueueOwnerBillingMail(r.Context(), pgtx, wid, "invoice_cancelled", "invoice_cancelled:"+invID.String(), map[string]string{
			"invoice_no": invNo,
			"reason":     reason,
		})
		return nil
	})
	if txErr != nil {
		if errors.Is(txErr, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		if errors.Is(txErr, errNotCancellable) {
			httpapi.WriteConflict(w, r, "invoice_not_cancellable", "当前账单不可取消", "仅待支付或逾期账单可取消。")
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"ok":                    true,
		"id":                    invID.String(),
		"invoice_no":            invNo,
		"state":                 "cancelled",
		"released_credit_minor": releasedMinor,
	})
}

// HandleListPublicPromos 处理 GET /api/v1/promos（公开接口，仅返回当前进行中的活动，绝不暴露未开启活动排期或折扣）。
func (s *Service) HandleListPublicPromos(w http.ResponseWriter, r *http.Request) {
	featureEnabled := settings.IsFlagEnabled(r.Context(), s.Pool, settings.FlagPromoCampaignsEnabled, true)
	now := s.nowUTC()
	var list []settings.PromoCampaign
	if s.Settings != nil {
		list, _, _ = s.Settings.LoadPromos(r.Context())
	} else {
		list = settings.DefaultPromoCampaigns()
	}
	items := make([]map[string]any, 0)
	if featureEnabled {
		for _, c := range list {
			if settings.EvaluatePromoStatus(c, now) != "active" {
				continue
			}
			items = append(items, map[string]any{
				"slug":         c.Slug,
				"name":         c.Name,
				"theme":        c.Theme,
				"badge":        c.Badge,
				"headline":     c.Headline,
				"subheadline":  c.Subheadline,
				"starts_at":    c.StartsAt,
				"ends_at":      c.EndsAt,
				"discount_pct": c.DiscountPct,
				"status":       "active",
				"active":       true,
			})
		}
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"enabled": featureEnabled,
		"items":   items,
	})
}

// HandleGetPublicPromo 处理 GET /api/v1/promos/{slug}（未知 slug 返 404；未开启时仅返回脱敏状态，不泄露折扣与未公开配置）。
func (s *Service) HandleGetPublicPromo(w http.ResponseWriter, r *http.Request) {
	slug := strings.ToLower(strings.TrimSpace(chi.URLParam(r, "slug")))
	if slug == "" || s.Settings == nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	featureEnabled := settings.IsFlagEnabled(r.Context(), s.Pool, settings.FlagPromoCampaignsEnabled, true)
	camp, status, ok := s.Settings.ResolveActivePromo(r.Context(), slug, s.nowUTC())
	if !ok {
		httpapi.WriteNotFound(w, r)
		return
	}
	active := featureEnabled && status == "active"
	if !featureEnabled && status == "active" {
		status = "inactive"
	}
	if !active {
		resp := map[string]any{
			"slug":   camp.Slug,
			"name":   camp.Name,
			"theme":  camp.Theme,
			"status": status,
			"active": false,
		}
		if status == "upcoming" && camp.StartsAt != "" {
			resp["starts_at"] = camp.StartsAt
		}
		httpx.WriteJSON(w, http.StatusOK, resp)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"slug":         camp.Slug,
		"name":         camp.Name,
		"theme":        camp.Theme,
		"badge":        camp.Badge,
		"headline":     camp.Headline,
		"subheadline":  camp.Subheadline,
		"description":  camp.Description,
		"highlights":   camp.Highlights,
		"rules":        camp.Rules,
		"starts_at":    camp.StartsAt,
		"ends_at":      camp.EndsAt,
		"discount_pct": camp.DiscountPct,
		"plan_prices":  camp.PlanPrices,
		"status":       "active",
		"active":       true,
	})
}

// ReleaseInvoiceCreditTx 幂等释放账单曾预扣的用户余额（kind='void_release'），供取消接口、后台与逾期作废 Worker 共用。
func ReleaseInvoiceCreditTx(ctx context.Context, pgtx pgx.Tx, invID uuid.UUID, actorKind string, actorID *uuid.UUID, reason string) (int64, error) {
	if pgtx == nil {
		return 0, errors.New("ReleaseInvoiceCreditTx 必须在数据库事务内执行")
	}
	var wid uuid.UUID
	var invNo, cur string
	var creditApplied int64
	if err := pgtx.QueryRow(ctx, `
		SELECT workspace_id, invoice_no, currency, credit_applied_minor
		FROM invoices WHERE id = $1 FOR UPDATE
	`, invID).Scan(&wid, &invNo, &cur, &creditApplied); err != nil {
		return 0, err
	}
	if creditApplied <= 0 {
		return 0, nil
	}
	// 严格幂等检查：若已对该账单写过 void_release 流水则不再重复退回
	var alreadyReleased bool
	if err := pgtx.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM credit_ledger
			WHERE invoice_id = $1 AND kind = 'void_release'
		)
	`, invID).Scan(&alreadyReleased); err != nil {
		return 0, err
	}
	if alreadyReleased {
		return 0, nil
	}
	// 定位原扣款用户（优先取该账单 invoice_apply 流水归属用户，其次取空间 owner）
	var targetUID uuid.UUID
	err := pgtx.QueryRow(ctx, `
		SELECT user_id FROM credit_ledger
		WHERE invoice_id = $1 AND kind = 'invoice_apply'
		ORDER BY created_at DESC LIMIT 1
	`, invID).Scan(&targetUID)
	if err != nil {
		if err2 := pgtx.QueryRow(ctx, `
			SELECT user_id FROM members WHERE workspace_id = $1 AND role = 'owner' LIMIT 1
		`, wid).Scan(&targetUID); err2 != nil {
			return 0, nil
		}
	}
	relReason := strings.TrimSpace(reason)
	if relReason == "" {
		relReason = "账单作废退回预扣余额（" + invNo + "）"
	} else {
		relReason = fmt.Sprintf("账单作废退回预扣余额（%s）：%s", invNo, relReason)
	}
	if _, _, err := AdjustUserCreditTx(ctx, pgtx, targetUID, &wid, &invID, cur, creditApplied, "void_release", relReason, actorKind, actorID); err != nil {
		return 0, err
	}
	return creditApplied, nil
}

// FulfillInvoicePlanTx 根据已结清账单执行套餐权益开通/顺延或余额充值入账（供余额全额支付、免单与人工入账复用）。
func FulfillInvoicePlanTx(ctx context.Context, pgtx pgx.Tx, invID uuid.UUID, eventTime time.Time, cip *crypto.Cipher, appOrigin string) error {
	if pgtx == nil {
		return errors.New("FulfillInvoicePlanTx 必须在数据库事务内执行")
	}
	if eventTime.IsZero() {
		eventTime = time.Now().UTC()
	} else {
		eventTime = eventTime.UTC()
	}

	var (
		wid                          uuid.UUID
		invNo, invType, cur, sessRef string
		amountMinor                  int64
		rawItems                     []byte
	)
	if err := pgtx.QueryRow(ctx, `
		SELECT workspace_id, invoice_no, invoice_type, currency, amount_minor,
		       COALESCE(checkout_session_ref, ''), items
		FROM invoices WHERE id = $1 FOR UPDATE
	`, invID).Scan(&wid, &invNo, &invType, &cur, &amountMinor, &sessRef, &rawItems); err != nil {
		return err
	}
	cur = strings.ToUpper(strings.TrimSpace(cur))
	items := decodeInvoiceItems(rawItems)

	// 1. 余额充值账单：入账 credit_accounts + credit_ledger（绝不开通套餐）
	if invType == "topup" {
		var alreadyTopped bool
		_ = pgtx.QueryRow(ctx, `
			SELECT EXISTS(SELECT 1 FROM credit_ledger WHERE invoice_id = $1 AND kind = 'topup')
		`, invID).Scan(&alreadyTopped)
		if alreadyTopped {
			return nil
		}
		targetUID := resolveTopupUserID(ctx, pgtx, wid, sessRef, items)
		if targetUID != uuid.Nil && amountMinor > 0 {
			if _, _, err := AdjustUserCreditTx(ctx, pgtx, targetUID, &wid, &invID, cur, amountMinor, "topup", "账号余额充值（账单 "+invNo+"）", "system", nil); err != nil {
				return err
			}
		}
		if sessRef != "" {
			_, _ = pgtx.Exec(ctx, `
				UPDATE billing_checkout_sessions
				SET status = 'completed', completed_at = COALESCE(completed_at, now())
				WHERE session_ref = $1 AND workspace_id = $2
			`, sessRef, wid)
		}
		return nil
	}

	// 2. 套餐账单（含 plan 与带 plan_id 的 manual 账单）
	var planID uuid.UUID
	period := "month"
	if sessRef != "" {
		var dbPlan uuid.UUID
		var dbPeriod string
		if err := pgtx.QueryRow(ctx, `
			SELECT plan_id, period FROM billing_checkout_sessions WHERE session_ref = $1 AND workspace_id = $2
		`, sessRef, wid).Scan(&dbPlan, &dbPeriod); err == nil {
			planID = dbPlan
			if dbPeriod == "year" {
				period = "year"
			}
		}
	}
	if planID == uuid.Nil && len(items) > 0 {
		if pid, err := uuid.Parse(strings.TrimSpace(items[0].PlanID)); err == nil {
			planID = pid
		}
		if planID == uuid.Nil {
			itemTier := strings.ToLower(strings.TrimSpace(nonEmptyStr(items[0].Tier, items[0].PlanTier)))
			if itemTier != "" {
				var resolvedID uuid.UUID
				if err := pgtx.QueryRow(ctx, `
					SELECT id FROM plan_versions WHERE tier = $1 ORDER BY revision DESC LIMIT 1
				`, itemTier).Scan(&resolvedID); err == nil {
					planID = resolvedID
				}
			}
		}
		if items[0].Period == "year" {
			period = "year"
		}
	}
	if planID == uuid.Nil {
		// 无绑定套餐的纯人工费用账单无需开通权益
		return nil
	}

	sourceKey := "inv:" + invID.String()
	checkKeys := []string{
		sourceKey,
		"invoice_waive:" + invID.String(),
		"invoice_mark_paid:" + invID.String(),
	}
	if sessRef != "" {
		checkKeys = append(checkKeys, "cs:"+sessRef, "stripe:cs:"+sessRef, "alipay:cs:"+sessRef, "wechat:cs:"+sessRef)
	}
	var exists bool
	_ = pgtx.QueryRow(ctx, `
		SELECT EXISTS(SELECT 1 FROM entitlements WHERE workspace_id = $1 AND source_key = ANY($2))
	`, wid, checkKeys).Scan(&exists)
	if exists {
		return nil
	}

	var targetTier string
	_ = pgtx.QueryRow(ctx, `SELECT tier FROM plan_versions WHERE id = $1`, planID).Scan(&targetTier)
	targetTier = strings.ToLower(strings.TrimSpace(targetTier))
	if targetTier == "" || targetTier == "free" {
		return nil
	}

	periodStart := eventTime
	var maxEnd *time.Time
	_ = pgtx.QueryRow(ctx, `
		SELECT MAX(e.ends_at)
		FROM entitlements e
		LEFT JOIN plan_versions pv ON pv.id::text = e.benefits->>'plan_id'
		WHERE e.workspace_id = $1
		  AND e.source_key <> $2
		  AND COALESCE(e.benefits->>'mode', '') = 'prepaid'
		  AND COALESCE(e.benefits->>'status', '') NOT IN ('expired', 'refunded')
		  AND lower(COALESCE(pv.tier, e.benefits->>'tier', '')) = $3
		  AND e.ends_at IS NOT NULL
		  AND e.ends_at > $4
	`, wid, sourceKey, targetTier, eventTime).Scan(&maxEnd)
	if maxEnd != nil && maxEnd.UTC().After(periodStart) {
		periodStart = maxEnd.UTC()
	}
	periodEnd := periodStart.AddDate(0, 1, 0)
	if period == "year" {
		periodEnd = periodStart.AddDate(1, 0, 0)
	}
	benefits, _ := json.Marshal(map[string]any{
		"plan_id": planID.String(),
		"tier":    targetTier,
		"mode":    "prepaid",
		"period":  period,
	})
	if _, err := pgtx.Exec(ctx, `
		INSERT INTO entitlements (id, workspace_id, source_key, benefits, starts_at, ends_at)
		VALUES ($1,$2,$3,$4,$5,$6)
		ON CONFLICT (workspace_id, source_key) DO NOTHING
	`, id.NewV7(), wid, sourceKey, benefits, periodStart, periodEnd); err != nil {
		return err
	}
	nextPlanID, err := recomputeWorkspacePlan(ctx, pgtx, wid, uuid.MustParse(freePlanIDStr), eventTime)
	if err != nil {
		return err
	}
	if _, err := pgtx.Exec(ctx, `UPDATE workspaces SET plan_id = $2 WHERE id = $1`, wid, nextPlanID); err != nil {
		return err
	}
	if sessRef != "" {
		_, _ = pgtx.Exec(ctx, `
			UPDATE billing_checkout_sessions
			SET status = 'completed', completed_at = COALESCE(completed_at, now())
			WHERE session_ref = $1 AND workspace_id = $2
		`, sessRef, wid)
	}
	_ = cip
	_ = appOrigin
	return nil
}

func resolveTopupUserID(ctx context.Context, pgtx pgx.Tx, wid uuid.UUID, sessRef string, items []InvoiceItem) uuid.UUID {
	if sessRef != "" {
		var uid *uuid.UUID
		if err := pgtx.QueryRow(ctx, `
			SELECT created_by FROM billing_checkout_sessions WHERE session_ref = $1 AND workspace_id = $2
		`, sessRef, wid).Scan(&uid); err == nil && uid != nil {
			return *uid
		}
	}
	for _, it := range items {
		if uid, err := uuid.Parse(strings.TrimSpace(it.UserID)); err == nil {
			return uid
		}
	}
	var ownerID uuid.UUID
	_ = pgtx.QueryRow(ctx, `
		SELECT user_id FROM members WHERE workspace_id = $1 AND role = 'owner' LIMIT 1
	`, wid).Scan(&ownerID)
	return ownerID
}

func decodeInvoiceItems(raw []byte) []InvoiceItem {
	if len(raw) == 0 {
		return []InvoiceItem{}
	}
	var items []InvoiceItem
	if err := json.Unmarshal(raw, &items); err != nil || items == nil {
		return []InvoiceItem{}
	}
	return items
}

func formatTimePtr(t *time.Time) *string {
	if t == nil {
		return nil
	}
	v := t.UTC().Format(time.RFC3339)
	return &v
}
