package resources

import (
	"context"
	"sync"

	"github.com/google/uuid"

	"github.com/linketic/linketic/internal/webhooks"
)

// webhookEnabledRegistry 按 *Service 实例隔离存储 EnableWebhooks 开关，
// 避免在阶段二修改 internal/resources/service.go 结构体定义。
var (
	webhookEnabledMu  sync.RWMutex
	webhookEnabledMap = make(map[*Service]bool)
)

// SetEnableWebhooks 设置当前 resources.Service 实例是否允许入队待外发的 Webhook 事件。
func (s *Service) SetEnableWebhooks(enabled bool) {
	if s == nil {
		return
	}
	webhookEnabledMu.Lock()
	defer webhookEnabledMu.Unlock()
	if enabled {
		webhookEnabledMap[s] = true
		return
	}
	delete(webhookEnabledMap, s)
}

func (s *Service) webhooksEnabled() bool {
	if s == nil {
		return false
	}
	webhookEnabledMu.RLock()
	enabled := webhookEnabledMap[s]
	webhookEnabledMu.RUnlock()
	return enabled
}

// emitResourceWebhook 供资源创建/更新/删除事务同事务调用，确保业务回滚则事件一同回滚。
func (s *Service) emitResourceWebhook(ctx context.Context, q webhooks.QueryExecer, wsID uuid.UUID, eventName, businessKey string, data map[string]any) error {
	return webhooks.EnqueueEvent(ctx, q, s.webhooksEnabled(), wsID, eventName, businessKey, data)
}
