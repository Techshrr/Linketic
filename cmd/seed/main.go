// cmd/seed 幂等初始化本地 development/test 环境合成数据。
// 安全门禁：严禁在 staging/production 环境运行，严禁连接非回环地址或非 linketic_*_dev|test 数据库。
package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/linketic/linketic/internal/platform/db"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/password"
	"github.com/linketic/linketic/internal/platform/secrets"
)

const (
	planFreeID = "00000000-0000-4000-8000-000000000051"
	planProID  = "00000000-0000-4000-8000-000000000053"

	domainShortID = "00000000-0000-4000-8000-000000000101"
	domainFileID  = "00000000-0000-4000-8000-000000000102"
	domainBioAID  = "00000000-0000-4000-8000-000000000103"

	wsTeamAID = "00000000-0000-4000-8000-000000000201"
	wsTeamBID = "00000000-0000-4000-8000-000000000202"
	wsPersPID = "00000000-0000-4000-8000-000000000203"
)

type seedUser struct {
	ID          string
	EmailID     string
	Email       string
	DisplayName string
	SecretKey   string
}

var users = []seedUser{
	{ID: "00000000-0000-4000-8000-000000000301", EmailID: "00000000-0000-4000-8000-000000000351", Email: "owner-a@linketic.test", DisplayName: "合成所有者A", SecretKey: "user_owner_a"},
	{ID: "00000000-0000-4000-8000-000000000302", EmailID: "00000000-0000-4000-8000-000000000352", Email: "admin-a@linketic.test", DisplayName: "合成管理员A", SecretKey: "user_admin_a"},
	{ID: "00000000-0000-4000-8000-000000000303", EmailID: "00000000-0000-4000-8000-000000000353", Email: "member-a@linketic.test", DisplayName: "合成成员A", SecretKey: "user_member_a"},
	{ID: "00000000-0000-4000-8000-000000000304", EmailID: "00000000-0000-4000-8000-000000000354", Email: "viewer-a@linketic.test", DisplayName: "合成访客成员A", SecretKey: "user_viewer_a"},
	{ID: "00000000-0000-4000-8000-000000000305", EmailID: "00000000-0000-4000-8000-000000000355", Email: "owner-b@linketic.test", DisplayName: "合成所有者B", SecretKey: "user_owner_b"},
	{ID: "00000000-0000-4000-8000-000000000306", EmailID: "00000000-0000-4000-8000-000000000356", Email: "user-p@linketic.test", DisplayName: "合成个人用户P", SecretKey: "user_personal_p"},
}

type seedStaff struct {
	ID          string
	Subject     string
	Role        string
	Email       string
	DisplayName string
}

var staffList = []seedStaff{
	{ID: "00000000-0000-4000-8000-000000000401", Subject: "local-dev:support", Role: "support", Email: "support@linketic.test", DisplayName: "本地客服支持"},
	{ID: "00000000-0000-4000-8000-000000000402", Subject: "local-dev:review", Role: "review", Email: "review@linketic.test", DisplayName: "本地内容审核"},
	{ID: "00000000-0000-4000-8000-000000000403", Subject: "local-dev:finance", Role: "finance", Email: "finance@linketic.test", DisplayName: "本地财务结算"},
	{ID: "00000000-0000-4000-8000-000000000404", Subject: "local-dev:ops", Role: "ops", Email: "ops@linketic.test", DisplayName: "本地平台运维"},
	{ID: "00000000-0000-4000-8000-000000000405", Subject: "local-dev:security", Role: "security", Email: "security@linketic.test", DisplayName: "本地安全合规"},
	{ID: "00000000-0000-4000-8000-000000000406", Subject: "local-dev:super_admin", Role: "super_admin", Email: "superadmin@linketic.test", DisplayName: "本地超级管理员"},
}

type seedLegal struct {
	ID         string
	Document   string
	Version    string
	ContentKey string
}

var legalDocs = []seedLegal{
	{ID: "00000000-0000-4000-8000-000000000501", Document: "terms", Version: "0.1.0-dev-only", ContentKey: "product/legal/terms.md"},
	{ID: "00000000-0000-4000-8000-000000000502", Document: "privacy", Version: "0.1.0-dev-only", ContentKey: "product/legal/privacy.md"},
	{ID: "00000000-0000-4000-8000-000000000503", Document: "aup", Version: "0.1.0-dev-only", ContentKey: "product/legal/aup.md"},
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintf(os.Stderr, "种子初始化失败: %v\n", err)
		os.Exit(1)
	}
}

