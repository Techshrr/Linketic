package httpapi

import (
	"log/slog"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/version"
)

// AuthHandlers 定义挂载到客户 API 的认证、账号安全与开放 API 密钥处理器接口。
type AuthHandlers interface {
	RequireSession(next http.Handler) http.Handler
	RequireScope(scope string) func(http.Handler) http.Handler
	HandleBootstrap(w http.ResponseWriter, r *http.Request)
	HandleCaptchaConfig(w http.ResponseWriter, r *http.Request)
	HandleCaptchaChallenge(w http.ResponseWriter, r *http.Request)
	HandleListPolicies(w http.ResponseWriter, r *http.Request)
	HandleRegister(w http.ResponseWriter, r *http.Request)
	HandleVerifyEmail(w http.ResponseWriter, r *http.Request)
	HandleCheckEmailVerifyStatus(w http.ResponseWriter, r *http.Request)
	HandleResendVerification(w http.ResponseWriter, r *http.Request)
	HandleLogin(w http.ResponseWriter, r *http.Request)
	HandleLogout(w http.ResponseWriter, r *http.Request)
	HandleLogoutAll(w http.ResponseWriter, r *http.Request)
	HandleForgotPassword(w http.ResponseWriter, r *http.Request)
	HandleResetPassword(w http.ResponseWriter, r *http.Request)
	HandleStepUp(w http.ResponseWriter, r *http.Request)
	HandleVerifyMFA(w http.ResponseWriter, r *http.Request)
	HandleCancelClosure(w http.ResponseWriter, r *http.Request)
	HandleStartSocial(w http.ResponseWriter, r *http.Request)
	HandleGoogleCredential(w http.ResponseWriter, r *http.Request)
	HandleGithubExchange(w http.ResponseWriter, r *http.Request)
	HandleFinishSignup(w http.ResponseWriter, r *http.Request)

	HandleGetMe(w http.ResponseWriter, r *http.Request)
	HandleGetSession(w http.ResponseWriter, r *http.Request)
	HandleEditMe(w http.ResponseWriter, r *http.Request)
	HandleChangeEmail(w http.ResponseWriter, r *http.Request)
	HandleChangePassword(w http.ResponseWriter, r *http.Request)
	HandleUnlinkIdentity(w http.ResponseWriter, r *http.Request)
	HandleListSessions(w http.ResponseWriter, r *http.Request)
	HandleRevokeSession(w http.ResponseWriter, r *http.Request)
	HandleStartMFA(w http.ResponseWriter, r *http.Request)
	HandleConfirmMFA(w http.ResponseWriter, r *http.Request)
	HandleDisableMFA(w http.ResponseWriter, r *http.Request)
	HandleRotateRecoveryCodes(w http.ResponseWriter, r *http.Request)

	HandleListNotifications(w http.ResponseWriter, r *http.Request)
	HandleReadNotification(w http.ResponseWriter, r *http.Request)
	HandleReadAllNotifications(w http.ResponseWriter, r *http.Request)
	HandleGetPreferences(w http.ResponseWriter, r *http.Request)
	HandleUpdatePreferences(w http.ResponseWriter, r *http.Request)
	HandleConsent(w http.ResponseWriter, r *http.Request)
	HandlePrivacyRequest(w http.ResponseWriter, r *http.Request)
	HandleListPrivacyExports(w http.ResponseWriter, r *http.Request)
	HandleDownloadPrivacyExport(w http.ResponseWriter, r *http.Request)
	HandleRetryPrivacyExport(w http.ResponseWriter, r *http.Request)
	HandlePersonalJob(w http.ResponseWriter, r *http.Request)
	HandleCreateAppeal(w http.ResponseWriter, r *http.Request)
	HandleListAppeals(w http.ResponseWriter, r *http.Request)

	HandleListKeys(w http.ResponseWriter, r *http.Request)
	HandleIssueKey(w http.ResponseWriter, r *http.Request)
	HandleRevokeKey(w http.ResponseWriter, r *http.Request)

	HandleListHooks(w http.ResponseWriter, r *http.Request)
	HandleCreateHook(w http.ResponseWriter, r *http.Request)
	HandleDeleteHook(w http.ResponseWriter, r *http.Request)

	HandleCreateHandoff(w http.ResponseWriter, r *http.Request)
	HandleRedeemHandoff(w http.ResponseWriter, r *http.Request)
}

// ConversionHandlers 定义 R01 路由能力查询与 R09 转化事件回传/撤销/列表/汇总接口（可选挂载）。
type ConversionHandlers interface {
	HandleRoutingCapabilities(w http.ResponseWriter, r *http.Request)
	HandleRecordConversion(w http.ResponseWriter, r *http.Request)
	HandleRevokeConversion(w http.ResponseWriter, r *http.Request)
	HandleListConversions(w http.ResponseWriter, r *http.Request)
	HandleConversionSummary(w http.ResponseWriter, r *http.Request)
}

// WebhookLifecycleHandlers 定义出站 Webhook 投递明细、死信重放与密钥轮换的可选扩展接口。
type WebhookLifecycleHandlers interface {
	HandleListHookDeliveries(w http.ResponseWriter, r *http.Request)
	HandleReplayHookDelivery(w http.ResponseWriter, r *http.Request)
	HandleRotateHook(w http.ResponseWriter, r *http.Request)
	HandleRevokePreviousHookSecret(w http.ResponseWriter, r *http.Request)
}

// AnalyticsHandlers 定义统计查询、全景洞察、异步导出与实时鉴权下载接口。
type AnalyticsHandlers interface {
	HandleSummary(w http.ResponseWriter, r *http.Request)
	HandleInsights(w http.ResponseWriter, r *http.Request)
	HandleExport(w http.ResponseWriter, r *http.Request)
	HandleDownloadExport(w http.ResponseWriter, r *http.Request)
}

// BillingHandlers 定义工作空间计费视图、跨站套餐选择引用、结账/轮询/取消/恢复/退款、用户余额、待付账单与公开活动。
type BillingHandlers interface {
	HandleCreatePlanIntent(w http.ResponseWriter, r *http.Request)
	HandleGetPlanIntent(w http.ResponseWriter, r *http.Request)
	HandleGetBill(w http.ResponseWriter, r *http.Request)
	HandleListInvoices(w http.ResponseWriter, r *http.Request)
	HandleGetInvoiceReceipt(w http.ResponseWriter, r *http.Request)
	HandlePayInvoice(w http.ResponseWriter, r *http.Request)
	HandleCancelInvoice(w http.ResponseWriter, r *http.Request)
	HandleGetMyCredits(w http.ResponseWriter, r *http.Request)
	HandleTopupCredit(w http.ResponseWriter, r *http.Request)
	HandleListPublicPromos(w http.ResponseWriter, r *http.Request)
	HandleGetPublicPromo(w http.ResponseWriter, r *http.Request)
	HandleCheckout(w http.ResponseWriter, r *http.Request)
	HandleGetCheckoutStatus(w http.ResponseWriter, r *http.Request)
	HandlePortal(w http.ResponseWriter, r *http.Request)
	HandleCancelPlan(w http.ResponseWriter, r *http.Request)
	HandleResumePlan(w http.ResponseWriter, r *http.Request)
	HandleRequestRefund(w http.ResponseWriter, r *http.Request)
	HandleStripeCallback(w http.ResponseWriter, r *http.Request)
	HandleAlipayCallback(w http.ResponseWriter, r *http.Request)
	HandleWechatCallback(w http.ResponseWriter, r *http.Request)
}

