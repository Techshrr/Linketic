# 实施进度

当前交接点为规范包。未创建应用，尚无正式仓库、线上服务或验收账号。现有静态校验见 qa/VERIFICATION.md。第一项工作为 M0 的目录核验和本地环境初始化。

| 阶段 | 状态 | 测试与证据 | 下一步 |
|---|---|---|---|
| M0 工程 | 已通过（本地验收） | AT-001~004 独立复验通过；Playwright 12/12 与静态审查 0 阻断 | 进入 M1 第一条短链 |
| M1 第一条短链 | 已通过（本地验收） | AT-005~011 复验全部通过；账本缺陷已修且 SQL 守恒；Playwright 全链路 1/1 PASS | 进入 M2 身份与权限 |
| M2 身份与权限 | 已通过（本地验收/社交模拟） | AT-012~025 本地通过（社交为 local_fixture，真实 OAuth 未联调）；Playwright 1/1 PASS | 进入 M3 资源运营 |
| M3 资源运营 | 已通过（本地验收/域名模拟） | AT-026~034 本地通过（域名/证书为 fixture）；Playwright 1/1 PASS | 进入 M4 文件与文本 |
| M4 文件与文本 | 已通过（本地验收/MinIO 与扫描模拟） | AT-035~042 + M0–M2 回归全绿；Playwright 1/1 PASS | 冻结暂停 |
| M5 Bio 与体验 | 已通过（本地验收/域名与扫描模拟） | AT-043~048 全绿；官网 27 路由与 Playwright 1/1 PASS | 进入 M6 统计和开发者 |
| M6 统计和开发者 | 已通过（本地验收/ClickHouse 实库） | AT-049~053 全绿（含真实停启 ClickHouse）；Playwright 1/1 PASS | 进入 M7 商业化与后台 |
| M7 商业化与后台 | 未开始 | — | 结账、管理 |
| M8 发布验收 | 未开始 | — | 风险、恢复、真实联调 |

每次在下方追加日期、提交或文件范围、通过的测试及环境、失败与根因、尚无权限或凭证的外部项、下一项可执行动作。保持上表最新。

## 2026-12-25 · M6 异步分析管道、ClickHouse 统计、导出与 API 密钥独立验收（qa-verifier）

- **范围**：`docker-compose.yml`（ClickHouse 24.12，`127.0.0.1:8123` / `19000`）、`scripts/db-migrate.mjs`、`internal/analytics`、`internal/analyticsapi`、`internal/auth/m6_keys.go`、`internal/httpapi`、`cmd/{core-api,edge-router,analytics-worker}`、`apps/dashboard`（`AnalyticsPage`/`DevelopersPage` + `recharts@3.11.3` 分包）、`tests/e2e/m6.flow.spec.ts`。
- **实测结果（全部退出码 0，无残留端口，5 个 Docker 容器均 healthy）**：
  - `pnpm run doctor`：23/23 `[OK]`（含 `linketic-clickhouse=healthy`、`http://127.0.0.1:8123`）。
  - `pnpm lint && pnpm typecheck && pnpm test && pnpm build`：全绿通过（`apps/dashboard` 分包零 >500 kB 警告）。
  - `node tests/security/m0_static_audit.mjs --report`：阻断 0、人工复核 warnings 7（均为 production 门禁处）。
  - **AT-049 ~ AT-053（`verify_m6_live.mjs`，真实 ClickHouse 24.12 + Redis + Postgres）**：
    - AT-049/051：重复 `event_id` 经 `FINAL` 精确去重（`clicks=4`），`visitor_day` 精确 32 字节；跨两天同访客 `daily_uv_sum=2`；`US(1)+CN(3)<10` 合并为「其他」=4。
    - AT-050：实停 `linketic-clickhouse` 期间 `edge-router` 302 不受影响、`analytics-worker /readyz` 返 `200 degraded`、`summary` 返 `503 analytics_delayed`；已重启恢复 healthy。
    - AT-052：Free 导出 403；Business 导出 `202`→下载 `200 text/csv`→降级 `viewer` 后立即 `403`。
    - AT-053：无 step-up 403、明文仅首次返（`listLeakedSecret=false`）、混用 Bearer+Cookie(`GET`) 400、只读写操作 403、Free `rpm=10` 触发 `429 + Retry-After:55`、撤销后立即 401。
  - **Playwright `m6.flow.spec.ts`**：1/1 PASS（7.2s），`/analytics` UTC 口径与双呈现、`/developers` 占位密钥示例与默认只读勾选、390px 无溢出。已目检 `m6-01/02/03` 截图。
