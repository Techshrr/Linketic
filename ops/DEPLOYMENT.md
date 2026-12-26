# Linketic · 本地运行、测试环境部署与生产上线指南

本指南面向开发、测试与运维人员，说明 Linketic 1.0.1（简体中文 `zh-CN` 单语版）的拓扑结构、本地一键命令、隔离策略、零停机迁移回滚与上线前必须由业务负责人提供的 8 大批次配置清单。**本文件不包含任何真实密钥或生产凭证。**

## 1. 服务拓扑与三表面严格隔离

| 组件 | 本地默认地址 | 职责 | 隔离红线 |
|---|---|---|---|
| `apps/web`（Astro 5） | `http://127.0.0.1:4321` | 简体中文官网、文档、定价草案、法律审阅草案、免登录举报 | 仅代理客户 `/api/v1`，严拒 `/api/v1/staff*` 与 `/staff/auth*`（返回 404） |
| `apps/dashboard`（React 19） | `http://127.0.0.1:5173` | 登录注册、资源/文件/文本/主页/统计/密钥/计费控制台 | 仅代理客户 `/api/v1` 至 `18080`，严拒 `/api/v1/staff*` |
| `apps/admin`（React 19） | `http://127.0.0.1:5174` | 平台运营后台（9 大菜单，员工角色互斥） | 仅代理 `/api/v1/staff*` 与 `/staff/auth*` 至 `18082`，严拒客户 API |
| `cmd/core-api`（客户口） | `127.0.0.1:18080` | 客户 API、匿名交接/举报、`/callbacks/stripe`、`/callbacks/ses` | 绝不挂载 `/api/v1/staff/*` |
| `cmd/core-api`（员工口） | `127.0.0.1:18082` | 独立员工管理 API（仅允许授权员工角色） | 严拒客户会话 Cookie（403）；生产禁用 `/staff/auth/dev-login` |
| `cmd/edge-router` | `127.0.0.1:18081` | 访客分发网关（302/307、输密、严格限次、阅后即焚、文件 Range、Bio SSR） | 绝不挂载管理 API、不接收平台会话 Cookie；严格按 `REGION` 隔离域名与空间 |
| `cmd/worker` | `127.0.0.1:18083`（健康） | 消费 `outbox`（邮件、扫描、批量、域名、CSV、Bio 发布、过期清理、对账） | 无公网监听 |
| `cmd/analytics-worker` | `127.0.0.1:18084`（健康） | 消费 Redis Streams `linketic:analytics:events` 批写 ClickHouse | ClickHouse 不可用时降级保留 pending，绝不阻塞跳转 |

### 本地基础设施端口（均仅绑定 `127.0.0.1`）

| 依赖 | 端口 | 用途与说明 |
|---|---|---|
| PostgreSQL 16 | `127.0.0.1:54329` | 双库 `linketic_dev` / `linketic_test`（UTC，Goose v2：60 表 5 套餐） |
| Redis 7 | `127.0.0.1:63799` | 限流桶、L2 路由缓存、Pub/Sub 失效唤醒、Streams 分析队列 |
| Mailpit | SMTP `10259` / Web `8025` | 本地开发事务邮件捕获（生产禁用） |
| MinIO（私有桶） | S3 `9000` / Console `9001` | 私有桶 `linketic-dev-private`（匿名 GET 返回 403） |
| ClickHouse 24.12 | HTTP `8123` / Native `19000` | 库 `linketic_analytics_dev`（避开 Windows 系统占用的 9009） |

## 2. 新克隆一键启动与常用命令

> 注意：pnpm 10.7.1 内置 `doctor` 命令，检查本项目环境请运行 `pnpm run doctor`。

