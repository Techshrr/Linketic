package edge

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/id"
)

func TestEdgeRegionIsolationAT067(t *testing.T) {
	pool, rdb, userID, wsID, _ := openTestDeps(t)
	ctx := context.Background()

	// 创建一条属于 cn 区域的合成域名 + 空间 + 资源
	cnUser := id.NewV7()
	cnWS := id.NewV7()
	cnDom := id.NewV7()
	cnRes := id.NewV7()
	sfx := strings.ReplaceAll(cnDom.String(), "-", "")[22:]
	cnHost := "cn-iso-" + sfx + ".test"

	var planID string
	if err := pool.QueryRow(ctx, `SELECT id::text FROM plan_versions ORDER BY revision ASC LIMIT 1`).Scan(&planID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1, 'CNUser', 'active')`, cnUser); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO workspaces (id, name, slug, personal_for, plan_id, region, state)
		VALUES ($1, 'CNWS', $2, $3, $4::uuid, 'cn', 'active')
	`, cnWS, "cn-ws-"+sfx, cnUser, planID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO domains (id, workspace_id, hostname, purpose, region, provider, state)
		VALUES ($1, $2, $3, 'short', 'cn', 'caddy', 'active')
	`, cnDom, cnWS, cnHost); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO resources (id, workspace_id, created_by, kind, title, target_url, state, review)
		VALUES ($1, $2, $3, 'url', 'CNLink', 'https://example.cn/target', 'active', 'approved')
	`, cnRes, cnWS, cnUser); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO addresses (id, workspace_id, resource_id, domain_id, slug, status)
		VALUES ($1, $2, $3, $4, 'cnslug', 'primary')
	`, id.NewV7(), cnWS, cnRes, cnDom); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM addresses WHERE workspace_id = $1`, cnWS)
		_, _ = pool.Exec(bg, `DELETE FROM resources WHERE workspace_id = $1`, cnWS)
		_, _ = pool.Exec(bg, `DELETE FROM domains WHERE id = $1`, cnDom)
		_, _ = pool.Exec(bg, `DELETE FROM workspaces WHERE id = $1`, cnWS)
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id = $1`, cnUser)
		_ = userID
		_ = wsID
	})

	// global 区域实例绝不允许服务 cn 区域域名（即使伪造 CF-IPCountry=CN 或 X-Forwarded-For）
	globalSvc := NewService(pool, rdb, config.Config{
		AppEnv:        "test",
		Region:        "global",
		ShortHost:     "s.gojet.test",
		WebOrigin:     "http://127.0.0.1:4321",
		SessionSecret: "region-iso-secret",
	}, nil)
	globalSvc.ConsumerKey = "edge-router:test-iso:" + sfx
	globalSvc.PolicyLease = 5 * time.Second
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM edge_offsets WHERE consumer = $1`, globalSvc.ConsumerKey)
	})
	if err := globalSvc.SyncChanges(ctx); err != nil {
		t.Fatal(err)
	}
	globalRouter := NewRouter(globalSvc, nil)

	req := httptest.NewRequest(http.MethodGet, "http://"+cnHost+"/cnslug", nil)
	req.Header.Set("CF-IPCountry", "CN")
	req.Header.Set("X-Forwarded-For", "1.1.1.1")
	rec := httptest.NewRecorder()
	globalRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusMisdirectedRequest || rec.Header().Get("Location") != "" {
		t.Fatalf("AT-067：global 节点绝不能响应 cn 域路由，实际 code=%d loc=%q", rec.Code, rec.Header().Get("Location"))
	}

	// 验证 /_lk/status stage 为 M8
	sRec := httptest.NewRecorder()
	globalRouter.ServeHTTP(sRec, httptest.NewRequest(http.MethodGet, "http://s.gojet.test/_lk/status", nil))
	if sRec.Code != http.StatusOK || !strings.Contains(sRec.Body.String(), `"stage":"M8"`) {
		t.Fatalf("期望 /_lk/status stage=M8，实际 code=%d body=%s", sRec.Code, sRec.Body.String())
	}

	// cn 区域实例可正常服务 cn 域名
	cnSvc := NewService(pool, rdb, config.Config{
		AppEnv:        "test",
		Region:        "cn",
		ShortHost:     "s.gojet.test",
		WebOrigin:     "http://127.0.0.1:4321",
		SessionSecret: "region-iso-secret",
	}, nil)
	cnSvc.ConsumerKey = "edge-router:test-cn:" + sfx
	cnSvc.PolicyLease = 5 * time.Second
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM edge_offsets WHERE consumer = $1`, cnSvc.ConsumerKey)
	})
	if err := cnSvc.SyncChanges(ctx); err != nil {
		t.Fatal(err)
	}
	cnRec := httptest.NewRecorder()
	NewRouter(cnSvc, nil).ServeHTTP(cnRec, httptest.NewRequest(http.MethodGet, "http://"+cnHost+"/cnslug", nil))
	if cnRec.Code != http.StatusFound || cnRec.Header().Get("Location") != "https://example.cn/target" {
		t.Fatalf("cn 节点应正常 302 跳转本区资源，实际 code=%d loc=%q", cnRec.Code, cnRec.Header().Get("Location"))
	}
}
