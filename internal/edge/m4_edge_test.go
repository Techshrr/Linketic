package edge

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/linketic/linketic/internal/adapter/storage"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
)

func TestContentDispositionSanitization(t *testing.T) {
	// SVG 与 HTML 强制 attachment
	if d := buildContentDisposition("inline", "image/svg+xml", "evil.svg"); !strings.HasPrefix(d, "attachment;") {
		t.Fatalf("SVG 绝不能 inline: %q", d)
	}
	if d := buildContentDisposition("inline", "text/html", "page.html"); !strings.HasPrefix(d, "attachment;") {
		t.Fatalf("HTML 绝不能 inline: %q", d)
	}
	if d := buildContentDisposition("inline", "application/pdf", "doc.pdf"); !strings.HasPrefix(d, "attachment;") {
		t.Fatalf("PDF 必须强制 attachment: %q", d)
	}
	// PNG 白名单允许 inline
	if d := buildContentDisposition("inline", "image/png", "photo.png"); !strings.HasPrefix(d, "inline;") {
		t.Fatalf("PNG 白名单应允许 inline: %q", d)
	}
	// CRLF / 引号 / 路径注入净化
	d := buildContentDisposition("attachment", "application/octet-stream", "../../evil\"\r\nX-Inject: 1.txt")
	if strings.ContainsAny(d, "\r\n") || strings.Contains(d, "..") {
		t.Fatalf("文件名头注入净化失败: %q", d)
	}
}

func TestSingleByteRangeValidation(t *testing.T) {
	ok, s, e := isSingleByteRangeValid("bytes=0-3", 10)
	if !ok || s != 0 || e != 3 {
		t.Fatalf("bytes=0-3 失败: %v %d %d", ok, s, e)
	}
	ok, s, e = isSingleByteRangeValid("bytes=6-", 10)
	if !ok || s != 6 || e != 9 {
		t.Fatalf("bytes=6- 失败: %v %d %d", ok, s, e)
	}
	ok, s, e = isSingleByteRangeValid("bytes=-4", 10)
	if !ok || s != 6 || e != 9 {
		t.Fatalf("bytes=-4 失败: %v %d %d", ok, s, e)
	}
	if ok, _, _ := isSingleByteRangeValid("bytes=0-1,3-4", 10); ok {
		t.Fatal("多段 Range 必须拒绝")
	}
	if ok, _, _ := isSingleByteRangeValid("bytes=20-30", 10); ok {
		t.Fatal("越界 Range 必须拒绝")
	}
}

func TestRenderSafeMarkdownBlocksXSSAndRemoteImages(t *testing.T) {
	src := "# 标题\n\n<script>alert(1)</script>\n<img src=x onerror=alert(2)>\n![封面](https://evil.example/a.png)\n[危险](javascript:alert(3))\n[官网](https://example.org/docs)\n\n- **加粗** *斜体* `code`"
	html := renderSafeMarkdown(src)
	if strings.Contains(html, "<script>") || strings.Contains(html, "<img") || strings.Contains(html, `href="javascript:`) {
		t.Fatalf("Markdown 未阻断 XSS 或远程图片: %s", html)
	}
	if !strings.Contains(html, "&lt;script&gt;") || !strings.Contains(html, "&lt;img src=x onerror=alert(2)&gt;") {
		t.Fatalf("原生 HTML 必须作为转义文本输出: %s", html)
	}
	if !strings.Contains(html, "已屏蔽远程图片：封面") {
		t.Fatalf("远程图片应替换为占位提示: %s", html)
	}
	if !strings.Contains(html, `rel="noopener noreferrer nofollow"`) {
		t.Fatalf("外链必须携带安全属性: %s", html)
	}
	if !strings.Contains(html, "<h1>标题</h1>") || !strings.Contains(html, "<strong>加粗</strong>") {
		t.Fatalf("基础 Markdown 渲染异常: %s", html)
	}
}