```powershell
pnpm run doctor          # 检查目录、工具链、Docker 与全部 5 个容器健康状态
pnpm infra:up            # 生成 .local/compose.env 随机密码并拉起全部依赖容器
pnpm db:migrate          # Goose 迁移 linketic_dev/test + ClickHouse 001_analytics.sql
pnpm db:seed             # 仅 development/test：幂等写入合成空间、域名与随机密钥
pnpm generate            # 从 contracts/openapi.yaml 生成 TS 客户端类型
pnpm dev                 # 并发启动全部 Go 服务与三个前端开发服务器
pnpm lint                # go vet、gofmt、archive 引用检查与前端检查
pnpm typecheck           # TypeScript strict 与 Go 编译检查
pnpm test                # Go 单测与 qa/validate.py 契约/邮件/法律校验
pnpm build               # 编译 dist/bin/*.exe 与三个前端构建产物
pnpm test:e2e            # 运行 Playwright（复用本机 Chrome）
pnpm infra:stop          # 仅停止本项目容器，完整保留所有数据卷
```

### M8 发布门禁与演练命令

```powershell
pnpm release:gate        # 生产发布静态门禁（含 --env-file），存在阻断项返回非 0
pnpm drill:dr            # 只读快照 -> 隔离临时容器恢复 -> 重放注销/禁发清单 -> RPO/RTO 报告
pnpm drill:rollback      # 隔离临时库双版本 core-api 回滚与幂等/outbox 防重演练
pnpm bench:perf          # 10,000 条合成短链本机 edge-router 基准压测
```

## 3. 环境变量与安全门禁（AT-004）

`APP_ENV=production` 时服务启动强制校验并拒绝启动：
- 任意 `fixture` / `local_fixture` / `mailpit` / `mock` / `fake` 适配器模式（覆盖 `AUTH_MODE`、`THREAT_MODE`、`BILLING_MODE`、`DOMAIN_MODE`、`MAIL_MODE`、`FILESCAN_MODE`）
- 设置 `DEV_SECRETS_PATH`
- 缺失 `SESSION_SECRET`（长度必须 `>= 32`）/ `FIELD_ENCRYPTION_KEY`（32 字节 base64 或 64 位 hex）/ `ANALYTICS_DAILY_KEY`（长度必须 `>= 32`）
- `COOKIE_SECURE=false`（生产强制启用 `__Host-` 前缀 + `Secure` + `HttpOnly` + `SameSite=Lax`）
- 任一 `WEB_ORIGIN` / `APP_ORIGIN` / `STAFF_ORIGIN` 非 `https://`

`APP_ENV=staging` 时同样禁止 `DEV_SECRETS_PATH`，并在提供 `SESSION_SECRET`/`ANALYTICS_DAILY_KEY` 时校验长度 `>= 32`。

### 真实第三方适配器环境变量（完整占位见 `ops/env.example`，严禁提交真实密钥）

| 模块 | 模式开关 | 关键环境变量 |
|---|---|---|
| OAuth / 登录 | `AUTH_MODE=oidc` | `GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET`、`GOOGLE_JWKS_URL`、`ENABLE_GOOGLE_ONETAP`、`GITHUB_CLIENT_ID`、`GITHUB_CLIENT_SECRET`、`GITHUB_REDIRECT_URL` |
| 事务邮件 / 回调 | `MAIL_MODE=ses\|smtp` | `AWS_REGION`、`SES_FROM_ADDRESS`、`SES_ACCESS_KEY_ID`、`SES_SECRET_ACCESS_KEY`、`SES_ENDPOINT_URL`、`SES_CONFIGURATION_SET`、`SES_WEBHOOK_SECRET`、`SNS_TOPIC_ARN_ALLOWLIST`；或认证 SMTP：`SMTP_HOST`、`SMTP_PORT`、`SMTP_USERNAME`、`SMTP_PASSWORD`、`SMTP_STARTTLS`、`MAIL_FROM` |
| URL 威胁检测 | `THREAT_MODE=web_risk` | `WEBRISK_API_KEY`、`WEBRISK_ENDPOINT_URL` |
| 文件恶意扫描 | `FILESCAN_MODE=clamav\|http` | `CLAMAV_ADDR`、`FILESCAN_HTTP_URL`、`FILESCAN_HTTP_TOKEN` |
| 自定义域名 / TLS | `DOMAIN_MODE=cloudflare\|caddy` | `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ZONE_ID`、`CLOUDFLARE_API_BASE_URL`、`CADDY_ASK_ALLOWED_CIDRS` |
| 商业计费 / 回调 | `BILLING_MODE=stripe` | `STRIPE_SECRET_KEY`、`STRIPE_API_BASE_URL`、`STRIPE_WEBHOOK_SECRET`、`STRIPE_PRICE_MAP_JSON` |
| 杂项与反代 | — | `ERROR_BASE_URL`、`TRUSTED_PROXY_CIDRS` |

