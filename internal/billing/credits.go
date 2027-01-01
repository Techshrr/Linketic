package billing

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/audit"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/jsonx"
	"github.com/linketic/linketic/internal/platform/logx"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/platform/tx"
	"github.com/linketic/linketic/internal/settings"
)

// 余额账本业务错误哨兵。
var (
	ErrInsufficientCredit    = errors.New("insufficient_credit")
	ErrInvalidCreditCurrency = errors.New("invalid_credit_currency")
	ErrInvalidCreditDelta    = errors.New("invalid_credit_delta")
	ErrInvalidCreditKind     = errors.New("invalid_credit_kind")
	ErrCreditTopupDisabled   = errors.New("credit_topup_disabled")
)

const (
	minTopupAmountMinor int64 = 100      // 1.00 元 / 美元
	maxTopupAmountMinor int64 = 10000000 // 100,000.00 元 / 美元
)

// DBQuerier 抽象 *pgxpool.Pool 与 pgx.Tx 共用的最小查询接口。
type DBQuerier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
}

// CreditBalanceDTO 表示用户单币种预存余额账户。
type CreditBalanceDTO struct {
	Currency     string `json:"currency"`
	BalanceMinor int64  `json:"balance_minor"`
	UpdatedAt    string `json:"updated_at,omitempty"`
}

// CreditLedgerItemDTO 表示一条不可变的余额账务流水。
type CreditLedgerItemDTO struct {
	ID                string `json:"id"`
	WorkspaceID       string `json:"workspace_id,omitempty"`
	InvoiceID         string `json:"invoice_id,omitempty"`
	Currency          string `json:"currency"`
	DeltaMinor        int64  `json:"delta_minor"`
	BalanceAfterMinor int64  `json:"balance_after_minor"`
	Kind              string `json:"kind"`
	Reason            string `json:"reason"`
	ActorKind         string `json:"actor_kind"`
	ActorID           string `json:"actor_id,omitempty"`
	CreatedAt         string `json:"created_at"`
}

// TopupCreditInput 表示用户发起余额充值的请求体。
type TopupCreditInput struct {
	Currency    string `json:"currency"`
	AmountMinor int64  `json:"amount_minor"`
	Method      string `json:"method"`
	WorkspaceID string `json:"workspace_id,omitempty"`
}

var validCreditKinds = map[string]bool{
	"topup":          true,
	"admin_add":      true,
	"admin_deduct":   true,
	"invoice_apply":  true,
	"invoice_refund": true,
	"void_release":   true,
}

func normalizeCreditCurrency(raw string) (string, error) {
	cur := strings.ToUpper(strings.TrimSpace(raw))
	if cur != "CNY" && cur != "USD" {
		return "", ErrInvalidCreditCurrency
	}
	return cur, nil
}

