package staff

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/linketic/linketic/internal/billing"
	"github.com/linketic/linketic/internal/domains"
	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/messaging"
	"github.com/linketic/linketic/internal/platform/audit"
	"github.com/linketic/linketic/internal/platform/domainx"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/jsonx"
	"github.com/linketic/linketic/internal/platform/logx"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/platform/password"
	"github.com/linketic/linketic/internal/platform/tx"
	"github.com/linketic/linketic/internal/privacy"
	"github.com/linketic/linketic/internal/resources"
	"github.com/linketic/linketic/internal/settings"
	"github.com/linketic/linketic/internal/webhooks"
	"github.com/linketic/linketic/internal/workspaces"
)

// flagNamespaceUUID 固定命名空间，用于对已登记的功能开关 key 做确定性 UUIDv5 映射。
var flagNamespaceUUID = uuid.MustParse("6f8d2f4e-7a5c-4b11-9d2a-8c3e1b4a5f01")

// flagIDFromKey 返回功能开关 key 的稳定 UUIDv5 标识。
func flagIDFromKey(key string) uuid.UUID {
	return uuid.NewSHA1(flagNamespaceUUID, []byte("linketic:flag:"+key))
}

// StaffRow 严格对齐 contracts/openapi.yaml StaffRow（facts 仅含按角色白名单脱敏的字符串键值对）。
type StaffRow struct {
	ID        string            `json:"id"`
	Label     string            `json:"label"`
	State     string            `json:"state"`
	UpdatedAt string            `json:"updated_at"`
	Facts     map[string]string `json:"facts"`
	Key       string            `json:"key,omitempty"`
}

func requireAnyRole(w http.ResponseWriter, r *http.Request, roles ...string) (StaffPrincipal, bool) {
	p, ok := staffFrom(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return StaffPrincipal{}, false
	}
	if p.Role == "super_admin" {
		return p, true
	}
	for _, role := range roles {
		if p.Role == role {
			return p, true
		}
	}
	httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "当前员工岗位无权执行此操作。")
	return StaffPrincipal{}, false
}

func parsePageLimit(r *http.Request) int {
	n := 20
	if raw := strings.TrimSpace(r.URL.Query().Get("limit")); raw != "" {
		if parsed, err := strconv.Atoi(raw); err == nil && parsed >= 1 && parsed <= 100 {
			n = parsed
		}
	}
	return n
}

func parseDecisionInput(w http.ResponseWriter, r *http.Request) (DecisionInput, bool) {
	var input DecisionInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "操作参数无效："+err.Error(), nil)
		return DecisionInput{}, false
	}
	if strings.TrimSpace(input.Reason) == "" {
		httpapi.WriteBadRequest(w, r, "请填写操作原因。", nil)
		return DecisionInput{}, false
	}
	input.Reason = strings.TrimSpace(input.Reason)
	return input, true
}

func parseExtendedActionInput(w http.ResponseWriter, r *http.Request) (StaffActionInput, bool) {
	var input StaffActionInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "操作参数无效："+err.Error(), nil)
		return StaffActionInput{}, false
	}
	input.Reason = strings.TrimSpace(input.Reason)
	if input.Reason == "" {
		httpapi.WriteBadRequest(w, r, "请填写操作原因。", nil)
		return StaffActionInput{}, false
	}
	return input, true
}

func writeStaffAudit(ctx context.Context, q audit.Execer, p StaffPrincipal, event, objKind string, objID *uuid.UUID, reqID string, facts map[string]any) error {
	if reqID == "" {
		reqID = id.NewV7().String()
	}
	_, err := audit.Record(ctx, q, audit.Entry{
		ActorKind: "staff", ActorID: &p.StaffID,
		Event: event, ObjectKind: objKind, ObjectID: objID,
		RequestID: reqID, Facts: facts,
	})
	return err
}

func maskEmailShort(addr string) string {
	addr = strings.TrimSpace(addr)
	at := strings.IndexByte(addr, '@')
	if at < 1 || at >= len(addr)-1 {
		return "***"
	}
	return addr[:1] + "***" + addr[at:]
}

// resolveResourceApproveTransition 计算资源审核通过后的目标状态与边缘推送动作：
// - draft -> active + upsert（审核通过自动上线并推送边缘生效）
// - active -> active + upsert
// - paused -> paused + invalidate（严守 AT-034：绝不把用户手动暂停态自动恢复为 active！）
// - 其余状态（如 deleted）保持原态 + invalidate。
func resolveResourceApproveTransition(curState string) (nextState string, effect string) {
	switch curState {
	case "draft", "active":
		return "active", "upsert"
	default:
		return curState, "invalidate"
	}
}

// --- 申诉复审（review / security，严禁自审） ---

// HandleListAppeals 处理 GET /api/v1/staff/appeals（支持 state/q/cursor/limit 游标分页）。
func (s *Service) HandleListAppeals(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "review", "security"); !ok {
		return
	}
	q := r.URL.Query()
	conds := []string{"1=1"}
	args := make([]any, 0, 6)
	addArg := func(v any) string {
		args = append(args, v)
		return fmt.Sprintf("$%d", len(args))
	}
	if st := strings.TrimSpace(q.Get("state")); st != "" {
		conds = append(conds, "a.state = "+addArg(st))
	}
	if kw := strings.TrimSpace(q.Get("q")); kw != "" {
		ph := addArg("%" + strings.ToLower(kw) + "%")
		conds = append(conds, fmt.Sprintf("(LOWER(ma.object_kind) LIKE %s OR LOWER(ma.action) LIKE %s OR LOWER(a.state) LIKE %s OR LOWER(a.id::text) LIKE %s OR LOWER(ma.object_id::text) LIKE %s)", ph, ph, ph, ph, ph))
	}
	if curStr := strings.TrimSpace(q.Get("cursor")); curStr != "" {
		ct, cid, ok := decodeTimeIDCursor(curStr)
		if !ok {
			httpapi.WriteBadRequest(w, r, "分页游标（cursor）无效。", map[string]string{"cursor": "格式无效"})
			return
		}
		phT := addArg(ct)
		phID := addArg(cid)
		conds = append(conds, fmt.Sprintf("(a.created_at, a.id) < (%s, %s)", phT, phID))
	}
	limit := parsePageLimit(r)
	limitPH := addArg(limit + 1)

	rows, err := s.Pool.Query(r.Context(), fmt.Sprintf(`
		SELECT a.id, a.action_id, a.state, a.created_at, ma.object_kind, ma.object_id, ma.action
		FROM appeals a
		JOIN moderation_actions ma ON ma.id = a.action_id
		WHERE %s
		ORDER BY a.created_at DESC, a.id DESC
		LIMIT %s
	`, strings.Join(conds, " AND "), limitPH), args...)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()

	type appealRow struct {
		apID, actID, objID uuid.UUID
		st, objKind, act   string
		ts                 time.Time
	}
	list := make([]appealRow, 0)
	for rows.Next() {
		var ar appealRow
		if rows.Scan(&ar.apID, &ar.actID, &ar.st, &ar.ts, &ar.objKind, &ar.objID, &ar.act) == nil {
			list = append(list, ar)
		}
	}
	var nextCursor any
	if len(list) > limit {
		list = list[:limit]
		last := list[len(list)-1]
		nextCursor = encodeTimeIDCursor(last.ts, last.apID)
	}
	items := make([]map[string]any, 0, len(list))
	for _, ar := range list {
		items = append(items, map[string]any{
			"id":         ar.apID.String(),
			"category":   ar.objKind,
			"state":      ar.st,
			"summary":    fmt.Sprintf("针对处置 %s（%s）的申诉", ar.act, ar.objKind),
			"subject_id": ar.objID.String(),
			"created_at": ar.ts.UTC().Format(time.RFC3339),
		})
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items, "next_cursor": nextCursor})
}

// HandleDecideAppeal 处理 POST /api/v1/staff/appeals/{id}/decisions（review / security，禁止原处置人自审）。
func (s *Service) HandleDecideAppeal(w http.ResponseWriter, r *http.Request) {
	p, ok := requireAnyRole(w, r, "review", "security")
	if !ok {
		return
	}
	apID, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	input, ok := parseDecisionInput(w, r)
	if !ok {
		return
	}
	newState := ""
	switch input.Action {
	case "approve", "restore":
		newState = "approved"
	case "reject":
		newState = "rejected"
	case "request_info":
		newState = "needs_info"
	default:
		httpapi.WriteBadRequest(w, r, "不支持的申诉复审动作。", nil)
		return
	}

	errSelfReview := errors.New("self_review_forbidden")
	var wakeResID uuid.UUID
	var superAdminOverride bool
	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		var agentID *uuid.UUID
		var objKind string
		var objID uuid.UUID
		var actID uuid.UUID
		if err := pgtx.QueryRow(r.Context(), `
			SELECT a.action_id, ma.agent_id, ma.object_kind, ma.object_id
			FROM appeals a JOIN moderation_actions ma ON ma.id = a.action_id
			WHERE a.id = $1 FOR UPDATE OF a
		`, apID).Scan(&actID, &agentID, &objKind, &objID); err != nil {
			return err
		}
		if agentID != nil && *agentID == p.StaffID {
			if p.Role != "super_admin" {
				return errSelfReview
			}
			superAdminOverride = true
		}
		if _, err := pgtx.Exec(r.Context(), `
			UPDATE appeals SET state = $2, reviewer_id = $3, resolution = $4 WHERE id = $1
		`, apID, newState, p.StaffID, input.Reason); err != nil {
			return err
		}
		if newState == "approved" && objKind == "resource" {
			// 审核/申诉通过：draft 自动上线为 active 并推送 upsert；严守 AT-034，用户原 paused 态绝不自动改为 active
			var wsID, createdBy uuid.UUID
			var curKind, curState string
			var curPolicyVer int64
			if err := pgtx.QueryRow(r.Context(), `
				SELECT workspace_id, created_by, kind, state, policy_version FROM resources WHERE id = $1 FOR UPDATE
			`, objID).Scan(&wsID, &createdBy, &curKind, &curState, &curPolicyVer); err == nil {
				newPolicyVer := curPolicyVer + 1
				nextResState, effect := resolveResourceApproveTransition(curState)
				_, _ = pgtx.Exec(r.Context(), `
					UPDATE resources SET state = $2, review = 'approved', policy_version = $3, updated_at = now() WHERE id = $1
				`, objID, nextResState, newPolicyVer)
				_, _ = pgtx.Exec(r.Context(), `
					INSERT INTO edge_changes (entity, entity_id, version, effect)
					VALUES ('resource', $1, $2, $3)
					ON CONFLICT (entity, entity_id, version) DO NOTHING
				`, objID, newPolicyVer, effect)
				if err := s.emitWebhook(r.Context(), pgtx, wsID, webhooks.EventResourceUpdated, webhooks.ResourceUpdatedPolicyKey(objID, newPolicyVer), map[string]any{
					"event":          webhooks.EventResourceUpdated,
					"workspace_id":   wsID.String(),
					"resource_id":    objID.String(),
					"resource_type":  curKind,
					"status":         nextResState,
					"review":         "approved",
					"policy_version": newPolicyVer,
				}); err != nil {
					return err
				}
				wakeResID = objID
				s.notifyResourceMail(r.Context(), pgtx, wsID, createdBy, "appeal_result",
					"appeal_result:"+apID.String()+":"+newState,
					s.appURL("/appeals"),
					map[string]string{"ref": apID.String()[:8], "result": appealStateLabelZH(newState)},
				)
				s.notifyResourceMail(r.Context(), pgtx, wsID, createdBy, "restored",
					fmt.Sprintf("appeal_restored:%s:%d", objID.String(), newPolicyVer),
					s.workspaceURL(r.Context(), pgtx, wsID, "/resources"),
					map[string]string{"ref": objID.String()[:8]},
				)
			}
		} else if objKind == "resource" {
			var wsID, createdBy uuid.UUID
			if err := pgtx.QueryRow(r.Context(), `SELECT workspace_id, created_by FROM resources WHERE id = $1`, objID).Scan(&wsID, &createdBy); err == nil {
				s.notifyResourceMail(r.Context(), pgtx, wsID, createdBy, "appeal_result",
					"appeal_result:"+apID.String()+":"+newState,
					s.appURL("/appeals"),
					map[string]string{"ref": apID.String()[:8], "result": appealStateLabelZH(newState)},
				)
			}
		}
		auditFacts := map[string]any{"action": input.Action, "state": newState}
		if superAdminOverride {
			auditFacts["super_admin_override"] = true
		}
		return writeStaffAudit(r.Context(), pgtx, p, "staff.appeal_"+input.Action, "appeal", &apID, logx.RequestIDFromContext(r.Context()), auditFacts)
	})
	if txErr != nil {
		if errors.Is(txErr, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		if errors.Is(txErr, errSelfReview) {
			httpapi.WriteConflict(w, r, "self_review_forbidden", "禁止自审申诉", "申诉复审必须由非原处置人的另一位审核或安全人员完成。")
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	if wakeResID != uuid.Nil && s.Redis != nil {
		_ = s.Redis.Publish(r.Context(), resources.EdgeWakeupChannel, wakeResID.String()).Err()
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"state": newState, "reason": "申诉复审决定已记录。"})
}

// --- 财务执行退款（严格仅 finance AT-061，累计退款不超实付金额 AT-059） ---

// StaffRefundInput 严格对齐 contracts/openapi.yaml RefundInput（v1.3.0 扩展可选 destination: original | credit）。
type StaffRefundInput struct {
	AmountMinor int64  `json:"amount_minor"`
	RequestID   string `json:"request_id"`
	Reason      string `json:"reason"`
	Destination string `json:"destination,omitempty"`
}

type staffTimeIDCursor struct {
	T  time.Time `json:"t"`
	ID string    `json:"id"`
}

func encodeTimeIDCursor(t time.Time, id uuid.UUID) string {
	b, _ := json.Marshal(staffTimeIDCursor{T: t.UTC(), ID: id.String()})
	return base64.RawURLEncoding.EncodeToString(b)
}

func decodeTimeIDCursor(raw string) (time.Time, uuid.UUID, bool) {
	b, err := base64.RawURLEncoding.DecodeString(strings.TrimSpace(raw))
	if err != nil {
		return time.Time{}, uuid.Nil, false
	}
	var c staffTimeIDCursor
	if err := json.Unmarshal(b, &c); err != nil || c.T.IsZero() {
		return time.Time{}, uuid.Nil, false
	}
	uid, err := uuid.Parse(strings.TrimSpace(c.ID))
	if err != nil {
		return time.Time{}, uuid.Nil, false
	}
	return c.T.UTC(), uid, true
}

type staffKeyCursor struct {
	K string `json:"k"`
}

func encodeKeyCursor(k string) string {
	b, _ := json.Marshal(staffKeyCursor{K: k})
	return base64.RawURLEncoding.EncodeToString(b)
}

func decodeKeyCursor(raw string) (string, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", false
	}
	b, err := base64.RawURLEncoding.DecodeString(raw)
	if err != nil {
		return "", false
	}
	var c staffKeyCursor
	if err := json.Unmarshal(b, &c); err != nil || strings.TrimSpace(c.K) == "" {
		return "", false
	}
	return strings.TrimSpace(c.K), true
}

// isStripeRefundableInvoice 判断账单是否属于 Stripe 渠道（避免对支付宝/微信/人工/余额账单误调 StripeRefund）。
func isStripeRefundableInvoice(invProviderRef, paymentMethod string) bool {
	pref := strings.ToLower(strings.TrimSpace(invProviderRef))
	if pref == "" {
		return false
	}
	for _, pfx := range []string{"alipay:", "wechat:", "manual:", "credit:"} {
		if strings.HasPrefix(pref, pfx) {
			return false
		}
	}
	switch strings.ToLower(strings.TrimSpace(paymentMethod)) {
	case "alipay", "wechat", "wechat_pay", "bank_transfer", "manual", "credit":
		return false
	}
	return true
}

// buildInvoiceRevokeSourceKeys 生成仅匹配当前被退款账单的权益 source_key 列表。
func buildInvoiceRevokeSourceKeys(invID uuid.UUID, invProviderRef, checkoutSessionRef, matchedSubExt string) []string {
	seen := make(map[string]bool)
	var keys []string
	add := func(k string) {
		k = strings.TrimSpace(k)
		if k != "" && !seen[k] {
			seen[k] = true
			keys = append(keys, k)
		}
	}
	if invID != uuid.Nil {
		add("inv:" + invID.String())
		add("invoice_waive:" + invID.String())
		add("invoice_mark_paid:" + invID.String())
	}
	if sess := strings.TrimSpace(checkoutSessionRef); sess != "" {
		add("stripe:cs:" + sess)
		add("alipay:cs:" + sess)
		add("wechat:cs:" + sess)
		add("cs:" + sess)
	}
	if pref := strings.TrimSpace(invProviderRef); pref != "" {
		add("stripe:" + pref)
		add(pref)
	}
	if subExt := strings.TrimSpace(matchedSubExt); subExt != "" {
		add("stripe:" + subExt)
	}
	return keys
}

func staffTierRank(tier string) int {
	switch strings.ToLower(strings.TrimSpace(tier)) {
	case "enterprise":
		return 5
	case "business":
		return 4
	case "pro":
		return 3
	case "lite":
		return 2
	case "free":
		return 1
	default:
		return 0
	}
}

func recomputeWorkspacePlanStaff(ctx context.Context, pgtx pgx.Tx, wid, freePlanID uuid.UUID, at time.Time) (uuid.UUID, error) {
	bestID := freePlanID
	bestRank := staffTierRank("free")
	rows, err := pgtx.Query(ctx, `
		SELECT COALESCE(e.benefits->>'plan_id', ''), COALESCE(pv.tier, e.benefits->>'tier', '')
		FROM entitlements e
		LEFT JOIN plan_versions pv ON pv.id::text = e.benefits->>'plan_id'
		WHERE e.workspace_id = $1
		  AND COALESCE(e.benefits->>'status', '') NOT IN ('expired', 'refunded')
		  AND e.starts_at <= $2
		  AND (e.ends_at IS NULL OR e.ends_at > $2)
	`, wid, at)
	if err != nil {
		return uuid.Nil, err
	}
	for rows.Next() {
		var rawPlan, tier string
		if rows.Scan(&rawPlan, &tier) == nil {
			if pid, pErr := uuid.Parse(strings.TrimSpace(rawPlan)); pErr == nil {
				if r := staffTierRank(tier); r > bestRank {
					bestRank = r
					bestID = pid
				}
			}
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return uuid.Nil, err
	}
	subRows, err := pgtx.Query(ctx, `
		SELECT s.plan_id, pv.tier
		FROM subscriptions s
		JOIN plan_versions pv ON pv.id = s.plan_id
		WHERE s.workspace_id = $1
		  AND s.status IN ('active', 'trialing', 'past_due')
		  AND s.period_end > $2
	`, wid, at)
	if err != nil {
		return uuid.Nil, err
	}
	for subRows.Next() {
		var pid uuid.UUID
		var tier string
		if subRows.Scan(&pid, &tier) == nil {
			if r := staffTierRank(tier); r > bestRank {
				bestRank = r
				bestID = pid
			}
		}
	}
	subRows.Close()
	if err := subRows.Err(); err != nil {
		return uuid.Nil, err
	}
	return bestID, nil
}

var definiteStripeStatusRe = regexp.MustCompile(`\bstripe_api_(?:error\(|status_)(400|401|403|404|422)\b`)

// isDefiniteStripeRefundRejection 严格区分 Stripe「明确未执行/业务拒绝」与「结果未知」。
// 仅 400/401/403/404/422 及 unsupported_refund_ref 判定为明确拒绝；
// 超时(DeadlineExceeded)、EOF、连接重置、408/409/429、5xx/502/504 及一切未知错误一律按「结果未知」保持 pending，绝不误标 failed 诱发双倍退款。
func isDefiniteStripeRefundRejection(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		return false
	}
	var apiErr *billing.StripeAPIError
	if errors.As(err, &apiErr) {
		switch apiErr.StatusCode {
		case http.StatusBadRequest, http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusUnprocessableEntity:
			return true
		default:
			return false
		}
	}
	msg := strings.ToLower(err.Error())
	if strings.Contains(msg, "unsupported_refund_ref") {
		return true
	}
	return definiteStripeStatusRe.MatchString(msg)
}

