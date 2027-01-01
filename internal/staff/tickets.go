package staff

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/audit"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/jsonx"
	"github.com/linketic/linketic/internal/platform/logx"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/platform/tx"
)

var validTicketCategories = map[string]bool{
	"support":  true,
	"approval": true,
	"abuse":    true,
	"billing":  true,
	"domain":   true,
	"ops":      true,
}

var validCustomerTicketCategories = map[string]bool{
	"support": true,
	"billing": true,
	"domain":  true,
	"abuse":   true,
	"ops":     true,
}

var validTicketPriorities = map[string]bool{
	"low":    true,
	"normal": true,
	"high":   true,
	"urgent": true,
}

var validTicketStatuses = map[string]bool{
	"open":             true,
	"in_progress":      true,
	"pending_approval": true,
	"approved":         true,
	"rejected":         true,
	"resolved":         true,
	"closed":           true,
}

func ticketRoleAllowedForCategory(role, category string) bool {
	if role == "super_admin" {
		return true
	}
	switch category {
	case "billing":
		return role == "finance" || role == "ops"
	case "abuse":
		return role == "review" || role == "security"
	case "domain", "ops", "approval":
		return role == "ops" || role == "security"
	case "support":
		return role == "ops" || role == "review" || role == "security"
	default:
		return role == "ops"
	}
}

func ticketStatusLabelZH(st string) string {
	switch st {
	case "open":
		return "待受理"
	case "in_progress":
		return "处理中"
	case "pending_approval":
		return "待审批"
	case "approved":
		return "已批准"
	case "rejected":
		return "已驳回"
	case "resolved":
		return "已解决"
	case "closed":
		return "已关闭"
	default:
		return st
	}
}

func generateTicketNo(tid uuid.UUID) string {
	now := time.Now().UTC()
	hexID := strings.ToUpper(strings.ReplaceAll(tid.String(), "-", ""))
	suffix := hexID[len(hexID)-6:]
	return fmt.Sprintf("LK-%s-%s", now.Format("20060102"), suffix)
}

func truncateRunes(s string, max int) string {
	r := []rune(strings.TrimSpace(s))
	if len(r) <= max {
		return string(r)
	}
	return string(r[:max]) + "…"
}

func (s *Service) checkUserRateLimit(w http.ResponseWriter, r *http.Request, bucket, subject string, limit int64, window time.Duration) bool {
	if limit <= 0 || window <= 0 {
		return true
	}
	if s.Redis == nil {
		if !s.Config.IsDevOrTest() {
			httpx.WriteProblem(w, r, http.StatusServiceUnavailable, "rate_limit_unavailable", "安全校验暂不可用", "限流服务暂时不可用，请稍后重试。", nil)
			return false
		}
		return true
	}
	now := time.Now().UTC()
	winSec := int64(window.Seconds())
	slot := now.Unix() / winSec
	key := fmt.Sprintf("lk:rl:ticket:%s:%s:%d", bucket, crypto.SHA256Hex([]byte(subject))[:24], slot)
	cnt, err := s.Redis.Incr(r.Context(), key).Result()
	if err != nil {
		httpx.WriteProblem(w, r, http.StatusServiceUnavailable, "rate_limit_unavailable", "安全校验暂不可用", "限流服务暂时不可用，请稍后重试。", nil)
		return false
	}
	if cnt == 1 {
		_ = s.Redis.Expire(r.Context(), key, window+10*time.Second).Err()
	}
	if cnt > limit {
		retry := winSec - (now.Unix() % winSec)
		if retry < 1 {
			retry = 1
		}
		w.Header().Set("Retry-After", fmt.Sprintf("%d", retry))
		httpx.WriteProblem(w, r, http.StatusTooManyRequests, "rate_limited", "操作过于频繁", "请求次数已超过安全限制，请稍后再试。", nil)
		return false
	}
	return true
}

// enqueueUserTicketMail 在事务内查询客户主邮箱并投递工单事务邮件（收件人加密存储）。
func (s *Service) enqueueUserTicketMail(ctx context.Context, pgtx pgx.Tx, userID uuid.UUID, templateKey, businessKey, actionURL string, vars map[string]string) error {
	if s.Cipher == nil {
		return nil
	}
	var emailAddr, emailKey string
	err := pgtx.QueryRow(ctx, `
		SELECT address, email_key
		FROM user_emails
		WHERE user_id = $1 AND retired_at IS NULL
		ORDER BY is_primary DESC, verified_at DESC NULLS LAST
		LIMIT 1
	`, userID).Scan(&emailAddr, &emailKey)
	if err != nil {
		// 无可用邮箱时静默跳过，避免阻断工单主流程
		return nil
	}
	mailID := id.NewV7()
	aad := "mail:" + mailID.String()
	recCipher, err := s.Cipher.Encrypt([]byte(strings.TrimSpace(emailAddr)), []byte(aad))
	if err != nil {
		return err
	}
	_, err = outbox.Enqueue(ctx, pgtx, outbox.Event{
		Topic:       "mail.send",
		BusinessKey: businessKey,
		Payload: map[string]any{
			"template_key":     templateKey,
			"mail_id":          mailID.String(),
			"recipient_cipher": base64.StdEncoding.EncodeToString(recCipher),
			"recipient_digest": base64.StdEncoding.EncodeToString(crypto.SHA256Bytes([]byte(emailKey))),
			"aad":              aad,
			"action_url":       actionURL,
			"vars":             vars,
		},
	})
	return err
}

func (s *Service) ticketActionURL(ticketID uuid.UUID) string {
	base := strings.TrimRight(strings.TrimSpace(s.Config.AppOrigin), "/")
	if base == "" {
		base = "http://127.0.0.1:5173"
	}
	return base + "/tickets/" + ticketID.String()
}

type ticketRecord struct {
	ID                 uuid.UUID
	TicketNo           string
	WorkspaceID        *uuid.UUID
	UserID             *uuid.UUID
	Category           string
	Priority           string
	Status             string
	Title              string
	Description        string
	RelatedKind        *string
	RelatedID          *uuid.UUID
	CreatedByKind      string
	CreatedByID        uuid.UUID
	CreatedIP          string
	AssignedStaffID    *uuid.UUID
	AssignedLabel      string
	SubmittedByStaffID *uuid.UUID
	SubmittedLabel     string
	ApprovedByStaffID  *uuid.UUID
	ApprovedLabel      string
	DecisionNote       *string
	Version            int64
	CreatedAt          time.Time
	UpdatedAt          time.Time
	ClosedAt           *time.Time
	UserLabel          string
	WorkspaceName      string
}

func (t ticketRecord) toCustomerDTO() map[string]any {
	dto := map[string]any{
		"id":          t.ID.String(),
		"ticket_no":   t.TicketNo,
		"category":    t.Category,
		"priority":    t.Priority,
		"status":      t.Status,
		"title":       t.Title,
		"description": t.Description,
		"created_ip":  t.CreatedIP,
		"version":     t.Version,
		"created_at":  t.CreatedAt.UTC().Format(time.RFC3339),
		"updated_at":  t.UpdatedAt.UTC().Format(time.RFC3339),
	}
	if t.WorkspaceID != nil {
		dto["workspace_id"] = t.WorkspaceID.String()
		if t.WorkspaceName != "" {
			dto["workspace_name"] = t.WorkspaceName
		}
	}
	if t.ClosedAt != nil {
		dto["closed_at"] = t.ClosedAt.UTC().Format(time.RFC3339)
	}
	return dto
}

