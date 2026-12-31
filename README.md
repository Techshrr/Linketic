# Linketic · 多租户链接与内容分发平台（当前版本 `v1.5.6`）

产品仅提供简体中文（`zh-CN`）。统一管理短网址与二维码、受控文件直链、轻量文本与阅后即焚、个人主页（Bio）、自定义域名、全景数据分析（3D 地球仪链路图、全球/中国区域热力图与访问状态）、品牌资产上传、真 SEO/GEO 动态直出、工单支持、个人数据自助导出与独立平台运营后台。

## 你现在要做什么？

| 我的情况 | 直接点这里 | 第一条关键信息 |
| --- | --- | --- |
| **第一次安装** | [快速安装指南](docs/operator/quickstart.md) · [选部署路线](docs/operator/01-overview-and-server.md) | 准备 `x86_64` Linux + 5 个核心子域名（使用内置 MinIO 直传另配 `s3.<主域>`），按 `v1.5.6` 与 `SHA256SUMS` 严格校验下载（**忽略 Source code**） |
| **已安装 Linketic（如 v1.5.5 / v1.5.4 / v1.5.3 / v1.5.2 / v1.5.1 / v1.5.0 / v1.4.0 / v1.3.3 / v1.3.2 / v1.3.1 / v1.3.0 / v1.2.7 / v1.2.6 / v1.2.5 / v1.2.4 / v1.2.3 / v1.2.2 / v1.2.1 / v1.2.0 / v1.1.9 / v1.1.8）** | [保留数据升级与回滚](docs/operator/12-upgrade-and-rollback.md) | 先核对运行版本并备份，`v1.5.5 / v1.5.4 / v1.5.3 / v1.5.2 / v1.5.1 / v1.5.0 / v1.4.0 / v1.3.3 / v1.3.2 → v1.5.6` 无新增数据库迁移（Schema 维持 `v15`，可保留数据直接平滑升级）；`v1.3.1 / v1.3.0 → v1.5.6` 自动幂等执行增量迁移 `015_refund_destination_and_idempotency.sql`（`v14 → v15`）；`v1.2.7 → v1.5.6` 自动按序执行 `014`–`015`（`v13 → v15`）；更早版本自动补齐 `009`–`015` 与 ClickHouse `002`，**严禁重跑初装或清卷** |
| **仓库转私有（Private）前过渡** | [转私有前准备与首次过渡指南](docs/operator/12-upgrade-and-rollback.md) | **转私有前必须提前离线留存当前可回滚版本与 `v1.5.6` 的全套 5 份资产与 `SHA256SUMS`**；从旧版过渡时**避免要求旧脚本先校验新版包**，应按「站长本机验包 → 服务器 `verify_one` → 隔离目录提取已校验的新版运维工具 → **先备份旧脚本**再覆盖安装 → 用新版脚本执行 `verify-release-files` / `upgrade-local` / `linketicctl upgrade`」执行；纯离线模式须明确输入高于当前版本的目标版本号，降级走独立回滚 |
| **已经装好** | [配置与首次接管](docs/operator/05-config-and-admin-takeover.md) · [运营后台管理](docs/operator/06-admin-operations.md) | 先运行 `admin init` 创建首位超管，再登录 `https://admin.example.com` 检查状态 |

---

## 四种独立部署路线（任选其一，互不冲突）

| 已有服务器环境 | 独立图文教程 | 公网入口与证书 | 后续更新方式 | 当前验证状态 |
| --- | --- | --- | --- | --- |
| **宝塔面板** | [宝塔 + Docker 教程](docs/operator/deploy-baota-docker.md) | 保留现有 Nginx 与 SSL，仅绑 `127.0.0.1` | 宝塔 → Docker → 容器编排 | 编排与反代模板已校验（待真机宝塔面板复验） |
| **1Panel 面板** | [1Panel + Docker 教程](docs/operator/deploy-1panel-docker.md) | 保留 OpenResty，仅网关接入 `1panel-network` | 1Panel → 容器 → 编排 | 编排与反代模板已校验（待真机 1Panel 面板复验） |
| **无面板 Linux（Docker）** | [Linux + Docker Compose 教程](docs/operator/deploy-linux-docker.md) | 可选自带 Caddy HTTPS 网关或复用已有网关 | `bash ./docker-ctl.sh upgrade` | 见 `v1.1.4` Release 隔离实测证据 |
| **无面板 Linux（原生）** | [Linux 原生 systemd 教程](docs/operator/deploy-linux-native.md) | 自动/保留 Caddy On-Demand TLS | `sudo /opt/linketic/ops/linketicctl upgrade` | 支持新装与 `v1.1.3+` 原生升级路径 |

---

## 界面预览（脱敏合成数据）

| 官网首页 | 用户控制台登录 | 平台运营工作台 |
| --- | --- | --- |
| ![官网首页](docs/assets/previews/www-home-1440-light.png) | ![控制台登录](docs/assets/previews/app-login-1440-light.png) | ![运营工作台](docs/assets/previews/admin-overview-1440-light.png) |

---

## 系统要求