// HandleRefundInvoice 处理 POST /api/v1/staff/invoices/{id}/refund。
func (s *Service) HandleRefundInvoice(w http.ResponseWriter, r *http.Request) {
	p, ok := requireAnyRole(w, r, "finance")
	if !ok {
		return
	}
	invID, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var input StaffRefundInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "退款参数无效，请核对字段名称与类型。", nil)
		return
	}
	reason := strings.TrimSpace(input.Reason)
	if input.AmountMinor <= 0 || reason == "" {
		httpapi.WriteBadRequest(w, r, "退款金额必须大于 0 且必须填写原因。", nil)
		return
	}
	reqIDKey := strings.TrimSpace(input.RequestID)
	if _, err := uuid.Parse(reqIDKey); err != nil {
		httpapi.WriteBadRequest(w, r, "退款请求编号（request_id）必须为有效 UUID。", nil)
		return
	}
	dest := strings.ToLower(strings.TrimSpace(input.Destination))
	if dest == "" {
		dest = "original"
	}
	if dest != "original" && dest != "credit" {
		httpapi.WriteBadRequest(w, r, "退款去向（destination）仅支持 original（原路退回）或 credit（退回账号余额）。", map[string]string{"destination": "去向无效"})
		return
	}

	errExceed := errors.New("refund_exceeds_invoice")
	errExceedCash := errors.New("refund_exceeds_cash_paid")
	errCreditOnly := errors.New("credit_only_invoice_refund")
	errTopupCreditDest := errors.New("topup_refund_credit_forbidden")
	errNotPaid := errors.New("invoice_not_paid")
	errIdempConflict := errors.New("idempotency_conflict")
	errRefundInProgress := errors.New("refund_in_progress")
	errRefundPrevFailed := errors.New("refund_previously_failed")
	errRefundUnknown := errors.New("refund_status_unknown")
	errRefundSettlementPending := errors.New("refund_settlement_pending")
	errRefundRejected := errors.New("refund_rejected_by_provider")
	errExternalRefundUnsupported := errors.New("external_refund_unsupported")
	var finalState string
	var isDuplicate bool
	var extActualRef string
	var extRejectMsg string
	providerRef := "staff_re_" + reqIDKey

	// 阶段 1：短事务加锁校验并占位（外部 Stripe 退款插入 pending 并对 topup 原路退款同步预扣冻结余额，随后立即释放行锁）
	var (
		pendingExternal     bool
		pendingRefID        uuid.UUID
		extWSID             uuid.UUID
		extInvNo            string
		extInvType          string
		extAmountMinor      int64
		extCurrency         string
		extInvProviderRef   string
		extInvSessRef       string
		extInvSubID         *uuid.UUID
		extTopupUserID      uuid.UUID
		extTopupPreDeducted bool
		extTargetRef        string
	)
	reqIDLog := logx.RequestIDFromContext(r.Context())
	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		// 固定锁序：先锁 workspaces，再 FOR UPDATE 锁 invoices，防止死锁
		var wsID uuid.UUID
		if err := pgtx.QueryRow(r.Context(), `SELECT workspace_id FROM invoices WHERE id = $1`, invID).Scan(&wsID); err != nil {
			return err
		}
		if err := tx.Acquire(r.Context(), pgtx, tx.LockSet{Workspaces: []uuid.UUID{wsID}}); err != nil {
			return err
		}

		var amountMinor, paidMinor, creditAppliedMinor int64
		var invNo, invType, status, currency, invProviderRef, invPIRef, invChargeRef, invPayMethod, invSessRef string
		var invSubID *uuid.UUID
		if err := pgtx.QueryRow(r.Context(), `
			SELECT workspace_id, invoice_no, COALESCE(invoice_type,'plan'), amount_minor,
			       COALESCE(paid_minor,0), COALESCE(credit_applied_minor,0),
			       status, currency, provider_ref, COALESCE(payment_intent_ref,''), COALESCE(charge_ref,''),
			       COALESCE(payment_method,''), COALESCE(checkout_session_ref,''), subscription_id
			FROM invoices WHERE id = $1 FOR UPDATE
		`, invID).Scan(&wsID, &invNo, &invType, &amountMinor, &paidMinor, &creditAppliedMinor, &status, &currency, &invProviderRef, &invPIRef, &invChargeRef, &invPayMethod, &invSessRef, &invSubID); err != nil {
			return err
		}

		// AT-059 幂等重放：优先按 idempotency_key 查重并比对账单、金额、退款去向与当前状态
		var existingInvID uuid.UUID
		var existingAmt int64
		var existingDest, existingStatus string
		if err := pgtx.QueryRow(r.Context(), `
			SELECT invoice_id, amount_minor, COALESCE(destination, 'original'), status FROM refunds
			WHERE idempotency_key = $1 OR provider_ref = $2
			LIMIT 1
		`, reqIDKey, providerRef).Scan(&existingInvID, &existingAmt, &existingDest, &existingStatus); err == nil {
			if existingInvID != invID || existingAmt != input.AmountMinor || !strings.EqualFold(existingDest, dest) {
				return errIdempConflict
			}
			switch existingStatus {
			case "pending":
				return errRefundInProgress
			case "failed":
				return errRefundPrevFailed
			default:
				finalState = status
				isDuplicate = true
				return nil
			}
		} else if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}

		if status != "paid" && status != "partially_refunded" {
			return errNotPaid
		}
		if invType == "topup" && dest == "credit" {
			return errTopupCreditDest
		}
		var alreadyRefunded int64
		if err := pgtx.QueryRow(r.Context(), `
			SELECT COALESCE(SUM(amount_minor), 0)
			FROM refunds
			WHERE invoice_id = $1 AND status = 'succeeded'
		`, invID).Scan(&alreadyRefunded); err != nil {
			return err
		}
		var pendingRefunded int64
		if err := pgtx.QueryRow(r.Context(), `
			SELECT COALESCE(SUM(amount_minor), 0)
			FROM refunds
			WHERE invoice_id = $1 AND status = 'pending' AND idempotency_key IS NOT NULL AND idempotency_key <> ''
		`, invID).Scan(&pendingRefunded); err != nil {
			return err
		}
		var alreadyOrigRefunded int64
		if err := pgtx.QueryRow(r.Context(), `
			SELECT COALESCE(SUM(amount_minor), 0)
			FROM refunds
			WHERE invoice_id = $1 AND (status = 'succeeded' OR (status = 'pending' AND idempotency_key IS NOT NULL AND idempotency_key <> ''))
			  AND COALESCE(destination, 'original') = 'original'
		`, invID).Scan(&alreadyOrigRefunded); err != nil {
			return err
		}
		var alreadyCreditRefunded int64
		if err := pgtx.QueryRow(r.Context(), `
			SELECT COALESCE(SUM(delta_minor), 0)
			FROM credit_ledger
			WHERE invoice_id = $1 AND kind = 'invoice_refund' AND delta_minor > 0
		`, invID).Scan(&alreadyCreditRefunded); err != nil {
			return err
		}
		cashCap, _ := computeRefundCaps(amountMinor, paidMinor, creditAppliedMinor, alreadyRefunded, alreadyCreditRefunded)
		if dest == "original" {
			if cashCap == 0 {
				return errCreditOnly
			}
			if alreadyOrigRefunded+input.AmountMinor > cashCap {
				return errExceedCash
			}
		}
		if alreadyRefunded+pendingRefunded+input.AmountMinor > amountMinor {
			return errExceed
		}

		var userForTopupClawback uuid.UUID
		if invType == "topup" && dest == "original" {
			err := pgtx.QueryRow(r.Context(), `
				SELECT user_id FROM credit_ledger
				WHERE invoice_id = $1 AND kind = 'topup'
				ORDER BY created_at DESC LIMIT 1
			`, invID).Scan(&userForTopupClawback)
			if errors.Is(err, pgx.ErrNoRows) {
				if err2 := pgtx.QueryRow(r.Context(), `
					SELECT user_id FROM members WHERE workspace_id = $1 AND role = 'owner' LIMIT 1
				`, wsID).Scan(&userForTopupClawback); err2 != nil {
					return err2
				}
			} else if err != nil {
				return err
			}
			var curBal int64
			curCheck := strings.ToUpper(strings.TrimSpace(currency))
			if curCheck == "" {
				curCheck = "USD"
			}
			if err := pgtx.QueryRow(r.Context(), `
				SELECT balance_minor FROM credit_accounts WHERE user_id = $1 AND currency = $2 FOR UPDATE
			`, userForTopupClawback, curCheck).Scan(&curBal); err != nil && !errors.Is(err, pgx.ErrNoRows) {
				return err
			}
			if curBal < input.AmountMinor {
				return errInsufficientCredit
			}
		}

		refundTargetRef := invChargeRef
		if refundTargetRef == "" {
			refundTargetRef = invPIRef
		}
		if refundTargetRef == "" {
			refundTargetRef = invProviderRef
		}
		allowExternalRefund := strings.EqualFold(s.Config.BillingMode, "stripe") && s.Config.AllowPaidCheckout
		if s.Settings != nil {
			rt := s.Settings.EffectivePayments(r.Context())
			allowExternalRefund = rt.EffectiveMode == "live" && !rt.EnvLocked
		}
		if dest == "original" && allowExternalRefund {
			if isStripeRefundableInvoice(invProviderRef, invPayMethod) {
				if s.StripeRefund == nil || refundTargetRef == "" {
					return errExternalRefundUnsupported
				}
				// 先写入 pending 占位退款单，立即提交以释放 DB 行锁，避免在持有锁时阻塞外部 HTTP
				refID := id.NewV7()
				tag, err := pgtx.Exec(r.Context(), `
					INSERT INTO refunds (id, invoice_id, amount_minor, provider_ref, reason, status, destination, idempotency_key)
					VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7)
					ON CONFLICT DO NOTHING
				`, refID, invID, input.AmountMinor, providerRef, reason, dest, reqIDKey)
				if err != nil {
					return err
				}
				if tag.RowsAffected() == 0 {
					return errRefundInProgress
				}
				// P0 资金安全：topup 原路退款必须在阶段 1 与 refunds(pending) 同事务内原子预扣冻结余额，
				// 彻底消除释放行锁后客户在外部 HTTP 期间花光余额的 TOCTOU 风险。
				preDeducted := false
				if invType == "topup" && dest == "original" && userForTopupClawback != uuid.Nil {
					curLabel := strings.ToUpper(strings.TrimSpace(currency))
					if curLabel == "" {
						curLabel = "USD"
					}
					if _, _, cErr := adjustUserCreditTx(r.Context(), pgtx, userForTopupClawback, &wsID, &invID, curLabel, -input.AmountMinor, "admin_deduct", "充值账单 "+invNo+" 原路退款预扣（待渠道确认）："+reqIDKey, "staff", &p.StaffID); cErr != nil {
						return cErr
					}
					preDeducted = true
				}
				pendingExternal = true
				pendingRefID = refID
				extWSID = wsID
				extInvNo = invNo
				extInvType = invType
				extAmountMinor = amountMinor
				extCurrency = currency
				extInvProviderRef = invProviderRef
				extInvSessRef = invSessRef
				extInvSubID = invSubID
				extTopupUserID = userForTopupClawback
				extTopupPreDeducted = preDeducted
				extTargetRef = refundTargetRef
				return nil
			} else if strings.EqualFold(strings.TrimSpace(invPayMethod), "alipay") || strings.EqualFold(strings.TrimSpace(invPayMethod), "wechat_pay") {
				return errExternalRefundUnsupported
			}
		}

		// 非外部 Stripe HTTP 退款：单事务原子完成
		refID := id.NewV7()
		tag, err := pgtx.Exec(r.Context(), `
			INSERT INTO refunds (id, invoice_id, amount_minor, provider_ref, reason, status, destination, idempotency_key)
			VALUES ($1, $2, $3, $4, $5, 'succeeded', $6, $7)
			ON CONFLICT DO NOTHING
		`, refID, invID, input.AmountMinor, providerRef, reason, dest, reqIDKey)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			if qErr := pgtx.QueryRow(r.Context(), `
				SELECT invoice_id, amount_minor, COALESCE(destination, 'original') FROM refunds
				WHERE idempotency_key = $1 OR provider_ref = $2
				LIMIT 1
			`, reqIDKey, providerRef).Scan(&existingInvID, &existingAmt, &existingDest); qErr == nil {
				if existingInvID != invID || existingAmt != input.AmountMinor || !strings.EqualFold(existingDest, dest) {
					return errIdempConflict
				}
			}
			finalState = status
			isDuplicate = true
			return nil
		}
		var errApply error
		finalState, errApply = s.finalizeRefundTx(r.Context(), pgtx, p, invID, wsID, refID, invNo, invType, dest, reason, reqIDKey, invProviderRef, invSessRef, currency, amountMinor, alreadyRefunded, input.AmountMinor, invSubID, userForTopupClawback, false, reqIDLog)
		return errApply
	})

	// 阶段 2：在无数据库行锁事务的情况下调用外部 Stripe 退款 HTTP
	if txErr == nil && pendingExternal {
		extRef, extErr := s.StripeRefund(r.Context(), extTargetRef, input.AmountMinor, reason, reqIDKey)
		// 阶段 3 一律使用脱离客户端取消信号的独立超时上下文，避免客户端断连造成 Stripe 已退而本地永久卡 pending
		settleCtx, settleCancel := context.WithTimeout(context.WithoutCancel(r.Context()), 10*time.Second)
		defer settleCancel()

		if extErr != nil {
			if isDefiniteStripeRefundRejection(extErr) {
				// 明确未执行/业务拒绝：置 failed 并在同事务内回补阶段 1 预扣冻结的余额
				extRejectMsg = extErr.Error()
				_ = tx.WithRetry(settleCtx, s.Pool, 3, func(pgtx pgx.Tx) error {
					if err := tx.Acquire(settleCtx, pgtx, tx.LockSet{Workspaces: []uuid.UUID{extWSID}}); err != nil {
						return err
					}
					tag, err := pgtx.Exec(settleCtx, `UPDATE refunds SET status = 'failed' WHERE id = $1 AND status = 'pending'`, pendingRefID)
					if err != nil {
						return err
					}
					if tag.RowsAffected() == 1 && extTopupPreDeducted && extTopupUserID != uuid.Nil {
						curLabel := strings.ToUpper(strings.TrimSpace(extCurrency))
						if curLabel == "" {
							curLabel = "USD"
						}
						if _, _, rErr := adjustUserCreditTx(settleCtx, pgtx, extTopupUserID, &extWSID, &invID, curLabel, input.AmountMinor, "void_release", "充值账单 "+extInvNo+" 原路退款被渠道拒绝，回补预扣余额："+reqIDKey, "staff", &p.StaffID); rErr != nil {
							return rErr
						}
					}
					return writeStaffAudit(settleCtx, pgtx, p, "staff.invoice_refund_failed", "invoice", &invID, reqIDLog,
						map[string]any{"workspace_id": extWSID.String(), "refund_id": pendingRefID.String(), "amount_minor": input.AmountMinor, "idempotency_key": reqIDKey, "error": extErr.Error(), "topup_credit_restored": extTopupPreDeducted && tag.RowsAffected() == 1})
				})
				txErr = errRefundRejected
			} else {
				// 结果未知（超时/EOF/连接重置/5xx/408/409/429）：严格保持 refunds.status='pending' 与预扣冻结余额，绝不误标 failed
				_ = tx.WithRetry(settleCtx, s.Pool, 3, func(pgtx pgx.Tx) error {
					return writeStaffAudit(settleCtx, pgtx, p, "staff.invoice_refund_unknown", "invoice", &invID, reqIDLog,
						map[string]any{"workspace_id": extWSID.String(), "refund_id": pendingRefID.String(), "amount_minor": input.AmountMinor, "idempotency_key": reqIDKey, "error": extErr.Error(), "topup_credit_held": extTopupPreDeducted})
				})
				txErr = errRefundUnknown
			}
		} else {
			actualRef := providerRef
			if strings.TrimSpace(extRef) != "" {
				actualRef = strings.TrimSpace(extRef)
			}
			extActualRef = actualRef
			// 阶段 3：独立超时短事务落定 succeeded 状态、账单状态、权益撤销与审计邮件
			settleErr := tx.WithRetry(settleCtx, s.Pool, 3, func(pgtx pgx.Tx) error {
				if err := tx.Acquire(settleCtx, pgtx, tx.LockSet{Workspaces: []uuid.UUID{extWSID}}); err != nil {
					return err
				}
				var lockedID uuid.UUID
				if err := pgtx.QueryRow(settleCtx, `SELECT id FROM invoices WHERE id = $1 FOR UPDATE`, invID).Scan(&lockedID); err != nil {
					return err
				}
				var prevSucceeded int64
				if err := pgtx.QueryRow(settleCtx, `SELECT COALESCE(SUM(amount_minor), 0) FROM refunds WHERE invoice_id = $1 AND status = 'succeeded'`, invID).Scan(&prevSucceeded); err != nil {
					return err
				}
				tag, err := pgtx.Exec(settleCtx, `
					UPDATE refunds SET status = 'succeeded', provider_ref = $2
					WHERE id = $1 AND status = 'pending'
				`, pendingRefID, actualRef)
				if err != nil {
					return err
				}
				if tag.RowsAffected() == 0 {
					isDuplicate = true
					return nil
				}
				var errApply error
				finalState, errApply = s.finalizeRefundTx(settleCtx, pgtx, p, invID, extWSID, pendingRefID, extInvNo, extInvType, dest, reason, reqIDKey, extInvProviderRef, extInvSessRef, extCurrency, extAmountMinor, prevSucceeded, input.AmountMinor, extInvSubID, extTopupUserID, extTopupPreDeducted, reqIDLog)
				return errApply
			})
			if settleErr != nil {
				txErr = errRefundSettlementPending
			}
		}
	}
	if txErr != nil {
		if errors.Is(txErr, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		if errors.Is(txErr, errIdempConflict) {
			httpapi.WriteConflict(w, r, "idempotency_conflict", "退款请求编号冲突", "同一 request_id 不可用于不同的账单、金额或退款去向。")
			return
		}
		if errors.Is(txErr, errRefundInProgress) {
			httpapi.WriteConflict(w, r, "refund_in_progress", "退款正在处理中或待对账", "同一退款请求编号已提交至外部支付渠道，请按原 request_id 或前往 Stripe 后台核对，切勿更换新的 request_id 重复发起退款。")
			return
		}
		if errors.Is(txErr, errRefundUnknown) {
			httpapi.WriteConflict(w, r, "refund_status_unknown", "外部退款结果待核对", "支付渠道响应超时或发生网络/服务端异常，系统已保持退款单为 pending（充值预扣余额保持冻结）。请按原 request_id 或前往 Stripe 后台核对，切勿更换新的 request_id 重复发起退款。")
			return
		}
		if errors.Is(txErr, errRefundSettlementPending) {
			httpapi.WriteConflict(w, r, "refund_settlement_pending", "外部退款已受理，本地账务待同步", fmt.Sprintf("Stripe 已返回退款单号 %s，但本地落定事务暂未完成。请运维核对同步该笔退款，切勿更换新的 request_id 重复发起退款。", extActualRef))
			return
		}
		if errors.Is(txErr, errRefundRejected) {
			httpx.WriteProblem(w, r, http.StatusBadGateway, "refund_rejected_by_provider", "支付渠道明确拒绝退款", "支付渠道明确未执行本次退款（"+extRejectMsg+"）；已将占位记录标记失败并回补预扣余额。核实原因后可更换新的 request_id 重新发起。", nil)
			return
		}
		if errors.Is(txErr, errRefundPrevFailed) {
			httpapi.WriteConflict(w, r, "refund_previously_failed", "该退款请求上次已被明确拒绝", "请先确认上次未发生真实退款，排除原因后再更换新的 request_id 重新发起退款。")
			return
		}
		if errors.Is(txErr, errExternalRefundUnsupported) {
			httpapi.WriteConflict(w, r, "external_refund_unsupported", "暂不支持自动原路退回", "该支付渠道尚未就绪自动原路退款接口，请改选「退回账号余额」或在商户后台核实退回。")
			return
		}
		if errors.Is(txErr, errTopupCreditDest) {
			httpapi.WriteBadRequest(w, r, "余额充值账单不支持「退回账号余额」（避免重复入账），请先确认客户余额充足后执行原路退款。", map[string]string{"destination": "充值账单仅支持原路退款"})
			return
		}
		if errors.Is(txErr, errCreditOnly) {
			httpapi.WriteConflict(w, r, "credit_only_invoice_refund", "无法原路退回外部渠道", "该账单全部由账号余额支付，请选择「退回账号余额」。")
			return
		}
		if errors.Is(txErr, errExceedCash) {
			httpapi.WriteConflict(w, r, "refund_exceeds_cash_paid", "超过外部实付可退上限", "原路退款累计金额不能超过外部渠道实付金额；若需退回抵扣余额请选择「退回账号余额」。")
			return
		}
		if errors.Is(txErr, errInsufficientCredit) {
			httpapi.WriteConflict(w, r, "insufficient_credit", "客户余额不足", "客户当前可用余额不足以扣回本次充值退款，无法原路退款。")
			return
		}
		if errors.Is(txErr, errExceed) {
			httpapi.WriteConflict(w, r, "refund_exceeds_invoice", "退款金额超出可退余额", "累计已退金额与本次退款之和不能超过账单实付金额。")
			return
		}
		if errors.Is(txErr, errNotPaid) {
			httpapi.WriteConflict(w, r, "invoice_not_paid", "账单状态不允许退款", "仅已支付或部分退款状态的账单可执行退款。")
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	msg := "退款已执行并记录审计。"
	if isDuplicate {
		msg = "该退款请求已处理（幂等重放）。"
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"state": finalState, "reason": msg})
}

func (s *Service) finalizeRefundTx(
	ctx context.Context,
	pgtx pgx.Tx,
	p StaffPrincipal,
	invID, wsID, refID uuid.UUID,
	invNo, invType, dest, reason, reqIDKey, invProviderRef, invSessRef, currency string,
	amountMinor, alreadyRefunded, refundMinor int64,
	invSubID *uuid.UUID,
	userForTopupClawback uuid.UUID,
	topupAlreadyDeducted bool,
	requestID string,
) (string, error) {
	newTotal := alreadyRefunded + refundMinor
	finalState := "partially_refunded"
	if newTotal >= amountMinor {
		finalState = "refunded"
	}
	if _, err := pgtx.Exec(ctx, `UPDATE invoices SET status = $2 WHERE id = $1`, invID, finalState); err != nil {
		return "", err
	}
	_, _ = pgtx.Exec(ctx, `
		UPDATE refunds SET status = 'superseded' WHERE invoice_id = $1 AND status = 'pending' AND id <> $2
		  AND (idempotency_key IS NULL OR idempotency_key = '')
	`, invID, refID)
	_, _ = pgtx.Exec(ctx, `
		UPDATE jobs SET state = 'succeeded', progress = 100, updated_at = now()
		WHERE workspace_id = $1 AND kind = 'billing.refund' AND state = 'queued'
	`, wsID)
	if finalState == "refunded" && invType == "plan" {
		freePlanID := uuid.MustParse("00000000-0000-4000-8000-000000000051")
		// 检查该订阅是否还有更晚的已付账单，防止退历史单期账单误杀活跃订阅
		var hasNewerPaidSubInvoice bool
		if invSubID != nil {
			_ = pgtx.QueryRow(ctx, `
				SELECT EXISTS(
					SELECT 1 FROM invoices
					WHERE subscription_id = $1 AND id <> $2 AND status = 'paid'
					  AND COALESCE(paid_at, created_at) > COALESCE((SELECT COALESCE(paid_at, created_at) FROM invoices WHERE id = $2), to_timestamp(0))
				)
			`, *invSubID, invID).Scan(&hasNewerPaidSubInvoice)
		}
		var matchedSubExt string
		if invSubID != nil && !hasNewerPaidSubInvoice {
			_ = pgtx.QueryRow(ctx, `
				UPDATE subscriptions SET status = 'canceled', cancel_at_end = true
				WHERE id = $1 AND status <> 'canceled'
				RETURNING external_id
			`, *invSubID).Scan(&matchedSubExt)
		}
		revokeKeys := buildInvoiceRevokeSourceKeys(invID, invProviderRef, invSessRef, matchedSubExt)
		if len(revokeKeys) > 0 {
			now := time.Now().UTC()
			_, _ = pgtx.Exec(ctx, `
				UPDATE entitlements
				SET ends_at = LEAST(COALESCE(ends_at, $3), $3),
				    benefits = COALESCE(benefits, '{}'::jsonb) || jsonb_build_object('status', 'refunded', 'refunded_at', $4::text)
				WHERE workspace_id = $1 AND source_key = ANY($2)
			`, wsID, revokeKeys, now, now.Format(time.RFC3339))
		}
		nextPlanID, err := recomputeWorkspacePlanStaff(ctx, pgtx, wsID, freePlanID, time.Now().UTC())
		if err != nil {
			return "", err
		}
		if _, err := pgtx.Exec(ctx, `UPDATE workspaces SET plan_id = $2 WHERE id = $1`, wsID, nextPlanID); err != nil {
			return "", err
		}
	}
	curLabel := strings.ToUpper(strings.TrimSpace(currency))
	if curLabel == "" {
		curLabel = "USD"
	}
	if invType == "topup" && dest == "original" {
		if topupAlreadyDeducted {
			// 阶段 1 已完成预扣冻结，此处仅读取当前余额并补发扣回通知邮件，避免重复扣减
			var curBal int64
			_ = pgtx.QueryRow(ctx, `SELECT balance_minor FROM credit_accounts WHERE user_id = $1 AND currency = $2`, userForTopupClawback, curLabel).Scan(&curBal)
			s.enqueueCreditAdjustedMail(ctx, pgtx, userForTopupClawback, &wsID, "topup_refund_clawback:"+refID.String(), curLabel, -refundMinor, curBal, "充值账单 "+invNo+" 原路退款扣回余额")
		} else {
			newBal, lid, err := adjustUserCreditTx(ctx, pgtx, userForTopupClawback, &wsID, &invID, curLabel, -refundMinor, "admin_deduct", "充值账单 "+invNo+" 原路退款扣回余额："+reason, "staff", &p.StaffID)
			if err != nil {
				return "", err
			}
			s.enqueueCreditAdjustedMail(ctx, pgtx, userForTopupClawback, &wsID, "topup_refund_clawback:"+lid.String(), curLabel, -refundMinor, newBal, "充值账单 "+invNo+" 原路退款扣回余额")
		}
	} else if dest == "credit" {
		var ownerID uuid.UUID
		if err := pgtx.QueryRow(ctx, `SELECT user_id FROM members WHERE workspace_id = $1 AND role = 'owner' LIMIT 1`, wsID).Scan(&ownerID); err != nil {
			return "", err
		}
		newBal, lid, err := adjustUserCreditTx(ctx, pgtx, ownerID, &wsID, &invID, curLabel, refundMinor, "invoice_refund", reason, "staff", &p.StaffID)
		if err != nil {
			return "", err
		}
		s.enqueueCreditAdjustedMail(ctx, pgtx, ownerID, &wsID, "staff_refund_credit:"+lid.String(), curLabel, refundMinor, newBal, "账单退款入账："+reason)
	}
	if dest != "credit" {
		wsCopy := wsID
		_, _ = messaging.EnqueueWorkspaceOwnerMail(ctx, pgtx, s.Cipher, wsID, messaging.MailRequest{
			WorkspaceID: &wsCopy,
			TemplateKey: "refunded",
			BusinessKey: "staff_refunded:" + refID.String(),
			ActionURL:   s.workspaceURL(ctx, pgtx, wsID, "/billing"),
			Vars: map[string]string{
				"amount": fmt.Sprintf("%s %.2f", curLabel, float64(refundMinor)/100.0),
				"ref":    nonEmptyStr(invNo, invProviderRef),
			},
		})
	}
	return finalState, writeStaffAudit(ctx, pgtx, p, "staff.invoice_refunded", "invoice", &invID, requestID,
		map[string]any{"workspace_id": wsID.String(), "amount_minor": refundMinor, "total_refunded": newTotal, "destination": dest, "idempotency_key": reqIDKey, "reason": reason})
}

func isExactEmailQuery(lowerKW string) bool {
	return !strings.ContainsAny(lowerKW, "%_ ") && domainx.IsValidEmail(lowerKW)
}

// computeRefundCaps 返回外部实付总上限（cashCap）与总可退上限（totalRemaining），兼容迁移 014 前 paid_minor=0 的历史账单。
func computeRefundCaps(amountMinor, paidMinor, creditAppliedMinor, alreadyRefunded, alreadyCreditRefunded int64) (cashCap int64, totalRemaining int64) {
	if paidMinor == 0 && creditAppliedMinor == 0 && amountMinor > 0 {
		cashCap = amountMinor
	} else if paidMinor > 0 {
		cashCap = paidMinor
	}
	totalRemaining = amountMinor - alreadyRefunded
	if totalRemaining < 0 {
		totalRemaining = 0
	}
	_ = alreadyCreditRefunded
	return cashCap, totalRemaining
}

// --- 员工审计查询（仅 security） ---

// HandleListAudit 处理 GET /api/v1/staff/audit（支持 event/state/q/cursor/limit 游标分页）。
func (s *Service) HandleListAudit(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "security"); !ok {
		return
	}
	q := r.URL.Query()
	conds := []string{"1=1"}
	args := make([]any, 0, 6)
	addArg := func(v any) string {
		args = append(args, v)
		return fmt.Sprintf("$%d", len(args))
	}
	if eventFilter := strings.TrimSpace(q.Get("event")); eventFilter != "" {
		conds = append(conds, "event = "+addArg(eventFilter))
	} else if st := strings.TrimSpace(q.Get("state")); st != "" {
		conds = append(conds, "event = "+addArg(st))
	}
	if kw := strings.TrimSpace(q.Get("q")); kw != "" {
		ph := addArg("%" + strings.ToLower(kw) + "%")
		conds = append(conds, fmt.Sprintf("(LOWER(event) LIKE %s OR LOWER(actor_kind) LIKE %s OR LOWER(object_kind) LIKE %s OR LOWER(request_id) LIKE %s OR LOWER(COALESCE(object_id::text, '')) LIKE %s)", ph, ph, ph, ph, ph))
	}
	if curStr := strings.TrimSpace(q.Get("cursor")); curStr != "" {
		ct, cid, ok := decodeTimeIDCursor(curStr)
		if !ok {
			httpapi.WriteBadRequest(w, r, "分页游标（cursor）无效。", map[string]string{"cursor": "格式无效"})
			return
		}
		phT := addArg(ct)
		phID := addArg(cid)
		conds = append(conds, fmt.Sprintf("(created_at, id) < (%s, %s)", phT, phID))
	}
	limit := parsePageLimit(r)
	limitPH := addArg(limit + 1)

	rows, err := s.Pool.Query(r.Context(), fmt.Sprintf(`
		SELECT id, actor_kind, actor_id, event, object_kind, object_id, request_id, facts, created_at
		FROM audit_log
		WHERE %s
		ORDER BY created_at DESC, id DESC
		LIMIT %s
	`, strings.Join(conds, " AND "), limitPH), args...)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()

	type auditRow struct {
		eid                       uuid.UUID
		actorID, objID            *uuid.UUID
		actorKind, ev, objKind, r string
		factsBytes                []byte
		ts                        time.Time
	}
	list := make([]auditRow, 0)
	for rows.Next() {
		var ar auditRow
		if rows.Scan(&ar.eid, &ar.actorKind, &ar.actorID, &ar.ev, &ar.objKind, &ar.objID, &ar.r, &ar.factsBytes, &ar.ts) == nil {
			list = append(list, ar)
		}
	}
	var nextCursor any
	if len(list) > limit {
		list = list[:limit]
		last := list[len(list)-1]
		nextCursor = encodeTimeIDCursor(last.ts, last.eid)
	}
	items := make([]map[string]any, 0, len(list))
	for _, ar := range list {
		rawMap := map[string]any{}
		if len(ar.factsBytes) > 0 {
			_ = json.Unmarshal(ar.factsBytes, &rawMap)
		}
		factsMap := make(map[string]string, len(rawMap))
		for k, v := range rawMap {
			factsMap[k] = fmt.Sprintf("%v", v)
		}
		item := map[string]any{
			"id":          ar.eid.String(),
			"event":       ar.ev,
			"actor_kind":  ar.actorKind,
			"object_kind": ar.objKind,
			"request_id":  ar.r,
			"facts":       factsMap,
			"created_at":  ar.ts.UTC().Format(time.RFC3339),
		}
		if ar.actorID != nil {
			item["actor_id"] = ar.actorID.String()
		}
		if ar.objID != nil {
			item["object_id"] = ar.objID.String()
		}
		items = append(items, item)
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items, "next_cursor": nextCursor})
}

