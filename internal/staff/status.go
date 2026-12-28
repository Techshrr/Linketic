package staff

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/linketic/linketic/internal/adapter/storage"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/version"
)

// StatusComponent 表示公开服务状态页中的单个真实组件探测项。
type StatusComponent struct {
	Key       string `json:"key"`
	Name      string `json:"name"`
	Status    string `json:"status"` // operational | degraded | maintenance | unconfigured
	LatencyMs *int64 `json:"latency_ms,omitempty"`
	Detail    string `json:"detail"`
}

// PublicStatusDomain 表示公开服务状态页中的平台共享分发域名状态项。
type PublicStatusDomain struct {
	ID         string  `json:"id"`
	Hostname   string  `json:"hostname"`
	Purpose    string  `json:"purpose"`
	Region     string  `json:"region"`
	State      string  `json:"state"`
	VerifiedAt *string `json:"verified_at"`
	UpdatedAt  string  `json:"updated_at"`
}

// PublicStatusResponse 对应 GET /api/v1/status 的公开实时服务状态响应（绝不伪造可用率或 SLA）。
type PublicStatusResponse struct {
	CheckedAt           string               `json:"checked_at"`
	Overall             string               `json:"overall"` // operational | degraded | maintenance
	Version             string               `json:"version"`
	MaintenanceMode     bool                 `json:"maintenance_mode"`
	Components          []StatusComponent    `json:"components"`
	Domains             []PublicStatusDomain `json:"domains"`
	CustomDomainsActive int64                `json:"custom_domains_active"`
}

func probeLatencyMs(d time.Duration) int64 {
	ms := d.Milliseconds()
	if ms < 1 {
		return 1
	}
	return ms
}

