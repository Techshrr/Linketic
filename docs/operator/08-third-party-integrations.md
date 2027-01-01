# 08 · 真实第三方服务接入

> **适用版本**：Linketic v1.6.5\
> **前提条件**：已完成基础部署并可登录运营后台（`super_admin`）  
> **操作账号**：各第三方云平台管理员 + Linketic `super_admin` + 服务器 SSH  
> **目标机器**：第三方控制台 → Linketic 后台 / `.env`  
> **是否停机**：环境变量总开关修改需重启服务；后台实时项无需重启  
> **是否产生外部写入**：启用后会产生真实发信、域名变更、扣款或 API 计费  
> **预计耗时**：按需每项 10–30 分钟

> **诚实声明**：本手册严格区分「**代码已实现（待真实凭证联调）**」与「**尚未实现**」。缺凭证时相关功能默认安全关闭，**切勿**自行修改生产门禁强行绕过。每项均遵循：**在哪里申请 → 哪些值填哪里 → 如何启用 → 成功现象 → 失败排查 → 如何关闭**。

## 总览：15 项第三方服务实际支持范围

| # | 服务 | 当前代码状态 | 所需总开关 / 模式值 | 备注 |
| --- | --- | --- | --- | --- |
| 1 | **Google 登录** | 已实现（待真实凭证联调） | `AUTH_MODE=oidc`（或 `live`） | 按钮登录，RS256/JWKS 验证 |
| 2 | **Google One Tap** | 已实现（待真实凭证联调） | `ENABLE_GOOGLE_ONETAP=true` | 依赖 Google Client ID，退出后不自动弹回 |
| 3 | **GitHub 登录** | 已实现（待真实凭证联调） | `AUTH_MODE=oidc` | PKCE 交换，过滤 `noreply` 邮箱 |
| 4 | **SMTP 邮件** | 已实现（可实测） | `ALLOW_REAL_EMAIL=true` + `MAIL_MODE=smtp` | 需发件邮箱授权码/App Password |
| 5 | **AWS SES 邮件** | 已实现（待真实凭证联调） | `ALLOW_REAL_EMAIL=true` + `MAIL_MODE=ses` | 含 `/callbacks/ses` SNS 退信/投诉验签 |
| 6 | **Cloudflare R2** | 已实现（兼容 S3 SigV4） | `S3_*` | 私有桶，Region 填 `auto` |
| 7 | **S3 兼容存储** | 已实现（MinIO 已实测） | `S3_*` | AWS S3 / MinIO / 阿里云 OSS S3 等 |
| 8 | **Cloudflare 自定义域名** | 已实现（待真实凭证联调） | `ALLOW_EXTERNAL_PUBLISH=true` + `DOMAIN_MODE=cloudflare` | Cloudflare for SaaS Custom Hostnames |
| 9 | **Caddy 证书（On-Demand TLS）** | 已实现（原生/自带网关） | `DOMAIN_MODE=caddy` | `/_internal/caddy/ask` 白名单防滥发 |
| 10 | **Google Web Risk** | 已实现（待真实凭证联调） | `THREAT_MODE=webrisk` | 故障时 fail-closed 不自动放行 |
| 11 | **ClamAV 文件扫描** | 已实现（另有 HTTP 扫描） | `FILESCAN_MODE=clamav` | `zINSTREAM` TCP 协议；故障不放行 |
| 12 | **人机验证（图形 / Turnstile）** | 已实现 | 后台「安全校验」页 | 图形验证码内置零依赖可用；Turnstile 需真密钥 |
| 13 | **Stripe 支付** | 已实现（待真实凭证联调） | `ALLOW_PAID_CHECKOUT=true` + `BILLING_MODE=stripe` | 支持订阅、预付、退款与 `/callbacks/stripe` |
| 14 | **支付宝** | **尚未实现真实下单/回调/退款** | 后台仅预留配置字段 | **严禁宣称已可用**，待商户签约与开发后启用 |
| 15 | **微信支付** | **尚未实现真实下单/回调/退款** | 后台仅预留配置字段 | **严禁宣称已可用**，待商户签约与开发后启用 |

---

## 1. Google 登录（按钮）