// --- 1. users（support/security 读，security 动作，super_admin 享完整邮箱/改名/手动验证/删除） ---

func (s *Service) HandleListUsers(w http.ResponseWriter, r *http.Request) {
	p, ok := requireAnyRole(w, r, "support", "security", "finance")
	if !ok {
		return
	}
	q := r.URL.Query()
	conds := []string{"1=1"}
	args := make([]any, 0, 6)
	addArg := func(v any) string {
		args = append(args, v)
		return fmt.Sprintf("$%d", len(args))
	}
	if st := strings.TrimSpace(q.Get("state")); st != "" {
		conds = append(conds, "u.state = "+addArg(st))
	}
	if kw := strings.TrimSpace(q.Get("q")); kw != "" {
		lowerKW := strings.ToLower(kw)
		ph := addArg("%" + lowerKW + "%")
		if p.Role == "super_admin" {
			conds = append(conds, fmt.Sprintf(`(
				LOWER(u.display_name) LIKE %s
				OR LOWER(u.id::text) LIKE %s
				OR EXISTS (SELECT 1 FROM user_emails ue2 WHERE ue2.user_id = u.id AND LOWER(ue2.address) LIKE %s)
			)`, ph, ph, ph))
		} else if isExactEmailQuery(lowerKW) {
			phExact := addArg(lowerKW)
			conds = append(conds, fmt.Sprintf(`(
				LOWER(u.display_name) LIKE %s
				OR LOWER(u.id::text) LIKE %s
				OR EXISTS (SELECT 1 FROM user_emails ue2 WHERE ue2.user_id = u.id AND LOWER(ue2.address) = %s)
			)`, ph, ph, phExact))
		} else {
			conds = append(conds, fmt.Sprintf(`(
				LOWER(u.display_name) LIKE %s
				OR LOWER(u.id::text) LIKE %s
			)`, ph, ph))
		}
	}
	if curStr := strings.TrimSpace(q.Get("cursor")); curStr != "" {
		ct, cid, ok := decodeTimeIDCursor(curStr)
		if !ok {
			httpapi.WriteBadRequest(w, r, "分页游标（cursor）无效。", map[string]string{"cursor": "格式无效"})
			return
		}
		phT := addArg(ct)
		phID := addArg(cid)
		conds = append(conds, fmt.Sprintf("(u.created_at, u.id) < (%s, %s)", phT, phID))
	}
	limit := parsePageLimit(r)
	limitPH := addArg(limit + 1)

	sqlStr := fmt.Sprintf(`
		SELECT u.id, u.display_name, u.state, u.created_at, u.auth_epoch,
		       COALESCE((
		           SELECT address FROM user_emails
		           WHERE user_id = u.id
		           ORDER BY is_primary DESC, (retired_at IS NULL) DESC, verified_at DESC NULLS LAST, id DESC
		           LIMIT 1
		       ), ''),
		       COALESCE((SELECT COUNT(*) FROM members m WHERE m.user_id = u.id), 0),
		       COALESCE((
		           SELECT pv.tier
		           FROM members m
		           JOIN workspaces w ON w.id = m.workspace_id
		           JOIN plan_versions pv ON pv.id = w.plan_id
		           WHERE m.user_id = u.id
		           ORDER BY CASE LOWER(pv.tier)
		               WHEN 'enterprise' THEN 5
		               WHEN 'business' THEN 4
		               WHEN 'pro' THEN 3
		               WHEN 'lite' THEN 2
		               WHEN 'free' THEN 1
		               ELSE 0 END DESC
		           LIMIT 1
		       ), 'free'),
		       COALESCE((SELECT balance_minor FROM credit_accounts ca WHERE ca.user_id = u.id AND UPPER(TRIM(ca.currency)) = 'CNY'), 0),
		       COALESCE((SELECT balance_minor FROM credit_accounts ca WHERE ca.user_id = u.id AND UPPER(TRIM(ca.currency)) = 'USD'), 0),
		       COALESCE((
		           SELECT COUNT(*) FROM invoices i
		           JOIN members m ON m.workspace_id = i.workspace_id AND m.role = 'owner'
		           WHERE m.user_id = u.id AND i.status IN ('unpaid', 'overdue')
		       ), 0)
		FROM users u
		WHERE %s
		ORDER BY u.created_at DESC, u.id DESC
		LIMIT %s
	`, strings.Join(conds, " AND "), limitPH)

	rows, err := s.Pool.Query(r.Context(), sqlStr, args...)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()
	type userListRow struct {
		id                 uuid.UUID
		name, st, email    string
		ts                 time.Time
		epoch              int
		workspaceCount     int64
		highestPlan        string
		creditCNY          int64
		creditUSD          int64
		unpaidInvoiceCount int64
	}
	list := make([]userListRow, 0)
	for rows.Next() {
		var u userListRow
		if rows.Scan(&u.id, &u.name, &u.st, &u.ts, &u.epoch, &u.email, &u.workspaceCount, &u.highestPlan, &u.creditCNY, &u.creditUSD, &u.unpaidInvoiceCount) == nil {
			list = append(list, u)
		}
	}
	var nextCursor any
	if len(list) > limit {
		list = list[:limit]
		last := list[len(list)-1]
		nextCursor = encodeTimeIDCursor(last.ts, last.id)
	}
	items := make([]map[string]any, 0, len(list))
	for _, u := range list {
		facts := map[string]string{
			"email_masked":         maskEmailShort(u.email),
			"auth_epoch":           strconv.Itoa(u.epoch),
			"workspace_count":      strconv.FormatInt(u.workspaceCount, 10),
			"highest_plan":         u.highestPlan,
			"credit_cny_minor":     strconv.FormatInt(u.creditCNY, 10),
			"credit_usd_minor":     strconv.FormatInt(u.creditUSD, 10),
			"unpaid_invoice_count": strconv.FormatInt(u.unpaidInvoiceCount, 10),
		}
		if p.Role == "super_admin" && u.email != "" {
			facts["email"] = u.email
		}
		items = append(items, map[string]any{
			"id":                   u.id.String(),
			"label":                u.name,
			"state":                u.st,
			"updated_at":           u.ts.UTC().Format(time.RFC3339),
			"facts":                facts,
			"workspace_count":      u.workspaceCount,
			"highest_plan":         u.highestPlan,
			"credit_cny_minor":     u.creditCNY,
			"credit_usd_minor":     u.creditUSD,
			"unpaid_invoice_count": u.unpaidInvoiceCount,
		})
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items, "next_cursor": nextCursor})
}

