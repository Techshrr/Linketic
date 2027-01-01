package billing

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/linketic/linketic/internal/platform/domainx"
)

// StripeAPIError 封装 Stripe REST API 返回的非 2xx 业务/服务端错误，供上层严格区分明确拒绝与未知态。
type StripeAPIError struct {
	StatusCode int
	Type       string
	Code       string
	Message    string
}

func (e *StripeAPIError) Error() string {
	if e.Message != "" {
		return fmt.Sprintf("stripe_api_error(%d:%s): %s", e.StatusCode, e.Code, e.Message)
	}
	return fmt.Sprintf("stripe_api_status_%d", e.StatusCode)
}

const (
	defaultStripeAPIBaseURL = "https://api.stripe.com"
	// StripeAPIVersion 固定全部 Stripe REST 请求使用的 API 版本（Basil）。
	StripeAPIVersion = "2025-03-31.basil"
)

// StripeClient 是纯标准库实现的 Stripe REST 客户端（支持 checkout/sessions、billing_portal/sessions、subscriptions、refunds）。
type StripeClient struct {
	SecretKey  string
	BaseURL    string
	PriceMap   map[string]string // key 格式: "<tier>:<currency>:<period>" -> "price_xxx"
	HTTPClient *http.Client
}

// NewStripeClient 从密钥、基址与可选价格映射 JSON 创建 Stripe 客户端。
func NewStripeClient(secretKey, baseURL, priceMapJSON string) (*StripeClient, error) {
	key := strings.TrimSpace(secretKey)
	if key == "" {
		return nil, errors.New("缺少 STRIPE_SECRET_KEY")
	}
	base := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if base == "" {
		base = defaultStripeAPIBaseURL
	}
	priceMap := map[string]string{}
	if strings.TrimSpace(priceMapJSON) != "" {
		if err := json.Unmarshal([]byte(priceMapJSON), &priceMap); err != nil {
			return nil, fmt.Errorf("解析 STRIPE_PRICE_MAP_JSON 失败: %w", err)
		}
	}
	return &StripeClient{
		SecretKey:  key,
		BaseURL:    base,
		PriceMap:   priceMap,
		HTTPClient: domainx.NewSSRFSafeHTTPClient(nil, 12*time.Second, nil),
	}, nil
}

// ResolvePriceID 按 "<tier>:<CURRENCY>:<period>"（或小写币种）查找 Stripe Price ID。
func (c *StripeClient) ResolvePriceID(tier, currency, period string) (string, bool) {
	k1 := fmt.Sprintf("%s:%s:%s", strings.ToLower(tier), strings.ToUpper(currency), strings.ToLower(period))
	if v := strings.TrimSpace(c.PriceMap[k1]); v != "" {
		return v, true
	}
	k2 := fmt.Sprintf("%s:%s:%s", strings.ToLower(tier), strings.ToLower(currency), strings.ToLower(period))
	if v := strings.TrimSpace(c.PriceMap[k2]); v != "" {
		return v, true
	}
	return "", false
}

func (c *StripeClient) postForm(ctx context.Context, path string, form url.Values, idempKey string, out any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.BaseURL+path, strings.NewReader(form.Encode()))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Authorization", "Bearer "+c.SecretKey)
	req.Header.Set("Stripe-Version", StripeAPIVersion)
	if strings.TrimSpace(idempKey) != "" {
		req.Header.Set("Idempotency-Key", strings.TrimSpace(idempKey))
	}
	resp, err := c.HTTPClient.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 2*1024*1024))
	if err != nil {
		return err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		var errWrap struct {
			Error struct {
				Type    string `json:"type"`
				Code    string `json:"code"`
				Message string `json:"message"`
			} `json:"error"`
		}
		_ = json.Unmarshal(body, &errWrap)
		return &StripeAPIError{
			StatusCode: resp.StatusCode,
			Type:       errWrap.Error.Type,
			Code:       errWrap.Error.Code,
			Message:    errWrap.Error.Message,
		}
	}
	if out != nil && len(body) > 0 {
		if err := json.Unmarshal(body, out); err != nil {
			return fmt.Errorf("解析 Stripe 响应失败: %w", err)
		}
	}
	return nil
}

func (c *StripeClient) getJSON(ctx context.Context, path string, out any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.BaseURL+path, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+c.SecretKey)
	req.Header.Set("Stripe-Version", StripeAPIVersion)
	resp, err := c.HTTPClient.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 2*1024*1024))
	if err != nil {
		return err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		var errWrap struct {
			Error struct {
				Type    string `json:"type"`
				Code    string `json:"code"`
				Message string `json:"message"`
			} `json:"error"`
		}
		_ = json.Unmarshal(body, &errWrap)
		return &StripeAPIError{
			StatusCode: resp.StatusCode,
			Type:       errWrap.Error.Type,
			Code:       errWrap.Error.Code,
			Message:    errWrap.Error.Message,
		}
	}
	if out != nil && len(body) > 0 {
		return json.Unmarshal(body, out)
	}
	return nil
}

