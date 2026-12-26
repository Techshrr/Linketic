# Linketic · 多租户链接与内容分发平台（当前基线 v1.1.2）

**当前状态**：已完成 M0–M8、V4.5–V9.1、`v1.1.1` 复核整改加固（PR #4 已合入 `main`，数据库迁移版本 `7`），并发布 **`v1.1.2`** 预发布候选版（`ad8c0cc` / Tag `v1.1.2`）；当前在整改分支 `fix/v1.1.2-review-remediation` 完成复查验收单第 1–6 项修复、**40 套邮件模板闭环（38 自动触发 + 1 显式人工广播 + 1 未来功能/人工办理）**、全平台功能复核及 UI/UX 专项验收，已推送分支待 PR 独立复查与 CI 验收（暂不合并 `main`、不创建 Tag/Release、不部署服务器）。正式收款、第三方登录真实联调、法务审签发布与生产在线升级仍处于受控关闭状态，须人工配置凭证并完成放行清单后启用。

- **本地启动与验收入口**：`pnpm run doctor` → `pnpm infra:up` → `pnpm db:migrate` → `pnpm db:seed` → `pnpm dev`
- **常用校验**：`pnpm lint` / `pnpm typecheck` / `pnpm test` / `pnpm build` / `node tests/contract/route_parity_check.mjs` / `node scripts/upgrade-drill.mjs` / `node scripts/dr-drill.mjs` / `node scripts/rollback-drill.mjs` / `node scripts/release-gate.mjs --env-file ops/env.example`
- **运行时配置优先级**：详见 [docs/runtime-config-matrix.md](docs/runtime-config-matrix.md)
- **邮件模板对照表（40 套：38+1+1）**：详见 [qa/audit/mail-template-matrix.md](qa/audit/mail-template-matrix.md)

---

> 以下保留最初 1.0.1 规范包交付地图与历史索引，供追溯查阅。

**用途**　交给 Antigravity 从一个全新工作区实施项目。包内有可验证的接口、建库脚本和验收样例，应用服务、网页和真实第三方接入尚待开发。版本 1.0.1 是本次新系统的开发基线，历史评审编号独立。

产品仅提供简体中文（zh-CN）。官网、控制台、运营后台、访客页、表单校验、系统提示、通知邮件、帮助和法律中心统一使用简体中文。直接使用无语言前缀的路径，不做语言切换、浏览器语言跳转或翻译包。保留用户原文、品牌名、代码标识和 API 字段。地区、币种、时区和第三方登录独立配置。

本包完整替代 1.0，适用于尚未建库的新工程。若已经跑过旧版迁移，保留旧迁移并另写增量，禁止覆盖已应用的迁移或重建已有库。

## 第一次打开

1. 把 ZIP 解压到新的专用目录，例如 D:\Project\Linketic。打开包含 AGENTS.md 的那一层，避免与其他项目混放。不要在旧站或其他工程根目录直接覆盖解压。
2. 将 [ANTIGRAVITY-START.txt](ANTIGRAVITY-START.txt) 的全文复制给 Antigravity。它应读取 [AGENTS.md](AGENTS.md) 和 [PROGRESS.md](PROGRESS.md)，先核对工程目录，再从 M0 到 M1 跑通首条短链。阶段内可以继续自动推进。
3. 保留原 ZIP 作为未改动备份。archive 内的四份原始方案与评审仅供追溯。只把本包发给可信开发协作者。正式开发后衍生代码、密钥和测试数据不要覆盖原始备份。

## 交付地图

| 目录 | 使用方式 |
|---|---|
| docs | 26 份正式产品与工程规范，顺序见下表 |
| [contracts/openapi.yaml](contracts/openapi.yaml) | HTTP 数据模型唯一源。155 个操作覆盖首版与标注 V1.1 的扩展项 |
| [contracts/operations.csv](contracts/operations.csv) | 可按模块、权限、阶段、请求与响应筛选的接口索引。schemas 存放独立模型，examples 提供样例 |
| [db/catalog.md](db/catalog.md) | PostgreSQL 字段目录。postgres 按 001、002 迁移，clickhouse 单独初始化 |
| [product/plans.json](product/plans.json) | 套餐与定价草案。UI、账本、种子保持一致，发布需批准 |
| [product/ui/tokens.css](product/ui/tokens.css) 与 [icons.json](product/ui/icons.json) | 视觉起点与图标映射。须另行确认最终商标与品牌母版 |
| [product/mail/catalog.json](product/mail/catalog.json) | 37 类简体中文事务邮件、HTML 与纯文本布局。需接入业务事件与服务商 |
| [product/legal/README.md](product/legal/README.md) | 9 份简体中文草案。非正式法律文本，见下方待决字段 |
| [ops/env.example](ops/env.example) | 环境变量样例。按 M0 实现本地编排与脚本，禁真实生产密钥 |
| [qa/VERIFICATION.md](qa/VERIFICATION.md) | 已完成的规范校验与复现方式 |
| [qa/acceptance.csv](qa/acceptance.csv) | 68 项待执行验收清单。开发后填写结果与证据 |
| SHA256SUMS.txt | 交付时逐文件校验值，解压后验证使用，开发修改后不再匹配 |

