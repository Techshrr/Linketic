package moderation

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/settings"
)

const (
	statusProbeTimeout    = 2 * time.Second
	statusSlowThresholdMs = 1500
	statusMaxSamples      = 120
	statusRetentionDays   = 7
)

// StatusProbeSample 表示单次服务或共享分发域名探测采样结果。
type StatusProbeSample struct {
	TargetKey   string
	TargetGroup string // infra | domain
	Label       string
	Status      string // operational | degraded | down | maintenance | unconfigured
	LatencyMs   int
	HTTPStatus  int
	Detail      string
	CheckedAt   time.Time
}

// StatusProbeWorker 定期对 6 项客户视角服务与活跃官方共享分发域名执行真实探测并记录样本。
type StatusProbeWorker struct {
	Pool       *pgxpool.Pool
	Config     config.Config
	Settings   *settings.Service
	HTTPClient *http.Client
	Logger     *slog.Logger
	Now        func() time.Time

	// 可选内部健康检查地址覆盖（便于容器内网直连或测试注入 httptest.Server）。
	WebProbeURL  string
	AppProbeURL  string
	APIProbeURL  string
	EdgeProbeURL string

	clientOnce    sync.Once
	defaultClient *http.Client
}

func (w *StatusProbeWorker) nowUTC() time.Time {
	if w != nil && w.Now != nil {
		return w.Now().UTC()
	}
	return time.Now().UTC()
}

func (w *StatusProbeWorker) httpClient() *http.Client {
	if w != nil && w.HTTPClient != nil {
		return w.HTTPClient
	}
	w.clientOnce.Do(func() {
		w.defaultClient = &http.Client{
			Timeout: statusProbeTimeout,
			CheckRedirect: func(req *http.Request, via []*http.Request) error {
				// 不跟随外部重定向，边缘服务 301/302 即代表正常运行
				return http.ErrUseLastResponse
			},
		}
	})
	return w.defaultClient
}