func (s *Service) HandleGetUser(w http.ResponseWriter, r *http.Request) {
	p, ok := requireAnyRole(w, r, "support", "security", "finance")
	if !ok {
		return
	}
	uid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var name, st, tz, email string
	var ts time.Time
	var epoch int
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT u.display_name, u.state, u.time_zone, u.created_at, u.auth_epoch,
		       COALESCE((
		           SELECT address FROM user_emails
		           WHERE user_id = u.id
		           ORDER BY is_primary DESC, (retired_at IS NULL) DESC, verified_at DESC NULLS LAST, id DESC
		           LIMIT 1
		       ), '')
		FROM users u
		WHERE u.id = $1
	`, uid).Scan(&name, &st, &tz, &ts, &epoch, &email); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	facts := map[string]string{"email_masked": maskEmailShort(email), "time_zone": tz, "auth_epoch": strconv.Itoa(epoch)}
	if p.Role == "super_admin" && email != "" {
		facts["email"] = email
	}
	httpx.WriteJSON(w, http.StatusOK, StaffRow{
		ID: uid.String(), Label: name, State: st, UpdatedAt: ts.UTC().Format(time.RFC3339),
		Facts: facts,
	})
}

func (s *Service) HandleActUser(w http.ResponseWriter, r *http.Request) {
	p, ok := requireAnyRole(w, r, "security")
	if !ok {
		return
	}
	uid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	input, ok := parseExtendedActionInput(w, r)
	if !ok {
		return
	}
	// super_admin 专属动作：手动验证邮箱 / 修改显示名 / 软删除注销
	if (input.Action == "verify_email" || input.Action == "update" || input.Action == "delete") && p.Role != "super_admin" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅超级管理员可执行该账号管理动作。")
		return
	}
	newState := ""
	switch input.Action {
	case "freeze", "suspend":
		newState = "suspended"
	case "restore":
		newState = "active"
	case "verify_email":
		newState = "active"
	case "update":
		if input.DisplayName == nil || strings.TrimSpace(*input.DisplayName) == "" || len([]rune(strings.TrimSpace(*input.DisplayName))) > 80 {
			httpapi.WriteBadRequest(w, r, "请提供 1–80 个字符的 display_name。", nil)
			return
		}
	case "delete":
		// DB 约束 users.state IN ('pending','active','suspended','closing','closed')，使用 'closed' 作为不可逆注销/软删终态
		newState = "closed"
	default:
		httpapi.WriteBadRequest(w, r, "不支持的账号处置动作。", nil)
		return
	}
	var resMsg = "账号状态已更新。"
	var wakeIDs []uuid.UUID
	var closeAssets privacy.CloseAssetsResult
	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		switch input.Action {
		case "update":
			dispName := strings.TrimSpace(*input.DisplayName)
			if err := pgtx.QueryRow(r.Context(), `
				UPDATE users SET display_name = $2 WHERE id = $1 RETURNING state
			`, uid, dispName).Scan(&newState); err != nil {
				return err
			}
			resMsg = "用户资料已更新。"
		case "verify_email":
			tag, err := pgtx.Exec(r.Context(), `
				UPDATE users SET state = 'active' WHERE id = $1 AND state <> 'closed'
			`, uid)
			if err != nil {
				return err
			}
			if tag.RowsAffected() == 0 {
				return pgx.ErrNoRows
			}
			// 若已有主邮箱则刷新验证时间；否则将最新未退役邮箱标为已验证主邮箱
			var hasPrimary bool
			_ = pgtx.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM user_emails WHERE user_id = $1 AND is_primary = true)`, uid).Scan(&hasPrimary)
			if hasPrimary {
				_, err = pgtx.Exec(r.Context(), `
					UPDATE user_emails SET verified_at = COALESCE(verified_at, now())
					WHERE user_id = $1 AND is_primary = true
				`, uid)
			} else {
				_, err = pgtx.Exec(r.Context(), `
					UPDATE user_emails SET verified_at = COALESCE(verified_at, now()), is_primary = true
					WHERE id = (SELECT id FROM user_emails WHERE user_id = $1 AND retired_at IS NULL ORDER BY id DESC LIMIT 1)
				`, uid)
			}
			if err != nil {
				return err
			}
			var primaryEmail string
			_ = pgtx.QueryRow(r.Context(), `
				SELECT address FROM user_emails
				WHERE user_id = $1 AND retired_at IS NULL
				ORDER BY is_primary DESC, verified_at DESC NULLS LAST, id DESC
				LIMIT 1
			`, uid).Scan(&primaryEmail)
			if _, _, _, err := workspaces.EnsurePersonalWorkspaceTx(r.Context(), pgtx, uid, s.Config.Region, primaryEmail); err != nil {
				return err
			}
			resMsg = "账号邮箱已手动核验并激活，默认个人空间已就绪。"
		case "delete":
			tag, err := pgtx.Exec(r.Context(), `
				UPDATE users SET state = 'closed', closed_at = COALESCE(closed_at, now()), auth_epoch = auth_epoch + 1
				WHERE id = $1
			`, uid)
			if err != nil {
				return err
			}
			if tag.RowsAffected() == 0 {
				return pgx.ErrNoRows
			}
			assets, err := privacy.ClosePersonalWorkspaceAndAssets(r.Context(), pgtx, uid)
			if err != nil {
				return err
			}
			closeAssets = assets
			resMsg = "用户账号已关闭并吊销全部活跃会话、API 密钥及个人空间边缘资源。"
			_, _ = messaging.EnqueueUserMail(r.Context(), pgtx, s.Cipher, uid, messaging.MailRequest{
				TemplateKey: "closed",
				BusinessKey: "account_closed:" + uid.String(),
				ActionURL:   s.webURL("/contact"),
				Vars:        map[string]string{"time": time.Now().UTC().Format("2006-01-02 15:04 UTC")},
			})
		default:
			tag, err := pgtx.Exec(r.Context(), `
				UPDATE users SET state = $2, auth_epoch = auth_epoch + CASE WHEN $2 = 'suspended' THEN 1 ELSE 0 END
				WHERE id = $1
			`, uid, newState)
			if err != nil {
				return err
			}
			if tag.RowsAffected() == 0 {
				return pgx.ErrNoRows
			}
			if newState == "suspended" {
				_, _ = pgtx.Exec(r.Context(), `UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, uid)
				// [P1] 同步暂停该用户的个人空间，并为空间下未删除资源递增 policy_version + 写 invalidate 变更 + 推送边缘唤醒
				wsRows, wsErr := pgtx.Query(r.Context(), `
					UPDATE workspaces SET state = 'suspended'
					WHERE personal_for = $1 AND state = 'active'
					RETURNING id
				`, uid)
				if wsErr != nil {
					return wsErr
				}
				var suspendedWSIDs []uuid.UUID
				for wsRows.Next() {
					var wid uuid.UUID
					if wsRows.Scan(&wid) == nil {
						suspendedWSIDs = append(suspendedWSIDs, wid)
					}
				}
				wsRows.Close()
				if wsRows.Err() != nil {
					return wsRows.Err()
				}
				if len(suspendedWSIDs) > 0 {
					resRows, rErr := pgtx.Query(r.Context(), `
						UPDATE resources
						SET policy_version = policy_version + 1, updated_at = now()
						WHERE workspace_id = ANY($1) AND deleted_at IS NULL
						RETURNING id, policy_version
					`, suspendedWSIDs)
					if rErr != nil {
						return rErr
					}
					type invRes struct {
						id  uuid.UUID
						ver int64
					}
					var invList []invRes
					for resRows.Next() {
						var ir invRes
						if resRows.Scan(&ir.id, &ir.ver) == nil {
							invList = append(invList, ir)
						}
					}
					resRows.Close()
					if resRows.Err() != nil {
						return resRows.Err()
					}
					for _, ir := range invList {
						if _, ecErr := pgtx.Exec(r.Context(), `
							INSERT INTO edge_changes (entity, entity_id, version, effect)
							VALUES ('resource', $1, $2, 'invalidate')
							ON CONFLICT (entity, entity_id, version) DO NOTHING
						`, ir.id, ir.ver); ecErr != nil {
							return ecErr
						}
						wakeIDs = append(wakeIDs, ir.id)
					}
				}
			}
		}
		facts := map[string]any{"state": newState, "reason": input.Reason}
		if input.DisplayName != nil {
			facts["display_name"] = strings.TrimSpace(*input.DisplayName)
		}
		if p.Role == "super_admin" {
			facts["super_admin_override"] = true
		}
		return writeStaffAudit(r.Context(), pgtx, p, "staff.user_"+input.Action, "user", &uid, logx.RequestIDFromContext(r.Context()), facts)
	})
	if txErr != nil {
		if errors.Is(txErr, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	if s.Redis != nil {
		for _, rid := range wakeIDs {
			_ = s.Redis.Publish(r.Context(), resources.EdgeWakeupChannel, rid.String()).Err()
		}
	}
	privacy.PublishEdgeInvalidations(r.Context(), s.Redis, closeAssets)
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"state": newState, "reason": resMsg})
}

// --- 2. workspaces（support/security/finance 读，security 动作） ---

func (s *Service) HandleListWorkspaces(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "support", "security", "finance"); !ok {
		return
	}
	q := r.URL.Query()
	conds := []string{"1=1"}
	args := make([]any, 0, 6)
	addArg := func(v any) string {
		args = append(args, v)
		return fmt.Sprintf("$%d", len(args))
	}
	if st := strings.TrimSpace(q.Get("state")); st != "" {
		conds = append(conds, "w.state = "+addArg(st))
	}
	if kw := strings.TrimSpace(q.Get("q")); kw != "" {
		ph := addArg("%" + strings.ToLower(kw) + "%")
		conds = append(conds, fmt.Sprintf("(LOWER(w.name) LIKE %s OR LOWER(w.slug) LIKE %s OR LOWER(w.id::text) LIKE %s)", ph, ph, ph))
	}
	if curStr := strings.TrimSpace(q.Get("cursor")); curStr != "" {
		ct, cid, ok := decodeTimeIDCursor(curStr)
		if !ok {
			httpapi.WriteBadRequest(w, r, "分页游标（cursor）无效。", map[string]string{"cursor": "格式无效"})
			return
		}
		phT := addArg(ct)
		phID := addArg(cid)
		conds = append(conds, fmt.Sprintf("(w.created_at, w.id) < (%s, %s)", phT, phID))
	}
	limit := parsePageLimit(r)
	limitPH := addArg(limit + 1)

	rows, err := s.Pool.Query(r.Context(), fmt.Sprintf(`
		SELECT w.id, w.name, w.slug, w.region, w.state, w.created_at, pv.tier
		FROM workspaces w JOIN plan_versions pv ON pv.id = w.plan_id
		WHERE %s
		ORDER BY w.created_at DESC, w.id DESC
		LIMIT %s
	`, strings.Join(conds, " AND "), limitPH), args...)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()
	type wsListRow struct {
		wid                          uuid.UUID
		name, slug, region, st, tier string
		ts                           time.Time
	}
	list := make([]wsListRow, 0)
	for rows.Next() {
		var wr wsListRow
		if rows.Scan(&wr.wid, &wr.name, &wr.slug, &wr.region, &wr.st, &wr.ts, &wr.tier) == nil {
			list = append(list, wr)
		}
	}
	var nextCursor any
	if len(list) > limit {
		list = list[:limit]
		last := list[len(list)-1]
		nextCursor = encodeTimeIDCursor(last.ts, last.wid)
	}
	items := make([]StaffRow, 0, len(list))
	for _, wr := range list {
		items = append(items, StaffRow{
			ID: wr.wid.String(), Label: wr.name, State: wr.st, UpdatedAt: wr.ts.UTC().Format(time.RFC3339),
			Facts: map[string]string{"slug": wr.slug, "region": wr.region, "tier": wr.tier},
		})
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items, "next_cursor": nextCursor})
}

func (s *Service) HandleGetWorkspace(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "support", "security", "finance"); !ok {
		return
	}
	wid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var name, slug, region, st, tier string
	var ts time.Time
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT w.name, w.slug, w.region, w.state, w.created_at, pv.tier
		FROM workspaces w JOIN plan_versions pv ON pv.id = w.plan_id WHERE w.id = $1
	`, wid).Scan(&name, &slug, &region, &st, &ts, &tier); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, StaffRow{
		ID: wid.String(), Label: name, State: st, UpdatedAt: ts.UTC().Format(time.RFC3339),
		Facts: map[string]string{"slug": slug, "region": region, "tier": tier},
	})
}

func (s *Service) HandleActWorkspace(w http.ResponseWriter, r *http.Request) {
	p, ok := requireAnyRole(w, r, "security")
	if !ok {
		return
	}
	wid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	input, ok := parseExtendedActionInput(w, r)
	if !ok {
		return
	}
	if (input.Action == "set_plan" || input.Action == "set_slug" || input.Action == "update" || input.Action == "delete") && p.Role != "super_admin" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅超级管理员可执行该工作空间管理动作。")
		return
	}
	newState := ""
	normalizedSlug := ""
	switch input.Action {
	case "suspend":
		newState = "suspended"
	case "release", "restore":
		newState = "active"
	case "delete":
		newState = "closed"
	case "set_plan":
		if input.PlanTier == nil || strings.TrimSpace(*input.PlanTier) == "" {
			httpapi.WriteBadRequest(w, r, "请提供目标套餐档位（plan_tier）。", nil)
			return
		}
	case "set_slug":
		if input.Slug == nil || strings.TrimSpace(*input.Slug) == "" {
			httpapi.WriteBadRequest(w, r, "请提供新的工作空间标识（slug）。", map[string]string{"slug": "必填"})
			return
		}
		normalizedSlug = strings.ToLower(strings.TrimSpace(*input.Slug))
		if !isValidWorkspaceSlug(normalizedSlug) {
			httpapi.WriteBadRequest(w, r, "工作空间标识（slug）须为 3–50 位小写字母、数字或连字符，且首尾必须为字母或数字。", map[string]string{"slug": "格式无效"})
			return
		}
		if reservedWorkspaceSlugs[normalizedSlug] {
			httpapi.WriteBadRequest(w, r, "该标识为系统保留词，请更换其他标识。", map[string]string{"slug": "系统保留词"})
			return
		}
	case "update":
		if input.Name == nil || strings.TrimSpace(*input.Name) == "" || len([]rune(strings.TrimSpace(*input.Name))) > 100 {
			httpapi.WriteBadRequest(w, r, "请提供 1–100 个字符的工作空间名称（name）。", nil)
			return
		}
	default:
		httpapi.WriteBadRequest(w, r, "不支持的工作空间处置动作。", nil)
		return
	}
	var wakeIDs []uuid.UUID
	errPlanNotFound := errors.New("plan_not_found")
	errSlugTaken := errors.New("slug_taken")
	var oldSlug string
	var resMsg = "工作空间状态已更新。"
	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		switch input.Action {
		case "set_plan":
			tier := strings.ToLower(strings.TrimSpace(*input.PlanTier))
			var planID uuid.UUID
			if err := pgtx.QueryRow(r.Context(), `
				SELECT id FROM plan_versions WHERE tier = $1 ORDER BY revision DESC LIMIT 1
			`, tier).Scan(&planID); err != nil {
				return errPlanNotFound
			}
			if err := pgtx.QueryRow(r.Context(), `
				UPDATE workspaces SET plan_id = $2 WHERE id = $1 RETURNING state
			`, wid, planID).Scan(&newState); err != nil {
				return err
			}
			resMsg = "工作空间套餐档位已更新为 " + tier + "。"
		case "set_slug":
			if err := pgtx.QueryRow(r.Context(), `SELECT slug, state FROM workspaces WHERE id = $1 FOR UPDATE`, wid).Scan(&oldSlug, &newState); err != nil {
				return err
			}
			var taken bool
			if err := pgtx.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM workspaces WHERE slug = $1 AND id <> $2)`, normalizedSlug, wid).Scan(&taken); err != nil {
				return err
			}
			if taken {
				return errSlugTaken
			}
			if _, err := pgtx.Exec(r.Context(), `UPDATE workspaces SET slug = $2 WHERE id = $1`, wid, normalizedSlug); err != nil {
				var pgErr *pgconn.PgError
				if errors.As(err, &pgErr) && pgErr.Code == "23505" {
					return errSlugTaken
				}
				return err
			}
			resMsg = "工作空间标识（slug）已更新为 " + normalizedSlug + "。"
		case "update":
			wsName := strings.TrimSpace(*input.Name)
			if err := pgtx.QueryRow(r.Context(), `
				UPDATE workspaces SET name = $2 WHERE id = $1 RETURNING state
			`, wid, wsName).Scan(&newState); err != nil {
				return err
			}
			resMsg = "工作空间名称已更新。"
		default:
			tag, err := pgtx.Exec(r.Context(), `UPDATE workspaces SET state = $2 WHERE id = $1`, wid, newState)
			if err != nil {
				return err
			}
			if tag.RowsAffected() == 0 {
				return pgx.ErrNoRows
			}
			// ENG-P0-03：封禁/解封/关闭工作空间时同步写入所有未删除资源的 edge_changes，使边缘网关立即停发/恢复
			rows, err := pgtx.Query(r.Context(), `
				SELECT id, state, review, policy_version FROM resources
				WHERE workspace_id = $1 AND deleted_at IS NULL FOR UPDATE
			`, wid)
			if err != nil {
				return err
			}
			type rItem struct {
				id     uuid.UUID
				state  string
				review string
				pv     int64
			}
			var list []rItem
			for rows.Next() {
				var it rItem
				if scanErr := rows.Scan(&it.id, &it.state, &it.review, &it.pv); scanErr != nil {
					rows.Close()
					return scanErr
				}
				list = append(list, it)
			}
			if rowsErr := rows.Err(); rowsErr != nil {
				rows.Close()
				return rowsErr
			}
			rows.Close()
			for _, it := range list {
				eff := "invalidate"
				if newState == "active" && it.state == "active" && it.review == "approved" {
					eff = "upsert"
				}
				newPV := it.pv + 1
				if _, err := pgtx.Exec(r.Context(), `UPDATE resources SET policy_version = $2, updated_at = now() WHERE id = $1`, it.id, newPV); err != nil {
					return err
				}
				if _, err := pgtx.Exec(r.Context(), `
					INSERT INTO edge_changes (entity, entity_id, version, effect)
					VALUES ('resource', $1, $2, $3) ON CONFLICT (entity, entity_id, version) DO NOTHING
				`, it.id, newPV, eff); err != nil {
					return err
				}
				wakeIDs = append(wakeIDs, it.id)
			}
			if input.Action == "delete" {
				_, _ = pgtx.Exec(r.Context(), `UPDATE api_keys SET revoked_at = now() WHERE workspace_id = $1 AND revoked_at IS NULL`, wid)
				_, _ = pgtx.Exec(r.Context(), `
					UPDATE invitations SET revoked_at = now()
					WHERE workspace_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL
				`, wid)
				resMsg = "工作空间已关闭，已吊销全部 API 密钥与待接受邀请并下线边缘资源。"
			}
		}
		facts := map[string]any{"state": newState, "reason": input.Reason}
		if input.PlanTier != nil {
			facts["plan_tier"] = strings.ToLower(strings.TrimSpace(*input.PlanTier))
		}
		if input.Name != nil {
			facts["name"] = strings.TrimSpace(*input.Name)
		}
		if input.Action == "set_slug" {
			facts["old_slug"] = oldSlug
			facts["slug"] = normalizedSlug
		}
		if input.Action == "set_plan" || input.Action == "set_slug" || input.Action == "update" || input.Action == "delete" {
			facts["super_admin_override"] = true
		}
		return writeStaffAudit(r.Context(), pgtx, p, "staff.workspace_"+input.Action, "workspace", &wid, logx.RequestIDFromContext(r.Context()), facts)
	})
	if txErr != nil {
		if errors.Is(txErr, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		if errors.Is(txErr, errPlanNotFound) {
			httpapi.WriteBadRequest(w, r, "无效的套餐档位，仅支持 free/lite/pro/business/enterprise。", nil)
			return
		}
		if errors.Is(txErr, errSlugTaken) {
			httpapi.WriteConflict(w, r, "slug_taken", "工作空间标识已被占用", "该 slug 已被其他工作空间使用，请更换后重试。")
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	if s.Redis != nil {
		for _, rid := range wakeIDs {
			_ = s.Redis.Publish(r.Context(), resources.EdgeWakeupChannel, rid.String()).Err()
		}
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"state": newState, "reason": resMsg})
}

// --- 3. resources（review / security） ---

func (s *Service) HandleListResources(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "review", "security"); !ok {
		return
	}
	q := r.URL.Query()
	conds := []string{"1=1"}
	args := make([]any, 0, 6)
	addArg := func(v any) string {
		args = append(args, v)
		return fmt.Sprintf("$%d", len(args))
	}
	if st := strings.TrimSpace(q.Get("state")); st != "" {
		ph := addArg(st)
		conds = append(conds, fmt.Sprintf("(r.review = %s OR r.state = %s)", ph, ph))
	}
	if kw := strings.TrimSpace(q.Get("q")); kw != "" {
		ph := addArg("%" + strings.ToLower(kw) + "%")
		conds = append(conds, fmt.Sprintf("(LOWER(r.title) LIKE %s OR LOWER(r.kind) LIKE %s OR LOWER(w.slug) LIKE %s OR LOWER(r.id::text) LIKE %s)", ph, ph, ph, ph))
	}
	if curStr := strings.TrimSpace(q.Get("cursor")); curStr != "" {
		ct, cid, ok := decodeTimeIDCursor(curStr)
		if !ok {
			httpapi.WriteBadRequest(w, r, "分页游标（cursor）无效。", map[string]string{"cursor": "格式无效"})
			return
		}
		phT := addArg(ct)
		phID := addArg(cid)
		conds = append(conds, fmt.Sprintf("(r.updated_at, r.id) < (%s, %s)", phT, phID))
	}
	limit := parsePageLimit(r)
	limitPH := addArg(limit + 1)

	rows, err := s.Pool.Query(r.Context(), fmt.Sprintf(`
		SELECT r.id, r.kind, r.title, r.state, r.review, r.updated_at, w.slug
		FROM resources r JOIN workspaces w ON w.id = r.workspace_id
		WHERE %s
		ORDER BY r.updated_at DESC, r.id DESC
		LIMIT %s
	`, strings.Join(conds, " AND "), limitPH), args...)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()
	type resListRow struct {
		rid                        uuid.UUID
		kind, title, st, rev, slug string
		ts                         time.Time
	}
	list := make([]resListRow, 0)
	for rows.Next() {
		var rr resListRow
		if rows.Scan(&rr.rid, &rr.kind, &rr.title, &rr.st, &rr.rev, &rr.ts, &rr.slug) == nil {
			list = append(list, rr)
		}
	}
	var nextCursor any
	if len(list) > limit {
		list = list[:limit]
		last := list[len(list)-1]
		nextCursor = encodeTimeIDCursor(last.ts, last.rid)
	}
	items := make([]StaffRow, 0, len(list))
	for _, rr := range list {
		label := rr.title
		if label == "" {
			label = rr.kind + " 资源"
		}
		items = append(items, StaffRow{
			ID: rr.rid.String(), Label: label, State: rr.rev, UpdatedAt: rr.ts.UTC().Format(time.RFC3339),
			Facts: map[string]string{"kind": rr.kind, "owner_state": rr.st, "workspace": rr.slug},
		})
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items, "next_cursor": nextCursor})
}

func (s *Service) HandleGetResource(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "review", "security"); !ok {
		return
	}
	rid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var kind, title, st, rev, wsSlug string
	var ts time.Time
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT r.kind, r.title, r.state, r.review, r.updated_at, w.slug
		FROM resources r JOIN workspaces w ON w.id = r.workspace_id WHERE r.id = $1
	`, rid).Scan(&kind, &title, &st, &rev, &ts, &wsSlug); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, StaffRow{
		ID: rid.String(), Label: title, State: rev, UpdatedAt: ts.UTC().Format(time.RFC3339),
		Facts: map[string]string{"kind": kind, "owner_state": st, "workspace": wsSlug},
	})
}