- **未联调 / 未测项**：真实 GeoIP 库、云托管 ClickHouse、24h 自然导出 URL 过期与 Linux CI `go test -race`。
- **下一步**：建议进入 **M7（订阅、套餐、限额、对账、退款、后台全部菜单与审计、邮件事件联动）**。

## 2026-12-25 · M5 个人主页 Bio、官网全量页面、简体中文与无障碍独立验收（qa-verifier）

- **范围**：`cmd/seed`（`bio.team-a.test` 私有 Bio 域种子）、`internal/resources/m5_bio.go`、`internal/moderation/bio_worker.go`、`internal/edge/bio_serve.go`、`apps/web`（26 个静态页 + 9 份法律审阅草案 + `robots.txt`/`sitemap.xml` + 沙箱 `/pricing`）、`apps/dashboard`（`BioPage.tsx` dnd-kit 工作台 + `TextPage.tsx` 禁用远程 `img`/`svg` + 分包）、`tests/e2e/m5.flow.spec.ts`。
- **实测结果（全部退出码 0，无残留端口）**：
  - `pnpm lint && pnpm typecheck && pnpm test && pnpm build`：全绿（19+ Go 测试包与 `qa/validate.py` PASS；`apps/web` 26 个静态页构建完成；`apps/dashboard` 分包无 >500 kB 警告）。
  - `node tests/security/m0_static_audit.mjs --report`：阻断 0、人工复核 warnings 7（均位于 production 门禁处）。
  - **AT-043 ~ AT-046 & `/api/v1/plans`（`verify_m5_live.mjs`）**：
    - `GET /api/v1/plans` 返回 200，5 档套餐（`free`/`lite`/`pro`/`business`/`enterprise`）。
    - AT-045：`emerald_glow` 403、Free `hide_platform_branding=true` 403、伪造 `profile.verified_badge` 422；`edge-router` 强制显示「由 Linketic 强力驱动」，无 `<script>` 执行与自动 `<iframe>`。
    - AT-043/044：`saveBio` 缺 `If-Match` 428 / 错版本 412 / 合法 200 不改线上 `payload`；二次 `blocked.test` 发布经 worker 拦截后线上完整保留 v1 快照（`preservedV1AfterReject=true`）。
    - AT-046：公共短域 `root=true` 409、`root=true+slug` 400、私有 Bio 域根主页 `201 slug=""` 且 `edge-router` `Host GET /` 200 渲染 Bio、重复根主页 409。
  - **官网 27 路由 & Playwright `m5.flow.spec.ts`（AT-047/048，1/1 PASS，16.5s）**：
    - 27 路由全部 HTTP 200；9 份法律审阅草案均含 `noindex` 与「审阅草案」警示。
    - 强制 `en-US` locale + `Accept-Language` 下官网与控制台均保持 `lang="zh-CN"`、无语言前缀/切换器；`/pricing` 在 `1440×900`/`768×1024`/`390×844`/`320×720`/等效 200%(`640×400`) 下无横向溢出；注册页 Tab 焦点可见；`TextPage` Markdown 远程图片已被 DOMPurify 剥离；Bio 桌面与 390px 无溢出。
  - 端口 `4321/5173/5174/18080–18084` 均已释放。