// GetUserCreditBalances 查询用户 CNY 与 USD 双币种余额（缺失账户自动补零返回）。
func GetUserCreditBalances(ctx context.Context, q DBQuerier, userID uuid.UUID) ([]CreditBalanceDTO, error) {
	byCur := map[string]CreditBalanceDTO{
		"CNY": {Currency: "CNY", BalanceMinor: 0},
		"USD": {Currency: "USD", BalanceMinor: 0},
	}
	rows, err := q.Query(ctx, `
		SELECT currency, balance_minor, updated_at
		FROM credit_accounts
		WHERE user_id = $1
	`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var cur string
		var bal int64
		var upd time.Time
		if err := rows.Scan(&cur, &bal, &upd); err != nil {
			return nil, err
		}
		c := strings.ToUpper(strings.TrimSpace(cur))
		byCur[c] = CreditBalanceDTO{
			Currency:     c,
			BalanceMinor: bal,
			UpdatedAt:    upd.UTC().Format(time.RFC3339),
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return []CreditBalanceDTO{byCur["CNY"], byCur["USD"]}, nil
}

// ListUserCreditLedger 查询用户最近 N 条余额流水（按时间倒序）。
func ListUserCreditLedger(ctx context.Context, q DBQuerier, userID uuid.UUID, limit int) ([]CreditLedgerItemDTO, error) {
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	rows, err := q.Query(ctx, `
		SELECT id, workspace_id, invoice_id, currency, delta_minor, balance_after_minor,
		       kind, reason, actor_kind, actor_id, created_at
		FROM credit_ledger
		WHERE user_id = $1
		ORDER BY created_at DESC, id DESC
		LIMIT $2
	`, userID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	items := make([]CreditLedgerItemDTO, 0)
	for rows.Next() {
		var (
			lid           uuid.UUID
			wsID, invID   *uuid.UUID
			actorID       *uuid.UUID
			cur, kind     string
			reason, akind string
			delta, after  int64
			createdAt     time.Time
		)
		if err := rows.Scan(&lid, &wsID, &invID, &cur, &delta, &after, &kind, &reason, &akind, &actorID, &createdAt); err != nil {
			return nil, err
		}
		dto := CreditLedgerItemDTO{
			ID:                lid.String(),
			Currency:          strings.ToUpper(strings.TrimSpace(cur)),
			DeltaMinor:        delta,
			BalanceAfterMinor: after,
			Kind:              kind,
			Reason:            reason,
			ActorKind:         akind,
			CreatedAt:         createdAt.UTC().Format(time.RFC3339),
		}
		if wsID != nil {
			dto.WorkspaceID = wsID.String()
		}
		if invID != nil {
			dto.InvoiceID = invID.String()
		}
		if actorID != nil {
			dto.ActorID = actorID.String()
		}
		items = append(items, dto)
	}
	return items, rows.Err()
}

// AdjustUserCreditTx 在事务内以 FOR UPDATE 行锁原子增减用户余额并写入不可变 credit_ledger。
// 严格禁止负余额；供计费服务、退款/作废 Worker 与运营后台（internal/staff）共同调用。
func AdjustUserCreditTx(
	ctx context.Context,
	pgtx pgx.Tx,
	userID uuid.UUID,
	wsID, invID *uuid.UUID,
	currency string,
	deltaMinor int64,
	kind, reason, actorKind string,
	actorID *uuid.UUID,
) (int64, uuid.UUID, error) {
	if pgtx == nil {
		return 0, uuid.Nil, errors.New("AdjustUserCreditTx 必须在数据库事务内执行")
	}
	cur, err := normalizeCreditCurrency(currency)
	if err != nil {
		return 0, uuid.Nil, err
	}
	if deltaMinor == 0 {
		return 0, uuid.Nil, ErrInvalidCreditDelta
	}
	k := strings.TrimSpace(kind)
	if !validCreditKinds[k] {
		return 0, uuid.Nil, fmt.Errorf("%w: %s", ErrInvalidCreditKind, k)
	}
	ak := strings.TrimSpace(actorKind)
	if ak == "" {
		ak = "system"
	}

	if _, err := pgtx.Exec(ctx, `
		INSERT INTO credit_accounts (user_id, currency, balance_minor, updated_at)
		VALUES ($1, $2, 0, now())
		ON CONFLICT (user_id, currency) DO NOTHING
	`, userID, cur); err != nil {
		return 0, uuid.Nil, err
	}

	var curBalance int64
	if err := pgtx.QueryRow(ctx, `
		SELECT balance_minor
		FROM credit_accounts
		WHERE user_id = $1 AND currency = $2
		FOR UPDATE
	`, userID, cur).Scan(&curBalance); err != nil {
		return 0, uuid.Nil, err
	}

	nextBalance := curBalance + deltaMinor
	if nextBalance < 0 {
		return curBalance, uuid.Nil, fmt.Errorf("%w: 当前余额 %d，变动 %d", ErrInsufficientCredit, curBalance, deltaMinor)
	}

	if _, err := pgtx.Exec(ctx, `
		UPDATE credit_accounts
		SET balance_minor = $3, updated_at = now()
		WHERE user_id = $1 AND currency = $2
	`, userID, cur, nextBalance); err != nil {
		return 0, uuid.Nil, err
	}

	ledgerID := id.NewV7()
	if _, err := pgtx.Exec(ctx, `
		INSERT INTO credit_ledger (
			id, user_id, workspace_id, invoice_id, currency, delta_minor, balance_after_minor,
			kind, reason, actor_kind, actor_id, created_at
		) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,now())
	`, ledgerID, userID, wsID, invID, cur, deltaMinor, nextBalance, k, strings.TrimSpace(reason), ak, actorID); err != nil {
		return 0, uuid.Nil, err
	}
	return nextBalance, ledgerID, nil
}

// HandleGetMyCredits 处理 GET /api/v1/me/credits（需登录）。
func (s *Service) HandleGetMyCredits(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	balances, err := GetUserCreditBalances(r.Context(), s.Pool, p.UserID)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	ledger, err := ListUserCreditLedger(r.Context(), s.Pool, p.UserID, 50)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"balances":           balances,
		"ledger":             ledger,
		"topup_enabled":      settings.IsFlagEnabled(r.Context(), s.Pool, settings.FlagCreditTopupEnabled, true),
		"auto_apply_enabled": settings.IsFlagEnabled(r.Context(), s.Pool, settings.FlagCreditAutoApply, false),
	})
}

// HandleTopupCredit 处理 POST /api/v1/me/credits/topup（需登录 + Step-Up）。
func (s *Service) HandleTopupCredit(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	if !s.requireStepUp(w, r, p) {
		return
	}
	if !settings.IsFlagEnabled(r.Context(), s.Pool, settings.FlagCreditTopupEnabled, true) {
		httpapi.WriteForbidden(w, r, "feature_disabled", "暂未开放余额充值", "平台已暂时关闭账号余额充值功能。")
		return
	}

	var input TopupCreditInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "充值参数无效，请核对字段名称与类型。", nil)
		return
	}
	cur, err := normalizeCreditCurrency(input.Currency)
	if err != nil {
		httpapi.WriteBadRequest(w, r, "充值币种仅支持 CNY 或 USD。", nil)
		return
	}
	if input.AmountMinor < minTopupAmountMinor || input.AmountMinor > maxTopupAmountMinor {
		httpapi.WriteBadRequest(w, r, "单次充值金额须在 1.00 至 100,000.00 之间。", nil)
		return
	}
	method := strings.ToLower(strings.TrimSpace(input.Method))
	if method != "alipay" && method != "wechat_pay" && method != "card" {
		httpapi.WriteBadRequest(w, r, "不支持的支付方式。", nil)
		return
	}

	// 定位目标工作空间：若指定 workspace_id 则校验调用者为活跃成员，缺省回退个人空间
	var wsID uuid.UUID
	var wsSlug string
	if rawWSID := strings.TrimSpace(input.WorkspaceID); rawWSID != "" {
		targetWSID, parseErr := uuid.Parse(rawWSID)
		if parseErr != nil {
			httpapi.WriteBadRequest(w, r, "工作空间标识（workspace_id）格式无效。", map[string]string{"workspace_id": "格式无效"})
			return
		}
		if err := s.Pool.QueryRow(r.Context(), `
			SELECT w.id, w.slug
			FROM members m
			JOIN workspaces w ON w.id = m.workspace_id
			WHERE m.workspace_id = $1 AND m.user_id = $2 AND w.region = $3 AND w.state <> 'closed'
			LIMIT 1
		`, targetWSID, p.UserID, s.Config.Region).Scan(&wsID, &wsSlug); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				httpapi.WriteForbidden(w, r, "workspace_forbidden", "无权访问该工作空间", "你不是所选活跃工作空间的成员，或该空间已关闭。")
				return
			}
			httpapi.WriteInternal(w, r)
			return
		}
	} else {
		if err := s.Pool.QueryRow(r.Context(), `
			SELECT id, slug FROM workspaces WHERE personal_for = $1 AND state <> 'closed' LIMIT 1
		`, p.UserID).Scan(&wsID, &wsSlug); err != nil {
			if err2 := s.Pool.QueryRow(r.Context(), `
				SELECT w.id, w.slug
				FROM members m JOIN workspaces w ON w.id = m.workspace_id
				WHERE m.user_id = $1 AND m.role = 'owner' AND w.state <> 'closed'
				ORDER BY w.created_at ASC LIMIT 1
			`, p.UserID).Scan(&wsID, &wsSlug); err2 != nil {
				httpapi.WriteConflict(w, r, "no_workspace", "暂无可用工作空间", "请先创建个人或团队工作空间后再发起余额充值。")
				return
			}
		}
	}

	rt := s.effectivePayments(r.Context())
	if !rt.EffectiveAllowPaid || rt.EffectiveMode == "disabled" {
		httpapi.WriteForbidden(w, r, "checkout_disabled", "暂未开放支付", nonEmptyStr(rt.DisabledReason, "当前环境或后台设置未开启支付功能。"))
		return
	}

	appOrigin := strings.TrimRight(s.Config.AppOrigin, "/")
	billingURL := appOrigin + "/w/" + wsSlug + "/billing"
	brand := nonEmptyStr(s.Config.BrandName, "Linketic")
	if s.Settings != nil {
		if g, _, _, _ := s.Settings.LoadGeneral(r.Context()); strings.TrimSpace(g.BrandName) != "" {
			brand = strings.TrimSpace(g.BrandName)
		}
	}
	subject := fmt.Sprintf("%s 账号余额充值（%s）", brand, formatMoneyMinor(cur, input.AmountMinor))

	payRes, problemCode, problemTitle, problemDetail, statusCode := s.createGatewayPayment(r.Context(), rt, gatewayPayParams{
		WorkspaceID: wsID,
		PlanID:      uuid.MustParse(freePlanIDStr),
		Period:      "month",
		Currency:    cur,
		Method:      method,
		Mode:        "prepaid",
		Label:       subject,
		AmountMinor: input.AmountMinor,
		BillingURL:  billingURL,
		IsTopup:     true,
		IdempKey:    strings.TrimSpace(r.Header.Get(httpapi.IdempotencyHeaderName)),
	})
	if statusCode != 0 {
		if statusCode == http.StatusBadRequest {
			httpapi.WriteBadRequest(w, r, problemDetail, nil)
			return
		}
		httpx.WriteProblem(w, r, statusCode, problemCode, problemTitle, problemDetail, nil)
		return
	}

	bcfg := s.loadBillingConfig(r.Context())
	now := s.nowUTC()
	dueAt := now.Add(time.Duration(bcfg.InvoiceDueHours) * time.Hour)
	invID := id.NewV7()
	var invNo string
	items := []InvoiceItem{
		{
			Description: subject,
			Kind:        "topup",
			UserID:      p.UserID.String(),
			Qty:         1,
			UnitMinor:   input.AmountMinor,
			AmountMinor: input.AmountMinor,
		},
	}
	itemsBytes, _ := json.Marshal(items)

	err = tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		no, err := settings.FormatInvoiceNo(r.Context(), pgtx, bcfg.InvoicePrefixFormat, now)
		if err != nil {
			return err
		}
		invNo = no
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO invoices (
				id, invoice_no, workspace_id, invoice_type, provider_ref, checkout_session_ref,
				items, subtotal_minor, discount_minor, credit_applied_minor, amount_minor, paid_minor,
				currency, status, payment_method, notes, due_at, created_at
			) VALUES ($1,$2,$3,'topup',$4,$5,$6,$7,0,0,$7,0,$8,'unpaid',$9,$10,$11,$12)
		`, invID, invNo, wsID, "pending:"+payRes.SessionRef, payRes.SessionRef,
			itemsBytes, input.AmountMinor, cur, method, "账号余额充值", dueAt, now); err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO billing_checkout_sessions (
				id, workspace_id, plan_id, invoice_id, provider, session_ref, mode, period, currency, method, amount_minor, code_url, status, created_by
			) VALUES ($1,$2,$3,$4,$5,$6,'prepaid','month',$7,$8,$9,$10,'open',$11)
			ON CONFLICT (session_ref) DO NOTHING
		`, id.NewV7(), wsID, uuid.MustParse(freePlanIDStr), invID, payRes.Provider, payRes.SessionRef, cur, method, input.AmountMinor, payRes.QRCodeURL, p.UserID); err != nil {
			return err
		}
		reqID := logx.RequestIDFromContext(r.Context())
		if reqID == "" {
			reqID = "topup:" + invID.String()
		}
		_, err = audit.Record(r.Context(), pgtx, audit.Entry{
			WorkspaceID: &wsID, ActorKind: "user", ActorID: &p.UserID,
			Event: "billing.credit_topup_created", ObjectKind: "invoice", ObjectID: &invID,
			RequestID: reqID,
			Facts: map[string]any{
				"invoice_no": invNo, "currency": cur, "amount_minor": input.AmountMinor,
				"method": method, "provider": payRes.Provider, "session_ref": payRes.SessionRef,
			},
		})
		if err == nil {
			s.enqueueUserMailTx(r.Context(), pgtx, p.UserID, &wsID, wsSlug, "invoice_created", "invoice_created:"+invID.String(), map[string]string{
				"invoice_no": invNo,
				"summary":    subject,
				"amount":     formatMoneyMinor(cur, input.AmountMinor),
				"due_date":   dueAt.UTC().Format("2006-01-02 15:04 UTC"),
			})
		}
		return err
	})
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}

	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"invoice_id":           invID.String(),
		"invoice_no":           invNo,
		"workspace_id":         wsID.String(),
		"workspace_slug":       wsSlug,
		"url":                  payRes.URL,
		"action_type":          payRes.ActionType,
		"qr_code_url":          payRes.QRCodeURL,
		"session_ref":          payRes.SessionRef,
		"provider":             payRes.Provider,
		"amount_minor":         input.AmountMinor,
		"payable_minor":        input.AmountMinor,
		"credit_applied_minor": 0,
		"paid_by_credit":       false,
		"currency":             cur,
	})
}