func (s *Service) HandleActResource(w http.ResponseWriter, r *http.Request) {
	p, ok := requireAnyRole(w, r, "review", "security")
	if !ok {
		return
	}
	rid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	input, ok := parseDecisionInput(w, r)
	if !ok {
		return
	}
	if input.Action == "delete" && p.Role != "super_admin" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅超级管理员可直接删除资源。")
		return
	}
	newRev := ""
	switch input.Action {
	case "suspend", "reject":
		newRev = "blocked"
	case "restore", "approve":
		newRev = "approved"
	case "delete":
		newRev = "deleted"
	default:
		httpapi.WriteBadRequest(w, r, "不支持的资源处置动作。", nil)
		return
	}
	var reviewOfID *uuid.UUID
	if input.ReviewOf != nil && strings.TrimSpace(*input.ReviewOf) != "" {
		parsed, err := uuid.Parse(strings.TrimSpace(*input.ReviewOf))
		if err != nil {
			httpapi.WriteBadRequest(w, r, "复核原动作编号无效。", map[string]string{"review_of": "编号无效"})
			return
		}
		reviewOfID = &parsed
	}
	errReviewRequired := errors.New("review_required")
	errReviewTargetNotFound := errors.New("review_target_not_found")
	errReviewActionInvalid := errors.New("review_action_invalid")
	errSelfReview := errors.New("self_review_forbidden")
	errSystemActionReview := errors.New("system_action_review_super_admin_only")
	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		var wsID, createdBy uuid.UUID
		var curKind, curState, curReview string
		var curPolicyVer int64
		if err := pgtx.QueryRow(r.Context(), `SELECT workspace_id, created_by, kind, state, review, policy_version FROM resources WHERE id = $1 FOR UPDATE`, rid).Scan(&wsID, &createdBy, &curKind, &curState, &curReview, &curPolicyVer); err != nil {
			return err
		}
		isUnblock := curReview == "blocked" && (input.Action == "restore" || input.Action == "approve")
		superAdminOverride := false
		if isUnblock {
			if reviewOfID == nil && p.Role != "super_admin" {
				return errReviewRequired
			}
			if reviewOfID != nil {
				var origObjKind, origAction string
				var origObjID uuid.UUID
				var origAgent, origReviewedBy *uuid.UUID
				if err := pgtx.QueryRow(r.Context(), `
					SELECT object_kind, object_id, action, agent_id, reviewed_by
					FROM moderation_actions WHERE id = $1 FOR UPDATE
				`, *reviewOfID).Scan(&origObjKind, &origObjID, &origAction, &origAgent, &origReviewedBy); err != nil {
					if errors.Is(err, pgx.ErrNoRows) {
						return errReviewTargetNotFound
					}
					return err
				}
				if origObjKind != "resource" || origObjID != rid {
					return errReviewTargetNotFound
				}
				if origReviewedBy != nil || !isSuspendModerationAction(origAction) {
					return errReviewActionInvalid
				}
				if origAgent == nil {
					if p.Role != "super_admin" {
						return errSystemActionReview
					}
					superAdminOverride = true
				} else if *origAgent == p.StaffID {
					if p.Role != "super_admin" {
						return errSelfReview
					}
					superAdminOverride = true
				}
				revTag, err := pgtx.Exec(r.Context(), `UPDATE moderation_actions SET reviewed_by = $2 WHERE id = $1 AND reviewed_by IS NULL`, *reviewOfID, p.StaffID)
				if err != nil {
					return err
				}
				if revTag.RowsAffected() != 1 {
					return errReviewActionInvalid
				}
			} else if p.Role == "super_admin" {
				superAdminOverride = true
			}
		}
		newPolicyVer := curPolicyVer + 1
		effect := "invalidate"
		nextStateForHook := curState
		if input.Action == "delete" {
			nextStateForHook = "deleted"
			if _, err := pgtx.Exec(r.Context(), `
				UPDATE resources SET state = 'deleted', deleted_at = COALESCE(deleted_at, now()), policy_version = $2, updated_at = now()
				WHERE id = $1
			`, rid, newPolicyVer); err != nil {
				return err
			}
		} else {
			// P1-6：审核通过时若原 state='draft' 则自动上线为 'active' 并推送 'upsert'；
			// 严守 AT-034：原 state='paused' 绝不能被改为 'active'！
			nextState := curState
			if newRev == "approved" {
				nextState, effect = resolveResourceApproveTransition(curState)
			}
			nextStateForHook = nextState
			if _, err := pgtx.Exec(r.Context(), `UPDATE resources SET state = $2, review = $3, policy_version = $4, updated_at = now() WHERE id = $1`, rid, nextState, newRev, newPolicyVer); err != nil {
				return err
			}
		}
		_, _ = pgtx.Exec(r.Context(), `
			INSERT INTO edge_changes (entity, entity_id, version, effect)
			VALUES ('resource', $1, $2, $3) ON CONFLICT (entity, entity_id, version) DO NOTHING
		`, rid, newPolicyVer, effect)
		whEvent := webhooks.EventResourceUpdated
		whKey := webhooks.ResourceUpdatedPolicyKey(rid, newPolicyVer)
		if input.Action == "delete" {
			whEvent = webhooks.EventResourceDeleted
			whKey = webhooks.ResourceDeletedKey(rid, newPolicyVer)
		}
		if err := s.emitWebhook(r.Context(), pgtx, wsID, whEvent, whKey, map[string]any{
			"event":          whEvent,
			"workspace_id":   wsID.String(),
			"resource_id":    rid.String(),
			"resource_type":  curKind,
			"status":         nextStateForHook,
			"review":         newRev,
			"policy_version": newPolicyVer,
		}); err != nil {
			return err
		}
		if input.Action == "suspend" || input.Action == "reject" {
			_, _ = pgtx.Exec(r.Context(), `
				INSERT INTO moderation_actions (id, object_kind, object_id, action, reason, agent_id)
				VALUES ($1, 'resource', $2, $3, $4, $5)
			`, id.NewV7(), rid, input.Action, input.Reason, p.StaffID)
			s.notifyResourceMail(r.Context(), pgtx, wsID, createdBy, "restricted",
				fmt.Sprintf("staff_res_restricted:%s:%d", rid.String(), newPolicyVer),
				s.appURL("/appeals"),
				map[string]string{"ref": rid.String()[:8], "reason": input.Reason},
			)
		} else if input.Action == "restore" || input.Action == "approve" {
			s.notifyResourceMail(r.Context(), pgtx, wsID, createdBy, "restored",
				fmt.Sprintf("staff_res_restored:%s:%d", rid.String(), newPolicyVer),
				s.workspaceURL(r.Context(), pgtx, wsID, "/resources"),
				map[string]string{"ref": rid.String()[:8]},
			)
		}
		facts := map[string]any{"review": newRev, "prev_review": curReview, "reason": input.Reason}
		if input.Action == "delete" || superAdminOverride {
			facts["super_admin_override"] = true
		}
		return writeStaffAudit(r.Context(), pgtx, p, "staff.resource_"+input.Action, "resource", &rid, logx.RequestIDFromContext(r.Context()), facts)
	})
	if txErr != nil {
		if errors.Is(txErr, errReviewRequired) {
			httpapi.WriteConflict(w, r, "review_required", "解除封禁需双人复核", "非超级管理员解除已封禁资源时必须关联原封禁动作编号（review_of）完成双人复核。")
			return
		}
		if errors.Is(txErr, errReviewActionInvalid) {
			httpapi.WriteConflict(w, r, "review_action_invalid", "复核原动作无效", "复核目标必须是尚未复核过的封禁（suspend）或驳回（reject）动作。")
			return
		}
		if errors.Is(txErr, errReviewTargetNotFound) {
			httpapi.WriteBadRequest(w, r, "复核原动作不存在或不属于当前资源。", map[string]string{"review_of": "归属无效"})
			return
		}
		if errors.Is(txErr, errSystemActionReview) {
			httpapi.WriteForbidden(w, r, "system_action_review_super_admin_only", "系统自动处置需超管复核", "由系统自动生成的封禁或驳回动作仅允许超级管理员复核解除。")
			return
		}
		if errors.Is(txErr, errSelfReview) {
			httpapi.WriteConflict(w, r, "self_review_forbidden", "禁止自审自复核", "高影响处置必须由另一位有权员工完成复核。")
			return
		}
		if errors.Is(txErr, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	if s.Redis != nil {
		_ = s.Redis.Publish(r.Context(), resources.EdgeWakeupChannel, rid.String()).Err()
	}
	msg := "资源审核状态已更新。"
	if input.Action == "delete" {
		msg = "资源已删除并从边缘网关下线。"
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"state": newRev, "reason": msg})
}

// --- 4. domains（ops 读/处置，super_admin 新增平台共享域） ---

func domainScopeFromWS(wsID *uuid.UUID) string {
	if wsID == nil {
		return "platform"
	}
	return "custom"
}

func buildDomainFacts(wsID *uuid.UUID, purp, reg, prov string, defURL, nfURL *string, verifiedAt *time.Time) map[string]string {
	facts := map[string]string{
		"scope":    domainScopeFromWS(wsID),
		"purpose":  purp,
		"region":   reg,
		"provider": prov,
	}
	if defURL != nil && strings.TrimSpace(*defURL) != "" {
		facts["default_url"] = strings.TrimSpace(*defURL)
	}
	if nfURL != nil && strings.TrimSpace(*nfURL) != "" {
		facts["not_found_url"] = strings.TrimSpace(*nfURL)
	}
	if verifiedAt != nil {
		facts["verified_at"] = verifiedAt.UTC().Format(time.RFC3339)
	}
	return facts
}

type staffDomainCursor struct {
	P  int       `json:"p"` // 0: platform (workspace_id IS NULL), 1: custom
	T  time.Time `json:"t"`
	ID string    `json:"id"`
}

func encodeDomainCursor(isPlatform bool, t time.Time, did uuid.UUID) string {
	p := 1
	if isPlatform {
		p = 0
	}
	b, _ := json.Marshal(staffDomainCursor{P: p, T: t.UTC(), ID: did.String()})
	return base64.RawURLEncoding.EncodeToString(b)
}

func decodeDomainCursor(raw string) (int, time.Time, uuid.UUID, bool) {
	b, err := base64.RawURLEncoding.DecodeString(strings.TrimSpace(raw))
	if err != nil {
		return 0, time.Time{}, uuid.Nil, false
	}
	var c staffDomainCursor
	if err := json.Unmarshal(b, &c); err != nil || c.T.IsZero() {
		return 0, time.Time{}, uuid.Nil, false
	}
	uid, err := uuid.Parse(strings.TrimSpace(c.ID))
	if err != nil {
		return 0, time.Time{}, uuid.Nil, false
	}
	return c.P, c.T.UTC(), uid, true
}

func (s *Service) HandleListDomains(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "ops"); !ok {
		return
	}
	q := r.URL.Query()
	conds := []string{"1=1"}
	args := make([]any, 0, 7)
	addArg := func(v any) string {
		args = append(args, v)
		return fmt.Sprintf("$%d", len(args))
	}
	if st := strings.TrimSpace(q.Get("state")); st != "" {
		conds = append(conds, "state = "+addArg(st))
	}
	if kw := strings.TrimSpace(q.Get("q")); kw != "" {
		ph := addArg("%" + strings.ToLower(kw) + "%")
		conds = append(conds, fmt.Sprintf("(LOWER(hostname) LIKE %s OR LOWER(purpose) LIKE %s OR LOWER(region) LIKE %s OR LOWER(id::text) LIKE %s)", ph, ph, ph, ph))
	}
	if curStr := strings.TrimSpace(q.Get("cursor")); curStr != "" {
		cp, ct, cid, ok := decodeDomainCursor(curStr)
		if !ok {
			httpapi.WriteBadRequest(w, r, "分页游标（cursor）无效。", map[string]string{"cursor": "格式无效"})
			return
		}
		phP := addArg(cp)
		phT := addArg(ct)
		phID := addArg(cid)
		conds = append(conds, fmt.Sprintf("((CASE WHEN workspace_id IS NULL THEN 0 ELSE 1 END) > %s OR ((CASE WHEN workspace_id IS NULL THEN 0 ELSE 1 END) = %s AND (created_at, id) < (%s, %s)))", phP, phP, phT, phID))
	}
	limit := parsePageLimit(r)
	limitPH := addArg(limit + 1)

	rows, err := s.Pool.Query(r.Context(), fmt.Sprintf(`
		SELECT id, workspace_id, hostname, purpose, region, provider, state, default_url, not_found_url, verified_at, created_at
		FROM domains
		WHERE %s
		ORDER BY (CASE WHEN workspace_id IS NULL THEN 0 ELSE 1 END) ASC, created_at DESC, id DESC
		LIMIT %s
	`, strings.Join(conds, " AND "), limitPH), args...)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()
	type domListRow struct {
		did                       uuid.UUID
		wsID                      *uuid.UUID
		host, purp, reg, prov, st string
		defURL, nfURL             *string
		verifiedAt                *time.Time
		ts                        time.Time
	}
	list := make([]domListRow, 0)
	for rows.Next() {
		var dr domListRow
		if rows.Scan(&dr.did, &dr.wsID, &dr.host, &dr.purp, &dr.reg, &dr.prov, &dr.st, &dr.defURL, &dr.nfURL, &dr.verifiedAt, &dr.ts) == nil {
			list = append(list, dr)
		}
	}
	var nextCursor any
	if len(list) > limit {
		list = list[:limit]
		last := list[len(list)-1]
		nextCursor = encodeDomainCursor(last.wsID == nil, last.ts, last.did)
	}
	items := make([]StaffRow, 0, len(list))
	for _, dr := range list {
		items = append(items, StaffRow{
			ID: dr.did.String(), Label: dr.host, State: dr.st, UpdatedAt: dr.ts.UTC().Format(time.RFC3339),
			Facts: buildDomainFacts(dr.wsID, dr.purp, dr.reg, dr.prov, dr.defURL, dr.nfURL, dr.verifiedAt),
		})
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items, "next_cursor": nextCursor})
}

// CreatePlatformDomainInput 为超级管理员添加平台共享域名入参（POST /api/v1/staff/domains）。
type CreatePlatformDomainInput struct {
	Hostname    string  `json:"hostname"`
	Purpose     string  `json:"purpose"`
	Region      string  `json:"region"`
	State       string  `json:"state"`
	DefaultURL  *string `json:"default_url,omitempty"`
	NotFoundURL *string `json:"not_found_url,omitempty"`
	Reason      *string `json:"reason,omitempty"`
}

func (s *Service) controlPlaneHosts() []string {
	var hosts []string
	for _, raw := range []string{s.Config.WebOrigin, s.Config.AppOrigin, s.Config.StaffOrigin} {
		if u, err := url.Parse(strings.TrimSpace(raw)); err == nil && u.Hostname() != "" {
			hosts = append(hosts, strings.ToLower(strings.TrimSuffix(u.Hostname(), ".")))
		}
	}
	return hosts
}

func validateOptionalDomainFallbackURL(raw *string, hostname, fieldLabel string) (*string, error) {
	if raw == nil || strings.TrimSpace(*raw) == "" {
		return nil, nil
	}
	v := strings.TrimSpace(*raw)
	if strings.ContainsAny(v, " \t\r\n") {
		return nil, fmt.Errorf("%s 不允许包含空白字符或换行", fieldLabel)
	}
	u, err := url.Parse(v)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil {
		return nil, fmt.Errorf("%s 须为合法的 http:// 或 https:// 网址", fieldLabel)
	}
	if strings.EqualFold(strings.TrimSuffix(u.Hostname(), "."), hostname) {
		return nil, fmt.Errorf("%s 不能指向当前域名 %s 自身", fieldLabel, hostname)
	}
	return &v, nil
}