- **状态**：已实现，缺真实凭证未联调。可能费用：免费（Google Cloud OAuth 同意屏幕）。
- **在哪里申请**：Google Cloud Console → API 和服务 → 凭据 → 创建 OAuth 客户端 ID（应用类型：**Web 应用**）（核对入口：`https://console.cloud.google.com/apis/credentials`，核对时间 2026-12）。
- **哪些值填哪里**：
  - **关键必填项（勿漏配！）**：在 Google Cloud Console 凭据的「**已获授权的 JavaScript 来源（Authorized JavaScript origins）**」中精确填入 **`https://app.<主域>`**（例如 `https://app.example.com`，**不带末尾斜杠**，不要错填 `www` 或 `admin`）。运营后台「系统设置 → 基础与品牌」已直接提供一键只读复制框。
  - 复制 `Client ID` 和 `Client Secret`，填入 Linketic 后台「系统设置 → 基础与品牌」→ Google 登录（或 `.env` 中 `GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET`；`GOOGLE_JWKS_URL` 默认谷歌官方地址一般留空）。
- **如何启用**：后台勾选「启用 Google 登录」并将认证模式切为 `oidc`（生产 `.env` 设 `AUTH_MODE=oidc`）。
- **成功现象**：访问 `https://app.example.com/login` 显示 Google 登录按钮；点击完成授权后可登录/注册（同邮箱会提示绑定 `link_required`）。
- **失败排查**：报来源不匹配 → 核对 Google 控制台的 `https://` 与域名大小写及无末尾斜杠；重复账户 → 先用原密码登录后在「安全与登录」中绑定。
- **如何关闭**：后台取消勾选「启用 Google 登录」保存即可即时生效；可在「安全与登录」解绑已绑身份（不可解绑最后一项登录方式）。

## 2. Google One Tap（快捷弹窗与分页面控制）

- **状态**：已实现，缺真实凭证未联调。
- **在哪里申请**：复用第 1 节同一个 Google Web OAuth Client ID。
- **关键必填项（授权 JavaScript 来源）**：若仅在登录页/注册页启用，须在 Google Cloud Console「已获授权的 JavaScript 来源」填入 **`https://app.<主域>`**；**若同时启用了「官网首页」展示，还必须一并添加 `https://www.<主域>`**（均不带末尾斜杠），否则官网弹窗将被 Google 拦截。
- **哪些值填哪里**：在后台「系统设置 → 基础与品牌」勾选「启用 Google One Tap」（或 `.env` 设 `ENABLE_GOOGLE_ONETAP=true`），并在下方按需多选展示页面：**官网首页（`home`）**、**登录页（`login`）**、**注册页（`register`）**。
  - **四态提示与建议顺序**：后台会区分提示「总开关关闭 / 未选展示页面 / Google 登录未配置 / 已就绪」；**建议先仅勾选登录页并验收通过后，再按需开启官网首页或注册页**。当公开注册被暂停时，系统会自动从生效页面剔除 `register`。
  - **旧数据兼容**：升级自早期版本且仅开了总开关、尚未保存过分页面列表的实例，默认等效仅展示官网首页（`["home"]`）。
- **FedCM、隐私与短时抑制**：开启前请确认隐私政策已披露第三方登录组件。在支持第三方 Cookie / FedCM 的未登录浏览器中打开对应页面才会尝试弹出（`auto_select: false`、`cancel_on_tap_outside: false`）；**`v1.6.1` 已移除关闭/跳过弹窗写入 `dismiss` 冷却 Cookie 的自锁逻辑，仅在退出登录与跨站接力场景写入短时抑制 Cookie（不含个人身份信息），并会自动清理旧版残留 `lk_onetap_suppress=dismiss` Cookie**。
- **不可用时的降级方式**：无痕模式、浏览器屏蔽第三方 Cookie 或 FedCM 提示、处于退出/接力短时抑制期内或脚本加载失败时，One Tap 会静默降级不弹出；若升级自 `v1.6.0` 后仍受旧版冷却 Cookie 影响，清一次站点 Cookie 或打开无痕窗口即可立即验证弹窗。页面上的普通 Google 登录按钮、GitHub 登录与邮箱密码登录始终独立可用。
- **失败排查 / 如何关闭**：核对 `www` / `app` 授权来源与当前页面勾选状态；取消全部页面或取消勾选「启用 Google One Tap」并保存，即时生效。

## 3. GitHub 登录

