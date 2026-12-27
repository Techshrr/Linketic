package billing

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/platform/config"
)

func openPlanIntentTestPool(t *testing.T) (*pgxpool.Pool, *Service) {
	t.Helper()
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("跳过 plan_intent 集成测试：未设置 POSTGRES_DSN")
	}
	if !strings.Contains(dsn, "linketic_test") {
		t.Fatalf("安全拦截：仅允许 linketic_test 库，当前 DSN=%q", dsn)
	}
	pool, err := pgxpool.New(context.Background(), dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	now := time.Now().UTC().Truncate(time.Second)
	svc := &Service{
		Pool:   pool,
		Config: config.Config{AppEnv: "test", Region: "global"},
		Now:    func() time.Time { return now },
	}
	return pool, svc
}

func newPlanIntentRouter(svc *Service) http.Handler {
	r := chi.NewRouter()
	r.Post("/api/v1/plan-intents", svc.HandleCreatePlanIntent)
	r.Get("/api/v1/plan-intents/{token}", svc.HandleGetPlanIntent)
	return r
}

func TestIsValidPlanIntentToken(t *testing.T) {
	valid := "01950000-0000-7000-8000-000000000001.AbCdEfGhIjKlMnOpQrStUvWxYz012345"
	if !IsValidPlanIntentToken(valid) {
		t.Fatalf("合法 token 被误判为无效: %q", valid)
	}
	cases := []string{
		"",
		"short",
		"has spaces 1234567890",
		"bad/slash/12345678901234",
		"bad?query=12345678901234",
		strings.Repeat("a", 257),
	}
	for _, tc := range cases {
		if IsValidPlanIntentToken(tc) {
			t.Fatalf("非法 token 未被拦截: %q", tc)
		}
	}
}

