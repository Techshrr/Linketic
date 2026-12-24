package moderation

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/linketic/linketic/internal/adapter/threat"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/outbox"
)

func TestExtractBioExternalURLs(t *testing.T) {
	raw := json.RawMessage(`{
		"schema_version": 1,
		"profile": {"display_name": "测试者", "avatar_url": "https://cdn.example.org/a.png"},
		"theme": {"preset_id": "minimal_light", "layout": "list"},
		"seo": {"og_image_url": "https://cdn.example.org/og.png"},
		"blocks": [
			{"id": "01950000-0000-7000-8000-000000000001", "type": "link", "visible": true, "data": {"label": "A", "url": "https://a.example.org"}},
			{"id": "01950000-0000-7000-8000-000000000002", "type": "social_bar", "visible": true, "data": {"links": [{"label": "GH", "network": "github", "url": "https://github.com/example"}, {"label": "Dup", "network": "website", "url": "https://a.example.org"}]}},
			{"id": "01950000-0000-7000-8000-000000000003", "type": "heading", "visible": true, "data": {"text": "标题"}}
		]
	}`)
	urls, err := extractBioExternalURLs(raw)
	if err != nil {
		t.Fatal(err)
	}
	if len(urls) != 4 {
		t.Fatalf("期望去重后 4 个 URL，实际 %d: %v", len(urls), urls)
	}
}

