package httpapi

import (
	"context"
	"net/http"
	"sync"
	"time"

	"github.com/linketic/linketic/internal/platform/httpx"
)

// DependencyCheck 描述一项 /readyz 依赖探测。
type DependencyCheck struct {
	Name     string
	Critical bool // false 表示允许优雅降级（如 analytics-worker 无 ClickHouse）
	Check    func(ctx context.Context) (degraded bool, detail string, err error)
}

// DependencyStatus 表示单项依赖的健康状态。
type DependencyStatus struct {
	Status string `json:"status"` // ok | degraded | error
	Detail string `json:"detail,omitempty"`
}

// HealthResponse 为 /livez 与 /readyz 的统一 JSON 响应。
type HealthResponse struct {
	Status       string                      `json:"status"` // ok | degraded | not_ready
	Service      string                      `json:"service"`
	Env          string                      `json:"env"`
	Region       string                      `json:"region"`
	Locale       string                      `json:"locale"`
	Time         string                      `json:"time"`
	Dependencies map[string]DependencyStatus `json:"dependencies,omitempty"`
}

// LivezHandler 返回进程存活探针处理器。
func LivezHandler(service, env, region string) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		httpx.WriteJSON(w, http.StatusOK, HealthResponse{
			Status:  "ok",
			Service: service,
			Env:     env,
			Region:  region,
			Locale:  "zh-CN",
			Time:    time.Now().UTC().Format(time.RFC3339),
		})
	}
}

// ReadyzHandler 返回依赖就绪探针处理器。
// 任意 Critical=true 的依赖失败返回 503 not_ready；
// 仅 Critical=false 的依赖降级或失败时返回 200 degraded 并明确标注对应状态。
func ReadyzHandler(service, env, region string, checks []DependencyCheck) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
		defer cancel()

		statuses := make(map[string]DependencyStatus, len(checks))
		var mu sync.Mutex
		var wg sync.WaitGroup
		hasError := false
		hasDegraded := false

		for _, chk := range checks {
			chk := chk
			wg.Add(1)
			go func() {
				defer wg.Done()
				degraded, detail, err := chk.Check(ctx)
				st := DependencyStatus{Status: "ok", Detail: detail}
				if err != nil {
					if chk.Critical {
						st.Status = "error"
						if st.Detail == "" {
							st.Detail = "依赖不可用"
						}
					} else {
						st.Status = "degraded"
						if st.Detail == "" {
							st.Detail = "可选依赖暂不可用，已优雅降级"
						}
					}
				} else if degraded {
					st.Status = "degraded"
				}
				mu.Lock()
				statuses[chk.Name] = st
				if st.Status == "error" {
					hasError = true
				} else if st.Status == "degraded" {
					hasDegraded = true
				}
				mu.Unlock()
			}()
		}
		wg.Wait()

		code := http.StatusOK
		overall := "ok"
		if hasError {
			code = http.StatusServiceUnavailable
			overall = "not_ready"
		} else if hasDegraded {
			overall = "degraded"
		}

		httpx.WriteJSON(w, code, HealthResponse{
			Status:       overall,
			Service:      service,
			Env:          env,
			Region:       region,
			Locale:       "zh-CN",
			Time:         time.Now().UTC().Format(time.RFC3339),
			Dependencies: statuses,
		})
	}
}