// WorkspaceHandlers 定义挂载到客户 API 的工作空间与团队协作处理器接口。
type WorkspaceHandlers interface {
	HandleList(w http.ResponseWriter, r *http.Request)
	HandleCreate(w http.ResponseWriter, r *http.Request)
	HandleGet(w http.ResponseWriter, r *http.Request)
	HandleEdit(w http.ResponseWriter, r *http.Request)
	HandleConvert(w http.ResponseWriter, r *http.Request)
	HandleClose(w http.ResponseWriter, r *http.Request)
	HandleListDomains(w http.ResponseWriter, r *http.Request)
	HandleListMembers(w http.ResponseWriter, r *http.Request)
	HandleEditMember(w http.ResponseWriter, r *http.Request)
	HandleRemoveMember(w http.ResponseWriter, r *http.Request)
	HandleListInvitations(w http.ResponseWriter, r *http.Request)
	HandleCreateInvitation(w http.ResponseWriter, r *http.Request)
	HandleResendInvitation(w http.ResponseWriter, r *http.Request)
	HandleRevokeInvitation(w http.ResponseWriter, r *http.Request)
	HandleAcceptInvitation(w http.ResponseWriter, r *http.Request)
	HandleTransferOwnership(w http.ResponseWriter, r *http.Request)
	HandleAcceptTransfer(w http.ResponseWriter, r *http.Request)
	HandleListAudit(w http.ResponseWriter, r *http.Request)
}

// DomainHandlers 定义自定义域名 CRUD、复查与解绑处理器接口。
type DomainHandlers interface {
	HandleList(w http.ResponseWriter, r *http.Request)
	HandleCreate(w http.ResponseWriter, r *http.Request)
	HandleGet(w http.ResponseWriter, r *http.Request)
	HandleEdit(w http.ResponseWriter, r *http.Request)
	HandleVerify(w http.ResponseWriter, r *http.Request)
	HandleDetach(w http.ResponseWriter, r *http.Request)
}

// ResourceHandlers 定义挂载到客户 API 的资源运营处理器接口。
type ResourceHandlers interface {
	HandleList(w http.ResponseWriter, r *http.Request)
	HandleCreate(w http.ResponseWriter, r *http.Request)
	HandleGet(w http.ResponseWriter, r *http.Request)
	HandlePatch(w http.ResponseWriter, r *http.Request)
	HandleDelete(w http.ResponseWriter, r *http.Request)
	HandleRestore(w http.ResponseWriter, r *http.Request)
	HandleChangeAddress(w http.ResponseWriter, r *http.Request)
	HandleListVersions(w http.ResponseWriter, r *http.Request)
	HandleRestoreVersion(w http.ResponseWriter, r *http.Request)
	HandlePreview(w http.ResponseWriter, r *http.Request)
	HandleImportCSV(w http.ResponseWriter, r *http.Request)
	HandleBatch(w http.ResponseWriter, r *http.Request)
	HandleGetJob(w http.ResponseWriter, r *http.Request)
	HandleGetBioDraft(w http.ResponseWriter, r *http.Request)
	HandleSaveBioDraft(w http.ResponseWriter, r *http.Request)
	HandlePublishBio(w http.ResponseWriter, r *http.Request)
	HandleListPlans(w http.ResponseWriter, r *http.Request)
	HandleListTags(w http.ResponseWriter, r *http.Request)
	HandleCreateTag(w http.ResponseWriter, r *http.Request)
	HandleDeleteTag(w http.ResponseWriter, r *http.Request)
	HandleListFolders(w http.ResponseWriter, r *http.Request)
	HandleCreateFolder(w http.ResponseWriter, r *http.Request)
	HandleEditFolder(w http.ResponseWriter, r *http.Request)
	HandleDeleteFolder(w http.ResponseWriter, r *http.Request)
	HandleListUTM(w http.ResponseWriter, r *http.Request)
	HandleCreateUTM(w http.ResponseWriter, r *http.Request)
	HandleDeleteUTM(w http.ResponseWriter, r *http.Request)
}

// FileHandlers 定义 S3 Multipart 分片上传与文件管理处理器接口。
type FileHandlers interface {
	HandleCreateUpload(w http.ResponseWriter, r *http.Request)
	HandleGetUpload(w http.ResponseWriter, r *http.Request)
	HandleListParts(w http.ResponseWriter, r *http.Request)
	HandleSignPart(w http.ResponseWriter, r *http.Request)
	HandleAbortUpload(w http.ResponseWriter, r *http.Request)
	HandleCompleteUpload(w http.ResponseWriter, r *http.Request)
	HandleListFiles(w http.ResponseWriter, r *http.Request)
	HandleGetFile(w http.ResponseWriter, r *http.Request)
	HandlePurgeFile(w http.ResponseWriter, r *http.Request)
}

// ReportHandlers 定义公共免登录举报接口、公开法律文档与客户工单接口（18080）。
type ReportHandlers interface {
	HandleCreateReport(w http.ResponseWriter, r *http.Request)
	HandleReportStatus(w http.ResponseWriter, r *http.Request)
	HandlePublicLegalDoc(w http.ResponseWriter, r *http.Request)
	HandlePublicSEO(w http.ResponseWriter, r *http.Request)
	HandlePublicBrandAsset(w http.ResponseWriter, r *http.Request)
	HandleRobotsTXT(w http.ResponseWriter, r *http.Request)
	HandleSitemapXML(w http.ResponseWriter, r *http.Request)
	HandleLLMSTXT(w http.ResponseWriter, r *http.Request)
	HandleLLMSFullTXT(w http.ResponseWriter, r *http.Request)
	HandleSEOWebHTML(w http.ResponseWriter, r *http.Request)
	HandleListCustomerTickets(w http.ResponseWriter, r *http.Request)
	HandleCreateCustomerTicket(w http.ResponseWriter, r *http.Request)
	HandleGetCustomerTicket(w http.ResponseWriter, r *http.Request)
	HandleCustomerTicketComment(w http.ResponseWriter, r *http.Request)
}

