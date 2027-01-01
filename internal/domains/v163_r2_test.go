package domains

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/id"
)

func TestHandleCreateBlocksPlatformReleasedCrossRegionAndDBReserved(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("跳过 domains 集成测试：未设置 POSTGRES_DSN")
	}
	if !strings.Contains(dsn, "linketic_test") {
		t.Fatalf("安全拦截：仅允许 linketic_test 库，当前 DSN=%q", dsn)
	}
	pool, err := pgxpool.New(context.Background(), dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	ctx := context.Background()
	uID, wsID, platDomID, cnDomID := id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7()
	proPlanID := uuid.MustParse("00000000-0000-4000-8000-000000000053")
	sfx := strings.ReplaceAll(wsID.String(), "-", "")[20:]
	platHost := "plat-" + sfx + ".example.org"
	cnHost := "cn-" + sfx + ".example.org"
	dbResRoot := "dbrez-" + sfx + ".example.org"

	var prevDomainsSetting []byte
	hadPrev := pool.QueryRow(ctx, `SELECT value FROM system_settings WHERE key='domains'`).Scan(&prevDomainsSetting) == nil
	t.Cleanup(func() {
		bg := context.Background()
		if hadPrev {
			_, _ = pool.Exec(bg, `UPDATE system_settings SET value=$1 WHERE key='domains'`, prevDomainsSetting)
		} else {
			_, _ = pool.Exec(bg, `DELETE FROM system_settings WHERE key='domains'`)
		}
		_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE workspace_id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM domains WHERE id IN ($1,$2)`, platDomID, cnDomID)
		_, _ = pool.Exec(bg, `DELETE FROM members WHERE workspace_id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM workspaces WHERE id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id=$1`, uID)
	})

	if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1,'Dom R2 User','active')`, uID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO workspaces (id, name, slug, region, plan_id, state) VALUES ($1,'Dom R2',$2,'global',$3,'active')`, wsID, "dom-r2-"+sfx, proPlanID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1,$2,'owner')`, wsID, uID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO domains (id, hostname, purpose, region, provider, state, ownership_record) VALUES ($1,$2,'short','global','platform','released','old')`, platDomID, platHost); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO domains (id, workspace_id, hostname, purpose, region, provider, state, ownership_record) VALUES ($1,$2,$3,'short','cn','caddy','released','old')`, cnDomID, wsID, cnHost); err != nil {
		t.Fatal(err)
	}
	resVal, _ := json.Marshal(map[string]any{"reserved_root_domains": []string{dbResRoot}})
	if _, err := pool.Exec(ctx, `INSERT INTO system_settings (key, value, version) VALUES ('domains', $1, 1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`, resVal); err != nil {
		t.Fatal(err)
	}

	svc := NewService(pool, nil, "global", "edge.example.org", "s.example.org", "f.example.org")
	post := func(hostname string) *httptest.ResponseRecorder {
		body, _ := json.Marshal(map[string]string{"hostname": hostname, "purpose": "short"})
		req := httptest.NewRequest(http.MethodPost, "/api/v1/workspaces/"+wsID.String()+"/domains", bytes.NewReader(body))
		rctx := chi.NewRouteContext()
		rctx.URLParams.Add("wid", wsID.String())
		req = req.WithContext(context.WithValue(req.Context(), chi.RouteCtxKey, rctx))
		req = req.WithContext(httpapi.WithAuthPrincipal(req.Context(), httpapi.AuthPrincipal{UserID: uID}))
		rec := httptest.NewRecorder()
		svc.HandleCreate(rec, req)
		return rec
	}

	if r1 := post(platHost); r1.Code != http.StatusConflict || !strings.Contains(r1.Body.String(), "domain_reserved_platform") {
		t.Fatalf("应禁止客户认领 released 平台域，实际 %d %s", r1.Code, r1.Body.String())
	}
	if r2 := post(cnHost); r2.Code != http.StatusConflict {
		t.Fatalf("应禁止跨 region 重绑 released 域名，实际 %d %s", r2.Code, r2.Body.String())
	}
	if r3 := post("go." + dbResRoot); r3.Code != http.StatusBadRequest {
		t.Fatalf("应热读 DB reserved_root_domains 拦截，实际 %d %s", r3.Code, r3.Body.String())
	}
}