- **状态**：已实现，缺真实凭证未联调。费用：免费。
- **在哪里申请**：GitHub → Settings → Developer settings → OAuth Apps → New OAuth App（核对时间 2026-12）。
- **哪些值填哪里**：
  - **关键区别（不要填错！）**：GitHub OAuth App 的 `Authorization callback URL` 必须填**前端浏览器回调地址** `https://app.example.com/auth/github/callback`（**不要**猜成后端交换 API 路径！）。
  - 将 `Client ID`、`Client Secret` 与上述 `GITHUB_REDIRECT_URL` 填入后台「基础与品牌」→ GitHub 登录（或 `.env`）。
- **如何启用**：勾选「启用 GitHub 登录」保存（生产需 `AUTH_MODE=oidc`）。需要用户授权 `read:user user:email`。
- **成功现象**：点击 GitHub 按钮跳转授权后回到 `/auth/github/callback` 完成会话建立；若 GitHub 邮箱仅提供 `noreply` 地址，系统会降级引导用户补充验证邮箱（`supply_email`）。
- **失败排查**：报 `redirect_uri_mismatch` → 对比 GitHub 后台与 `GITHUB_REDIRECT_URL` 是否逐字符一致；取消授权则安全退回登录页。
- **如何关闭**：后台取消勾选保存即时生效。

## 4. SMTP 邮件服务

- **状态**：已实现，可用真实 SMTP 账号实测。费用：视邮件服务商（如 Resend SMTP / Postmark / 腾讯企业邮 / 阿里邮等）。
- **在哪里申请**：登录你的邮件服务商开通 SMTP 发信并验证发件域名，取得主机、端口、用户名与授权码/密码。
- **哪些值填哪里**：
  - 环境变量总开关：`.env` 设 `ALLOW_REAL_EMAIL=true`（**并重启服务**）与 `MAIL_MODE=smtp`。
  - 后台「系统设置 → 邮件服务」：填入 `SMTP Host`、`Port`（推荐 `587` 开启 STARTTLS）、`Username`、`Password`（AES-256-GCM 加密存库）与发件地址 `Mail From`（如 `noreply@example.com`）。
- **DNS 配置**：按服务商要求为 `example.com` 添加 `SPF`（TXT）、`DKIM`（TXT/CNAME）和 `DMARC`（`_dmarc.example.com` TXT）记录。
- **能力边界**：标准 SMTP 可发送全部 40 套事务邮件（含验证信、通知信），但**不包含自动退信/投诉 Webhook 回调**。
- **隔离验证与成功现象**：在后台「邮件服务」点击「**发送测试邮件**」发给自己的测试邮箱，确认收件箱（或垃圾箱检查 SPF/DKIM 通过）收到中文测试信。
- **失败排查**：报 `ALLOW_REAL_EMAIL=false` → 检查 `.env` 总开关是否重启生效；超时/认证失败 → 检查服务器出站 `587`/`465` 端口是否被云厂商封禁及密码是否为专用授权码。
- **如何关闭**：后台切换为 `disabled`，或 `.env` 设 `ALLOW_REAL_EMAIL=false` 重启。**关闭期间待发邮件不会被悄悄扔给外部，恢复开关也不会把旧队列邮件盲目重放。**

## 5. AWS SES 邮件服务（含退信与投诉回调）

- **状态**：已实现（纯标准库 SigV4 + SNS 验签），缺真实 AWS 凭证未联调。费用：按 AWS SES 官方计费。
- **在哪里申请**：AWS Console → Amazon SES（验证域名与脱离 Sandbox 沙箱）+ IAM（授予最小 `ses:SendEmail` 权限）+ SNS（配置退信/投诉通知主题）。
- **哪些值填哪里**：
  - `.env`：`ALLOW_REAL_EMAIL=true`、`MAIL_MODE=ses`、`AWS_REGION`（或 `SES_REGION`）、`SES_FROM_ADDRESS`、`SES_ACCESS_KEY_ID`、`SES_SECRET_ACCESS_KEY`；选填 `SES_CONFIGURATION_SET`、`SES_ENDPOINT_URL`。
  - 回调安全（非 dev 必配其一）：`SNS_TOPIC_ARN_ALLOWLIST`（允许的 SNS Topic ARN 逗号列表）与/或 `SES_WEBHOOK_SECRET`。
  - 在 SNS Topic 订阅 HTTPS 回调地址：`https://app.example.com/callbacks/ses`。