// StaffHandlers 定义独立员工后台接口（仅 18082，V1 全量 9 大菜单 + 真实密码登录 + 人机验证配置 + 超级管理员）。
type StaffHandlers interface {
	RequireStaff(next http.Handler) http.Handler
	HandleDevLogin(w http.ResponseWriter, r *http.Request)
	HandlePublicBootstrap(w http.ResponseWriter, r *http.Request)
	HandlePasswordLogin(w http.ResponseWriter, r *http.Request)
	HandlePublicCaptchaConfig(w http.ResponseWriter, r *http.Request)
	HandlePublicCaptchaChallenge(w http.ResponseWriter, r *http.Request)
	HandleGetCaptchaSettings(w http.ResponseWriter, r *http.Request)
	HandleUpdateCaptchaSettings(w http.ResponseWriter, r *http.Request)
	HandleCreateStaff(w http.ResponseWriter, r *http.Request)
	HandleBootstrap(w http.ResponseWriter, r *http.Request)
	HandleMe(w http.ResponseWriter, r *http.Request)
	HandleLogout(w http.ResponseWriter, r *http.Request)
	HandleListReports(w http.ResponseWriter, r *http.Request)
	HandleGetReport(w http.ResponseWriter, r *http.Request)
	HandleDecideReport(w http.ResponseWriter, r *http.Request)
	HandleListAppeals(w http.ResponseWriter, r *http.Request)
	HandleDecideAppeal(w http.ResponseWriter, r *http.Request)
	HandleRefundInvoice(w http.ResponseWriter, r *http.Request)
	HandleListAudit(w http.ResponseWriter, r *http.Request)
	HandleListUsers(w http.ResponseWriter, r *http.Request)
	HandleGetUser(w http.ResponseWriter, r *http.Request)
	HandleGetUserProfile(w http.ResponseWriter, r *http.Request)
	HandleAdjustUserCredit(w http.ResponseWriter, r *http.Request)
	HandleActUser(w http.ResponseWriter, r *http.Request)
	HandleListWorkspaces(w http.ResponseWriter, r *http.Request)
	HandleGetWorkspace(w http.ResponseWriter, r *http.Request)
	HandleActWorkspace(w http.ResponseWriter, r *http.Request)
	HandleAssignWorkspacePlan(w http.ResponseWriter, r *http.Request)
	HandleListResources(w http.ResponseWriter, r *http.Request)
	HandleGetResource(w http.ResponseWriter, r *http.Request)
	HandleActResource(w http.ResponseWriter, r *http.Request)
	HandleListDomains(w http.ResponseWriter, r *http.Request)
	HandleCreateDomain(w http.ResponseWriter, r *http.Request)
	HandleGetDomain(w http.ResponseWriter, r *http.Request)
	HandleActDomain(w http.ResponseWriter, r *http.Request)
	HandleListInvoices(w http.ResponseWriter, r *http.Request)
	HandleCreateStaffInvoice(w http.ResponseWriter, r *http.Request)
	HandleGetInvoice(w http.ResponseWriter, r *http.Request)
	HandleActInvoice(w http.ResponseWriter, r *http.Request)
	HandleListMail(w http.ResponseWriter, r *http.Request)
	HandleGetMail(w http.ResponseWriter, r *http.Request)
	HandleActMail(w http.ResponseWriter, r *http.Request)
	HandleListJobs(w http.ResponseWriter, r *http.Request)
	HandleGetJob(w http.ResponseWriter, r *http.Request)
	HandleActJob(w http.ResponseWriter, r *http.Request)
	HandleListFlags(w http.ResponseWriter, r *http.Request)
	HandleCreateFlag(w http.ResponseWriter, r *http.Request)
	HandleGetFlag(w http.ResponseWriter, r *http.Request)
	HandleActFlag(w http.ResponseWriter, r *http.Request)
	HandleDeleteFlag(w http.ResponseWriter, r *http.Request)
	HandleListPrivacy(w http.ResponseWriter, r *http.Request)
	HandleGetPrivacy(w http.ResponseWriter, r *http.Request)
	HandleActPrivacy(w http.ResponseWriter, r *http.Request)
	HandleListStaff(w http.ResponseWriter, r *http.Request)
	HandleGetStaff(w http.ResponseWriter, r *http.Request)
	HandleActStaff(w http.ResponseWriter, r *http.Request)
	HandleListStaffTickets(w http.ResponseWriter, r *http.Request)
	HandleCreateStaffTicket(w http.ResponseWriter, r *http.Request)
	HandleGetStaffTicket(w http.ResponseWriter, r *http.Request)
	HandlePatchStaffTicket(w http.ResponseWriter, r *http.Request)
	HandleDeleteStaffTicket(w http.ResponseWriter, r *http.Request)
	HandleAssignStaffTicket(w http.ResponseWriter, r *http.Request)
	HandleTransitionStaffTicket(w http.ResponseWriter, r *http.Request)
	HandleStaffTicketComment(w http.ResponseWriter, r *http.Request)
	HandleOverview(w http.ResponseWriter, r *http.Request)
	HandleGetGeneralSettings(w http.ResponseWriter, r *http.Request)
	HandleUpdateGeneralSettings(w http.ResponseWriter, r *http.Request)
	HandleGetMailSettings(w http.ResponseWriter, r *http.Request)
	HandleUpdateMailSettings(w http.ResponseWriter, r *http.Request)
	HandleTestMailSettings(w http.ResponseWriter, r *http.Request)
	HandleListMailTemplates(w http.ResponseWriter, r *http.Request)
	HandleUpdateMailTemplate(w http.ResponseWriter, r *http.Request)
	HandleResetMailTemplate(w http.ResponseWriter, r *http.Request)
	HandlePreviewMailTemplate(w http.ResponseWriter, r *http.Request)
	HandleListAdminPlans(w http.ResponseWriter, r *http.Request)
	HandleUpdateAdminPlan(w http.ResponseWriter, r *http.Request)
	HandleGetPaymentSettings(w http.ResponseWriter, r *http.Request)
	HandleUpdatePaymentSettings(w http.ResponseWriter, r *http.Request)
	HandleGetBillingConfig(w http.ResponseWriter, r *http.Request)
	HandleUpdateBillingConfig(w http.ResponseWriter, r *http.Request)
	HandleGetAdminPromos(w http.ResponseWriter, r *http.Request)
	HandleUpdateAdminPromos(w http.ResponseWriter, r *http.Request)
	HandleTogglePromoHeaderNav(w http.ResponseWriter, r *http.Request)
	HandleGetLegalSettings(w http.ResponseWriter, r *http.Request)
	HandleUpdateLegalSettings(w http.ResponseWriter, r *http.Request)
	HandleUpdateLegalDoc(w http.ResponseWriter, r *http.Request)
	HandleGetLegalTemplateDefault(w http.ResponseWriter, r *http.Request)
	HandleGetNavigationSettings(w http.ResponseWriter, r *http.Request)
	HandleUpdateNavigationSettings(w http.ResponseWriter, r *http.Request)
	HandleResetNavigationSettings(w http.ResponseWriter, r *http.Request)
	HandleGetAppearanceSettings(w http.ResponseWriter, r *http.Request)
	HandleUpdateAppearanceSettings(w http.ResponseWriter, r *http.Request)
	HandleResetAppearanceSettings(w http.ResponseWriter, r *http.Request)
	HandleGetSEOSettings(w http.ResponseWriter, r *http.Request)
	HandleUpdateSEOSettings(w http.ResponseWriter, r *http.Request)
	HandleSEOPreview(w http.ResponseWriter, r *http.Request)
	HandleListBrandAssets(w http.ResponseWriter, r *http.Request)
	HandleUploadBrandAsset(w http.ResponseWriter, r *http.Request)
	HandleDeleteBrandAsset(w http.ResponseWriter, r *http.Request)
	HandlePublicBrandAsset(w http.ResponseWriter, r *http.Request)
	HandleGetStorageSettings(w http.ResponseWriter, r *http.Request)
	HandleUpdateStorageSettings(w http.ResponseWriter, r *http.Request)
	HandleGetDomainsSettings(w http.ResponseWriter, r *http.Request)
	HandleUpdateDomainsSettings(w http.ResponseWriter, r *http.Request)
	HandleGetSecuritySettings(w http.ResponseWriter, r *http.Request)
	HandleUpdateSecuritySettings(w http.ResponseWriter, r *http.Request)
	HandleGetOperationsSettings(w http.ResponseWriter, r *http.Request)
	HandleUpdateOperationsSettings(w http.ResponseWriter, r *http.Request)
	HandleStaffSystemHealth(w http.ResponseWriter, r *http.Request)
	HandleGetUpgradeOverview(w http.ResponseWriter, r *http.Request)
	HandleUpdateUpgradeConfig(w http.ResponseWriter, r *http.Request)
	HandleCheckUpgrade(w http.ResponseWriter, r *http.Request)
	HandleUpgradePreflight(w http.ResponseWriter, r *http.Request)
	HandleUploadUpgrade(w http.ResponseWriter, r *http.Request)
	HandleExecuteUpgrade(w http.ResponseWriter, r *http.Request)
	HandleRollbackUpgrade(w http.ResponseWriter, r *http.Request)
	HandleGetUpgradeRun(w http.ResponseWriter, r *http.Request)
}

// RouterDeps 定义构建各表面 HTTP 路由树所需的基础依赖。
type RouterDeps struct {
	Config           config.Config
	Logger           *slog.Logger
	Checks           []DependencyCheck
	IdempotencyStore IdempotencyStore
	ServiceName      string

	Auth                AuthHandlers
	Workspaces          WorkspaceHandlers
	Domains             DomainHandlers
	Files               FileHandlers
	Resources           ResourceHandlers
	Conversions         ConversionHandlers
	Analytics           AnalyticsHandlers
	Billing             BillingHandlers
	SESCallback         http.Handler
	MailUnsubscribe     http.HandlerFunc
	Reports             ReportHandlers
	Staff               StaffHandlers
	EdgeSlug            http.HandlerFunc
	MetaProvider        func(r *http.Request) map[string]any
	MaintenanceProvider func(r *http.Request) (bool, string)
	StatusHandler       http.HandlerFunc
}

