package settings

import (
	"context"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// 预置的 9 个真实生效功能开关键名。
const (
	FlagPublicRegistration       = "public_registration"
	FlagCreditTopupEnabled       = "credit_topup_enabled"
	FlagCreditAutoApply          = "credit_auto_apply"
	FlagInvoiceAutoCancelOverdue = "invoice_auto_cancel_overdue"
	FlagCustomDomainsEnabled     = "custom_domains_enabled"
	FlagFileSharingEnabled       = "file_sharing_enabled"
	FlagBioPagesEnabled          = "bio_pages_enabled"
	FlagAPIKeysEnabled           = "api_keys_enabled"
	FlagPromoCampaignsEnabled    = "promo_campaigns_enabled"
)

// FeatureFlagMeta 描述一个预置功能开关的默认状态与中文说明。
type FeatureFlagMeta struct {
	Key            string
	DefaultEnabled bool
	Label          string
	Description    string
}

// KnownFeatureFlags 列出所有预置功能开关（与迁移 014 保持一致）。
var KnownFeatureFlags = []FeatureFlagMeta{
	{Key: FlagPublicRegistration, DefaultEnabled: true, Label: "开放注册", Description: "开放公众自主注册新账号"},
	{Key: FlagCreditTopupEnabled, DefaultEnabled: true, Label: "余额充值", Description: "允许用户向账号余额充值预存款"},
	{Key: FlagCreditAutoApply, DefaultEnabled: false, Label: "余额自动抵扣", Description: "生成新账单时自动使用账号余额抵扣"},
	{Key: FlagInvoiceAutoCancelOverdue, DefaultEnabled: true, Label: "逾期自动作废", Description: "自动作废长期逾期未支付的待付账单"},
	{Key: FlagCustomDomainsEnabled, DefaultEnabled: true, Label: "自定义域名", Description: "允许工作空间绑定自定义短链与主页域名"},
	{Key: FlagFileSharingEnabled, DefaultEnabled: true, Label: "文件分享", Description: "允许上传并生成文件分享链接"},
	{Key: FlagBioPagesEnabled, DefaultEnabled: true, Label: "个人主页", Description: "允许创建与发布个人与品牌主页"},
	{Key: FlagAPIKeysEnabled, DefaultEnabled: true, Label: "API 密钥", Description: "允许创建与调用开放 API 密钥"},
	{Key: FlagPromoCampaignsEnabled, DefaultEnabled: true, Label: "促销活动", Description: "启用促销活动页与折扣推广功能"},
}

var defaultFlagsMap = func() map[string]bool {
	m := make(map[string]bool, len(KnownFeatureFlags))
	for _, f := range KnownFeatureFlags {
		m[f.Key] = f.DefaultEnabled
	}
	return m
}()

const flagsCacheTTL = 5 * time.Second

var (
	flagsCacheMu       sync.RWMutex
	flagsCachePool     *pgxpool.Pool
	flagsCacheLoadedAt time.Time
	flagsCacheValues   map[string]bool
)

// InvalidateFlagsCache 立即清空功能开关内存缓存（后台修改开关后调用）。
func InvalidateFlagsCache() {
	flagsCacheMu.Lock()
	flagsCachePool = nil
	flagsCacheLoadedAt = time.Time{}
	flagsCacheValues = nil
	flagsCacheMu.Unlock()
}

func cloneFlagsMap(src map[string]bool) map[string]bool {
	out := make(map[string]bool, len(defaultFlagsMap)+len(src))
	for k, v := range defaultFlagsMap {
		out[k] = v
	}
	for k, v := range src {
		out[k] = v
	}
	return out
}

// GetFlagsMap 返回所有功能开关状态（带 5 秒轻量内存缓存；DB 不可用时安全回退预置默认值）。
func GetFlagsMap(ctx context.Context, pool *pgxpool.Pool) map[string]bool {
	if pool == nil {
		return cloneFlagsMap(nil)
	}

	now := time.Now()
	flagsCacheMu.RLock()
	if flagsCachePool == pool && flagsCacheValues != nil && now.Sub(flagsCacheLoadedAt) < flagsCacheTTL {
		out := cloneFlagsMap(flagsCacheValues)
		flagsCacheMu.RUnlock()
		return out
	}
	flagsCacheMu.RUnlock()

	loaded := cloneFlagsMap(nil)
	rows, err := pool.Query(ctx, `SELECT key, enabled FROM flags`)
	if err != nil {
		// 查询异常时返回默认值，不写入错误缓存以免掩盖恢复
		return loaded
	}
	defer rows.Close()

	for rows.Next() {
		var key string
		var enabled bool
		if scanErr := rows.Scan(&key, &enabled); scanErr == nil {
			loaded[key] = enabled
		}
	}
	if rows.Err() != nil {
		return cloneFlagsMap(nil)
	}

	flagsCacheMu.Lock()
	flagsCachePool = pool
	flagsCacheLoadedAt = now
	flagsCacheValues = loaded
	flagsCacheMu.Unlock()

	return cloneFlagsMap(loaded)
}

// IsFlagEnabled 读取单个功能开关的实时生效状态（带 5 秒缓存）；缺失或异常时返回 fallback。
func IsFlagEnabled(ctx context.Context, pool *pgxpool.Pool, key string, fallback bool) bool {
	if pool == nil {
		if def, ok := defaultFlagsMap[key]; ok {
			return def
		}
		return fallback
	}
	m := GetFlagsMap(ctx, pool)
	if v, ok := m[key]; ok {
		return v
	}
	return fallback
}
