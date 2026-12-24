# 实施进度

当前交接点为规范包。未创建应用，尚无正式仓库、线上服务或验收账号。现有静态校验见 qa/VERIFICATION.md。第一项工作为 M0 的目录核验和本地环境初始化。

| 阶段 | 状态 | 测试与证据 | 下一步 |
|---|---|---|---|
| M0 工程 | 已通过（本地验收） | AT-001~004 独立复验通过；Playwright 12/12 与静态审查 0 阻断 | 进入 M1 第一条短链 |
| M1 第一条短链 | 未开始 | — | 邮箱到撤回 |
| M2 身份与权限 | 未开始 | — | 社交、恢复、协作 |
| M3 资源运营 | 未开始 | — | 审核、域名 |
| M4 文件与文本 | 未开始 | — | 分片、单次读取 |
| M5 Bio 与体验 | 未开始 | — | 编辑、前台、图标 |
| M6 统计和开发者 | 未开始 | — | 报表、API |
| M7 商业化与后台 | 未开始 | — | 结账、管理 |
| M8 发布验收 | 未开始 | — | 风险、恢复、真实联调 |

每次在下方追加日期、提交或文件范围、通过的测试及环境、失败与根因、尚无权限或凭证的外部项、下一项可执行动作。保持上表最新。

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
