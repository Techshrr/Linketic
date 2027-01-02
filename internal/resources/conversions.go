package resources

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/audit"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/jsonx"
	"github.com/linketic/linketic/internal/platform/logx"
)

const (
	// MinConversionSampleThreshold 是转化分支汇总的低样本隐私合并阈值（<5 合并至「其他」）。
	MinConversionSampleThreshold = 5
	maxConversionMetadataBytes   = 2048
)

var (
	conversionEventNamePattern = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$`)
	currencyCodePattern        = regexp.MustCompile(`^[A-Z]{3}$`)
)

// forbiddenConversionMetaKeys 防止回传元数据误塞入 IP/PII/凭证。
var forbiddenConversionMetaKeys = map[string]bool{
	"ip": true, "client_ip": true, "remote_addr": true, "x_forwarded_for": true,
	"ua": true, "user_agent": true, "email": true, "phone": true, "mobile": true,
	"address": true, "id_card": true, "ssn": true, "password": true, "token": true,
	"attribution_token": true, "secret": true, "cookie": true, "session": true,
}

// RecordConversionInput 对应 POST /api/v1/workspaces/{wid}/conversions。
type RecordConversionInput struct {
	ClickID          *string        `json:"click_id,omitempty"`
	AttributionToken *string        `json:"attribution_token,omitempty"`
	ResourceID       *string        `json:"resource_id,omitempty"`
	ExternalEventID  string         `json:"external_event_id"`
	EventName        string         `json:"event_name"`
	ValueMinor       *int64         `json:"value_minor,omitempty"`
	Currency         *string        `json:"currency,omitempty"`
	OccurredAt       *string        `json:"occurred_at,omitempty"`
	Metadata         map[string]any `json:"metadata,omitempty"`
}

// ConversionEventDTO 为对外返回的脱敏转化记录（不含 token_digest/IP/PII）。
type ConversionEventDTO struct {
	ID              string         `json:"id"`
	WorkspaceID     string         `json:"workspace_id"`
	ResourceID      *string        `json:"resource_id,omitempty"`
	ClickID         *string        `json:"click_id,omitempty"`
	ExternalEventID string         `json:"external_event_id"`
	EventName       string         `json:"event_name"`
	ValueMinor      int64          `json:"value_minor"`
	Currency        string         `json:"currency"`
	RouteKind       string         `json:"route_kind"`
	Variant         string         `json:"variant"`
	RuleVersion     int64          `json:"rule_version"`
	Metadata        map[string]any `json:"metadata,omitempty"`
	OccurredAt      string         `json:"occurred_at"`
	CreatedAt       string         `json:"created_at"`
}

// ConversionCurrencyTotal 按币种聚合转化金额，避免跨币种错误相加。
type ConversionCurrencyTotal struct {
	Currency   string `json:"currency"`
	ValueMinor int64  `json:"value_minor"`
	Count      int64  `json:"count"`
}

// ConversionEventGroup 按事件名聚合。
type ConversionEventGroup struct {
	EventName string `json:"event_name"`
	Count     int64  `json:"count"`
}

// ConversionRouteGroup 按路由分支聚合（含低样本合并）。
type ConversionRouteGroup struct {
	RouteKind string `json:"route_kind"`
	Variant   string `json:"variant"`
	Label     string `json:"label"`
	Count     int64  `json:"count"`
}

// ConversionSummaryDTO 为转化归因汇总响应。
type ConversionSummaryDTO struct {
	HasData         bool                      `json:"has_data"`
	TotalCount      int64                     `json:"total_count"`
	UniqueClicks    int64                     `json:"unique_clicks"`
	LowSampleMerged bool                      `json:"low_sample_merged"`
	ByCurrency      []ConversionCurrencyTotal `json:"by_currency"`
	ByEvent         []ConversionEventGroup    `json:"by_event"`
	ByRoute         []ConversionRouteGroup    `json:"by_route"`
}

func validateConversionMetadata(meta map[string]any) ([]byte, error) {
	if len(meta) == 0 {
		return []byte(`{}`), nil
	}
	if len(meta) > 20 {
		return nil, errors.New("metadata 最多允许 20 个业务键")
	}
	for k := range meta {
		lk := strings.ToLower(strings.TrimSpace(k))
		if lk == "" || utf8.RuneCountInString(k) > 48 {
			return nil, errors.New("metadata 键名需在 1–48 个字符之间")
		}
		if forbiddenConversionMetaKeys[lk] || IsSensitiveQueryKey(lk) {
			return nil, errors.New("metadata 不允许包含敏感或个人身份字段：" + k)
		}
	}
	raw, err := json.Marshal(meta)
	if err != nil {
		return nil, errors.New("metadata 序列化失败")
	}
	if len(raw) > maxConversionMetadataBytes {
		return nil, errors.New("metadata 体积不能超过 2048 字节")
	}
	return raw, nil
}

// HandleRecordConversion 处理 POST /api/v1/workspaces/{wid}/conversions。
// 支持浏览器登录会话或 Authorization: Bearer <api_key>（scope: resources.write）。
func (s *Service) HandleRecordConversion(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err := uuid.Parse(chi.URLParam(r, "wid"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	role, _, wsState, _, err := s.lookupMembership(r.Context(), wid, p.UserID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	if wsState != "active" {
		httpapi.WriteForbidden(w, r, "workspace_unavailable", "空间当前不可写入", "工作空间已暂停或关闭。")
		return
	}
	if role == "viewer" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "只读成员无权回传转化事件。")
		return
	}

	var input RecordConversionInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "转化事件请求体格式无效或包含未允许字段："+err.Error(), nil)
		return
	}
	extID := strings.TrimSpace(input.ExternalEventID)
	if extID == "" || utf8.RuneCountInString(extID) > 128 {
		httpapi.WriteBadRequest(w, r, "external_event_id 必填且不超过 128 个字符。", map[string]string{"external_event_id": "必填且 <= 128 字符"})
		return
	}
	evName := strings.TrimSpace(input.EventName)
	if !conversionEventNamePattern.MatchString(evName) {
		httpapi.WriteBadRequest(w, r, "event_name 仅允许字母、数字、点、下划线和连字符（1–64 位）。", map[string]string{"event_name": "格式无效"})
		return
	}
	var valueMinor int64
	if input.ValueMinor != nil {
		if *input.ValueMinor < 0 {
			httpapi.WriteBadRequest(w, r, "value_minor 不能为负数。", map[string]string{"value_minor": "需 >= 0"})
			return
		}
		valueMinor = *input.ValueMinor
	}
	currency := "CNY"
	if input.Currency != nil && strings.TrimSpace(*input.Currency) != "" {
		currency = strings.ToUpper(strings.TrimSpace(*input.Currency))
		if !currencyCodePattern.MatchString(currency) {
			httpapi.WriteBadRequest(w, r, "currency 必须为 3 位大写 ISO 币种代码。", map[string]string{"currency": "需 3 位大写代码"})
			return
		}
	}
	occurredAt := time.Now().UTC()
	if input.OccurredAt != nil && strings.TrimSpace(*input.OccurredAt) != "" {
		t, pErr := time.Parse(time.RFC3339, strings.TrimSpace(*input.OccurredAt))
		if pErr != nil {
			httpapi.WriteBadRequest(w, r, "occurred_at 须为 RFC 3339 UTC 时间格式。", map[string]string{"occurred_at": "格式无效"})
			return
		}
		occurredAt = t.UTC()
	}
	metaBytes, err := validateConversionMetadata(input.Metadata)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), map[string]string{"metadata": err.Error()})
		return
	}

	var resUUID *uuid.UUID
	if input.ResourceID != nil && strings.TrimSpace(*input.ResourceID) != "" {
		parsed, pErr := uuid.Parse(strings.TrimSpace(*input.ResourceID))
		if pErr != nil {
			httpapi.WriteBadRequest(w, r, "resource_id 格式无效。", map[string]string{"resource_id": "UUID 无效"})
			return
		}
		resUUID = &parsed
	}

	var clickUUID *uuid.UUID
	var routeKind, variant string
	var ruleVersion int64
	hasClickID := input.ClickID != nil && strings.TrimSpace(*input.ClickID) != ""
	hasAttrToken := input.AttributionToken != nil && strings.TrimSpace(*input.AttributionToken) != ""

	if hasClickID || hasAttrToken {
		var (
			cID        uuid.UUID
			cResID     uuid.UUID
			cRouteKind string
			cVariant   string
			cRuleVer   int64
			cClickedAt time.Time
			cExpiresAt time.Time
			cRevokedAt *time.Time
			lookupErr  error
		)
		if hasClickID {
			parsedCID, pErr := uuid.Parse(strings.TrimSpace(*input.ClickID))
			if pErr != nil {
				httpapi.WriteBadRequest(w, r, "click_id 格式无效。", map[string]string{"click_id": "UUID 无效"})
				return
			}
			lookupErr = s.Pool.QueryRow(r.Context(), `
				SELECT id, resource_id, route_kind, variant, rule_version, clicked_at, expires_at, revoked_at
				FROM conversion_clicks
				WHERE id = $1 AND workspace_id = $2
			`, parsedCID, wid).Scan(&cID, &cResID, &cRouteKind, &cVariant, &cRuleVer, &cClickedAt, &cExpiresAt, &cRevokedAt)
		} else {
			hmacKey := s.conversionHMACKey()
			if len(hmacKey) == 0 {
				httpx.WriteProblem(w, r, http.StatusServiceUnavailable, "conversion_key_unavailable", "转化归因密钥未配置", "服务端未配置转化令牌签名密钥，暂时无法校验 attribution_token。", nil)
				return
			}
			digest := ComputeConversionTokenDigest(hmacKey, *input.AttributionToken)
			lookupErr = s.Pool.QueryRow(r.Context(), `
				SELECT id, resource_id, route_kind, variant, rule_version, clicked_at, expires_at, revoked_at
				FROM conversion_clicks
				WHERE token_digest = $1 AND workspace_id = $2
			`, digest, wid).Scan(&cID, &cResID, &cRouteKind, &cVariant, &cRuleVer, &cClickedAt, &cExpiresAt, &cRevokedAt)
		}
		if lookupErr != nil {
			if errors.Is(lookupErr, pgx.ErrNoRows) {
				httpapi.WriteBadRequest(w, r, "未找到对应的归因点击记录（可能未获偏好同意或不属于当前空间）。", nil)
				return
			}
			httpapi.WriteInternal(w, r)
			return
		}
		if cRevokedAt != nil {
			httpx.WriteProblem(w, r, http.StatusUnprocessableEntity, "attribution_revoked", "归因点击已撤销", "该点击归因记录已失效，无法归因转化事件。", nil)
			return
		}
		if occurredAt.Before(cClickedAt.Add(-5*time.Minute)) || occurredAt.After(cExpiresAt) {
			httpx.WriteProblem(w, r, http.StatusUnprocessableEntity, "attribution_window_expired", "超出转化归因窗口", "事件发生时间不在该点击的归因有效窗口内。", nil)
			return
		}
		if resUUID != nil && *resUUID != cResID {
			httpapi.WriteBadRequest(w, r, "resource_id 与归因点击所属资源不一致。", nil)
			return
		}
		clickUUID = &cID
		resUUID = &cResID
		routeKind = cRouteKind
		variant = cVariant
		ruleVersion = cRuleVer
	} else if resUUID != nil {
		var owned bool
		if err := s.Pool.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM resources WHERE id = $1 AND workspace_id = $2)`, *resUUID, wid).Scan(&owned); err != nil {
			httpapi.WriteInternal(w, r)
			return
		}
		if !owned {
			httpapi.WriteNotFound(w, r)
			return
		}
	}

	evID := id.NewV7()
	var createdAt time.Time
	err = s.Pool.QueryRow(r.Context(), `
		INSERT INTO conversion_events (
			id, workspace_id, resource_id, click_id, external_event_id,
			event_name, value_minor, currency, route_kind, variant, rule_version,
			metadata, occurred_at
		) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
		RETURNING created_at
	`, evID, wid, resUUID, clickUUID, extID, evName, valueMinor, currency, routeKind, variant, ruleVersion, metaBytes, occurredAt).Scan(&createdAt)
	if err != nil {
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == "23505" {
			// 幂等去重：同 (workspace_id, external_event_id) 返回既有记录并标 deduplicated=true，绝不重复计数
			existing, fErr := s.loadConversionByExternalID(r.Context(), wid, extID)
			if fErr != nil {
				httpapi.WriteInternal(w, r)
				return
			}
			httpx.WriteJSON(w, http.StatusOK, map[string]any{
				"deduplicated": true,
				"event":        existing,
			})
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}

	_, _ = audit.Record(r.Context(), s.Pool, audit.Entry{
		WorkspaceID: &wid, ActorKind: "user", ActorID: &p.UserID,
		Event: "conversion.recorded", ObjectKind: "conversion", ObjectID: &evID,
		RequestID: logx.RequestIDFromContext(r.Context()),
		Facts: map[string]any{
			"event_name": evName,
			"currency":   currency,
			"attributed": clickUUID != nil,
		},
	})

	dto := ConversionEventDTO{
		ID:              evID.String(),
		WorkspaceID:     wid.String(),
		ExternalEventID: extID,
		EventName:       evName,
		ValueMinor:      valueMinor,
		Currency:        currency,
		RouteKind:       routeKind,
		Variant:         variant,
		RuleVersion:     ruleVersion,
		Metadata:        input.Metadata,
		OccurredAt:      occurredAt.Format(time.RFC3339),
		CreatedAt:       createdAt.UTC().Format(time.RFC3339),
	}
	if resUUID != nil {
		sVal := resUUID.String()
		dto.ResourceID = &sVal
	}
	if clickUUID != nil {
		cVal := clickUUID.String()
		dto.ClickID = &cVal
	}
	httpx.WriteJSON(w, http.StatusCreated, map[string]any{
		"deduplicated": false,
		"event":        dto,
	})
}

