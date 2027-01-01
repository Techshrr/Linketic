package billing

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestStripeClientOperations(t *testing.T) {
	var seenPaths []string
	var seenIdemp []string
	var seenBody string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer sk_test_123" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		seenPaths = append(seenPaths, r.Method+" "+r.URL.Path)
		seenIdemp = append(seenIdemp, r.Header.Get("Idempotency-Key"))
		_ = r.ParseForm()
		seenBody = r.Form.Encode()
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/checkout/sessions":
			_, _ = w.Write([]byte(`{"url":"https://checkout.stripe.com/c/pay/cs_test_1"}`))
		case r.Method == http.MethodPost && r.URL.Path == "/v1/billing_portal/sessions":
			_, _ = w.Write([]byte(`{"url":"https://billing.stripe.com/p/session/bps_1"}`))
		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/v1/subscriptions/"):
			_, _ = w.Write([]byte(`{"id":"sub_1","cancel_at_period_end":true}`))
		case r.Method == http.MethodPost && r.URL.Path == "/v1/refunds":
			_, _ = w.Write([]byte(`{"id":"re_test_1"}`))
		case r.Method == http.MethodGet && r.URL.Path == "/v1/invoices/in_1":
			_, _ = w.Write([]byte(`{"hosted_invoice_url":"https://invoice.stripe.com/i/in_1"}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	cli, err := NewStripeClient("sk_test_123", srv.URL, `{"pro:CNY:month":"price_pro_cny_m"}`)
	if err != nil {
		t.Fatalf("NewStripeClient 失败: %v", err)
	}
	cli.HTTPClient = srv.Client()
	priceID, ok := cli.ResolvePriceID("pro", "cny", "month")
	if !ok || priceID != "price_pro_cny_m" {
		t.Fatalf("ResolvePriceID 错误: %q %v", priceID, ok)
	}

	u, err := cli.CreateCheckoutSession(context.Background(), CheckoutSessionParams{
		WorkspaceID: "ws-1", PlanID: "plan-1", PriceID: priceID,
		Method: "wechat_pay", Mode: "prepaid",
		SuccessURL: "https://app.example.com/ok", CancelURL: "https://app.example.com/cancel",
	}, "idem-chk-1")
	if err != nil || !strings.HasPrefix(u, "https://checkout.stripe.com/") {
		t.Fatalf("CreateCheckoutSession 失败: u=%q err=%v", u, err)
	}
	if !strings.Contains(seenBody, "wechat_pay") {
		t.Fatalf("wechat_pay 参数缺失: %s", seenBody)
	}

	pu, err := cli.CreatePortalSession(context.Background(), "cus_1", "https://app.example.com/billing", "idem-p-1")
	if err != nil || !strings.HasPrefix(pu, "https://billing.stripe.com/") {
		t.Fatalf("CreatePortalSession 失败: %q %v", pu, err)
	}

	if err := cli.SetCancelAtPeriodEnd(context.Background(), "sub_1", true, "idem-sub-1"); err != nil {
		t.Fatalf("SetCancelAtPeriodEnd 失败: %v", err)
	}

	reID, err := cli.CreateRefund(context.Background(), "pi_1", 500, "customer_request", "idem-re-1")
	if err != nil || reID != "re_test_1" {
		t.Fatalf("CreateRefund 失败: %q %v", reID, err)
	}

	iu, err := cli.GetInvoiceHostedURL(context.Background(), "in_1")
	if err != nil || !strings.HasPrefix(iu, "https://invoice.stripe.com/") {
		t.Fatalf("GetInvoiceHostedURL 失败: %q %v", iu, err)
	}

	if len(seenPaths) != 5 || seenIdemp[0] != "idem-chk-1" || seenIdemp[3] != "idem-re-1" {
		t.Fatalf("请求路径或幂等头异常: paths=%v idemp=%v", seenPaths, seenIdemp)
	}
}