func TestBioWorkerPublishAndPreserveLiveOnReject(t *testing.T) {
	pool, rdb, userID, wsID := openWorkerTestDeps(t)
	ctx := context.Background()
	scanner, err := threat.NewFixtureScanner("test")
	if err != nil {
		t.Fatal(err)
	}
	bw := &BioWorker{Pool: pool, Redis: rdb, Scanner: scanner}

	resID := id.NewV7()
	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM scans WHERE resource_id = $1`, resID)
		_, _ = pool.Exec(bg, `DELETE FROM revisions WHERE resource_id = $1`, resID)
		_, _ = pool.Exec(bg, `DELETE FROM bio_drafts WHERE resource_id = $1`, resID)
		_, _ = pool.Exec(bg, `DELETE FROM notifications WHERE user_id = $1`, userID)
		_, _ = pool.Exec(bg, `DELETE FROM usage_ledger WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM usage_buckets WHERE workspace_id = $1`, wsID)
	})

	bioV1 := json.RawMessage(`{
		"schema_version": 1,
		"profile": {"display_name": "线上初版主页", "bio_text": "安全内容"},
		"theme": {"preset_id": "minimal_light", "layout": "list"},
		"blocks": [
			{"id": "01950000-0000-7000-8000-000000000011", "type": "link", "visible": true, "data": {"label": "官网", "url": "https://safe.example.org"}}
		]
	}`)

	// 预占首次 creations 额度
	_, _ = pool.Exec(ctx, `INSERT INTO usage_buckets (workspace_id, metric, period_key, used, reserved) VALUES ($1, 'creations', '2026-12', 0, 1)`, wsID)
	_, _ = pool.Exec(ctx, `INSERT INTO usage_ledger (id, workspace_id, metric, period_key, event_key, delta, reserved_delta) VALUES ($1, $2, 'creations', '2026-12', $3, 0, 1)`, id.NewV7(), wsID, "reserve:"+resID.String())

	_, err = pool.Exec(ctx, `
		INSERT INTO resources (id, workspace_id, created_by, kind, title, payload, state, review, version, policy_version)
		VALUES ($1, $2, $3, 'bio', '草稿', $4, 'draft', 'pending', 1, 1)
	`, resID, wsID, userID, []byte(bioV1))
	if err != nil {
		t.Fatal(err)
	}
	_, err = pool.Exec(ctx, `
		INSERT INTO bio_drafts (resource_id, draft, version, edited_by)
		VALUES ($1, $2, 1, $3)
	`, resID, []byte(bioV1), userID)
	if err != nil {
		t.Fatal(err)
	}

	// 1. 首次发布：全部外链安全 -> approved + active + 结算额度 + 写入 revisions
	p1, _ := json.Marshal(BioPublishPayload{
		ResourceID:              resID.String(),
		WorkspaceID:             wsID.String(),
		DraftVersion:            1,
		ExpectedResourceVersion: 1,
		Bio:                     bioV1,
		PeriodKey:               "2026-12",
		ActorID:                 userID.String(),
		RequestID:               "req-bio-1",
	})
	if err := bw.HandleOutbox(ctx, outbox.Record{ID: id.NewV7(), Topic: "bio.publish", BusinessKey: "bio_publish:" + resID.String() + ":dv1", Payload: p1}); err != nil {
		t.Fatal(err)
	}

	var state, review string
	var ver, used, reserved int64
	_ = pool.QueryRow(ctx, `SELECT state, review, version FROM resources WHERE id = $1`, resID).Scan(&state, &review, &ver)
	_ = pool.QueryRow(ctx, `SELECT used, reserved FROM usage_buckets WHERE workspace_id = $1 AND metric = 'creations' AND period_key = '2026-12'`, wsID).Scan(&used, &reserved)
	if state != "active" || review != "approved" || ver != 2 || used != 1 || reserved != 0 {
		t.Fatalf("首次发布状态异常: state=%s review=%s ver=%d used=%d reserved=%d", state, review, ver, used, reserved)
	}

	// 2. 二次发布含风险外链 blocked.test -> AT-044 必须保留线上 v1 快照不覆盖！
	bioBad := json.RawMessage(`{
		"schema_version": 1,
		"profile": {"display_name": "恶意篡改版"},
		"theme": {"preset_id": "carbon_dark", "layout": "list"},
		"blocks": [
			{"id": "01950000-0000-7000-8000-000000000012", "type": "link", "visible": true, "data": {"label": "危险", "url": "https://blocked.test/phish"}}
		]
	}`)
	_, _ = pool.Exec(ctx, `UPDATE bio_drafts SET draft = $2, version = 2 WHERE resource_id = $1`, resID, []byte(bioBad))
	p2, _ := json.Marshal(BioPublishPayload{
		ResourceID:              resID.String(),
		WorkspaceID:             wsID.String(),
		DraftVersion:            2,
		ExpectedResourceVersion: 2,
		Bio:                     bioBad,
		PeriodKey:               "2026-12",
		ActorID:                 userID.String(),
		RequestID:               "req-bio-2",
	})
	if err := bw.HandleOutbox(ctx, outbox.Record{ID: id.NewV7(), Topic: "bio.publish", BusinessKey: "bio_publish:" + resID.String() + ":dv2", Payload: p2}); err != nil {
		t.Fatal(err)
	}

	var livePayload []byte
	var state2, review2 string
	_ = pool.QueryRow(ctx, `SELECT state, review, payload FROM resources WHERE id = $1`, resID).Scan(&state2, &review2, &livePayload)
	if state2 != "active" || review2 != "approved" {
		t.Fatalf("AT-044 失败：二次被拦截不应停用旧线上版，实际 state=%s review=%s", state2, review2)
	}
	if !strings.Contains(string(livePayload), "线上初版主页") || strings.Contains(string(livePayload), "恶意篡改版") {
		t.Fatalf("AT-044 失败：旧线上快照被错误覆盖: %s", string(livePayload))
	}

	var notices int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM notifications WHERE user_id = $1 AND template_key = 'bio_publish_blocked'`, userID).Scan(&notices)
	if notices != 1 {
		t.Fatalf("期望写入 1 条 bio_publish_blocked 通知，实际 %d", notices)
	}

	// 3. 过期候选版本（draft_version 不匹配）必须被丢弃不覆盖
	bioOld := json.RawMessage(`{
		"schema_version": 1,
		"profile": {"display_name": "过期旧候选"},
		"theme": {"preset_id": "minimal_light", "layout": "list"},
		"blocks": []
	}`)
	pStale, _ := json.Marshal(BioPublishPayload{
		ResourceID:              resID.String(),
		WorkspaceID:             wsID.String(),
		DraftVersion:            1, // 当前已为 2
		ExpectedResourceVersion: 2,
		Bio:                     bioOld,
	})
	if err := bw.HandleOutbox(ctx, outbox.Record{ID: id.NewV7(), Topic: "bio.publish", BusinessKey: "bio_publish:" + resID.String() + ":stale", Payload: pStale}); err != nil {
		t.Fatal(err)
	}
	_ = pool.QueryRow(ctx, `SELECT payload FROM resources WHERE id = $1`, resID).Scan(&livePayload)
	if strings.Contains(string(livePayload), "过期旧候选") {
		t.Fatal("过期候选绝不能覆盖线上快照")
	}
}