- **未联调 / 非阻断说明**：真实 Threat Intel / Cloudflare 域名与 TLS 未联调；`/pricing` 窄卡年付总额末尾「年」略换行（非阻断）。
- **下一步**：建议进入 **M6（异步分析、ClickHouse/隐私化、导出、开放 API、开发者文档与邮件告警）**。

## 2026-12-25 · M4 文件与文本独立验收及 M0–M4 阶段性冻结（qa-verifier）

- **暂停与冻结状态**：按用户指令，完成 M4 独立验收与 M0–M4 回归后**彻底暂停**，未进入 M5–M8；未删文件、未清库、未清卷、未 push。Docker 本地依赖（`postgres`/`redis`/`mailpit`/`minio`）保持健康运行。
- **M4 实测范围**：`internal/adapter/{filescan,storage}`、`internal/files`、`internal/resources/m4_handlers.go`、`internal/moderation/{file_worker,csv_worker}.go`、`internal/edge/{file_serve,text_serve}.go`、`apps/dashboard`（`FilesPage`/`TextPage`/`CsvImportModal`/`vite.config.ts` 分包）。
- **独立实测结果（全部退出码 0，无残留测试端口）**：
  - `pnpm run doctor`：21/21 `[OK]`（含 `linketic-minio=running(healthy)`，匿名 GET `linketic-dev-private` 实测 **403**）。
  - `pnpm lint` / `pnpm typecheck` / `pnpm test` / `pnpm build`：全绿；`apps/dashboard` 分包成功（`index` 310 kB、`vendor-react` 181 kB、`vendor-qr` 153 kB、`vendor-tanstack` 104 kB），**零 >500 kB chunk 警告**。
  - `node tests/security/m0_static_audit.mjs --report`：阻断 0、人工复核 warnings 7（均为 `config.go`/`oauth.go`/`domain.go`/`filescan.go`/`cmd/core-api/main.go` 生产门禁处，确认 `production` 禁 fixture）。
  - **AT-035 ~ AT-042（`verify_m4_live.mjs`，真实 MinIO + Postgres + Redis + `core-api`/`worker`/`edge-router`）**：全部 PASS：
    - AT-035/039：Multipart 预签名 PUT → `listParts` → `complete` SHA-256 → `scan=clean` → `bytes_stored(lifetime)=54|0`；`f.content.test` `HEAD` 200、`nosniff`、`CSP: default-src 'none'; sandbox`、净化 `Content-Disposition`、单段 `Range` 206（`Hello`）、多段 `Range` 416。
    - AT-036：租户 B 读/引用 A 的 `file_id` 全返回 404。
    - AT-037/038：连续两次 `abortUpload` 均 200 且账本守恒（`54|0`）；`5GiB+1` 与 `image/svg+xml` 均 400 拒绝。
    - AT-040：含 BOM CSV `dry_run=true` 返回 `202 succeeded`（`valid_rows=1/error_rows=1/row=3`）；正式异步导入 `succeeded`（`total=1/succeeded=1/failed=0`）。
    - AT-041：`burn=true` GET 确认页不泄露明文；**50 并发 `POST /_lk/consume` 精确 1 份明文(200)、49 个 410**；DB 已抹除 `cipher_b64` 且 `revisions=0`。
    - AT-042：非法 JSON 返回 400；Markdown `<script>`/`onerror`/`javascript:` 全阻断/转义。
  - **M0–M2 全量回归**：`go test -count=1 -tags=integration ./tests/integration -run "TestM0|TestM1CoreFlow|TestM2"` PASS（23.06s）。
  - **Playwright `m4.flow.spec.ts`**：1/1 PASS（6.3s），`/files`、`/text` 桌面与 390px 移动无溢出、零 `pageerror`。
