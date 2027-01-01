# 05 · 配置参考与首次接管

> **适用版本**：Linketic v1.6.4\
> **前提条件**：已完成全新安装并生成 `.env`  
> **操作账号**：Linux `root`/`sudo`（环境变量与 `admin init`）+ 超级管理员（运营后台）  
> **目标机器**：目标 Linux 服务器 + 浏览器运营后台  
> **是否停机**：修改 `.env` 需重启对应服务（约 5–10 秒）；后台标注“即时生效”的设置无需重启  
> **是否产生外部写入**：否（除非显式开启外部总开关）  
> **预计耗时**：15–20 分钟

---

## 1. 三大核心主密钥：生成、备份与丢失后果

| 变量名 | 格式要求 | 用途 | 丢失或误换的后果 |
| --- | --- | --- | --- |
| `SESSION_SECRET` | ≥ 32 字符随机字符串 | 签名并保护用户/员工会话 | 已有登录会话全部失效，需重新登录（数据不丢） |
| `FIELD_ENCRYPTION_KEY` | **严格 32 字节**（标准 Base64 或 64 位 hex） | **AES-256-GCM 主密钥**：加密 `system_settings` 中的第三方 API 密钥、用户 MFA 种子、隐私导出包等 | **灾难性！** 数据库内所有已加密的第三方密钥、MFA 绑定、加密导出文件将**永久无法解密**！**务必离线多份加密备份，切勿随意更换！** |
| `ANALYTICS_DAILY_KEY` | ≥ 32 字符随机字符串 | 计算访客日级隐私哈希（防追踪原 IP） | 当天/后续统计 UV 去重口径重置，不影响业务数据 |

生成随机密钥示例（仅用于首次全新安装，**已有生产实例严禁重新生成覆盖！**）：

```bash
openssl rand -base64 32   # 分别用于 SESSION_SECRET、FIELD_ENCRYPTION_KEY、ANALYTICS_DAILY_KEY
```

---

## 2. 完整运行时环境变量参考（与 `ops/env.example` / `config.Validate` 对齐）

> **优先级铁律**：环境变量中的安全总开关（如 `ALLOW_REAL_EMAIL=false`、`ALLOW_PAID_CHECKOUT=false`、`ALLOW_EXTERNAL_PUBLISH=false`、`UPGRADE_ALLOW_LIVE_EXEC=false`）**永远高于数据库后台设置**。总开关关闭时，即使超级管理员在后台填写了密钥并勾选启用，系统仍会安全拦截（zero external call）。

### A. 基础运行、区域与域名入口

| 中文名 | 键名 | 格式 / 示例 | 必填/默认 | 生效方式 | 备注 |
| --- | --- | --- | --- | --- | --- |
| 运行环境 | `APP_ENV` | `production` / `staging` / `development` / `test` | 生产必为 `production` | 重启生效 | `production` 禁一切 `fixture`/`mailpit`、禁 `DEV_SECRETS_PATH`、强验 HTTPS 与密钥长度 |
| 部署区域 | `REGION` | `global` / `cn` | 默认 `global` | 重启生效 | 单实例单区隔离，不支持自动跨区读写 |
| 部署形态 | `LINKETIC_DEPLOY_MODE` | `docker` / `native` | 自动识别 `/.dockerenv` | 重启生效 | v1.1.4 新增；`docker` 模式下后台在线升级禁调 `systemctl` |
| 品牌名称 | `BRAND_NAME` | `Linketic` | 默认 `Linketic` | DB 优先/即时 | 后台“基础与品牌”可覆写 |
| 官网地址 | `WEB_ORIGIN` | `https://www.example.com` | 生产必填 HTTPS | 重启+`render-site` | 无末尾斜杠 |
| 控制台地址 | `APP_ORIGIN` | `https://app.example.com` | 生产必填 HTTPS | 重启+`render-site` | 影响邮件链接与 OAuth 来源 |
| 后台地址 | `STAFF_ORIGIN` | `https://admin.example.com` | 生产必填 HTTPS | 重启+`render-site` | 必须与客户域分离 |
| 短链主机 | `SHORT_HOST` | `s.example.com` | 必填（env-only） | 重启生效 | 不带协议头 |
| 文件主机 | `FILE_HOST` | `f.example.com` | 必填（env-only） | 重启生效 | 不带协议头 |
| 自定义域 CNAME | `SAAS_TARGET` | `origin.example.com` | 按需（env-only） | 重启生效 | 客户域名解析目标 |
| 错误说明基址 | `ERROR_BASE_URL` | `https://www.example.com/help` | 可选 | 重启生效 | 错误文档前缀 |
| 可信反代网段 | `TRUSTED_PROXY_CIDRS` | `127.0.0.1/32,172.18.0.0/16` | 推荐必填（env-only） | 重启生效 | 用于提取真实客户端 IP |
| 安全 Cookie | `COOKIE_SECURE` | `true` / `false` | 生产必为 `true` | 重启生效 | 启用后使用 `__Host-lk` 前缀 |

