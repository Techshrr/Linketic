# Linketic

用一个链接分享网址、文件、文本和个人主页。团队可以统一管理自定义域名、访问权限和统计数据。产品仅提供简体中文（`zh-CN`）。

**当前目标版本 [v1.6.7](https://github.com/Techshrr/Linketic/releases/tag/v1.6.7)**（私有仓库请先登录有权限的 GitHub 账号）　·　[首次安装](docs/operator/quickstart.md)　·　[保留数据升级](docs/operator/12-upgrade-and-rollback.md)　·　[故障排查](docs/operator/troubleshooting.md)

> [!IMPORTANT]
> 已经有数据？先[备份并验证恢复](docs/operator/11-backup-restore-migration.md)，再按[升级与回滚](docs/operator/12-upgrade-and-rollback.md)操作。严禁重跑全新安装或删除数据卷。

## 第一次安装

1. [核对服务器](docs/operator/01-overview-and-server.md)和[域名、端口](docs/operator/02-domains-and-ports.md)。当前安装包面向 `linux/amd64`（`x86_64`）。
2. 登录有权限的 GitHub 账号，从上方 `v1.6.7` Release 页面下载对应附件。按[下载、验包与上传](docs/operator/03-download-verify-upload.md)严格核验 `SHA256SUMS` 并上传服务器后，再执行安装命令。
3. 从下方选一条独立路线完成部署。随后[首次接管管理员账号](docs/operator/05-config-and-admin-takeover.md)，逐项完成[上线检查](docs/operator/go-live-checklist.md)。

### 选择部署路线（任选其一，互不冲突）

- **宝塔面板 + Docker**：[宝塔部署教程](docs/operator/deploy-baota-docker.md) — 保留现有 Nginx 与 SSL，仅绑 `127.0.0.1`（编排与反代模板已校验，待真机宝塔面板复验）。
- **1Panel + Docker**：[1Panel 部署教程](docs/operator/deploy-1panel-docker.md) — 保留 OpenResty，仅网关接入 `1panel-network`（编排与反代模板已校验，待真机 1Panel 面板复验）。
- **无面板 Linux + Docker Compose**：[Docker Compose 部署教程](docs/operator/deploy-linux-docker.md) — 可选自带 Caddy HTTPS 网关或复用已有网关；日常通过 `bash ./docker-ctl.sh` 运维。
- **无面板 Linux 原生 + systemd**：[原生 systemd 部署教程](docs/operator/deploy-linux-native.md) — 自动/保留 Caddy On-Demand TLS；日常通过 `sudo /opt/linketic/ops/linketicctl` 运维。

<details>
<summary>下载哪些文件？（私有仓库下载、严格验包与离线留存，忽略 Source code）</summary>

所有路线都要下载同一版本的 <code>SHA256SUMS</code>。GitHub 自动生成的 <code>Source code (zip/tar.gz)</code> 是源码归档，无法用作安装包。

- Docker 三路线同时下载 <code>linketic-v1.6.7-docker-bundle.tar.gz</code> 和 <code>linketic-v1.6.7-docker-images-amd64.tar.gz</code>。
- 原生部署下载 <code>linketic-v1.6.7-linux-amd64.tar.gz</code>。
- 离线查阅手册另存 <code>Linketic-v1.6.7-operator-manual-zh.html</code>（零外链、目录导航、全文搜索、一键复制、窄屏自适应）。

建议提前在受控离线介质分目录留存「当前可回滚版本」与「目标版本 <code>v1.6.7</code>」的全套正式附件与 <code>SHA256SUMS</code>。校验失败严禁解压或执行；从旧版过渡时，先在本机验包、服务器 <code>verify_one</code> 复核并隔离提取新版运维脚本（先备份旧脚本），再用新版脚本升级。

</details>

## 已有数据升级与回滚

- `v1.6.6 → v1.6.7`（及 `v1.6.0–v1.6.6 → v1.6.7`）**无新增数据库迁移**（PostgreSQL Schema 维持 `v15`），零新增依赖，可保留数据平滑升级；`v1.6.7` 复核补修边缘 UTM 五字段注入与旧缓存定向失效、Webhook 七类业务事件独立异步投递闭环（`ENABLE_WEBHOOKS` 默认关闭、防积压防重开群发、每端点独立重试退避）、UTM 五字段完整配置/回填及路由预览与备用目标 URL 审核闭环、UTM 与 Webhook 游标分页及「已加载」计数文案，并完整保留 `v1.6.6` 全系统 116 项缺陷修复、`v1.6.5` 无锁满血自适应及 `v1.6.4` 稳定性修复。
- 完整历史版本迁移对照（`v1.1.3`–`v1.6.6` → `v1.6.7`）、仓库转私有过渡步骤、纯离线目标版本号规则、首次预检磁盘挂载根保护及离线回滚要求，已全部收拢至[升级与回滚](docs/operator/12-upgrade-and-rollback.md)。
- 离线或私有仓库下载的详细步骤与 `verify_one` 单条严格校验命令见[下载、验包与上传](docs/operator/03-download-verify-upload.md)。
- **升级自 `v1.6.0` 提示**：`v1.6.1` 已根治 Google One Tap 关闭自锁并会自动清理残留旧版 `dismiss` 冷却 Cookie；若浏览器仍保留旧版 `v1.6.0` 写入的冷却 Cookie，清一次站点 Cookie 或打开无痕窗口即可立即看到登录/注册/刷新弹窗。

<details>
<summary>快速安装命令预览（完成验包后执行）</summary>

- **原生路线**：
  ```bash
  sudo bash ops/install.sh --check && sudo bash ops/install.sh --plan && sudo bash ops/install.sh --install
  sudo /opt/linketic/ops/linketicctl admin init
  ```
  原生 systemd 服务默认保持 `UPGRADE_HELPER_CMD=` 留空且 `UPGRADE_ALLOW_LIVE_EXEC=false`，真实升级与回滚由站长通过 SSH 执行 `linketicctl upgrade` / `rollback`。

- **Docker 路线（无面板 Linux）**：
  ```bash
  docker load -i linketic-v1.6.7-docker-images-amd64.tar.gz
  cd linux && bash ./docker-ctl.sh init-env --domain example.com && bash ./docker-ctl.sh check
  USE_GATEWAY=1 bash ./docker-ctl.sh up && bash ./docker-ctl.sh admin-init
  ```
  使用内置 MinIO 文件直传时，请为 `init-env` 自动写入的 `s3.<主域>` 配好 DNS 与 HTTPS 反代。

</details>

## 已经在使用

- **站长**：[后台操作（含站点外观、认证页右侧展示区、One Tap 分页与注册双开关）](docs/operator/06-admin-operations.md) · [第三方服务](docs/operator/08-third-party-integrations.md) · [常用命令](docs/operator/cheatsheet.md)
- **使用者**：[控制台使用指南（含明暗主题偏好）](docs/operator/07-user-guide.md)
- **开发者**：[接口契约](contracts/openapi.yaml) · [开发进度](PROGRESS.md) · [运行时配置矩阵](docs/runtime-config-matrix.md)

### 认证页右侧展示区后台配置指引

- **配置路径**：运营后台 → 站点设置 → 站点外观（`/settings/appearance`），复用 `appearance` JSONB 配置（零数据库迁移，即时生效，需 `super_admin` 权限保存）。
- **可配置项**：支持启用/关闭右侧展示区，以及自定义顶部徽标、主标题、副描述、示例短链域名/路径和最多 3 条保障卖点。
- **默认值与单栏回退**：留空字段自动回落系统默认中文文案与当前站点 `short_host`；关闭右侧展示区后，登录、注册、找回与验证页自动切换为单栏居中布局。

---

## 界面预览（脱敏合成数据）

| 官网首页 | 用户控制台登录 | 平台运营工作台 |
| --- | --- | --- |
| ![官网首页](docs/assets/previews/www-home-1440-light.png) | ![控制台登录](docs/assets/previews/app-login-1440-light.png) | ![运营工作台](docs/assets/previews/admin-overview-1440-light.png) |

## 系统要求

- **架构与系统**：`linux/amd64`（`x86_64`），推荐 Debian 12 / 13 或 Ubuntu 22.04 / 24.04 LTS（暂不提供 ARM64 官方预编译包）。
- **起步规格**：2 核 / 4 GB 内存 / 40 GB SSD（可用 ≥ 15 GB），需启用 NTP 时间同步（推荐 4 核 / 8 GB）。
- **依赖环境**：Docker 路线需 Docker Engine 24+ 与 Compose v2；原生路线需 `systemd`、PostgreSQL 16、Redis 7、ClickHouse 24.12 及 S3/R2/MinIO 私有桶。
- **公网端口**：仅开放 `80/443` 与 SSH 管理端口；数据库、`18080–18084` 等内部端口均严禁暴露公网。

## 第三方服务与安全默认

**所有高风险外部动作默认安全关闭**（`ALLOW_REAL_EMAIL=false`、`ALLOW_EXTERNAL_PUBLISH=false`、`ALLOW_PAID_CHECKOUT=false`、`UPGRADE_ALLOW_LIVE_EXEC=false`）。

- **已实现（待真实凭证联调）**：Google 登录、Google One Tap（支持分页面配置与退出/接力短时抑制）、GitHub 登录、SMTP、AWS SES（含 `/callbacks/ses` SNS 验签）、Cloudflare R2、S3 兼容存储、Cloudflare for SaaS 自定义域名、Caddy On-Demand TLS、Google Web Risk、ClamAV/HTTP 文件扫描、人机验证（内置图形验证码可用，Turnstile 预留）、Stripe 支付（含 `/callbacks/stripe` 验签）、**支付宝 RSA2 电脑网站支付（含 `/callbacks/alipay` 验签）**、**微信支付 v3 Native 扫码（含 `/callbacks/wechat` AEAD 解密验签）**。
- **尚未实现**：支付宝/微信支付自动退款接口尚未接入，目前仍需在对应商户后台处理退款。

逐项接入步骤详见 [08 · 真实第三方服务接入](docs/operator/08-third-party-integrations.md) 与 [运行时配置矩阵](docs/runtime-config-matrix.md)。

## 完整站长手册导航

- [快速安装指南](docs/operator/quickstart.md) · [日常运维速查表](docs/operator/cheatsheet.md) · [生产环境配置填写表](docs/operator/config-worksheet.md) · [上线验收三栏清单](docs/operator/go-live-checklist.md) · [常见问题排查（18 项）](docs/operator/troubleshooting.md)
- 十二章：[01 认识系统与选服务器](docs/operator/01-overview-and-server.md) · [02 域名与端口](docs/operator/02-domains-and-ports.md) · [03 下载验包](docs/operator/03-download-verify-upload.md) · [04 全新安装](docs/operator/04-fresh-install.md) · [05 配置与首次接管](docs/operator/05-config-and-admin-takeover.md) · [06 运营后台](docs/operator/06-admin-operations.md) · [07 用户使用](docs/operator/07-user-guide.md) · [08 第三方接入](docs/operator/08-third-party-integrations.md) · [09 验收与开放](docs/operator/09-acceptance-and-go-live.md) · [10 日常维护](docs/operator/10-maintenance-and-cheatsheet.md) · [11 备份恢复迁机](docs/operator/11-backup-restore-migration.md) · [12 升级与回滚](docs/operator/12-upgrade-and-rollback.md)
- 离线打包命令：`node scripts/build-operator-manual.mjs`（输出到 `dist/manual/`）

## 许可与使用说明

[软件权利说明](LICENSE) · [版权与来源](COPYRIGHT) · [随附声明](NOTICE) · [第三方清单](THIRD-PARTY-NOTICES.md) · [名称与标识](TRADEMARK-POLICY.md) · [商业使用范围](COMMERCIAL-LICENSE.md)

开发者请参阅[源码留存与发行复核](docs/rights-workflow.md)。私有保全档案不得放入本仓库、公开 CI 日志或发布附件。

本仓库**未附带已授权的开放源码许可证**。仓库可见性不代表授予开源再分发或商业使用许可，未经所有者明确书面授权不得擅自修改许可条款或对外再分发。

---

## 开发者索引（保留原有规范与历史资料）

> 以下内容面向工程开发、审计与历史追溯，站长部署无需操作。

- **本地开发与验收入口**：`pnpm run doctor` → `pnpm infra:up` → `pnpm db:migrate` → `pnpm db:seed` → `pnpm dev`
- **常用校验命令**：`pnpm lint` / `pnpm typecheck` / `pnpm test` / `pnpm build` / `node tests/contract/route_parity_check.mjs` / `node scripts/upgrade-drill.mjs` / `node scripts/dr-drill.mjs` / `node scripts/rollback-drill.mjs` / `node scripts/release-gate.mjs --env-file ops/env.example`
- **运行时配置矩阵**：[docs/runtime-config-matrix.md](docs/runtime-config-matrix.md)
- **全量范围与持续进度（仅开发/验收，不入发行包）**：[qa/scope/README.md](qa/scope/README.md) · [qa/scope/progress.json](qa/scope/progress.json)
- **邮件模板对照表（49 套）**：[qa/audit/mail-template-matrix.md](qa/audit/mail-template-matrix.md)
- **历史交付与规范**：[AGENTS.md](AGENTS.md) · [PROGRESS.md](PROGRESS.md) · [contracts/openapi.yaml](contracts/openapi.yaml) · [contracts/operations.csv](contracts/operations.csv) · [db/catalog.md](db/catalog.md) · [product/plans.json](product/plans.json) · [product/legal/README.md](product/legal/README.md) · [ops/env.example](ops/env.example) · [qa/VERIFICATION.md](qa/VERIFICATION.md) · [qa/acceptance.csv](qa/acceptance.csv) · `archive/`（历史备份不参与执行）

### 正式规范文档索引（`docs/01–26`）

| 编号 | 文件 | 编号 | 文件 |
| --- | --- | --- | --- |
| 01 | [立项书与产品边界](docs/01-charter.md) | 14 | [自定义域名与区域部署](docs/14-domains.md) |
| 02 | [开发任务与放行标准](docs/02-delivery.md) | 15 | [网关、访问策略与内容安全](docs/15-edge.md) |
| 03 | [技术选型与工程结构](docs/03-architecture.md) | 16 | [HTTP 契约与开发者接口](docs/16-api.md) |
| 04 | [交互、视觉、组件与图标](docs/04-design.md) | 17 | [存储关系、事务与清理](docs/17-data.md) |
| 05 | [官网、增长入口与访客页面](docs/05-website.md) | 18 | [套餐、用量、结账与退款](docs/18-billing.md) |
| 06 | [用户控制台页面与状态](docs/06-dashboard.md) | 19 | [事务邮件与通知中心](docs/19-messaging.md) |
| 07 | [注册、登录、第三方身份与恢复](docs/07-identity.md) | 20 | [平台运营后台与处置流程](docs/20-admin.md) |
| 08 | [多租户、权限与数据隔离](docs/08-workspaces.md) | 21 | [法律、隐私与数据生命周期](docs/21-privacy.md) |
| 09 | [统一资源、短网址和二维码](docs/09-links.md) | 22 | [分环境部署、监控和灾备](docs/22-operations.md) |
| 10 | [文件、图床与直链](docs/10-files.md) | 23 | [工程质量与持续集成](docs/23-ci.md) |
| 11 | [文本、代码与单次分享](docs/11-text.md) | 24 | [验收策略和证据](docs/24-acceptance.md) |
| 12 | [个人主页编辑器与发布](docs/12-bio.md) | 25 | [上线前决策与放行清单](docs/25-release.md) |
| 13 | [事件管道、报表与隐私](docs/13-analytics.md) | 26 | [后续功能与原立项范围对照](docs/26-roadmap.md) |

### 法律草稿待填字段（`qa/validate.py` 校验源）

适用版本定稿前应按地区确认，禁止直接发布模板。下表仅列变量名称，具体上下文在对应中文文本中。

| 文本 | 待确认参数 |
| --- | --- |
| [abuse](product/legal/abuse.md) | abuse_contact、abuse_url、appeal_url、effective_date、operator、regional_notice、version |
| [aup](product/legal/aup.md) | abuse_url、appeal_url、effective_date、limits_url、operator、version |
| [billing](product/legal/billing.md) | billing_contact、downgrade_terms、effective_date、operator、pricing_url、refund_rules、refund_window、version |
| [cookies](product/legal/cookies.md) | cookie_inventory、effective_date、operator、preferences_url、privacy_contact、version |
| [dpa](product/legal/dpa.md) | audit_terms、contract_reference、customer、effective_date、incident_terms、operator、processing_schedule、vendor_register、version |
| [privacy](product/legal/privacy.md) | address、children_terms、effective_date、operator、privacy_contact、purpose_basis_table、rights_process、vendor_register、version |
| [retention](product/legal/retention.md) | effective_date、operator、privacy_contact、privacy_url、retention_table、version |
| [sla](product/legal/sla.md) | contract_reference、credit_rules、customer、effective_date、measurement_rules、operator、service_scope、service_targets、version |
| [terms](product/legal/terms.md) | address、effective_date、eligibility、jurisdiction_terms、operator、support、version |