// NewCustomerRouter 构建客户 API 路由树（127.0.0.1:18080）。
// 严格隔离：绝不挂载 /api/v1/staff/* 或 /staff/auth/*。
func NewCustomerRouter(deps RouterDeps) http.Handler {
	r := chi.NewRouter()
	svc := deps.ServiceName
	if svc == "" {
		svc = "core-api-customer"
	}

	if strings.TrimSpace(deps.Config.TrustedProxyCIDRs) != "" {
		SetTrustedProxyCIDRs(deps.Config.TrustedProxyCIDRs)
	}
	r.Use(RequestID)
	r.Use(SecurityHeaders)
	r.Use(Recoverer(deps.Logger))
	r.Use(PublicReadCORS([]string{deps.Config.WebOrigin, deps.Config.AppOrigin, deps.Config.StaffOrigin}))
	r.Use(SessionSyncCORS([]string{deps.Config.WebOrigin, deps.Config.AppOrigin}))
	r.Use(OriginCheck([]string{deps.Config.WebOrigin, deps.Config.AppOrigin}))
	r.Use(CSRF(CSRFConfig{
		CookieNames:        []string{CustomerCSRFCookieName, CustomerCSRFDevCookieName},
		SessionCookieNames: []string{CustomerSessionCookieName, CustomerSessionDevCookieName},
		ExemptPaths: []string{
			"/livez",
			"/readyz",
			"/api/v1/bootstrap",
			"/api/v1/auth/bootstrap",
			"/api/v1/mail/unsubscribe",
			"/callbacks/alipay",
			"/callbacks/wechat",
		},
		AllowBearerBypass: true,
	}))
	r.Use(Idempotency(deps.IdempotencyStore, IdempotencyConfig{
		SkipPaths: []string{"/livez", "/readyz", "/callbacks/stripe", "/callbacks/alipay", "/callbacks/wechat", "/callbacks/ses"},
		Logger:    deps.Logger,
	}))
	r.Use(MaintenanceMode(deps.MaintenanceProvider))

	r.Get("/livez", LivezHandler(svc, deps.Config.AppEnv, deps.Config.Region))
	r.Get("/readyz", ReadyzHandler(svc, deps.Config.AppEnv, deps.Config.Region, deps.Checks))

	if deps.Staff != nil && deps.Reports == nil {
		r.Get("/api/v1/brand-assets/{slot}", deps.Staff.HandlePublicBrandAsset)
		r.Head("/api/v1/brand-assets/{slot}", deps.Staff.HandlePublicBrandAsset)
	}
	if deps.Staff != nil {
		r.Get("/brand-assets/{slot}", deps.Staff.HandlePublicBrandAsset)
		r.Head("/brand-assets/{slot}", deps.Staff.HandlePublicBrandAsset)
	}

	// 显式拦截任何员工前缀，防止后续误挂载。
	denyStaff := func(w http.ResponseWriter, req *http.Request) {
		WriteNotFound(w, req)
	}
	r.HandleFunc("/api/v1/staff", denyStaff)
	r.HandleFunc("/api/v1/staff/*", denyStaff)
	r.HandleFunc("/staff/auth", denyStaff)
	r.HandleFunc("/staff/auth/*", denyStaff)

	r.Get("/api/v1/meta", func(w http.ResponseWriter, req *http.Request) {
		var meta map[string]any
		if deps.MetaProvider != nil {
			meta = deps.MetaProvider(req)
		}
		if meta == nil {
			edgeScheme := "https"
			if deps.Config.IsDevOrTest() {
				edgeScheme = "http"
			}
			meta = map[string]any{
				"region":               deps.Config.Region,
				"version":              version.Version,
				"stage":                version.Stage(),
				"deploy_mode":          version.DeployMode(),
				"brand_name":           deps.Config.BrandName,
				"allow_registration":   true,
				"min_password_length":  8,
				"auth_mode":            deps.Config.AuthMode,
				"enable_google_onetap": deps.Config.EnableGoogleOneTap && deps.Config.AuthMode == "live" && deps.Config.GoogleClientID != "",
				"billing_mode":         deps.Config.BillingMode,
				"edge_origin":          edgeScheme + "://" + deps.Config.ShortHost,
				"web_origin":           deps.Config.WebOrigin,
				"app_origin":           deps.Config.AppOrigin,
				"staff_origin":         deps.Config.StaffOrigin,
				"short_host":           deps.Config.ShortHost,
				"file_host":            deps.Config.FileHost,
			}
			if deps.Config.AuthMode == "live" && deps.Config.GoogleClientID != "" {
				meta["google_client_id"] = deps.Config.GoogleClientID
			}
		}
		meta["service"] = svc
		httpx.WriteJSON(w, http.StatusOK, meta)
	})

	if deps.StatusHandler != nil {
		r.Get("/api/v1/status", deps.StatusHandler)
		r.Head("/api/v1/status", deps.StatusHandler)
	}

	if deps.Reports != nil {
		r.Get("/brand-assets/{slot}", deps.Reports.HandlePublicBrandAsset)
		r.Head("/brand-assets/{slot}", deps.Reports.HandlePublicBrandAsset)
		r.Get("/robots.txt", deps.Reports.HandleRobotsTXT)
		r.Head("/robots.txt", deps.Reports.HandleRobotsTXT)
		r.Get("/sitemap.xml", deps.Reports.HandleSitemapXML)
		r.Head("/sitemap.xml", deps.Reports.HandleSitemapXML)
		r.Get("/llms.txt", deps.Reports.HandleLLMSTXT)
		r.Head("/llms.txt", deps.Reports.HandleLLMSTXT)
		r.Get("/llms-full.txt", deps.Reports.HandleLLMSFullTXT)
		r.Head("/llms-full.txt", deps.Reports.HandleLLMSFullTXT)
		r.Get("/_seo/web", deps.Reports.HandleSEOWebHTML)
		r.Head("/_seo/web", deps.Reports.HandleSEOWebHTML)
		r.Get("/_seo/web/*", deps.Reports.HandleSEOWebHTML)
		r.Head("/_seo/web/*", deps.Reports.HandleSEOWebHTML)
	}

	// 独立无会话回调端点（严格校验签名，已跳过 Origin/CSRF/Idempotency）
	if deps.Billing != nil {
		r.Post("/callbacks/stripe", deps.Billing.HandleStripeCallback)
		r.Post("/callbacks/alipay", deps.Billing.HandleAlipayCallback)
		r.Post("/callbacks/wechat", deps.Billing.HandleWechatCallback)
	}
	if deps.SESCallback != nil {
		r.Post("/callbacks/ses", deps.SESCallback.ServeHTTP)
	}

	if deps.Auth != nil {
		r.Route("/api/v1", func(api chi.Router) {
			api.Get("/auth/bootstrap", deps.Auth.HandleBootstrap)
			api.Get("/auth/session", deps.Auth.HandleGetSession)
			api.Get("/auth/captcha/config", deps.Auth.HandleCaptchaConfig)
			api.Post("/auth/captcha/challenge", deps.Auth.HandleCaptchaChallenge)
			api.Get("/legal", deps.Auth.HandleListPolicies)
			if deps.Resources != nil {
				api.Get("/plans", deps.Resources.HandleListPlans)
			}
			if deps.Billing != nil {
				api.Get("/promos", deps.Billing.HandleListPublicPromos)
				api.Get("/promos/{slug}", deps.Billing.HandleGetPublicPromo)
				api.Post("/plan-intents", deps.Billing.HandleCreatePlanIntent)
				api.Get("/plan-intents/{token}", deps.Billing.HandleGetPlanIntent)
			}
			api.Post("/auth/register", deps.Auth.HandleRegister)
			api.Post("/auth/email/verify", deps.Auth.HandleVerifyEmail)
			api.Post("/auth/email/verify-status", deps.Auth.HandleCheckEmailVerifyStatus)
			api.Post("/auth/email/resend", deps.Auth.HandleResendVerification)
			if deps.MailUnsubscribe != nil {
				api.Post("/mail/unsubscribe", deps.MailUnsubscribe)
			}
			api.Post("/auth/login", deps.Auth.HandleLogin)
			api.Post("/auth/logout", deps.Auth.HandleLogout)
			api.Post("/auth/password/forgot", deps.Auth.HandleForgotPassword)
			api.Post("/auth/password/reset", deps.Auth.HandleResetPassword)
			api.Post("/auth/mfa/verify", deps.Auth.HandleVerifyMFA)
			api.Post("/auth/closure/cancel", deps.Auth.HandleCancelClosure)
			api.Post("/auth/social/start", deps.Auth.HandleStartSocial)
			api.Post("/auth/google/credential", deps.Auth.HandleGoogleCredential)
			api.Post("/auth/github/exchange", deps.Auth.HandleGithubExchange)
			api.Post("/auth/social/finish", deps.Auth.HandleFinishSignup)
			api.Post("/handoffs", deps.Auth.HandleCreateHandoff)

			if deps.Reports != nil {
				api.Get("/seo", deps.Reports.HandlePublicSEO)
				api.Get("/brand-assets/{slot}", deps.Reports.HandlePublicBrandAsset)
				api.Head("/brand-assets/{slot}", deps.Reports.HandlePublicBrandAsset)
				api.Get("/legal/public/{slug}", deps.Reports.HandlePublicLegalDoc)
				api.Post("/reports", deps.Reports.HandleCreateReport)
				api.Post("/reports/status", deps.Reports.HandleReportStatus)
			}

			api.Group(func(authed chi.Router) {
				authed.Use(deps.Auth.RequireSession)
				authed.Post("/auth/logout-all", deps.Auth.HandleLogoutAll)
				authed.Post("/auth/step-up", deps.Auth.HandleStepUp)

				authed.Get("/me", deps.Auth.HandleGetMe)
				authed.Patch("/me", deps.Auth.HandleEditMe)
				authed.Post("/me/email", deps.Auth.HandleChangeEmail)
				authed.Post("/me/password", deps.Auth.HandleChangePassword)
				authed.Post("/me/identities/unlink", deps.Auth.HandleUnlinkIdentity)
				authed.Get("/me/sessions", deps.Auth.HandleListSessions)
				authed.Delete("/me/sessions/{id}", deps.Auth.HandleRevokeSession)

				authed.Post("/me/mfa/start", deps.Auth.HandleStartMFA)
				authed.Post("/me/mfa/confirm", deps.Auth.HandleConfirmMFA)
				authed.Post("/me/mfa/disable", deps.Auth.HandleDisableMFA)
				authed.Post("/me/mfa/recovery", deps.Auth.HandleRotateRecoveryCodes)

				authed.Get("/me/notifications", deps.Auth.HandleListNotifications)
				authed.Post("/me/notifications/read-all", deps.Auth.HandleReadAllNotifications)
				authed.Post("/me/notifications/{id}/read", deps.Auth.HandleReadNotification)
				authed.Get("/me/preferences", deps.Auth.HandleGetPreferences)
				authed.Put("/me/preferences", deps.Auth.HandleUpdatePreferences)
				authed.Post("/me/consents", deps.Auth.HandleConsent)
				authed.Post("/me/privacy", deps.Auth.HandlePrivacyRequest)
				authed.Get("/me/privacy/exports", deps.Auth.HandleListPrivacyExports)
				authed.Get("/me/privacy/exports/{id}/download", deps.Auth.HandleDownloadPrivacyExport)
				authed.Post("/me/privacy/exports/{id}/retry", deps.Auth.HandleRetryPrivacyExport)
				authed.Get("/me/jobs/{id}", deps.Auth.HandlePersonalJob)
				authed.Post("/me/appeals", deps.Auth.HandleCreateAppeal)
				authed.Get("/me/appeals", deps.Auth.HandleListAppeals)

				if deps.Reports != nil {
					authed.Get("/tickets", deps.Reports.HandleListCustomerTickets)
					authed.Post("/tickets", deps.Reports.HandleCreateCustomerTicket)
					authed.Get("/tickets/{id}", deps.Reports.HandleGetCustomerTicket)
					authed.Post("/tickets/{id}/comments", deps.Reports.HandleCustomerTicketComment)
				}

				authed.Post("/handoffs/redeem", deps.Auth.HandleRedeemHandoff)

				if deps.Workspaces != nil {
					authed.Get("/workspaces", deps.Workspaces.HandleList)
					authed.Post("/workspaces", deps.Workspaces.HandleCreate)
					authed.Post("/invitations/accept", deps.Workspaces.HandleAcceptInvitation)
					authed.Get("/workspaces/{wid}", deps.Workspaces.HandleGet)
					authed.Patch("/workspaces/{wid}", deps.Workspaces.HandleEdit)
					authed.Post("/workspaces/{wid}/convert", deps.Workspaces.HandleConvert)
					authed.Post("/workspaces/{wid}/close", deps.Workspaces.HandleClose)
					authed.Get("/workspaces/{wid}/members", deps.Workspaces.HandleListMembers)
					authed.Patch("/workspaces/{wid}/members/{id}", deps.Workspaces.HandleEditMember)
					authed.Delete("/workspaces/{wid}/members/{id}", deps.Workspaces.HandleRemoveMember)
					authed.Get("/workspaces/{wid}/invitations", deps.Workspaces.HandleListInvitations)
					authed.Post("/workspaces/{wid}/invitations", deps.Workspaces.HandleCreateInvitation)
					authed.Post("/workspaces/{wid}/invitations/{id}/resend", deps.Workspaces.HandleResendInvitation)
					authed.Delete("/workspaces/{wid}/invitations/{id}", deps.Workspaces.HandleRevokeInvitation)
					authed.Post("/workspaces/{wid}/transfer", deps.Workspaces.HandleTransferOwnership)
					authed.Post("/workspaces/{wid}/transfer/accept", deps.Workspaces.HandleAcceptTransfer)
					authed.Get("/workspaces/{wid}/audit", deps.Workspaces.HandleListAudit)
				}
				if deps.Domains != nil {
					authed.Post("/workspaces/{wid}/domains", deps.Domains.HandleCreate)
					authed.Patch("/workspaces/{wid}/domains/{id}", deps.Domains.HandleEdit)
					authed.Post("/workspaces/{wid}/domains/{id}/verify", deps.Domains.HandleVerify)
					authed.Delete("/workspaces/{wid}/domains/{id}", deps.Domains.HandleDetach)
				}
				if deps.Resources != nil {
					authed.Post("/workspaces/{wid}/resources/import", deps.Resources.HandleImportCSV)
					authed.Post("/workspaces/{wid}/resources/batch", deps.Resources.HandleBatch)
					authed.Post("/workspaces/{wid}/resources/{id}/address", deps.Resources.HandleChangeAddress)
					authed.Get("/workspaces/{wid}/resources/{id}/versions", deps.Resources.HandleListVersions)
					authed.Post("/workspaces/{wid}/resources/{id}/restore-version", deps.Resources.HandleRestoreVersion)
					authed.Post("/workspaces/{wid}/resources/{id}/preview", deps.Resources.HandlePreview)
					authed.Get("/workspaces/{wid}/resources/{id}/bio", deps.Resources.HandleGetBioDraft)
					authed.Put("/workspaces/{wid}/resources/{id}/bio", deps.Resources.HandleSaveBioDraft)
					authed.Post("/workspaces/{wid}/resources/{id}/bio/publish", deps.Resources.HandlePublishBio)

					authed.Get("/workspaces/{wid}/tags", deps.Resources.HandleListTags)
					authed.Post("/workspaces/{wid}/tags", deps.Resources.HandleCreateTag)
					authed.Delete("/workspaces/{wid}/tags/{id}", deps.Resources.HandleDeleteTag)

					authed.Get("/workspaces/{wid}/folders", deps.Resources.HandleListFolders)
					authed.Post("/workspaces/{wid}/folders", deps.Resources.HandleCreateFolder)
					authed.Patch("/workspaces/{wid}/folders/{id}", deps.Resources.HandleEditFolder)
					authed.Delete("/workspaces/{wid}/folders/{id}", deps.Resources.HandleDeleteFolder)

					authed.Get("/workspaces/{wid}/utm", deps.Resources.HandleListUTM)
					authed.Post("/workspaces/{wid}/utm", deps.Resources.HandleCreateUTM)
					authed.Delete("/workspaces/{wid}/utm/{id}", deps.Resources.HandleDeleteUTM)
				}
				// 开发者密钥管理（仅浏览器登录会话 + Owner）
				authed.Get("/workspaces/{wid}/keys", deps.Auth.HandleListKeys)
				authed.Post("/workspaces/{wid}/keys", deps.Auth.HandleIssueKey)
				authed.Delete("/workspaces/{wid}/keys/{id}", deps.Auth.HandleRevokeKey)

				// Webhook 端点管理（仅浏览器登录会话 + Owner，写操作强校验 step-up）
				authed.Get("/workspaces/{wid}/hooks", deps.Auth.HandleListHooks)
				authed.Post("/workspaces/{wid}/hooks", deps.Auth.HandleCreateHook)
				authed.Delete("/workspaces/{wid}/hooks/{id}", deps.Auth.HandleDeleteHook)
				if wh, ok := deps.Auth.(WebhookLifecycleHandlers); ok {
					authed.Get("/workspaces/{wid}/hooks/{id}/deliveries", wh.HandleListHookDeliveries)
					authed.Post("/workspaces/{wid}/hooks/{id}/deliveries/{eventId}/replay", wh.HandleReplayHookDelivery)
					authed.Post("/workspaces/{wid}/hooks/{id}/rotate", wh.HandleRotateHook)
					authed.Post("/workspaces/{wid}/hooks/{id}/revoke-previous-secret", wh.HandleRevokePreviousHookSecret)
				}

				// 统计导出与下载（仅浏览器登录会话 + Admin/Owner，下载实时重校成员权限 AT-052）
				if deps.Analytics != nil {
					authed.Post("/workspaces/{wid}/analytics/export", deps.Analytics.HandleExport)
					authed.Get("/workspaces/{wid}/jobs/{id}/download", deps.Analytics.HandleDownloadExport)
				}
				// 商业化计费与订阅（仅浏览器登录会话 + Owner）
				if deps.Billing != nil {
					authed.Get("/me/credits", deps.Billing.HandleGetMyCredits)
					authed.Post("/me/credits/topup", deps.Billing.HandleTopupCredit)
					authed.Get("/workspaces/{wid}/billing", deps.Billing.HandleGetBill)
					authed.Get("/workspaces/{wid}/billing/invoices", deps.Billing.HandleListInvoices)
					authed.Get("/workspaces/{wid}/billing/invoices/{id}", deps.Billing.HandleGetInvoiceReceipt)
					authed.Post("/workspaces/{wid}/billing/invoices/{id}/pay", deps.Billing.HandlePayInvoice)
					authed.Post("/workspaces/{wid}/billing/invoices/{id}/cancel", deps.Billing.HandleCancelInvoice)
					authed.Post("/workspaces/{wid}/billing/checkout", deps.Billing.HandleCheckout)
					authed.Get("/workspaces/{wid}/billing/checkout/{sessionRef}", deps.Billing.HandleGetCheckoutStatus)
					authed.Post("/workspaces/{wid}/billing/portal", deps.Billing.HandlePortal)
					authed.Post("/workspaces/{wid}/billing/cancel", deps.Billing.HandleCancelPlan)
					authed.Post("/workspaces/{wid}/billing/resume", deps.Billing.HandleResumePlan)
					authed.Post("/workspaces/{wid}/billing/refund", deps.Billing.HandleRequestRefund)
				}
			})

			// 同时兼容浏览器会话或 Authorization: Bearer <api_key> 的显式 scope 接口（AT-053）
			if deps.Domains != nil {
				api.With(deps.Auth.RequireScope("domains.read")).Get("/workspaces/{wid}/domains", deps.Domains.HandleList)
				api.With(deps.Auth.RequireScope("domains.read")).Get("/workspaces/{wid}/domains/{id}", deps.Domains.HandleGet)
			} else if deps.Workspaces != nil {
				api.With(deps.Auth.RequireScope("domains.read")).Get("/workspaces/{wid}/domains", deps.Workspaces.HandleListDomains)
			}
			if deps.Files != nil {
				api.With(deps.Auth.RequireScope("files.write")).Post("/workspaces/{wid}/uploads", deps.Files.HandleCreateUpload)
				api.With(deps.Auth.RequireScope("files.write")).Get("/workspaces/{wid}/uploads/{id}", deps.Files.HandleGetUpload)
				api.With(deps.Auth.RequireScope("files.write")).Delete("/workspaces/{wid}/uploads/{id}", deps.Files.HandleAbortUpload)
				api.With(deps.Auth.RequireScope("files.write")).Get("/workspaces/{wid}/uploads/{id}/parts", deps.Files.HandleListParts)
				api.With(deps.Auth.RequireScope("files.write")).Post("/workspaces/{wid}/uploads/{id}/parts", deps.Files.HandleSignPart)
				api.With(deps.Auth.RequireScope("files.write")).Post("/workspaces/{wid}/uploads/{id}/complete", deps.Files.HandleCompleteUpload)
				api.With(deps.Auth.RequireScope("files.read")).Get("/workspaces/{wid}/files", deps.Files.HandleListFiles)
				api.With(deps.Auth.RequireScope("files.read")).Get("/workspaces/{wid}/files/{id}", deps.Files.HandleGetFile)
				api.With(deps.Auth.RequireScope("files.write")).Delete("/workspaces/{wid}/files/{id}", deps.Files.HandlePurgeFile)
			}
			if deps.Resources != nil {
				api.With(deps.Auth.RequireScope("resources.read")).Get("/workspaces/{wid}/resources", deps.Resources.HandleList)
				api.With(deps.Auth.RequireScope("resources.write")).Post("/workspaces/{wid}/resources", deps.Resources.HandleCreate)
				api.With(deps.Auth.RequireScope("resources.read")).Get("/workspaces/{wid}/resources/{id}", deps.Resources.HandleGet)
				api.With(deps.Auth.RequireScope("resources.write")).Patch("/workspaces/{wid}/resources/{id}", deps.Resources.HandlePatch)
				api.With(deps.Auth.RequireScope("resources.write")).Delete("/workspaces/{wid}/resources/{id}", deps.Resources.HandleDelete)
				api.With(deps.Auth.RequireScope("resources.write")).Post("/workspaces/{wid}/resources/{id}/restore", deps.Resources.HandleRestore)
				api.With(deps.Auth.RequireScope("jobs.read")).Get("/workspaces/{wid}/jobs/{id}", deps.Resources.HandleGetJob)
			}
			if deps.Analytics != nil {
				api.With(deps.Auth.RequireScope("analytics.read")).Post("/workspaces/{wid}/analytics/summary", deps.Analytics.HandleSummary)
				api.With(deps.Auth.RequireScope("analytics.read")).Post("/workspaces/{wid}/analytics/insights", deps.Analytics.HandleInsights)
			}
			// R01 智能分流能力元信息 + R09 转化归因回传/撤销/列表/汇总（支持显式挂载或从 deps.Resources 自动发现）
			convHandlers := deps.Conversions
			if convHandlers == nil && deps.Resources != nil {
				if ch, ok := deps.Resources.(ConversionHandlers); ok {
					convHandlers = ch
				}
			}
			if convHandlers != nil {
				api.With(deps.Auth.RequireSession).Get("/workspaces/{wid}/routing/capabilities", convHandlers.HandleRoutingCapabilities)
				api.With(deps.Auth.RequireScope("resources.write")).Post("/workspaces/{wid}/conversions", convHandlers.HandleRecordConversion)
				api.With(deps.Auth.RequireScope("resources.write")).Delete("/workspaces/{wid}/conversions/{id}", convHandlers.HandleRevokeConversion)
				api.With(deps.Auth.RequireScope("analytics.read")).Get("/workspaces/{wid}/conversions", convHandlers.HandleListConversions)
				api.With(deps.Auth.RequireScope("analytics.read")).Get("/workspaces/{wid}/conversions/summary", convHandlers.HandleConversionSummary)
			}
		})
	}

	r.NotFound(WriteNotFound)
	r.MethodNotAllowed(WriteMethodNotAllowed)
	return r
}