func (s *Service) loadConversionByExternalID(ctx context.Context, wid uuid.UUID, extID string) (ConversionEventDTO, error) {
	var (
		dto   ConversionEventDTO
		evID  uuid.UUID
		wsID  uuid.UUID
		resID *uuid.UUID
		clkID *uuid.UUID
		metaB []byte
		occAt time.Time
		crtAt time.Time
	)
	err := s.Pool.QueryRow(ctx, `
		SELECT id, workspace_id, resource_id, click_id, external_event_id,
		       event_name, value_minor, currency, route_kind, variant, rule_version,
		       metadata, occurred_at, created_at
		FROM conversion_events
		WHERE workspace_id = $1 AND external_event_id = $2
	`, wid, extID).Scan(&evID, &wsID, &resID, &clkID, &dto.ExternalEventID,
		&dto.EventName, &dto.ValueMinor, &dto.Currency, &dto.RouteKind, &dto.Variant, &dto.RuleVersion,
		&metaB, &occAt, &crtAt)
	if err != nil {
		return dto, err
	}
	dto.ID = evID.String()
	dto.WorkspaceID = wsID.String()
	dto.Currency = strings.TrimSpace(dto.Currency)
	if resID != nil {
		v := resID.String()
		dto.ResourceID = &v
	}
	if clkID != nil {
		v := clkID.String()
		dto.ClickID = &v
	}
	if len(metaB) > 0 {
		_ = json.Unmarshal(metaB, &dto.Metadata)
	}
	dto.OccurredAt = occAt.UTC().Format(time.RFC3339)
	dto.CreatedAt = crtAt.UTC().Format(time.RFC3339)
	return dto, nil
}

