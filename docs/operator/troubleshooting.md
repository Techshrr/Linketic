# Linketic v1.1.4 · 常见问题与故障排查手册（18 项高频故障）

> 每一项均给出：**检查位置 → 正常输出 → 修复步骤 → 修复后验证**。排查时切勿把含密码的 `.env`、完整 `POSTGRES_DSN` 或用户令牌粘贴到聊天或工单中。

---

### 1. DNS 解析未生效或指向旧 IP
- **检查位置**：本地 PowerShell `Resolve-DnsName www.example.com` 或服务器 `getent ahostsv4 www.example.com`。
- **正常输出**：5 个子域（`www`/`app`/`admin`/`s`/`f`）均返回目标服务器公网 IPv4。
- **修复步骤**：核对 DNS 记录主机名拼写与 TTL，若刚修改请等待 5–10 分钟并执行 `ipconfig /flushdns`。
- **修复后验证**：重新解析 5 个子域确认一致。

### 2. HTTPS 证书签发失败或浏览器告警
- **检查位置**：`caddy validate --config /etc/caddy/Caddyfile`、Caddy/Nginx/OpenResty 日志及云防火墙。
- **正常输出**：`Valid configuration`，访问 `https://www.example.com` 锁图标正常。
- **修复步骤**：确认公网 `80/443` 已放行且无其他进程占用；DNS 已指向本机；若用 Cloudflare 代理则 SSL 模式设为 `Full (Strict)`。
- **修复后验证**：`curl -fsSI https://www.example.com` 返回 HTTP 200 且证书颁发者有效。

### 3. 接口返回 HTTP 401（未登录或会话失效）
- **检查位置**：浏览器 DevTools Network 响应体与服务端脱敏日志。
- **正常输出**：登录后访问 `/api/v1/me` 返回 200。
- **修复步骤**：确认是否刚修改/重启导致 `SESSION_SECRET` 变化（如误换请恢复原 `.env`）；确认服务器 NTP 时间同步（`timedatectl status`）；确认浏览器未禁用 Cookie。
- **修复后验证**：重新登录后刷新页面保持登录态。

### 4. 接口返回 HTTP 403（CSRF / 权限不足 / 隔离拦截）
- **检查位置**：响应错误码与当前访问域名。
- **正常输出**：客户操作访问 `app.example.com`，员工操作访问 `admin.example.com`。
- **修复步骤**：确认没有用客户账号 Cookie 访问 `/api/v1/staff/*`；确认反向代理正确透传了 `Host` 与 `X-Forwarded-Proto: https`；如属岗位权限不足，由 `super_admin` 检查员工角色。
- **修复后验证**：刷新页面获取新 CSRF Cookie 后重试原操作。

### 5. 页面或短链返回 HTTP 404
- **检查位置**：反代配置、资源状态（回收站/过期/已删除）与 `SHORT_HOST` 变量。
- **正常输出**：SPA 页面（如 `/w/.../resources`）刷新后返回 200 而非 404；有效短链返回 302。
- **修复步骤**：控制台/后台 SPA 必须配置 `try_files $uri /index.html` 回落；短链域名必须将原始 `Host` 完整转发给 `18081`（`edge-router`）。
- **修复后验证**：直接刷新子路径 URL 并访问测试短链确认恢复。

### 6. 反向代理返回 502 Bad Gateway
- **检查位置**：`linketicctl status` / `docker-ctl.sh status` 与 `ss -tulpn`。
- **正常输出**：`18080` / `18081` / `18082` 均处于 LISTEN 且 `/livez` 返回 200。
- **修复步骤**：若后端未启动，查 `logs core-api` / `logs edge-router` 修复启动错误（常见为 `.env` 门禁校验失败或数据库连不上）；**1Panel 路线务必确认 OpenResty 使用容器别名而非 `127.0.0.1`**。
- **修复后验证**：重新 `curl -fsS http://127.0.0.1:18080/livez` 并刷新网页。

### 7. 登录后立即跳回登录页（Cookie / CSRF / Origin 不匹配）
- **检查位置**：浏览器 Application → Cookies，核对 `.env` 中的 `COOKIE_SECURE` 与 `APP_ORIGIN`。
- **正常输出**：生产环境 HTTPS 下存在 `__Host-lk`（`Secure` + `HttpOnly` + `SameSite=Lax`）。
- **修复步骤**：必须全程使用 `https://` 访问且与 `APP_ORIGIN` 完全一致；反向代理必须传 `X-Forwarded-Proto https`；若为 `http://` 临时测试则无法保存 `__Host-` Cookie。
- **修复后验证**：清理浏览器本站 Cookie 后重新登录并刷新验证保持。

### 8. 注册或重置密码邮件未收到
- **检查位置**：后台「系统设置 → 邮件服务」与「风控与交易 → 邮件投递」。
- **正常输出**：`mail_messages` 显示 `sent`，测试邮件能送达。
- **修复步骤**：核对 `.env` 中 `ALLOW_REAL_EMAIL=true`（改后须重启）；检查邮箱垃圾箱及域名 SPF/DKIM/DMARC；核对出站 `587/465` 端口未被云厂商封禁；检查地址是否在退信抑制列表中。
- **修复后验证**：在后台点「发送测试邮件」确认收到中文测试信。

