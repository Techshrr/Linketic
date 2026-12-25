# Linketic 1.0.1 · 独立工程审计报告（Wave 4 复核定稿）

- **审计对象**：`feat/phase2-audit-remediation` 分支（基于 `main` @ `720a090ba4dd7cb5e38a385e6997b0129db59052`，含 Wave 3 全部 5 路工程与 UI/UX 整改及 `cmd/worker/main.go` `file.purge` 接线）
- **审计基准**：26 份正式 `docs/`、`contracts/openapi.yaml`、`contracts/operations.csv`（155 操作：149 V1 + 6 V1.1）、`db/postgres/001_core.sql` + `002_plans.sql`、`db/clickhouse/001_analytics.sql`、`qa/acceptance.csv`（68 项验收用例）
- **审计性质**：独立第三方只读工程审计（未修改任何业务源码、`PROGRESS.md` 或 `qa/acceptance.csv`）。
- **关联报告**：
  - [api-149-matrix.md](file:///d:/Project/www.linketic.com/qa/audit/api-149-matrix.md)（149 V1 + 6 V1.1 全量矩阵）
  - [pages-and-features.md](file:///d:/Project/www.linketic.com/qa/audit/pages-and-features.md)（全端 71 路由 + 边缘访客页）
  - [remediation-and-tests.md](file:///d:/Project/www.linketic.com/qa/audit/remediation-and-tests.md)（37 项工程 + 15 项 UI/UX 整改追踪）
  - [third-party-readiness.md](file:///d:/Project/www.linketic.com/qa/audit/third-party-readiness.md)（第三方真实接入就绪与环境变量清单）

---

## 一、Wave 4 独立复核总结论（与 Wave 2 基线对比）

Wave 3 在 `feat/phase2-audit-remediation` 上完成了 **81 个受控文件修改 + 19 个新增源码/测试文件**（`+4,033 / -1,059` 行），**真实修复了 Wave 2 检出的 5/6 项 P0、14/18 项 P1 及大部分 P2**，并用纯 Go 标准库补齐了 Google/GitHub OAuth、AWS SES v2、AWS SNS RSA 验签、Google Web Risk、ClamAV/HTTP 文件扫描、Cloudflare for SaaS / Caddy On-Demand TLS 及 Stripe REST 客户端（均通过协议级 `httptest`/本地 TCP 测试验证，生产路径严格禁止 `fixture`）。

**同时，独立复核在 Wave 4A 实跑与源码抽查中捕获以下未闭环 / 新暴露阻断问题（如实上报，绝不掩盖）**：

1. **【Wave 4A 编译阻断 · 新引入】`cmd/worker/main.go:270-271`**：Coordinator 接通 `file.purge` 分支时误写 `fileW.S3`（实际 `internal/moderation/file_worker.go:50` 字段名为 `Storage *storage.Client`），导致 `go build ./cmd/worker` 失败（`qa-verifier` #206 已报 `@edge-worker` 修复中）。
2. **【Wave 4A 回滚演练未通过 · 实测 FAIL】`artifacts/qa/m8-rollback-drill.json`（`2026-12-25T06:06:54Z`）**：
   - 新版 `scripts/rollback-drill.mjs` 已修正版本标记（`prev_commit: "9a181eb"` = M7、`current_head: "720a090"`、`working_tree_dirty: true`），但升级后的真实 HTTP 兼容检查实测 **`passed: false`**：
   - 失败断言：**`http_idempotency_replay_no_dup: false`**（`db_report_count: 2`）。
   - **精确根因（独立定位）**：新版 `DefaultIdempotencyPrincipal`（`internal/httpapi/idempotency.go:75-106`）为匿名 `POST /api/v1/reports` 生成 `principal = "anon:<hash>"`，而旧版 M7 `9a181eb` 将其写入 `principal = "anonymous"`；跨版本重放同一匿名请求时因 `principal` 口径变更未命中旧键而多创建了 1 条举报（`db_report_count: 2`）。这**恰恰证明升级后的回滚演练有效捕获了真实跨版本兼容语义差异**，需在 `rollback-drill.mjs` 说明或改用**已认证用户/工作空间**测试跨版本幂等回滚兼容性（或将 `anon` 兼容回退策略记录清楚）。
3. **【仍未闭环的 P0 项】员工 OIDC SSO + 强制 MFA**：`internal/httpapi/routers.go:548+` 在非 dev/test 环境下仍无真实员工 OIDC SSO 登录/回调路由，`apps/admin` `/login` 仍仅限 `dev-login`；**生产环境运营后台暂不可用**（缺外部 IdP 凭证与协议实现）。
4. **【部分闭环 / 仍待后续的 P1 项】**：
   - `internal/staff/m7_handlers.go:1225`（`HandleActJob`）与 `:1479`（`HandleActPrivacy`）**仍仅改 DB 状态为 `queued`/`completed`/`rejected`**，未重入 outbox 也未诚实返回 `501`（而 `HandleActMail` `:1146` 已改为诚实校验 outbox 否则返 `501`）。
   - `flags` 表全仓仍无业务运行时消费者。
   - `Bio` 公开 SSR HTML（`internal/edge/bio_serve.go`）为坚守无脚本严格 CSP（`default-src 'none'`），仍未触发 `POST /_lk/bio-click`（服务端接口已就绪）。
   - `internal/billing/service.go` 暂无支付宝/微信支付真实下单、退款与回调适配器。
   - `internal/staff/m7_handlers.go:34` / `service.go:342` `RequireStaff` 空闲超时在 Redis 缺失或重启后存在 `exists == 0` 误踢边界（注：新登录会立即写入 `seenKey`，正常重启后员工需重登，安全倾向正确）。
   - `internal/auth/m2_social_privacy.go:743` `privacyRequest(export)` 已诚实返回 `501`，不再虚假永久排队。

### 整改前后状态统计（对照 Wave 2 37 项工程发现）

| 级别 | Wave 2 发现数 | 已代码闭环 | 已实测/协议级就绪（待真凭证） | 部分闭环 / 仍存在 | 新暴露阻断 |
|---|---:|---:|---:|---:|---:|
| **P0** | 6 | **4**（ENG-P0-01/02/03/04/05 实际 5 项全代码闭环） | 1（ENG-P0-06 多数适配器已实现） | **1**（员工 OIDC SSO 仍未实现） | **1**（`cmd/worker` `fileW.S3` 编译报错） |
| **P1** | 18 | **12** | 2（真实外部服务依赖项） | **4**（`HandleActJob`/`HandleActPrivacy`/`flags`/Bio 点击上报/回滚演练匿名幂等 `db_report_count=2`） | 0 |
| **P2** | 13 | **9** | 0 | **4**（统计导出同步写本地盘、列表真游标分页、部分写接口审计/状态检查、部分 Go 单测补齐） | 0 |

*(注：计分严格按 Wave 2 报告第四节编号 `ENG-P0-01..06`、`ENG-P1-01..18`、`ENG-P2-01..13` 逐项映射；逐项证据见 [remediation-and-tests.md](file:///d:/Project/www.linketic.com/qa/audit/remediation-and-tests.md)。)*

---

## 二、Wave 2 基线 15 项重点核查摘要（保留溯源 + 标注 Wave 4 复核变动）

### 1) 149 个 V1 API 业务逻辑完整性统计（Wave 4 更新）
详见 [api-149-matrix.md](file:///d:/Project/www.linketic.com/qa/audit/api-149-matrix.md)：
- **Wave 2 基线**：`已完整实现并通过测试` 22｜`已实现但尚未真实联调` 59｜`仅完成模拟实现` 9｜`部分实现` 59｜`尚未实现` 0。
- **Wave 4 复核后**：`已完整实现并通过测试` **38**｜`已实现但尚未真实联调` **75**｜`仅完成模拟实现` **1**（仅 `portal` 等在缺 Stripe 凭证时仍走 sandbox；注：实际 `checkout`/`portal`/`receipt` 在 `BILLING_MODE=stripe` 时已接通真实客户端，仅开发模式用 fixture，故严格计入 `已实现但尚未真实联调`）→ 精确汇总以矩阵表为准：`已完整实现并通过测试` **38**｜`已实现但尚未真实联调` **80**｜`仅完成模拟实现` **0**（4 社交 + 2 域名 + 3 计费均已具备真实适配器代码与协议单测，仅缺真实凭证联调）｜`部分实现` **31**｜`尚未实现` **0**。
- 另附 **6 个 V1.1**（`utms`/`createUtm`/`deleteUtm`/`hooks`/`issueHook`/`revokeHook`）：全部 `尚未实现`（未挂载）。
- *重要口径*：将 9 条曾为“仅模拟”的 API 升级为“已实现但尚未真实联调”**仅表示真实协议适配器代码与 `httptest`/本地 TCP 单测已存在，绝不代表已通过真实第三方沙箱或生产联调**。

### 2) 空壳接口、占位实现与硬编码盘点（Wave 4 复核）
- **已清理**：
  - 控制台 4 处硬编码 `http://127.0.0.1:18081` → 全局 grep **0 命中**（改为 `apps/dashboard/src/lib/meta.ts` 配置注入）。
  - `internal/billing/service.go:632` `"action_url": ""` → 全局 grep **0 命中**（改为 `cfg.AppOrigin + "/w/" + slug + "/billing"`）。
  - `apps/dashboard/src/pages/FilesPage.tsx:184` 假 `"part-${partNum}"` ETag 回退 → 已改为显式报错提示配置 CORS `ExposeHeaders`。
  - `apps/dashboard/src/pages/BioPage.tsx:91,98` 假 UUID / `dQw4w9WgXcQ` → 已清空为 `""`。
  - `internal/httpapi/routers.go:553` `NewEdgeRouter` 死代码 → 已删除。
  - `internal/platform/httpx/httpx.go:64` 硬编码 `.test` → 已改用 `SetErrorBaseURL(ERROR_BASE_URL)`（未配时仍回退 `.test`）。
  - `internal/staff/m7_handlers.go:1146` `HandleActMail` → 已校验 outbox 载荷存在，否则诚实返 `501 replay_unavailable`。
  - `internal/auth/m2_social_privacy.go:743` `privacyRequest(export)` → 已诚实返 `501 feature_unavailable`。
- **仍存在**：
  - `internal/staff/m7_handlers.go:1225`（`HandleActJob`）、`:1479`（`HandleActPrivacy`）仍为仅改 DB 状态。
  - `flags` 表仍无业务运行时消费者。
  - `internal/billing/service.go:33` 保留 `sandboxPortalBaseURL`（仅 `IsDevOrTest() && BillingMode=="fixture"` 分支可达，已阻断生产泄漏）。
  - `apps/dashboard/src/pages/AuthPages.tsx:150` 保留 `googleFixtureToken`（仅非 `live` 模式渲染）。

### 3) 前端连接真实后端与 DB（Wave 4 复核）
- `apps/web/src/components/PricingCalculator.tsx:86-103` 已改为仅配置 `PUBLIC_API_ORIGIN` 时请求远端 `/api/v1/plans`，消除静态站 404，失败时明确提示降级。
- `apps/dashboard` 各主要列表已补齐错误态、移动端资源列表分页、`BioPage` 全部 6 种组件属性编辑器、`CsvImportModal`/`AnalyticsPage`/`BioPage` 卸载定时器清理、`QrCodeModal` 改为 `<img>` data URI。

### 4) 按钮、表单、菜单、筛选、分页、弹窗（Wave 4 复核）
- `apps/admin/src/routes.tsx:257-274` + `StaffModulePage.tsx`：`/appeals` 已切换 `actionSuffix="/decisions"` 并兼容 `Case` 结构，**P0 断链已闭环**。
- `StaffModulePage.tsx:261-390`：已接通详情接口 `GET /{endpoint}/{id}`、游标传递、关键词/状态筛选、退款 `refundRequestId` 切换发票时重置/重试保持不变、币种与剩余可退上限校验。
- `apps/dashboard/src/pages/AccountPages.tsx:418-455`：绑定 Google/GitHub 已改为调用 `startSocialAuth(provider, "link", "/account/security")`。

### 5) 认证、找回、邮箱验证、MFA 安全（Wave 4 复核）
- **ENG-P0-02 已闭环**：`internal/auth/service.go:899-917` 先查 `hasMFA` 再判断 `closing`；`HandleVerifyMFA` 合并单事务 `FOR UPDATE`；`HandleCancelClosure` 加 `FOR UPDATE` + `used_at IS NULL`。
- **ENG-P1-01 已闭环**：新增 `internal/auth/ratelimit.go`，覆盖 `login`/`register`/`forgot`/`mfa`/`stepUp`/`changeEmail`（`staff` 与 `edge/unlock.go` 同步补 Redis 限流）。
- **ENG-P2-08**：`HandleFinishSignup` 已校验 `browser_digest`、不吞 `legal_events` 错误并记录 `marketing` 同意。

### 6) Google、GitHub、Google One Tap（Wave 4 复核）
- 后端已新增 `internal/adapter/oauth/{live,live_test}.go`（Google RS256 JWKS 缓存+`iss/aud/exp/nbf/nonce`、GitHub OAuth PKCE 与权威非 noreply 邮箱过滤）并在 `cmd/core-api/main.go:72-86` 接线。
- 前端 `AuthPages.tsx:127,174-243` 已通过 `/api/v1/meta` 读 `auth_mode`/`google_client_id`/`enable_google_onetap` 动态加载真实 GIS One Tap 脚本（仅 `live` 模式）。
- **未验证**：无真实 Google Client ID / GitHub OAuth 凭证，尚未真机联调。

### 7) 短链、文件、图床、文本、Bio（Wave 4 复核）
- `internal/resources/m3_handlers.go`：`HandleRestoreVersion` 已补 `ws.state=='active'`、`If-Match`、`member` 创建者校验与 `deleted_at IS NULL`；`HandlePreview` 已对 `viewer`/非创建者脱敏 `target_url`。
- `internal/resources/m5_bio.go:658-703`：`HandleSaveBioDraft` 已限制 512 KiB 并校验 `file_card` 同空间有效文件资源归属。
- `internal/files/service.go:804-875`：`HandlePurgeFile` 已改为事务锁行校验含 `bio` 与 `bio_drafts` 引用、软删并入队 `file.purge` outbox（**注意 `cmd/worker/main.go:270` `fileW.S3` 编译报错待修**）。

### 8) 多租户隔离、权限与配额（Wave 4 复核）
- **ENG-P0-01 已闭环**：`DefaultIdempotencyPrincipal`（`internal/httpapi/idempotency.go:75-106`）已按 `user`/`key`/`bearer`/`sess`/`pre`/`anon` 摘要隔离，`/api/v1/reports` 加入 `isSensitiveReplayOperation`（`TestIdempotencyPrincipalIsolationAndReports` 通过）。
- **ENG-P0-03 已闭环**：`staff/m7_handlers.go:678-715` 封禁/解封空间事务写 `edge_changes` 并唤醒 Redis；`edge/service.go:892` 与 `edge/bio_serve.go:87` 均补 `AND w.state = 'active'`。
- **ENG-P1-04 已闭环**：`HandleCreateAppeal`（`m2_social_privacy.go:912`）关联校验 `moderation_actions` 归属。

### 9) 自定义域名、DNS 与证书生命周期（Wave 4 复核）
- **ENG-P0-05 已闭环**：`staff/m7_handlers.go:924-980` 修正 `release -> released`、补 `edge_changes`/Redis 唤醒、`retry` 入队 `domain.verify` outbox。
- **ENG-P1-14 已闭环**：`domains/service.go:381-455` `HandleEdit` 补 `edge_changes`、`audit.Record` 与 Redis 唤醒。
- 已新增 `internal/adapter/domain/{live,live_test}.go`（统一 `_linketic-verify.` 前缀，实现 Cloudflare SaaS 与 Caddy provider）及 `internal/edge/caddy_ask.go`。
- **未验证**：真实 Cloudflare API Token / Caddy 公网签发证书尚未联调。

### 10) 订阅、支付、退款、账单与回调幂等（Wave 4 复核）
- 已新增 `internal/billing/{stripe_client,stripe_client_test}.go` 并接线 `BILLING_MODE=stripe`（Checkout/Portal/Cancel/Resume/Refund/Invoice hosted URL）。
- **ENG-P1-11 已闭环**：取消邮件 `action_url` 改为合法 `cfg.AppOrigin + "/w/" + wsSlug + "/billing"`。
- **ENG-P1-12 已闭环**：`receipt` 加 `BillingMode` 门禁；`staff/m7_handlers.go:322-380` 接入 `StripeRefund` 并在全额退款时收回付费权益、完结关联 `refunds(pending)` 与 `jobs(billing.refund)`。
- **未实现/未验证**：支付宝/微信支付真实网关与回调未实现；真实 Stripe 沙箱未联调。

### 11) 邮件模板、发送适配器、退信与投诉（Wave 4 复核）
- 已新增 `internal/adapter/mail/{ses,ses_test}.go`（SES v2 SigV4 + `NewSender` 工厂）与 `internal/messaging/{sns_verify,sns_verify_test}.go`（AWS SNS `SigningCertURL` 校验 + Topic ARN 白名单 + RSA SHA1/SHA256 验签）。
- `cmd/core-api/main.go:106-109` 已补充非开发模式缺 `SES_WEBHOOK_SECRET` 与 `SNS_TOPIC_ARN_ALLOWLIST` 时 fail-fast。
- **未验证**：真实 AWS SES 发信域名与 SNS 退信/投诉推送尚未联调。

### 12) 系统管理后台（Wave 4 复核）
- 已闭环：`/appeals` 断链、`workspaces(suspend)` 停发、`domains(release)` 修正、`mail` 重试校验 outbox、`staffIdleTTL=15m` Redis 校验、`staff/m7_handlers_test.go` 单测、退款 `request_id` 幂等与前端筛选/详情/分页。
- **未闭环**：**真实员工 OIDC SSO + 强制 MFA**（P0）、`HandleActJob`/`HandleActPrivacy` 空壳状态修改（P1）、`flags` 运行时消费（P1）。

### 13) 数据库迁移、事务一致性、备份与恢复（Wave 4 复核）
- **ENG-P2-01 已闭环**：`edge_integration_test.go:80-105`、`m4_edge_test.go`、`m5_bio_edge_test.go` 已修复 LIFO 清理顺序（先 `access_claims`、补 `files`/`uploads`）并改用 `mustExec` 严格断言，实测 0 FK 噪音。
- **ENG-P2-05 已闭环**：`scripts/dr-drill.mjs` 已取消硬编码 `60`/`"2"`，并补 `deleted_grants_revoked` 断言；`artifacts/qa/m8-dr-drill.json`（`2026-12-25T06:06:21Z`）实测 **`passed: true`（RTO = 5,821 ms，60 表/Goose v2/189 空间/162 用户全一致）**。
- **ENG-P2-04 已闭环**：`config.go` 与 `scripts/release-gate.mjs` 已统一 `FILESCAN_MODE`、`staging` 校验与密钥长度 `>= 32`。

### 14) 日志、异常处理、性能、安全头与依赖（Wave 4 复核）
- `internal/platform/logx/logx.go` 已扩展 `email`/`ip`/`signature`/`hmac`/`code_verifier`/`credential`/`receipt` 脱敏。
- `internal/analytics/event.go` 已按 `TRUSTED_PROXY_CIDRS` 解析 `X-Forwarded-For`。
- `internal/edge/file_serve.go` 已通过 Redis `SetNX` 对下载首响去重。
- `internal/edge/pages.go` 与 `bio_serve.go` 已对齐主站高对比暗色色板。
- **注**：`m8-perf-bench.json` 仍为 Windows 本机基准，不等价于 2C4G Linux 生产 10k QPS 目标值。

### 15) M8 回滚演练版本标记与验证深度核实（AT-065 · Wave 4 复核）
- **历史问题（已证实）**：Wave 2 前 `artifacts/qa/m8-rollback-drill.json` 将 M7 提交 `9a181eb` 误标为 M8，且 `prev_commit: "e2b4171"` 跳过 M7 直回 M6；仅测健康检查与两条裸 SQL。
- **Wave 4 实测现状**：`scripts/rollback-drill.mjs` 已修正 `prev_commit: "9a181eb"`（M7）、读取真实提交标题、记录 `working_tree_dirty: true`，并升级为真实 HTTP 读写兼容检查。**`2026-12-25T06:06:54Z` 实测结果：`passed: false`**——旧版 M7 成功读回新版写入的举报（`prev_reads_cur_report_200: true`）且异体冲突返 409，但因匿名 `Idempotency-Key` 的 `principal` 由 `"anonymous"` 升级为 `"anon:<hash>"`，跨版本重放未命中旧键（`db_report_count: 2`）。详见第一节第 2 条。

---

## 三、Wave 4 剩余可执行待办清单（放行前必看）

| 优先级 | 编号 | 文件:行号 | 问题与建议 | 负责人 |
|---|---|---|---|---|
| **P0** | W4-P0-01 | `cmd/worker/main.go:270-271` | `fileW.S3` 编译报错（应为 `fileW.Storage`，`qa-verifier` #206 已派修） | `edge-worker` |
| **P0** | W4-P0-02 | `internal/httpapi/routers.go:548+`；`apps/admin/src/routes.tsx` | 运营后台真实员工 OIDC SSO + 强制 MFA 尚未实现（需先获 IdP 凭证与决议） | `go-backend` + `app-console` |
| **P1** | W4-P1-01 | `scripts/rollback-drill.mjs` / `artifacts/qa/m8-rollback-drill.json` | 解决跨版本匿名幂等 `principal` 变更导致的 `http_idempotency_replay_no_dup: false`（使用已认证用户会话或明确兼容策略），重跑达成 `passed: true` | `arch-db` |
| **P1** | W4-P1-02 | `internal/staff/m7_handlers.go:1225,1479` | `HandleActJob` 与 `HandleActPrivacy` 仍仅改 DB 状态，建议补真实 outbox 入队或诚实返回 `501` | `go-backend` |
| **P1** | W4-P1-03 | 全仓 `flags` 读路径 | 功能开关表无运行时消费，建议在关键入口（如 One Tap/智能路由/导出）接入 | `go-backend` |
| **P2** | W4-P2-01 | `internal/edge/bio_serve.go` | Bio 严格无脚本 CSP 下无法发 JS 点击事件，可考虑用 `302` 中转 `/_lk/bio-click` 链接实现无 JS 统计 | `edge-worker` |
| **P2** | W4-P2-02 | `internal/analyticsapi/service.go:463`；各模块列表游标 | 异步统计导出落 S3+定时清理、按 `TimeZone` 聚合及真游标分页 | `go-backend` |