- **如何启用**：配置完成并重启后，后台「邮件服务」核对生效模式为 `ses`（即时解析不回落）。
- **成功现象**：测试信送达，且触发 AWS 官方测试退信地址时 `suppressions` 表写入抑制记录，后续不再向该地址发送非必要邮件。
- **失败排查**：报 `MessageRejected` → 确认发件域已验证且账号已出沙箱；回调 403 → 检查 `SNS_TOPIC_ARN_ALLOWLIST` 与证书来源校验。
- **如何关闭**：`.env` 设 `ALLOW_REAL_EMAIL=false` 重启或后台切为 `disabled`。

## 6. Cloudflare R2 对象存储

- **状态**：已实现（S3 兼容 SigV4），待云端真实凭证联调。费用：按 R2 存储/操作量计费（免费额度外按官方收费）。
- **在哪里申请**：Cloudflare Dashboard → R2 → 创建**私有桶**（严禁开启公开 R2.dev 或公开域名）→ 管理 R2 API 令牌（仅限该桶对象读写）。
- **哪些值填哪里**：后台「系统设置 → 存储与分发」或 `.env`：
  - `S3_ENDPOINT`：`https://<ACCOUNT_ID>.r2.cloudflarestorage.com`（服务端内网/出站访问端点）
  - `S3_PUBLIC_ENDPOINT`：外置 R2 时可留空（自动回退至 `S3_ENDPOINT`）或填写相同地址；**不要**设置 `S3_PUBLIC_HOST` 让本机网关错误接管 R2 域名
  - `S3_PRIVATE_BUCKET`：你的私有桶名
  - `S3_REGION`：`auto`
  - `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY`：令牌密钥
- **CORS 配置**：在 R2 桶 CORS 策略允许来自 `https://app.example.com` 的 `PUT`/`GET`/`HEAD`，并**必须设置 `ExposeHeaders: ["ETag"]`**（前端分片上传强校验 `ETag`）。
- **如何启用与生效**：**存储连接参数需重启 `core-api`、`worker`、`edge-router` 后生效**。
- **成功现象**：在控制台上传小文件、完成扫描并通过 `f.example.com` 下载；申请个人隐私导出能成功生成并下载加密 ZIP。
- **失败排查**：上传卡住无 ETag → 检查 CORS `ExposeHeaders`；返回 503 → 核查端点/密钥或 DB 解密是否失败（系统拒绝静默回退）。
- **如何关闭**：清掉或切换回内置 MinIO（Docker 路线），注意迁移历史对象否则旧文件无法下载。

## 7. S3 兼容存储（AWS S3 / 内置 MinIO / 阿里云 OSS S3 协议等）

- **状态**：已实现并在本地与 Docker 内置 MinIO 完整实测（公网 HTTPS 直传、Range 206、彻底删除）。
- **配置方法**：与第 6 节基本一致，但若使用 **Docker 内置 MinIO**（或内网自建 MinIO）需注意区分两个端点：
  - `S3_ENDPOINT`：服务端内网访问地址（例如 `http://minio:9000`），供 `core-api`、`worker`、`edge-router` 在容器内网读写。
  - `S3_PUBLIC_ENDPOINT`（及 `S3_PUBLIC_HOST`）：浏览器 HTTPS 直传公网地址（例如 `https://s3.example.com` / `s3.example.com`），供预签名分片上传 URL 使用，**避免 HTTPS 页面直传 `http://minio:9000` 触发 Mixed Content**。
  - **反向代理与 SigV4 铁律**：在宝塔 Nginx、1Panel OpenResty 或 Caddy 反代 `s3.<主域>` 时，**必须保留原始 `Host` 头（`proxy_set_header Host $host;` / `header_up Host {host}`）**，严禁改写为 `minio:9000` 或 `127.0.0.1`，否则 MinIO 验签必报 `SignatureDoesNotMatch`。Linketic v1.1.9+ 内网网关已自动按 `APP_ORIGIN` 精确处理 `OPTIONS` 预检与 `Access-Control-Expose-Headers: ETag`；私有桶严禁改为匿名公开读。
- **注意**：修改连接参数（含 `S3_PUBLIC_ENDPOINT`）后需重启 `core-api`、`worker`、`edge-router` 与 `gateway` 生效。

