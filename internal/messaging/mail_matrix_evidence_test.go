package messaging

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/adapter/mail"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/outbox"
)

type matrixRow struct {
	Key    string
	Status string
	Source string
}

func parseMailTemplateMatrix(t *testing.T, matrixPath string) []matrixRow {
	t.Helper()
	raw, err := os.ReadFile(matrixPath)
	if err != nil {
		t.Fatalf("读取邮件矩阵失败: %v", err)
	}
	reRow := regexp.MustCompile(`^\|\s*\d+\s*\|\s*` + "`" + `([a-z0-9_]+)` + "`" + `\s*\|[^|]+\|\s*\*\*([^*]+)\*\*\s*\|\s*([^|]+)\|`)
	var rows []matrixRow
	for _, line := range strings.Split(string(raw), "\n") {
		m := reRow.FindStringSubmatch(strings.TrimSpace(line))
		if len(m) == 4 {
			rows = append(rows, matrixRow{
				Key:    m[1],
				Status: strings.TrimSpace(m[2]),
				Source: strings.TrimSpace(m[3]),
			})
		}
	}
	return rows
}

func mailpitAvailable(apiBase string) bool {
	client := &http.Client{Timeout: 1200 * time.Millisecond}
	resp, err := client.Get(strings.TrimRight(apiBase, "/") + "/api/v1/messages")
	if err != nil {
		return false
	}
	_ = resp.Body.Close()
	return resp.StatusCode >= 200 && resp.StatusCode < 300
}