### 9. Google One Tap 快捷弹窗不出现
- **检查位置**：浏览器是否无痕/屏蔽第三方 Cookie、后台「基础与品牌」是否勾选开启。
- **正常输出**：支持浏览器首次未登录访问登录页右上显示快捷卡片（主动退出后不自动弹出属于正常保护）。
- **修复步骤**：核对 Google 控制台「已获授权 JavaScript 来源」精确包含 `https://app.example.com`。
- **修复后验证**：若浏览器策略仍抑制弹窗，属正常现象——直接引导用户使用普通 Google 登录按钮或邮箱密码登录。

### 10. 文件上传失败或无响应
- **检查位置**：浏览器 Console / Network 及对象存储桶 CORS 配置。
- **正常输出**：PUT 上传响应头包含 `ETag` 且返回 200。
- **修复步骤**：确认反代 `client_max_body_size` 足够（如 `500m`）；确认 S3/R2 桶 CORS 已配置 `ExposeHeaders: ["ETag"]`；核对 `S3_*` 连接参数修改后是否已重启服务。
- **修复后验证**：重新上传小测试文件确认成功落库并进入扫描。

### 11. 文件扫描队列积压或长期 `pending`
- **检查位置**：后台「安全与风控」与「异步任务」（`/jobs`）及 ClamAV/HTTP 扫描服务状态。
- **正常输出**：文件上传后数秒内变为 `clean` 可下载。
- **修复步骤**：若 `FILESCAN_MODE=disabled` 或扫描容器内存不足被 OOM 杀死，系统会 fail-closed 保持 `pending` 绝不放行。检查 `clamd` 内存（建议预留 ≥ 1.5 GB）与 `CLAMAV_ADDR` 连通性。
- **修复后验证**：重启扫描服务后新/重试任务转为 `clean`。

### 12. 短链访客不跳转或显示受限页
- **检查位置**：后台「资源管理」检查状态、有效期、限次与审核结果。
- **正常输出**：正常资源访问返回 HTTP 302/307 到目标 URL。
- **修复步骤**：确认资源未暂停、未过期、未达限次、未触发威胁拦截；确认反代未强制缓存旧响应；确认 `edge-router` 正常运行。
- **修复后验证**：用无痕浏览器或 `curl -I https://s.example.com/<短码>` 确认跳转头正确。

### 13. 数据分析报表为空
- **检查位置**：`analytics-worker` 健康探针（`18084`）与 ClickHouse 状态。
- **正常输出**：访问短链后数秒至 1 分钟内在 `/w/<slug>/analytics` 可见记录。
- **修复步骤**：检查 ClickHouse 是否正常启动、`CLICKHOUSE_DSN` 是否正确及 `001_analytics.sql` 是否已初始化（ClickHouse 故障不影响短链正常跳转，事件会在 Redis Streams 等待恢复后补写）。
- **修复后验证**：检查 `logs analytics-worker` 无报错后重新访问短链测试。

### 14. 异步任务不执行（outbox 积压）
- **检查位置**：后台「运维与安全 → 异步任务」（`/jobs`）与 `logs worker`。
- **正常输出**：任务在数秒内进入 `completed` 状态。
- **修复步骤**：确认 `worker` 服务正在运行且未因崩溃重启循环；检查是否因 DB/Redis 短暂断连或外部总开关锁住导致；排查后在后台点击重试（注意避免双开两个 `worker`）。
- **修复后验证**：查看积压计数归零。

### 15. 账单或套餐状态不同步
- **检查位置**：后台「支付渠道」「发票与退款」与 Stripe Webhook 投递日志。
- **正常输出**：Webhook 返回 200 且订单/权益立即更新。
- **修复步骤**：核对 Stripe Webhook URL 为 `https://app.example.com/callbacks/stripe`、`STRIPE_WEBHOOK_SECRET` 匹配当前测试/正式模式、`ALLOW_PAID_CHECKOUT` 状态正确。
- **修复后验证**：在 Stripe 控制台重发失败事件（接口幂等安全）。

### 16. 管理员忘记密码无法登录后台
- **检查位置**：SSH 登录目标服务器终端。
- **正常输出**：受审计恢复命令成功重设密码并写入审计日志。
- **修复步骤**：原生执行 `sudo linketicctl admin recover`；Docker 执行 `bash ./docker-ctl.sh admin-recover`（**不要**直接修改数据库哈希或删库重装）。
- **修复后验证**：使用新密码登录 `https://admin.example.com/login`。

### 17. 服务器磁盘空间已满
- **检查位置**：`df -h` 与 `du -sh /opt/linketic/backups/* /var/lib/docker/*`。
- **正常输出**：根分区与数据分区可用空间 ≥ 20%。
- **修复步骤**：清理已下载并完成安装后的旧压缩包缓存及超出保留期的过期本地备份（确认异机已存），检查 Docker 日志轮转配置。**严禁删除正在使用的数据库或对象存储卷！**
- **修复后验证**：`df -h` 确认恢复安全余量并重启受影响服务。

### 18. 升级/启动失败：`.env` 未加载或端口被占用
- **检查位置**：`ss -tulpn`、`config-check` 与编排目录文件列表。
- **正常输出**：所有端口无冲突，必需变量（尤其三大密钥）均已正确加载。
- **修复步骤**：确认 `.env` 与 `docker-compose*.yml` 处于同一目录且权限可读（原生为 `/opt/linketic/.env`）；如宿主机端口冲突，在 `.env` 修改对应发布端口而不要强杀其他网站服务；原生升级若提示缺少 `pg_dump`，先安装 `postgresql-client` 后安全重试。
- **修复后验证**：`doctor` 体检全部通过且 `/api/v1/meta` 返回预期版本。