func (t ticketRecord) toStaffDTO() map[string]any {
	dto := map[string]any{
		"id":              t.ID.String(),
		"ticket_no":       t.TicketNo,
		"category":        t.Category,
		"priority":        t.Priority,
		"status":          t.Status,
		"title":           t.Title,
		"description":     t.Description,
		"created_by_kind": t.CreatedByKind,
		"created_by_id":   t.CreatedByID.String(),
		"created_ip":      t.CreatedIP,
		"version":         t.Version,
		"created_at":      t.CreatedAt.UTC().Format(time.RFC3339),
		"updated_at":      t.UpdatedAt.UTC().Format(time.RFC3339),
	}
	if t.WorkspaceID != nil {
		dto["workspace_id"] = t.WorkspaceID.String()
		dto["workspace_name"] = t.WorkspaceName
	}
	if t.UserID != nil {
		dto["user_id"] = t.UserID.String()
		dto["user_label"] = t.UserLabel
	}
	if t.RelatedKind != nil {
		dto["related_kind"] = *t.RelatedKind
	}
	if t.RelatedID != nil {
		dto["related_id"] = t.RelatedID.String()
	}
	if t.AssignedStaffID != nil {
		dto["assigned_staff_id"] = t.AssignedStaffID.String()
		dto["assigned_staff_label"] = t.AssignedLabel
	}
	if t.SubmittedByStaffID != nil {
		dto["submitted_by_staff_id"] = t.SubmittedByStaffID.String()
		dto["submitted_by_label"] = t.SubmittedLabel
	}
	if t.ApprovedByStaffID != nil {
		dto["approved_by_staff_id"] = t.ApprovedByStaffID.String()
		dto["approved_by_label"] = t.ApprovedLabel
	}
	if t.DecisionNote != nil {
		dto["decision_note"] = *t.DecisionNote
	}
	if t.ClosedAt != nil {
		dto["closed_at"] = t.ClosedAt.UTC().Format(time.RFC3339)
	}
	return dto
}

func scanTicketRow(rows interface{ Scan(...any) error }) (ticketRecord, error) {
	var t ticketRecord
	err := rows.Scan(
		&t.ID, &t.TicketNo, &t.WorkspaceID, &t.UserID,
		&t.Category, &t.Priority, &t.Status, &t.Title, &t.Description,
		&t.RelatedKind, &t.RelatedID, &t.CreatedByKind, &t.CreatedByID, &t.CreatedIP,
		&t.AssignedStaffID, &t.AssignedLabel, &t.SubmittedByStaffID, &t.SubmittedLabel,
		&t.ApprovedByStaffID, &t.ApprovedLabel, &t.DecisionNote,
		&t.Version, &t.CreatedAt, &t.UpdatedAt, &t.ClosedAt,
		&t.UserLabel, &t.WorkspaceName,
	)
	return t, err
}

const ticketSelectSQL = `
	SELECT t.id, t.ticket_no, t.workspace_id, t.user_id,
	       t.category, t.priority, t.status, t.title, t.description,
	       t.related_kind, t.related_id, t.created_by_kind, t.created_by_id, t.created_ip,
	       t.assigned_staff_id, COALESCE(NULLIF(sa.display_name, ''), sa.sso_subject, ''),
	       t.submitted_by_staff_id, COALESCE(NULLIF(ss.display_name, ''), ss.sso_subject, ''),
	       t.approved_by_staff_id, COALESCE(NULLIF(sp.display_name, ''), sp.sso_subject, ''),
	       t.decision_note,
	       t.version, t.created_at, t.updated_at, t.closed_at,
	       COALESCE(u.display_name, ''), COALESCE(w.name, '')
	FROM tickets t
	LEFT JOIN staff sa ON sa.id = t.assigned_staff_id
	LEFT JOIN staff ss ON ss.id = t.submitted_by_staff_id
	LEFT JOIN staff sp ON sp.id = t.approved_by_staff_id
	LEFT JOIN users u ON u.id = t.user_id
	LEFT JOIN workspaces w ON w.id = t.workspace_id
`

func (s *Service) listTicketComments(ctx context.Context, ticketID uuid.UUID, includeInternal bool) ([]map[string]any, error) {
	q := `
		SELECT id, author_kind, author_id, author_label, event_type, internal, body, meta, created_at
		FROM ticket_comments
		WHERE ticket_id = $1
	`
	if !includeInternal {
		q += ` AND internal = false`
	}
	q += ` ORDER BY created_at ASC, id ASC`

	rows, err := s.Pool.Query(ctx, q, ticketID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	comments := make([]map[string]any, 0)
	for rows.Next() {
		var cid uuid.UUID
		var authorID *uuid.UUID
		var authorKind, authorLabel, eventType, body string
		var internal bool
		var metaBytes []byte
		var ts time.Time
		if rows.Scan(&cid, &authorKind, &authorID, &authorLabel, &eventType, &internal, &body, &metaBytes, &ts) == nil {
			item := map[string]any{
				"id":           cid.String(),
				"author_kind":  authorKind,
				"author_label": authorLabel,
				"event_type":   eventType,
				"internal":     internal,
				"body":         body,
				"created_at":   ts.UTC().Format(time.RFC3339),
			}
			if authorID != nil && (includeInternal || authorKind != "staff") {
				item["author_id"] = authorID.String()
			}
			if includeInternal && len(metaBytes) > 0 {
				var meta map[string]any
				if json.Unmarshal(metaBytes, &meta) == nil && len(meta) > 0 {
					item["meta"] = meta
				}
			}
			comments = append(comments, item)
		}
	}
	return comments, nil
}

func insertTicketComment(ctx context.Context, pgtx pgx.Tx, ticketID uuid.UUID, authorKind string, authorID *uuid.UUID, authorLabel, eventType string, internal bool, body string, meta map[string]any) (map[string]any, error) {
	cid := id.NewV7()
	var metaBytes []byte
	if len(meta) > 0 {
		metaBytes, _ = json.Marshal(meta)
	} else {
		metaBytes = []byte("{}")
	}
	var ts time.Time
	if err := pgtx.QueryRow(ctx, `
		INSERT INTO ticket_comments (id, ticket_id, author_kind, author_id, author_label, event_type, internal, body, meta)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
		RETURNING created_at
	`, cid, ticketID, authorKind, authorID, authorLabel, eventType, internal, body, metaBytes).Scan(&ts); err != nil {
		return nil, err
	}
	item := map[string]any{
		"id":           cid.String(),
		"author_kind":  authorKind,
		"author_label": authorLabel,
		"event_type":   eventType,
		"internal":     internal,
		"body":         body,
		"created_at":   ts.UTC().Format(time.RFC3339),
	}
	if authorID != nil {
		item["author_id"] = authorID.String()
	}
	if len(meta) > 0 {
		item["meta"] = meta
	}
	return item, nil
}

// =========================================================================
// 客户侧工单接口（18080，需登录会话）
// =========================================================================

// CreateCustomerTicketInput 为客户提交工单入参（严禁信任请求体中的任何 IP 字段）。
type CreateCustomerTicketInput struct {
	Category    string  `json:"category"`
	Priority    string  `json:"priority,omitempty"`
	Title       string  `json:"title"`
	Description string  `json:"description"`
	WorkspaceID *string `json:"workspace_id,omitempty"`
}

func ticketPriorityRank(prio string) int {
	switch prio {
	case "urgent":
		return 0
	case "high":
		return 1
	case "normal":
		return 2
	default:
		return 3
	}
}

type ticketPriorityCursor struct {
	P  int       `json:"p"`
	T  time.Time `json:"t"`
	ID string    `json:"id"`
}

func encodeTicketPriorityCursor(prio string, t time.Time, tid uuid.UUID) string {
	b, _ := json.Marshal(ticketPriorityCursor{P: ticketPriorityRank(prio), T: t.UTC(), ID: tid.String()})
	return base64.RawURLEncoding.EncodeToString(b)
}

func decodeTicketPriorityCursor(raw string) (int, time.Time, uuid.UUID, bool) {
	b, err := base64.RawURLEncoding.DecodeString(strings.TrimSpace(raw))
	if err != nil {
		return 0, time.Time{}, uuid.Nil, false
	}
	var c ticketPriorityCursor
	if err := json.Unmarshal(b, &c); err != nil || c.T.IsZero() {
		return 0, time.Time{}, uuid.Nil, false
	}
	tid, err := uuid.Parse(strings.TrimSpace(c.ID))
	if err != nil {
		return 0, time.Time{}, uuid.Nil, false
	}
	return c.P, c.T.UTC(), tid, true
}

// HandleListCustomerTickets 处理 GET /api/v1/tickets（支持 cursor 游标分页）。
func (s *Service) HandleListCustomerTickets(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	limit := parsePageLimit(r)
	statusFilter := strings.TrimSpace(r.URL.Query().Get("status"))
	categoryFilter := strings.TrimSpace(r.URL.Query().Get("category"))

	args := []any{p.UserID}
	clauses := []string{"t.user_id = $1"}
	if statusFilter != "" && validTicketStatuses[statusFilter] {
		args = append(args, statusFilter)
		clauses = append(clauses, fmt.Sprintf("t.status = $%d", len(args)))
	}
	if categoryFilter != "" && validCustomerTicketCategories[categoryFilter] {
		args = append(args, categoryFilter)
		clauses = append(clauses, fmt.Sprintf("t.category = $%d", len(args)))
	}
	if curStr := strings.TrimSpace(r.URL.Query().Get("cursor")); curStr != "" {
		ct, cid, ok := decodeTimeIDCursor(curStr)
		if !ok {
			httpapi.WriteBadRequest(w, r, "分页游标（cursor）无效。", map[string]string{"cursor": "格式无效"})
			return
		}
		args = append(args, ct, cid)
		clauses = append(clauses, fmt.Sprintf("(t.updated_at, t.id) < ($%d, $%d)", len(args)-1, len(args)))
	}
	args = append(args, limit+1)
	q := ticketSelectSQL + " WHERE " + strings.Join(clauses, " AND ") +
		fmt.Sprintf(" ORDER BY t.updated_at DESC, t.id DESC LIMIT $%d", len(args))

	rows, err := s.Pool.Query(r.Context(), q, args...)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()

	list := make([]ticketRecord, 0)
	for rows.Next() {
		if rec, err := scanTicketRow(rows); err == nil {
			list = append(list, rec)
		}
	}
	var nextCursor any
	if len(list) > limit {
		list = list[:limit]
		last := list[len(list)-1]
		nextCursor = encodeTimeIDCursor(last.UpdatedAt, last.ID)
	}
	items := make([]map[string]any, 0, len(list))
	for _, rec := range list {
		items = append(items, rec.toCustomerDTO())
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"items":       items,
		"next_cursor": nextCursor,
		"client_ip":   httpapi.ClientIP(r),
	})
}

