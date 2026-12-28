# 02 · 上线前填写表与域名

> **适用版本**：Linketic v1.2.4  
> **前提条件**：已完成服务器选型并拥有一个可管理的域名（示例统一使用 `example.com`）  
> **操作账号**：域名 DNS 控制台账号 + 服务器 SSH（只读预检）  
> **目标机器**：DNS 管理后台与目标 Linux 服务器  
> **是否停机**：否  
> **是否产生外部写入**：配置 DNS 解析时会变更你自己的域名记录  
> **预计耗时**：15–20 分钟

> **警示**：切勿未经确认修改现有生产业务或旧短链域名的 DNS 解析。本手册所有示例使用 `example.com`，请替换为你的真实域名。

---

## 1. 必须准备的域名入口对照表

本表仅作清单核对，**不要在此文档或 Git 仓库中填写密码与密钥**。正式填写请打印或复制 [生产环境配置填写表](config-worksheet.md)。

| 示例入口 | 必需 | 用途 | 对应环境变量 | DNS 记录类型与目标 | 代理建议 | 证书归属 |
| --- | --- | --- | --- | --- | --- | --- |
| `www.example.com` | **是** | 官网、定价、帮助与法律中心 | `WEB_ORIGIN`（含 `https://`） | `A` → 服务器 IP 或 `CNAME` → 网关域名 | 可直连或 Cloudflare 代理 | Caddy / 宝塔 / 1Panel / CF |
| `app.example.com` | **是** | 用户控制台、登录注册、API 与第三方回调 | `APP_ORIGIN`（含 `https://`） | `A` → 服务器 IP | 建议先 **仅 DNS** 验证回调再按需代理 | Caddy / 宝塔 / 1Panel |
| `admin.example.com` | **是** | 平台运营后台（独立员工会话） | `STAFF_ORIGIN`（含 `https://`） | `A` → 服务器 IP | 建议仅 DNS，可叠加 IP 白名单 | Caddy / 宝塔 / 1Panel |
| `s.example.com` | **是** | 短链、文本、Bio 主页访客入口 | `SHORT_HOST`（**不含** `https://`） | `A` → 服务器 IP | 取决于是否走 CF | Caddy / 宝塔 / 1Panel |
| `f.example.com` | **是** | 文件直链与受控下载访客入口 | `FILE_HOST`（**不含** `https://`） | `A` → 服务器 IP | 若用 CF 注意大文件响应与缓存规则 | Caddy / 宝塔 / 1Panel |
| `s3.example.com` | 内置 MinIO 必配 | 浏览器 HTTPS 文件直传公网入口（反代至内网 MinIO，仍保持私有桶） | `S3_PUBLIC_HOST`（不含协议）与 `S3_PUBLIC_ENDPOINT`（含 `https://`） | `A` → 服务器 IP | 建议先 **仅 DNS** 或确保允许大文件 PUT；**必保原始 `Host`** | Caddy / 宝塔 / 1Panel |
| `origin.example.com` | 按需 | 访客绑定自定义域名时的 CNAME 目标 | `SAAS_TARGET`（**不含** `https://`） | `A` → 服务器 IP（**勿直接填 IP 给客户**） | 仅 DNS（灰色云朵） | Caddy 按需发证 / CF for SaaS |

> **常见误区**：
> - 把 `example.com`（根域）做 301 跳转**不等于**短链服务，短链必须将独立子域 `s.example.com` 转发给 `edge-router`（`18081`）。
> - `WEB_ORIGIN` / `APP_ORIGIN` / `STAFF_ORIGIN` / `S3_PUBLIC_ENDPOINT` **必须带 `https://` 且不带末尾斜杠**；`SHORT_HOST` / `FILE_HOST` / `S3_PUBLIC_HOST` / `SAAS_TARGET` **只写主机名，不带协议和路径**。

---

## 2. 不使用 CDN vs 使用 Cloudflare 的区别

| 场景 | 代理状态（云朵图标） | TLS 模式与回源 | 客户端真实 IP 传递 |
| --- | --- | --- | --- |
| **不使用 CDN（直连服务器）** | 无代理 | Caddy / Nginx / OpenResty 自动申请 Let's Encrypt 证书 | `TRUSTED_PROXY_CIDRS` 填反代网段（如 `127.0.0.1/32` 或 Docker 网关网段） |
| **使用 Cloudflare 普通代理** | 橙色云朵（Proxied） | Cloudflare SSL 设 **Full (Strict)**（源站仍须配置有效 TLS 证书） | `TRUSTED_PROXY_CIDRS` 须包含 Cloudflare 回源 IP 段，否则限流与审计 IP 失真 |
| **访客自定义域名（Caddy On-Demand）** | 仅 DNS（灰色云朵） | 访客 CNAME 指向 `origin.example.com`，Caddy 先问 `/_internal/caddy/ask` 通过后才签发证书，**未知域名不会自动发证** | 仅允许回环或内网 CIDR 访问 `ask` 接口（`CADDY_ASK_ALLOWED_CIDRS`） |
| **访客自定义域名（Cloudflare for SaaS）** | 供应商托管 | 回退源设为 `origin.example.com`，通过 TXT `_linketic-verify.<host>` 校验所有权后由 CF 签发边缘证书 | 需在后台配置 `CLOUDFLARE_ZONE_ID` 与最小权限 Token |