// HandlePublicStatus 处理免认证公开只读接口 GET /api/v1/status。
// 实时探测数据库、Redis、对象存储配置与异步队列健康度，并返回全部非 released 平台共享域名状态。
func (s *Service) HandlePublicStatus(w http.ResponseWriter, r *http.Request) {
	now := time.Now().UTC()
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()

	maintenanceMode := false
	degraded := false

	// 1. PostgreSQL 实时 Ping
	pgOK := false
	pgComp := StatusComponent{
		Key:    "postgres",
		Name:   "PostgreSQL 数据库",
		Status: "degraded",
		Detail: "数据库尚未初始化",
	}
	if s.Pool != nil {
		start := time.Now()
		var one int
		if err := s.Pool.QueryRow(ctx, `SELECT 1`).Scan(&one); err == nil {
			lat := probeLatencyMs(time.Since(start))
			pgOK = true
			pgComp.Status = "operational"
			pgComp.LatencyMs = &lat
			pgComp.Detail = "数据库连接正常"
		} else {
			lat := probeLatencyMs(time.Since(start))
			pgComp.Status = "degraded"
			pgComp.LatencyMs = &lat
			pgComp.Detail = "数据库连接异常"
			degraded = true
		}
	} else {
		degraded = true
	}

	// 读取维护模式配置（依赖 PG，不阻断整体返回）
	if pgOK && s.Settings != nil {
		g, _, _, _ := s.Settings.LoadGeneral(ctx)
		maintenanceMode = g.MaintenanceMode
	}

	// 2. 控制面 API 组件
	apiStatus := "operational"
	apiDetail := "核心接口服务正常响应"
	if maintenanceMode {
		apiStatus = "maintenance"
		apiDetail = "站点当前处于维护模式"
	}
	apiComp := StatusComponent{
		Key:    "core_api",
		Name:   "控制面 API",
		Status: apiStatus,
		Detail: apiDetail,
	}

	// 3. Redis 实时 Ping
	redisComp := StatusComponent{
		Key:    "redis",
		Name:   "Redis 缓存与实时同步",
		Status: "degraded",
		Detail: "未配置 Redis 连接",
	}
	if s.Redis != nil {
		start := time.Now()
		if err := s.Redis.Ping(ctx).Err(); err == nil {
			lat := probeLatencyMs(time.Since(start))
			redisComp.Status = "operational"
			redisComp.LatencyMs = &lat
			redisComp.Detail = "Redis 连接正常"
		} else {
			lat := probeLatencyMs(time.Since(start))
			redisComp.Status = "degraded"
			redisComp.LatencyMs = &lat
			redisComp.Detail = "缓存服务暂不可达"
			degraded = true
		}
	} else {
		degraded = true
	}

	// 4. 私有对象存储配置状态
	storageComp := StatusComponent{
		Key:    "storage",
		Name:   "私有对象存储",
		Status: "unconfigured",
		Detail: "尚未配置私有对象存储，文件分发功能暂未启用",
	}
	var s3Cfg storage.Config
	var s3Err error
	if pgOK && s.Settings != nil {
		s3Cfg, s3Err = s.Settings.EffectiveStorageConfig(ctx)
	} else {
		s3Cfg = storage.ConfigFromEnv(s.Config.S3Endpoint, s.Config.S3Bucket, s.Config.S3Region)
	}
	if s3Err != nil {
		storageComp.Status = "degraded"
		storageComp.Detail = "对象存储配置读取异常"
		degraded = true
	} else if strings.TrimSpace(s3Cfg.Endpoint) != "" && strings.TrimSpace(s3Cfg.Bucket) != "" &&
		strings.TrimSpace(s3Cfg.AccessKey) != "" && strings.TrimSpace(s3Cfg.SecretKey) != "" {
		storageComp.Status = "operational"
		storageComp.Detail = "存储配置已填写，未执行文件读写测试"
	}

	// 5. 异步队列 Worker 活跃/积压健康度
	workerComp := StatusComponent{
		Key:    "worker",
		Name:   "后台异步队列",
		Status: "degraded",
		Detail: "等待数据库连接恢复后评估队列状态",
	}
	if pgOK {
		var duePending, stalePending int64
		if err := s.Pool.QueryRow(ctx, `
			SELECT
				COUNT(*) FILTER (WHERE finished_at IS NULL AND available_at <= now()),
				COUNT(*) FILTER (WHERE finished_at IS NULL AND available_at <= now() - interval '5 minutes')
			FROM outbox
		`).Scan(&duePending, &stalePending); err != nil {
			workerComp.Status = "degraded"
			workerComp.Detail = "队列状态查询失败"
			degraded = true
		} else if stalePending > 0 || duePending > 100 {
			workerComp.Status = "degraded"
			workerComp.Detail = fmt.Sprintf("检测到 %d 条待处理任务存在积压延迟", duePending)
			degraded = true
		} else {
			workerComp.Status = "operational"
			workerComp.Detail = fmt.Sprintf("未发现任务积压（待处理 %d 项），未探测工作进程心跳", duePending)
		}
	}

	// 6. 平台共享域名实时状态 & 活跃自定义域名总数（绝不泄露租户自定义域名主机名）
	platformDomains := make([]PublicStatusDomain, 0)
	var customActive int64
	if pgOK {
		rows, err := s.Pool.Query(ctx, `
			SELECT d.id, d.hostname, d.purpose, d.region, d.state, d.verified_at,
			       GREATEST(
			           d.created_at,
			           COALESCE(d.verified_at, d.created_at),
			           COALESCE((SELECT MAX(ec.created_at) FROM edge_changes ec WHERE ec.entity = 'domain' AND ec.entity_id = d.id), d.created_at)
			       ) AS updated_at
			FROM domains d
			WHERE d.workspace_id IS NULL AND d.state <> 'released'
			ORDER BY
			    CASE d.purpose WHEN 'short' THEN 1 WHEN 'file' THEN 2 WHEN 'bio' THEN 3 ELSE 4 END ASC,
			    d.hostname ASC
		`)
		if err == nil {
			defer rows.Close()
			for rows.Next() {
				var did uuid.UUID
				var hostname, purpose, region, state string
				var verifiedAt *time.Time
				var updatedAt time.Time
				if rows.Scan(&did, &hostname, &purpose, &region, &state, &verifiedAt, &updatedAt) == nil {
					var verStr *string
					if verifiedAt != nil {
						s := verifiedAt.UTC().Format(time.RFC3339)
						verStr = &s
					}
					platformDomains = append(platformDomains, PublicStatusDomain{
						ID:         did.String(),
						Hostname:   hostname,
						Purpose:    purpose,
						Region:     region,
						State:      state,
						VerifiedAt: verStr,
						UpdatedAt:  updatedAt.UTC().Format(time.RFC3339),
					})
				}
			}
		}
		_ = s.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM domains WHERE workspace_id IS NOT NULL AND state = 'active'`).Scan(&customActive)
	}

	overall := "operational"
	if maintenanceMode {
		overall = "maintenance"
	} else if degraded || storageComp.Status != "operational" {
		overall = "degraded"
	}

	resp := PublicStatusResponse{
		CheckedAt:           now.Format(time.RFC3339),
		Overall:             overall,
		Version:             version.Version,
		MaintenanceMode:     maintenanceMode,
		Components:          []StatusComponent{apiComp, pgComp, redisComp, storageComp, workerComp},
		Domains:             platformDomains,
		CustomDomainsActive: customActive,
	}
	if r.Method == http.MethodHead {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
}