- **非阻断观察与未联调外部项**：
  1. `apps/dashboard` Markdown 预览目前仅靠 DOMPurify 剥离脚本/事件属性，若需与 `edge-router` 同步阻断远程图片可在后续将 `img` 加入 `FORBID_TAGS`。
  2. `pnpm run doctor` 已解决 pnpm 10 内置 `doctor` 冲突，注意后续统一使用 `pnpm run doctor`。
  3. 未联调/仅模拟项：真实 ClamAV/商业 AV、真实 AWS S3/R2、Cloudflare for SaaS / Caddy、Google GIS One Tap、GitHub OAuth、SES、Stripe/支付宝/微信支付、ClickHouse、员工 OIDC SSO + 强制 MFA、Linux CI `go test -race`、20m 自然时钟过期。
- **M5–M8 后续开发计划与精确恢复入口**：
  - 恢复指令：用户授权恢复后，从 **M5（个人主页 Bio 草稿/模板/发布/回滚、官网完整页、定价、法律中心、暗色、无障碍）** 启动；随后依次 M6（异步分析/ClickHouse/导出/开放 API）、M7（商业化订阅/退款/完整后台）、M8（压测/恢复/真实沙箱联调/放行评估）。
  - 精确代码基线：本地 `main` 分支，M3 commit `bcb5ed6`，工作区含 M4 交付（待 arch-db/coordinator 按需提交 M4 本地 commit，禁止 push）。

## 2026-12-25 · M3 资源运营、二维码、自定义域名、免登录举报与员工处置独立验收（qa-verifier）

- **范围**：`internal/adapter/domain`、`internal/edge`、`internal/moderation/{batch_worker,domain_worker}.go`、`internal/resources/m3_handlers.go`、`internal/domains`、`internal/staff`、`apps/web/src/components/AbuseForm.tsx`、`packages/ui/src/components/DataTable.tsx`、`apps/dashboard`（DataTable/标签/文件夹/批量/回收站/访问策略/换址/版本/QrCodeModal/DomainsPage）、`apps/admin`（员工模拟登录、举报队列与详情处置）、`tests/e2e/m3.flow.spec.ts`。
- **缺陷捕获与闭环**：`pnpm lint` 捕获 `cmd/edge-router/main.go` 未通过 `gofmt`，已退回 `@edge-worker` 修复，复验 `pnpm lint && pnpm typecheck && pnpm test && pnpm build` 全绿（17 个 Go 测试包 + `qa/validate.py` PASS）。
- **实测结果（全部退出码 0，仅本地隔离环境 Postgres/Redis/Mailpit 与合成数据）**：
  - `node tests/security/m0_static_audit.mjs --report`：阻断 0、人工复核 warnings 6（均为 `config.go`/`oauth.go`/`domain.go`/`cmd/core-api/main.go` 生产门禁处，确认 `production` 禁用 fixture）；核验 `edge/router.go` 仅 `IsDevOrTest()` 挂载 `/_lk/debug/*`、`staff/service.go` 仅 `IsDevOrTest()` 挂载 `dev-login`。
  - **AT-026 ~ AT-034 全量实测（`verify_m3_live.mjs`）**：
    - AT-026：双端同 ETag `PATCH` → 第 1 次 200、第 2 次 **412**。
    - AT-027：保留字 `Admin` 返回 400；大写规范化小写；换址产生 `tombstone` 后抢占返回 **409**。
    - AT-029：`Twitterbot` UA / `HEAD` / 匿名 `GET` 受保护资源全 403 且无私密标题/Location/不扣次（`used_count=0`）；`POST /_lk/unlock` 签发隔离 Cookie 后 303→200；改密码后旧授权立即 403 失效。
    - AT-030：`max_clicks=3`，确认页防预取 200；**50 并发 `POST /_lk/claim` 精确放行 3 个 302、拒 47 个，DB `used_count=3`**。
    - AT-031/032（`仅模拟 fixture`）：`badtxt`/`caa`/`sslfail` 确定性 `failed`，`retry` 首败复查 `active`，`ok` `active`；解绑 `202 -> released` 后新租户重绑 `201` 生成全新 TXT（`freshTxtDifferent=true`）。
    - AT-033：预热 302 → `/_lk/debug/disconnect` 断线返回 **503 + `Retry-After: 3`** → 期间暂停 → `reconnect` 补齐 `edge_offsets` 返回 **410**（无 `Location`）。
    - AT-034：官网 `/abuse` 免登录举报返回仅一次随机回执；`18082` 拒客户 Cookie 403；`review` 详情不泄露举报人邮箱、`suspend` 200、自复核 **409**；`security` 双人复核 `restore` 200 且资源保持原 `paused` 态（`review=approved`）、公开进度 `restored`。
  - **Playwright `m3.flow.spec.ts`（1/1 PASS，14.0s）**：贯通控制台注册建链 → `DataTable` 与 `QrCodeModal`（`jsQR` 解码核验）→ 回收站/域名页 → 官网 `/abuse` 真举报与回执 → 运营后台独立上下文（避开本地 127.0.0.1 共享客户 Cookie 触发 403 隔离拦截）登录并核查举报详情不泄露邮箱 → 访客输密页 18081（桌面+390px）。已目检 `m3-02/06/07/08/09` 全部核心验收画面。
  - 测试进程已清理，4321/5173/5174/18080–18084 均无残留监听。