// HandleCreateCustomerTicket 处理 POST /api/v1/tickets。
func (s *Service) HandleCreateCustomerTicket(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	clientIP := httpapi.ClientIP(r)
	var rateLimit int64 = 15
	var defaultPriority = "normal"
	var defaultStaffID *uuid.UUID
	notifyCreated := true
	if s.Settings != nil {
		ops, _, _ := s.Settings.LoadOperations(r.Context())
		if !ops.TicketsEnabled {
			httpapi.WriteForbidden(w, r, "tickets_disabled", "工单提交已暂停", "管理员当前已暂停提交新工单，如需紧急协助请通过官方联系邮箱联系我们。")
			return
		}
		if ops.TicketsRateLimitPer10m > 0 {
			rateLimit = int64(ops.TicketsRateLimitPer10m)
		}
		if validTicketPriorities[ops.TicketsDefaultPriority] {
			defaultPriority = ops.TicketsDefaultPriority
		}
		if ops.TicketsDefaultStaffID != "" {
			if parsed, err := uuid.Parse(ops.TicketsDefaultStaffID); err == nil {
				var active bool
				if err := s.Pool.QueryRow(r.Context(), `SELECT active FROM staff WHERE id = $1`, parsed).Scan(&active); err == nil && active {
					defaultStaffID = &parsed
				}
			}
		}
		notifyCreated = ops.TicketsNotifyCreated
	}
	if !s.checkUserRateLimit(w, r, "create", p.UserID.String(), rateLimit, 10*time.Minute) {
		return
	}
	var input CreateCustomerTicketInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "工单参数格式无效："+err.Error(), nil)
		return
	}
	cat := strings.TrimSpace(input.Category)
	if !validCustomerTicketCategories[cat] {
		httpapi.WriteBadRequest(w, r, "请选择有效的工单分类（support/billing/domain/abuse/ops）。", map[string]string{"category": "分类无效"})
		return
	}
	prio := strings.TrimSpace(input.Priority)
	if prio == "" {
		prio = defaultPriority
	}
	if !validTicketPriorities[prio] {
		httpapi.WriteBadRequest(w, r, "请选择有效的优先级（low/normal/high/urgent）。", map[string]string{"priority": "优先级无效"})
		return
	}
	title := strings.TrimSpace(input.Title)
	titleLen := utf8.RuneCountInString(title)
	if titleLen < 2 || titleLen > 120 {
		httpapi.WriteBadRequest(w, r, "工单标题长度需在 2–120 个字符之间。", map[string]string{"title": "需为 2–120 字"})
		return
	}
	desc := strings.TrimSpace(input.Description)
	descLen := utf8.RuneCountInString(desc)
	if descLen < 5 || descLen > 4000 {
		httpapi.WriteBadRequest(w, r, "工单描述长度需在 5–4000 个字符之间。", map[string]string{"description": "需为 5–4000 字"})
		return
	}

	var wsID *uuid.UUID
	if input.WorkspaceID != nil && strings.TrimSpace(*input.WorkspaceID) != "" {
		parsed, err := uuid.Parse(strings.TrimSpace(*input.WorkspaceID))
		if err != nil {
			httpapi.WriteBadRequest(w, r, "工作空间编号无效。", map[string]string{"workspace_id": "格式无效"})
			return
		}
		var isMember bool
		_ = s.Pool.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM members WHERE workspace_id = $1 AND user_id = $2)`, parsed, p.UserID).Scan(&isMember)
		if !isMember {
			httpapi.WriteForbidden(w, r, "forbidden", "无权关联该工作空间", "你不是所选工作空间的成员。")
			return
		}
		wsID = &parsed
	}

	tid := id.NewV7()
	ticketNo := generateTicketNo(tid)
	reqID := logx.RequestIDFromContext(r.Context())
	if reqID == "" {
		reqID = id.NewV7().String()
	}

	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO tickets (
				id, ticket_no, workspace_id, user_id, category, priority, status,
				title, description, created_by_kind, created_by_id, created_ip, assigned_staff_id
			) VALUES ($1, $2, $3, $4, $5, $6, 'open', $7, $8, 'user', $4, $9, $10)
		`, tid, ticketNo, wsID, p.UserID, cat, prio, title, desc, clientIP, defaultStaffID); err != nil {
			return err
		}
		if _, err := insertTicketComment(
			r.Context(), pgtx, tid, "system", nil, "系统", "status_change", false,
			"工单已创建并提交至支持团队处理。", map[string]any{"to_status": "open", "created_ip": clientIP},
		); err != nil {
			return err
		}
		if notifyCreated {
			if err := s.enqueueUserTicketMail(
				r.Context(), pgtx, p.UserID, "ticket_created",
				"ticket_created:"+tid.String(), s.ticketActionURL(tid),
				map[string]string{
					"ticket_no":  ticketNo,
					"title":      title,
					"created_ip": nonEmptyStr(clientIP, "未识别"),
				},
			); err != nil {
				return err
			}
		}
		_, err := audit.Record(r.Context(), pgtx, audit.Entry{
			WorkspaceID: wsID, ActorKind: "user", ActorID: &p.UserID,
			Event: "ticket.created", ObjectKind: "ticket", ObjectID: &tid,
			RequestID: reqID,
			Facts:     map[string]any{"ticket_no": ticketNo, "category": cat, "priority": prio, "created_ip": clientIP},
		})
		return err
	})
	if txErr != nil {
		httpapi.WriteInternal(w, r)
		return
	}

	rec, err := scanTicketRow(s.Pool.QueryRow(r.Context(), ticketSelectSQL+` WHERE t.id = $1`, tid))
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	dto := rec.toCustomerDTO()
	if comments, err := s.listTicketComments(r.Context(), tid, false); err == nil {
		dto["comments"] = comments
	}
	httpx.WriteJSON(w, http.StatusCreated, dto)
}