// TestMailTemplateQueueEvidence 核验 qa/audit/mail-template-matrix.md 与 product/mail/catalog.json
// 及 internal/ 源码 100% 一致（38 套已触发 + 1 套人工广播 policy + 1 套未来功能/人工办理 export），
// 并通过 outbox 入队 -> messaging.Worker -> 本地 Mailpit 验证全部 39 套可投递模板真实送达（零 SKIP）。
func TestMailTemplateQueueEvidence(t *testing.T) {
	repoRoot := filepath.Join("..", "..")
	matrixPath := filepath.Join(repoRoot, "qa", "audit", "mail-template-matrix.md")
	mailDir := filepath.Join(repoRoot, "product", "mail")

	cat, err := mail.LoadCatalog(mailDir, "Linketic", "https://www.linketic.example/contact", []string{"www.linketic.example", "app.linketic.example"})
	if err != nil {
		t.Fatalf("加载 catalog.json 失败: %v", err)
	}
	if len(cat.Templates) != 40 {
		t.Fatalf("期望 catalog.json 含 40 个模板，实际 %d", len(cat.Templates))
	}

	rows := parseMailTemplateMatrix(t, matrixPath)
	if len(rows) != 40 {
		t.Fatalf("期望 mail-template-matrix.md 解析出 40 行，实际 %d", len(rows))
	}

	seen := map[string]matrixRow{}
	var activeRows []matrixRow
	var triggeredCount, broadcastCount, futureCount int
	for _, row := range rows {
		if _, dup := seen[row.Key]; dup {
			t.Fatalf("矩阵存在重复模板键: %s", row.Key)
		}
		if _, ok := cat.Templates[row.Key]; !ok {
			t.Fatalf("矩阵包含不存在于 catalog.json 的模板键: %s", row.Key)
		}
		seen[row.Key] = row
		switch {
		case strings.HasPrefix(row.Status, "已触发"):
			triggeredCount++
			activeRows = append(activeRows, row)
		case strings.HasPrefix(row.Status, "人工广播"):
			broadcastCount++
			activeRows = append(activeRows, row)
		case strings.HasPrefix(row.Status, "未来功能"):
			futureCount++
		default:
			t.Fatalf("模板 %s 状态未知: %q", row.Key, row.Status)
		}
	}
	for k := range cat.Templates {
		if _, ok := seen[k]; !ok {
			t.Fatalf("catalog.json 中的模板键缺失于矩阵: %s", k)
		}
	}

	if triggeredCount != 38 || broadcastCount != 1 || futureCount != 1 {
		t.Fatalf("矩阵口径不符: 期望 已触发=38 人工广播=1 未来功能=1，实际 %d/%d/%d", triggeredCount, broadcastCount, futureCount)
	}
	if !strings.HasPrefix(seen["policy"].Status, "人工广播") {
		t.Fatalf("policy 必须标注为人工广播（默认关闭），实际 %q", seen["policy"].Status)
	}
	if !strings.HasPrefix(seen["export"].Status, "未来功能") {
		t.Fatalf("export 必须诚实标注为未来功能/人工办理，实际 %q", seen["export"].Status)
	}

	// (c) 核验全部 39 套（已触发 + 人工广播）行引用的源码文件确实存在该模板键字面量
	reCite := regexp.MustCompile(`internal/[a-zA-Z0-9_/\-]+\.go:\d+`)
	for _, row := range activeRows {
		cites := reCite.FindAllString(row.Source, -1)
		if len(cites) == 0 {
			t.Fatalf("模板 %s 缺少精确 file:line 源码引用: %s", row.Key, row.Source)
		}
		matchedAny := false
		for _, cite := range cites {
			parts := strings.SplitN(cite, ":", 2)
			srcBytes, err := os.ReadFile(filepath.Join(repoRoot, filepath.FromSlash(parts[0])))
			if err != nil {
				t.Fatalf("模板 %s 引用的源码文件无法读取 (%s): %v", row.Key, cite, err)
			}
			if strings.Contains(string(srcBytes), `"`+row.Key+`"`) {
				matchedAny = true
			}
		}
		if !matchedAny {
			t.Fatalf("模板 %s 引用的源码文件中均未找到模板键字面量: %s", row.Key, row.Source)
		}
	}

	// (a) 校验全部 39 套模板可正常渲染为简体中文邮件
	buildVars := func(key string) map[string]string {
		tpl := cat.Templates[key]
		vars := make(map[string]string, len(tpl.Variables))
		for _, v := range tpl.Variables {
			vars[v] = "测试值-" + v
		}
		return vars
	}
	for _, row := range activeRows {
		rendered, err := cat.Render(mail.Message{
			TemplateKey: row.Key,
			To:          "matrix@example.org",
			ActionURL:   "https://app.linketic.example/action?tpl=" + row.Key,
			Vars:        buildVars(row.Key),
		})
		if err != nil {
			t.Fatalf("模板 %s 中文渲染失败: %v", row.Key, err)
		}
		if strings.TrimSpace(rendered.Subject) == "" || strings.TrimSpace(rendered.HTML) == "" || strings.TrimSpace(rendered.Text) == "" {
			t.Fatalf("模板 %s 渲染输出存在空字段", row.Key)
		}
	}

	// (b) 强制要求连接 linketic_test 与本地 Mailpit (10259/8025)，实测 39 套全投递成功（零 SKIP）
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Fatal("必须设置 POSTGRES_DSN 指向 linketic_test（零 SKIP）")
	}
	if !strings.Contains(dsn, "linketic_test") {
		t.Fatalf("安全拦截：仅允许 linketic_test 库，当前 %q", dsn)
	}
	if !mailpitAvailable("http://127.0.0.1:8025") {
		t.Fatal("本地 Mailpit (http://127.0.0.1:8025) 不可达，无法完成实测投递验证（零 SKIP）")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(i + 19)
	}
	cip, err := crypto.NewCipher(key)
	if err != nil {
		t.Fatal(err)
	}

	sender, err := mail.NewMailpitSender("test", "127.0.0.1", 10259, "noreply@linketic.test", cat)
	if err != nil {
		t.Fatal(err)
	}
	worker := &Worker{Pool: pool, Sender: sender, Cipher: cip}
	batchTag := id.NewV7().String()[24:]
	var bizKeys []string
	var mailIDs []string
	t.Cleanup(func() {
		bg := context.Background()
		for _, bk := range bizKeys {
			_, _ = pool.Exec(bg, `DELETE FROM outbox WHERE topic='mail.send' AND business_key=$1`, bk)
			_, _ = pool.Exec(bg, `DELETE FROM mail_messages WHERE dedupe_key=$1`, bk)
		}
	})

	for _, row := range activeRows {
		mid := id.NewV7()
		mailIDs = append(mailIDs, mid.String())
		bizKey := "matrix-ev-" + batchTag + "-" + row.Key
		bizKeys = append(bizKeys, bizKey)
		aad := "mail:" + mid.String()
		toAddr := "matrix-" + row.Key + "-" + batchTag + "@example.org"
		rc, err := cip.Encrypt([]byte(toAddr), []byte(aad))
		if err != nil {
			t.Fatal(err)
		}
		rd := crypto.SHA256Bytes([]byte(toAddr))
		evID, err := outbox.Enqueue(ctx, pool, outbox.Event{
			Topic:       "mail.send",
			BusinessKey: bizKey,
			Payload: map[string]any{
				"template_key":     row.Key,
				"mail_id":          mid.String(),
				"recipient_cipher": base64.StdEncoding.EncodeToString(rc),
				"recipient_digest": base64.StdEncoding.EncodeToString(rd),
				"aad":              aad,
				"action_url":       "https://app.linketic.example/action?tpl=" + row.Key,
				"vars":             buildVars(row.Key),
			},
		})
		if err != nil {
			t.Fatalf("模板 %s 入队 outbox 失败: %v", row.Key, err)
		}
		var rawPayload []byte
		if err := pool.QueryRow(ctx, `SELECT payload FROM outbox WHERE id=$1`, evID).Scan(&rawPayload); err != nil {
			t.Fatalf("读取 outbox 载荷失败 (%s): %v", row.Key, err)
		}
		if err := worker.HandleOutbox(ctx, outbox.Record{
			ID:          evID,
			Topic:       "mail.send",
			BusinessKey: bizKey,
			Payload:     json.RawMessage(rawPayload),
		}); err != nil {
			t.Fatalf("Worker 投递模板 %s 失败: %v", row.Key, err)
		}
		var state, provRef string
		if err := pool.QueryRow(ctx, `SELECT state, COALESCE(provider_ref,'') FROM mail_messages WHERE id=$1`, mid).Scan(&state, &provRef); err != nil {
			t.Fatalf("查询 mail_messages (%s) 失败: %v", row.Key, err)
		}
		if state != "sent" || provRef == "" {
			t.Fatalf("模板 %s 未成功投递: state=%q provider_ref=%q", row.Key, state, provRef)
		}
	}

	resp, err := http.Get("http://127.0.0.1:8025/api/v1/messages?limit=300")
	if err != nil {
		t.Fatalf("查询 Mailpit API 失败: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	var mp struct {
		Messages []struct {
			MessageID string `json:"MessageID"`
		} `json:"messages"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&mp); err != nil {
		t.Fatalf("解析 Mailpit API 响应失败: %v", err)
	}
	found := 0
	for _, mid := range mailIDs {
		for _, m := range mp.Messages {
			if strings.Contains(m.MessageID, mid) {
				found++
				break
			}
		}
	}
	if found != len(activeRows) {
		t.Fatalf("Mailpit 收到邮件数量不符: got=%d want=%d", found, len(activeRows))
	}
	t.Logf("邮件矩阵实证通过: 总计=40 已触发=%d 人工广播=%d 未来功能=%d 投递通道=mailpit 实收=%d", triggeredCount, broadcastCount, futureCount, found)
}
