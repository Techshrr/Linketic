package analytics

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
)

const (
	// StreamKey 是区域分析事件 Redis Stream 键名。
	StreamKey = "linketic:analytics:events"
	// ConsumerGroup 是 analytics-worker 的共享消费组名。
	ConsumerGroup = "analytics-writers"
)

// Event 表示严格脱敏后的单条分析事件（严禁携带完整 IP、完整 URL、原始 UA、口令或令牌）。
type Event struct {
	EventID       string `json:"event_id"`
	OccurredAt    string `json:"occurred_at"` // UTC "2006-01-02 15:04:05.000"
	WorkspaceID   string `json:"workspace_id"`
	ResourceID    string `json:"resource_id"`
	DomainID      string `json:"domain_id"`
	Kind          string `json:"kind"`       // url | file | text | bio
	EventType     string `json:"event_type"` // click | download | download_bytes | view | bio_click | status
	Outcome       string `json:"outcome"`    // ok_redirect | ok_view | ok_download | password_required | confirm_required | paused | expired | scheduled | exhausted | blocked
	HTTPStatus    uint16 `json:"http_status"`
	VisitorDayHex string `json:"visitor_day_hex"`
	Country       string `json:"country"`
	Region        string `json:"region"`
	City          string `json:"city"`
	Device        string `json:"device"`
	OS            string `json:"os"`
	Browser       string `json:"browser"`
	RefererHost   string `json:"referer_host"`
	UTMSource     string `json:"utm_source"`
	UTMMedium     string `json:"utm_medium"`
	UTMCampaign   string `json:"utm_campaign"`
	UTMContent    string `json:"utm_content"`
	UTMTerm       string `json:"utm_term"`
	Variant       string `json:"variant"`
	IsBot         uint8  `json:"is_bot"`
	IsTest        uint8  `json:"is_test"`
	ServedBytes   uint64 `json:"served_bytes"`
	PurgeAt       string `json:"purge_at"` // UTC "2006-01-02 15:04:05"
}

// ComputeVisitorDay 生成按租户与 UTC 日隔离的 32 字节 HMAC 假名访客键（返回 64 位小写 hex）。
// rawIP 与 rawUA 仅瞬时参与计算，绝不落库或入队列。
func ComputeVisitorDay(dailyKey []byte, workspaceID string, now time.Time, rawIP, uaBucket string) string {
	day := now.UTC().Format("2006-01-02")
	mac := hmac.New(sha256.New, dailyKey)
	mac.Write([]byte(workspaceID))
	mac.Write([]byte(":"))
	mac.Write([]byte(day))
	mac.Write([]byte(":"))
	mac.Write([]byte(strings.TrimSpace(rawIP)))
	mac.Write([]byte(":"))
	mac.Write([]byte(uaBucket))
	return hex.EncodeToString(mac.Sum(nil))
}

// EnsureDailyKey 返回有效的 32 字节日盐；未配置时生成进程内临时随机密钥（绝无硬编码）。
func EnsureDailyKey(encoded string) []byte {
	s := strings.TrimSpace(encoded)
	if len(s) >= 16 {
		sum := sha256.Sum256([]byte(s))
		return sum[:]
	}
	b := make([]byte, 32)
	_, _ = rand.Read(b)
	return b
}

// FormatOccurredAt 将时间格式化为 ClickHouse DateTime64(3,'UTC') 兼容字符串。
func FormatOccurredAt(t time.Time) string {
	return t.UTC().Format("2006-01-02 15:04:05.000")
}

// FormatPurgeAt 将时间格式化为 ClickHouse DateTime('UTC') 兼容字符串。
func FormatPurgeAt(t time.Time) string {
	return t.UTC().Format("2006-01-02 15:04:05")
}

// RequestMeta 从 HTTP 请求提取严格脱敏后的粗粒度分析维度。
type RequestMeta struct {
	ClientIP    string // 仅瞬时用于 HMAC visitor_day，禁止写入 Event
	Device      string
	OS          string
	Browser     string
	RefererHost string
	UTMSource   string
	UTMMedium   string
	UTMCampaign string
	UTMContent  string
	UTMTerm     string
	Country     string
	Region      string
	City        string
	IsBot       bool
}