// HandleCreateDomain 处理 POST /api/v1/staff/domains（仅 super_admin，新增平台共享短链/文件/主页域名）。
func (s *Service) HandleCreateDomain(w http.ResponseWriter, r *http.Request) {
	p, ok := s.requireSuperAdmin(w, r)
	if !ok {
		return
	}
	var input CreatePlatformDomainInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "平台共享域名参数无效："+err.Error(), nil)
		return
	}
	hostname, err := domains.NormalizeHostname(input.Hostname)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), map[string]string{"hostname": err.Error()})
		return
	}
	for _, ctrl := range s.controlPlaneHosts() {
		if hostname == ctrl {
			httpapi.WriteBadRequest(w, r, "平台共享域名不能与官网、控制台或运营后台控制面域名相同。", map[string]string{"hostname": "与控制面域名冲突"})
			return
		}
	}

	purpose := strings.ToLower(strings.TrimSpace(input.Purpose))
	if purpose == "" {
		purpose = "short"
	}
	switch purpose {
	case "short", "file", "bio":
	default:
		httpapi.WriteBadRequest(w, r, "域名用途仅支持 short（短链域）、file（文件域）或 bio（主页域）。", map[string]string{"purpose": "用途无效"})
		return
	}

	region := strings.ToLower(strings.TrimSpace(input.Region))
	if region == "" {
		region = strings.ToLower(strings.TrimSpace(s.Config.Region))
	}
	if region == "" {
		region = "global"
	}
	if region != "global" && region != "cn" {
		httpapi.WriteBadRequest(w, r, "服务区域仅支持 global（全球区域）或 cn（中国内地）。", map[string]string{"region": "区域无效"})
		return
	}

	state := strings.ToLower(strings.TrimSpace(input.State))
	if state == "" {
		state = "active"
	}
	if state != "active" && state != "pending" {
		httpapi.WriteBadRequest(w, r, "初始状态仅支持 active（正常分发）或 pending（待验证）。", map[string]string{"state": "状态无效"})
		return
	}

	defaultURL, err := validateOptionalDomainFallbackURL(input.DefaultURL, hostname, "默认跳转地址（default_url）")
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), map[string]string{"default_url": err.Error()})
		return
	}
	notFoundURL, err := validateOptionalDomainFallbackURL(input.NotFoundURL, hostname, "404 回落地址（not_found_url）")
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), map[string]string{"not_found_url": err.Error()})
		return
	}

	reason := "添加平台共享域名"
	if input.Reason != nil && strings.TrimSpace(*input.Reason) != "" {
		reason = strings.TrimSpace(*input.Reason)
	}

	did := id.NewV7()
	errDomainExists := errors.New("domain_exists")
	var createdAt time.Time
	var verifiedAt *time.Time

	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		var exists bool
		if err := pgtx.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM domains WHERE hostname = $1)`, hostname).Scan(&exists); err != nil {
			return err
		}
		if exists {
			return errDomainExists
		}
		var verAtArg any
		if state == "active" {
			now := time.Now().UTC()
			verAtArg = now
			verifiedAt = &now
		} else {
			verifiedAt = nil
		}
		if err := pgtx.QueryRow(r.Context(), `
			INSERT INTO domains (id, workspace_id, hostname, purpose, region, provider, state, verified_at, default_url, not_found_url, version)
			VALUES ($1, NULL, $2, $3, $4, 'platform', $5, $6, $7, $8, 1)
			RETURNING created_at
		`, did, hostname, purpose, region, state, verAtArg, defaultURL, notFoundURL).Scan(&createdAt); err != nil {
			var pgErr *pgconn.PgError
			if errors.As(err, &pgErr) && pgErr.Code == "23505" {
				return errDomainExists
			}
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO edge_changes (entity, entity_id, version, effect)
			VALUES ('domain', $1, 1, 'upsert')
			ON CONFLICT (entity, entity_id, version) DO NOTHING
		`, did); err != nil {
			return err
		}
		facts := map[string]any{
			"hostname":             hostname,
			"scope":                "platform",
			"purpose":              purpose,
			"region":               region,
			"state":                state,
			"reason":               reason,
			"super_admin_override": true,
		}
		return writeStaffAudit(r.Context(), pgtx, p, "staff.domain_created", "domain", &did, logx.RequestIDFromContext(r.Context()), facts)
	})
	if txErr != nil {
		if errors.Is(txErr, errDomainExists) {
			httpapi.WriteConflict(w, r, "domain_exists", "域名已存在", "该域名已在平台中登记，请勿重复添加。")
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	if s.Redis != nil {
		_ = s.Redis.Publish(r.Context(), resources.EdgeWakeupChannel, did.String()).Err()
	}

	httpx.WriteJSON(w, http.StatusCreated, StaffRow{
		ID:        did.String(),
		Label:     hostname,
		State:     state,
		UpdatedAt: createdAt.UTC().Format(time.RFC3339),
		Facts:     buildDomainFacts(nil, purpose, region, "platform", defaultURL, notFoundURL, verifiedAt),
	})
}

func (s *Service) HandleGetDomain(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "ops"); !ok {
		return
	}
	did, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var wsID *uuid.UUID
	var host, purp, reg, prov, st string
	var defURL, nfURL *string
	var verifiedAt *time.Time
	var ts time.Time
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT workspace_id, hostname, purpose, region, provider, state, default_url, not_found_url, verified_at, created_at
		FROM domains WHERE id = $1
	`, did).Scan(&wsID, &host, &purp, &reg, &prov, &st, &defURL, &nfURL, &verifiedAt, &ts); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, StaffRow{
		ID: did.String(), Label: host, State: st, UpdatedAt: ts.UTC().Format(time.RFC3339),
		Facts: buildDomainFacts(wsID, purp, reg, prov, defURL, nfURL, verifiedAt),
	})
}

func (s *Service) HandleActDomain(w http.ResponseWriter, r *http.Request) {
	p, ok := requireAnyRole(w, r, "ops")
	if !ok {
		return
	}
	did, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	input, ok := parseDecisionInput(w, r)
	if !ok {
		return
	}
	if (input.Action == "force_activate" || input.Action == "delete") && p.Role != "super_admin" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅超级管理员可强制激活或删除域名。")
		return
	}
	newState := ""
	edgeEffect := ""
	switch input.Action {
	case "suspend":
		newState = "suspended"
		edgeEffect = "invalidate"
	case "restore":
		newState = "active"
		edgeEffect = "upsert"
	case "force_activate":
		newState = "active"
		edgeEffect = "upsert"
	case "release", "delete":
		// ENG-P0-05：release/delete 必须置为 released（绝非 active）并失效边缘缓存
		newState = "released"
		edgeEffect = "invalidate"
	case "retry":
		newState = "pending"
	default:
		httpapi.WriteBadRequest(w, r, "不支持的域名操作动作。", nil)
		return
	}
	errPlatformProtected := errors.New("platform_domain_protected")
	var newVer int64
	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		var wsID *uuid.UUID
		var hostname, prov, prevState string
		var ownRec *string
		if err := pgtx.QueryRow(r.Context(), `
			SELECT workspace_id, hostname, ownership_record, provider, state FROM domains WHERE id = $1 FOR UPDATE
		`, did).Scan(&wsID, &hostname, &ownRec, &prov, &prevState); err != nil {
			return err
		}
		isReleaseOrDelete := input.Action == "delete" || input.Action == "release"
		isCoreAction := isReleaseOrDelete || input.Action == "suspend"
		coreOverride := false
		if isCoreAction && (wsID == nil || prov == "platform") {
			// 核心默认平台域（SHORT_HOST / FILE_HOST）受保护：禁止 ops 暂停、释放或删除；
			// 仍有未失效地址的平台共享域禁止 release 与 delete；super_admin 暂停核心域时必须记录超管覆写审计。
			isDefaultCore := strings.EqualFold(hostname, strings.TrimSpace(s.Config.ShortHost)) ||
				strings.EqualFold(hostname, strings.TrimSpace(s.Config.FileHost))
			var activeAddrCount int64
			_ = pgtx.QueryRow(r.Context(), `
				SELECT COUNT(*) FROM addresses WHERE domain_id = $1 AND status <> 'tombstone'
			`, did).Scan(&activeAddrCount)
			if isReleaseOrDelete && (isDefaultCore || activeAddrCount > 0) {
				return errPlatformProtected
			}
			if input.Action == "suspend" && isDefaultCore {
				if p.Role != "super_admin" {
					return errPlatformProtected
				}
				coreOverride = true
			}
		}
		if input.Action == "force_activate" {
			if err := pgtx.QueryRow(r.Context(), `
				UPDATE domains SET state = 'active', verified_at = COALESCE(verified_at, now()),
				    valid_until = COALESCE(valid_until, now() + interval '90 days'), version = version + 1
				WHERE id = $1 RETURNING version
			`, did).Scan(&newVer); err != nil {
				return err
			}
		} else if isReleaseOrDelete {
			// 解绑释放/删除域名：统一置 released、关联地址置 tombstone 并吊销 access_grants
			if err := pgtx.QueryRow(r.Context(), `
				UPDATE domains SET state = 'released', provider_ref = NULL, valid_until = NULL, version = version + 1
				WHERE id = $1 RETURNING version
			`, did).Scan(&newVer); err != nil {
				return err
			}
			_, _ = pgtx.Exec(r.Context(), `UPDATE addresses SET status = 'tombstone' WHERE domain_id = $1 AND status <> 'tombstone'`, did)
			_, _ = pgtx.Exec(r.Context(), `
				UPDATE access_grants SET revoked_at = now()
				WHERE revoked_at IS NULL AND resource_id IN (SELECT resource_id FROM addresses WHERE domain_id = $1)
			`, did)
		} else {
			if err := pgtx.QueryRow(r.Context(), `
				UPDATE domains SET state = $2, version = version + 1 WHERE id = $1
				RETURNING version
			`, did, newState).Scan(&newVer); err != nil {
				return err
			}
		}
		if edgeEffect != "" {
			if _, err := pgtx.Exec(r.Context(), `
				INSERT INTO edge_changes (entity, entity_id, version, effect)
				VALUES ('domain', $1, $2, $3) ON CONFLICT (entity, entity_id, version) DO NOTHING
			`, did, newVer, edgeEffect); err != nil {
				return err
			}
		}
		if input.Action == "retry" {
			own := ""
			if ownRec != nil {
				own = *ownRec
			}
			if _, err := outbox.Enqueue(r.Context(), pgtx, outbox.Event{
				WorkspaceID: wsID,
				Topic:       "domain.verify",
				BusinessKey: fmt.Sprintf("staff_dom_retry:%s:v%d", did.String(), newVer),
				Payload: map[string]any{
					"domain_id":        did.String(),
					"workspace_id":     uuidStrOrEmpty(wsID),
					"hostname":         hostname,
					"ownership_record": own,
					"target_cname":     s.Config.SaaSTarget,
					"version":          newVer,
				},
			}); err != nil {
				return err
			}
		}
		if input.Action == "force_activate" && wsID != nil && *wsID != uuid.Nil {
			if prevState != "verified" && prevState != "issuing" && prevState != "active" {
				if err := s.emitWebhook(r.Context(), pgtx, *wsID, webhooks.EventDomainVerified, webhooks.DomainVerifiedKey(did, newVer), map[string]any{
					"event":        webhooks.EventDomainVerified,
					"workspace_id": wsID.String(),
					"domain_id":    did.String(),
					"hostname":     hostname,
					"state":        "active",
					"version":      newVer,
				}); err != nil {
					return err
				}
			}
			if prevState != "active" {
				if err := s.emitWebhook(r.Context(), pgtx, *wsID, webhooks.EventDomainActive, webhooks.DomainActiveKey(did, newVer), map[string]any{
					"event":        webhooks.EventDomainActive,
					"workspace_id": wsID.String(),
					"domain_id":    did.String(),
					"hostname":     hostname,
					"state":        "active",
					"version":      newVer,
				}); err != nil {
					return err
				}
			}
		}
		facts := map[string]any{"state": newState, "reason": input.Reason}
		if input.Action == "force_activate" || input.Action == "delete" || input.Action == "release" || coreOverride {
			facts["super_admin_override"] = true
		}
		return writeStaffAudit(r.Context(), pgtx, p, "staff.domain_"+input.Action, "domain", &did, logx.RequestIDFromContext(r.Context()), facts)
	})
	if txErr != nil {
		if errors.Is(txErr, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		if errors.Is(txErr, errPlatformProtected) {
			httpapi.WriteConflict(w, r, "platform_domain_protected", "平台域名受保护", "核心默认平台域名或仍有活跃链接绑定的平台共享域名不可删除；可先停用或迁移链接后再操作。")
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	if edgeEffect != "" && s.Redis != nil {
		_ = s.Redis.Publish(r.Context(), resources.EdgeWakeupChannel, did.String()).Err()
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"state": newState, "reason": "域名状态已更新。"})
}

func uuidStrOrEmpty(id *uuid.UUID) string {
	if id == nil {
		return ""
	}
	return id.String()
}

// --- 5. invoices（详见 invoices_admin.go） ---

// --- 6. mail（support，严禁返回任何令牌或密文） ---

func (s *Service) HandleListMail(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "support"); !ok {
		return
	}
	q := r.URL.Query()
	conds := []string{"1=1"}
	args := make([]any, 0, 6)
	addArg := func(v any) string {
		args = append(args, v)
		return fmt.Sprintf("$%d", len(args))
	}
	if st := strings.TrimSpace(q.Get("state")); st != "" {
		conds = append(conds, "state = "+addArg(st))
	}
	if kw := strings.TrimSpace(q.Get("q")); kw != "" {
		ph := addArg("%" + strings.ToLower(kw) + "%")
		conds = append(conds, fmt.Sprintf("(LOWER(template_key) LIKE %s OR LOWER(state) LIKE %s OR LOWER(id::text) LIKE %s)", ph, ph, ph))
	}
	if curStr := strings.TrimSpace(q.Get("cursor")); curStr != "" {
		ct, cid, ok := decodeTimeIDCursor(curStr)
		if !ok {
			httpapi.WriteBadRequest(w, r, "分页游标（cursor）无效。", map[string]string{"cursor": "格式无效"})
			return
		}
		phT := addArg(ct)
		phID := addArg(cid)
		conds = append(conds, fmt.Sprintf("(created_at, id) < (%s, %s)", phT, phID))
	}
	limit := parsePageLimit(r)
	limitPH := addArg(limit + 1)

	rows, err := s.Pool.Query(r.Context(), fmt.Sprintf(`
		SELECT id, template_key, state, created_at
		FROM mail_messages
		WHERE %s
		ORDER BY created_at DESC, id DESC
		LIMIT %s
	`, strings.Join(conds, " AND "), limitPH), args...)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()
	type mailListRow struct {
		mid     uuid.UUID
		tpl, st string
		ts      time.Time
	}
	list := make([]mailListRow, 0)
	for rows.Next() {
		var mr mailListRow
		if rows.Scan(&mr.mid, &mr.tpl, &mr.st, &mr.ts) == nil {
			list = append(list, mr)
		}
	}
	var nextCursor any
	if len(list) > limit {
		list = list[:limit]
		last := list[len(list)-1]
		nextCursor = encodeTimeIDCursor(last.ts, last.mid)
	}
	items := make([]StaffRow, 0, len(list))
	for _, mr := range list {
		items = append(items, StaffRow{
			ID: mr.mid.String(), Label: mr.tpl, State: mr.st, UpdatedAt: mr.ts.UTC().Format(time.RFC3339),
			Facts: map[string]string{"template_key": mr.tpl, "token_redacted": "true"},
		})
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items, "next_cursor": nextCursor})
}

func (s *Service) HandleGetMail(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "support"); !ok {
		return
	}
	mid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var tpl, st string
	var ts time.Time
	if err := s.Pool.QueryRow(r.Context(), `SELECT template_key, state, created_at FROM mail_messages WHERE id = $1`, mid).Scan(&tpl, &st, &ts); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, StaffRow{
		ID: mid.String(), Label: tpl, State: st, UpdatedAt: ts.UTC().Format(time.RFC3339),
		Facts: map[string]string{"template_key": tpl, "token_redacted": "true"},
	})
}

func (s *Service) HandleActMail(w http.ResponseWriter, r *http.Request) {
	p, ok := requireAnyRole(w, r, "support")
	if !ok {
		return
	}
	mid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	input, ok := parseDecisionInput(w, r)
	if !ok {
		return
	}
	switch input.Action {
	case "retry", "send_verification", "send_reset":
	default:
		httpapi.WriteBadRequest(w, r, "不支持的邮件支持动作。", nil)
		return
	}
	// ENG-P1-13：严格校验是否存在待投递 outbox 载荷，避免仅改 DB 状态假装重发成功
	var tplKey string
	var exists bool
	if err := s.Pool.QueryRow(r.Context(), `SELECT template_key FROM mail_messages WHERE id = $1`, mid).Scan(&tplKey); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	_ = s.Pool.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM outbox WHERE topic = 'mail.send' AND payload->>'mail_id' = $1)`, mid.String()).Scan(&exists)
	if !exists {
		httpx.WriteProblem(w, r, http.StatusNotImplemented, "replay_unavailable", "暂不支持直接重发该历史邮件", "该邮件的原始投递任务已归档或不包含可重放载荷，请引导用户在控制台重新发起。", nil)
		return
	}
	newState := "queued"
	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		if _, err := pgtx.Exec(r.Context(), `UPDATE mail_messages SET state = $2 WHERE id = $1`, mid, newState); err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `
			UPDATE outbox SET finished_at = NULL, lease_until = NULL, available_at = now(), attempts = 0, last_error_code = NULL
			WHERE topic = 'mail.send' AND payload->>'mail_id' = $1
		`, mid.String()); err != nil {
			return err
		}
		return writeStaffAudit(r.Context(), pgtx, p, "staff.mail_"+input.Action, "mail", &mid, logx.RequestIDFromContext(r.Context()),
			map[string]any{"action": input.Action, "template_key": tplKey, "reason": input.Reason})
	})
	if txErr != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"state": newState, "reason": "邮件任务已重新投递至发送队列。"})
}

// --- 7. jobs（ops） ---

func (s *Service) HandleListJobs(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "ops"); !ok {
		return
	}
	q := r.URL.Query()
	conds := []string{"1=1"}
	args := make([]any, 0, 6)
	addArg := func(v any) string {
		args = append(args, v)
		return fmt.Sprintf("$%d", len(args))
	}
	if st := strings.TrimSpace(q.Get("state")); st != "" {
		conds = append(conds, "state = "+addArg(st))
	}
	if kw := strings.TrimSpace(q.Get("q")); kw != "" {
		ph := addArg("%" + strings.ToLower(kw) + "%")
		conds = append(conds, fmt.Sprintf("(LOWER(kind) LIKE %s OR LOWER(COALESCE(error_code, '')) LIKE %s OR LOWER(id::text) LIKE %s)", ph, ph, ph))
	}
	if curStr := strings.TrimSpace(q.Get("cursor")); curStr != "" {
		ct, cid, ok := decodeTimeIDCursor(curStr)
		if !ok {
			httpapi.WriteBadRequest(w, r, "分页游标（cursor）无效。", map[string]string{"cursor": "格式无效"})
			return
		}
		phT := addArg(ct)
		phID := addArg(cid)
		conds = append(conds, fmt.Sprintf("(updated_at, id) < (%s, %s)", phT, phID))
	}
	limit := parsePageLimit(r)
	limitPH := addArg(limit + 1)

	rows, err := s.Pool.Query(r.Context(), fmt.Sprintf(`
		SELECT id, kind, state, progress, COALESCE(error_code, ''), updated_at
		FROM jobs
		WHERE %s
		ORDER BY updated_at DESC, id DESC
		LIMIT %s
	`, strings.Join(conds, " AND "), limitPH), args...)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()
	type jobListRow struct {
		jid               uuid.UUID
		kind, st, errCode string
		prog              int
		ts                time.Time
	}
	list := make([]jobListRow, 0)
	for rows.Next() {
		var jr jobListRow
		if rows.Scan(&jr.jid, &jr.kind, &jr.st, &jr.prog, &jr.errCode, &jr.ts) == nil {
			list = append(list, jr)
		}
	}
	var nextCursor any
	if len(list) > limit {
		list = list[:limit]
		last := list[len(list)-1]
		nextCursor = encodeTimeIDCursor(last.ts, last.jid)
	}
	items := make([]StaffRow, 0, len(list))
	for _, jr := range list {
		items = append(items, StaffRow{
			ID: jr.jid.String(), Label: jr.kind, State: jr.st, UpdatedAt: jr.ts.UTC().Format(time.RFC3339),
			Facts: map[string]string{"progress": strconv.Itoa(jr.prog), "error_code": jr.errCode},
		})
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items, "next_cursor": nextCursor})
}