### B. 数据库、缓存、分析库与私有对象存储

| 中文名 | 键名 | 保密级别 | 生效方式 | 备注 |
| --- | --- | --- | --- | --- |
| **PostgreSQL 迁移连接** | `POSTGRES_MIGRATE_DSN` | **高密** | 仅安装/升级时 | 区分迁移角色与运行角色（可选，`ops/install.sh` 支持） |
| **PostgreSQL 运行角色** | `POSTGRES_RUNTIME_ROLE` | 普通 | 初始化时 | 低权限运行角色名，用于最小权限建表授权 |
| **PostgreSQL 连接** | `POSTGRES_DSN` | **高密** | 重启生效 | 正式环境建议使用运行角色；升级脚本自动解析为 `0600` 临时 `PGPASSFILE` |
| Redis 连接 | `REDIS_URL` | **高密** | 重启生效 | 例：`redis://:密码@127.0.0.1:6379/0` |
| ClickHouse 连接 | `CLICKHOUSE_DSN` | **高密** | 重启生效 | 例：`http://用户:密码@127.0.0.1:8123/linketic_analytics` |
| S3/R2 内网端点 | `S3_ENDPOINT` | 普通 | 重启生效 | 服务端读写端点（内置 MinIO 为 `http://minio:9000`）；DB 优先、env 兜底，DB 读失败拒绝静默回退 |
| S3 公网直传端点 | `S3_PUBLIC_ENDPOINT` | 普通 | 重启生效 | 浏览器 HTTPS 分片直传预签名端点（如 `https://s3.example.com`）；支持后台 `/settings/storage` 配置；空时按 `S3_PUBLIC_HOST` 派生 |
| S3 公网反代域名 | `S3_PUBLIC_HOST` | 普通 | 重启网关 | Docker 网关反代至 `minio:9000` 的独立域名（如 `s3.example.com`），透传 SigV4 `Host` 并处理精确 `APP_ORIGIN` CORS |
| 私有桶名称 | `S3_PRIVATE_BUCKET` | 普通 | 重启生效 | **严禁**设为公开可读桶 |
| S3 区域 | `S3_REGION` | 普通 | 重启生效 | Cloudflare R2 填 `auto` |
| S3 Access Key | `S3_ACCESS_KEY_ID` | **高密** | 重启生效 | 兼容 `S3_ACCESS_KEY` 别名 |
| S3 Secret Key | `S3_SECRET_ACCESS_KEY` | **高密** | 重启生效 | 兼容 `S3_SECRET_KEY` 别名 |

### C. 隐私自助导出（v1.1.4 新增）

| 中文名 | 键名 | 默认值 | 说明 |
| --- | --- | --- | --- |
| 启用自助导出 | `PRIVACY_EXPORT_ENABLED` | `true` | 关闭后禁止提交新导出申请 |
| 导出包有效期（小时） | `PRIVACY_EXPORT_TTL_HOURS` | `24` | 到期后自动清理加密 ZIP 并禁止下载 |
| 重复申请冷却（小时） | `PRIVACY_EXPORT_COOLDOWN_HOURS` | `24` | 失败任务不永久锁用户，允许重试 |
| 单包容量上限（字节） | `PRIVACY_EXPORT_MAX_BYTES` | `52428800`（50 MiB） | 范围 `64 KiB`–`500 MiB`；Docker 样例预设 `104857600`（100 MiB） |
| 最大自动/重试次数 | `PRIVACY_EXPORT_MAX_ATTEMPTS` | `3` | 范围 `1`–`10` |
| Worker 租约（秒） | `PRIVACY_EXPORT_LEASE_SECONDS` | `120` | 防止异常退出任务长期卡死 |
| 本地私有导出目录（可选） | `PRIVACY_EXPORT_STORE_DIR` | 空（默认用 S3/R2 私有桶） | 仅本地私有加密存储目录（AES-256-GCM） |

### D. 总开关与第三方适配器模式