// NewStaffRouter 构建独立员工 API 路由树（127.0.0.1:18082）。
// 严格隔离：拒绝客户会话 Cookie，仅挂员工路由，生产环境绝不挂载 /staff/auth/dev-login。
func NewStaffRouter(deps RouterDeps) http.Handler {
	r := chi.NewRouter()
	svc := deps.ServiceName
	if svc == "" {
		svc = "core-api-staff"
	}

	if strings.TrimSpace(deps.Config.TrustedProxyCIDRs) != "" {
		SetTrustedProxyCIDRs(deps.Config.TrustedProxyCIDRs)
	}
	r.Use(RequestID)
	r.Use(SecurityHeaders)
	r.Use(Recoverer(deps.Logger))
	r.Use(PublicReadCORS([]string{deps.Config.WebOrigin, deps.Config.AppOrigin, deps.Config.StaffOrigin}))
	r.Use(RejectCustomerCookies)
	r.Use(OriginCheck([]string{deps.Config.StaffOrigin}))
	r.Use(CSRF(CSRFConfig{
		CookieNames:        []string{StaffCSRFCookieName, StaffCSRFDevCookieName},
		SessionCookieNames: []string{StaffSessionCookieName, StaffSessionDevCookieName, "lk_dev_staff"},
		ExemptPaths: []string{
			"/livez",
			"/readyz",
			"/staff/auth/bootstrap",
			"/staff/auth/dev-login",
		},
		AllowBearerBypass: false,
	}))
	r.Use(Idempotency(deps.IdempotencyStore, IdempotencyConfig{
		SkipPaths: []string{"/livez", "/readyz"},
		Logger:    deps.Logger,
	}))

	r.Get("/livez", LivezHandler(svc, deps.Config.AppEnv, deps.Config.Region))
	r.Get("/readyz", ReadyzHandler(svc, deps.Config.AppEnv, deps.Config.Region, deps.Checks))

	if deps.Staff != nil && deps.Reports == nil {
		r.Get("/api/v1/brand-assets/{slot}", deps.Staff.HandlePublicBrandAsset)
		r.Head("/api/v1/brand-assets/{slot}", deps.Staff.HandlePublicBrandAsset)
	}
	if deps.Staff != nil {
		r.Get("/brand-assets/{slot}", deps.Staff.HandlePublicBrandAsset)
		r.Head("/brand-assets/{slot}", deps.Staff.HandlePublicBrandAsset)
	}

	if deps.Staff != nil {
		r.Route("/api/v1/staff", func(sr chi.Router) {
			sr.Use(deps.Staff.RequireStaff)
			sr.Get("/bootstrap", deps.Staff.HandleBootstrap)
			sr.Get("/me", deps.Staff.HandleMe)
			sr.Post("/logout", deps.Staff.HandleLogout)
			sr.Get("/reports", deps.Staff.HandleListReports)
			sr.Get("/reports/{id}", deps.Staff.HandleGetReport)
			sr.Post("/reports/{id}/decisions", deps.Staff.HandleDecideReport)
			sr.Get("/appeals", deps.Staff.HandleListAppeals)
			sr.Post("/appeals/{id}/decisions", deps.Staff.HandleDecideAppeal)
			sr.Post("/invoices/{id}/refund", deps.Staff.HandleRefundInvoice)
			sr.Get("/audit", deps.Staff.HandleListAudit)
			sr.Get("/users", deps.Staff.HandleListUsers)
			sr.Get("/users/{id}", deps.Staff.HandleGetUser)
			sr.Get("/users/{id}/profile", deps.Staff.HandleGetUserProfile)
			sr.Post("/users/{id}/credits", deps.Staff.HandleAdjustUserCredit)
			sr.Post("/users/{id}/actions", deps.Staff.HandleActUser)
			sr.Get("/workspaces", deps.Staff.HandleListWorkspaces)
			sr.Get("/workspaces/{id}", deps.Staff.HandleGetWorkspace)
			sr.Post("/workspaces/{id}/actions", deps.Staff.HandleActWorkspace)
			sr.Post("/workspaces/{id}/assign-plan", deps.Staff.HandleAssignWorkspacePlan)
			sr.Get("/resources", deps.Staff.HandleListResources)
			sr.Get("/resources/{id}", deps.Staff.HandleGetResource)
			sr.Post("/resources/{id}/actions", deps.Staff.HandleActResource)
			sr.Get("/domains", deps.Staff.HandleListDomains)
			sr.Post("/domains", deps.Staff.HandleCreateDomain)
			sr.Get("/domains/{id}", deps.Staff.HandleGetDomain)
			sr.Post("/domains/{id}/actions", deps.Staff.HandleActDomain)
			sr.Get("/invoices", deps.Staff.HandleListInvoices)
			sr.Post("/invoices", deps.Staff.HandleCreateStaffInvoice)
			sr.Get("/invoices/{id}", deps.Staff.HandleGetInvoice)
			sr.Post("/invoices/{id}/actions", deps.Staff.HandleActInvoice)
			sr.Get("/mail", deps.Staff.HandleListMail)
			sr.Get("/mail/{id}", deps.Staff.HandleGetMail)
			sr.Post("/mail/{id}/actions", deps.Staff.HandleActMail)
			sr.Get("/jobs", deps.Staff.HandleListJobs)
			sr.Get("/jobs/{id}", deps.Staff.HandleGetJob)
			sr.Post("/jobs/{id}/actions", deps.Staff.HandleActJob)
			sr.Get("/flags", deps.Staff.HandleListFlags)
			sr.Post("/flags", deps.Staff.HandleCreateFlag)
			sr.Get("/flags/{id}", deps.Staff.HandleGetFlag)
			sr.Post("/flags/{id}/actions", deps.Staff.HandleActFlag)
			sr.Delete("/flags/{id}", deps.Staff.HandleDeleteFlag)
			sr.Get("/privacy", deps.Staff.HandleListPrivacy)
			sr.Get("/privacy/{id}", deps.Staff.HandleGetPrivacy)
			sr.Post("/privacy/{id}/actions", deps.Staff.HandleActPrivacy)
			sr.Get("/staff", deps.Staff.HandleListStaff)
			sr.Post("/staff", deps.Staff.HandleCreateStaff)
			sr.Get("/staff/{id}", deps.Staff.HandleGetStaff)
			sr.Post("/staff/{id}/actions", deps.Staff.HandleActStaff)
			sr.Get("/tickets", deps.Staff.HandleListStaffTickets)
			sr.Post("/tickets", deps.Staff.HandleCreateStaffTicket)
			sr.Get("/tickets/{id}", deps.Staff.HandleGetStaffTicket)
			sr.Patch("/tickets/{id}", deps.Staff.HandlePatchStaffTicket)
			sr.Delete("/tickets/{id}", deps.Staff.HandleDeleteStaffTicket)
			sr.Post("/tickets/{id}/assign", deps.Staff.HandleAssignStaffTicket)
			sr.Post("/tickets/{id}/transition", deps.Staff.HandleTransitionStaffTicket)
			sr.Post("/tickets/{id}/comments", deps.Staff.HandleStaffTicketComment)
			sr.Get("/captcha", deps.Staff.HandleGetCaptchaSettings)
			sr.Put("/captcha", deps.Staff.HandleUpdateCaptchaSettings)
			sr.Get("/overview", deps.Staff.HandleOverview)
			sr.Get("/settings/general", deps.Staff.HandleGetGeneralSettings)
			sr.Put("/settings/general", deps.Staff.HandleUpdateGeneralSettings)
			sr.Get("/settings/mail", deps.Staff.HandleGetMailSettings)
			sr.Put("/settings/mail", deps.Staff.HandleUpdateMailSettings)
			sr.Post("/settings/mail/test", deps.Staff.HandleTestMailSettings)
			sr.Get("/settings/mail-templates", deps.Staff.HandleListMailTemplates)
			sr.Put("/settings/mail-templates/{key}", deps.Staff.HandleUpdateMailTemplate)
			sr.Post("/settings/mail-templates/{key}/reset", deps.Staff.HandleResetMailTemplate)
			sr.Post("/settings/mail-templates/{key}/preview", deps.Staff.HandlePreviewMailTemplate)
			sr.Get("/settings/plans", deps.Staff.HandleListAdminPlans)
			sr.Put("/settings/plans/{id}", deps.Staff.HandleUpdateAdminPlan)
			sr.Get("/settings/payments", deps.Staff.HandleGetPaymentSettings)
			sr.Put("/settings/payments", deps.Staff.HandleUpdatePaymentSettings)
			sr.Get("/settings/billing-config", deps.Staff.HandleGetBillingConfig)
			sr.Put("/settings/billing-config", deps.Staff.HandleUpdateBillingConfig)
			sr.Get("/settings/promos", deps.Staff.HandleGetAdminPromos)
			sr.Put("/settings/promos", deps.Staff.HandleUpdateAdminPromos)
			sr.Post("/settings/promos/{slug}/header-nav", deps.Staff.HandleTogglePromoHeaderNav)
			sr.Get("/settings/legal", deps.Staff.HandleGetLegalSettings)
			sr.Put("/settings/legal", deps.Staff.HandleUpdateLegalSettings)
			sr.Put("/settings/legal/docs/{slug}", deps.Staff.HandleUpdateLegalDoc)
			sr.Get("/settings/legal/docs/{slug}/default", deps.Staff.HandleGetLegalTemplateDefault)
			sr.Get("/settings/navigation", deps.Staff.HandleGetNavigationSettings)
			sr.Put("/settings/navigation", deps.Staff.HandleUpdateNavigationSettings)
			sr.Post("/settings/navigation/reset", deps.Staff.HandleResetNavigationSettings)
			sr.Get("/settings/appearance", deps.Staff.HandleGetAppearanceSettings)
			sr.Put("/settings/appearance", deps.Staff.HandleUpdateAppearanceSettings)
			sr.Post("/settings/appearance/reset", deps.Staff.HandleResetAppearanceSettings)
			sr.Get("/settings/seo", deps.Staff.HandleGetSEOSettings)
			sr.Put("/settings/seo", deps.Staff.HandleUpdateSEOSettings)
			sr.Get("/settings/seo/preview", deps.Staff.HandleSEOPreview)
			sr.Get("/settings/brand-assets", deps.Staff.HandleListBrandAssets)
			sr.Post("/settings/brand-assets/{slot}", deps.Staff.HandleUploadBrandAsset)
			sr.Delete("/settings/brand-assets/{slot}", deps.Staff.HandleDeleteBrandAsset)
			sr.Get("/settings/storage", deps.Staff.HandleGetStorageSettings)
			sr.Put("/settings/storage", deps.Staff.HandleUpdateStorageSettings)
			sr.Get("/settings/domains", deps.Staff.HandleGetDomainsSettings)
			sr.Put("/settings/domains", deps.Staff.HandleUpdateDomainsSettings)
			sr.Get("/settings/security", deps.Staff.HandleGetSecuritySettings)
			sr.Put("/settings/security", deps.Staff.HandleUpdateSecuritySettings)
			sr.Get("/settings/operations", deps.Staff.HandleGetOperationsSettings)
			sr.Put("/settings/operations", deps.Staff.HandleUpdateOperationsSettings)
			sr.Get("/system/health", deps.Staff.HandleStaffSystemHealth)
			sr.Get("/system/upgrade", deps.Staff.HandleGetUpgradeOverview)
			sr.Put("/system/upgrade/config", deps.Staff.HandleUpdateUpgradeConfig)
			sr.Post("/system/upgrade/check", deps.Staff.HandleCheckUpgrade)
			sr.Post("/system/upgrade/preflight", deps.Staff.HandleUpgradePreflight)
			sr.Post("/system/upgrade/upload", deps.Staff.HandleUploadUpgrade)
			sr.Post("/system/upgrade/execute", deps.Staff.HandleExecuteUpgrade)
			sr.Post("/system/upgrade/rollback", deps.Staff.HandleRollbackUpgrade)
			sr.Get("/system/upgrade/runs/{id}", deps.Staff.HandleGetUpgradeRun)
		})
	} else {
		r.Route("/api/v1/staff", func(sr chi.Router) {
			sr.Get("/me", func(w http.ResponseWriter, req *http.Request) {
				WriteUnauthorized(w, req, "请先通过员工身份验证后访问运营后台。")
			})
		})
	}

	// 员工认证入口：bootstrap / 邮箱密码登录 / 人机验证在**所有环境**挂载；仅 dev-login 限定 IsDevOrTest()。
	r.Route("/staff/auth", func(ar chi.Router) {
		if deps.Staff != nil {
			ar.Get("/bootstrap", deps.Staff.HandlePublicBootstrap)
			ar.Post("/login", deps.Staff.HandlePasswordLogin)
			ar.Get("/captcha/config", deps.Staff.HandlePublicCaptchaConfig)
			ar.Post("/captcha/challenge", deps.Staff.HandlePublicCaptchaChallenge)
		}
		if deps.Config.IsDevOrTest() {
			ar.Get("/status", func(w http.ResponseWriter, _ *http.Request) {
				httpx.WriteJSON(w, http.StatusOK, map[string]any{
					"mode":    deps.Config.AuthMode,
					"env":     deps.Config.AppEnv,
					"message": "本地员工模拟登录入口已就绪。",
				})
			})
			if deps.Staff != nil {
				ar.Post("/dev-login", deps.Staff.HandleDevLogin)
			}
		}
	})

	r.NotFound(WriteNotFound)
	r.MethodNotAllowed(WriteMethodNotAllowed)
	return r
}

// NewWorkerHealthRouter 构建后台 Worker 健康探针路由树（18083 / 18084）。
func NewWorkerHealthRouter(deps RouterDeps) http.Handler {
	r := chi.NewRouter()
	r.Use(RequestID)
	r.Use(SecurityHeaders)
	r.Use(Recoverer(deps.Logger))

	r.Get("/livez", LivezHandler(deps.ServiceName, deps.Config.AppEnv, deps.Config.Region))
	r.Get("/readyz", ReadyzHandler(deps.ServiceName, deps.Config.AppEnv, deps.Config.Region, deps.Checks))
	r.NotFound(WriteNotFound)
	r.MethodNotAllowed(WriteMethodNotAllowed)
	return r
}