// ExtractRequestMeta 提取粗粒度设备/OS/浏览器、来源主机、脱敏地域与白名单 UTM。
func ExtractRequestMeta(r *http.Request, isBot bool) RequestMeta {
	ua := r.UserAgent()
	device, osName, browser := ClassifyUserAgent(ua, isBot)
	q := r.URL.Query()
	clientIP := extractClientIP(r)
	geo := ResolveGeoFromRequest(r, clientIP)
	return RequestMeta{
		ClientIP:    clientIP,
		Device:      device,
		OS:          osName,
		Browser:     browser,
		RefererHost: ExtractRefererHost(r.Referer()),
		UTMSource:   sanitizeShortToken(q.Get("utm_source"), 64),
		UTMMedium:   sanitizeShortToken(q.Get("utm_medium"), 64),
		UTMCampaign: sanitizeShortToken(q.Get("utm_campaign"), 64),
		UTMContent:  sanitizeShortToken(q.Get("utm_content"), 64),
		UTMTerm:     sanitizeShortToken(q.Get("utm_term"), 64),
		Country:     geo.Country,
		Region:      geo.Region,
		City:        geo.City,
		IsBot:       isBot,
	}
}

// UALabel 仅返回粗粒度 UA 桶标识，避免原始 UA 泄露。
func (m RequestMeta) UALabel() string {
	return m.Device + "|" + m.OS + "|" + m.Browser
}

func extractClientIP(r *http.Request) string {
	remoteIP := strings.TrimSpace(r.RemoteAddr)
	if h, _, err := net.SplitHostPort(remoteIP); err == nil {
		remoteIP = h
	}
	// ENG-P2-03：仅当直连来源位于 TRUSTED_PROXY_CIDRS 时才采信 X-Forwarded-For 最左有效 IP
	if cidrs := strings.TrimSpace(os.Getenv("TRUSTED_PROXY_CIDRS")); cidrs != "" && isTrustedProxy(remoteIP, cidrs) {
		if xff := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); xff != "" {
			parts := strings.Split(xff, ",")
			if len(parts) > 0 {
				cand := strings.TrimSpace(parts[0])
				if net.ParseIP(cand) != nil {
					return cand
				}
			}
		}
	}
	return remoteIP
}

func isTrustedProxy(ipStr, cidrsCSV string) bool {
	ip := net.ParseIP(strings.TrimSpace(ipStr))
	if ip == nil {
		return false
	}
	for _, raw := range strings.Split(cidrsCSV, ",") {
		entry := strings.TrimSpace(raw)
		if entry == "" {
			continue
		}
		if _, cidr, err := net.ParseCIDR(entry); err == nil {
			if cidr.Contains(ip) {
				return true
			}
		} else if allowed := net.ParseIP(entry); allowed != nil && allowed.Equal(ip) {
			return true
		}
	}
	return false
}

// ExtractRefererHost 仅保留来源 URL 的小写主机名（严禁携带路径或查询串）。
func ExtractRefererHost(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Host == "" {
		return ""
	}
	h := strings.ToLower(strings.TrimSpace(u.Hostname()))
	if len(h) > 128 {
		h = h[:128]
	}
	return h
}

// ClassifyUserAgent 将 UA 归类为粗粒度 device / os / browser。
func ClassifyUserAgent(ua string, isBot bool) (device, osName, browser string) {
	lower := strings.ToLower(ua)
	if isBot {
		return "bot", "other", "bot"
	}
	switch {
	case strings.Contains(lower, "ipad") || strings.Contains(lower, "tablet"):
		device = "tablet"
	case strings.Contains(lower, "mobile") || strings.Contains(lower, "android") || strings.Contains(lower, "iphone"):
		device = "mobile"
	case lower == "":
		device = "unknown"
	default:
		device = "desktop"
	}

	switch {
	case strings.Contains(lower, "iphone") || strings.Contains(lower, "ipad") || strings.Contains(lower, "ios"):
		osName = "ios"
	case strings.Contains(lower, "android"):
		osName = "android"
	case strings.Contains(lower, "windows"):
		osName = "windows"
	case strings.Contains(lower, "mac os x") || strings.Contains(lower, "macintosh"):
		osName = "macos"
	case strings.Contains(lower, "linux"):
		osName = "linux"
	default:
		osName = "other"
	}

	switch {
	case strings.Contains(lower, "edg/"):
		browser = "edge"
	case strings.Contains(lower, "chrome/") && !strings.Contains(lower, "edg/"):
		browser = "chrome"
	case strings.Contains(lower, "firefox/"):
		browser = "firefox"
	case strings.Contains(lower, "safari/") && !strings.Contains(lower, "chrome/"):
		browser = "safari"
	case strings.Contains(lower, "micromessenger"):
		browser = "wechat"
	default:
		browser = "other"
	}
	return device, osName, browser
}

func sanitizeShortToken(raw string, maxLen int) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	var b strings.Builder
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			continue
		}
		b.WriteRune(r)
		if b.Len() >= maxLen {
			break
		}
	}
	return strings.TrimSpace(b.String())
}