区域隔离：每个部署实例通过 `REGION=global|cn` 绑定独立数据库、Redis、对象存储与分析库；严禁依据客户端 `X-Forwarded-For` 或 `CF-IPCountry` 自动跨区读写。

## 4. 零停机迁移与回滚原则

1. **基线不可回滚**：`db/postgres/001_core.sql` 与 `002_plans.sql` 的 `Down` 故意抛出异常保护数据。
2. **增量遵循 Expand-and-Contract**：新增兼容可空列 → 应用双读与回填 → 切写 → 观察验证 → 经单独批准后清理旧列。
3. **回滚步骤**：
   - 先切回上一镜像版本（`core-api` / `edge-router` / `worker` / `analytics-worker`）
   - 保持库结构向前兼容，不执行破坏性 DDL
   - 核验 `/livez`、`/readyz` 与幂等/outbox 防重队列，再排查新版本缺陷。

## 5. 监控与告警参考阈值

- `core-api` / `edge-router` 5xx 比例连续 5 分钟 > 0.5%（警告） / > 1%（紧急止血回滚）
- `edge-router` 缓存租约 `age_ms > 3000` 触发 `503 + Retry-After` 保护时立即告警
- `outbox` 未完成且超 5 分钟积压 > 100 条、`analytics-worker` Redis Streams pending 持续增长
- `mail_events` 退信率 > 5% 或投诉率 > 0.1%（暂停相关批量发信排查）

## 6. 上线前 8 大批次决策与凭证清单（对照 `docs/25-release.md`）

| 批次 | 需负责人提供或审批 | 当前本地状态（运行 `pnpm release:gate` 核验） |
|---|---|---|
| 品牌 | 正式商标 Logo/SVG 母版、正式域名所有权、旧域名隔离决议 | 临时 `Linketic` 文字标 + `.test` 示例域名（**阻断**） |
| 经营与条款 | 签约主体、地址、适用地区、退款/保留/跨境合同（填齐 `product/legal/*.md` `{{...}}`） | 9 份法律草案含未填占位符（**阻断**） |
| 账号 | 分环境 Google Client ID / GitHub OAuth / 员工 IdP OIDC + 强制 MFA | `local_fixture`（**阻断**） |
| 风控 | 商业 URL 检测授权（Web Risk/Safe Browsing）、真实文件扫描服务（ClamAV/AV） | `fixture`（**阻断**） |
| 基础设施 | 目标云托管、主从 Postgres + PITR WAL 备份、Redis、私有 S3/R2、Cloudflare/Caddy、TLS、KMS | 本机 Docker（**阻断**） |
| 通知 | 已验证 SES 发件域名、SPF/DKIM/DMARC、SNS 退信/投诉回调、中文邮件签样 | `mailpit`（**阻断**） |
| 商业 | 正式定价审批（`product/plans.json` 置 `published_at`）、Stripe 生产账号/税务/退款权限 | 沙箱草案未批准（**阻断**） |
| 运维 | 值班联络人、正式 staging 压测与真实 PITR 恢复证明、回滚镜像摘要与用户最终放行批准 | 本机演练完成，待生产批准 |

> **放行原则**：上述任何阻断项未完成前，严禁开启 `ALLOW_REAL_EMAIL`、`ALLOW_EXTERNAL_PUBLISH`、`ALLOW_PAID_CHECKOUT` 或部署至生产环境。
