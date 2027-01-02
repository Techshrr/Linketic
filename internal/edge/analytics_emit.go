package edge

import (
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/linketic/linketic/internal/analytics"
	"github.com/linketic/linketic/internal/platform/id"
)

const defaultAnalyticsRetentionDays = 30

func (s *Service) emitAnalyticsEvent(r *http.Request, entry RouteEntry, eventType string, isBot bool, servedBytes uint64, variant string) {
	outcome := "ok"
	switch eventType {
	case "click", "bio_click":
		outcome = "ok_redirect"
	case "view":
		outcome = "ok_view"
	case "download":
		outcome = "ok_download"
	case "download_bytes":
		outcome = "ok_download_bytes"
	}
	s.emitAnalyticsEventWithOutcome(r, entry, eventType, http.StatusOK, outcome, isBot, servedBytes, variant)
}

func (s *Service) emitStatusEvent(r *http.Request, entry RouteEntry, httpStatus uint16, outcome string, isBot bool) {
	s.emitAnalyticsEventWithOutcome(r, entry, "status", httpStatus, outcome, isBot, 0, "")
}

func (s *Service) emitAnalyticsEventWithOutcome(r *http.Request, entry RouteEntry, eventType string, httpStatus uint16, outcome string, isBot bool, servedBytes uint64, variant string) {
	s.emitRoutingAnalyticsEvent(r, entry, eventType, httpStatus, outcome, isBot, servedBytes, variant, "", 0)
}

func (s *Service) emitRoutingAnalyticsEvent(r *http.Request, entry RouteEntry, eventType string, httpStatus uint16, outcome string, isBot bool, servedBytes uint64, variant, routeKind string, ruleVersion uint64) {
	if s.Analytics == nil || entry.WorkspaceID == "" || entry.ResourceID == "" {
		return
	}
	now := time.Now().UTC()
	meta := analytics.ExtractRequestMeta(r, isBot)
	// 若资源显式配置了 UTM 模板，则点击事件同口径记录显式 UTM（显式模板优先）
	if entry.Routing.UTM != nil {
		if entry.Routing.UTM.Source != nil && strings.TrimSpace(*entry.Routing.UTM.Source) != "" {
			meta.UTMSource = strings.TrimSpace(*entry.Routing.UTM.Source)
		}
		if entry.Routing.UTM.Medium != nil && strings.TrimSpace(*entry.Routing.UTM.Medium) != "" {
			meta.UTMMedium = strings.TrimSpace(*entry.Routing.UTM.Medium)
		}
		if entry.Routing.UTM.Campaign != nil && strings.TrimSpace(*entry.Routing.UTM.Campaign) != "" {
			meta.UTMCampaign = strings.TrimSpace(*entry.Routing.UTM.Campaign)
		}
		if entry.Routing.UTM.Content != nil && strings.TrimSpace(*entry.Routing.UTM.Content) != "" {
			meta.UTMContent = strings.TrimSpace(*entry.Routing.UTM.Content)
		}
		if entry.Routing.UTM.Term != nil && strings.TrimSpace(*entry.Routing.UTM.Term) != "" {
			meta.UTMTerm = strings.TrimSpace(*entry.Routing.UTM.Term)
		}
	}
	visitorHex := analytics.ComputeVisitorDay(s.AnalyticsDailyKey, entry.WorkspaceID, now, meta.ClientIP, meta.UALabel())

	days := entry.RetentionDays
	if days <= 0 {
		days = defaultAnalyticsRetentionDays
	}
	if days > 730 {
		days = 730
	}
	purgeAt := now.Add(time.Duration(days) * 24 * time.Hour)

	domID := entry.DomainID
	if domID == "" {
		domID = uuid.Nil.String()
	}
	kind := entry.Kind
	if kind == "" {
		kind = "url"
	}
	if httpStatus == 0 {
		httpStatus = http.StatusOK
	}
	if strings.TrimSpace(outcome) == "" {
		outcome = "ok"
	}

	var botFlag uint8
	if isBot {
		botFlag = 1
	}

	s.Analytics.Enqueue(analytics.Event{
		EventID:       id.NewV7().String(),
		OccurredAt:    analytics.FormatOccurredAt(now),
		WorkspaceID:   entry.WorkspaceID,
		ResourceID:    entry.ResourceID,
		DomainID:      domID,
		Kind:          kind,
		EventType:     eventType,
		HTTPStatus:    httpStatus,
		Outcome:       outcome,
		VisitorDayHex: visitorHex,
		Country:       meta.Country,
		Region:        meta.Region,
		City:          meta.City,
		Device:        meta.Device,
		OS:            meta.OS,
		Browser:       meta.Browser,
		RefererHost:   meta.RefererHost,
		UTMSource:     meta.UTMSource,
		UTMMedium:     meta.UTMMedium,
		UTMCampaign:   meta.UTMCampaign,
		UTMContent:    meta.UTMContent,
		UTMTerm:       meta.UTMTerm,
		Variant:       variant,
		RouteKind:     routeKind,
		RuleVersion:   ruleVersion,
		IsBot:         botFlag,
		IsTest:        0,
		ServedBytes:   servedBytes,
		PurgeAt:       analytics.FormatPurgeAt(purgeAt),
	})
}

