# Linketic v1.1.7 · 生产环境配置填写表

> **用途**：上线前规划与核对用清单。**严禁在此表或公开文档中填写任何真实密码、API Key 或私钥！**（真实密钥请仅保存在服务器权限为 `0600` 的 `.env` 文件及离线密码管理器中。）

## 1. 服务器与部署路线

| 项目 | 我的填写值 | 备注 / 要求 |
| --- | --- | --- |
| 部署路线 | `[ ] 宝塔 Docker  [ ] 1Panel Docker  [ ] Linux Docker  [ ] 原生 systemd` | 仅选其一 |
| 操作系统与架构 | `__________________ / x86_64` | 需 `linux/amd64` |
| 服务器公网 IPv4 | `__________________` | 仅作 DNS 指向，勿给客户直接填 IP |
| 部署区域 (`REGION`) | `[ ] global  [ ] cn` | 单库单区，不可混写 |
| 品牌名称 (`BRAND_NAME`) | `__________________` | 默认 `Linketic` |
| 运行环境 (`APP_ENV`) | `production` | 正式环境必填 |

## 2. 域名与 HTTPS 入口（把 `example.com` 换为你的域名）

| 环境变量 | 示例值 | 我的真实值 | DNS 记录是否生效 | 证书归属 |
| --- | --- | --- | --- | --- |
| `WEB_ORIGIN` | `https://www.example.com` | `__________________` | `[ ] 是` | Caddy / Nginx / OpenResty / CF |
| `APP_ORIGIN` | `https://app.example.com` | `__________________` | `[ ] 是` | 同上 |
| `STAFF_ORIGIN` | `https://admin.example.com` | `__________________` | `[ ] 是` | 同上 |
| `SHORT_HOST` | `s.example.com`（无 https） | `__________________` | `[ ] 是` | 同上 |
| `FILE_HOST` | `f.example.com`（无 https） | `__________________` | `[ ] 是` | 同上 |
| `S3_PUBLIC_HOST` | `s3.example.com`（无 https，内置 MinIO 必配） | `__________________` | `[ ] 是 / 外置跳过` | 同上 |
| `S3_PUBLIC_ENDPOINT` | `https://s3.example.com`（内置 MinIO 必配） | `__________________` | `[ ] 是 / 外置跳过` | 同上 |
| `SAAS_TARGET` | `origin.example.com`（无 https） | `__________________` | `[ ] 是 / 暂不启用` | Caddy 按需 / CF for SaaS |
| `TRUSTED_PROXY_CIDRS` | `127.0.0.1/32` | `__________________` | — | 反代网段 CIDR |

## 3. 核心数据存储（内置 vs 外置）

| 组件 | 选型 | 主机 / 端点 / 桶名（**勿填密码**） | 备份位置 |
| --- | --- | --- | --- |
| PostgreSQL 16 | `[ ] 内置  [ ] 外置` | `__________________` | `__________________` |
| Redis 7 | `[ ] 内置  [ ] 外置` | `__________________` | — |
| ClickHouse 24.12 | `[ ] 内置  [ ] 外置` | `__________________` | `__________________` |
| 对象存储 (私有桶) | `[ ] 内置 MinIO  [ ] R2  [ ] S3` | `__________________` | `__________________` |

## 4. 三大主密钥备份确认（**仅打勾，严禁填值！**）

- `[ ]` `SESSION_SECRET`（≥ 32 字符）已生成并写入服务器 `.env`
- `[ ]` `FIELD_ENCRYPTION_KEY`（32 字节）已生成并**离线加密备份 ≥ 2 份**
- `[ ]` `ANALYTICS_DAILY_KEY`（≥ 32 字符）已生成并写入服务器 `.env`
- `[ ]` `.env` 文件权限已设置为 `chmod 600`

## 5. 安全总开关与第三方服务计划

| 功能模块 | 初始默认 | 当前阶段是否开启 | 服务商选型 / 备注 |
| --- | --- | --- | --- |
| 真实邮件 (`ALLOW_REAL_EMAIL`) | `false` | `[ ] 暂关  [ ] 开启` | SMTP / AWS SES |
| 外部域名发布 (`ALLOW_EXTERNAL_PUBLISH`) | `false` | `[ ] 暂关  [ ] 开启` | Cloudflare for SaaS |
| 真实付费结账 (`ALLOW_PAID_CHECKOUT`) | `false` | `[ ] 暂关  [ ] 开启` | Stripe（支付宝/微信未实现） |
| 后台在线升级 (`UPGRADE_ALLOW_LIVE_EXEC`) | `false` | `[ ] 暂关  [ ] 开启` | 仅原生受控助手可用 |
| 第三方登录 (`AUTH_MODE`) | 按需 | `[ ] 暂关  [ ] Google  [ ] GitHub` | One Tap 另行勾选 |
| URL 威胁检测 (`THREAT_MODE`) | `disabled` | `[ ] 暂关  [ ] Web Risk` | 生产禁 `fixture` |
| 文件扫描 (`FILESCAN_MODE`) | `disabled` | `[ ] 暂关  [ ] ClamAV  [ ] HTTP` | 未开扫描则文件待审不公开 |
| 首位超管邮箱 | — | `__________________` | 密码不入表，已开启 MFA `[ ]` |
| 紧急联系人 / 值班邮箱 | — | `__________________` | 故障与告警接收 |