// HandleGetCustomerTicket 处理 GET /api/v1/tickets/{id}（严禁 IDOR 与内部备注泄露）。
func (s *Service) HandleGetCustomerTicket(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	tid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	rec, err := scanTicketRow(s.Pool.QueryRow(r.Context(), ticketSelectSQL+` WHERE t.id = $1 AND t.user_id = $2`, tid, p.UserID))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	comments, err := s.listTicketComments(r.Context(), tid, false)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	dto := rec.toCustomerDTO()
	dto["comments"] = comments
	httpx.WriteJSON(w, http.StatusOK, dto)
}

// CustomerTicketCommentInput 为客户追加公开回复入参。
type CustomerTicketCommentInput struct {
	Body string `json:"body"`
}

// HandleCustomerTicketComment 处理 POST /api/v1/tickets/{id}/comments。
func (s *Service) HandleCustomerTicketComment(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	if !s.checkUserRateLimit(w, r, "comment", p.UserID.String(), 30, 10*time.Minute) {
		return
	}
	tid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var input CustomerTicketCommentInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "回复内容格式无效。", nil)
		return
	}
	body := strings.TrimSpace(input.Body)
	bodyLen := utf8.RuneCountInString(body)
	if bodyLen < 1 || bodyLen > 4000 {
		httpapi.WriteBadRequest(w, r, "回复内容长度需在 1–4000 个字符之间。", map[string]string{"body": "需为 1–4000 字"})
		return
	}

	errClosed := errors.New("ticket_closed")
	var comment map[string]any
	var newStatus string
	var userLabel string
	_ = s.Pool.QueryRow(r.Context(), `SELECT display_name FROM users WHERE id = $1`, p.UserID).Scan(&userLabel)
	if strings.TrimSpace(userLabel) == "" {
		userLabel = "客户"
	}

	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		var curStatus string
		var wsID *uuid.UUID
		if err := pgtx.QueryRow(r.Context(), `
			SELECT status, workspace_id FROM tickets WHERE id = $1 AND user_id = $2 FOR UPDATE
		`, tid, p.UserID).Scan(&curStatus, &wsID); err != nil {
			return err
		}
		if curStatus == "closed" {
			return errClosed
		}
		newStatus = curStatus
		var err error
		comment, err = insertTicketComment(r.Context(), pgtx, tid, "user", &p.UserID, userLabel, "comment", false, body, nil)
		if err != nil {
			return err
		}
		if curStatus == "resolved" {
			newStatus = "open"
			if _, err := insertTicketComment(r.Context(), pgtx, tid, "system", nil, "系统", "status_change", false, "客户补充回复，工单已自动重新打开。", map[string]any{"from_status": curStatus, "to_status": newStatus}); err != nil {
				return err
			}
		}
		if _, err := pgtx.Exec(r.Context(), `
			UPDATE tickets
			SET status = $2,
			    waiting_customer_since = NULL,
			    reply_reminder_sent_at = NULL,
			    version = version + 1,
			    updated_at = now()
			WHERE id = $1
		`, tid, newStatus); err != nil {
			return err
		}
		_, err = audit.Record(r.Context(), pgtx, audit.Entry{
			WorkspaceID: wsID, ActorKind: "user", ActorID: &p.UserID,
			Event: "ticket.customer_replied", ObjectKind: "ticket", ObjectID: &tid,
			RequestID: logx.RequestIDFromContext(r.Context()),
			Facts:     map[string]any{"status": newStatus},
		})
		return err
	})
	if txErr != nil {
		if errors.Is(txErr, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		if errors.Is(txErr, errClosed) {
			httpapi.WriteConflict(w, r, "ticket_closed", "工单已关闭", "已关闭的工单无法继续回复，请新建工单。")
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusCreated, map[string]any{
		"comment": comment,
		"status":  newStatus,
	})
}

// =========================================================================
// 员工侧工单流转与内部审批接口（18082，独立员工会话）
// =========================================================================

func staffDisplayLabel(p StaffPrincipal) string {
	if strings.TrimSpace(p.DisplayName) != "" {
		return strings.TrimSpace(p.DisplayName)
	}
	return p.Subject
}

// HandleListStaffTickets 处理 GET /api/v1/staff/tickets。
func (s *Service) HandleListStaffTickets(w http.ResponseWriter, r *http.Request) {
	p, ok := staffFrom(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	limit := parsePageLimit(r)
	qText := strings.TrimSpace(r.URL.Query().Get("q"))
	statusFilter := strings.TrimSpace(r.URL.Query().Get("status"))
	categoryFilter := strings.TrimSpace(r.URL.Query().Get("category"))
	priorityFilter := strings.TrimSpace(r.URL.Query().Get("priority"))
	mineFilter := strings.TrimSpace(r.URL.Query().Get("mine")) == "true" || strings.TrimSpace(r.URL.Query().Get("mine")) == "1"
	pendingApproval := strings.TrimSpace(r.URL.Query().Get("pending_approval")) == "true" || strings.TrimSpace(r.URL.Query().Get("pending_approval")) == "1"

	args := make([]any, 0, 6)
	clauses := []string{"1=1"}
	if statusFilter != "" && validTicketStatuses[statusFilter] {
		args = append(args, statusFilter)
		clauses = append(clauses, fmt.Sprintf("t.status = $%d", len(args)))
	}
	if categoryFilter != "" && validTicketCategories[categoryFilter] {
		args = append(args, categoryFilter)
		clauses = append(clauses, fmt.Sprintf("t.category = $%d", len(args)))
	}
	if priorityFilter != "" && validTicketPriorities[priorityFilter] {
		args = append(args, priorityFilter)
		clauses = append(clauses, fmt.Sprintf("t.priority = $%d", len(args)))
	}
	if mineFilter {
		args = append(args, p.StaffID)
		clauses = append(clauses, fmt.Sprintf("t.assigned_staff_id = $%d", len(args)))
	}
	if pendingApproval {
		clauses = append(clauses, "t.status = 'pending_approval'")
	}
	if qText != "" {
		args = append(args, "%"+qText+"%")
		clauses = append(clauses, fmt.Sprintf("(t.ticket_no ILIKE $%d OR t.title ILIKE $%d OR t.description ILIKE $%d)", len(args), len(args), len(args)))
	}
	if curStr := strings.TrimSpace(r.URL.Query().Get("cursor")); curStr != "" {
		cp, ct, cid, ok := decodeTicketPriorityCursor(curStr)
		if !ok {
			httpapi.WriteBadRequest(w, r, "分页游标（cursor）无效。", map[string]string{"cursor": "格式无效"})
			return
		}
		args = append(args, cp, ct, cid)
		phP, phT, phID := len(args)-2, len(args)-1, len(args)
		clauses = append(clauses, fmt.Sprintf(
			"((CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END) > $%d OR ((CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END) = $%d AND (t.updated_at, t.id) < ($%d, $%d)))",
			phP, phP, phT, phID,
		))
	}
	args = append(args, limit+1)
	sqlText := ticketSelectSQL + " WHERE " + strings.Join(clauses, " AND ") +
		fmt.Sprintf(" ORDER BY CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END ASC, t.updated_at DESC, t.id DESC LIMIT $%d", len(args))

	rows, err := s.Pool.Query(r.Context(), sqlText, args...)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()

	list := make([]ticketRecord, 0)
	for rows.Next() {
		if rec, err := scanTicketRow(rows); err == nil {
			list = append(list, rec)
		}
	}
	var nextCursor any
	if len(list) > limit {
		list = list[:limit]
		last := list[len(list)-1]
		nextCursor = encodeTicketPriorityCursor(last.Priority, last.UpdatedAt, last.ID)
	}
	items := make([]map[string]any, 0, len(list))
	for _, rec := range list {
		items = append(items, rec.toStaffDTO())
	}

	counts := map[string]int{
		"open": 0, "in_progress": 0, "pending_approval": 0,
		"approved": 0, "rejected": 0, "resolved": 0, "closed": 0, "total": 0,
	}
	cRows, err := s.Pool.Query(r.Context(), `SELECT status, COUNT(*) FROM tickets GROUP BY status`)
	if err == nil {
		defer cRows.Close()
		for cRows.Next() {
			var st string
			var cnt int
			if cRows.Scan(&st, &cnt) == nil {
				counts[st] = cnt
				counts["total"] += cnt
			}
		}
	}

	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"items":       items,
		"counts":      counts,
		"next_cursor": nextCursor,
	})
}