- **未联调 / 仅模拟说明**：真实 Cloudflare for SaaS / Caddy ask、员工 OIDC SSO + 强制 MFA、真实外部 Threat Intel / SES / OAuth、Linux CI `go test -race` 未联调/执行；本地域名校验与断线恢复为确定性测试适配。
- **下一步**：建议进入 **M4（分片上传与取消、扫描、引用、下载、图床、文本与单次读取、CSV 文件导入）**。

## 2026-12-25 · M2 身份、安全、社交登录与多租户团队独立验收（qa-verifier）

- **范围**：`internal/adapter/oauth`、`internal/auth/{totp,m2_security,m2_social_privacy,service}.go`、`internal/workspaces/m2_handlers.go`、`internal/httpapi`、`cmd/core-api`、`apps/web/src/pages/help.astro`、`packages/ui/src/components/{DomainWizard,DataTable}.tsx`、`apps/dashboard`（认证/社交/MFA/个人中心/团队治理/消息与申诉全量页面）、`tests/integration/m2_identity_team_test.go`、`tests/e2e/m2.flow.spec.ts`。
- **实测命令与结果（全部退出码 0，仅本地隔离环境 Postgres/Redis/Mailpit 与合成数据）**：
  - `pnpm lint` / `pnpm typecheck` / `pnpm test` / `pnpm build`：全绿通过（13 个 Go 测试包与 `qa/validate.py` PASS；5 个 Go 二进制及 3 个前端应用构建通过）。
  - `node tests/security/m0_static_audit.mjs --report`：阻断 0，warnings 5（均为 `config.go`/`oauth.go`/`cmd/core-api/main.go` 生产门禁相关，人工复核安全）。
  - `TestM2*`（3/3 PASS，14.10s）：
    - `TestM2PasswordRecoverySessionsAndMFA`（4.58s）：AT-012 中性反馈、AT-013 重发旧链 410、AT-014 重置撤双旧会话 401 且保留 MFA、AT-023 恢复码单次核销/重放 401/同一步 TOTP 重放 401/轮换 10 新码。
    - `TestM2SocialAndLastCredential`（1.98s）：AT-015/016 Google `consent` 拒条款 400 不建号/确认建号/`onetap` 同身份、AT-019 同邮箱 `link_required` 不自动合并、AT-020 GitHub `noreply` 降级 `supply_email`、AT-021 重放事务 410 与主动绑定、AT-022 纯社交禁解绑最后主凭据。
    - `TestM2TeamInviteTransferAndClosure`（6.05s）：免费团队超席位 409、AT-024 唯一 Owner 禁退出/禁注销 409 `last_owner`、非成员审计 404、关闭团队后允许注销、通知与偏好 200。
  - Pro 团队邀请与双步移交实测（`verify_m2_live.mjs` `[PRO_TEAM_PASS]`）：错邮箱接邀 403、正确接邀 200、Admin 禁邀 Admin 403、错人接受移交 404、目标接受移交 200；DB 实证 `owner_count=1`（原 Owner 降 `admin`、新 Owner 升 `owner`）、写入 `workspace.ownership_transferred` 审计、移除旧 Owner 后访问立即 404。
  - Playwright `m2.flow.spec.ts`（1/1 PASS，14.9s）：`/help` 纯简体中文合规 → `/forgot-password` 中性反馈 → `/login` 显式标注「本地测试身份适配器」→ Google `local_fixture` `consent` 建号 → 遍历 `/account/{security,profile,notifications,privacy}`、`/inbox`、`/appeals`、`/w/$slug/{members,audit,settings}` 零 `pageerror` → 390px 安全设置无溢出 → AT-018 退出回 `/login` 不回弹。已目检 `m2-01/03/04/05` 截图。
  - 测试进程已清理，4321/5173/5174/18080–18084 均无残留监听。
