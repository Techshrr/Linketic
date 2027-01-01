# Linketic v1.6.5 · 常见问题与故障排查手册（18 项高频故障）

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

### 9. Google 登录/One Tap 失败、不弹出或 Turnstile 验证不通过
- **检查位置**：浏览器 Console 报错、Google Cloud OAuth 凭据页、后台「基础与品牌」四态提示与 Cloudflare Turnstile「主机名管理」。
- **正常输出**：Google 登录按钮与 Turnstile 正常加载并完成校验（One Tap 在无痕、屏蔽第三方 Cookie/FedCM 或主动退出登录/跨站接力短时抑制期间不自动弹出；关闭弹窗已不再写入冷却锁）。
- **修复步骤**：
  - **Google OAuth 与 One Tap**：在 Google 控制台「已获授权的 JavaScript 来源（Authorized JavaScript origins）」精确填入 **`https://app.<主域>`**（无末尾斜杠）；**若开启了官网首页 One Tap 展示，还须一并添加 `https://www.<主域>`**。在后台核对是否已勾选目标页面（`home` / `login` / `register`）且注册未暂停；若从 `v1.6.0` 升级且浏览器仍保留旧版 `lk_onetap_suppress=dismiss` 冷却 Cookie，清一次站点 Cookie 或用无痕窗口即可立即验证弹窗。普通 Google 登录按钮与邮箱密码登录始终独立可用。
  - **Cloudflare Turnstile**：在「主机名管理」中必须同时放行 **`app.<主域>`、`admin.<主域>`、`www.<主域>`** 三个子域名（仅填根域名不会自动放行独立子域）。
- **修复后验证**：刷新对应页面重试，若第三方人机验证异常可在后台 `/settings/captcha` 一键切回「内置图形验证码」。

### 10. 文件上传失败、Mixed Content 或 `SignatureDoesNotMatch`
- **检查位置**：浏览器 Console / Network、`bash ./docker-ctl.sh check` 输出及反向代理配置。
- **正常输出**：预签名分片 `OPTIONS` 返回 `204` 且 `PUT` 到 `https://s3.<主域>` 返回 `200`，响应头包含 `Access-Control-Allow-Origin: https://app.<主域>`、`Access-Control-Expose-Headers: ETag` 与 `ETag`。
- **修复步骤**：
  - **Mixed Content / 指向 `http://minio:9000`**：在 `.env`（或后台 `/settings/storage`）补齐 `S3_PUBLIC_HOST=s3.<主域>` 与 `S3_PUBLIC_ENDPOINT=https://s3.<主域>` 并重启 `core-api`/`worker`/`edge-router`/`gateway`；
  - **`SignatureDoesNotMatch`**：检查宝塔 Nginx / 1Panel OpenResty 的 `s3.<主域>` 站点是否严格保留 **`proxy_set_header Host $host;`**（严禁改写为 `127.0.0.1` 或 `minio:9000`）；
  - **大文件上传失败 / 无 ETag**：确认 `s3.<主域>` 反代已设 `client_max_body_size 512m;` 与 `proxy_request_buffering off;`，且未叠加重复 CORS 头；若用外置 R2/S3，确认桶 CORS 已配置 `ExposeHeaders: ["ETag"]`。
- **修复后验证**：重新上传测试文件确认直传 `https://s3.<主域>` 返回 `200` 并成功进入扫描。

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