// CreateStaffTicketInput 为员工创建内部协同/审批工单入参。
type CreateStaffTicketInput struct {
	Category        string  `json:"category"`
	Priority        string  `json:"priority,omitempty"`
	Title           string  `json:"title"`
	Description     string  `json:"description"`
	RelatedKind     *string `json:"related_kind,omitempty"`
	RelatedID       *string `json:"related_id,omitempty"`
	WorkspaceID     *string `json:"workspace_id,omitempty"`
	AssignedStaffID *string `json:"assigned_staff_id,omitempty"`
	SubmitApproval  bool    `json:"submit_approval,omitempty"`
}

// HandleCreateStaffTicket 处理 POST /api/v1/staff/tickets。
func (s *Service) HandleCreateStaffTicket(w http.ResponseWriter, r *http.Request) {
	p, ok := staffFrom(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	clientIP := httpapi.ClientIP(r)
	var input CreateStaffTicketInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "工单参数格式无效："+err.Error(), nil)
		return
	}
	cat := strings.TrimSpace(input.Category)
	if !validTicketCategories[cat] {
		httpapi.WriteBadRequest(w, r, "请选择有效的工单分类。", nil)
		return
	}
	prio := strings.TrimSpace(input.Priority)
	if prio == "" {
		prio = "normal"
	}
	if !validTicketPriorities[prio] {
		httpapi.WriteBadRequest(w, r, "请选择有效的工单优先级。", nil)
		return
	}
	title := strings.TrimSpace(input.Title)
	if n := utf8.RuneCountInString(title); n < 2 || n > 120 {
		httpapi.WriteBadRequest(w, r, "工单标题长度需在 2–120 个字符之间。", nil)
		return
	}
	desc := strings.TrimSpace(input.Description)
	if n := utf8.RuneCountInString(desc); n < 5 || n > 4000 {
		httpapi.WriteBadRequest(w, r, "工单描述长度需在 5–4000 个字符之间。", nil)
		return
	}
	var relID *uuid.UUID
	if input.RelatedID != nil && strings.TrimSpace(*input.RelatedID) != "" {
		parsed, err := uuid.Parse(strings.TrimSpace(*input.RelatedID))
		if err != nil {
			httpapi.WriteBadRequest(w, r, "关联对象编号无效。", nil)
			return
		}
		relID = &parsed
	}
	var wsID *uuid.UUID
	if input.WorkspaceID != nil && strings.TrimSpace(*input.WorkspaceID) != "" {
		parsed, err := uuid.Parse(strings.TrimSpace(*input.WorkspaceID))
		if err != nil {
			httpapi.WriteBadRequest(w, r, "工作空间编号无效。", nil)
			return
		}
		var wsExists bool
		if err := s.Pool.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM workspaces WHERE id = $1)`, parsed).Scan(&wsExists); err != nil {
			httpapi.WriteInternal(w, r)
			return
		}
		if !wsExists {
			httpapi.WriteBadRequest(w, r, "所选工作空间不存在。", map[string]string{"workspace_id": "不存在"})
			return
		}
		wsID = &parsed
	}
	var assignedID *uuid.UUID
	if input.AssignedStaffID != nil && strings.TrimSpace(*input.AssignedStaffID) != "" {
		parsed, err := uuid.Parse(strings.TrimSpace(*input.AssignedStaffID))
		if err != nil {
			httpapi.WriteBadRequest(w, r, "指派员工编号无效。", nil)
			return
		}
		var staffActive bool
		if err := s.Pool.QueryRow(r.Context(), `SELECT active FROM staff WHERE id = $1`, parsed).Scan(&staffActive); err != nil {
			httpapi.WriteBadRequest(w, r, "指派员工不存在。", map[string]string{"assigned_staff_id": "不存在"})
			return
		}
		if !staffActive {
			httpapi.WriteBadRequest(w, r, "指派员工已停用。", map[string]string{"assigned_staff_id": "已停用"})
			return
		}
		assignedID = &parsed
	}

	initStatus := "open"
	var submittedBy *uuid.UUID
	if input.SubmitApproval {
		initStatus = "pending_approval"
		submittedBy = &p.StaffID
	}

	tid := id.NewV7()
	ticketNo := generateTicketNo(tid)
	label := staffDisplayLabel(p)
	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO tickets (
				id, ticket_no, workspace_id, category, priority, status, title, description,
				related_kind, related_id, created_by_kind, created_by_id, created_ip,
				assigned_staff_id, submitted_by_staff_id
			) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'staff', $11, $12, $13, $14)
		`, tid, ticketNo, wsID, cat, prio, initStatus, title, desc, input.RelatedKind, relID, p.StaffID, clientIP, assignedID, submittedBy); err != nil {
			return err
		}
		evType := "status_change"
		note := "内部协同工单已创建。"
		if input.SubmitApproval {
			evType = "approval"
			note = "内部审批工单已创建并提交审批。"
		}
		if _, err := insertTicketComment(r.Context(), pgtx, tid, "staff", &p.StaffID, label, evType, true, note, map[string]any{"to_status": initStatus}); err != nil {
			return err
		}
		return writeStaffAudit(r.Context(), pgtx, p, "staff.ticket_created", "ticket", &tid, logx.RequestIDFromContext(r.Context()),
			map[string]any{"ticket_no": ticketNo, "category": cat, "status": initStatus, "created_ip": clientIP})
	})
	if txErr != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	rec, err := scanTicketRow(s.Pool.QueryRow(r.Context(), ticketSelectSQL+` WHERE t.id = $1`, tid))
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	dto := rec.toStaffDTO()
	if comments, err := s.listTicketComments(r.Context(), tid, true); err == nil {
		dto["comments"] = comments
	}
	httpx.WriteJSON(w, http.StatusCreated, dto)
}