| 模块 | 模式键 | 总开关（默认 `false`） | 密钥/关键键 | 后台路径 | 生效方式 |
| --- | --- | --- | --- | --- | --- |
| 邮件 | `MAIL_MODE`（`smtp`/`ses`/`disabled`） | `ALLOW_REAL_EMAIL` | `SMTP_*` / `SES_*` / `SNS_TOPIC_ARN_ALLOWLIST` / `SES_WEBHOOK_SECRET` | 系统设置 → 邮件服务 | 即时生效（Worker 热读取） |
| 身份登录 | `AUTH_MODE`（`oidc`/`live`） | — | `GOOGLE_*` / `ENABLE_GOOGLE_ONETAP`（后台支持 `home`/`login`/`register` 分页面开关）/ `GITHUB_*` | 系统设置 → 基础与品牌 | 即时生效（OAuth 按摘要缓存；注册实际生效值为后台 `allow_registration` 与功能开关 `public_registration` 叠加结果） |
| 站点外观 | —（数据库独立键 `appearance`） | — | `theme_default`（`system`/`light`/`dark`）、`allow_user_theme_switch`、`auth_stage`（认证页右侧展示区配置） | 系统设置 → 站点外观（`/settings/appearance`） | 即时生效（官网、认证页与控制台共用；运营后台保持独立，不影响自定义 Bio 与访客下载页） |
| 支付计费 | `BILLING_MODE`（`stripe`/`disabled`） | `ALLOW_PAID_CHECKOUT` | `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` / `STRIPE_PRICE_MAP_JSON` | 系统设置 → 支付渠道 | 即时生效 |
| 域名证书 | `DOMAIN_MODE`（`caddy`/`cloudflare`） | `ALLOW_EXTERNAL_PUBLISH` | `CLOUDFLARE_ZONE_ID` / `CLOUDFLARE_API_TOKEN` / `CADDY_ASK_ALLOWED_CIDRS` | 系统设置 → 域名与证书 | 提供商即时；Host/CIDR 仅 env |
| URL 威胁检测 | `THREAT_MODE`（`webrisk`/`disabled`） | — | `WEBRISK_API_KEY` / `WEBRISK_ENDPOINT_URL` | 系统设置 → 安全与风控 | 即时生效（fail-closed） |
| 文件扫描 | `FILESCAN_MODE`（`clamav`/`http`/`disabled`） | — | `CLAMAV_ADDR` / `FILESCAN_HTTP_URL` / `FILESCAN_HTTP_TOKEN` | 系统设置 → 安全与风控 | 即时生效（fail-closed） |
| 在线升级 | — | `UPGRADE_ALLOW_LIVE_EXEC`（默认 `false`） | `UPGRADE_HELPER_CMD`（默认留空） / `UPGRADE_DIR` | 系统设置 → 系统升级 | 非特权 systemd 服务受 `ProtectSystem=strict` 与 `NoNewPrivileges=true` 保护（不改 `root`、不关沙箱、不授通用 `sudo`）；默认后台仅开放查新、验包预检与流程模拟，真实升级与回滚请通过站长 SSH 执行 `linketicctl`；纯离线模式须明确输入高于当前版本的目标版本号，降级走独立回滚；Docker 模式禁执行 |
| 高级特性 | — | `ENABLE_SMART_ROUTING` / `ENABLE_WEBHOOKS` | — | 功能开关 | 注意：存储页部分字段当前仅存档未接入运行期，详见 [运行时配置矩阵](../runtime-config-matrix.md) |

---

## 3. 创建首位超级管理员与首次登录

### 步骤 1：在服务器受控创建首位 `super_admin`

1. **目标与当前画面**：刚安装完的空白库没有任何管理员账号，也**没有默认密码**。必须在本机通过 CLI 交互式创建。
2. **操作入口**：FinalShell 远端 Linux 终端（原生：`/opt/linketic`；Docker：Compose 项目目录）。
3. **替换值说明**：把 `admin-owner@example.com` 换为你自己的邮箱；密码会隐藏输入，不会回显在屏幕或日志中。
4. **独立可复制命令**：

原生部署：
```bash
sudo linketicctl admin init
```

Docker 部署：
```bash
bash ./docker-ctl.sh admin-init
```

   预期输出：提示输入邮箱、显示名与两次密码，完成后显示「首位超级管理员创建成功」（**绝不打印明文密码**）。预计耗时：15 秒。
5. **失败排查**：若提示“已存在超级管理员”，说明已初始化过，CLI 会拒绝二次初始化以防被覆盖。忘记密码时请执行受审计的恢复命令：
   - 原生：`sudo linketicctl admin recover`
   - Docker：`bash ./docker-ctl.sh admin-recover`

### 步骤 2：首次登录运营后台并添加协同员工

1. **目标与当前画面**：打开 `https://admin.example.com/login`，使用刚创建的邮箱与密码登录。
2. **操作入口**：浏览器 → `https://admin.example.com` → 左侧菜单「运维与安全」→「员工管理」。
3. **操作要点**：确认顶部角色显示「超级管理员」。日常审核/客服/财务建议另建对应岗位账号（`security` / `review` / `support` / `finance` / `ops`），遵循最小权限原则。
4. **权限不足排查**：若某岗位员工打开设置页提示 403，属于服务端权限隔离正常工作，需由 `super_admin` 调整或操作。

![运营工作台脱敏截图](../assets/previews/admin-overview-1440-light.png)