func (s *Service) enqueueUserMailTx(ctx context.Context, pgtx pgx.Tx, userID uuid.UUID, wsID *uuid.UUID, wsSlug, templateKey, bizKey string, vars map[string]string) {
	if s.Cipher == nil {
		return
	}
	var emailAddr, emailKey string
	if err := pgtx.QueryRow(ctx, `
		SELECT address, email_key
		FROM user_emails
		WHERE user_id = $1 AND retired_at IS NULL
		ORDER BY is_primary DESC, verified_at DESC NULLS LAST
		LIMIT 1
	`, userID).Scan(&emailAddr, &emailKey); err != nil {
		return
	}
	actionURL := strings.TrimRight(s.Config.AppOrigin, "/") + "/account/credits"
	if strings.TrimSpace(wsSlug) != "" {
		actionURL = strings.TrimRight(s.Config.AppOrigin, "/") + "/w/" + strings.TrimSpace(wsSlug) + "/billing"
	}
	mailID := id.NewV7()
	aad := "mail:" + mailID.String()
	rc, err := s.Cipher.Encrypt([]byte(strings.TrimSpace(emailAddr)), []byte(aad))
	if err != nil {
		return
	}
	_, _ = outbox.Enqueue(ctx, pgtx, outbox.Event{
		WorkspaceID: wsID,
		Topic:       "mail.send",
		BusinessKey: bizKey,
		Payload: map[string]any{
			"template_key":     templateKey,
			"mail_id":          mailID.String(),
			"recipient_cipher": base64.StdEncoding.EncodeToString(rc),
			"recipient_digest": base64.StdEncoding.EncodeToString(crypto.SHA256Bytes([]byte(emailKey))),
			"aad":              aad,
			"action_url":       actionURL,
			"vars":             vars,
		},
	})
}

func formatSignedMoneyMinor(currency string, deltaMinor int64) string {
	sign := "+"
	abs := deltaMinor
	if deltaMinor < 0 {
		sign = "-"
		abs = -deltaMinor
	}
	return sign + formatMoneyMinor(currency, abs)
}