// HandleBioClick 处理 POST /_lk/bio-click 记录 Bio 按钮点击（不做开放重定向，绝不泄露敏感参数）。
func (s *Service) HandleBioClick(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if !checkSameHostOrigin(r) {
		w.WriteHeader(http.StatusForbidden)
		return
	}

	var resIDStr string
	ct := strings.ToLower(strings.TrimSpace(r.Header.Get("Content-Type")))
	if strings.HasPrefix(ct, "application/json") {
		var body struct {
			ResourceID string `json:"resource_id"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(nil, r.Body, 1024)).Decode(&body); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		resIDStr = strings.TrimSpace(body.ResourceID)
	} else {
		if err := r.ParseForm(); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		resIDStr = strings.TrimSpace(r.FormValue("resource_id"))
	}

	resUUID, err := uuid.Parse(resIDStr)
	if err != nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}

	host := s.resolveRequestHost(r.Host)
	var wsID, domID uuid.UUID
	var limitsRaw []byte
	qErr := s.Pool.QueryRow(r.Context(), `
		SELECT r.workspace_id, a.domain_id, pv.limits
		FROM resources r
		JOIN addresses a ON a.resource_id = r.id
		JOIN domains d ON d.id = a.domain_id
		JOIN workspaces w ON w.id = r.workspace_id
		JOIN plan_versions pv ON pv.id = w.plan_id
		WHERE r.id = $1 AND r.kind = 'bio' AND r.state = 'active' AND r.review = 'approved'
		  AND d.hostname = $2 AND d.state = 'active' AND d.region = $3 AND w.region = $3 AND w.state = 'active'
		  AND a.status IN ('primary', 'alias')
		LIMIT 1
	`, resUUID, host, s.Config.Region).Scan(&wsID, &domID, &limitsRaw)
	if qErr != nil {
		w.WriteHeader(http.StatusNoContent)
		return
	}

	entry := RouteEntry{
		ResourceID:    resUUID.String(),
		WorkspaceID:   wsID.String(),
		DomainID:      domID.String(),
		Kind:          "bio",
		RetentionDays: parseRetentionDays(limitsRaw),
	}
	s.emitAnalyticsEvent(r, entry, "bio_click", isPreviewBotUA(r.UserAgent()), 0, "")
	w.WriteHeader(http.StatusNoContent)
}

func parseRetentionDays(limitsRaw []byte) int {
	if len(limitsRaw) == 0 {
		return defaultAnalyticsRetentionDays
	}
	var m map[string]any
	if err := json.Unmarshal(limitsRaw, &m); err != nil {
		return defaultAnalyticsRetentionDays
	}
	if v, ok := m["days"]; ok {
		switch n := v.(type) {
		case float64:
			if int(n) > 0 {
				return int(n)
			}
		case int:
			if n > 0 {
				return n
			}
		}
	}
	return defaultAnalyticsRetentionDays
}
