# Linketic · 部署与运维工程指南（v1.6.6）

本指南面向开发、测试与运维人员，说明 Linketic v1.6.6（简体中文 `zh-CN` 单语版，数据库 Schema v15）的部署形态、服务拓扑、原生安装与运维工具、版本单一源、升级脱敏与上线前门禁。**站长分步图文教程请阅读 `docs/operator/`（或发行包内的中文离线手册）。本文件不包含任何真实密钥或生产凭证。**

## 1. 服务拓扑与三表面严格隔离

| 组件 | 默认内部监听 | 职责 | 隔离红线 |
|---|---|---|---|
| `apps/web`（静态产物） | 由反代托管 | 简体中文官网、文档、定价草案、法律审阅草案、免登录举报 | 仅代理 `/api/v1/*` 至 `18080`，严拒 `/api/v1/staff*` 与 `/staff/auth*`（返回 404） |
| `apps/dashboard`（静态产物） | 由反代托管 | 登录注册、资源/文件/文本/主页/统计/隐私导出/密钥/计费控制台 | 仅代理 `/api/v1/*` 至 `18080`，严拒 `/api/v1/staff*` |
| `apps/admin`（静态产物） | 由反代托管 | 平台运营后台（员工角色互斥） | 仅代理 `/api/v1/staff*` 与 `/staff/auth*` 至 `18082` |
| `core-api`（客户口） | `127.0.0.1:18080` | 客户 API、匿名交接/举报、`/callbacks/stripe`、`/callbacks/alipay`、`/callbacks/wechat`、`/callbacks/ses` | 绝不挂载 `/api/v1/staff/*` |
| `core-api`（员工口） | `127.0.0.1:18082` | 独立员工管理 API | 严拒客户会话 Cookie；生产禁用 `/staff/auth/dev-login` |
| `edge-router` | `127.0.0.1:18081` | 访客分发网关（302/307、输密、严格限次、阅后即焚、文件 Range、Bio SSR） | 不挂载管理 API、不接收平台会话 Cookie；按 `REGION` 隔离 |
| `worker` | `127.0.0.1:18083` | 异步任务（邮件、扫描、隐私导出、批量、域名、CSV、清理、对账） | 无公网监听 |
| `analytics-worker` | `127.0.0.1:18084` | 消费 Redis Streams 批写 ClickHouse | 不可用时降级保留 pending，绝不阻塞跳转 |

## 2. 正式支持部署路线

1. **Linux 原生部署（首选专用机：Debian 13 x86_64 + systemd + Caddy）**
   - 完整包内置：`bin/{core-api,edge-router,worker,analytics-worker,linketic-cli}`、`static/{web,dashboard,admin}`、`db/{postgres,clickhouse}`、`product/{mail,legal,plans.json}`、`ops/{install.sh,linketicctl,upgrade,native,env.example}`、`README-站长必读.txt`、`manifest.json`。
   - 零源码、零 Go/Node/pnpm 依赖。
   - 三步安装：
     ```bash
     bash ops/install.sh --check
     bash ops/install.sh --plan
     sudo bash ops/install.sh --install
     sudo /opt/linketic/ops/linketicctl admin init --email admin@你的域名
     ```
2. **Docker 三种部署路线**（无面板 Linux / 宝塔 / 1Panel）：详见 `ops/docker/` 与 `docs/operator/deploy-*.md`。
   - 容器运行时自动设 `LINKETIC_DEPLOY_MODE=docker`；后台升级页会提示改用面板/Docker Compose 更新并禁用宿主机 `systemctl` 升级助手。

## 3. `linketic-cli` 单二进制运维工具

