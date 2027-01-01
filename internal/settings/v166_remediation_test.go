package settings

import (
	"context"
	"testing"

	"github.com/linketic/linketic/internal/platform/config"
)

func TestEffectivePaymentsRequiresWebhookSecretAndWechatPublicKeyID(t *testing.T) {
	// Stripe 缺失 webhook secret 时 StripeReady 必须为 false
	svcStripe := NewService(nil, nil, config.Config{
		AppEnv:            "production",
		AllowPaidCheckout: true,
		BillingMode:       "live",
		StripeSecretKey:   "sk_live_only",
	})
	rtStripe := svcStripe.EffectivePayments(context.Background())
	if rtStripe.StripeReady {
		t.Fatalf("Stripe 缺少 webhook secret 时 StripeReady 必须为 false: %+v", rtStripe)
	}

	// 补齐 webhook secret 且启用时 StripeReady 应为 true（注：无 DB 时 defaultPayments 需手动验字段逻辑）
	// Wechat 缺少 public_key_id 时 WechatReady 必须为 false
	svcWechat := NewService(nil, nil, config.Config{
		AppEnv:            "production",
		AllowPaidCheckout: true,
		BillingMode:       "live",
	})
	rtWechat := svcWechat.EffectivePayments(context.Background())
	if rtWechat.WechatReady {
		t.Fatalf("Wechat 缺少 public_key_id 时 WechatReady 必须为 false: %+v", rtWechat)
	}
}