func run() error {
	appEnv := strings.TrimSpace(os.Getenv("APP_ENV"))
	if appEnv == "" {
		appEnv = "development"
	}
	if appEnv != "development" && appEnv != "test" {
		return fmt.Errorf("安全拦截：cmd/seed 仅允许 development 或 test 环境，当前 APP_ENV=%q", appEnv)
	}

	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if err := assertSafeDSN(dsn); err != nil {
		return err
	}

	secretsPath := strings.TrimSpace(os.Getenv("DEV_SECRETS_PATH"))
	if secretsPath == "" {
		secretsPath = filepath.Join(".local", "dev-secrets.json")
	}

	passwordKeys := make([]string, 0, len(users)+len(staffList))
	for _, u := range users {
		passwordKeys = append(passwordKeys, u.SecretKey)
	}
	for _, s := range staffList {
		passwordKeys = append(passwordKeys, "staff_"+s.Role)
	}

	ds, changed, err := secrets.EnsureDevSecretsFile(secretsPath, appEnv, time.Now().UTC().Format(time.RFC3339), passwordKeys)
	if err != nil {
		return err
	}
	if changed {
		fmt.Printf("已生成或补齐随机本地密钥文件: %s（严禁提交）\n", secretsPath)
	} else {
		fmt.Printf("已复用现有随机本地密钥文件: %s\n", secretsPath)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	pool, err := db.Open(ctx, dsn)
	if err != nil {
		return err
	}
	defer pool.Close()

	tx, err := pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// 1. 公共平台域名（global，workspace_id 为 NULL）
	if err := seedDomains(ctx, tx); err != nil {
		return err
	}
	// 2. 仅开发环境测试版法律版本
	if err := seedLegalVersions(ctx, tx); err != nil {
		return err
	}
	// 3. 合成用户、邮箱与 Argon2id 密码凭据
	if err := seedUsers(ctx, tx, ds); err != nil {
		return err
	}
	// 4. 合成空间 A（Pro 四角色）、B（Pro 独立 Owner）、P（Free 个人）
	if err := seedWorkspaces(ctx, tx); err != nil {
		return err
	}
	// 4.1 开发测试用私有 Bio 域（绑定 team-a，用于根路径 root=true/slug='' 互斥测试 AT-046）
	if err := seedWorkspaceBioDomain(ctx, tx); err != nil {
		return err
	}
	// 5. 本地员工账号（含 super_admin，补齐 email/display_name/Argon2id password_hash）
	if err := seedStaffAccounts(ctx, tx, ds); err != nil {
		return err
	}

	if err := tx.Commit(ctx); err != nil {
		return err
	}

	fmt.Println("幂等种子初始化完成：")
	fmt.Println("  公共短域   : s.gojet.test (global, platform)")
	fmt.Println("  公共文件域 : f.content.test (global, platform)")
	fmt.Println("  私有主页域 : bio.team-a.test (global, cloudflare, team-a)")
	fmt.Println("  测试法律版 : terms / privacy / aup (0.1.0-dev-only，仅开发环境测试版，非正式法律文本)")
	fmt.Println("  合成空间   : team-a (Pro 四角色) / team-b (Pro 独立 Owner) / personal-p (Free 个人)")
	fmt.Println("  员工账号   : support / review / finance / ops / security / super_admin (local-dev:*，含邮箱与随机密码)")
	fmt.Printf("  随机口令键 : %s（明文仅保存在 %s）\n", strings.Join(passwordKeys, ", "), secretsPath)
	return nil
}

func assertSafeDSN(dsn string) error {
	if dsn == "" {
		return fmt.Errorf("POSTGRES_DSN 不能为空")
	}
	u, err := url.Parse(dsn)
	if err != nil {
		return fmt.Errorf("解析 POSTGRES_DSN 失败: %w", err)
	}
	host := u.Hostname()
	if host != "127.0.0.1" && host != "localhost" {
		return fmt.Errorf("安全拦截：种子脚本仅允许连接回环地址，当前 host=%q", host)
	}
	dbName := strings.TrimPrefix(u.Path, "/")
	if !strings.HasPrefix(dbName, "linketic_") || (!strings.HasSuffix(dbName, "_dev") && !strings.HasSuffix(dbName, "_test")) {
		return fmt.Errorf("安全拦截：种子脚本仅允许写入 linketic_*_dev 或 linketic_*_test，当前 db=%q", dbName)
	}
	return nil
}

func seedDomains(ctx context.Context, tx pgx.Tx) error {
	rows := []struct {
		ID      string
		Host    string
		Purpose string
	}{
		{domainShortID, "s.gojet.test", "short"},
		{domainFileID, "f.content.test", "file"},
	}
	for _, r := range rows {
		_, err := tx.Exec(ctx, `
			INSERT INTO domains (id, workspace_id, hostname, purpose, region, provider, state, verified_at)
			VALUES ($1, NULL, $2, $3, 'global', 'platform', 'active', now())
			ON CONFLICT (hostname) DO NOTHING
		`, id.MustParse(r.ID), r.Host, r.Purpose)
		if err != nil {
			return fmt.Errorf("写入公共域名 %s 失败: %w", r.Host, err)
		}
	}
	return nil
}

func seedLegalVersions(ctx context.Context, tx pgx.Tx) error {
	for _, doc := range legalDocs {
		body, err := os.ReadFile(filepath.FromSlash(doc.ContentKey))
		if err != nil {
			// 若未在仓库根运行，使用明确标注的占位测试摘要
			body = []byte("仅开发环境测试版占位文本：" + doc.Document)
		}
		sum := sha256.Sum256(body)
		digestHex := hex.EncodeToString(sum[:])
		_, err = tx.Exec(ctx, `
			INSERT INTO legal_versions (id, document, version, digest, content_key, effective_at)
			VALUES ($1, $2, $3, $4, $5, '2026-01-01T00:00:00Z')
			ON CONFLICT (document, version) DO NOTHING
		`, id.MustParse(doc.ID), doc.Document, doc.Version, digestHex, doc.ContentKey)
		if err != nil {
			return fmt.Errorf("写入测试法律版本 %s 失败: %w", doc.Document, err)
		}
	}
	return nil
}

func seedUsers(ctx context.Context, tx pgx.Tx, ds secrets.DevSecrets) error {
	for _, u := range users {
		uid := id.MustParse(u.ID)
		_, err := tx.Exec(ctx, `
			INSERT INTO users (id, display_name, time_zone, state)
			VALUES ($1, $2, 'Asia/Shanghai', 'active')
			ON CONFLICT (id) DO NOTHING
		`, uid, u.DisplayName)
		if err != nil {
			return fmt.Errorf("写入合成用户 %s 失败: %w", u.Email, err)
		}

		emailKey := strings.ToLower(strings.TrimSpace(u.Email))
		_, err = tx.Exec(ctx, `
			INSERT INTO user_emails (id, user_id, address, email_key, verified_at, is_primary)
			VALUES ($1, $2, $3, $4, now(), true)
			ON CONFLICT (id) DO NOTHING
		`, id.MustParse(u.EmailID), uid, u.Email, emailKey)
		if err != nil {
			return fmt.Errorf("写入用户邮箱 %s 失败: %w", u.Email, err)
		}

		var exists bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM credentials WHERE user_id = $1)`, uid).Scan(&exists); err != nil {
			return err
		}
		if !exists {
			plain := ds.SeedPasswords[u.SecretKey]
			phc, err := password.Hash(plain)
			if err != nil {
				return fmt.Errorf("生成用户 %s 密码哈希失败: %w", u.Email, err)
			}
			if _, err := tx.Exec(ctx, `
				INSERT INTO credentials (user_id, password_hash) VALUES ($1, $2)
				ON CONFLICT (user_id) DO NOTHING
			`, uid, phc); err != nil {
				return fmt.Errorf("写入用户凭据 %s 失败: %w", u.Email, err)
			}
		}

		// 幂等补齐开发法律版本接受记录
		for _, doc := range legalDocs {
			var accepted bool
			docUUID := id.MustParse(doc.ID)
			if err := tx.QueryRow(ctx, `
				SELECT EXISTS(SELECT 1 FROM legal_events WHERE user_id = $1 AND version_id = $2 AND source = 'seed_dev')
			`, uid, docUUID).Scan(&accepted); err != nil {
				return err
			}
			if !accepted {
				if _, err := tx.Exec(ctx, `
					INSERT INTO legal_events (id, user_id, version_id, source, action, purpose)
					VALUES ($1, $2, $3, 'seed_dev', 'accept', 'dev_fixture_notice')
				`, id.NewV7(), uid, docUUID); err != nil {
					return fmt.Errorf("写入法律记录失败: %w", err)
				}
			}
		}
	}
	return nil
}

func seedWorkspaces(ctx context.Context, tx pgx.Tx) error {
	spaces := []struct {
		ID          string
		Name        string
		Slug        string
		PersonalFor *uuid.UUID
		PlanID      string
	}{
		{wsTeamAID, "合成团队 A（Pro）", "team-a", nil, planProID},
		{wsTeamBID, "合成团队 B（Pro）", "team-b", nil, planProID},
		{wsPersPID, "合成个人空间 P（Free）", "personal-p", ptrUUID(users[5].ID), planFreeID},
	}
	for _, sp := range spaces {
		var pfor any
		if sp.PersonalFor != nil {
			pfor = *sp.PersonalFor
		}
		_, err := tx.Exec(ctx, `
			INSERT INTO workspaces (id, name, slug, personal_for, plan_id, region, state)
			VALUES ($1, $2, $3, $4, $5, 'global', 'active')
			ON CONFLICT (slug) DO NOTHING
		`, id.MustParse(sp.ID), sp.Name, sp.Slug, pfor, id.MustParse(sp.PlanID))
		if err != nil {
			return fmt.Errorf("写入空间 %s 失败: %w", sp.Slug, err)
		}
	}

	members := []struct {
		WsID   string
		UserID string
		Role   string
	}{
		{wsTeamAID, users[0].ID, "owner"},
		{wsTeamAID, users[1].ID, "admin"},
		{wsTeamAID, users[2].ID, "member"},
		{wsTeamAID, users[3].ID, "viewer"},
		{wsTeamBID, users[4].ID, "owner"},
		{wsPersPID, users[5].ID, "owner"},
	}
	for _, m := range members {
		_, err := tx.Exec(ctx, `
			INSERT INTO members (workspace_id, user_id, role)
			VALUES ($1, $2, $3)
			ON CONFLICT (workspace_id, user_id) DO NOTHING
		`, id.MustParse(m.WsID), id.MustParse(m.UserID), m.Role)
		if err != nil {
			return fmt.Errorf("写入空间成员 (%s/%s) 失败: %w", m.WsID, m.Role, err)
		}
	}
	return nil
}

func seedWorkspaceBioDomain(ctx context.Context, tx pgx.Tx) error {
	_, err := tx.Exec(ctx, `
		INSERT INTO domains (id, workspace_id, hostname, purpose, region, provider, state, default_url, verified_at)
		VALUES ($1, $2, 'bio.team-a.test', 'bio', 'global', 'cloudflare', 'active', NULL, now())
		ON CONFLICT (hostname) DO NOTHING
	`, id.MustParse(domainBioAID), id.MustParse(wsTeamAID))
	if err != nil {
		return fmt.Errorf("写入私有 Bio 测试域名 bio.team-a.test 失败: %w", err)
	}
	return nil
}

func seedStaffAccounts(ctx context.Context, tx pgx.Tx, ds secrets.DevSecrets) error {
	for _, s := range staffList {
		emailKey := strings.ToLower(strings.TrimSpace(s.Email))
		plain := ds.SeedPasswords["staff_"+s.Role]
		var phc string
		if plain != "" {
			hashed, err := password.Hash(plain)
			if err != nil {
				return fmt.Errorf("生成员工 %s 密码哈希失败: %w", s.Subject, err)
			}
			phc = hashed
		}
		_, err := tx.Exec(ctx, `
			INSERT INTO staff (id, sso_subject, role, active, email, email_key, display_name, password_hash, updated_at)
			VALUES ($1, $2, $3, true, $4, $5, $6, NULLIF($7, ''), now())
			ON CONFLICT (sso_subject) DO UPDATE SET
			  email = COALESCE(staff.email, EXCLUDED.email),
			  email_key = COALESCE(staff.email_key, EXCLUDED.email_key),
			  display_name = COALESCE(staff.display_name, EXCLUDED.display_name),
			  password_hash = COALESCE(NULLIF(staff.password_hash, ''), EXCLUDED.password_hash)
		`, id.MustParse(s.ID), s.Subject, s.Role, s.Email, emailKey, s.DisplayName, phc)
		if err != nil {
			return fmt.Errorf("写入员工账号 %s 失败: %w", s.Subject, err)
		}
	}
	return nil
}

func ptrUUID(s string) *uuid.UUID {
	u := id.MustParse(s)
	return &u
}