---

## 3. 公网端口与内部回环端口清单

| 端口 | 建议监听 | 所属组件 | 是否放行防火墙 |
| --- | --- | --- | --- |
| `22`（或自定义 SSH 端口） | `0.0.0.0` | SSH / FinalShell | **是**（建议改端口/禁用弱密码/限 IP） |
| `80` / `443` | `0.0.0.0` | 公网反向代理（Caddy / Nginx / OpenResty） | **是**（Let's Encrypt 校验与 HTTPS 流量） |
| `18080` | `127.0.0.1` / 内网 | `core-api` 客户 API | **否** |
| `18081` | `127.0.0.1` / 内网 | `edge-router` 访客分发 | **否** |
| `18082` | `127.0.0.1` / 内网 | `core-api` 员工 API | **否** |
| `18083` / `18084` | `127.0.0.1` / 内网 | `worker` / `analytics-worker` 健康探针 | **否** |
| `5432` / `54329` | `127.0.0.1` / 内网 | PostgreSQL 16 | **否** |
| `6379` / `63799` | `127.0.0.1` / 内网 | Redis 7 | **否** |
| `8123` / `9000`（CH） | `127.0.0.1` / 内网 | ClickHouse 24.12 | **否** |
| `9000` / `9001`（MinIO） | `127.0.0.1` / 内网 | MinIO S3 API 与控制台 | **否** |
| `3310`（如启用 ClamAV） | `127.0.0.1` / 内网 | ClamAV `clamd` | **否** |

---

## 4. 验证步骤

### 步骤 1：核查 DNS 解析是否已生效

1. **目标与当前画面**：在安装或申请证书前确认 5 个核心子域已解析到目标服务器 IP。
2. **操作入口**：Windows PowerShell 或 FinalShell 远端 Linux 终端。
3. **替换值说明**：把 `example.com` 换成你的真实域名。
4. **独立可复制命令**：

```bash
for h in www app admin s f s3; do echo -n "$h.example.com -> "; getent ahostsv4 "$h.example.com" | awk 'NR==1{print $1}'; done
```

   预期输出：每行末尾都显示你的服务器公网 IPv4。预计耗时：2–5 秒。下一步：检查防火墙与 Caddy 配置（如选用原生路线）。
5. **失败排查**：如果某一行无输出，回到 DNS 面板检查记录是否拼写错误、TTL 是否尚未刷新（通常等待 1–10 分钟可安全重试）。本步为只读查询，无回滚风险。

### 步骤 2：DNS 尚未切换时的受控预检

1. **目标与当前画面**：如果正式域名暂未切到新服务器，可在测试电脑本地绑定 hosts 先做隔离验收。
2. **操作入口**：Windows 管理员权限 PowerShell（编辑前备份原 hosts）。
3. **限制说明**：使用临时 hosts 时，Let's Encrypt 无法通过公网 HTTP-01 验证签发正式证书，需先在防火墙隔离下用自签证书或受控预发网关验证功能，切忌关闭线上生产 `COOKIE_SECURE=true`。
4. **独立可复制命令（仅查看当前解析）**：

```powershell
Resolve-DnsName www.example.com -Type A
```

   预期输出：返回当前生效的 DNS A 记录 IP。下一步：进入 [03 · 下载、验包与上传](03-download-verify-upload.md)。
5. **失败排查**：如仍返回旧 IP，可在 Windows 执行 `ipconfig /flushdns` 后重试。

### 步骤 3：验证 Caddy 配置语法与周边站点保护（原生 / 自带网关路线）

1. **目标与当前画面**：确保新增 Linketic 站点片段不会破坏服务器上已有的其他网站配置。
2. **操作入口**：FinalShell 远端 Linux 终端（工作目录任意，身份 `root` 或 `sudo`）。
3. **替换值说明**：默认配置文件为 `/etc/caddy/Caddyfile`。
4. **独立可复制命令**：

```bash
caddy validate --config /etc/caddy/Caddyfile
```

   预期输出：`Valid configuration`。预计耗时：1 秒。
5. **失败排查**：若提示语法错误或域名冲突，**不要**执行 `systemctl reload caddy`；检查是否重复定义了同一主机名，回滚只需恢复备份的原 `Caddyfile`。

---

## 5. 访客异常页预览（脱敏参考）

![短链访客 404 页面脱敏截图](../assets/previews/edge-404-1440-light.png)
