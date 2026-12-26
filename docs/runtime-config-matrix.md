# Linketic 运行时配置来源与优先级矩阵

> 适用基线：Linketic `v1.1.1`（分支 `fix/v1.1.1-audit-remediation`）。本表明确每项后台设置与环境变量之间的读取方、生效时机、环境总开关上限与故障回退规则。

| 模块 | 数据库键 | 环境变量总开关 / 启动项 | 主要读取方 | 生效时机 | 环境锁 / 铁律 |
| --- | --- | --- | --- | --- | --- |
| 基础与品牌 / 注册策略 / OAuth | `system_settings('general')` | `BRAND_NAME`、`AUTH_MODE`、`GOOGLE_*`、`GITHUB_*` | `settings.RuntimeMeta`、`auth.HandleRegister`、`auth.resolveOAuthProvider`、`auth.completeSocialIdentity`、`auth.HandleFinishSignup` | **即时生效**（OAuth 客户端按凭证摘要缓存以保留 JWKS） | `allow_registration=false` 同时拦截邮箱注册与第三方首次建号，不影响老用户登录；非 dev/test 禁 `local_fixture` |
| 邮件服务 | `system_settings('mail')` | `ALLOW_REAL_EMAIL`、`MAIL_MODE`、`SMTP_*`、`SES_*` | `settings.ResolveSender` → `messaging.Worker`、`staff.HandleTestMailSettings` | **即时生效**（逐任务热解析） | `ALLOW_REAL_EMAIL=false` 时严禁后台放开 `smtp`/`ses` 真实外发（`real_email_disabled_by_env`）；仅 `mailpit` 与 `disabled` 可用 |
| 邮件模板覆盖 | `mail_template_overrides` | `product/mail/catalog.json` | `settings.BuildCatalog` → `messaging.Worker` | **即时生效** | 覆盖层缺失时回退仓库默认模板 |
| 支付渠道与计费 | `system_settings('payments')` | `ALLOW_PAID_CHECKOUT`、`BILLING_MODE`、`STRIPE_*` | `settings.EffectivePayments` → `billing.Service`、`staff.HandleRefundInvoice`、`settings.RuntimeMeta` | **即时生效** | `ALLOW_PAID_CHECKOUT=false` 时严禁后台放开真实 Stripe 收款（锁死 `disabled`）；非 dev/test 禁 `fixture`/`sandbox` |
| 套餐与定价 | `plan_versions` | `db/postgres/002_plans.sql`、`product/plans.json` | `resources.HandleListPlans`、`billing.Service`、`staff.HandleUpdateAdminPlan` | **即时生效** | 正式开售须完成人工审批，严禁代码伪造 `approved` |
| 法律主体与文档 | `system_settings('legal')`、`legal_doc_overrides`、`legal_versions` | `product/legal/*.md` | `staff.HandleUpdateLegalDoc`、`HandlePublicLegalDoc`、`auth.HandleRegister` | **新版本发布即时生效** | 已发布版本不可原地篡改（`409 version_immutable`）；含 `{{...}}` 未解析占位符禁发布（`400`）；正式站未发布不向公众回落审阅稿 |
| SEO 与推广 | `system_settings('seo')` | `WEB_ORIGIN` | `HandlePublicSEO`、`apps/web` `BaseLayout.astro` | **即时生效** | 保留页面显式 `noindex`（如未签发法务草案） |
| 存储与分发 | `system_settings('storage')` | `S3_ENDPOINT`、`S3_PRIVATE_BUCKET`、`S3_REGION` | `files.Service`、`moderation.FileWorker` | **S3 连接需重启**（分发参数即时生效） | 扫描/下载失败严禁放行 |
| 域名与 TLS | `system_settings('domains')` | `ALLOW_EXTERNAL_PUBLISH`、`DOMAIN_MODE`、`CLOUDFLARE_*` | `domains.Service`、`moderation.DomainWorker`、`edge.HandleCaddyAsk` | **即时生效** | `ALLOW_EXTERNAL_PUBLISH=false` 时禁止后台切至外部 `cloudflare` 写入 |
| 安全与风控 | `system_settings('security')` | `THREAT_MODE`、`WEBRISK_*`、`FILESCAN_MODE`、`CLAMAV_ADDR`、`TRUSTED_PROXY_CIDRS` | `moderation.Worker`、`moderation.FileWorker`、`httpapi.client_ip` | **扫描参数逐任务热读；信任代理 CIDR 需重启** | 生产环境禁 `fixture`；扫描未完成/读取失败一律保持待处理重试 |
| 安全校验（验证码） | `captcha_settings` | — | `captcha.Service`（客户与后台共享） | **即时生效**（带乐观锁 `version`） | 密钥 AES-256-GCM 加密存库，绝不回传明文 |
| 工单与数据留存 | `system_settings('operations')` | — | `staff/tickets.go` | **即时生效** | 停用工单返回 `403 tickets_disabled` |
| 在线升级与回滚 | `system_settings('upgrade')`、`upgrade_runs` | `UPGRADE_ALLOW_LIVE_EXEC`、`UPGRADE_HELPER_CMD`、`UPGRADE_DIR` | `staff/upgrade.go`、`ops/upgrade/linketic-upgrade.sh` | **即时生效** | `UPGRADE_ALLOW_LIVE_EXEC=false` 时即使配置 helper 也禁真实执行（仅开放预检/上传校验/Dry-run） |