// CreateCheckoutSession 创建 Stripe 结账会话（支持 subscription 自动续费与 payment 单次预付）。
// 同时写入 client_reference_id、顶层 metadata 以及 subscription_data/payment_intent_data metadata，
// 确保后续 invoice.paid / payment_intent / charge 回调均可可靠关联。
func (c *StripeClient) CreateCheckoutSession(ctx context.Context, params CheckoutSessionParams, idempKey string) (string, error) {
	_, u, err := c.CreateCheckoutSessionWithID(ctx, params, idempKey)
	return u, err
}

// CreateCheckoutSessionWithID 创建 Stripe Checkout Session 并返回 (sessionID, checkoutURL)。
func (c *StripeClient) CreateCheckoutSessionWithID(ctx context.Context, params CheckoutSessionParams, idempKey string) (string, string, error) {
	mode := "payment"
	if params.Mode == "recurring" {
		mode = "subscription"
	}
	form := url.Values{}
	form.Set("mode", mode)
	form.Set("client_reference_id", params.WorkspaceID)
	form.Set("success_url", params.SuccessURL)
	form.Set("cancel_url", params.CancelURL)
	form.Set("line_items[0][price]", params.PriceID)
	form.Set("line_items[0][quantity]", "1")
	form.Set("metadata[workspace_id]", params.WorkspaceID)
	form.Set("metadata[plan_id]", params.PlanID)
	form.Set("metadata[mode]", params.Mode)
	if params.Period != "" {
		form.Set("metadata[period]", params.Period)
	}
	if mode == "subscription" {
		form.Set("subscription_data[metadata][workspace_id]", params.WorkspaceID)
		form.Set("subscription_data[metadata][plan_id]", params.PlanID)
		form.Set("subscription_data[metadata][mode]", params.Mode)
		if params.Period != "" {
			form.Set("subscription_data[metadata][period]", params.Period)
		}
	} else {
		form.Set("payment_intent_data[metadata][workspace_id]", params.WorkspaceID)
		form.Set("payment_intent_data[metadata][plan_id]", params.PlanID)
		form.Set("payment_intent_data[metadata][mode]", params.Mode)
		if params.Period != "" {
			form.Set("payment_intent_data[metadata][period]", params.Period)
		}
	}
	if params.CustomerRef != "" {
		form.Set("customer", params.CustomerRef)
	}
	switch params.Method {
	case "alipay":
		form.Set("payment_method_types[0]", "alipay")
	case "wechat_pay":
		form.Set("payment_method_types[0]", "wechat_pay")
		form.Set("payment_method_options[wechat_pay][client]", "web")
	default:
		form.Set("payment_method_types[0]", "card")
	}
	var resp struct {
		ID  string `json:"id"`
		URL string `json:"url"`
	}
	if err := c.postForm(ctx, "/v1/checkout/sessions", form, idempKey, &resp); err != nil {
		return "", "", err
	}
	if resp.URL == "" {
		return "", "", errors.New("stripe_missing_checkout_url")
	}
	return resp.ID, resp.URL, nil
}

// CheckoutSessionParams 描述 Stripe Checkout Session 参数。
type CheckoutSessionParams struct {
	WorkspaceID string
	PlanID      string
	PriceID     string
	CustomerRef string
	Method      string
	Mode        string
	Period      string
	SuccessURL  string
	CancelURL   string
}

// CreatePortalSession 创建 Stripe 账单管理门户链接。
func (c *StripeClient) CreatePortalSession(ctx context.Context, customerRef, returnURL, idempKey string) (string, error) {
	form := url.Values{}
	form.Set("customer", customerRef)
	form.Set("return_url", returnURL)
	var resp struct {
		URL string `json:"url"`
	}
	if err := c.postForm(ctx, "/v1/billing_portal/sessions", form, idempKey, &resp); err != nil {
		return "", err
	}
	if resp.URL == "" {
		return "", errors.New("stripe_missing_portal_url")
	}
	return resp.URL, nil
}

// SetCancelAtPeriodEnd 设置订阅期末取消或恢复自动续费。
func (c *StripeClient) SetCancelAtPeriodEnd(ctx context.Context, subExternalID string, cancelAtEnd bool, idempKey string) error {
	form := url.Values{}
	form.Set("cancel_at_period_end", strconv.FormatBool(cancelAtEnd))
	return c.postForm(ctx, "/v1/subscriptions/"+url.PathEscape(subExternalID), form, idempKey, nil)
}

