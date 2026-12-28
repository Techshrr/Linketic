package workspaces

import (
	"context"
	"errors"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/settings"
)

// FreePlanID 对应 db/postgres/002_plans.sql 中的 free 套餐版本 ID。
const FreePlanID = "00000000-0000-4000-8000-000000000051"

// EnsurePersonalWorkspaceTx 在事务内幂等确保用户拥有唯一个人空间（personal_for = userID）及 owner 成员记录。
// 注意：若该用户曾创建过个人空间（即便历史已关闭），personal_for 唯一索引会命中已存在行，绝不重复创建。
func EnsurePersonalWorkspaceTx(ctx context.Context, pgtx pgx.Tx, userID uuid.UUID, region, billingEmail string) (wsID uuid.UUID, wsSlug string, created bool, err error) {
	reg := strings.TrimSpace(region)
	if reg != "global" && reg != "cn" {
		reg = "global"
	}
	email := strings.TrimSpace(billingEmail)
	var emailArg any
	if email != "" {
		emailArg = email
	}

	err = pgtx.QueryRow(ctx, `SELECT id, slug FROM workspaces WHERE personal_for = $1`, userID).Scan(&wsID, &wsSlug)
	if err == nil {
		// 仅当个人空间非 closed 时幂等补齐 owner 成员记录
		var wsState string
		if sErr := pgtx.QueryRow(ctx, `SELECT state FROM workspaces WHERE id = $1`, wsID).Scan(&wsState); sErr == nil && wsState != "closed" {
			if _, mErr := pgtx.Exec(ctx, `
				INSERT INTO members (workspace_id, user_id, role)
				VALUES ($1, $2, 'owner')
				ON CONFLICT (workspace_id, user_id) DO NOTHING
			`, wsID, userID); mErr != nil {
				return uuid.Nil, "", false, mErr
			}
		}
		return wsID, wsSlug, false, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return uuid.Nil, "", false, err
	}

	candidateID := id.NewV7()
	candidateSlug := settings.GetPersonalWorkspacePrefix(ctx, pgtx) + strings.ReplaceAll(candidateID.String()[:13], "-", "")
	tag, err := pgtx.Exec(ctx, `
		INSERT INTO workspaces (id, name, slug, personal_for, plan_id, region, state, billing_email)
		VALUES ($1, '个人空间', $2, $3, $4, $5, 'active', $6)
		ON CONFLICT (personal_for) DO NOTHING
	`, candidateID, candidateSlug, userID, uuid.MustParse(FreePlanID), reg, emailArg)
	if err != nil {
		return uuid.Nil, "", false, err
	}
	if tag.RowsAffected() == 1 {
		wsID = candidateID
		wsSlug = candidateSlug
		created = true
	} else {
		if err := pgtx.QueryRow(ctx, `SELECT id, slug FROM workspaces WHERE personal_for = $1`, userID).Scan(&wsID, &wsSlug); err != nil {
			return uuid.Nil, "", false, err
		}
	}

	if _, err := pgtx.Exec(ctx, `
		INSERT INTO members (workspace_id, user_id, role)
		VALUES ($1, $2, 'owner')
		ON CONFLICT (workspace_id, user_id) DO NOTHING
	`, wsID, userID); err != nil {
		return uuid.Nil, "", false, err
	}
	return wsID, wsSlug, created, nil
}