func TestEdgeM4IntegrationFileAndBurn(t *testing.T) {
	pool, rdb, userID, wsID, domID := openTestDeps(t)
	ctx := context.Background()

	var host string
	if err := pool.QueryRow(ctx, `SELECT hostname FROM domains WHERE id = $1`, domID).Scan(&host); err != nil {
		t.Fatal(err)
	}

	// 启动模拟私有 S3 服务器（仅验证单段 Range 与安全头代理）
	sampleData := []byte("0123456789ABCDEF")
	mockS3 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if rng := r.Header.Get("Range"); rng != "" {
			var s, e int
			if _, err := fmt.Sscanf(rng, "bytes=%d-%d", &s, &e); err == nil && s >= 0 && e < len(sampleData) && s <= e {
				w.Header().Set("Content-Type", "text/plain")
				w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", s, e, len(sampleData)))
				w.Header().Set("ETag", `"mock-etag-1"`)
				w.WriteHeader(http.StatusPartialContent)
				_, _ = w.Write(sampleData[s : e+1])
				return
			}
			w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
			return
		}
		w.Header().Set("Content-Type", "text/plain")
		w.Header().Set("ETag", `"mock-etag-1"`)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(sampleData)
	}))
	defer mockS3.Close()

	s3Client, err := storage.NewClient(storage.Config{
		Endpoint:  mockS3.URL,
		Region:    "us-east-1",
		Bucket:    "linketic-dev-private",
		AccessKey: "test-ak",
		SecretKey: "test-sk",
	})
	if err != nil {
		t.Fatal(err)
	}
	testKey := make([]byte, 32)
	for i := range testKey {
		testKey[i] = byte(i + 1)
	}
	cip, err := crypto.NewCipher(testKey)
	if err != nil {
		t.Fatal(err)
	}

	cfg := config.Config{
		AppEnv:        "test",
		Region:        "global",
		ShortHost:     "s.gojet.test",
		FileHost:      "f.content.test",
		WebOrigin:     "http://127.0.0.1:4321",
		SessionSecret: "m4-test-secret",
	}
	svc := NewService(pool, rdb, cfg, nil)
	svc.ConsumerKey = "edge-router:test-m4:" + id.NewV7().String()[26:]
	svc.Cipher = cip
	svc.Storage = s3Client
	svc.PolicyLease = 5 * time.Second
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM edge_offsets WHERE consumer = $1`, svc.ConsumerKey)
	})
	if err := svc.SyncChanges(ctx); err != nil {
		t.Fatal(err)
	}
	router := NewRouter(svc, nil)

	t.Run("AT-041_阅后即焚50并发仅一份明文", func(t *testing.T) {
		resID := id.NewV7()
		secretText := "ONCE-ONLY-TOP-SECRET-VALUE-987654"
		aad := []byte("text:" + wsID.String() + ":" + resID.String())
		sealed, err := cip.Encrypt([]byte(secretText), aad)
		if err != nil {
			t.Fatal(err)
		}
		payload, _ := json.Marshal(TextPayload{
			Format:    "plain",
			Editable:  false,
			Burn:      true,
			Consumed:  false,
			CipherB64: base64.StdEncoding.EncodeToString(sealed),
		})
		_, err = pool.Exec(ctx, `
			INSERT INTO resources (id, workspace_id, created_by, kind, title, payload, max_clicks, burn, state, review)
			VALUES ($1, $2, $3, 'text', 'BurnNote', $4, 1, true, 'active', 'approved')
		`, resID, wsID, userID, payload)
		if err != nil {
			t.Fatal(err)
		}
		_, err = pool.Exec(ctx, `
			INSERT INTO addresses (id, workspace_id, resource_id, domain_id, slug, status)
			VALUES ($1, $2, $3, $4, 'burn01', 'primary')
		`, id.NewV7(), wsID, resID, domID)
		if err != nil {
			t.Fatal(err)
		}

		// HEAD / Bot / GET 均绝不返回正文，也不消费
		headRec := httptest.NewRecorder()
		router.ServeHTTP(headRec, httptest.NewRequest(http.MethodHead, "http://"+host+"/burn01", nil))
		if strings.Contains(headRec.Body.String(), secretText) {
			t.Fatal("HEAD 绝不能泄露阅后即焚正文")
		}
		botReq := httptest.NewRequest(http.MethodGet, "http://"+host+"/burn01", nil)
		botReq.Header.Set("User-Agent", "Slackbot-LinkExpanding 1.0")
		botRec := httptest.NewRecorder()
		router.ServeHTTP(botRec, botReq)
		if strings.Contains(botRec.Body.String(), secretText) {
			t.Fatal("机器人 UA 绝不能泄露或消费阅后即焚正文")
		}
		getRec := httptest.NewRecorder()
		router.ServeHTTP(getRec, httptest.NewRequest(http.MethodGet, "http://"+host+"/burn01", nil))
		if getRec.Code != http.StatusOK || !strings.Contains(getRec.Body.String(), "读取一次，打开后即失效") {
			t.Fatalf("GET 应返回无正文确认页，实际 code=%d", getRec.Code)
		}
		if strings.Contains(getRec.Body.String(), secretText) {
			t.Fatal("GET 确认页绝不能泄露正文")
		}
		ch := extractHiddenInput(getRec.Body.String(), "challenge")
		if ch == "" {
			t.Fatal("缺少 consume challenge")
		}

		// 50 并发消费：精确 1 个 200 含明文，49 个 410 无明文
		const total = 50
		var won, gone int32
		var wg sync.WaitGroup
		wg.Add(total)
		start := make(chan struct{})
		for i := 0; i < total; i++ {
			go func() {
				defer wg.Done()
				<-start
				form := url.Values{"challenge": {ch}}
				req := httptest.NewRequest(http.MethodPost, "http://"+host+"/_lk/consume", strings.NewReader(form.Encode()))
				req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
				rec := httptest.NewRecorder()
				router.ServeHTTP(rec, req)
				body := rec.Body.String()
				if rec.Code == http.StatusOK && strings.Contains(body, secretText) {
					atomic.AddInt32(&won, 1)
				} else if rec.Code == http.StatusGone && !strings.Contains(body, secretText) {
					atomic.AddInt32(&gone, 1)
				} else {
					t.Errorf("意外阅后即焚响应: code=%d hasSecret=%v", rec.Code, strings.Contains(body, secretText))
				}
			}()
		}
		close(start)
		wg.Wait()

		if won != 1 || gone != total-1 {
			t.Fatalf("期望 1 份明文 49 个 410，实际 won=%d gone=%d", won, gone)
		}

		// 验证 DB 已抹除密文
		var savedPayload []byte
		_ = pool.QueryRow(ctx, `SELECT payload FROM resources WHERE id = $1`, resID).Scan(&savedPayload)
		if strings.Contains(string(savedPayload), "cipher_b64") || !strings.Contains(string(savedPayload), `"consumed": true`) && !strings.Contains(string(savedPayload), `"consumed":true`) {
			t.Fatalf("消费后 payload 必须抹除密文并标记 consumed=true，实际=%s", string(savedPayload))
		}
	})

	t.Run("AT-039_文件代理Range与5分钟下载会话", func(t *testing.T) {
		upID := id.NewV7()
		fileID := id.NewV7()
		resID := id.NewV7()
		t.Cleanup(func() {
			bg := context.Background()
			mustExec := func(q string, args ...any) {
				if _, err := pool.Exec(bg, q, args...); err != nil {
					t.Errorf("AT-039 清理失败 SQL=%q: %v", q, err)
				}
			}
			mustExec(`DELETE FROM access_claims WHERE resource_id = $1`, resID)
			mustExec(`DELETE FROM access_grants WHERE resource_id = $1`, resID)
			mustExec(`DELETE FROM addresses WHERE resource_id = $1`, resID)
			mustExec(`DELETE FROM resources WHERE id = $1`, resID)
			mustExec(`DELETE FROM files WHERE id = $1`, fileID)
			mustExec(`DELETE FROM uploads WHERE id = $1`, upID)
		})

		objKey := "ws/" + upID.String() + "/demo.txt"
		sha := crypto.SHA256Hex(sampleData)
		_, err = pool.Exec(ctx, `
			INSERT INTO uploads (id, workspace_id, created_by, filename, object_key, declared_bytes, content_type, state, expires_at)
			VALUES ($1, $2, $3, 'demo.txt', $4, $5, 'text/plain', 'completed', now() + interval '1 day')
		`, upID, wsID, userID, objKey, int64(len(sampleData)))
		if err != nil {
			t.Fatal(err)
		}
		_, err = pool.Exec(ctx, `
			INSERT INTO files (id, workspace_id, upload_id, provider, bucket, object_key, sha256, filename, media_type, size_bytes, scan)
			VALUES ($1, $2, $3, 's3', 'linketic-dev-private', $4, $5, 'demo.txt', 'text/plain', $6, 'clean')
		`, fileID, wsID, upID, objKey, sha, int64(len(sampleData)))
		if err != nil {
			t.Fatal(err)
		}
		fPayload, _ := json.Marshal(FilePayload{Disposition: "attachment", DownloadFilename: "report.txt"})
		_, err = pool.Exec(ctx, `
			INSERT INTO resources (id, workspace_id, created_by, kind, title, file_id, payload, max_clicks, state, review)
			VALUES ($1, $2, $3, 'file', 'FileDemo', $4, $5, 1, 'active', 'approved')
		`, resID, wsID, userID, fileID, fPayload)
		if err != nil {
			t.Fatal(err)
		}
		_, err = pool.Exec(ctx, `
			INSERT INTO addresses (id, workspace_id, resource_id, domain_id, slug, status)
			VALUES ($1, $2, $3, $4, 'file01', 'primary')
		`, id.NewV7(), wsID, resID, domID)
		if err != nil {
			t.Fatal(err)
		}

		// GET 返回确认页，不扣次
		getRec := httptest.NewRecorder()
		router.ServeHTTP(getRec, httptest.NewRequest(http.MethodGet, "http://"+host+"/file01", nil))
		ch := extractHiddenInput(getRec.Body.String(), "challenge")
		if ch == "" {
			t.Fatal("限次文件 GET 应返回确认页 challenge")
		}

		// POST /_lk/claim 领取下载会话（303 + 5 分钟下载 Cookie）
		form := url.Values{"challenge": {ch}, "claim_key": {id.NewV7().String()}}
		creq := httptest.NewRequest(http.MethodPost, "http://"+host+"/_lk/claim", strings.NewReader(form.Encode()))
		creq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		crec := httptest.NewRecorder()
		router.ServeHTTP(crec, creq)
		if crec.Code != http.StatusSeeOther || len(crec.Result().Cookies()) != 1 {
			t.Fatalf("文件 claim 期望 303 + 下载会话 Cookie，实际 code=%d cookies=%d", crec.Code, len(crec.Result().Cookies()))
		}
		dlCookie := crec.Result().Cookies()[0]

		// 凭下载会话 Range 续传 206（即使 used_count==max_clicks=1 也允许 5 分钟内续传！）
		rReq := httptest.NewRequest(http.MethodGet, "http://"+host+"/file01", nil)
		rReq.AddCookie(dlCookie)
		rReq.Header.Set("Range", "bytes=0-3")
		rRec := httptest.NewRecorder()
		router.ServeHTTP(rRec, rReq)
		if rRec.Code != http.StatusPartialContent || rRec.Body.String() != "0123" {
			t.Fatalf("Range 续传期望 206 '0123'，实际 code=%d body=%q", rRec.Code, rRec.Body.String())
		}
		if rRec.Header().Get("X-Content-Type-Options") != "nosniff" {
			t.Fatal("缺少 nosniff 安全头")
		}

		// 第二段 Range 仍可续传且 used_count 仍为 1
		rReq2 := httptest.NewRequest(http.MethodGet, "http://"+host+"/file01", nil)
		rReq2.AddCookie(dlCookie)
		rReq2.Header.Set("Range", "bytes=4-7")
		rRec2 := httptest.NewRecorder()
		router.ServeHTTP(rRec2, rReq2)
		if rRec2.Code != http.StatusPartialContent || rRec2.Body.String() != "4567" {
			t.Fatalf("第二段 Range 期望 206 '4567'，实际 code=%d body=%q", rRec2.Code, rRec2.Body.String())
		}
		// 多段 Range -> 416
		badRange := httptest.NewRequest(http.MethodGet, "http://"+host+"/file01", nil)
		badRange.AddCookie(dlCookie)
		badRange.Header.Set("Range", "bytes=0-1,3-4")
		badRec := httptest.NewRecorder()
		router.ServeHTTP(badRec, badRange)
		if badRec.Code != http.StatusRequestedRangeNotSatisfiable {
			t.Fatalf("多段 Range 期望 416，实际 %d", badRec.Code)
		}

		var used int64
		_ = pool.QueryRow(ctx, `SELECT used_count FROM resources WHERE id = $1`, resID).Scan(&used)
		if used != 1 {
			t.Fatalf("下载会话续传不得重复扣次，期望 used_count=1，实际 %d", used)
		}
	})
}