func TestPlanIntentCreateGetAndErrors(t *testing.T) {
	pool, svc := openPlanIntentTestPool(t)
	router := newPlanIntentRouter(svc)

	const (
		freePlanID       = "00000000-0000-4000-8000-000000000051"
		litePlanID       = "00000000-0000-4000-8000-000000000052"
		proPlanID        = "00000000-0000-4000-8000-000000000053"
		businessPlanID   = "00000000-0000-4000-8000-000000000054"
		enterprisePlanID = "00000000-0000-4000-8000-000000000055"
	)

	var createdTokens []string
	t.Cleanup(func() {
		bg := context.Background()
		for _, tok := range createdTokens {
			sum := sha256.Sum256([]byte(tok))
			_, _ = pool.Exec(bg, `DELETE FROM plan_intents WHERE token_digest = $1`, sum[:])
		}
	})

	cases := []struct {
		name     string
		planID   string
		wantTier string
		cycle    string
		currency string
	}{
		{"free_month_cny", freePlanID, "free", "month", "CNY"},
		{"lite_year_cny", litePlanID, "lite", "year", "CNY"},
		{"pro_year_usd", proPlanID, "pro", "year", "USD"},
		{"business_month_usd", businessPlanID, "business", "month", "USD"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			body, _ := json.Marshal(map[string]string{
				"plan_id":  tc.planID,
				"cycle":    tc.cycle,
				"currency": tc.currency,
			})
			req := httptest.NewRequest(http.MethodPost, "/api/v1/plan-intents", bytes.NewReader(body))
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, req)

			if rec.Code != http.StatusCreated {
				t.Fatalf("POST /api/v1/plan-intents 状态=%d，期望 201，响应=%s", rec.Code, rec.Body.String())
			}

			var created struct {
				IntentToken string `json:"intent_token"`
				PlanID      string `json:"plan_id"`
				Tier        string `json:"tier"`
				Cycle       string `json:"cycle"`
				Currency    string `json:"currency"`
				ExpiresAt   string `json:"expires_at"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
				t.Fatalf("解析响应失败: %v", err)
			}
			createdTokens = append(createdTokens, created.IntentToken)

			if !strings.Contains(created.IntentToken, ".") || !IsValidPlanIntentToken(created.IntentToken) {
				t.Fatalf("intent_token 格式不符合 <uuid>.<secret>: %q", created.IntentToken)
			}
			parts := strings.SplitN(created.IntentToken, ".", 2)
			if _, err := uuid.Parse(parts[0]); err != nil || len(parts[1]) < 16 {
				t.Fatalf("intent_token 组成无效: %q", created.IntentToken)
			}
			if created.PlanID != tc.planID || created.Tier != tc.wantTier || created.Cycle != tc.cycle || created.Currency != tc.currency {
				t.Fatalf("返回字段不匹配: %+v", created)
			}
			exp, err := time.Parse(time.RFC3339, created.ExpiresAt)
			if err != nil {
				t.Fatalf("expires_at 格式非法: %q", created.ExpiresAt)
			}
			diff := exp.Sub(svc.nowUTC())
			if diff < 29*time.Minute || diff > 31*time.Minute {
				t.Fatalf("expires_at 应约为 30 分钟后，实际差值=%v", diff)
			}

			// 确认数据库仅存 SHA-256 摘要，不存明文 token
			sum := sha256.Sum256([]byte(created.IntentToken))
			var storedTier string
			if err := pool.QueryRow(context.Background(), `
				SELECT tier FROM plan_intents WHERE token_digest = $1
			`, sum[:]).Scan(&storedTier); err != nil || storedTier != tc.wantTier {
				t.Fatalf("数据库未正确以 SHA-256 摘要存储 plan_intent: tier=%q err=%v", storedTier, err)
			}

			// 读取接口 GET
			getReq := httptest.NewRequest(http.MethodGet, "/api/v1/plan-intents/"+created.IntentToken, nil)
			getRec := httptest.NewRecorder()
			router.ServeHTTP(getRec, getReq)
			if getRec.Code != http.StatusOK {
				t.Fatalf("GET /api/v1/plan-intents/{token} 状态=%d，期望 200，响应=%s", getRec.Code, getRec.Body.String())
			}
			var detail map[string]any
			if err := json.Unmarshal(getRec.Body.Bytes(), &detail); err != nil {
				t.Fatal(err)
			}
			if _, hasTok := detail["intent_token"]; hasTok {
				t.Fatal("GET 详情不应回显 intent_token")
			}
			if detail["plan_id"] != tc.planID || detail["tier"] != tc.wantTier || detail["cycle"] != tc.cycle || detail["currency"] != tc.currency {
				t.Fatalf("GET 详情不匹配: %+v", detail)
			}
		})
	}

	t.Run("reject_enterprise_and_unknown_plan_and_bad_fields", func(t *testing.T) {
		badBodies := []string{
			`{"plan_id":"` + enterprisePlanID + `","cycle":"year","currency":"CNY"}`,
			`{"plan_id":"00000000-0000-4000-8000-000000000999","cycle":"year","currency":"CNY"}`,
			`{"plan_id":"not-a-uuid","cycle":"year","currency":"CNY"}`,
			`{"plan_id":"` + proPlanID + `","cycle":"weekly","currency":"CNY"}`,
			`{"plan_id":"` + proPlanID + `","cycle":"year","currency":"EUR"}`,
			`{"plan_id":"` + proPlanID + `","cycle":"year","currency":"CNY","price_minor":1}`,
		}
		for _, raw := range badBodies {
			req := httptest.NewRequest(http.MethodPost, "/api/v1/plan-intents", strings.NewReader(raw))
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, req)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("非法输入 %s 返回状态=%d，期望 400，响应=%s", raw, rec.Code, rec.Body.String())
			}
		}
	})

	t.Run("invalid_and_tampered_and_expired_return_410", func(t *testing.T) {
		// 创建一条正常记录并测试篡改与过期
		body, _ := json.Marshal(map[string]string{
			"plan_id":  proPlanID,
			"cycle":    "year",
			"currency": "CNY",
		})
		req := httptest.NewRequest(http.MethodPost, "/api/v1/plan-intents", bytes.NewReader(body))
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusCreated {
			t.Fatalf("创建测试意图失败: %d %s", rec.Code, rec.Body.String())
		}
		var created struct {
			IntentToken string `json:"intent_token"`
		}
		_ = json.Unmarshal(rec.Body.Bytes(), &created)
		createdTokens = append(createdTokens, created.IntentToken)

		tampered := created.IntentToken + "X"
		for _, tok := range []string{"short", "nonexistent-token-1234567890", tampered} {
			greq := httptest.NewRequest(http.MethodGet, "/api/v1/plan-intents/"+tok, nil)
			grec := httptest.NewRecorder()
			router.ServeHTTP(grec, greq)
			if grec.Code != http.StatusGone {
				t.Fatalf("token=%q 返回状态=%d，期望 410，响应=%s", tok, grec.Code, grec.Body.String())
			}
			var prob struct {
				Code string `json:"code"`
			}
			_ = json.Unmarshal(grec.Body.Bytes(), &prob)
			if prob.Code != "plan_intent_expired" {
				t.Fatalf("期望错误码 plan_intent_expired，实际=%q", prob.Code)
			}
		}

		// 将记录设为已过期后再次读取必须返回 410
		sum := sha256.Sum256([]byte(created.IntentToken))
		if _, err := pool.Exec(context.Background(), `
			UPDATE plan_intents SET expires_at = now() - interval '1 minute' WHERE token_digest = $1
		`, sum[:]); err != nil {
			t.Fatal(err)
		}
		greq := httptest.NewRequest(http.MethodGet, "/api/v1/plan-intents/"+created.IntentToken, nil)
		grec := httptest.NewRecorder()
		router.ServeHTTP(grec, greq)
		if grec.Code != http.StatusGone {
			t.Fatalf("过期 token 返回状态=%d，期望 410，响应=%s", grec.Code, grec.Body.String())
		}

		// 再创建一条新意图（推进时钟超过节流窗口且换源地址）时应顺带清理已过期记录
		req2 := httptest.NewRequest(http.MethodPost, "/api/v1/plan-intents", bytes.NewReader(body))
		req2.RemoteAddr = "198.51.100.42:54321"
		rec2 := httptest.NewRecorder()
		router.ServeHTTP(rec2, req2)
		if rec2.Code != http.StatusCreated {
			t.Fatalf("二次创建失败: %d %s", rec2.Code, rec2.Body.String())
		}
		var created2 struct {
			IntentToken string `json:"intent_token"`
		}
		_ = json.Unmarshal(rec2.Body.Bytes(), &created2)
		createdTokens = append(createdTokens, created2.IntentToken)

		var remaining int
		_ = pool.QueryRow(context.Background(), `SELECT COUNT(*) FROM plan_intents WHERE token_digest = $1`, sum[:]).Scan(&remaining)
		if remaining != 0 {
			t.Fatalf("过期记录未被适度清理，剩余=%d", remaining)
		}
	})
}