### 18. 升级/回退/恢复/启动失败：`.env`、网关模式冲突、备份校验或端口被占用
- **检查位置**：`ss -tulpn`、`config-check` / `docker-ctl.sh check`、备份目录 `.meta.json` 及编排目录文件列表。
- **正常输出**：所有端口无冲突，必需变量（尤其三大密钥与 `GATEWAY_MODE`）均已正确加载，备份归档摘要一致。
- **修复步骤**：
  - **`.env` 与端口冲突**：确认 `.env` 与 `docker-compose*.yml` 处于同一目录且权限可读（原生为 `/opt/linketic/.env`）；如宿主机端口冲突，在 `.env` 修改对应发布端口而不要强杀其他网站服务；原生升级若提示缺少 `pg_dump`，先安装 `postgresql-client` 后安全重试。
  - **备份校验、来源核对或空库检查被拒绝（A1 / B3 / R1 / R6）**：确认 Docker 路线传给 `docker-ctl.sh verify-backup` / `restore` 的是 `./backups/linketic-pg-<时间戳>.dump` **普通文件而非目录**；若报 `.meta.json` 摘要不匹配，说明归档被替换或损坏，脚本已在写入前中止，须重新核对或换用有效备份；若为无 `.meta.json` 的旧档或第三方归档，需显式传入 `--sha256 <64位哈希>`。升级 `--external-backup` 或 `restore` 默认同时核对 `mode`/`database`/`source_host`/`source_port`（`.env` 目标库无法解析时 fail-closed 中止）；若因代理别名或异机迁机导致主机/端口变化，须显式传入 `--allow-source <host:port>` 或 `ALLOW_BACKUP_SOURCE_MISMATCH=YES`（仍强制核对 `mode`/`database`/`file`/`sha256`）。内置库恢复前优先执行 `bash ./docker-ctl.sh check-empty-db`（或按路线带显式 `-f <对应yml> --env-file .env -p "${COMPOSE_PROJECT_NAME:-linketic}"` 手工核验），查询失败或返回值非 `0` 立即停止恢复；外接库恢复被拒绝属安全保护，按 [11 · 备份、恢复和迁机](11-backup-restore-migration.md) 路线 C 人工执行。
  - **网关模式不一致或 `restart` 拒绝切换（A2 / R3 / R4）**：运行中 `gateway` 容器为 `tls`（占 `80/443`）而 `.env` 中 `GATEWAY_MODE=internal` 或误传 `USE_GATEWAY=0` 时，脚本会拒绝继续以防意外断网。旧版 TLS 升级请按第 12 章先核实容器模式（`docker ps`/`docker inspect`）→ 备份 `.env`（`cp -p .env .env.bak-gw && chmod 600 .env.bak-gw`）→ 仅对齐 `GATEWAY_MODE=tls` → 运行 `bash ./docker-ctl.sh check` 确认无冲突 → 再执行 `upgrade`（脚本的窄范围自动对齐仅在运行态为 `tls` 且显式传 `USE_GATEWAY=1` 且 `.env` 为旧默认 `GATEWAY_MODE=internal` 时于备份 `.env` 后触发，其他模式不一致一律拦截）。**`restart` 绝不切换或持久化网关模式**（即使传 `ALLOW_GATEWAY_MODE_SWITCH=YES` 也会拒绝）；确需刻意切换模式时，必须使用 `ALLOW_GATEWAY_MODE_SWITCH=YES USE_GATEWAY=<0|1> bash ./docker-ctl.sh up` 或 `apply-domain` 执行受控重建（重建失败自动还原 `.env` 备份）。
  - **回退 Schema 或 TLS 探针拦截（A3 / R2）**：`rollback` 仅允许同 Schema 或已验证有方向兼容窗口（`v10 → v9`）。若提示当前数据库 Schema 低于目标镜像（如 `v9 → v10`、`v0 → v10`），`rollback` 不会运行 `init` 执行增量迁移并已在切换前拒绝，请改走 `bash ./docker-ctl.sh upgrade <目标镜像>` 完成迁移；若提示数据库 Schema 高于兼容窗口（如 `v11 → v10`、`v12 → v9`），切勿强退，先停写并按第 11 章用升级前备份人工恢复数据库；使用本地自签 CA 演练 TLS 回退时通过 `GATEWAY_PROBE_CACERT` 指定 CA 证书，绝不使用 `curl -k`。
  - **升级概览显示磁盘「未知（待预检）」或预检报父挂载根缺失**：概览页保持严格只读（绝不自动建目录），目录未就绪或不可读时中性显示「未知（待预检）」属于正常保护；点击预检时若目标叶子目录缺失，系统会先检查预期父挂载根是否存在且可访问，父目录缺失将拒绝 `mkdir` 并直接报 `fail`（防止误写系统分区），请先确认数据盘已正确挂载或修正 `UPGRADE_DIR`。
  - **注册入口消失或提示协议加载失败**：公开注册实际生效状态 = 后台「基础与品牌」`allow_registration` 与「功能开关」`public_registration` 叠加，请同时核对两处开关（暂停注册不影响已有账号登录与找回密码）；注册/授权页提示法律协议加载失败时，可点击原地「重新加载协议」，若协议版本变化需重新勾选确认。
- **修复后验证**：`doctor` / `docker-ctl.sh check` 体检全部通过且 `/api/v1/meta` 返回预期版本。