// CreateRefund 按金额与幂等键创建 Stripe 退款。
// Stripe /v1/refunds 仅接受 charge (ch_*) 或 payment_intent (pi_*)；若传入旧发票号 (in_*)，先反查其关联的支付对象。
func (c *StripeClient) CreateRefund(ctx context.Context, paymentRef string, amountMinor int64, reason, idempKey string) (string, error) {
	ref := strings.TrimSpace(paymentRef)
	if strings.HasPrefix(ref, "in_") {
		piRef, chRef, err := c.GetInvoicePaymentRefs(ctx, ref)
		if err != nil {
			return "", fmt.Errorf("无法解析发票 %s 对应的实际支付对象: %w", ref, err)
		}
		if chRef != "" {
			ref = chRef
		} else if piRef != "" {
			ref = piRef
		} else {
			return "", fmt.Errorf("发票 %s 缺少 payment_intent 或 charge 引用，无法自动退款", ref)
		}
	}
	form := url.Values{}
	switch {
	case strings.HasPrefix(ref, "ch_"):
		form.Set("charge", ref)
	case strings.HasPrefix(ref, "pi_"):
		form.Set("payment_intent", ref)
	default:
		return "", fmt.Errorf("unsupported_refund_ref: 仅支持 ch_* 或 pi_* 支付引用（收到 %q）", paymentRef)
	}
	form.Set("amount", strconv.FormatInt(amountMinor, 10))
	if reason != "" {
		form.Set("metadata[reason]", reason)
	}
	var resp struct {
		ID string `json:"id"`
	}
	if err := c.postForm(ctx, "/v1/refunds", form, idempKey, &resp); err != nil {
		return "", err
	}
	return resp.ID, nil
}

// GetInvoicePaymentRefs 查询 Stripe 发票关联的 payment_intent 与 charge 引用。
// 兼容 Basil (2025-03-31.basil) 的 payments.data[].payment.{payment_intent,charge} 与旧版顶层字段。
func (c *StripeClient) GetInvoicePaymentRefs(ctx context.Context, invoiceRef string) (paymentIntent, charge string, err error) {
	var resp struct {
		PaymentIntent string `json:"payment_intent"`
		Charge        string `json:"charge"`
		Payments      struct {
			Data []struct {
				Status  string `json:"status"`
				Payment struct {
					Type          string `json:"type"`
					PaymentIntent string `json:"payment_intent"`
					Charge        string `json:"charge"`
				} `json:"payment"`
			} `json:"data"`
		} `json:"payments"`
	}
	if err := c.getJSON(ctx, "/v1/invoices/"+url.PathEscape(invoiceRef)+"?expand[]=payments", &resp); err != nil {
		return "", "", err
	}
	pi := strings.TrimSpace(resp.PaymentIntent)
	ch := strings.TrimSpace(resp.Charge)
	// 优先从 Basil payments.data 中挑选已支付记录的支付对象引用
	for _, item := range resp.Payments.Data {
		if pi == "" && strings.TrimSpace(item.Payment.PaymentIntent) != "" && (item.Status == "" || item.Status == "paid") {
			pi = strings.TrimSpace(item.Payment.PaymentIntent)
		}
		if ch == "" && strings.TrimSpace(item.Payment.Charge) != "" && (item.Status == "" || item.Status == "paid") {
			ch = strings.TrimSpace(item.Payment.Charge)
		}
	}
	if pi == "" || ch == "" {
		for _, item := range resp.Payments.Data {
			if pi == "" && strings.TrimSpace(item.Payment.PaymentIntent) != "" {
				pi = strings.TrimSpace(item.Payment.PaymentIntent)
			}
			if ch == "" && strings.TrimSpace(item.Payment.Charge) != "" {
				ch = strings.TrimSpace(item.Payment.Charge)
			}
		}
	}
	return pi, ch, nil
}

// GetInvoiceHostedURL 获取 Stripe 发票凭证托管链接。
func (c *StripeClient) GetInvoiceHostedURL(ctx context.Context, invoiceRef string) (string, error) {
	var resp struct {
		HostedInvoiceURL string `json:"hosted_invoice_url"`
	}
	if err := c.getJSON(ctx, "/v1/invoices/"+url.PathEscape(invoiceRef), &resp); err != nil {
		return "", err
	}
	if resp.HostedInvoiceURL == "" {
		return "", errors.New("stripe_missing_invoice_url")
	}
	return resp.HostedInvoiceURL, nil
}
