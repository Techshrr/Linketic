package billing

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/version"
)

func TestBuildStripeRefundMatchKeysMatchesStaffConvention(t *testing.T) {
	invID := uuid.MustParse("01950000-0000-7000-8000-000000000001")
	keys := buildStripeRefundMatchKeys(invID, "in_123", "ch_456", "cs_789", "sub_999")
	got := make(map[string]bool, len(keys))
	for _, k := range keys {
		got[k] = true
	}
	want := []string{
		"inv:" + invID.String(),
		"invoice_waive:" + invID.String(),
		"invoice_mark_paid:" + invID.String(),
		"cs:cs_789",
		"stripe:cs:cs_789",
		"alipay:cs:cs_789",
		"wechat:cs:cs_789",
		"stripe:in_123",
		"in_123",
		"stripe:ch_456",
		"ch_456",
		"stripe:sub_999",
	}
	for _, w := range want {
		if !got[w] {
			t.Fatalf("matchKeys 缺少关键键 %q，实际=%v", w, keys)
		}
	}

	// 当存在更晚已付账单时传空 subExt，不得包含 stripe:sub_999
	keysNoSub := buildStripeRefundMatchKeys(invID, "in_123", "in_123", "cs_789", "")
	for _, k := range keysNoSub {
		if k == "stripe:sub_999" {
			t.Fatalf("不应误删活跃订阅键: %v", keysNoSub)
		}
	}
}

func TestTopupCreditInputSupportsOptionalWorkspaceID(t *testing.T) {
	var in TopupCreditInput
	raw := []byte(`{"currency":"CNY","amount_minor":1000,"method":"alipay","workspace_id":"01950000-0000-7000-8000-000000000002"}`)
	if err := json.Unmarshal(raw, &in); err != nil {
		t.Fatalf("解析 TopupCreditInput 失败: %v", err)
	}
	if in.WorkspaceID != "01950000-0000-7000-8000-000000000002" {
		t.Fatalf("workspace_id 未正确反序列化: %+v", in)
	}
}

func TestEffectiveBrandNameWhiteLabel(t *testing.T) {
	svc := &Service{Config: config.Config{BrandName: "AcmeLink"}}
	if got := svc.effectiveBrandName(context.Background()); got != "AcmeLink" {
		t.Fatalf("期望白标品牌 AcmeLink，实际=%q", got)
	}
	emptySvc := &Service{}
	if got := emptySvc.effectiveBrandName(context.Background()); got != "Linketic" {
		t.Fatalf("空品牌名应回退 Linketic，实际=%q", got)
	}
}

func TestWechatPayUserAgentUsesRuntimeVersion(t *testing.T) {
	var gotUA string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotUA = r.Header.Get("User-Agent")
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"code_url":"weixin://wxpay/bizpayurl?pr=test"}`)
	}))
	defer srv.Close()

	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	privPEM := pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(priv)})
	pubDER, err := x509.MarshalPKIXPublicKey(&priv.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	pubPEM := pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: pubDER})

	cli, err := NewWechatPayClient(WechatPayConfig{
		MchID:       "1900000999",
		AppID:       "wx123",
		MchSerialNo: "SERIAL123",
		PrivateKey:  string(privPEM),
		APIV3Key:    "12345678901234567890123456789012",
		PublicKeyID: "PUB_KEY_ID_1",
		PublicKey:   string(pubPEM),
		BaseURL:     srv.URL,
	})
	if err != nil {
		t.Fatal(err)
	}
	cli.HTTPClient = srv.Client()
	_, err = cli.CreateNativeOrder(context.Background(), WechatNativeOrderParams{
		OutTradeNo:  "lkwx_test_ua",
		Description: "",
		AmountMinor: 100,
		NotifyURL:   "https://app.example.com/callbacks/wechat",
	})
	if err != nil {
		t.Fatalf("下单失败: %v", err)
	}
	wantUA := "Linketic/" + version.Version
	if gotUA != wantUA {
		t.Fatalf("微信支付 User-Agent 不符: got=%q want=%q", gotUA, wantUA)
	}
}

func TestAlipayDefaultSubjectWhiteLabel(t *testing.T) {
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	privPEM := pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(priv)})
	pubDER, err := x509.MarshalPKIXPublicKey(&priv.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	pubPEM := pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: pubDER})
	cli, err := NewAlipayClient("202100000001", string(privPEM), string(pubPEM), "https://openapi.alipay.com/gateway.do")
	if err != nil {
		t.Fatal(err)
	}
	payURL, err := cli.CreatePagePayURL(AlipayPagePayParams{
		OutTradeNo:  "lkali_test_1",
		AmountMinor: 100,
		Subject:     "",
	})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(payURL, "Linketic") {
		t.Fatalf("未传 Subject 时支付宝默认标题不应硬编码 Linketic: %s", payURL)
	}
}
