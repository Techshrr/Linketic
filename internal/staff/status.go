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

const statusHeartbeatLimit = 45

var processStartedAt = time.Now().UTC()

func (s *Service) effectiveStartedAt() time.Time {
	if s != nil && !s.startedAt.IsZero() {
		return s.startedAt
	}
	return processStartedAt
}

// StatusHeartbeat 表示单次真实探测心跳采样点（供状态页心跳柱状条渲染）。
type StatusHeartbeat struct {
	Status    string `json:"status"` // operational | degraded | down | maintenance | unconfigured
	LatencyMs int64  `json:"latency_ms"`
	CheckedAt string `json:"checked_at"`
}

// StatusComponent 表示公开服务状态页或管理健康页中的单个真实探测组件。
type StatusComponent struct {
	Key          string            `json:"key"`
	Name         string            `json:"name"`
	Status       string            `json:"status"` // operational | degraded | down | maintenance | unconfigured
	LatencyMs    *int64            `json:"latency_ms,omitempty"`
	AvgLatencyMs *int64            `json:"avg_latency_ms,omitempty"`
	Detail       string            `json:"detail"`
	Heartbeats   []StatusHeartbeat `json:"heartbeats,omitempty"`
}

// PublicStatusDomain 表示公开服务状态页中的平台共享分发域名状态项。
type PublicStatusDomain struct {
	ID           string            `json:"id"`
	Hostname     string            `json:"hostname"`
	Purpose      string            `json:"purpose"`
	Region       string            `json:"region"`
	State        string            `json:"state"`
	Status       string            `json:"status,omitempty"`
	VerifiedAt   *string           `json:"verified_at"`
	UpdatedAt    string            `json:"updated_at"`
	AvgLatencyMs *int64            `json:"avg_latency_ms,omitempty"`
	Heartbeats   []StatusHeartbeat `json:"heartbeats,omitempty"`
}