- **架构与系统**：`linux/amd64`（`x86_64`），推荐 Debian 12 / 13 或 Ubuntu 22.04 / 24.04 LTS（暂不提供 ARM64 官方预编译包）。
- **起步规格**：2 核 / 4 GB 内存 / 40 GB SSD（可用 ≥ 15 GB），需启用 NTP 时间同步（推荐 4 核 / 8 GB）。
- **依赖环境**：Docker 路线需 Docker Engine 24+ 与 Compose v2；原生路线需 `systemd`、PostgreSQL 16、Redis 7、ClickHouse 24.12 及 S3/R2/MinIO 私有桶。
- **公网端口**：仅开放 `80/443` 与 SSH 管理端口；数据库、`18080–18084` 等内部端口均严禁暴露公网。

## 版本下载（`v1.5.6`）

请在官方 Release 页面下载固定版本 `v1.5.6` 的正式发行包并核对 `SHA256SUMS`（**勿下载 GitHub 自动生成的 `Source code (zip/tar.gz)` 用于生产部署**；若仅下载部分资产，请使用 [03 · 下载、验包与上传](docs/operator/03-download-verify-upload.md) 中的严格单条匹配校验命令，或先按过渡顺序提取新版运维脚本后运行 `bash ./docker-ctl.sh verify-release-files --version 1.5.6 --dir /opt/linketic-docker`）：

- `linketic-v1.5.6-linux-amd64.tar.gz`（原生安装/升级包）
- `linketic-v1.5.6-docker-bundle.tar.gz`（Docker 三路线编排与反代模板包，扁平解压直接得 `bt/`、`linux/`、`1panel/`，含 `s3.conf` 与动态 SEO/GEO `www.conf` 模板）
- `linketic-v1.5.6-docker-images-amd64.tar.gz`（Docker 预编译应用镜像归档，内置零 CRLF 门禁）
- `Linketic-v1.5.6-operator-manual-zh.html`（稳定 ASCII 资产名，零外链、可搜索、一键复制、手机自适应单文件离线手册；下载全部资产后可直接执行 `sha256sum -c SHA256SUMS` 严格校验）
- `SHA256SUMS`（官方 SHA-256 校验清单）

## 快速安装

- **原生路线**：
  ```bash
  sudo bash ops/install.sh --check && sudo bash ops/install.sh --plan && sudo bash ops/install.sh --install
  sudo /opt/linketic/ops/linketicctl admin init
  ```
  > 升级与权限边界说明：原生 systemd 服务默认保持 `UPGRADE_HELPER_CMD=` 留空且 `UPGRADE_ALLOW_LIVE_EXEC=false`（不改 `root`、不关 `ProtectSystem=strict`、不授通用 `sudo`），运营后台仅开放查新、下载验包预检与流程模拟，真实升级与回滚由站长通过 SSH 执行：
  > `sudo /opt/linketic/ops/linketicctl upgrade --package /opt/linketic-pkg/linketic-v1.5.6-linux-amd64.tar.gz --checksum-file /opt/linketic-pkg/SHA256SUMS --expected-version 1.5.6 --expected-arch linux/amd64`
- **Docker 路线（无面板 Linux）**：
  ```bash
  docker load -i linketic-v1.5.6-docker-images-amd64.tar.gz
  cd linux && bash ./docker-ctl.sh init-env --domain example.com && bash ./docker-ctl.sh check
  USE_GATEWAY=1 bash ./docker-ctl.sh up && bash ./docker-ctl.sh admin-init
  ```
  > 提示：`init-env` 会自动写入 `S3_PUBLIC_HOST=s3.<主域>` 与 `S3_PUBLIC_ENDPOINT=https://s3.<主域>`，使用内置 MinIO 文件上传时请确保 DNS 与反向代理已绑定 `s3.<主域>`。离线或私库过渡升级时，须先明确选定高于当前运行版本的目标版本号（降级走独立 `rollback`），并按「本机验包 → 服务器 `verify_one` → 隔离目录提取新版 `docker-ctl.sh` → 先备份旧脚本再覆盖安装 → 运行新版 `upgrade-local`」操作：`bash ./docker-ctl.sh verify-release-files --version 1.5.6 --dir /opt/linketic-docker` 与 `bash ./docker-ctl.sh upgrade-local --version 1.5.6 --dir /opt/linketic-docker`。

## 第三方服务与安全默认

**所有高风险外部动作默认安全关闭**（`ALLOW_REAL_EMAIL=false`、`ALLOW_EXTERNAL_PUBLISH=false`、`ALLOW_PAID_CHECKOUT=false`、`UPGRADE_ALLOW_LIVE_EXEC=false`）。

- **已实现（待真实凭证联调）**：Google 登录、Google One Tap、GitHub 登录、SMTP、AWS SES（含 `/callbacks/ses` SNS 验签）、Cloudflare R2、S3 兼容存储、Cloudflare for SaaS 自定义域名、Caddy On-Demand TLS、Google Web Risk、ClamAV/HTTP 文件扫描、人机验证（内置图形验证码可用，Turnstile 预留）、Stripe 支付（含 `/callbacks/stripe` 验签）、**支付宝 RSA2 电脑网站支付（含 `/callbacks/alipay` 验签）**、**微信支付 v3 Native 扫码（含 `/callbacks/wechat` AEAD 解密验签）**。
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
