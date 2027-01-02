package staff

import (
	"context"
	"sync"

	"github.com/google/uuid"

	"github.com/linketic/linketic/internal/webhooks"
)

// webhookEnabledRegistry 按 *Service 实例隔离存储 EnableWebhooks 开关，
// 避免在阶段二修改 internal/staff/service.go 结构体定义。
var (
	staffWebhookEnabledMu  sync.RWMutex
	staffWebhookEnabledMap = make(map[*Service]bool)
)

// SetEnableWebhooks 设置当前 staff.Service 实例是否允许入队待外发的 Webhook 事件。
func (s *Service) SetEnableWebhooks(enabled bool) {
	if s == nil {
		return
	}
	staffWebhookEnabledMu.Lock()
	defer staffWebhookEnabledMu.Unlock()
	if enabled {
		staffWebhookEnabledMap[s] = true
		return
	}
	delete(staffWebhookEnabledMap, s)
}

func (s *Service) webhooksEnabled() bool {
	if s == nil {
		return false
	}
	staffWebhookEnabledMu.RLock()
	enabled := staffWebhookEnabledMap[s]
	staffWebhookEnabledMu.RUnlock()
	return enabled
}

func (s *Service) emitWebhook(ctx context.Context, q webhooks.QueryExecer, wsID uuid.UUID, eventName, businessKey string, data map[string]any) error {
	return webhooks.EnqueueEvent(ctx, q, s.webhooksEnabled(), wsID, eventName, businessKey, data)
}