## 8. Cloudflare 自定义域名（Cloudflare for SaaS）

- **状态**：已实现，缺真实 Cloudflare Zone Token 未联调。费用：Cloudflare for SaaS 免费额度外按自定义主机名计费。
- **在哪里申请**：Cloudflare 对应 Zone → SSL/TLS → 自定义主机名（启用 SaaS，回退源指向 `origin.example.com`）；API Tokens 创建仅含该 Zone `SSL and Certificates: Edit` 权限的令牌。
- **哪些值填哪里**：
  - `.env`：`ALLOW_EXTERNAL_PUBLISH=true`（重启）、`SAAS_TARGET=origin.example.com`。
  - 后台「系统设置 → 域名与证书」：模式选 `cloudflare`，填入 `Cloudflare Zone ID` 和 `API Token`。
- **成功现象**：用户绑定域名添加 TXT `_linketic-verify.<host>` 和 CNAME 后，验证通过并签发边缘证书；解绑时同步调用 Cloudflare 删除接口（若 `ALLOW_EXTERNAL_PUBLISH=false`，验证与解绑双路径均会拦截并保留记录，绝不发起外部 HTTP 写请求）。
- **失败排查**：报 `external_publish_disabled_by_env` → 检查 `ALLOW_EXTERNAL_PUBLISH` 总开关。
- **如何关闭**：`.env` 设 `ALLOW_EXTERNAL_PUBLISH=false` 重启。

## 9. Caddy 自动证书（On-Demand TLS）

- **状态**：已实现（原生路线与自带 Caddy 网关路线均内置 `/_internal/caddy/ask`）。费用：免费（Let's Encrypt）。
- **适用范围与限制**：适用于无面板原生安装或自带 Caddy 网关的 Docker 部署。**若使用宝塔 Nginx 或 1Panel OpenResty 固定站点反代，面板证书仅覆盖你手工添加的固定域名，不支持用户任意自定义域名自动签发——此时请配合第 8 节 Cloudflare for SaaS 或明确向用户关闭自定义域名功能。**
- **配置方法**：`.env` 设 `DOMAIN_MODE=caddy`、`CADDY_ASK_ALLOWED_CIDRS=127.0.0.1/32`（或 Caddy 容器网段）；确保 Caddy `on_demand_tls.ask` 指向 `http://<edge内网地址>/_internal/caddy/ask`。
- **安全机制**：未在数据库中验证通过且归属合法空间的域名，`ask` 接口返回非 200，**不存在的域名绝不会自动发证**。
- **失败排查**：证书签发失败 → 检查 `80/443` 公网放行、域名 DNS 解析与 `CADDY_ASK_ALLOWED_CIDRS` 是否放行了 Caddy 来源 IP。
- **如何关闭**：后台限制套餐 `domains=0` 或停止使用 `on_demand` TLS 块。

## 10. Google Web Risk（URL 威胁检测）

- **状态**：已实现（`v1/uris:search`），缺真实 API Key 未联调。费用：按 Google Cloud Web Risk 调用量计费。
- **在哪里申请**：Google Cloud Console 启用 Web Risk API 并创建受限 API Key。
- **哪些值填哪里**：后台「系统设置 → 安全与风控」模式选 `webrisk`，填入 `Web Risk API Key`（选填 `Endpoint URL`）。即时生效。
- **默认与故障行为**：生产环境禁 `fixture`；设为 `disabled` 或 API 异常/超额时一律 **fail-closed（不自动放行 `approved`）**。
- **如何关闭**：设为 `disabled`（注意会影响新提交链接的自动安全放行）。

## 11. ClamAV 文件扫描（及 HTTP 扫描接口）

- **状态**：已实现（`zINSTREAM` TCP 协议与流式 HTTP 扫描）。费用：自建 ClamAV 免费（**注意 `clamd` 内存占用约 1–1.5 GB**）。
- **配置方法**：在私有内网部署 `clamd`（监听 `127.0.0.1:3310` 或内网地址），在后台「系统设置 → 安全与风控」将 `FILESCAN_MODE` 设为 `clamav` 并填 `ClamAV 地址`（或选 `http` 并填 `FILESCAN_HTTP_URL` 与 Token，须服务端确认 `bytes_scanned == totalSent`）。
- **默认与故障行为**：**严禁跳过扫描放行文件**。扫描服务不可用或积压时，文件保持 `pending` 不可公开下载。
- **验收方法**：上传无害的 EICAR 标准测试文件字符串，确认被标记拒绝并触发 `scan_rejected` 通知。
- **如何关闭**：切为 `disabled`（文件将停留在待扫描状态）。