// RunOnce 执行一轮全部客户视角服务与活跃官方分发域名的探测，并清理超期或超限旧样本。
func (w *StatusProbeWorker) RunOnce(ctx context.Context) ([]StatusProbeSample, error) {
	if w.Pool == nil {
		return nil, nil
	}
	now := w.nowUTC()
	samples := make([]StatusProbeSample, 0, 8)

	// 1. 探测 6 项客户视角服务
	webURL := nonEmptyOr(w.WebProbeURL, strings.TrimRight(w.Config.WebOrigin, "/"))
	appURL := nonEmptyOr(w.AppProbeURL, strings.TrimRight(w.Config.AppOrigin, "/"))
	apiURL := w.resolveAPIProbeURL()
	edgeURL := w.resolveEdgeProbeURL()

	samples = append(samples, w.probeHTTP(ctx, "svc:web", "infra", "官网与文档", webURL, now))
	samples = append(samples, w.probeHTTP(ctx, "svc:app", "infra", "用户控制台", appURL, now))
	samples = append(samples, w.probeHTTP(ctx, "svc:api", "infra", "核心接口", apiURL, now))
	samples = append(samples, w.probeHTTP(ctx, "svc:edge", "infra", "短链边缘", edgeURL, now))
	samples = append(samples, w.probeFilesService(ctx, now))
	samples = append(samples, w.probeMailService(ctx, now))

	// 2. 探测活跃平台共享分发域名
	rows, err := w.Pool.Query(ctx, `
		SELECT hostname, state
		FROM domains
		WHERE workspace_id IS NULL AND state <> 'released'
		ORDER BY hostname ASC
	`)
	if err != nil {
		return nil, err
	}
	type domTarget struct {
		hostname string
		state    string
	}
	var domains []domTarget
	for rows.Next() {
		var dt domTarget
		if rows.Scan(&dt.hostname, &dt.state) == nil {
			domains = append(domains, dt)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}

	scheme := "https"
	if w.Config.IsDevOrTest() {
		scheme = "http"
	}
	for _, dt := range domains {
		key := "dom:" + dt.hostname
		switch dt.state {
		case "suspended":
			samples = append(samples, StatusProbeSample{
				TargetKey: key, TargetGroup: "domain", Label: dt.hostname,
				Status: "maintenance", Detail: "平台维护停用中", CheckedAt: now,
			})
		case "pending", "verified", "issuing":
			samples = append(samples, StatusProbeSample{
				TargetKey: key, TargetGroup: "domain", Label: dt.hostname,
				Status: "degraded", Detail: "域名或证书正在配置中", CheckedAt: now,
			})
		case "failed":
			samples = append(samples, StatusProbeSample{
				TargetKey: key, TargetGroup: "domain", Label: dt.hostname,
				Status: "down", Detail: "域名解析或证书异常", CheckedAt: now,
			})
		default:
			samples = append(samples, w.probeHTTP(ctx, key, "domain", dt.hostname, scheme+"://"+dt.hostname+"/", now))
		}
	}

	// 3. 写入探测样本
	for _, sm := range samples {
		if _, err := w.Pool.Exec(ctx, `
			INSERT INTO status_probe_samples (
				target_key, target_group, label, status, latency_ms, http_status, detail, checked_at
			) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
		`, sm.TargetKey, sm.TargetGroup, sm.Label, sm.Status, sm.LatencyMs, sm.HTTPStatus, sm.Detail, sm.CheckedAt); err != nil {
			return nil, err
		}
	}

	// 4. 清理超过 7 天或每目标超过 120 条的旧样本
	if err := w.cleanupOldSamples(ctx, now); err != nil && w.Logger != nil {
		w.Logger.Warn("清理过期状态探测样本失败", slog.String("err", err.Error()))
	}

	return samples, nil
}

func normalizeProbeListenAddr(addr string) string {
	addr = strings.TrimSpace(addr)
	switch {
	case strings.HasPrefix(addr, ":"):
		return "127.0.0.1" + addr
	case strings.HasPrefix(addr, "0.0.0.0:"):
		return "127.0.0.1:" + strings.TrimPrefix(addr, "0.0.0.0:")
	case strings.HasPrefix(addr, "[::]:"):
		return "127.0.0.1:" + strings.TrimPrefix(addr, "[::]:")
	default:
		return addr
	}
}

func (w *StatusProbeWorker) resolveAPIProbeURL() string {
	if u := strings.TrimSpace(w.APIProbeURL); u != "" {
		return u
	}
	if addr := normalizeProbeListenAddr(w.Config.CoreAPIAddr); addr != "" {
		return "http://" + addr + "/readyz"
	}
	return ""
}

func (w *StatusProbeWorker) resolveEdgeProbeURL() string {
	if u := strings.TrimSpace(w.EdgeProbeURL); u != "" {
		return u
	}
	if addr := normalizeProbeListenAddr(w.Config.EdgeRouterAddr); addr != "" {
		return "http://" + addr + "/readyz"
	}
	if host := strings.TrimSpace(w.Config.ShortHost); host != "" {
		scheme := "https"
		if w.Config.IsDevOrTest() {
			scheme = "http"
		}
		return scheme + "://" + host + "/"
	}
	return ""
}

func (w *StatusProbeWorker) probeHTTP(ctx context.Context, key, group, label, rawURL string, now time.Time) StatusProbeSample {
	sm := StatusProbeSample{
		TargetKey:   key,
		TargetGroup: group,
		Label:       label,
		CheckedAt:   now,
	}
	target := strings.TrimSpace(rawURL)
	if target == "" {
		sm.Status = "unconfigured"
		sm.Detail = "服务尚未完成配置"
		return sm
	}
	pctx, cancel := context.WithTimeout(ctx, statusProbeTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(pctx, http.MethodGet, target, nil)
	if err != nil {
		sm.Status = "unconfigured"
		sm.Detail = "服务地址配置异常"
		return sm
	}
	req.Header.Set("User-Agent", "Linketic-StatusProbe/1.0")

	start := time.Now()
	resp, err := w.httpClient().Do(req)
	latency := int(time.Since(start).Milliseconds())
	if latency < 0 {
		latency = 0
	}
	sm.LatencyMs = latency
	if err != nil {
		sm.Status = "down"
		sm.Detail = "连接失败或响应超时"
		return sm
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
		_ = resp.Body.Close()
	}()

	sm.HTTPStatus = resp.StatusCode
	switch {
	case resp.StatusCode >= 500:
		sm.Status = "down"
		sm.Detail = "服务暂不可用，正在恢复中"
	case resp.StatusCode >= 400 && key != "svc:edge" && group != "domain":
		// 对于官网/控制台/核心 API，4xx 视为异常/降级；短链边缘或分发域名根路径返回 404 属正常路由行为
		if resp.StatusCode == http.StatusTooManyRequests {
			sm.Status = "degraded"
			sm.Detail = "请求触发限流保护"
		} else {
			sm.Status = "degraded"
			sm.Detail = "服务响应异常"
		}
	case latency > statusSlowThresholdMs:
		sm.Status = "degraded"
		sm.Detail = fmt.Sprintf("响应偏慢（%dms）", latency)
	default:
		sm.Status = "operational"
		sm.Detail = "服务正常响应"
	}
	return sm
}

func (w *StatusProbeWorker) probeFilesService(ctx context.Context, now time.Time) StatusProbeSample {
	sm := StatusProbeSample{
		TargetKey:   "svc:files",
		TargetGroup: "infra",
		Label:       "文件分发",
		CheckedAt:   now,
	}
	endpoint := strings.TrimRight(strings.TrimSpace(w.Config.S3Endpoint), "/")
	bucket := strings.TrimSpace(w.Config.S3Bucket)
	if w.Settings != nil {
		sv, _, _, _ := w.Settings.LoadStorage(ctx)
		if strings.TrimSpace(sv.S3Endpoint) != "" {
			endpoint = strings.TrimRight(strings.TrimSpace(sv.S3Endpoint), "/")
		}
		if strings.TrimSpace(sv.S3Bucket) != "" {
			bucket = strings.TrimSpace(sv.S3Bucket)
		}
	}
	if endpoint == "" || bucket == "" {
		sm.Status = "unconfigured"
		sm.Detail = "文件服务暂未完成配置"
		return sm
	}
	pctx, cancel := context.WithTimeout(ctx, statusProbeTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(pctx, http.MethodHead, endpoint, nil)
	if err != nil {
		sm.Status = "unconfigured"
		sm.Detail = "文件服务配置异常"
		return sm
	}
	start := time.Now()
	resp, err := w.httpClient().Do(req)
	latency := int(time.Since(start).Milliseconds())
	if latency < 0 {
		latency = 0
	}
	sm.LatencyMs = latency
	if err != nil {
		sm.Status = "down"
		sm.Detail = "文件服务暂时不可达或响应超时"
		return sm
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
		_ = resp.Body.Close()
	}()
	sm.HTTPStatus = resp.StatusCode
	if resp.StatusCode >= 500 {
		sm.Status = "down"
		sm.Detail = "文件服务响应异常"
		return sm
	}
	if latency > statusSlowThresholdMs {
		sm.Status = "degraded"
		sm.Detail = fmt.Sprintf("文件服务响应偏慢（%dms）", latency)
		return sm
	}
	// S3 根路径常返回 200/403/404，均证明文件服务在线（公网文案脱敏不暴露状态码）
	sm.Status = "operational"
	sm.Detail = "文件服务正常响应"
	return sm
}

func (w *StatusProbeWorker) probeMailService(ctx context.Context, now time.Time) StatusProbeSample {
	sm := StatusProbeSample{
		TargetKey:   "svc:mail",
		TargetGroup: "infra",
		Label:       "事务邮件",
		CheckedAt:   now,
	}
	mode := strings.ToLower(strings.TrimSpace(w.Config.MailMode))
	smtpHost := strings.TrimSpace(w.Config.SMTPHost)
	smtpPort := w.Config.SMTPPort
	testHost := strings.TrimSpace(w.Config.SMTPTestHost)
	testPort := w.Config.SMTPTestPort
	awsRegion := strings.TrimSpace(w.Config.AWSRegion)
	sesFrom := strings.TrimSpace(w.Config.SESFromAddress)
	if w.Settings != nil {
		mv, _, _, _ := w.Settings.LoadMail(ctx)
		if strings.TrimSpace(mv.MailMode) != "" {
			mode = strings.ToLower(strings.TrimSpace(mv.MailMode))
		}
		if h := strings.TrimSpace(mv.SMTPHost); h != "" {
			smtpHost = h
		}
		if mv.SMTPPort > 0 {
			smtpPort = mv.SMTPPort
		}
		if h := strings.TrimSpace(mv.SMTPTestHost); h != "" {
			testHost = h
		}
		if mv.SMTPTestPort > 0 {
			testPort = mv.SMTPTestPort
		}
		if reg := strings.TrimSpace(mv.AWSRegion); reg != "" {
			awsRegion = reg
		}
		if from := strings.TrimSpace(mv.SESFromAddress); from != "" {
			sesFrom = from
		}
	}
	switch mode {
	case "disabled", "":
		sm.Status = "unconfigured"
		sm.Detail = "事务邮件发送尚未启用"
	case "smtp":
		if !w.Config.AllowRealEmail {
			sm.Status = "maintenance"
			sm.Detail = "当前环境暂未启用外部邮件投递"
			return sm
		}
		if smtpHost == "" || smtpPort <= 0 {
			sm.Status = "unconfigured"
			sm.Detail = "邮件投递通道尚未完成配置"
			return sm
		}
		w.probeTCP(&sm, net.JoinHostPort(smtpHost, fmt.Sprintf("%d", smtpPort)), "邮件投递通道正常")
	case "ses":
		if !w.Config.AllowRealEmail {
			sm.Status = "maintenance"
			sm.Detail = "当前环境暂未启用外部邮件投递"
			return sm
		}
		if awsRegion == "" || sesFrom == "" {
			sm.Status = "unconfigured"
			sm.Detail = "邮件投递通道尚未完成配置"
			return sm
		}
		sm.Status = "operational"
		sm.Detail = "邮件投递通道已就绪"
	case "mailpit":
		if testHost == "" || testPort <= 0 {
			sm.Status = "unconfigured"
			sm.Detail = "邮件投递通道尚未完成配置"
			return sm
		}
		w.probeTCP(&sm, net.JoinHostPort(testHost, fmt.Sprintf("%d", testPort)), "邮件投递通道正常")
	default:
		sm.Status = "unconfigured"
		sm.Detail = "邮件投递通道配置异常"
	}
	return sm
}

func (w *StatusProbeWorker) probeTCP(sm *StatusProbeSample, addr, okDetail string) {
	start := time.Now()
	conn, err := net.DialTimeout("tcp", addr, statusProbeTimeout)
	latency := int(time.Since(start).Milliseconds())
	if latency < 0 {
		latency = 0
	}
	sm.LatencyMs = latency
	if err != nil {
		sm.Status = "down"
		sm.Detail = "邮件投递通道连接失败或超时"
		return
	}
	_ = conn.Close()
	if latency > statusSlowThresholdMs {
		sm.Status = "degraded"
		sm.Detail = fmt.Sprintf("邮件投递通道响应偏慢（%dms）", latency)
		return
	}
	sm.Status = "operational"
	sm.Detail = okDetail
}

func (w *StatusProbeWorker) cleanupOldSamples(ctx context.Context, now time.Time) error {
	cutoff := now.Add(-statusRetentionDays * 24 * time.Hour)
	if _, err := w.Pool.Exec(ctx, `
		DELETE FROM status_probe_samples WHERE checked_at < $1
	`, cutoff); err != nil {
		return err
	}
	_, err := w.Pool.Exec(ctx, `
		DELETE FROM status_probe_samples
		WHERE id IN (
			SELECT id FROM (
				SELECT id, ROW_NUMBER() OVER (PARTITION BY target_key ORDER BY checked_at DESC, id DESC) AS rn
				FROM status_probe_samples
			) ranked
			WHERE ranked.rn > $1
		)
	`, statusMaxSamples)
	return err
}
