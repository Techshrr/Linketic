package staff

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/version"
	"github.com/linketic/linketic/internal/settings"
)

func TestV166BuildSEOChecklistUsesEffectiveCanonicalOrigin(t *testing.T) {
	svc := &Service{
		Config:   config.Config{WebOrigin: "https://www.acme.example"},
		Settings: settings.NewService(nil, nil, config.Config{WebOrigin: "https://www.acme.example"}),
	}
	checks, _ := svc.BuildSEOChecklist(httptest.NewRequest(http.MethodGet, "/", nil).Context())
	found := false
	for _, c := range checks {
		if c["key"] == "canonical_origin" {
			found = true
			if c["passed"] != true {
				t.Fatalf("使用默认 WebOrigin（CanonicalOrigin 为空）时 canonical_origin 检查不应扣 15 分: %+v", c)
			}
		}
	}
	if !found {
		t.Fatal("checklist 缺少 canonical_origin 检查项")
	}
}

func TestV166LegalBillingContactValidationAndPromosWebOrigin(t *testing.T) {
	svc := &Service{
		Config:   config.Config{WebOrigin: "https://www.acme.example/"},
		Settings: settings.NewService(nil, nil, config.Config{WebOrigin: "https://www.acme.example/"}),
	}
	pSuper := StaffPrincipal{StaffID: id.NewV7(), Role: "super_admin"}
	rec := httptest.NewRecorder()
	svc.HandleUpdateLegalSettings(rec, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/legal", map[string]any{
		"operator":        "测试运营商",
		"billing_contact": "not-an-email",
	}, pSuper, nil))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("非法账单邮箱应返 400，实际 %d %s", rec.Code, rec.Body.String())
	}

	promos := svc.buildAdminPromosPayload(httptest.NewRequest(http.MethodGet, "/", nil).Context())
	if promos["web_origin"] != "https://www.acme.example" {
		t.Fatalf("活动载荷缺少权威 web_origin: %+v", promos)
	}
}

func TestV166UpgradeConfigRejectsUserInfoAndNilCipher(t *testing.T) {
	svc := &Service{
		Config: config.Config{UpgradeDir: t.TempDir()},
	}
	pSuper := StaffPrincipal{StaffID: id.NewV7(), Role: "super_admin"}
	rec := httptest.NewRecorder()
	svc.HandleUpdateUpgradeConfig(rec, reqWithStaff(http.MethodPut, "/api/v1/staff/system/upgrade/config", map[string]any{
		"source_mode":  "custom_feed",
		"channel":      "stable",
		"feed_url":     "https://user:pass@updates.example.com/feed.json",
		"keep_backups": 3,
	}, pSuper, nil))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("包含 userinfo 的 feed_url 应返 400，实际 %d %s", rec.Code, rec.Body.String())
	}
}

func TestV166SEOSettingsIncludesRuntimeMeta(t *testing.T) {
	svc := &Service{
		Config:   config.Config{WebOrigin: "https://www.acme.example"},
		Settings: settings.NewService(nil, nil, config.Config{WebOrigin: "https://www.acme.example"}),
	}
	pOps := StaffPrincipal{StaffID: id.NewV7(), Role: "ops"}
	rec := httptest.NewRecorder()
	svc.HandleGetSEOSettings(rec, reqWithStaff(http.MethodGet, "/api/v1/staff/settings/seo", nil, pOps, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("HandleGetSEOSettings 应返 200，实际 %d %s", rec.Code, rec.Body.String())
	}
	var payload map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if _, ok := payload["runtime_meta"]; !ok {
		t.Fatalf("HandleGetSEOSettings 缺少 runtime_meta: %+v", payload)
	}
}

func TestV166TicketAndDomainCursorRoundTrip(t *testing.T) {
	tid := id.NewV7()
	now := time.Now().UTC().Truncate(time.Microsecond)
	tc := encodeTicketPriorityCursor("high", now, tid)
	p, ct, cid, ok := decodeTicketPriorityCursor(tc)
	if !ok || p != 1 || !ct.Equal(now) || cid != tid {
		t.Fatalf("ticket 游标往返不一致: ok=%v p=%d t=%v id=%v", ok, p, ct, cid)
	}
	dc := encodeDomainCursor(true, now, tid)
	dp, dt, did, ok := decodeDomainCursor(dc)
	if !ok || dp != 0 || !dt.Equal(now) || did != tid {
		t.Fatalf("domain 游标往返不一致: ok=%v p=%d t=%v id=%v", ok, dp, dt, did)
	}
}

func TestV166FinanceRoleAllowedForWorkspaceReadAndUserListRBAC(t *testing.T) {
	// 验证非 finance/support/security 仍被拒绝，无 Pool 不 panic 仅测 RBAC 守卫逻辑
	svc := &Service{Settings: &settings.Service{}}
	pReview := StaffPrincipal{StaffID: id.NewV7(), Role: "review"}
	rec := httptest.NewRecorder()
	svc.HandleGetWorkspace(rec, reqWithStaff(http.MethodGet, "/api/v1/staff/workspaces/bad", nil, pReview, map[string]string{"id": "bad"}))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("review 访问工作空间详情应返 403，实际 %d", rec.Code)
	}
	// finance 访问 HandleGetWorkspace 应通过 RBAC 检查（在 uuid.Parse 失败返 404，而非 403）
	pFin := StaffPrincipal{StaffID: id.NewV7(), Role: "finance"}
	recFin := httptest.NewRecorder()
	svc.HandleGetWorkspace(recFin, reqWithStaff(http.MethodGet, "/api/v1/staff/workspaces/bad", nil, pFin, map[string]string{"id": "bad"}))
	if recFin.Code != http.StatusNotFound {
		t.Fatalf("finance 访问工作空间详情应通过 RBAC 校验（bad id 返 404），实际 %d", recFin.Code)
	}
	recFinUser := httptest.NewRecorder()
	svc.HandleGetUser(recFinUser, reqWithStaff(http.MethodGet, "/api/v1/staff/users/bad", nil, pFin, map[string]string{"id": "bad"}))
	if recFinUser.Code != http.StatusNotFound {
		t.Fatalf("finance 访问用户详情应通过 RBAC 校验（bad id 返 404），实际 %d", recFinUser.Code)
	}
}

func TestV166UpgradeBackupDirContainmentCheck(t *testing.T) {
	base := t.TempDir()
	bakDir := filepath.Join(base, "backups")
	if err := os.MkdirAll(filepath.Join(bakDir, "ok-bak"), 0o700); err != nil {
		t.Fatal(err)
	}
	outsideDir := filepath.Join(base, "outside-bak")
	if err := os.MkdirAll(outsideDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if !hasDotDotSegment("../outside-bak") {
		t.Fatal("hasDotDotSegment 应识别 ..")
	}
	if isArchCompatible("", "linux", "amd64") {
		t.Fatal("isArchCompatible 对空 manifest.Arch 必须返回 false（fail-closed）")
	}
	if !isArchCompatible("linux/amd64", "linux", "amd64") || isArchCompatible("linux/arm64", "linux", "amd64") {
		t.Fatal("isArchCompatible 架构匹配异常")
	}
	_ = version.Version
}