// HandleRevokeConversion 处理 DELETE /api/v1/workspaces/{wid}/conversions/{id}（软撤销）。
func (s *Service) HandleRevokeConversion(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err1 := uuid.Parse(chi.URLParam(r, "wid"))
	evID, err2 := uuid.Parse(chi.URLParam(r, "id"))
	if err1 != nil || err2 != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	role, _, wsState, _, err := s.lookupMembership(r.Context(), wid, p.UserID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	if wsState != "active" {
		httpapi.WriteForbidden(w, r, "workspace_unavailable", "空间当前不可写入", "工作空间已暂停或关闭。")
		return
	}
	if role != "owner" && role != "admin" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅空间所有者或管理员可撤销转化事件。")
		return
	}
	tag, err := s.Pool.Exec(r.Context(), `
		UPDATE conversion_events
		SET revoked_at = now()
		WHERE id = $1 AND workspace_id = $2 AND revoked_at IS NULL
	`, evID, wid)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	if tag.RowsAffected() == 0 {
		httpapi.WriteNotFound(w, r)
		return
	}
	_, _ = audit.Record(r.Context(), s.Pool, audit.Entry{
		WorkspaceID: &wid, ActorKind: "user", ActorID: &p.UserID,
		Event: "conversion.revoked", ObjectKind: "conversion", ObjectID: &evID,
		RequestID: logx.RequestIDFromContext(r.Context()),
	})
	httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// HandleListConversions 处理 GET /api/v1/workspaces/{wid}/conversions。
func (s *Service) HandleListConversions(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err := uuid.Parse(chi.URLParam(r, "wid"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if _, _, _, _, err := s.lookupMembership(r.Context(), wid, p.UserID); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	limit := 50
	if rawLim := strings.TrimSpace(r.URL.Query().Get("limit")); rawLim != "" {
		n, convErr := strconv.Atoi(rawLim)
		if convErr != nil || n < 1 || n > 100 {
			httpapi.WriteBadRequest(w, r, "limit 需为 1–100 之间的整数。", nil)
			return
		}
		limit = n
	}
	var afterID *uuid.UUID
	if rawCur := strings.TrimSpace(r.URL.Query().Get("cursor")); rawCur != "" {
		dec, dErr := base64.RawURLEncoding.DecodeString(rawCur)
		if dErr != nil {
			httpapi.WriteBadRequest(w, r, "分页游标无效。", nil)
			return
		}
		uid, pErr := uuid.Parse(string(dec))
		if pErr != nil {
			httpapi.WriteBadRequest(w, r, "分页游标无效。", nil)
			return
		}
		afterID = &uid
	}
	args := []any{wid}
	clauses := []string{"workspace_id = $1", "revoked_at IS NULL"}
	idx := 2
	if rawRes := strings.TrimSpace(r.URL.Query().Get("resource_id")); rawRes != "" {
		uid, pErr := uuid.Parse(rawRes)
		if pErr != nil {
			httpapi.WriteBadRequest(w, r, "resource_id 格式无效。", nil)
			return
		}
		clauses = append(clauses, "resource_id = $"+strconv.Itoa(idx))
		args = append(args, uid)
		idx++
	}
	if afterID != nil {
		clauses = append(clauses, "id < $"+strconv.Itoa(idx))
		args = append(args, *afterID)
		idx++
	}
	args = append(args, limit+1)
	sqlStr := `SELECT id, workspace_id, resource_id, click_id, external_event_id,
		       event_name, value_minor, currency, route_kind, variant, rule_version,
		       metadata, occurred_at, created_at
		FROM conversion_events
		WHERE ` + strings.Join(clauses, " AND ") + `
		ORDER BY id DESC
		LIMIT $` + strconv.Itoa(idx)

	rows, err := s.Pool.Query(r.Context(), sqlStr, args...)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()

	items := make([]ConversionEventDTO, 0)
	for rows.Next() {
		var (
			dto   ConversionEventDTO
			evID  uuid.UUID
			wsID  uuid.UUID
			resID *uuid.UUID
			clkID *uuid.UUID
			metaB []byte
			occAt time.Time
			crtAt time.Time
		)
		if err := rows.Scan(&evID, &wsID, &resID, &clkID, &dto.ExternalEventID,
			&dto.EventName, &dto.ValueMinor, &dto.Currency, &dto.RouteKind, &dto.Variant, &dto.RuleVersion,
			&metaB, &occAt, &crtAt); err != nil {
			httpapi.WriteInternal(w, r)
			return
		}
		dto.ID = evID.String()
		dto.WorkspaceID = wsID.String()
		dto.Currency = strings.TrimSpace(dto.Currency)
		if resID != nil {
			v := resID.String()
			dto.ResourceID = &v
		}
		if clkID != nil {
			v := clkID.String()
			dto.ClickID = &v
		}
		if len(metaB) > 0 {
			_ = json.Unmarshal(metaB, &dto.Metadata)
		}
		dto.OccurredAt = occAt.UTC().Format(time.RFC3339)
		dto.CreatedAt = crtAt.UTC().Format(time.RFC3339)
		items = append(items, dto)
	}
	if err := rows.Err(); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	var nextCursor any
	if len(items) > limit {
		items = items[:limit]
		nextCursor = base64.RawURLEncoding.EncodeToString([]byte(items[len(items)-1].ID))
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"items":       items,
		"next_cursor": nextCursor,
	})
}

// HandleConversionSummary 处理 GET /api/v1/workspaces/{wid}/conversions/summary。
func (s *Service) HandleConversionSummary(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err := uuid.Parse(chi.URLParam(r, "wid"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if _, _, _, _, err := s.lookupMembership(r.Context(), wid, p.UserID); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	q := r.URL.Query()
	var fromT, toT *time.Time
	if rawFrom := strings.TrimSpace(q.Get("from")); rawFrom != "" {
		t, pErr := time.Parse(time.RFC3339, rawFrom)
		if pErr != nil {
			httpapi.WriteBadRequest(w, r, "from 时间格式无效，请使用 RFC 3339。", nil)
			return
		}
		tu := t.UTC()
		fromT = &tu
	}
	if rawTo := strings.TrimSpace(q.Get("to")); rawTo != "" {
		t, pErr := time.Parse(time.RFC3339, rawTo)
		if pErr != nil {
			httpapi.WriteBadRequest(w, r, "to 时间格式无效，请使用 RFC 3339。", nil)
			return
		}
		tu := t.UTC()
		toT = &tu
	}
	var resID *uuid.UUID
	if rawRes := strings.TrimSpace(q.Get("resource_id")); rawRes != "" {
		uid, pErr := uuid.Parse(rawRes)
		if pErr != nil {
			httpapi.WriteBadRequest(w, r, "resource_id 格式无效。", nil)
			return
		}
		resID = &uid
	}
	eventName := strings.TrimSpace(q.Get("event_name"))

	summary, err := queryConversionSummary(r.Context(), s.Pool, wid, fromT, toT, resID, eventName)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, summary)
}

func queryConversionSummary(ctx context.Context, pool interface {
	QueryRow(context.Context, string, ...any) pgx.Row
	Query(context.Context, string, ...any) (pgx.Rows, error)
}, wid uuid.UUID, fromT, toT *time.Time, resID *uuid.UUID, eventName string) (ConversionSummaryDTO, error) {
	out := ConversionSummaryDTO{
		ByCurrency: []ConversionCurrencyTotal{},
		ByEvent:    []ConversionEventGroup{},
		ByRoute:    []ConversionRouteGroup{},
	}
	args := []any{wid}
	clauses := []string{"workspace_id = $1", "revoked_at IS NULL"}
	idx := 2
	if fromT != nil {
		clauses = append(clauses, "occurred_at >= $"+strconv.Itoa(idx))
		args = append(args, *fromT)
		idx++
	}
	if toT != nil {
		clauses = append(clauses, "occurred_at < $"+strconv.Itoa(idx))
		args = append(args, *toT)
		idx++
	}
	if resID != nil {
		clauses = append(clauses, "resource_id = $"+strconv.Itoa(idx))
		args = append(args, *resID)
		idx++
	}
	if eventName != "" {
		clauses = append(clauses, "event_name = $"+strconv.Itoa(idx))
		args = append(args, eventName)
		idx++
	}
	where := strings.Join(clauses, " AND ")

	if err := pool.QueryRow(ctx, `
		SELECT COUNT(*), COUNT(DISTINCT click_id)
		FROM conversion_events
		WHERE `+where, args...).Scan(&out.TotalCount, &out.UniqueClicks); err != nil {
		return out, err
	}
	if out.TotalCount == 0 {
		return out, nil
	}
	out.HasData = true

	curRows, err := pool.Query(ctx, `
		SELECT trim(currency), COALESCE(SUM(value_minor), 0), COUNT(*)
		FROM conversion_events
		WHERE `+where+`
		GROUP BY trim(currency)
		ORDER BY COUNT(*) DESC, trim(currency) ASC
	`, args...)
	if err != nil {
		return out, err
	}
	defer curRows.Close()
	for curRows.Next() {
		var c ConversionCurrencyTotal
		if err := curRows.Scan(&c.Currency, &c.ValueMinor, &c.Count); err == nil {
			out.ByCurrency = append(out.ByCurrency, c)
		}
	}

	evRows, err := pool.Query(ctx, `
		SELECT event_name, COUNT(*)
		FROM conversion_events
		WHERE `+where+`
		GROUP BY event_name
		ORDER BY COUNT(*) DESC, event_name ASC
		LIMIT 30
	`, args...)
	if err != nil {
		return out, err
	}
	defer evRows.Close()
	for evRows.Next() {
		var g ConversionEventGroup
		if err := evRows.Scan(&g.EventName, &g.Count); err == nil {
			out.ByEvent = append(out.ByEvent, g)
		}
	}

	rtRows, err := pool.Query(ctx, `
		SELECT route_kind, variant, COUNT(*)
		FROM conversion_events
		WHERE `+where+`
		GROUP BY route_kind, variant
		ORDER BY COUNT(*) DESC
	`, args...)
	if err != nil {
		return out, err
	}
	defer rtRows.Close()
	var otherCount int64
	for rtRows.Next() {
		var rk, va string
		var cnt int64
		if err := rtRows.Scan(&rk, &va, &cnt); err != nil {
			continue
		}
		if cnt < MinConversionSampleThreshold {
			otherCount += cnt
			out.LowSampleMerged = true
			continue
		}
		label := formatRouteBranchLabel(rk, va)
		out.ByRoute = append(out.ByRoute, ConversionRouteGroup{
			RouteKind: rk,
			Variant:   va,
			Label:     label,
			Count:     cnt,
		})
	}
	if otherCount > 0 {
		out.ByRoute = append(out.ByRoute, ConversionRouteGroup{
			RouteKind: "other",
			Variant:   "",
			Label:     "其他",
			Count:     otherCount,
		})
	}
	sort.Slice(out.ByRoute, func(i, j int) bool {
		if out.ByRoute[i].Count != out.ByRoute[j].Count {
			return out.ByRoute[i].Count > out.ByRoute[j].Count
		}
		return out.ByRoute[i].Label < out.ByRoute[j].Label
	})
	return out, nil
}

func formatRouteBranchLabel(kind, variant string) string {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "device":
		return "设备分流"
	case "geo":
		return "地域分流"
	case "ab":
		if strings.TrimSpace(variant) != "" {
			return "A/B 分支 · " + strings.TrimSpace(variant)
		}
		return "A/B 分流"
	case "default":
		return "默认地址"
	case "other":
		return "其他"
	case "":
		return "未归因分支"
	default:
		return kind
	}
}