## 12. 人机验证（内置图形验证码 / Cloudflare Turnstile）

- **状态**：**内置图形验证码已完整可用（零外部依赖）**；Cloudflare Turnstile 已完整支持，需真实 Site Key 与 Secret Key。
- **在哪里申请**：Cloudflare Dashboard → Turnstile → 添加小组件（核对时间 2026-12）。
- **关键必填项（必须放行三个子域名！）**：在 Cloudflare Turnstile 小组件的「**主机名管理（Hostname Management）**」中，**必须将以下三个子域名全部加入白名单**（运营后台 `/settings/captcha` 会根据当前运行域名自动列出并提供一键复制）：
  - `app.<主域>`（用户控制台登录、注册与敏感操作）
  - `admin.<主域>`（平台运营后台登录）
  - `www.<主域>`（官网免登录举报等公开表单）
  - **切勿只填根域名 `example.com` 或漏填任一子域**——Turnstile 不会默认放行未列入白名单的独立子域名，漏填会导致对应页面验证失败（错误码 `110200` / 域名不匹配）。
- **配置路径**：运营后台「系统设置 → 安全校验」（`/settings/captcha`），支持乐观锁防并发覆盖，Secret Key 使用 AES-256-GCM 加密存库。
- **如何关闭/回退**：若 Turnstile 域名配置错误或网络不可达导致用户无法登录，可立即切回「内置图形验证码」并保存即时生效。

## 13. Stripe 支付（订阅、预付、退款与 Webhook）

- **状态**：已实现真实 REST 客户端与签名验签，缺真实 Stripe 测试/正式凭证未联调。费用：按 Stripe 费率。
- **环境隔离**：**务必区分测试模式（`sk_test_...`）与正式模式（`sk_live_...`），严禁混用价格 ID 和 Webhook 密钥！**
- **在哪里申请**：Stripe Dashboard → Developers → API keys、Webhooks 与 Products（创建对应套餐与月/年付 Price ID）。
- **哪些值填哪里**：
  - `.env`：`ALLOW_PAID_CHECKOUT=true`（**确认正式开售并完成法务审签后再改！**）与 `BILLING_MODE=stripe`。
  - 后台「系统设置 → 支付渠道」：填入 `Publishable Key`、`Secret Key`、`Webhook Signing Secret` 与 `STRIPE_PRICE_MAP_JSON`（键格式：`<tier>:<CURRENCY>:<month|year>`）。
  - 在 Stripe 添加 Webhook Endpoint：`https://app.example.com/callbacks/stripe`（订阅 `checkout.session.completed`、`invoice.paid`、`invoice.payment_failed`、`charge.refunded`、`customer.subscription.updated`、`customer.subscription.deleted`）。
- **成功现象**：测试卡完成订阅/预付续费顺延、门户跳转、取消续费、部分/全额退款及幂等重放。
- **确认未开启真实付费的方法**：在服务器上执行 `grep ALLOW_PAID_CHECKOUT .env` 输出为 `false`，且后台「支付渠道」右上显示「未开售」。
- **如何关闭**：将 `.env` 设 `ALLOW_PAID_CHECKOUT=false` 并重启，后台即时锁定 `disabled`。

## 14. 支付宝

- **实际支持状态**：**尚未实现**（后台 `/settings/payments` 仅预留表单字段存储，**后端无真实下单、异步验签回调与退款适配器**）。
- **待输入项**：需业务主体签约支付宝当面付/电脑网站支付取得 `AppID` 与应用私钥后，另行开发接入并独立联调测试。**当前版本严禁向客户承诺支持支付宝付款。**

## 15. 微信支付

- **实际支持状态**：**尚未实现**（后台 `/settings/payments` 仅预留表单字段存储，**后端无真实 Native/JSAPI 下单、APIv3 回调解密与退款适配器**）。
- **待输入项**：需业务主体签约微信支付商户号取得 `MchID`、`AppID`、商户证书私钥与 APIv3 密钥后，另行开发接入并独立联调测试。**当前版本严禁向客户承诺支持微信付款。**
