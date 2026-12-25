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
)

const defaultStripeAPIBaseURL = "https://api.stripe.com"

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
		HTTPClient: &http.Client{Timeout: 12 * time.Second},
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
		if errWrap.Error.Message != "" {
			return fmt.Errorf("stripe_api_error(%d:%s): %s", resp.StatusCode, errWrap.Error.Code, errWrap.Error.Message)
		}
		return fmt.Errorf("stripe_api_status_%d", resp.StatusCode)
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
		return fmt.Errorf("stripe_api_status_%d", resp.StatusCode)
	}
	if out != nil && len(body) > 0 {
		return json.Unmarshal(body, out)
	}
	return nil
}

// CreateCheckoutSession 创建 Stripe 结账会话（支持 subscription 自动续费与 payment 单次预付）。
func (c *StripeClient) CreateCheckoutSession(ctx context.Context, params CheckoutSessionParams, idempKey string) (string, error) {
	mode := "payment"
	if params.Mode == "recurring" {
		mode = "subscription"
	}
	form := url.Values{}
	form.Set("mode", mode)
	form.Set("success_url", params.SuccessURL)
	form.Set("cancel_url", params.CancelURL)
	form.Set("line_items[0][price]", params.PriceID)
	form.Set("line_items[0][quantity]", "1")
	form.Set("metadata[workspace_id]", params.WorkspaceID)
	form.Set("metadata[plan_id]", params.PlanID)
	form.Set("metadata[mode]", params.Mode)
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
		URL string `json:"url"`
	}
	if err := c.postForm(ctx, "/v1/checkout/sessions", form, idempKey, &resp); err != nil {
		return "", err
	}
	if resp.URL == "" {
		return "", errors.New("stripe_missing_checkout_url")
	}
	return resp.URL, nil
}

// CheckoutSessionParams 描述 Stripe Checkout Session 参数。
type CheckoutSessionParams struct {
	WorkspaceID string
	PlanID      string
	PriceID     string
	CustomerRef string
	Method      string
	Mode        string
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
func (c *StripeClient) CreateRefund(ctx context.Context, invoiceRef string, amountMinor int64, reason, idempKey string) (string, error) {
	form := url.Values{}
	if strings.HasPrefix(invoiceRef, "ch_") {
		form.Set("charge", invoiceRef)
	} else if strings.HasPrefix(invoiceRef, "pi_") {
		form.Set("payment_intent", invoiceRef)
	} else {
		form.Set("invoice", invoiceRef)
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