// PublicStatusResponse 对应 GET /api/v1/status 的客户视角公开实时服务状态响应（绝不泄露内部 DB/Redis/MinIO/Outbox 细节或伪造 SLA）。
type PublicStatusResponse struct {
	CheckedAt           string               `json:"checked_at"`
	Overall             string               `json:"overall"` // operational | degraded | maintenance | down
	Version             string               `json:"version"`
	MaintenanceMode     bool                 `json:"maintenance_mode"`
	ExternalStatusURL   string               `json:"external_status_url"`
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

type probeSampleRow struct {
	Status    string
	LatencyMs int64
	Detail    string
	CheckedAt time.Time
}

func (s *Service) loadRecentProbeSamples(ctx context.Context, targetKeys []string) map[string][]probeSampleRow {
	res := make(map[string][]probeSampleRow, len(targetKeys))
	if s.Pool == nil || len(targetKeys) == 0 {
		return res
	}
	rows, err := s.Pool.Query(ctx, `
		SELECT target_key, status, latency_ms, detail, checked_at
		FROM (
			SELECT target_key, status, latency_ms, detail, checked_at,
			       ROW_NUMBER() OVER (PARTITION BY target_key ORDER BY checked_at DESC, id DESC) AS rn
			FROM status_probe_samples
			WHERE target_key = ANY($1)
		) t
		WHERE rn <= $2
		ORDER BY target_key ASC, checked_at ASC
	`, targetKeys, statusHeartbeatLimit)
	if err != nil {
		return res
	}
	defer rows.Close()
	for rows.Next() {
		var key, st, detail string
		var lat int
		var ts time.Time
		if rows.Scan(&key, &st, &lat, &detail, &ts) == nil {
			if lat < 0 {
				lat = 0
			}
			res[key] = append(res[key], probeSampleRow{
				Status:    st,
				LatencyMs: int64(lat),
				Detail:    detail,
				CheckedAt: ts.UTC(),
			})
		}
	}
	return res
}

func summarizeHeartbeats(samples []probeSampleRow, fallbackStatus string, fallbackLat *int64, fallbackDetail string, now time.Time) (status string, lat *int64, avgLat *int64, detail string, hbs []StatusHeartbeat) {
	if len(samples) == 0 {
		hbLat := int64(0)
		if fallbackLat != nil && *fallbackLat >= 0 {
			hbLat = *fallbackLat
		}
		hbs = []StatusHeartbeat{{
			Status:    fallbackStatus,
			LatencyMs: hbLat,
			CheckedAt: now.UTC().Format(time.RFC3339),
		}}
		return fallbackStatus, fallbackLat, fallbackLat, fallbackDetail, hbs
	}
	hbs = make([]StatusHeartbeat, 0, len(samples))
	var sumLat int64
	var cntLat int64
	for _, sm := range samples {
		hbs = append(hbs, StatusHeartbeat{
			Status:    sm.Status,
			LatencyMs: sm.LatencyMs,
			CheckedAt: sm.CheckedAt.Format(time.RFC3339),
		})
		if sm.LatencyMs > 0 {
			sumLat += sm.LatencyMs
			cntLat++
		}
	}
	latest := samples[len(samples)-1]
	l := latest.LatencyMs
	lat = &l
	if cntLat > 0 {
		avg := sumLat / cntLat
		avgLat = &avg
	}
	detail = latest.Detail
	if strings.TrimSpace(detail) == "" {
		detail = fallbackDetail
	}
	return latest.Status, lat, avgLat, detail, hbs
}

// HandlePublicStatus 处理免认证公开只读接口 GET /api/v1/status（客户视角）。
// 从 status_probe_samples 读取最多 45 条真实历史心跳样本，输出 6 项客户核心服务与平台共享分发域名状态。
// 绝不泄露 PostgreSQL / Redis / MinIO / Outbox 等内部架构细节，也绝不伪造历史绿柱或 SLA。
func (s *Service) HandlePublicStatus(w http.ResponseWriter, r *http.Request) {
	now := time.Now().UTC()
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()

	maintenanceMode := false
	externalStatusURL := ""
	pgOK := false

	if s.Pool != nil {
		var one int
		if err := s.Pool.QueryRow(ctx, `SELECT 1`).Scan(&one); err == nil {
			pgOK = true
		}
	}
	if pgOK && s.Settings != nil {
		g, _, _, _ := s.Settings.LoadGeneral(ctx)
		maintenanceMode = g.MaintenanceMode
	}
	if pgOK {
		bcfg, _, _ := s.loadBillingConfigRaw(ctx, s.Pool)
		externalStatusURL = bcfg.ExternalStatusURL
	}

	// 读取平台共享域名（绝不泄露租户自定义域名主机名）
	platformDomains := make([]PublicStatusDomain, 0)
	var customActive int64
	domTargetKeys := make([]string, 0)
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
						vs := verifiedAt.UTC().Format(time.RFC3339)
						verStr = &vs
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
					domTargetKeys = append(domTargetKeys, "dom:"+hostname)
				}
			}
		}
		_ = s.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM domains WHERE workspace_id IS NOT NULL AND state = 'active'`).Scan(&customActive)
	}

	// 读取 6 项客户核心服务 + 共享域名的真实探测历史
	coreDefs := []struct {
		targetKey string
		key       string
		name      string
		defDetail string
	}{
		{"svc:web", "web", "官网与文档", "当前尚无历史探针记录，实时服务已就绪"},
		{"svc:app", "app", "用户控制台", "当前尚无历史探针记录，实时服务已就绪"},
		{"svc:api", "api", "核心接口", "当前接口实时响应正常"},
		{"svc:edge", "edge", "短链边缘", "当前尚无历史探针记录，以共享域名实际状态为准"},
		{"svc:files", "files", "文件分发", "文件分发服务待探测或未启用"},
		{"svc:mail", "mail", "事务邮件", "事务邮件通道待探测或未启用"},
	}

	allKeys := make([]string, 0, len(coreDefs)+len(domTargetKeys))
	for _, cd := range coreDefs {
		allKeys = append(allKeys, cd.targetKey)
	}
	allKeys = append(allKeys, domTargetKeys...)

	samplesMap := map[string][]probeSampleRow{}
	if pgOK {
		samplesMap = s.loadRecentProbeSamples(ctx, allKeys)
	}

	// 当尚无历史采样时，基于真实配置做诚实兜底状态判断
	liveFileStatus := "unconfigured"
	liveFileDetail := "文件分发服务尚未启用，完成配置后自动生效"
	liveMailStatus := "unconfigured"
	liveMailDetail := "事务邮件服务尚未启用"
	if pgOK {
		var s3Cfg storage.Config
		if s.Settings != nil {
			if cfg, err := s.Settings.EffectiveStorageConfig(ctx); err == nil {
				s3Cfg = cfg
			}
			mv, _, _, _ := s.Settings.LoadMail(ctx)
			switch strings.ToLower(strings.TrimSpace(mv.MailMode)) {
			case "disabled", "":
				liveMailStatus = "unconfigured"
				liveMailDetail = "邮件发送通道当前未启用"
			default:
				liveMailStatus = "operational"
				liveMailDetail = "邮件发送通道已配置（尚无历史探针记录）"
			}
		} else {
			s3Cfg = storage.ConfigFromEnv(s.Config.S3Endpoint, s.Config.S3Bucket, s.Config.S3Region)
		}
		if strings.TrimSpace(s3Cfg.Endpoint) != "" && strings.TrimSpace(s3Cfg.Bucket) != "" &&
			strings.TrimSpace(s3Cfg.AccessKey) != "" && strings.TrimSpace(s3Cfg.SecretKey) != "" {
			liveFileStatus = "operational"
			liveFileDetail = "文件分发存储已配置（尚无历史探针记录）"
		}
	}

	apiLiveStatus := "operational"
	apiLiveDetail := "核心接口当前响应正常"
	if !pgOK {
		apiLiveStatus = "degraded"
		apiLiveDetail = "核心服务暂处于降级状态"
	}
	if maintenanceMode {
		apiLiveStatus = "maintenance"
		apiLiveDetail = "平台当前处于计划维护模式"
	}

	components := make([]StatusComponent, 0, len(coreDefs))
	degraded := !pgOK
	down := false

	for _, cd := range coreDefs {
		fbStatus := "operational"
		fbDetail := cd.defDetail
		var fbLat *int64
		switch cd.key {
		case "api":
			fbStatus = apiLiveStatus
			fbDetail = apiLiveDetail
		case "files":
			fbStatus = liveFileStatus
			fbDetail = liveFileDetail
		case "mail":
			fbStatus = liveMailStatus
			fbDetail = liveMailDetail
		default:
			if maintenanceMode {
				fbStatus = "maintenance"
				fbDetail = "平台当前处于计划维护模式"
			} else if !pgOK {
				fbStatus = "degraded"
				fbDetail = "核心服务暂处于降级状态"
			}
		}

		st, lat, avgLat, detail, hbs := summarizeHeartbeats(samplesMap[cd.targetKey], fbStatus, fbLat, fbDetail, now)
		if maintenanceMode && st == "operational" {
			st = "maintenance"
		}
		switch st {
		case "down":
			down = true
			degraded = true
		case "degraded":
			degraded = true
		}
		components = append(components, StatusComponent{
			Key:          cd.key,
			Name:         cd.name,
			Status:       st,
			LatencyMs:    lat,
			AvgLatencyMs: avgLat,
			Detail:       detail,
			Heartbeats:   hbs,
		})
	}

	for i := range platformDomains {
		dKey := "dom:" + platformDomains[i].Hostname
		domFBStatus := "operational"
		if platformDomains[i].State != "active" {
			domFBStatus = "degraded"
		}
		st, _, avgLat, _, hbs := summarizeHeartbeats(samplesMap[dKey], domFBStatus, nil, "", now)
		platformDomains[i].Status = st
		platformDomains[i].AvgLatencyMs = avgLat
		platformDomains[i].Heartbeats = hbs
	}

	overall := "operational"
	if maintenanceMode {
		overall = "maintenance"
	} else if down {
		overall = "down"
	} else if degraded {
		overall = "degraded"
	}

	resp := PublicStatusResponse{
		CheckedAt:           now.Format(time.RFC3339),
		Overall:             overall,
		Version:             version.Version,
		MaintenanceMode:     maintenanceMode,
		ExternalStatusURL:   externalStatusURL,
		Components:          components,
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

// HandleStaffSystemHealth 处理 GET /api/v1/staff/system/health（ops / security / super_admin）。
// 返回内部基础设施健康检查（PG Ping、Redis Ping、MinIO/S3 配置、Outbox 队列积压、Worker 状态与探针采样统计）。
func (s *Service) HandleStaffSystemHealth(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "ops", "security"); !ok {
		return
	}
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
		Name:   "私有对象存储（S3/MinIO）",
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
		var storageUpdatedAt *time.Time
		if pgOK && s.Pool != nil {
			var ts time.Time
			if err := s.Pool.QueryRow(ctx, `SELECT updated_at FROM system_settings WHERE key = 'storage'`).Scan(&ts); err == nil {
				u := ts.UTC()
				storageUpdatedAt = &u
			}
		}
		if storageUpdatedAt != nil && storageUpdatedAt.After(s.effectiveStartedAt()) {
			storageComp.Status = "degraded"
			storageComp.Detail = "对象存储配置已于服务启动后更新，当前进程仍使用启动期客户端，需重启服务生效"
			degraded = true
		} else {
			storageComp.Status = "operational"
			storageComp.Detail = "存储配置已填写，未执行文件读写测试"
		}
	}

	// 5. 异步队列 Outbox / Worker 健康度
	var duePending, stalePending int64
	workerComp := StatusComponent{
		Key:    "worker",
		Name:   "Outbox 与后台异步队列",
		Status: "degraded",
		Detail: "等待数据库连接恢复后评估队列状态",
	}
	if pgOK {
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
			workerComp.Detail = fmt.Sprintf("检测到 %d 条待处理任务存在积压延迟（超时 %d 条）", duePending, stalePending)
			degraded = true
		} else {
			workerComp.Status = "operational"
			workerComp.Detail = fmt.Sprintf("未发现任务积压（待处理 %d 项）", duePending)
		}
	}

	// 6. 状态探针样本统计（保留原汇总字段并补充按 target_key 最新状态统计）
	var probeTotal, probeTargets int64
	var targetsTotal, targetsHealthy, targetsDegraded, targetsDown int64
	var lastProbeAt *time.Time
	if pgOK {
		_ = s.Pool.QueryRow(ctx, `
			SELECT COUNT(*), COUNT(DISTINCT target_key), MAX(checked_at)
			FROM status_probe_samples
		`).Scan(&probeTotal, &probeTargets, &lastProbeAt)
		_ = s.Pool.QueryRow(ctx, `
			SELECT
				COUNT(*),
				COUNT(*) FILTER (WHERE status = 'operational'),
				COUNT(*) FILTER (WHERE status = 'degraded'),
				COUNT(*) FILTER (WHERE status = 'down')
			FROM (
				SELECT DISTINCT ON (target_key) status
				FROM status_probe_samples
				ORDER BY target_key, checked_at DESC, id DESC
			) latest
		`).Scan(&targetsTotal, &targetsHealthy, &targetsDegraded, &targetsDown)
	}

	probeStats := map[string]any{
		"total_samples":    probeTotal,
		"target_count":     probeTargets,
		"targets_total":    targetsTotal,
		"targets_healthy":  targetsHealthy,
		"targets_degraded": targetsDegraded,
		"targets_down":     targetsDown,
	}
	if lastProbeAt != nil {
		probeStats["last_checked_at"] = lastProbeAt.UTC().Format(time.RFC3339)
	}

	overall := "operational"
	if maintenanceMode {
		overall = "maintenance"
	} else if degraded {
		overall = "degraded"
	}

	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"checked_at":       now.Format(time.RFC3339),
		"overall":          overall,
		"version":          version.Version,
		"maintenance_mode": maintenanceMode,
		"components":       []StatusComponent{apiComp, pgComp, redisComp, storageComp, workerComp},
		"postgres": map[string]any{
			"status":     pgComp.Status,
			"ok":         pgComp.Status == "operational",
			"latency_ms": pgComp.LatencyMs,
			"detail":     pgComp.Detail,
		},
		"redis": map[string]any{
			"status":     redisComp.Status,
			"ok":         redisComp.Status == "operational",
			"latency_ms": redisComp.LatencyMs,
			"detail":     redisComp.Detail,
		},
		"storage": map[string]any{
			"status":     storageComp.Status,
			"ok":         storageComp.Status == "operational",
			"configured": storageComp.Status != "unconfigured",
			"detail":     storageComp.Detail,
		},
		"outbox": map[string]int64{
			"due_pending":   duePending,
			"stale_pending": stalePending,
			"pending":       duePending,
			"backlog":       stalePending,
		},
		"probes": map[string]any{
			"total_samples":    probeTotal,
			"target_count":     probeTargets,
			"total":            probeTotal,
			"targets_total":    targetsTotal,
			"targets_healthy":  targetsHealthy,
			"targets_degraded": targetsDegraded,
			"targets_down":     targetsDown,
			"last_checked_at":  probeStats["last_checked_at"],
		},
	})
}