// HandleGetStaffTicket 处理 GET /api/v1/staff/tickets/{id}（含全部内部备注与启用员工列表）。
func (s *Service) HandleGetStaffTicket(w http.ResponseWriter, r *http.Request) {
	if _, ok := staffFrom(r.Context()); !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	tid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	rec, err := scanTicketRow(s.Pool.QueryRow(r.Context(), ticketSelectSQL+` WHERE t.id = $1`, tid))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	comments, err := s.listTicketComments(r.Context(), tid, true)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	staffOptions := make([]map[string]string, 0)
	sRows, err := s.Pool.Query(r.Context(), `
		SELECT id, role, COALESCE(NULLIF(display_name, ''), sso_subject)
		FROM staff WHERE active = true ORDER BY role ASC, created_at ASC
	`)
	if err == nil {
		defer sRows.Close()
		for sRows.Next() {
			var sid uuid.UUID
			var role, lbl string
			if sRows.Scan(&sid, &role, &lbl) == nil {
				staffOptions = append(staffOptions, map[string]string{"id": sid.String(), "role": role, "label": lbl})
			}
		}
	}
	dto := rec.toStaffDTO()
	dto["comments"] = comments
	dto["staff_options"] = staffOptions
	httpx.WriteJSON(w, http.StatusOK, dto)
}

// PatchStaffTicketInput 为修改工单字段入参。
type PatchStaffTicketInput struct {
	Title       *string `json:"title,omitempty"`
	Description *string `json:"description,omitempty"`
	Category    *string `json:"category,omitempty"`
	Priority    *string `json:"priority,omitempty"`
	Status      *string `json:"status,omitempty"`
}

// HandlePatchStaffTicket 处理 PATCH /api/v1/staff/tickets/{id}。
func (s *Service) HandlePatchStaffTicket(w http.ResponseWriter, r *http.Request) {
	p, ok := staffFrom(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	tid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var input PatchStaffTicketInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "修改参数无效："+err.Error(), nil)
		return
	}
	if p.Role != "super_admin" && (input.Title != nil || input.Category != nil || input.Status != nil) {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "普通员工仅可修改自己负责工单的优先级或描述。")
		return
	}
	if input.Title != nil {
		n := utf8.RuneCountInString(strings.TrimSpace(*input.Title))
		if n < 2 || n > 120 {
			httpapi.WriteBadRequest(w, r, "工单标题长度需在 2–120 个字符之间。", map[string]string{"title": "需为 2–120 字"})
			return
		}
	}
	if input.Description != nil {
		n := utf8.RuneCountInString(strings.TrimSpace(*input.Description))
		if n < 5 || n > 4000 {
			httpapi.WriteBadRequest(w, r, "工单描述长度需在 5–4000 个字符之间。", map[string]string{"description": "需为 5–4000 字"})
			return
		}
	}
	if input.Priority != nil && !validTicketPriorities[strings.TrimSpace(*input.Priority)] {
		httpapi.WriteBadRequest(w, r, "优先级无效。", nil)
		return
	}
	if input.Category != nil && !validTicketCategories[strings.TrimSpace(*input.Category)] {
		httpapi.WriteBadRequest(w, r, "分类无效。", nil)
		return
	}
	if input.Status != nil && !validTicketStatuses[strings.TrimSpace(*input.Status)] {
		httpapi.WriteBadRequest(w, r, "状态无效。", nil)
		return
	}

	errForbidden := errors.New("forbidden_not_assignee")
	errClosed := errors.New("ticket_closed")
	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		var curTitle, curDesc, curCat, curPrio, curStatus string
		var assignedID *uuid.UUID
		if err := pgtx.QueryRow(r.Context(), `
			SELECT title, description, category, priority, status, assigned_staff_id
			FROM tickets WHERE id = $1 FOR UPDATE
		`, tid).Scan(&curTitle, &curDesc, &curCat, &curPrio, &curStatus, &assignedID); err != nil {
			return err
		}
		if p.Role != "super_admin" {
			if curStatus == "closed" {
				return errClosed
			}
			if assignedID == nil || *assignedID != p.StaffID {
				return errForbidden
			}
		}
		if input.Title != nil {
			curTitle = strings.TrimSpace(*input.Title)
		}
		if input.Description != nil {
			curDesc = strings.TrimSpace(*input.Description)
		}
		if input.Category != nil {
			curCat = strings.TrimSpace(*input.Category)
		}
		if input.Priority != nil {
			curPrio = strings.TrimSpace(*input.Priority)
		}
		if input.Status != nil {
			curStatus = strings.TrimSpace(*input.Status)
		}
		if _, err := pgtx.Exec(r.Context(), `
			UPDATE tickets
			SET title = $2, description = $3, category = $4, priority = $5, status = $6,
			    version = version + 1, updated_at = now()
			WHERE id = $1
		`, tid, curTitle, curDesc, curCat, curPrio, curStatus); err != nil {
			return err
		}
		return writeStaffAudit(r.Context(), pgtx, p, "staff.ticket_updated", "ticket", &tid, logx.RequestIDFromContext(r.Context()),
			map[string]any{"status": curStatus, "priority": curPrio, "category": curCat})
	})
	if txErr != nil {
		switch {
		case errors.Is(txErr, pgx.ErrNoRows):
			httpapi.WriteNotFound(w, r)
		case errors.Is(txErr, errForbidden):
			httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "普通员工仅可修改自己负责的工单。")
		case errors.Is(txErr, errClosed):
			httpapi.WriteConflict(w, r, "ticket_closed", "工单已关闭", "已关闭工单不可编辑。")
		default:
			httpapi.WriteInternal(w, r)
		}
		return
	}
	rec, err := scanTicketRow(s.Pool.QueryRow(r.Context(), ticketSelectSQL+` WHERE t.id = $1`, tid))
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, rec.toStaffDTO())
}

