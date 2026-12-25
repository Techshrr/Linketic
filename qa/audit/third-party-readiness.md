# Linketic 1.0.1 · 第三方真实接入就绪清单（Wave 4 复核定稿）

- **审计基线**：`feat/phase2-audit-remediation`（基于 `main` @ `720a090ba4dd7cb5e38a385e6997b0129db59052`）
- **配置源头**：`internal/platform/config/config.go` 与 `ops/env.example`（所有环境变量名严格一致，零硬编码真实密钥）
- **红线原则**：所有缺真实外部凭证的服务均严格标注为 **「待真实凭证联调（未验证）」**；`APP_ENV=production` 启动门禁与 `scripts/release-gate.mjs` 严禁任何 `fixture`/`local_fixture`/`mailpit`/`mock`/`fake`。

## 一、第三方服务就绪总矩阵（13 项）

| # | 第三方服务 | 当前实现位置 | 代码就绪度 | 当前验证状态 | 必需环境变量（对齐 `config.go`） |
|---:|---|---|---|---|---|
| 1 | **Google OAuth / One Tap** | `internal/adapter/oauth/live.go`、`cmd/core-api/main.go:72`、`apps/dashboard/src/pages/AuthPages.tsx:127` | 已实现真实 RS256/JWKS 适配器 + 前端 GIS 动态加载 | 协议单测通过 / **缺真凭证未联调** | `AUTH_MODE=live`、`GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET`（可选）、`GOOGLE_JWKS_URL`、`ENABLE_GOOGLE_ONETAP` |
| 2 | **GitHub OAuth** | `internal/adapter/oauth/live.go`、`cmd/core-api/main.go:72` | 已实现真实 PKCE 交换 + 权威非 noreply 邮箱过滤 | 协议单测通过 / **缺真凭证未联调** | `AUTH_MODE=live`、`GITHUB_CLIENT_ID`、`GITHUB_CLIENT_SECRET`、`GITHUB_REDIRECT_URL` |
| 3 | **AWS SES v2 发信** | `internal/adapter/mail/ses.go`、`cmd/worker/main.go` | 已实现纯标准库 SigV4 REST 发送器 + `NewSender` 工厂 | 协议单测通过 / **缺真凭证未联调** | `MAIL_MODE=ses`、`AWS_REGION`、`SES_FROM_ADDRESS`、`SES_ACCESS_KEY_ID`、`SES_SECRET_ACCESS_KEY`、`SES_ENDPOINT_URL`（可选）、`SES_CONFIGURATION_SET`（可选） |
| 4 | **AWS SNS 退信/投诉验签** | `internal/messaging/sns_verify.go`、`ses_callback.go`、`cmd/core-api/main.go:106` | 已实现 `SigningCertURL` 校验 + Topic 白名单 + RSA SHA1/SHA256 验签 | 协议单测通过 / **缺真凭证未联调** | `SNS_TOPIC_ARN_ALLOWLIST`、`SES_WEBHOOK_SECRET`（非 dev 至少配其一） |
| 5 | **Stripe 订阅/门户/退款** | `internal/billing/{stripe_client,service,stripe_callback}.go`、`internal/staff/m7_handlers.go:322` | 已实现真实 REST 客户端（Checkout/Portal/Cancel/Resume/Refund/Invoice）+ 回调验签 | 协议单测通过 / **缺真凭证未联调** | `BILLING_MODE=stripe`、`STRIPE_SECRET_KEY`、`STRIPE_WEBHOOK_SECRET`、`STRIPE_PRICE_MAP_JSON`、`STRIPE_APIBASE_URL`（可选） |
| 6 | **支付宝 / 微信支付** | 仅预付规则拦截（`billing/service.go` AT-056） | **尚未实现**（无下单/退款/回调适配器） | **未实现** | 待业务选型与商户签约后新增 |
| 7 | **Google Web Risk** | `internal/adapter/threat/webrisk.go`、`cmd/worker/main.go` | 已实现 `v1/uris:search` 客户端（剥离 fragment，故障绝不放行） | 协议单测通过 / **缺真凭证未联调** | `THREAT_MODE=webrisk`、`WEBRISK_API_KEY`、`WEBRISK_ENDPOINT_URL`（可选） |
| 8 | **ClamAV / HTTP 文件扫描** | `internal/adapter/filescan/live.go`、`cmd/worker/main.go` | 已实现 `zINSTREAM` TCP 与 HTTP 扫描客户端 + 独立 `FILESCAN_MODE` | 协议单测通过 / **缺真凭证未联调** | `FILESCAN_MODE=clamav|http`、`CLAMAV_ADDR` 或 `FILESCAN_HTTP_URL` + `FILESCAN_HTTP_TOKEN` |
| 9 | **Cloudflare for SaaS** | `internal/adapter/domain/live.go`、`cmd/worker/main.go` | 已实现 DNS TXT/CNAME 校验（`_linketic-verify.`）+ Custom Hostnames REST 客户端 | 协议单测通过 / **缺真凭证未联调** | `DOMAIN_MODE=cloudflare`、`CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ZONE_ID`、`CLOUDFLARE_API_BASE_URL`（可选）、`SAAS_TARGET` |
| 10 | **Caddy On-Demand TLS** | `internal/adapter/domain/live.go`、`internal/edge/caddy_ask.go` | 已实现 `CaddyProvider` + `/_internal/caddy/ask` 来源白名单接口 | 单测通过 / **缺公网部署未联调** | `DOMAIN_MODE=caddy`、`CADDY_ASK_ALLOWED_CIDRS`、`SAAS_TARGET` |
| 11 | **AWS S3 / Cloudflare R2** | `internal/adapter/storage/s3.go`、`internal/files/service.go` | 已实现真实 SigV4 私有桶客户端（本地 MinIO 已测） | MinIO 实测 / **云端未联调** | `S3_ENDPOINT`、`S3_PRIVATE_BUCKET`、`S3_REGION`、`S3_ACCESS_KEY_ID`、`S3_SECRET_ACCESS_KEY` |
| 12 | **ClickHouse & GeoIP 库** | `internal/analytics/`、`internal/analyticsapi/` | 本地 ClickHouse 24.12 实库已测；**无真实 GeoIP 库** | CH 本地已测 / **云端与 GeoIP 未联调** | `CLICKHOUSE_DSN`（或 `CLICKHOUSE_HTTP_URL`）；GeoIP 待接入 |
| 13 | **员工 OIDC SSO + 强制 MFA** | `internal/httpapi/routers.go:548+`、`apps/admin/src/routes.tsx` | **尚未实现**（生产环境无员工登录路由） | **未实现（P0 上线阻断）** | 预留：`STAFF_OIDC_ISSUER`、`STAFF_OIDC_CLIENT_ID`、`STAFF_OIDC_SECRET_REF` |

