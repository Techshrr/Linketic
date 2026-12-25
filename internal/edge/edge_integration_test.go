package edge

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	goredis "github.com/redis/go-redis/v9"

	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/password"
)

func openTestDeps(t *testing.T) (*pgxpool.Pool, *goredis.Client, uuid.UUID, uuid.UUID, uuid.UUID) {
	t.Helper()
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("跳过集成测试：未设置 POSTGRES_DSN（请指向隔离的 linketic_test 库）")
	}
	if !strings.Contains(dsn, "linketic_test") {
		t.Fatalf("安全拦截：集成测试仅允许使用 linketic_test 库，当前 DSN=%q", dsn)
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("连接测试库失败: %v", err)
	}
	t.Cleanup(pool.Close)

	var rdb *goredis.Client
	if rurl := strings.TrimSpace(os.Getenv("REDIS_URL")); rurl != "" {
		opt, err := goredis.ParseURL(rurl)
		if err == nil {
			rdb = goredis.NewClient(opt)
			t.Cleanup(func() { _ = rdb.Close() })
		}
	}

	// 读取已有的测试用 plan_id 与创建一个临时合成 user + workspace，测试结束清理
	var planID uuid.UUID
	if err := pool.QueryRow(ctx, `SELECT id FROM plan_versions ORDER BY revision ASC LIMIT 1`).Scan(&planID); err != nil {
		t.Fatalf("未找到 plan_versions 种子数据: %v", err)
	}
	userID := id.NewV7()
	wsID := id.NewV7()
	domID := id.NewV7()
	rawUID := strings.ReplaceAll(userID.String(), "-", "")
	slugSuffix := rawUID[len(rawUID)-10:]

	if _, err := pool.Exec(ctx, `
		INSERT INTO users (id, display_name, state) VALUES ($1, 'EdgeTestUser', 'active')
	`, userID); err != nil {
		t.Fatalf("插入测试用户失败: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO workspaces (id, name, slug, personal_for, plan_id, region, state)
		VALUES ($1, 'EdgeTestWS', $2, $3, $4, 'global', 'active')
	`, wsID, "edge-ws-"+slugSuffix, userID, planID); err != nil {
		t.Fatalf("插入测试空间失败: %v", err)
	}
	host := fmt.Sprintf("edge-%s.test", slugSuffix)
	if _, err := pool.Exec(ctx, `
		INSERT INTO domains (id, workspace_id, hostname, purpose, region, provider, state, not_found_url)
		VALUES ($1, $2, $3, 'short', 'global', 'cloudflare', 'active', 'https://fallback.example.org/404')
	`, domID, wsID, host); err != nil {
		t.Fatalf("插入测试域名失败: %v", err)
	}

	t.Cleanup(func() {
		bg := context.Background()
		if rdb != nil {
			for _, sl := range []string{"sec01", "sched1", "exp01", "lim03", "dead01", "nope99", "sync01", "burn01", "file01"} {
				_ = rdb.Del(bg, redisKeyPrefix+host+"/"+sl).Err()
			}
		}
		mustExec := func(q string, args ...any) {
			if _, err := pool.Exec(bg, q, args...); err != nil {
				t.Errorf("测试清理失败 SQL=%q: %v", q, err)
			}
		}
		mustExec(`DELETE FROM access_claims WHERE resource_id IN (SELECT id FROM resources WHERE workspace_id = $1)`, wsID)
		mustExec(`DELETE FROM access_grants WHERE resource_id IN (SELECT id FROM resources WHERE workspace_id = $1)`, wsID)
		mustExec(`DELETE FROM addresses WHERE workspace_id = $1`, wsID)
		mustExec(`DELETE FROM edge_changes WHERE entity_id IN (SELECT id FROM resources WHERE workspace_id = $1)`, wsID)
		mustExec(`DELETE FROM resources WHERE workspace_id = $1`, wsID)
		mustExec(`DELETE FROM files WHERE workspace_id = $1`, wsID)
		mustExec(`DELETE FROM uploads WHERE workspace_id = $1`, wsID)
		mustExec(`DELETE FROM domain_checks WHERE domain_id = $1`, domID)
		mustExec(`DELETE FROM edge_changes WHERE entity_id = $1`, domID)
		mustExec(`DELETE FROM domains WHERE id = $1`, domID)
		mustExec(`DELETE FROM workspaces WHERE id = $1`, wsID)
		mustExec(`DELETE FROM users WHERE id = $1`, userID)
	})

	return pool, rdb, userID, wsID, domID
}

func extractHiddenInput(body, name string) string {
	marker := `name="` + name + `" value="`
	idx := strings.Index(body, marker)
	if idx < 0 {
		return ""
	}
	rest := body[idx+len(marker):]
	end := strings.Index(rest, `"`)
	if end < 0 {
		return ""
	}
	return rest[:end]
}

func TestEdgeM3IntegrationAll(t *testing.T) {
	pool, rdb, userID, wsID, domID := openTestDeps(t)
	ctx := context.Background()

	var host string
	if err := pool.QueryRow(ctx, `SELECT hostname FROM domains WHERE id = $1`, domID).Scan(&host); err != nil {
		t.Fatal(err)
	}

	cfg := config.Config{
		AppEnv:        "test",
		Region:        "global",
		ShortHost:     "s.gojet.test",
		WebOrigin:     "http://127.0.0.1:4321",
		SessionSecret: "integration-test-secret",
	}
	svc := NewService(pool, rdb, cfg, nil)
	svc.ConsumerKey = "edge-router:test:" + uuid.NewString()[:8]
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM edge_offsets WHERE consumer = $1`, svc.ConsumerKey)
	})
	svc.PolicyLease = 1500 * time.Millisecond
	if err := svc.SyncChanges(ctx); err != nil {
		t.Fatalf("初始同步失败: %v", err)
	}
	router := NewRouter(svc, nil)

	t.Run("AT-029_OG与HEAD脱敏", func(t *testing.T) {
		resID := id.NewV7()
		hash, err := password.Hash("SecretPass123!")
		if err != nil {
			t.Fatal(err)
		}
		_, err = pool.Exec(ctx, `
			INSERT INTO resources (id, workspace_id, created_by, kind, title, target_url, access_hash, state, review)
			VALUES ($1, $2, $3, 'url', '机密内部标题绝不外泄', 'https://secret.example.org/doc', $4, 'active', 'approved')
		`, resID, wsID, userID, hash)
		if err != nil {
			t.Fatal(err)
		}
		_, err = pool.Exec(ctx, `
			INSERT INTO addresses (id, workspace_id, resource_id, domain_id, slug, status)
			VALUES ($1, $2, $3, $4, 'sec01', 'primary')
		`, id.NewV7(), wsID, resID, domID)
		if err != nil {
			t.Fatal(err)
		}

		// HEAD
		req := httptest.NewRequest(http.MethodHead, "http://"+host+"/sec01", nil)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Header().Get("Location") != "" {
			t.Fatalf("HEAD 受保护资源绝不能泄露 Location: %q", rec.Header().Get("Location"))
		}
		if rec.Code != http.StatusForbidden {
			t.Fatalf("期望 403，实际 %d", rec.Code)
		}

		// 预览机器人 UA
		botReq := httptest.NewRequest(http.MethodGet, "http://"+host+"/sec01", nil)
		botReq.Header.Set("User-Agent", "Twitterbot/1.0")
		botRec := httptest.NewRecorder()
		router.ServeHTTP(botRec, botReq)
		if botRec.Header().Get("Location") != "" {
			t.Fatal("机器人访问受保护资源绝不能泄露 Location")
		}
		if strings.Contains(botRec.Body.String(), "机密内部标题绝不外泄") {
			t.Fatal("机器人访问受保护资源绝不能泄露私密标题")
		}

		// 普通 GET 返回输密页，不含私密标题与 OG
		getReq := httptest.NewRequest(http.MethodGet, "http://"+host+"/sec01", nil)
		getRec := httptest.NewRecorder()
		router.ServeHTTP(getRec, getReq)
		if getRec.Code != http.StatusForbidden {
			t.Fatalf("输密页期望 403，实际 %d", getRec.Code)
		}
		body := getRec.Body.String()
		if !strings.Contains(body, "请输入分享者设置的访问密码") {
			t.Fatal("缺少规范输密提示文案")
		}
		if strings.Contains(body, "机密内部标题绝不外泄") || strings.Contains(body, "og:") {
			t.Fatal("输密页绝不能泄露私密标题或 OG 标签")
		}

		// 错误密码解锁失败
		challenge := extractHiddenInput(body, "challenge")
		if challenge == "" {
			t.Fatal("输密页缺少 challenge")
		}
		formBad := url.Values{"challenge": {challenge}, "password": {"WrongPass!"}}
		postBad := httptest.NewRequest(http.MethodPost, "http://"+host+"/_lk/unlock", strings.NewReader(formBad.Encode()))
		postBad.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		recBad := httptest.NewRecorder()
		router.ServeHTTP(recBad, postBad)
		if recBad.Code != http.StatusForbidden || recBad.Header().Get("Location") != "" {
			t.Fatalf("错密应返回 403 且无 Location，实际 code=%d", recBad.Code)
		}

		// 正确密码解锁成功 -> 303 + HttpOnly + SameSite=Lax + host-only Cookie
		formOK := url.Values{"challenge": {challenge}, "password": {"SecretPass123!"}}
		postOK := httptest.NewRequest(http.MethodPost, "http://"+host+"/_lk/unlock", strings.NewReader(formOK.Encode()))
		postOK.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		recOK := httptest.NewRecorder()
		router.ServeHTTP(recOK, postOK)
		if recOK.Code != http.StatusSeeOther || recOK.Header().Get("Location") != "/sec01" {
			t.Fatalf("解锁成功应 303 跳回原路径，实际 code=%d loc=%q", recOK.Code, recOK.Header().Get("Location"))
		}
		grantCookies := recOK.Result().Cookies()
		if len(grantCookies) != 1 || !grantCookies[0].HttpOnly || grantCookies[0].Domain != "" {
			t.Fatalf("授权 Cookie 属性不合规范: %+v", grantCookies)
		}

		// 携带授权 Cookie 访问应 302 跳转目标
		authedReq := httptest.NewRequest(http.MethodGet, "http://"+host+"/sec01", nil)
		authedReq.AddCookie(grantCookies[0])
		authedRec := httptest.NewRecorder()
		router.ServeHTTP(authedRec, authedReq)
		if authedRec.Code != http.StatusFound || authedRec.Header().Get("Location") != "https://secret.example.org/doc" {
			t.Fatalf("已授权访问应 302 目标，实际 code=%d loc=%q", authedRec.Code, authedRec.Header().Get("Location"))
		}

		// 改密码递增 policy_version 后旧授权必须立即失效
		_, err = pool.Exec(ctx, `
			UPDATE resources SET policy_version = policy_version + 1 WHERE id = $1
		`, resID)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = pool.Exec(ctx, `
			INSERT INTO edge_changes (entity, entity_id, version, effect) VALUES ('resource', $1, 2, 'invalidate')
		`, resID)
		_ = svc.SyncChanges(ctx)

		staleReq := httptest.NewRequest(http.MethodGet, "http://"+host+"/sec01", nil)
		staleReq.AddCookie(grantCookies[0])
		staleRec := httptest.NewRecorder()
		router.ServeHTTP(staleRec, staleReq)
		if staleRec.Code != http.StatusForbidden || staleRec.Header().Get("Location") != "" {
			t.Fatalf("策略更新后旧授权必须立即失效，实际 code=%d", staleRec.Code)
		}
	})

	t.Run("AT-030_时间窗与50并发严格限次", func(t *testing.T) {
		// 未开始
		resFuture := id.NewV7()
		_, _ = pool.Exec(ctx, `
			INSERT INTO resources (id, workspace_id, created_by, kind, title, target_url, active_from, state, review)
			VALUES ($1, $2, $3, 'url', 'Future', 'https://example.org/future', now() + interval '1 hour', 'active', 'approved')
		`, resFuture, wsID, userID)
		_, _ = pool.Exec(ctx, `
			INSERT INTO addresses (id, workspace_id, resource_id, domain_id, slug, status)
			VALUES ($1, $2, $3, $4, 'sched1', 'primary')
		`, id.NewV7(), wsID, resFuture, domID)
		req := httptest.NewRequest(http.MethodGet, "http://"+host+"/sched1", nil)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if !strings.Contains(rec.Body.String(), "链接尚未生效") {
			t.Fatalf("未开始资源应显示「链接尚未生效」，实际 %d %s", rec.Code, rec.Body.String())
		}

		// 已过期
		resExp := id.NewV7()
		_, _ = pool.Exec(ctx, `
			INSERT INTO resources (id, workspace_id, created_by, kind, title, target_url, expires_at, state, review)
			VALUES ($1, $2, $3, 'url', 'Expired', 'https://example.org/expired', now() - interval '1 minute', 'active', 'approved')
		`, resExp, wsID, userID)
		_, _ = pool.Exec(ctx, `
			INSERT INTO addresses (id, workspace_id, resource_id, domain_id, slug, status)
			VALUES ($1, $2, $3, $4, 'exp01', 'primary')
		`, id.NewV7(), wsID, resExp, domID)
		rec = httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "http://"+host+"/exp01", nil))
		if rec.Code != http.StatusGone || !strings.Contains(rec.Body.String(), "链接已过期") {
			t.Fatalf("已过期资源应返回 410 「链接已过期」，实际 %d", rec.Code)
		}

		// 严格限次 max_clicks = 3，50 并发严格放行 3 次
		resLim := id.NewV7()
		_, err := pool.Exec(ctx, `
			INSERT INTO resources (id, workspace_id, created_by, kind, title, target_url, max_clicks, state, review)
			VALUES ($1, $2, $3, 'url', 'Limited', 'https://example.org/limited', 3, 'active', 'approved')
		`, resLim, wsID, userID)
		if err != nil {
			t.Fatal(err)
		}
		_, err = pool.Exec(ctx, `
			INSERT INTO addresses (id, workspace_id, resource_id, domain_id, slug, status)
			VALUES ($1, $2, $3, $4, 'lim03', 'primary')
		`, id.NewV7(), wsID, resLim, domID)
		if err != nil {
			t.Fatal(err)
		}

		// HEAD 与普通 GET 不扣次数
		headRec := httptest.NewRecorder()
		router.ServeHTTP(headRec, httptest.NewRequest(http.MethodHead, "http://"+host+"/lim03", nil))
		getRec := httptest.NewRecorder()
		router.ServeHTTP(getRec, httptest.NewRequest(http.MethodGet, "http://"+host+"/lim03", nil))
		if getRec.Code != http.StatusOK || !strings.Contains(getRec.Body.String(), "确认继续访问") {
			t.Fatalf("限次 GET 应返回确认页，实际 %d", getRec.Code)
		}
		ch := extractHiddenInput(getRec.Body.String(), "challenge")
		if ch == "" {
			t.Fatal("确认页缺少 challenge")
		}

		var usedBefore int64
		_ = pool.QueryRow(ctx, `SELECT used_count FROM resources WHERE id = $1`, resLim).Scan(&usedBefore)
		if usedBefore != 0 {
			t.Fatalf("HEAD/GET 确认页不应扣次数，实际 used=%d", usedBefore)
		}

		const total = 50
		var allowed int32
		var denied int32
		var wg sync.WaitGroup
		wg.Add(total)
		start := make(chan struct{})
		for i := 0; i < total; i++ {
			go func() {
				defer wg.Done()
				<-start
				form := url.Values{"challenge": {ch}, "claim_key": {id.NewV7().String()}}
				preq := httptest.NewRequest(http.MethodPost, "http://"+host+"/_lk/claim", strings.NewReader(form.Encode()))
				preq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
				prec := httptest.NewRecorder()
				router.ServeHTTP(prec, preq)
				if prec.Code == http.StatusFound && prec.Header().Get("Location") == "https://example.org/limited" {
					atomic.AddInt32(&allowed, 1)
				} else if prec.Code == http.StatusGone {
					atomic.AddInt32(&denied, 1)
				} else {
					t.Errorf("意外响应: code=%d loc=%q", prec.Code, prec.Header().Get("Location"))
				}
			}()
		}
		close(start)
		wg.Wait()

		if allowed != 3 || denied != total-3 {
			t.Fatalf("50 并发限次 3 期望 allowed=3 denied=47，实际 allowed=%d denied=%d", allowed, denied)
		}
		var usedAfter int64
		_ = pool.QueryRow(ctx, `SELECT used_count FROM resources WHERE id = $1`, resLim).Scan(&usedAfter)
		if usedAfter != 3 {
			t.Fatalf("最终 used_count 期望 3，实际 %d", usedAfter)
		}
	})

	t.Run("AT-032_未知域与墓碑绝不落入not_found_url", func(t *testing.T) {
		// 未知 Host -> 421
		unkRec := httptest.NewRecorder()
		router.ServeHTTP(unkRec, httptest.NewRequest(http.MethodGet, "http://unknown-host-xyz.test/abc", nil))
		if unkRec.Code != http.StatusMisdirectedRequest || unkRec.Header().Get("Location") != "" {
			t.Fatalf("未知 Host 应返回 421 且无 Location，实际 code=%d loc=%q", unkRec.Code, unkRec.Header().Get("Location"))
		}

		// tombstone -> 410，绝不跳转 domain.not_found_url
		resTomb := id.NewV7()
		_, _ = pool.Exec(ctx, `
			INSERT INTO resources (id, workspace_id, created_by, kind, title, target_url, state, review)
			VALUES ($1, $2, $3, 'url', 'Tomb', 'https://example.org/old', 'active', 'approved')
		`, resTomb, wsID, userID)
		_, _ = pool.Exec(ctx, `
			INSERT INTO addresses (id, workspace_id, resource_id, domain_id, slug, status)
			VALUES ($1, $2, $3, $4, 'dead01', 'tombstone')
		`, id.NewV7(), wsID, resTomb, domID)
		tRec := httptest.NewRecorder()
		router.ServeHTTP(tRec, httptest.NewRequest(http.MethodGet, "http://"+host+"/dead01", nil))
		if tRec.Code != http.StatusGone || tRec.Header().Get("Location") != "" {
			t.Fatalf("tombstone 应返回 410 且绝不跳转 not_found_url，实际 code=%d loc=%q", tRec.Code, tRec.Header().Get("Location"))
		}

		// 已知 active 域无匹配 -> 跳转已配置 not_found_url
		missRec := httptest.NewRecorder()
		router.ServeHTTP(missRec, httptest.NewRequest(http.MethodGet, "http://"+host+"/nope99", nil))
		if missRec.Code != http.StatusFound || missRec.Header().Get("Location") != "https://fallback.example.org/404" {
			t.Fatalf("已知域真正无匹配应跳转 not_found_url，实际 code=%d loc=%q", missRec.Code, missRec.Header().Get("Location"))
		}
	})

	t.Run("AT-033_断线503保护与重连补齐", func(t *testing.T) {
		resID := id.NewV7()
		_, _ = pool.Exec(ctx, `
			INSERT INTO resources (id, workspace_id, created_by, kind, title, target_url, state, review)
			VALUES ($1, $2, $3, 'url', 'SyncTest', 'https://example.org/sync', 'active', 'approved')
		`, resID, wsID, userID)
		_, _ = pool.Exec(ctx, `
			INSERT INTO addresses (id, workspace_id, resource_id, domain_id, slug, status)
			VALUES ($1, $2, $3, $4, 'sync01', 'primary')
		`, id.NewV7(), wsID, resID, domID)

		// 先预热缓存
		okRec := httptest.NewRecorder()
		router.ServeHTTP(okRec, httptest.NewRequest(http.MethodGet, "http://"+host+"/sync01", nil))
		if okRec.Code != http.StatusFound {
			t.Fatalf("预热期望 302，实际 %d", okRec.Code)
		}

		// 模拟断线
		discRec := httptest.NewRecorder()
		router.ServeHTTP(discRec, httptest.NewRequest(http.MethodPost, "http://"+host+"/_lk/debug/disconnect", strings.NewReader(`{"seconds":30}`)))
		if discRec.Code != http.StatusOK {
			t.Fatalf("模拟断线控制失败: %d", discRec.Code)
		}

		// 断线期间将资源暂停并写入 edge_changes
		_, _ = pool.Exec(ctx, `UPDATE resources SET state = 'paused', policy_version = 2 WHERE id = $1`, resID)
		_, _ = pool.Exec(ctx, `INSERT INTO edge_changes (entity, entity_id, version, effect) VALUES ('resource', $1, 2, 'invalidate')`, resID)

		// 断线期间请求必须拒绝服务（503 + Retry-After），不得吐出缓存中的 302
		downRec := httptest.NewRecorder()
		router.ServeHTTP(downRec, httptest.NewRequest(http.MethodGet, "http://"+host+"/sync01", nil))
		if downRec.Code != http.StatusServiceUnavailable || downRec.Header().Get("Retry-After") == "" || downRec.Header().Get("Location") != "" {
			t.Fatalf("断线期间必须返回 503 + Retry-After 且无 Location，实际 code=%d", downRec.Code)
		}

		// 恢复重连补齐 edge_changes
		reconnRec := httptest.NewRecorder()
		router.ServeHTTP(reconnRec, httptest.NewRequest(http.MethodPost, "http://"+host+"/_lk/debug/reconnect", nil))
		if reconnRec.Code != http.StatusOK {
			t.Fatalf("重连补齐失败: %d %s", reconnRec.Code, reconnRec.Body.String())
		}

		// 恢复后必须立即体现 paused 状态（410），绝不返回旧 302
		afterRec := httptest.NewRecorder()
		router.ServeHTTP(afterRec, httptest.NewRequest(http.MethodGet, "http://"+host+"/sync01", nil))
		if afterRec.Code != http.StatusGone || afterRec.Header().Get("Location") != "" {
			t.Fatalf("重连补齐后应立即返回 410 已暂停，实际 code=%d loc=%q", afterRec.Code, afterRec.Header().Get("Location"))
		}
	})
}