func (s *Service) HandleGetJob(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "ops"); !ok {
		return
	}
	jid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var kind, st, errCode string
	var prog int
	var ts time.Time
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT kind, state, progress, COALESCE(error_code, ''), updated_at FROM jobs WHERE id = $1
	`, jid).Scan(&kind, &st, &prog, &errCode, &ts); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, StaffRow{
		ID: jid.String(), Label: kind, State: st, UpdatedAt: ts.UTC().Format(time.RFC3339),
		Facts: map[string]string{"progress": strconv.Itoa(prog), "error_code": errCode},
	})
}

func (s *Service) HandleActJob(w http.ResponseWriter, r *http.Request) {
	p, ok := requireAnyRole(w, r, "ops")
	if !ok {
		return
	}
	jid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	input, ok := parseDecisionInput(w, r)
	if !ok {
		return
	}
	newState := ""
	switch input.Action {
	case "retry":
		newState = "queued"
	case "cancel":
		newState = "canceled"
	default:
		httpapi.WriteBadRequest(w, r, "不支持的任务操作动作。", nil)
		return
	}
	errInvalidTransition := errors.New("job_state_transition_invalid")
	errSensitiveJob := errors.New("job_kind_protected")
	errRetryUnsupported := errors.New("job_retry_unsupported")
	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		var kind, curState string
		var wsID *uuid.UUID
		if err := pgtx.QueryRow(r.Context(), `SELECT workspace_id, kind, state FROM jobs WHERE id = $1 FOR UPDATE`, jid).Scan(&wsID, &kind, &curState); err != nil {
			return err
		}
		if (strings.HasPrefix(kind, "privacy.") || kind == "billing.refund") && p.Role != "super_admin" {
			return errSensitiveJob
		}
		if !isAllowedJobTransition(curState, input.Action) {
			return errInvalidTransition
		}
		if input.Action == "retry" {
			// cmd/worker 消费 outbox 而非轮询 jobs：必须真实重放对应 outbox 记录，否则返回 409 拒绝假置 queued 卡死
			tag, err := pgtx.Exec(r.Context(), `
				UPDATE outbox
				SET finished_at = NULL, lease_until = NULL, available_at = now(), attempts = 0, last_error_code = NULL
				WHERE payload->>'job_id' = $1
			`, jid.String())
			if err != nil {
				return err
			}
			if tag.RowsAffected() == 0 {
				var topic string
				switch kind {
				case "privacy.export":
					topic = "privacy.export"
				case "privacy.close":
					topic = "privacy.close"
				case "domain.verify":
					topic = "domain.verify"
				case "file.scan":
					topic = "file.scan"
				}
				if topic == "" {
					return errRetryUnsupported
				}
				tag2, err2 := pgtx.Exec(r.Context(), `
					UPDATE outbox
					SET finished_at = NULL, lease_until = NULL, available_at = now(), attempts = 0, last_error_code = NULL
					WHERE topic = $1 AND business_key LIKE '%' || $2 || '%'
				`, topic, jid.String())
				if err2 != nil {
					return err2
				}
				if tag2.RowsAffected() == 0 {
					return errRetryUnsupported
				}
			}
		}
		if _, err := pgtx.Exec(r.Context(), `UPDATE jobs SET state = $2, updated_at = now() WHERE id = $1`, jid, newState); err != nil {
			return err
		}
		facts := map[string]any{"kind": kind, "prev_state": curState, "state": newState, "reason": input.Reason}
		if strings.HasPrefix(kind, "privacy.") || kind == "billing.refund" {
			facts["super_admin_override"] = true
		}
		return writeStaffAudit(r.Context(), pgtx, p, "staff.job_"+input.Action, "job", &jid, logx.RequestIDFromContext(r.Context()), facts)
	})
	if txErr != nil {
		if errors.Is(txErr, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		if errors.Is(txErr, errSensitiveJob) {
			httpapi.WriteForbidden(w, r, "job_kind_protected", "受保护任务", "隐私合规与退款类任务仅超级管理员可在核实后手工变更状态。")
			return
		}
		if errors.Is(txErr, errRetryUnsupported) {
			httpapi.WriteConflict(w, r, "job_retry_unsupported", "不支持直接重试该任务", "该任务未关联可重放的后台 outbox 载荷，请引导用户在业务入口重新发起。")
			return
		}
		if errors.Is(txErr, errInvalidTransition) {
			httpapi.WriteConflict(w, r, "job_state_transition_invalid", "任务状态不允许此操作", "仅失败或已取消任务可重试，仅排队或执行中任务可取消。")
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"state": newState, "reason": "任务状态已更新。"})
}

func isAllowedJobTransition(curState, action string) bool {
	st := strings.ToLower(strings.TrimSpace(curState))
	switch action {
	case "retry":
		return st == "failed" || st == "canceled" || st == "cancelled"
	case "cancel":
		return st == "queued" || st == "pending" || st == "running"
	default:
		return false
	}
}

// --- 8. flags（ops，固定 UUIDv5 + expected_version 乐观锁） ---

var flagMetaZH = map[string]struct {
	category string
	label    string
}{
	"public_registration":         {category: "账号与安全", label: "开放公众注册"},
	"credit_topup_enabled":        {category: "计费与余额", label: "允许余额充值"},
	"credit_auto_apply":           {category: "计费与余额", label: "新账单自动抵扣余额"},
	"invoice_auto_cancel_overdue": {category: "计费与余额", label: "逾期账单自动作废"},
	"custom_domains_enabled":      {category: "核心功能", label: "自定义域名"},
	"file_sharing_enabled":        {category: "核心功能", label: "文件分享"},
	"bio_pages_enabled":           {category: "核心功能", label: "个人与品牌主页"},
	"api_keys_enabled":            {category: "开发者", label: "开放 API 密钥"},
	"promo_campaigns_enabled":     {category: "营销与增长", label: "节日促销活动"},
}

func buildFlagFacts(key, reason string, ver int64) (label string, facts map[string]string) {
	cat := "自定义开关"
	label = key
	if meta, ok := flagMetaZH[key]; ok {
		cat = meta.category
		label = meta.label
	}
	facts = map[string]string{
		"key":      key,
		"reason":   reason,
		"version":  strconv.FormatInt(ver, 10),
		"category": cat,
		"label":    label,
	}
	return label, facts
}

var reservedWorkspaceSlugs = map[string]bool{
	"admin": true, "api": true, "login": true, "register": true,
	"billing": true, "support": true, "status": true, "help": true,
	"auth": true, "assets": true, "logout": true, "new": true,
	"settings": true, "promo": true,
}

func isValidWorkspaceSlug(slug string) bool {
	if len(slug) < 3 || len(slug) > 50 {
		return false
	}
	for i := 0; i < len(slug); i++ {
		ch := slug[i]
		isAlnum := (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')
		if i == 0 || i == len(slug)-1 {
			if !isAlnum {
				return false
			}
		} else if !isAlnum && ch != '-' {
			return false
		}
	}
	return true
}

func (s *Service) HandleListFlags(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "ops"); !ok {
		return
	}
	limit := 100
	if raw := strings.TrimSpace(r.URL.Query().Get("limit")); raw != "" {
		if parsed, err := strconv.Atoi(raw); err == nil && parsed >= 1 && parsed <= 100 {
			limit = parsed
		}
	}
	afterKey := ""
	if curStr := strings.TrimSpace(r.URL.Query().Get("cursor")); curStr != "" {
		k, ok := decodeKeyCursor(curStr)
		if !ok {
			httpapi.WriteBadRequest(w, r, "分页游标（cursor）无效。", map[string]string{"cursor": "格式无效"})
			return
		}
		afterKey = k
	}
	var rows pgx.Rows
	var err error
	if afterKey != "" {
		rows, err = s.Pool.Query(r.Context(), `
			SELECT key, enabled, reason, version, updated_at
			FROM flags
			WHERE key > $1
			ORDER BY key ASC
			LIMIT $2
		`, afterKey, limit+1)
	} else {
		rows, err = s.Pool.Query(r.Context(), `
			SELECT key, enabled, reason, version, updated_at
			FROM flags
			ORDER BY key ASC
			LIMIT $1
		`, limit+1)
	}
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()
	items := make([]StaffRow, 0)
	for rows.Next() {
		var key, reason string
		var enabled bool
		var ver int64
		var ts time.Time
		if rows.Scan(&key, &enabled, &reason, &ver, &ts) == nil {
			st := "disabled"
			if enabled {
				st = "enabled"
			}
			label, facts := buildFlagFacts(key, reason, ver)
			items = append(items, StaffRow{
				ID: flagIDFromKey(key).String(), Key: key, Label: label, State: st, UpdatedAt: ts.UTC().Format(time.RFC3339),
				Facts: facts,
			})
		}
	}
	var nextCursor any
	if len(items) > limit {
		items = items[:limit]
		nextCursor = encodeKeyCursor(items[len(items)-1].Key)
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items, "next_cursor": nextCursor})
}

func (s *Service) resolveFlagKeyByID(ctx context.Context, targetID uuid.UUID) (string, bool) {
	rows, err := s.Pool.Query(ctx, `SELECT key FROM flags`)
	if err != nil {
		return "", false
	}
	defer rows.Close()
	for rows.Next() {
		var key string
		if rows.Scan(&key) == nil && flagIDFromKey(key) == targetID {
			return key, true
		}
	}
	return "", false
}

func (s *Service) HandleGetFlag(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "ops"); !ok {
		return
	}
	fid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	key, ok := s.resolveFlagKeyByID(r.Context(), fid)
	if !ok {
		httpapi.WriteNotFound(w, r)
		return
	}
	var enabled bool
	var reason string
	var ver int64
	var ts time.Time
	if err := s.Pool.QueryRow(r.Context(), `SELECT enabled, reason, version, updated_at FROM flags WHERE key = $1`, key).Scan(&enabled, &reason, &ver, &ts); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	st := "disabled"
	if enabled {
		st = "enabled"
	}
	label, facts := buildFlagFacts(key, reason, ver)
	httpx.WriteJSON(w, http.StatusOK, StaffRow{
		ID: fid.String(), Key: key, Label: label, State: st, UpdatedAt: ts.UTC().Format(time.RFC3339),
		Facts: facts,
	})
}

// CreateFlagInput 为超级管理员新建功能开关入参。
type CreateFlagInput struct {
	Key     string `json:"key"`
	Enabled bool   `json:"enabled"`
	Reason  string `json:"reason"`
}

// HandleCreateFlag 处理 POST /api/v1/staff/flags（严格仅 super_admin）。
func (s *Service) HandleCreateFlag(w http.ResponseWriter, r *http.Request) {
	p, ok := staffFrom(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	if p.Role != "super_admin" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅超级管理员可新建功能开关。")
		return
	}
	var input CreateFlagInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "开关参数无效："+err.Error(), nil)
		return
	}
	key := strings.TrimSpace(input.Key)
	if len(key) < 2 || len(key) > 64 {
		httpapi.WriteBadRequest(w, r, "开关标识（key）长度需在 2–64 个字符之间。", map[string]string{"key": "长度无效"})
		return
	}
	for _, ch := range key {
		if !((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch == '_' || ch == '-' || ch == '.') {
			httpapi.WriteBadRequest(w, r, "开关标识仅允许字母、数字、下划线、连字符或点号。", map[string]string{"key": "格式无效"})
			return
		}
	}
	reason := strings.TrimSpace(input.Reason)
	if reason == "" {
		httpapi.WriteBadRequest(w, r, "请填写创建原因。", map[string]string{"reason": "必填"})
		return
	}
	fid := flagIDFromKey(key)
	errExists := errors.New("flag_exists")
	var ts time.Time
	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		var exists bool
		_ = pgtx.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM flags WHERE key = $1)`, key).Scan(&exists)
		if exists {
			return errExists
		}
		if err := pgtx.QueryRow(r.Context(), `
			INSERT INTO flags (key, enabled, reason, version, updated_by, updated_at)
			VALUES ($1, $2, $3, 1, $4, now())
			RETURNING updated_at
		`, key, input.Enabled, reason, p.StaffID).Scan(&ts); err != nil {
			return err
		}
		return writeStaffAudit(r.Context(), pgtx, p, "staff.flag_created", "flag", &fid, logx.RequestIDFromContext(r.Context()),
			map[string]any{"key": key, "enabled": input.Enabled, "reason": reason})
	})
	if txErr != nil {
		if errors.Is(txErr, errExists) {
			httpapi.WriteConflict(w, r, "flag_exists", "功能开关已存在", "请勿重复创建同名开关标识。")
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	settings.InvalidateFlagsCache()
	st := "disabled"
	if input.Enabled {
		st = "enabled"
	}
	httpx.WriteJSON(w, http.StatusCreated, StaffRow{
		ID: fid.String(), Key: key, Label: key, State: st, UpdatedAt: ts.UTC().Format(time.RFC3339),
		Facts: map[string]string{"key": key, "reason": reason, "version": "1"},
	})
}

// HandleDeleteFlag 处理 DELETE /api/v1/staff/flags/{id}（严格仅 super_admin）。
func (s *Service) HandleDeleteFlag(w http.ResponseWriter, r *http.Request) {
	p, ok := staffFrom(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	if p.Role != "super_admin" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅超级管理员可删除功能开关。")
		return
	}
	fid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	key, ok := s.resolveFlagKeyByID(r.Context(), fid)
	if !ok {
		httpapi.WriteNotFound(w, r)
		return
	}
	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		tag, err := pgtx.Exec(r.Context(), `DELETE FROM flags WHERE key = $1`, key)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return pgx.ErrNoRows
		}
		return writeStaffAudit(r.Context(), pgtx, p, "staff.flag_deleted", "flag", &fid, logx.RequestIDFromContext(r.Context()),
			map[string]any{"key": key})
	})
	if txErr != nil {
		if errors.Is(txErr, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	settings.InvalidateFlagsCache()
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Service) HandleActFlag(w http.ResponseWriter, r *http.Request) {
	p, ok := requireAnyRole(w, r, "ops")
	if !ok {
		return
	}
	fid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	input, ok := parseDecisionInput(w, r)
	if !ok {
		return
	}
	if (input.ExpectedVersion == nil || *input.ExpectedVersion < 1) && p.Role != "super_admin" {
		httpapi.WriteBadRequest(w, r, "切换功能开关必须提供当前版本号（expected_version）。", nil)
		return
	}
	var targetEnabled bool
	switch input.Action {
	case "enable":
		targetEnabled = true
	case "disable":
		targetEnabled = false
	default:
		httpapi.WriteBadRequest(w, r, "功能开关仅支持 enable 或 disable 操作。", nil)
		return
	}
	key, ok := s.resolveFlagKeyByID(r.Context(), fid)
	if !ok {
		httpapi.WriteNotFound(w, r)
		return
	}

	errConflict := errors.New("version_conflict")
	var usedVersion int64
	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		if input.ExpectedVersion != nil && *input.ExpectedVersion >= 1 {
			usedVersion = *input.ExpectedVersion
		} else {
			if err := pgtx.QueryRow(r.Context(), `SELECT version FROM flags WHERE key = $1 FOR UPDATE`, key).Scan(&usedVersion); err != nil {
				return err
			}
		}
		tag, err := pgtx.Exec(r.Context(), `
			UPDATE flags SET enabled = $2, reason = $3, version = version + 1, updated_by = $4, updated_at = now()
			WHERE key = $1 AND version = $5
		`, key, targetEnabled, input.Reason, p.StaffID, usedVersion)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return errConflict
		}
		facts := map[string]any{"key": key, "enabled": targetEnabled, "new_version": usedVersion + 1, "reason": input.Reason}
		if input.ExpectedVersion == nil {
			facts["super_admin_override"] = true
		}
		return writeStaffAudit(r.Context(), pgtx, p, "staff.flag_"+input.Action, "flag", &fid, logx.RequestIDFromContext(r.Context()), facts)
	})
	if txErr != nil {
		if errors.Is(txErr, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		if errors.Is(txErr, errConflict) {
			httpapi.WriteConflict(w, r, "version_conflict", "开关版本已变更", "该功能开关已被其他人修改，请刷新页面后重试。")
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	settings.InvalidateFlagsCache()
	st := "disabled"
	if targetEnabled {
		st = "enabled"
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"state": st, "reason": "功能开关已更新。"})
}

// --- 9. privacy（security） ---

func (s *Service) HandleListPrivacy(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "security"); !ok {
		return
	}
	q := r.URL.Query()
	conds := []string{"1=1"}
	args := make([]any, 0, 6)
	addArg := func(v any) string {
		args = append(args, v)
		return fmt.Sprintf("$%d", len(args))
	}
	if st := strings.TrimSpace(q.Get("state")); st != "" {
		conds = append(conds, "pr.state = "+addArg(st))
	}
	if kw := strings.TrimSpace(q.Get("q")); kw != "" {
		ph := addArg("%" + strings.ToLower(kw) + "%")
		conds = append(conds, fmt.Sprintf("(LOWER(pr.kind) LIKE %s OR LOWER(pr.state) LIKE %s OR LOWER(pr.id::text) LIKE %s OR LOWER(COALESCE(pe.error_code, '')) LIKE %s)", ph, ph, ph, ph))
	}
	if curStr := strings.TrimSpace(q.Get("cursor")); curStr != "" {
		ct, cid, ok := decodeTimeIDCursor(curStr)
		if !ok {
			httpapi.WriteBadRequest(w, r, "分页游标（cursor）无效。", map[string]string{"cursor": "格式无效"})
			return
		}
		phT := addArg(ct)
		phID := addArg(cid)
		conds = append(conds, fmt.Sprintf("(pr.requested_at, pr.id) < (%s, %s)", phT, phID))
	}
	limit := parsePageLimit(r)
	limitPH := addArg(limit + 1)

	rows, err := s.Pool.Query(r.Context(), fmt.Sprintf(`
		SELECT pr.id, pr.kind, pr.state, pr.requested_at, pr.finished_at,
		       COALESCE(pe.state, ''), COALESCE(pe.size_bytes, 0), COALESCE(pe.attempts, 0),
		       COALESCE(pe.max_attempts, 0), pe.expires_at, COALESCE(pe.error_code, '')
		FROM privacy_requests pr
		LEFT JOIN privacy_exports pe ON pe.privacy_request_id = pr.id
		WHERE %s
		ORDER BY pr.requested_at DESC, pr.id DESC
		LIMIT %s
	`, strings.Join(conds, " AND "), limitPH), args...)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()
	type privListRow struct {
		prid                        uuid.UUID
		kind, st, expState, expErr  string
		expSize                     int64
		expAttempts, expMaxAttempts int
		reqAt                       time.Time
		finAt, expAt                *time.Time
	}
	list := make([]privListRow, 0)
	for rows.Next() {
		var pr privListRow
		if rows.Scan(&pr.prid, &pr.kind, &pr.st, &pr.reqAt, &pr.finAt, &pr.expState, &pr.expSize, &pr.expAttempts, &pr.expMaxAttempts, &pr.expAt, &pr.expErr) == nil {
			list = append(list, pr)
		}
	}
	var nextCursor any
	if len(list) > limit {
		list = list[:limit]
		last := list[len(list)-1]
		nextCursor = encodeTimeIDCursor(last.reqAt, last.prid)
	}
	items := make([]StaffRow, 0, len(list))
	for _, pr := range list {
		updated := pr.reqAt
		if pr.finAt != nil {
			updated = *pr.finAt
		}
		facts := map[string]string{"kind": pr.kind, "requested_at": pr.reqAt.UTC().Format(time.RFC3339)}
		if pr.kind == "export" && pr.expState != "" {
			facts["export_state"] = pr.expState
			facts["size_bytes"] = strconv.FormatInt(pr.expSize, 10)
			facts["attempts"] = fmt.Sprintf("%d/%d", pr.expAttempts, pr.expMaxAttempts)
			if pr.expAt != nil {
				facts["expires_at"] = pr.expAt.UTC().Format(time.RFC3339)
			}
			if pr.expErr != "" {
				facts["error_code"] = pr.expErr
			}
		}
		items = append(items, StaffRow{
			ID: pr.prid.String(), Label: pr.kind, State: pr.st, UpdatedAt: updated.UTC().Format(time.RFC3339),
			Facts: facts,
		})
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items, "next_cursor": nextCursor})
}