- **非阻断 UX 观察（建议后续顺手优化）**：
  1. `apps/dashboard` 安全页「已绑定登录方式」中未绑定提供方目前也展示「解绑 GitHub」，建议按已绑定态切换为「绑定 / 解绑」。
  2. `GithubCallbackPage` 遇 `next !== "complete"`（如 `supply_email`/`consent`）时提示返回登录页，后续可原地承接补邮/确认表单。
- **未联调 / 仅模拟说明**：AT-015/016/019/020 使用 `local_fixture` 本地适配器（生产强制禁用）；真实 Google GIS One Tap、GitHub OAuth、SES、20m 自然时钟过期、Linux CI `go test -race` 仍未联调/执行；AT-024 离职后导出撤权待 M6 AT-052。
- **下一步**：建议进入 **M3（标签、文件夹、批量、历史、回收站、别名、二维码、有效期、自定义域名、审核与举报、边缘中断恢复）**。

## 2026-12-25 · M1 第一条短链全链路独立验收与缺陷复验（qa-verifier）

- **范围**：`internal/adapter/{mail,threat}`、`internal/{auth,workspaces,resources,messaging,moderation,edge}`、`internal/httpapi`、`cmd/{core-api,edge-router,worker}`、`apps/web`（handoff 交接与 `/api/v1/staff*` 拦截）、`apps/dashboard`（注册/防预取验证/登录/资源库/新建抽屉/详情暂停恢复）、`tests/integration/m1_core_flow_test.go`、`tests/e2e/m1.flow.spec.ts`。
- **实测命令与结果（全部退出码 0，仅使用本地隔离环境 Postgres/Redis/Mailpit 与合成数据）**：
  - `pnpm lint` / `pnpm typecheck` / `pnpm test` / `pnpm build`：全部通过，**零 `DEP0190` 警告**（`qa/validate.py` 与 11 个 Go 测试包全 PASS；5 个 Go 二进制及 3 个前端应用构建通过）。
  - `node tests/security/m0_static_audit.mjs --report`：阻断 0、人工复核 warnings 2（均为 `config.go` 生产门禁相关）。
  - 真实四服务 + 三前端联调（`core-api` 18080/18082、`edge-router` 18081、`worker` 18083、`analytics-worker` 18084、`web` 4321 dev、`dashboard` 5173 preview、`admin` 5174 preview）：
    - `apps/web` `4321` 拦截 `/api/v1/staff/me` 返回 `404 application/problem+json`。
    - M0 回归（`-count=1`）：`TestM0ProductionGuard` 6/6 PASS、`TestM0HealthAndIsolation` 12/12 PASS。
    - `TestM1CoreFlow`（AT-005 ~ AT-011）：PASS（7.37s），实测 `AT-010` 暂停停发耗时 **28.07ms**（HTTP 410 无 `Location`）、恢复复通耗时 **24.82ms**（HTTP 302 原目标）；`If-Match` 缺 428 / 错 412；跨租户读/改 4 场景全 404；`blocked.test` 拦截释放预占、`timeout.test` 保持未发布、`delay.test` (v1) 不覆盖 v2。
    - Playwright `m1.flow.spec.ts`（`desktop-1440` + `390×844` 移动溢出检查）：1/1 PASS（11.9s），真实贯通 4321 官网预览零请求 → `handoff` 票据跳转（URL 不含原 URL）→ 5173 注册 → Mailpit 实取链接 → GET 不自动激活 → 主动确认 → 自动预填不自动发布 → 别名规范化 → 审核通过 → `edge-router` 302 → 详情暂停 410 → 恢复 302 → 390px 列表无溢出，零未预期控制台错误。
  - 全部测试进程已清理，4321/5173/5174/18080–18084 均无残留监听。