## 正式规范索引

| 编号 | 文件 |
|---|---|
| 01 | [立项书与产品边界](docs/01-charter.md) |
| 02 | [开发任务与放行标准](docs/02-delivery.md) |
| 03 | [技术选型与工程结构](docs/03-architecture.md) |
| 04 | [交互、视觉、组件与图标](docs/04-design.md) |
| 05 | [官网、增长入口与访客页面](docs/05-website.md) |
| 06 | [用户控制台页面与状态](docs/06-dashboard.md) |
| 07 | [注册、登录、第三方身份与恢复](docs/07-identity.md) |
| 08 | [多租户、权限与数据隔离](docs/08-workspaces.md) |
| 09 | [统一资源、短网址和二维码](docs/09-links.md) |
| 10 | [文件、图床与直链](docs/10-files.md) |
| 11 | [文本、代码与单次分享](docs/11-text.md) |
| 12 | [个人主页编辑器与发布](docs/12-bio.md) |
| 13 | [事件管道、报表与隐私](docs/13-analytics.md) |
| 14 | [自定义域名与区域部署](docs/14-domains.md) |
| 15 | [网关、访问策略与内容安全](docs/15-edge.md) |
| 16 | [HTTP 契约与开发者接口](docs/16-api.md) |
| 17 | [存储关系、事务与清理](docs/17-data.md) |
| 18 | [套餐、用量、结账与退款](docs/18-billing.md) |
| 19 | [事务邮件与通知中心](docs/19-messaging.md) |
| 20 | [平台运营后台与处置流程](docs/20-admin.md) |
| 21 | [法律、隐私与数据生命周期](docs/21-privacy.md) |
| 22 | [分环境部署、监控和灾备](docs/22-operations.md) |
| 23 | [工程质量与持续集成](docs/23-ci.md) |
| 24 | [验收策略和证据](docs/24-acceptance.md) |
| 25 | [上线前决策与放行清单](docs/25-release.md) |
| 26 | [后续功能与原立项范围对照](docs/26-roadmap.md) |

## 重要默认决策

- 暂定 Linketic 为产品名，GoJet 是短域角色。全新数据库，零历史依赖。旧地址不能安全识别时，先用全新主机名，避免把旧短链重新指向他人。
- 先做 Global，本地模拟外部服务。CN 为独立区域方案。邮箱密码、Google、GitHub 和 One Tap 纳入 V1；免密链接和 Passkey 后置。个人主页首批两主题，后续扩至八套。
- 首页先匿名本地试用，确认身份和发布意图才分发。账号、运营、访客域分开。扫描、撤权、数据隔离和账单准确优先。
- 原方案存在冲突的高风险功能已明确调整，见 26。支付、真实发信、区域开放、自定义域与生产发布需要独立验收。本包不含生产授权、真实账号或密钥。

## 法律草稿待填字段

适用版本定稿前应按地区确认，禁止直接发布模板。下表仅列变量名称，具体上下文在对应中文文本中。

| 文本 | 待确认参数 |
|---|---|
| [abuse](product/legal/abuse.md) | abuse_contact、abuse_url、appeal_url、effective_date、operator、regional_notice、version |
| [aup](product/legal/aup.md) | abuse_url、appeal_url、effective_date、limits_url、operator、version |
| [billing](product/legal/billing.md) | billing_contact、downgrade_terms、effective_date、operator、pricing_url、refund_rules、version |
| [cookies](product/legal/cookies.md) | cookie_inventory、effective_date、operator、preferences_url、privacy_contact、version |
| [dpa](product/legal/dpa.md) | audit_terms、contract_reference、customer、effective_date、incident_terms、operator、processing_schedule、vendor_register、version |
| [privacy](product/legal/privacy.md) | address、children_terms、effective_date、operator、privacy_contact、purpose_basis_table、rights_process、vendor_register、version |
| [retention](product/legal/retention.md) | effective_date、operator、privacy_contact、privacy_url、retention_table、version |
| [sla](product/legal/sla.md) | contract_reference、credit_rules、customer、effective_date、measurement_rules、operator、service_scope、service_targets、version |
| [terms](product/legal/terms.md) | address、effective_date、eligibility、jurisdiction_terms、operator、support、version |