// HandleDeleteStaffTicket 处理 DELETE /api/v1/staff/tickets/{id}（仅 super_admin）。
func (s *Service) HandleDeleteStaffTicket(w http.ResponseWriter, r *http.Request) {
	p, ok := staffFrom(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	if p.Role != "super_admin" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅超级管理员可删除工单。")
		return
	}
	tid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		var ticketNo string
		if err := pgtx.QueryRow(r.Context(), `DELETE FROM tickets WHERE id = $1 RETURNING ticket_no`, tid).Scan(&ticketNo); err != nil {
			return err
		}
		return writeStaffAudit(r.Context(), pgtx, p, "staff.ticket_deleted", "ticket", &tid, logx.RequestIDFromContext(r.Context()),
			map[string]any{"ticket_no": ticketNo})
	})
	if txErr != nil {
		if errors.Is(txErr, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// AssignTicketInput 为认领/转派工单入参（staff_id 为空或等于本人表示认领）。
type AssignTicketInput struct {
	StaffID *string `json:"staff_id,omitempty"`
	Note    string  `json:"note,omitempty"`
}

// HandleAssignStaffTicket 处理 POST /api/v1/staff/tickets/{id}/assign。
func (s *Service) HandleAssignStaffTicket(w http.ResponseWriter, r *http.Request) {
	p, ok := staffFrom(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	tid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var input AssignTicketInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "转派参数无效，请核对字段名称与类型。", nil)
		return
	}
	targetID := p.StaffID
	if input.StaffID != nil && strings.TrimSpace(*input.StaffID) != "" {
		parsed, err := uuid.Parse(strings.TrimSpace(*input.StaffID))
		if err != nil {
			httpapi.WriteBadRequest(w, r, "目标员工编号无效。", nil)
			return
		}
		targetID = parsed
	}
	var targetLabel, targetRole string
	var targetActive bool
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT COALESCE(NULLIF(display_name, ''), sso_subject), role, active FROM staff WHERE id = $1
	`, targetID).Scan(&targetLabel, &targetRole, &targetActive); err != nil || !targetActive {
		httpapi.WriteBadRequest(w, r, "目标员工不存在或已停用。", nil)
		return
	}

	errCrossRoleAssign := errors.New("cross_role_assign_forbidden")
	label := staffDisplayLabel(p)
	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		var curAssigned *uuid.UUID
		var curCategory string
		if err := pgtx.QueryRow(r.Context(), `SELECT assigned_staff_id, category FROM tickets WHERE id = $1 FOR UPDATE`, tid).Scan(&curAssigned, &curCategory); err != nil {
			return err
		}
		if p.Role != "super_admin" {
			// 非超管仅允许：认领未指派且符合本岗范围的工单、或由当前负责人转派给同岗/匹配角色同事、或由 ops 协调转派
			isOwner := curAssigned != nil && *curAssigned == p.StaffID
			isSelfClaim := targetID == p.StaffID && curAssigned == nil
			if !isOwner && !isSelfClaim && p.Role != "ops" {
				return errCrossRoleAssign
			}
			if !ticketRoleAllowedForCategory(targetRole, curCategory) {
				return errCrossRoleAssign
			}
		}
		tag, err := pgtx.Exec(r.Context(), `
			UPDATE tickets
			SET assigned_staff_id = $2,
			    status = CASE WHEN status = 'open' THEN 'in_progress' ELSE status END,
			    version = version + 1,
			    updated_at = now()
			WHERE id = $1
		`, tid, targetID)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return pgx.ErrNoRows
		}
		body := fmt.Sprintf("工单已指派给 %s。", targetLabel)
		if n := strings.TrimSpace(input.Note); n != "" {
			body += " 备注：" + n
		}
		if _, err := insertTicketComment(r.Context(), pgtx, tid, "staff", &p.StaffID, label, "assign", true, body, map[string]any{"assigned_staff_id": targetID.String(), "assigned_label": targetLabel}); err != nil {
			return err
		}
		return writeStaffAudit(r.Context(), pgtx, p, "staff.ticket_assigned", "ticket", &tid, logx.RequestIDFromContext(r.Context()),
			map[string]any{"assigned_staff_id": targetID.String()})
	})
	if txErr != nil {
		if errors.Is(txErr, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		if errors.Is(txErr, errCrossRoleAssign) {
			httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅当前负责人、运营协调岗位或超级管理员可执行该工单转派，且目标员工须具备对应岗位权限。")
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	rec, err := scanTicketRow(s.Pool.QueryRow(r.Context(), ticketSelectSQL+` WHERE t.id = $1`, tid))
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, rec.toStaffDTO())
}

// TransitionTicketInput 为工单状态流转与审批入参。
type TransitionTicketInput struct {
	Action string `json:"action"`
	Note   string `json:"note,omitempty"`
}

// HandleTransitionStaffTicket 处理 POST /api/v1/staff/tickets/{id}/transition。
func (s *Service) HandleTransitionStaffTicket(w http.ResponseWriter, r *http.Request) {
	p, ok := staffFrom(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	tid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var input TransitionTicketInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "流转参数无效，请核对字段名称与类型。", nil)
		return
	}
	action := strings.TrimSpace(input.Action)
	note := strings.TrimSpace(input.Note)
	var newStatus string
	var evType = "status_change"
	var internal = true
	switch action {
	case "start":
		newStatus = "in_progress"
	case "submit_approval":
		newStatus = "pending_approval"
		evType = "approval"
	case "approve":
		newStatus = "approved"
		evType = "approval"
	case "reject":
		newStatus = "rejected"
		evType = "approval"
	case "resolve":
		newStatus = "resolved"
		internal = false
	case "close":
		newStatus = "closed"
		internal = false
	case "reopen":
		newStatus = "open"
		internal = false
	default:
		httpapi.WriteBadRequest(w, r, "不支持的工单流转动作（start/submit_approval/approve/reject/resolve/close/reopen）。", nil)
		return
	}

	errSelfApproval := errors.New("self_approval_forbidden")
	errInvalidTransition := errors.New("invalid_transition")
	errTicketForbidden := errors.New("ticket_role_forbidden")
	var invalidTransitionMsg string
	var superAdminOverride bool
	label := staffDisplayLabel(p)

	allowedFrom := map[string]map[string]bool{
		"start":           {"open": true},
		"submit_approval": {"open": true, "in_progress": true, "rejected": true},
		"approve":         {"pending_approval": true},
		"reject":          {"pending_approval": true},
		"resolve":         {"open": true, "in_progress": true, "approved": true, "rejected": true},
		"close":           {"open": true, "in_progress": true, "approved": true, "rejected": true, "resolved": true},
		"reopen":          {"resolved": true, "closed": true, "rejected": true},
	}

	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		var curStatus, curCategory, ticketNo, title, createdByKind string
		var createdByID uuid.UUID
		var userID, submittedBy, assignedStaffID *uuid.UUID
		if err := pgtx.QueryRow(r.Context(), `
			SELECT status, category, ticket_no, title, created_by_kind, created_by_id, user_id, submitted_by_staff_id, assigned_staff_id
			FROM tickets WHERE id = $1 FOR UPDATE
		`, tid).Scan(&curStatus, &curCategory, &ticketNo, &title, &createdByKind, &createdByID, &userID, &submittedBy, &assignedStaffID); err != nil {
			return err
		}

		if !allowedFrom[action][curStatus] {
			invalidTransitionMsg = fmt.Sprintf("当前工单状态为「%s」，不支持执行「%s」操作。", ticketStatusLabelZH(curStatus), action)
			return errInvalidTransition
		}

		// 审批动作优先检查防自批（非超管自批自己提交的审批单返回 409）
		var isSelfSubmit bool
		if action == "approve" || action == "reject" {
			isSelfSubmit = (submittedBy != nil && *submittedBy == p.StaffID) ||
				(createdByKind == "staff" && createdByID == p.StaffID)
			if isSelfSubmit {
				if p.Role != "super_admin" {
					return errSelfApproval
				}
				superAdminOverride = true
			}
		}

		// [P1] 对非超管所有动作均强校验：必须为当前负责人或具备该分类对应的岗位权限
		if p.Role != "super_admin" {
			isAssignee := assignedStaffID != nil && *assignedStaffID == p.StaffID
			if !isAssignee && !ticketRoleAllowedForCategory(p.Role, curCategory) {
				return errTicketForbidden
			}
			if (action == "approve" || action == "reject") && !isSelfSubmit {
				if assignedStaffID != nil && *assignedStaffID != p.StaffID && p.Role != "security" {
					return errTicketForbidden
				}
			}
		}

		var setSubmitted, setApproved bool
		if action == "submit_approval" {
			setSubmitted = true
		}
		if action == "approve" || action == "reject" {
			setApproved = true
		}
		if action == "close" {
			if _, err := pgtx.Exec(r.Context(), `
				UPDATE tickets SET status = $2, decision_note = COALESCE(NULLIF($3, ''), decision_note),
				    waiting_customer_since = NULL,
				    closed_at = now(), version = version + 1, updated_at = now()
				WHERE id = $1
			`, tid, newStatus, note); err != nil {
				return err
			}
		} else {
			startWaitingCustomer := action == "resolve" && userID != nil
			if _, err := pgtx.Exec(r.Context(), `
				UPDATE tickets
				SET status = $2,
				    submitted_by_staff_id = CASE WHEN $4 THEN $6 ELSE submitted_by_staff_id END,
				    approved_by_staff_id = CASE WHEN $5 THEN $6 ELSE approved_by_staff_id END,
				    assigned_staff_id = COALESCE(assigned_staff_id, $6),
				    decision_note = COALESCE(NULLIF($3, ''), decision_note),
				    waiting_customer_since = CASE WHEN $7 THEN now() ELSE waiting_customer_since END,
				    reply_reminder_sent_at = CASE WHEN $7 THEN NULL ELSE reply_reminder_sent_at END,
				    closed_at = CASE WHEN $2 = 'open' THEN NULL ELSE closed_at END,
				    version = version + 1,
				    updated_at = now()
				WHERE id = $1
			`, tid, newStatus, note, setSubmitted, setApproved, p.StaffID, startWaitingCustomer); err != nil {
				return err
			}
		}

		bodyText := fmt.Sprintf("工单状态从「%s」变更为「%s」。", ticketStatusLabelZH(curStatus), ticketStatusLabelZH(newStatus))
		if note != "" {
			bodyText += " 说明：" + note
		}
		if superAdminOverride {
			bodyText += "（超级管理员直通）"
		}
		meta := map[string]any{"action": action, "from_status": curStatus, "to_status": newStatus}
		if superAdminOverride {
			meta["super_admin_override"] = true
		}
		if _, err := insertTicketComment(r.Context(), pgtx, tid, "staff", &p.StaffID, label, evType, internal, bodyText, meta); err != nil {
			return err
		}

		notifyResolved := true
		if s.Settings != nil {
			ops, _, _ := s.Settings.LoadOperations(r.Context())
			notifyResolved = ops.TicketsNotifyResolved
		}
		if notifyResolved && (action == "resolve" || action == "close") && userID != nil {
			if err := s.enqueueUserTicketMail(
				r.Context(), pgtx, *userID, "ticket_resolved",
				fmt.Sprintf("ticket_%s:%s:%s", action, tid.String(), id.NewV7().String()),
				s.ticketActionURL(tid),
				map[string]string{
					"ticket_no":    ticketNo,
					"title":        title,
					"status_label": ticketStatusLabelZH(newStatus),
				},
			); err != nil {
				return err
			}
		}
		facts := map[string]any{"action": action, "from_status": curStatus, "to_status": newStatus}
		if superAdminOverride {
			facts["super_admin_override"] = true
		}
		return writeStaffAudit(r.Context(), pgtx, p, "staff.ticket_"+action, "ticket", &tid, logx.RequestIDFromContext(r.Context()), facts)
	})
	if txErr != nil {
		switch {
		case errors.Is(txErr, pgx.ErrNoRows):
			httpapi.WriteNotFound(w, r)
		case errors.Is(txErr, errInvalidTransition):
			httpapi.WriteConflict(w, r, "invalid_transition", "工单状态不支持该操作", invalidTransitionMsg)
		case errors.Is(txErr, errSelfApproval):
			httpapi.WriteConflict(w, r, "self_approval_forbidden", "禁止自提自批", "内部审批工单必须由其他有权员工或超级管理员完成审批。")
		case errors.Is(txErr, errTicketForbidden):
			httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "您当前岗位或指派归属无权审批该工单。")
		default:
			httpapi.WriteInternal(w, r)
		}
		return
	}
	rec, err := scanTicketRow(s.Pool.QueryRow(r.Context(), ticketSelectSQL+` WHERE t.id = $1`, tid))
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, rec.toStaffDTO())
}

// StaffTicketCommentInput 为员工添加回复或内部备注入参。
type StaffTicketCommentInput struct {
	Body     string `json:"body"`
	Internal bool   `json:"internal"`
}

// HandleStaffTicketComment 处理 POST /api/v1/staff/tickets/{id}/comments。
func (s *Service) HandleStaffTicketComment(w http.ResponseWriter, r *http.Request) {
	p, ok := staffFrom(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	tid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var input StaffTicketCommentInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "备注/回复参数无效。", nil)
		return
	}
	body := strings.TrimSpace(input.Body)
	if n := utf8.RuneCountInString(body); n < 1 || n > 4000 {
		httpapi.WriteBadRequest(w, r, "内容长度需在 1–4000 个字符之间。", nil)
		return
	}

	evType := "comment"
	if input.Internal {
		evType = "internal_note"
	}
	label := staffDisplayLabel(p)
	var comment map[string]any
	errClosed := errors.New("ticket_closed")
	errForbidden := errors.New("ticket_role_forbidden")

	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		var ticketNo, title, curStatus, curCategory string
		var userID, assignedStaffID *uuid.UUID
		if err := pgtx.QueryRow(r.Context(), `
			SELECT ticket_no, title, status, category, user_id, assigned_staff_id
			FROM tickets WHERE id = $1 FOR UPDATE
		`, tid).Scan(&ticketNo, &title, &curStatus, &curCategory, &userID, &assignedStaffID); err != nil {
			return err
		}
		if !input.Internal {
			if curStatus == "closed" {
				return errClosed
			}
			if p.Role != "super_admin" {
				isAssignee := assignedStaffID != nil && *assignedStaffID == p.StaffID
				if !isAssignee && !ticketRoleAllowedForCategory(p.Role, curCategory) {
					return errForbidden
				}
			}
		}
		var err error
		comment, err = insertTicketComment(r.Context(), pgtx, tid, "staff", &p.StaffID, label, evType, input.Internal, body, nil)
		if err != nil {
			return err
		}
		if !input.Internal && userID != nil {
			if _, err := pgtx.Exec(r.Context(), `
				UPDATE tickets
				SET waiting_customer_since = now(),
				    reply_reminder_sent_at = NULL,
				    version = version + 1,
				    updated_at = now()
				WHERE id = $1
			`, tid); err != nil {
				return err
			}
		} else {
			if _, err := pgtx.Exec(r.Context(), `UPDATE tickets SET version = version + 1, updated_at = now() WHERE id = $1`, tid); err != nil {
				return err
			}
		}
		notifyReplied := true
		if s.Settings != nil {
			ops, _, _ := s.Settings.LoadOperations(r.Context())
			notifyReplied = ops.TicketsNotifyReplied
		}
		if notifyReplied && !input.Internal && userID != nil {
			if err := s.enqueueUserTicketMail(
				r.Context(), pgtx, *userID, "ticket_replied",
				fmt.Sprintf("ticket_replied:%s:%s", tid.String(), comment["id"].(string)),
				s.ticketActionURL(tid),
				map[string]string{
					"ticket_no":     ticketNo,
					"title":         title,
					"reply_preview": truncateRunes(body, 120),
				},
			); err != nil {
				return err
			}
		}
		return writeStaffAudit(r.Context(), pgtx, p, "staff.ticket_"+evType, "ticket", &tid, logx.RequestIDFromContext(r.Context()),
			map[string]any{"internal": input.Internal})
	})
	if txErr != nil {
		if errors.Is(txErr, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		if errors.Is(txErr, errClosed) {
			httpapi.WriteConflict(w, r, "ticket_closed", "工单已关闭", "已关闭的工单禁止发送公开回复，仅允许添加内部备注或先重新打开工单。")
			return
		}
		if errors.Is(txErr, errForbidden) {
			httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "您当前岗位或指派归属无权对该工单发送公开回复。")
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusCreated, map[string]any{"comment": comment})
}