- **验收捕获并已闭环修复的缺陷**：
  - 初验查验 `usage_ledger` 发现：`delay.test` (v1) 在首审完成前被 `PATCH` 改为 v2 时，因 `resources/service.go` 固定传 `rescan: true` 且 `moderation/worker.go` 跳过 `!p.Rescan`，导致 `reserve:<resID>` 永久卡在 `reserved` 未结算为 `used`；顺带发现 `edge_changes.version` 编码在 `resources` 与 `moderation` 不一致。已退回 `@go-backend` 修复为按原始 `reserve` `period_key` 幂等 `finalizeReservation()` 并统一 `edge_changes.version = newPolicyVer`。复验 SQL 实证最新测试空间 `p-01a2a939da99`：`resources=4, used=2, reserved=1`（2 条 approved 均含 `reserve+settle`，1 条 blocked 含 `reserve+release`，1 条 timeout error 保留 `reserve`），账本严格守恒。
- **非阻断说明与未联调项**：
  - 本机无 64 位 gcc（`CGO_ENABLED=0`），无法执行 `go test -race`，已通过真实并发 HTTP 与数据库事务复验替代（Linux CI 待补 `-race`）。
  - 邮件（`mailpit`）与安全扫描（`fixture`）为本地适配器；真实 SES、Web Risk、Google/GitHub/One Tap、Stripe、Cloudflare、MinIO、ClickHouse 仍未联调。
  - `m1-01-web-preview.png` 为 `astro dev` 运行，页面底部带 Astro 开发工具条（静态构建产物不含）。
- **下一步**：M1 退出标准已满足，建议进入 **M2（找回密码、会话管理、邮箱改绑、MFA、Google/GitHub/One Tap、邀请、角色、注销、通知偏好、条款与申诉）**。

## 2026-12-25 · M0 工程初始化与独立交叉验收（qa-verifier）