> **其他配套生产配置**：`ERROR_BASE_URL`（正式错误文档基址）、`TRUSTED_PROXY_CIDRS`（可信反向代理网段，用于真实客户端 IP 哈希）、`COOKIE_SECURE=true`、`SESSION_SECRET` / `ANALYTICS_DAILY_KEY`（长度 `>= 32`）、`FIELD_ENCRYPTION_KEY`（32 字节）。

---

## 二、回调 URL 与外部配置步骤

| 服务 | 回调 / 接入地址 | 配置与验证要点 |
|---|---|---|
| GitHub OAuth | `https://<APP_ORIGIN>/auth/github/callback` | 注册 OAuth App，勾选 `read:user user:email`，与 `GITHUB_REDIRECT_URL` 精确一致 |
| Google GIS / One Tap | 授权来源：`https://<APP_ORIGIN>` | 在 GCP 配置 OAuth 客户端 ID（Web 应用），开启 `ENABLE_GOOGLE_ONETAP=true` 前需确认隐私告知 |
| Stripe Webhook | `https://<API_ORIGIN>/callbacks/stripe` | 订阅 `invoice.paid`、`invoice.payment_failed`、`charge.refunded`、`customer.subscription.deleted`、`customer.subscription.updated`；填写 `STRIPE_WEBHOOK_SECRET` 与 `STRIPE_PRICE_MAP_JSON`（键格式 `<tier>:<CURRENCY>:<period>`） |
| AWS SES / SNS | `https://<API_ORIGIN>/callbacks/ses` | 先完成发件域名 SPF/DKIM/DMARC 验证与退出沙箱；配置 SNS Topic 推送至回调并填 `SNS_TOPIC_ARN_ALLOWLIST`（生产环境完成首次 `SubscriptionConfirmation`） |
| Cloudflare for SaaS | DNS 目标 `SAAS_TARGET` + TXT `_linketic-verify.<host>` | 启用 Custom Hostnames，授予 Zone `SSL and Certificates: Edit` 最小权限 Token |
| Caddy On-Demand TLS | 内网 `GET http://<EDGE_INTERNAL>/_internal/caddy/ask?domain={host}` | `on_demand_tls.ask` 仅放行回环或内网网段并写入 `CADDY_ASK_ALLOWED_CIDRS` |
| 私有 S3 / R2 CORS | 预签名 PUT 域名 | 必须配置 `ExposeHeaders: ["ETag"]`（前端 `FilesPage.tsx` 已强制校验 `ETag` 存在） |

---

## 三、上线前逐项验收清单（拿到真实凭证后执行）

1. **门禁验证**：使用真实生产/预发 env 文件执行 `pnpm run release:gate -- --env-file <path>`，必须退出码 `0`（含 9 份法律草案去除 `{{...}}`、`product/plans.json` 置 `published_at`、正式品牌母版 Logo 就绪）。
2. **OAuth / One Tap**：用测试 Google/GitHub 账号完成首次注册（拒条款不建号、确认建号）、同邮箱 `link_required`、GitHub `noreply` 降级 `supply_email`、绑定/解绑防删最后主凭据。
3. **SES / SNS**：发送测试验证信与重置信核验 SPF/DKIM/DMARC 通过；用测试退信/投诉地址触发真实 SNS 推送，验证 `suppressions` 落库与抑制生效。
4. **Stripe**：用 Stripe 测试卡完成订阅 → Webhook 验签重放 → 门户 → 期末取消 → 恢复 → 部分退款/全额退款收回权益；确认测试账单 `receipt` 返回真实 hosted URL。
5. **域名与 TLS**：用真实测试二级域名分别测试错误 TXT、错误 CNAME、正确解析自动签发 HTTPS 证书与解绑释放。
6. **风控与存储**：上传 EICAR 测试文件验证 ClamAV 拦截；测试恶意测试 URL 验证 Web Risk 拦截；验证云端 S3/R2 分片上传、`ETag` 读取、Range 206 下载与 `file.purge` 对象彻底删除。
7. **员工 SSO + MFA**：接入企业 IdP 后验证非成员拒绝、强制 MFA、15 分钟空闲超时、角色互斥与双人复核。
8. **压测与 PITR**：在独立 2C4G Linux staging 环境补跑 `bench:perf` 与真实 PITR WAL 恢复演练，归档脱敏证据至 `qa/acceptance.csv`（AT-068）。