| 子命令 | 用途 |
|---|---|
| `version [--json]` | 输出版本、`stage`（动态派生 `"V"+Version`）、提交哈希、构建时间、期望 Schema 与部署模式 |
| `db-init` | 从空白库幂等初始化 PostgreSQL `001..015`（Schema v15）+ Goose 表 + ClickHouse `001_analytics.sql` / `002_analytics_status_geo.sql` + 基础域名/法律占位元数据（区分迁移角色与运行角色；非空库先校验项目/环境/区域/schema；绝不导入测试用户或演示订单） |
| `admin init` | 一次性创建首位 `super_admin`（交互隐藏回显或 `--password-stdin`/`--password-file`；拒绝二次初始化；记录 `audit_log`；不打印明文口令） |
| `admin recover` | 受审计恢复已有 `super_admin`（必填 `--reason`；默认撤销旧会话；记录 `audit_log`） |
| `render-site` | 根据 `.env` 域名无编译刷新三端 `runtime-config.js`、HTML canonical/OG/JSON-LD、法律页、`robots.txt`/`sitemap.xml`/`llms.txt`，支持多套域名重复切换并校验零 `localhost`/`.test`/旧站残留 |
| `release-gate` | 零源码/零 Node 等效发布门禁，分「工程可安装」「测试服可用」「允许生产开放」三栏判定，缺必需资产直接失败 |

## 4. `linketicctl` 日常运维入口

- 状态与诊断：`status`、`doctor`、`logs [svc] [--lines N] [--raw]`（默认脱敏）、`version`
- 服务控制：`start|stop|restart [svc|all]`、`config-check`、`reload`
- 管理员：`admin init|recover`
- 数据保护：`backup [--out DIR]`、`verify-backup <dir>`、`restore <dir> --confirm`
- 域名与门禁：`apply-domain`、`release-gate --mode installable|staging|production|all`
- 升级与回滚：`upgrade --package <tar.gz> [--sha256 HEX]`、`rollback <备份目录>`

## 5. 数据库凭证与升级脚本脱敏

- `ops/upgrade/linketic-upgrade.sh`、`ops/linketicctl` 严禁把完整含密码 `POSTGRES_DSN` 作为命令行参数传给 `psql`、`pg_dump`、`pg_restore`。
- 统一解析为 **`0600` 临时 `PGPASSFILE`** + `PGHOST`/`PGPORT`/`PGUSER`/`PGDATABASE` 环境变量（并在脚本退出或异常失败时立即清理临时文件）。
- 所有错误回显、步骤日志与状态文件统一脱敏 `postgres(ql)://user:pass@`、`redis://`、`password=`、`token=`、`secret=`。
- 运行 `node scripts/upgrade-drill.mjs` 可验证静态规则、8 个异常/回滚沙箱场景与第 9 个合成敏感标记零泄漏演练。

## 6. 版本单一源与发布构建

- 唯一版本输入：仓库根目录 `VERSION`（当前 `1.6.6`，数据库 Schema v15）。
- 打包命令：
  - Windows：`pwsh -File scripts/build-release.ps1 -IncludeStatic`
  - Linux/macOS：`bash scripts/build-release.sh --include-static`
- 脚本自动读取根目录 `VERSION` 与 Git Commit（缺失任一立即失败），自动扫描 `db/postgres/*.sql` 最高编号并与 `internal/platform/version/version.go` 的 `ExpectedSchema` 核对一致，同时通过 `-ldflags` 注入 4 个 Go 服务与 `linketic-cli`。

## 7. 本地开发常用命令

```powershell
pnpm run doctor          # 检查目录、工具链与本地依赖容器健康
pnpm infra:up            # 拉起本地隔离依赖容器
pnpm db:migrate          # 迁移 linketic_dev/test + ClickHouse
pnpm db:seed             # 仅 development/test 写入合成测试数据
pnpm dev                 # 启动全部 Go 服务与三端开发服务器
pnpm lint && pnpm typecheck && pnpm test
node scripts/upgrade-drill.mjs
```

## 8. 生产开放阻断项提醒

在满足以下条件前，严禁开启 `ALLOW_REAL_EMAIL`、`ALLOW_EXTERNAL_PUBLISH`、`ALLOW_PAID_CHECKOUT` 或设置 `PRODUCTION_APPROVED=true`：
- 全部适配器切换至真实服务（非 `fixture`/`mailpit`/`mock`/`fake`）
- `product/legal/*.md` 无 `{{...}}` 未签审占位符
- `product/plans.json` 已完成正式定价审批（`published_at` 或 `approved: true`）
- 正式品牌母版 Logo 已替换临时文字标
- 独立人员已完成空机安装、旧版升级与异机灾备恢复验证