- **范围**：全工作区 M0 产出（`arch-db`、`go-backend`、`web-ui`、`app-console`、`qa-verifier`），包含隔离 Go 1.24.13 工具链、Docker 本地基础设施（Postgres 16 / Redis 7 / Mailpit）、Goose 001/002 迁移与幂等种子、`internal/platform/*`、`packages/api-client`、`packages/ui`、`cmd/{core-api,edge-router,worker,analytics-worker,seed}`、`apps/{web,dashboard,admin}`、`tests/*`。
- **独立复验命令与结果（全部退出码 0，仅使用本地隔离环境与合成数据）**：
  - `pnpm run doctor`：20/20 `[OK]`（Node v24.22.1、pnpm 10.7.1、隔离 Go 1.24.13、goose/sqlc/oapi-codegen、Python 3.15.2 `.venv`、Docker linux 29.9.2、postgres/redis/mailpit 全部 healthy）。
  - `pnpm generate`：TS 类型声明 `packages/api-client/src/schema.d.ts` 生成通过（341.5ms）；`sqlc` 暂无 `.sql` 查询自动跳过；`oapi-codegen v2.4.1` 已知不原生支持 OpenAPI 3.1 `anyOf+null`，保持源契约只读未改并记录于 `contracts/generated/README.md`。
  - `pnpm lint` / `pnpm typecheck` / `pnpm test` / `pnpm build`：全部通过（Go vet/gofmt、`qa/validate.py` 155 operations / 19 schemas / 30 cases / 37 中文邮件模板 / 法律与套餐种子、5 个 Go 二进制及 3 个前端应用构建通过）。
  - AT-002 数据库校验：`linketic_dev` 与 `linketic_test` 均已应用 Goose 001/002（60 张领域表、5 个套餐种子）；`linketic_test` 重跑 `qa/db-smoke.sql`（`ON_ERROR_STOP=1`）全部通过并回滚（`users=0`、`plan_versions=5`）；`linketic_dev` 种子核验 `domains=2`、`workspaces=3`、`users=6`、`members=6`、`staff=5`（五角色各 1）、`legal_versions=3`、`legal_events=18`。
  - AT-003：`internal/platform/jsonx` 单测 4/4 PASS（三态 `OptionalNullable`、拒绝未知字段/重复键/尾随/超限）+ `node tests/contract/m0_contract_check.mjs` PASS。
  - AT-004：`go test -v -tags=integration ./tests/integration -run TestM0ProductionGuard`（6/6 PASS），`core-api` / `edge-router` / `worker` 在 `APP_ENV=production` 配空密钥或 fixture/mailpit 时均以退出码 1 拒绝启动且不泄露敏感值。
  - AT-001：启全量 4 个 Go 服务与 3 个前端服务实测：`TestM0HealthAndIsolation` 12/12 PASS（18080/18081/18082/18083/18084 健康端点与双端口/边缘隔离，`analytics-worker` 无 ClickHouse 返回 `200 degraded`）；代理隔离实测 `5173` 转发 `/api/v1/meta` 200 且拒 `/api/v1/staff/*`、`/staff/auth/*` 404，`5174` 转发 `/api/v1/staff/me` 401、`/staff/auth/status` 200 且拒客户 `/api/*` 404，`4321` `astro dev` 转发 `/api/v1/meta` 200；`pnpm test:e2e`（Playwright + 本机 Chrome，1440/768/390/320 四视口 × 三应用）12/12 PASS，零控制台错误，纯简体中文无语言切换器/前缀。验证结束已清理全部测试进程，端口 4321/5173/5174/18080–18084 均无残留监听。
  - 静态安全审查：`node tests/security/m0_static_audit.mjs --report`（已修复对 `scripts/lint.mjs` 提示文案的误报）阻断问题 0，人工复核 2 条 `config.go` fixture 引用确认受生产门禁保护。核心源契约与 001/002 迁移文件 `git diff` 为空。
- **非阻断观察（建议 M1/后续处理）**：
  1. `pnpm doctor` 与 pnpm 10.7.1 内置命令冲突（静默退出 0），项目脚本需以 `pnpm run doctor` 调用（建议文档说明或改脚本名）。
  2. `apps/web` 在 `output: "static"` 的 `astro preview` 下不代理 `/api/v1`（返回静态 404 HTML），`astro dev` 代理正常；预发/生产需反代转发，同时建议 `apps/web` 代理层补充 `/api/v1/staff*` 显式拦截并复核 `changeOrigin` 与同源 `OriginCheck` 的交互。
  3. Node 24 下部分 `scripts/*.mjs` 使用 `shell: true` 打印 `DEP0190` 警告（不影响结果）。
  4. `internal/httpapi/routers.go` 元信息端点返回 `"locale": "zh-CN"`（非参数或切换器），契约保持无 `locale` 字段。
- **尚未联调 / 未验证**：全新空白机器冷克隆启动、MinIO、ClickHouse、真实邮件/OAuth/One Tap/支付/域名 DNS 与证书/威胁扫描服务、真实品牌母版与位图资产均未启动或未联调。
- **下一步**：M0 退出标准已满足，建议立即进入 M1（首页真实输入草稿交接、注册与邮箱验证、个人空间、新建短链、模拟安全审核、网关 302 跳转、暂停/恢复与 Mailpit 测试收件箱）。
