# 03　技术选型与工程结构

## 选型决议

沿用 Astro 静态官网 + React Islands，控制台与运营端用 React 19、Vite、TypeScript strict、TanStack Router/Query、React Hook Form、Zod、Tailwind 4、Radix/shadcn 源码组件、Lucide。Bio 用 dnd-kit，上传用 Uppy 配 S3 Multipart，统计先用 Recharts。只在实际使用时装依赖。锁定 pnpm 和 Node 受支持的 LTS，提交单一 lockfile。首轮核验各框架当前受支持版本和互操作，记录在仓库工具版本文件，避免浮动 latest。

Go 采用受支持稳定版本，单 go.mod、多 cmd，Chi、pgx/v5、sqlc、Goose、slog、OpenTelemetry、Prometheus。PostgreSQL 16 兼容 SQL，区域 Redis 7 兼容服务，ClickHouse，S3 兼容私有存储，SES，Stripe。核心 API 模块化单体，网关独立部署。无初期微服务拆分。生产密钥交给环境密钥管理，配置缺失时必须明确失败或禁用对应功能。

## 目标目录

- apps/web 承载简体中文官网，apps/dashboard 承载鉴权与工作空间，apps/admin 为独立员工入口。packages/ui 保存组件、令牌、图标，共用中文提示随组件维护，业务文案随对应模块维护，packages/api-client 保存生成物。
- cmd/core-api、cmd/edge-router、cmd/worker、cmd/analytics-worker 对应控制面、访客分发、异步业务、统计。internal 下按 auth、workspaces、resources、domains、billing、moderation 等模块拆领域，adapter 层连接提供商。浏览器禁直连数据库。
- contracts、db、product、qa、docs、ops 保留在根。db/queries 放 sqlc 查询，db/postgres 为 Goose 迁移，db/clickhouse 单独迁移。集成测试和 Playwright 放 tests，截图证据放按版本分目录的 artifacts，含用户数据不可提交。
- 所有服务依赖单向。HTTP 解析 → 身份与限流 → 应用用例与策略 → 事务仓库 → outbox。跨服务通过事件，不直接互写业务表。网关只读路由投影，限次操作走受限写路径。

## 本地工程命令合同

M0 提供仓库脚本 pnpm doctor、infra:up、db:migrate、db:seed、generate、dev、lint、typecheck、test、test:e2e、build、infra:stop，每项同名 pnpm 命令可执行，Windows 不依赖 make 或 bash。提供启动超时、退出码和环境检查。infra:stop 只停本项目进程并保留卷。db:seed 幂等，仅 development/test，给公共短链与文件域、两套空间、四种角色和无真实隐私的样例。密钥随机生成，只在本地私有位置。禁止硬编码管理员密码。

M0 最小依赖 Postgres、Redis、Mailpit。M4 前加入 MinIO，M6 前补 ClickHouse。同源代理使 /api/v1 进入 Go，员工流量使用独立后台网关，仅允许员工前缀，控制台网关拒绝员工前缀。网关不接收平台会话。前端状态按区域、账号、空间分区，退出或切换时取消在途请求并清空缓存。按区域、租户、资源、操作者生成安全可追踪请求 ID。结构化日志只记允许字段。