func (s *Service) HandleGetPrivacy(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "security"); !ok {
		return
	}
	prid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var kind, st, expState, expErr string
	var expSize int64
	var expAttempts, expMaxAttempts int
	var reqAt time.Time
	var finAt, expAt *time.Time
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT pr.kind, pr.state, pr.requested_at, pr.finished_at,
		       COALESCE(pe.state, ''), COALESCE(pe.size_bytes, 0), COALESCE(pe.attempts, 0),
		       COALESCE(pe.max_attempts, 0), pe.expires_at, COALESCE(pe.error_code, '')
		FROM privacy_requests pr
		LEFT JOIN privacy_exports pe ON pe.privacy_request_id = pr.id
		WHERE pr.id = $1
	`, prid).Scan(&kind, &st, &reqAt, &finAt, &expState, &expSize, &expAttempts, &expMaxAttempts, &expAt, &expErr); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	updated := reqAt
	if finAt != nil {
		updated = *finAt
	}
	facts := map[string]string{"kind": kind, "requested_at": reqAt.UTC().Format(time.RFC3339)}
	if kind == "export" && expState != "" {
		facts["export_state"] = expState
		facts["size_bytes"] = strconv.FormatInt(expSize, 10)
		facts["attempts"] = fmt.Sprintf("%d/%d", expAttempts, expMaxAttempts)
		if expAt != nil {
			facts["expires_at"] = expAt.UTC().Format(time.RFC3339)
		}
		if expErr != "" {
			facts["error_code"] = expErr
		}
	}
	httpx.WriteJSON(w, http.StatusOK, StaffRow{
		ID: prid.String(), Label: kind, State: st, UpdatedAt: updated.UTC().Format(time.RFC3339),
		Facts: facts,
	})
}

func (s *Service) HandleActPrivacy(w http.ResponseWriter, r *http.Request) {
	p, ok := requireAnyRole(w, r, "security")
	if !ok {
		return
	}
	prid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	input, ok := parseDecisionInput(w, r)
	if !ok {
		return
	}
	newState := ""
	switch input.Action {
	case "complete", "resolve", "retry":
		newState = "completed"
	case "reject":
		newState = "rejected"
	default:
		httpapi.WriteBadRequest(w, r, "不支持的隐私请求处理动作。", nil)
		return
	}
	var reqKind string
	if err := s.Pool.QueryRow(r.Context(), `SELECT kind FROM privacy_requests WHERE id = $1`, prid).Scan(&reqKind); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	if input.Action == "retry" && reqKind != "close" {
		httpapi.WriteBadRequest(w, r, "仅账号注销请求支持重试动作。", nil)
		return
	}
	if reqKind == "export" && newState == "completed" {
		httpapi.WriteConflict(w, r, "export_manual_complete_forbidden", "禁止手工完成导出任务",
			"个人数据导出必须由后台导出 Worker 生成加密文件并完成完整性校验后自动标记完成；后台不支持手工完成无文件的导出请求，亦不提供用户导出包下载。")
		return
	}
	reqIDStr := logx.RequestIDFromContext(r.Context())
	if newState == "completed" && reqKind == "close" {
		cRes, cErr := privacy.FinalizeCloseRequest(r.Context(), s.Pool, s.Redis, s.Cipher, privacy.CloseOptions{
			RequestID:    prid,
			RequireDue:   false,
			AllowOnHold:  true,
			ActorKind:    "staff",
			ActorID:      &p.StaffID,
			RequestIDStr: reqIDStr,
			ActionURL:    s.webURL("/contact"),
		})
		if cErr != nil {
			if errors.Is(cErr, privacy.ErrCloseRequestNotFound) {
				httpapi.WriteNotFound(w, r)
				return
			}
			httpapi.WriteInternal(w, r)
			return
		}
		if cRes.Blocked || cRes.OnHold {
			_ = writeStaffAudit(r.Context(), s.Pool, p, "staff.privacy_blocked", "privacy_request", &prid, reqIDStr,
				map[string]any{"outcome": "blocked", "state": "on_hold", "blockers": cRes.Blockers, "action": input.Action, "reason": input.Reason})
			httpx.WriteProblem(w, r, http.StatusConflict, "close_blocked", "账号注销存在阻断条件",
				"请先解除以下阻断条件后再完成注销："+strings.Join(cRes.Blockers, "、"),
				map[string]string{"state": "on_hold", "blockers": strings.Join(cRes.Blockers, ",")})
			return
		}
		if cRes.NotDue {
			_ = writeStaffAudit(r.Context(), s.Pool, p, "staff.privacy_not_due", "privacy_request", &prid, reqIDStr,
				map[string]any{"outcome": "not_due", "state": cRes.State, "action": input.Action, "reason": input.Reason})
			httpx.WriteProblem(w, r, http.StatusConflict, "close_not_due", "注销冷静期尚未届满",
				"当前注销申请仍在冷静期内，暂不可完成注销。", map[string]string{"state": cRes.State})
			return
		}
		if cRes.Cancelled {
			_ = writeStaffAudit(r.Context(), s.Pool, p, "staff.privacy_cancelled", "privacy_request", &prid, reqIDStr,
				map[string]any{"outcome": "cancelled", "state": "cancelled", "action": input.Action, "reason": input.Reason})
			httpx.WriteProblem(w, r, http.StatusConflict, "privacy_request_cancelled", "注销申请已取消",
				"用户已撤销该注销申请，无法再完成注销。", map[string]string{"state": "cancelled"})
			return
		}
		if cRes.Rejected {
			_ = writeStaffAudit(r.Context(), s.Pool, p, "staff.privacy_rejected", "privacy_request", &prid, reqIDStr,
				map[string]any{"outcome": "rejected", "state": "rejected", "action": input.Action, "reason": input.Reason})
			httpx.WriteProblem(w, r, http.StatusConflict, "privacy_request_rejected", "注销申请已驳回",
				"该注销申请已被驳回，无法再完成注销。", map[string]string{"state": "rejected"})
			return
		}
		if cRes.AlreadyClosed {
			_ = writeStaffAudit(r.Context(), s.Pool, p, "staff.privacy_already_completed", "privacy_request", &prid, reqIDStr,
				map[string]any{"outcome": "already_completed", "state": "completed", "already_closed": true, "action": input.Action, "reason": input.Reason})
			httpx.WriteJSON(w, http.StatusOK, map[string]any{
				"state":          "completed",
				"outcome":        "already_completed",
				"already_closed": true,
				"reason":         "该账号已完成注销。",
			})
			return
		}
		if cRes.Completed {
			_ = writeStaffAudit(r.Context(), s.Pool, p, "staff.privacy_"+input.Action, "privacy_request", &prid, reqIDStr,
				map[string]any{"outcome": "completed", "state": "completed", "already_closed": false, "reason": input.Reason})
			httpx.WriteJSON(w, http.StatusOK, map[string]any{
				"state":          "completed",
				"outcome":        "completed",
				"already_closed": false,
				"reason":         "账号注销已完成并停服个人空间与边缘资源。",
			})
			return
		}
		httpapi.WriteConflict(w, r, "privacy_request_finalized", "请求状态已变更", "当前隐私请求状态不允许完成注销。")
		return
	}
	errFinalized := errors.New("privacy_request_finalized")
	errExportRejectUnsupported := errors.New("export_reject_unsupported")
	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		var lockedKind, lockedState string
		var reqUserID uuid.UUID
		var jobID *uuid.UUID
		if err := pgtx.QueryRow(r.Context(), `
			SELECT kind, state, user_id, job_id FROM privacy_requests WHERE id = $1 FOR UPDATE
		`, prid).Scan(&lockedKind, &lockedState, &reqUserID, &jobID); err != nil {
			return err
		}
		if input.Action == "reject" {
			if lockedKind == "export" {
				return errExportRejectUnsupported
			}
			if lockedState != "pending" && lockedState != "on_hold" {
				return errFinalized
			}
			if _, err := pgtx.Exec(r.Context(), `
				UPDATE privacy_requests SET state = 'rejected', finished_at = now() WHERE id = $1
			`, prid); err != nil {
				return err
			}
			if jobID != nil {
				_, _ = pgtx.Exec(r.Context(), `UPDATE jobs SET state = 'failed', error_code = 'rejected', updated_at = now() WHERE id = $1`, *jobID)
			}
			if lockedKind == "close" {
				_, _ = pgtx.Exec(r.Context(), `UPDATE users SET state = 'active' WHERE id = $1 AND state = 'closing'`, reqUserID)
			}
		} else {
			if lockedState != "pending" && lockedState != "on_hold" {
				return errFinalized
			}
			if _, err := pgtx.Exec(r.Context(), `
				UPDATE privacy_requests SET state = $2, finished_at = now() WHERE id = $1
			`, prid, newState); err != nil {
				return err
			}
			if jobID != nil {
				_, _ = pgtx.Exec(r.Context(), `UPDATE jobs SET state = 'succeeded', progress = 100, updated_at = now() WHERE id = $1`, *jobID)
			}
		}
		return writeStaffAudit(r.Context(), pgtx, p, "staff.privacy_"+input.Action, "privacy_request", &prid, reqIDStr,
			map[string]any{"state": newState, "reason": input.Reason})
	})
	if txErr != nil {
		if errors.Is(txErr, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		if errors.Is(txErr, errExportRejectUnsupported) {
			httpapi.WriteConflict(w, r, "export_reject_unsupported", "导出申请不支持人工驳回", "个人数据导出申请为只读自动化任务，不支持手工驳回；如需停止请在后台关闭导出开关或等待任务自然完成/过期。")
			return
		}
		if errors.Is(txErr, errFinalized) {
			httpapi.WriteConflict(w, r, "privacy_request_finalized", "请求已处于终态", "该隐私请求已完成、取消或驳回，不能再修改状态。")
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"state": newState, "reason": "隐私请求状态已更新。"})
}

// --- 10. staff（security / super_admin，严禁自禁用、自降权或停用最后一名活跃 super_admin） ---

func (s *Service) HandleListStaff(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "security"); !ok {
		return
	}
	q := r.URL.Query()
	conds := []string{"1=1"}
	args := make([]any, 0, 6)
	addArg := func(v any) string {
		args = append(args, v)
		return fmt.Sprintf("$%d", len(args))
	}
	switch st := strings.TrimSpace(q.Get("state")); st {
	case "active":
		conds = append(conds, "active = true")
	case "disabled":
		conds = append(conds, "active = false")
	}
	if kw := strings.TrimSpace(q.Get("q")); kw != "" {
		ph := addArg("%" + strings.ToLower(kw) + "%")
		conds = append(conds, fmt.Sprintf("(LOWER(sso_subject) LIKE %s OR LOWER(COALESCE(display_name, '')) LIKE %s OR LOWER(COALESCE(email, '')) LIKE %s OR LOWER(role) LIKE %s)", ph, ph, ph, ph))
	}
	if curStr := strings.TrimSpace(q.Get("cursor")); curStr != "" {
		ct, cid, ok := decodeTimeIDCursor(curStr)
		if !ok {
			httpapi.WriteBadRequest(w, r, "分页游标（cursor）无效。", map[string]string{"cursor": "格式无效"})
			return
		}
		phT := addArg(ct)
		phID := addArg(cid)
		conds = append(conds, fmt.Sprintf("(created_at, id) > (%s, %s)", phT, phID))
	}
	limit := parsePageLimit(r)
	limitPH := addArg(limit + 1)

	rows, err := s.Pool.Query(r.Context(), fmt.Sprintf(`
		SELECT id, sso_subject, role, active, COALESCE(email, ''), COALESCE(display_name, ''), created_at
		FROM staff
		WHERE %s
		ORDER BY created_at ASC, id ASC
		LIMIT %s
	`, strings.Join(conds, " AND "), limitPH), args...)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()
	type staffListRow struct {
		sid                     uuid.UUID
		subj, role, email, disp string
		active                  bool
		ts                      time.Time
	}
	list := make([]staffListRow, 0)
	for rows.Next() {
		var sr staffListRow
		if rows.Scan(&sr.sid, &sr.subj, &sr.role, &sr.active, &sr.email, &sr.disp, &sr.ts) == nil {
			list = append(list, sr)
		}
	}
	var nextCursor any
	if len(list) > limit {
		list = list[:limit]
		last := list[len(list)-1]
		nextCursor = encodeTimeIDCursor(last.ts, last.sid)
	}
	items := make([]StaffRow, 0, len(list))
	for _, sr := range list {
		st := "disabled"
		if sr.active {
			st = "active"
		}
		facts := map[string]string{"role": sr.role}
		if sr.email != "" {
			facts["email_masked"] = maskEmailShort(sr.email)
		}
		if sr.disp != "" {
			facts["display_name"] = sr.disp
		}
		items = append(items, StaffRow{
			ID: sr.sid.String(), Label: nonEmptyStr(sr.disp, sr.subj), State: st, UpdatedAt: sr.ts.UTC().Format(time.RFC3339),
			Facts: facts,
		})
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items, "next_cursor": nextCursor})
}

func (s *Service) HandleGetStaff(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "security"); !ok {
		return
	}
	sid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var subj, role, email, dispName string
	var active bool
	var ts time.Time
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT sso_subject, role, active, COALESCE(email, ''), COALESCE(display_name, ''), created_at
		FROM staff WHERE id = $1
	`, sid).Scan(&subj, &role, &active, &email, &dispName, &ts); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	st := "disabled"
	if active {
		st = "active"
	}
	facts := map[string]string{"role": role}
	if email != "" {
		facts["email_masked"] = maskEmailShort(email)
	}
	if dispName != "" {
		facts["display_name"] = dispName
	}
	httpx.WriteJSON(w, http.StatusOK, StaffRow{
		ID: sid.String(), Label: nonEmptyStr(dispName, subj), State: st, UpdatedAt: ts.UTC().Format(time.RFC3339),
		Facts: facts,
	})
}

// StaffActionInput 扩展支持超管动作 set_role / reset_password / delete / update / verify_email / set_plan / set_slug（向后兼容 DecisionInput）。
type StaffActionInput struct {
	Action          string  `json:"action"`
	Reason          string  `json:"reason"`
	EvidenceRef     *string `json:"evidence_ref,omitempty"`
	ReviewOf        *string `json:"review_of,omitempty"`
	ExpectedVersion *int64  `json:"expected_version,omitempty"`
	Note            *string `json:"note,omitempty"`
	Role            *string `json:"role,omitempty"`
	Password        *string `json:"password,omitempty"`
	DisplayName     *string `json:"display_name,omitempty"`
	Name            *string `json:"name,omitempty"`
	Slug            *string `json:"slug,omitempty"`
	PlanTier        *string `json:"plan_tier,omitempty"`
}

func (s *Service) HandleActStaff(w http.ResponseWriter, r *http.Request) {
	p, ok := requireAnyRole(w, r, "security")
	if !ok {
		return
	}
	sid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	// 严禁自我禁用、自降权、自删或修改本人账号
	if sid == p.StaffID {
		httpapi.WriteForbidden(w, r, "self_action_forbidden", "禁止操作本人账号", "不可停用、删除或修改自己的员工账号权限。")
		return
	}
	var input StaffActionInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "操作参数无效："+err.Error(), nil)
		return
	}
	reason := strings.TrimSpace(input.Reason)
	if reason == "" {
		httpapi.WriteBadRequest(w, r, "请填写操作原因。", nil)
		return
	}

	// set_role / reset_password / delete 严格仅允许 super_admin
	if (input.Action == "set_role" || input.Action == "reset_password" || input.Action == "delete") && p.Role != "super_admin" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅超级管理员可调整员工角色、重置密码或删除员工账号。")
		return
	}

	errLastSuper := errors.New("last_super_admin")
	var finalState string
	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		var curRole string
		var curActive bool
		if err := pgtx.QueryRow(r.Context(), `SELECT role, active FROM staff WHERE id = $1 FOR UPDATE`, sid).Scan(&curRole, &curActive); err != nil {
			return err
		}
		if curRole == "super_admin" && p.Role != "super_admin" {
			return errors.New("cannot_modify_super_admin")
		}

		switch input.Action {
		case "disable":
			if curRole == "super_admin" && curActive {
				var activeSupers int
				_ = pgtx.QueryRow(r.Context(), `SELECT COUNT(*) FROM staff WHERE role = 'super_admin' AND active = true`).Scan(&activeSupers)
				if activeSupers <= 1 {
					return errLastSuper
				}
			}
			if _, err := pgtx.Exec(r.Context(), `UPDATE staff SET active = false, updated_at = now() WHERE id = $1`, sid); err != nil {
				return err
			}
			_, _ = pgtx.Exec(r.Context(), `UPDATE staff_sessions SET revoked_at = now() WHERE staff_id = $1 AND revoked_at IS NULL`, sid)
			finalState = "disabled"
		case "enable":
			if _, err := pgtx.Exec(r.Context(), `UPDATE staff SET active = true, updated_at = now() WHERE id = $1`, sid); err != nil {
				return err
			}
			finalState = "active"
		case "delete":
			if curRole == "super_admin" && curActive {
				var activeSupers int
				_ = pgtx.QueryRow(r.Context(), `SELECT COUNT(*) FROM staff WHERE role = 'super_admin' AND active = true`).Scan(&activeSupers)
				if activeSupers <= 1 {
					return errLastSuper
				}
			}
			// 迁移 004 已将全部引用 staff(id) 的外键改为 ON DELETE SET NULL（会话为 CASCADE），保留历史审计完整性
			if _, err := pgtx.Exec(r.Context(), `DELETE FROM staff WHERE id = $1`, sid); err != nil {
				return err
			}
			finalState = "deleted"
		case "set_role":
			if input.Role == nil || !validStaffRoles[strings.TrimSpace(*input.Role)] {
				return errors.New("invalid_role")
			}
			newRole := strings.TrimSpace(*input.Role)
			if curRole == "super_admin" && newRole != "super_admin" && curActive {
				var activeSupers int
				_ = pgtx.QueryRow(r.Context(), `SELECT COUNT(*) FROM staff WHERE role = 'super_admin' AND active = true`).Scan(&activeSupers)
				if activeSupers <= 1 {
					return errLastSuper
				}
			}
			if _, err := pgtx.Exec(r.Context(), `UPDATE staff SET role = $2, updated_at = now() WHERE id = $1`, sid, newRole); err != nil {
				return err
			}
			_, _ = pgtx.Exec(r.Context(), `UPDATE staff_sessions SET revoked_at = now() WHERE staff_id = $1 AND revoked_at IS NULL`, sid)
			finalState = "active"
			if !curActive {
				finalState = "disabled"
			}
		case "reset_password":
			if input.Password == nil {
				return errors.New("invalid_password")
			}
			minPwLen := password.DefaultMinPasswordLen
			if s.Settings != nil {
				g, _, _, _ := s.Settings.LoadGeneral(r.Context())
				if g.MinPasswordLength >= password.DefaultMinPasswordLen {
					minPwLen = g.MinPasswordLength
				}
			}
			if err := password.ValidatePolicyWithMin(*input.Password, minPwLen); err != nil {
				return err
			}
			phc, err := password.HashWithMin(*input.Password, minPwLen)
			if err != nil {
				return err
			}
			if _, err := pgtx.Exec(r.Context(), `UPDATE staff SET password_hash = $2, updated_at = now() WHERE id = $1`, sid, phc); err != nil {
				return err
			}
			_, _ = pgtx.Exec(r.Context(), `UPDATE staff_sessions SET revoked_at = now() WHERE staff_id = $1 AND revoked_at IS NULL`, sid)
			finalState = "active"
			if !curActive {
				finalState = "disabled"
			}
		default:
			return errors.New("invalid_action")
		}

		facts := map[string]any{"action": input.Action, "reason": reason, "prev_role": curRole}
		if input.Role != nil {
			facts["new_role"] = strings.TrimSpace(*input.Role)
		}
		return writeStaffAudit(r.Context(), pgtx, p, "staff.account_"+input.Action, "staff", &sid, logx.RequestIDFromContext(r.Context()), facts)
	})
	if txErr != nil {
		switch {
		case errors.Is(txErr, pgx.ErrNoRows):
			httpapi.WriteNotFound(w, r)
		case errors.Is(txErr, errLastSuper):
			httpapi.WriteConflict(w, r, "last_super_admin", "不可操作最后一名超级管理员", "系统至少需要保留一名启用中的超级管理员账号。")
		case txErr.Error() == "cannot_modify_super_admin":
			httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅超级管理员可管理超级管理员账号。")
		case txErr.Error() == "invalid_role":
			httpapi.WriteBadRequest(w, r, "请选择有效的员工角色。", nil)
		case txErr.Error() == "invalid_password":
			httpapi.WriteBadRequest(w, r, "新密码未达到安全强度要求（至少 8 位且包含大小写字母、数字与特殊符号）。", nil)
		case txErr.Error() == "invalid_action":
			httpapi.WriteBadRequest(w, r, "员工账号管理仅支持 enable、disable、set_role、reset_password 或 delete 操作。", nil)
		default:
			if strings.HasPrefix(txErr.Error(), "密码") || strings.HasPrefix(txErr.Error(), "该密码") {
				httpapi.WriteBadRequest(w, r, txErr.Error(), map[string]string{"password": txErr.Error()})
				return
			}
			httpapi.WriteInternal(w, r)
		}
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"state": finalState, "reason": "员工账号状态已更新。"})
}

func appealStateLabelZH(state string) string {
	switch state {
	case "approved":
		return "申诉通过，平台限制已解除"
	case "rejected":
		return "申诉未通过，维持原处理决定"
	case "needs_info":
		return "需要补充说明材料"
	default:
		return "已更新"
	}
}
