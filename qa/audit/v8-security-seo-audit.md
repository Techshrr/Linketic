# Linketic V8 · 独立安全、权限、ClientIP、邮件模板与法律合规审计报告

- **审计对象**：`feat/phase2-audit-remediation`（V8 Wave 1 后端 + 迁移 004 + 双端工单 + 邮件美化 + 9 份法律文档，基于 #351/#352 交付）
- **审计性质**：严格只读独立代码审查（未修改任何业务源码，未在报告中输出任何密钥/口令值）
- **审查范围**：
  - `db/postgres/004_tickets_and_super_admin.sql`
  - `internal/httpapi/{client_ip,client_ip_test,middleware,routers}.go`
  - `internal/staff/{service,auth_captcha,m7_handlers,tickets,v8_tickets_test}.go`
  - `internal/adapter/mail/mail.go`、`product/mail/{layout.html,layout.txt,catalog.json}`
  - `product/legal/*.md`（全部 9 份）
  - 工作区修改与未跟踪文件敏感信息扫描

---

## 一、总体结论与发现统计

V8 Wave 1 整体工程质量较高，**未发现 P0 级阻断安全漏洞**，**未发现新增硬编码密钥/私钥/真实凭证泄漏**。ClientIP 信任边界、三面会话隔离、客户工单防 IDOR 与内部备注隔离、`super_admin` 防锁死与角色门禁、邮件 HTML 全量转义、9 份法律文档占位符/中文标题均通过实读验证。

同时定位到 **3 项 P1（安全边界/状态一致性/删除清理）**、**5 项 P2（审计/并发/可维护性瑕疵）** 和 **3 项建议**：

| 级别 | 数量 | 核心问题 |
|---|---:|---|
| **P0** | **0** | 无阻断级安全漏洞或凭证泄漏 |
| **P1** | **3** | ① `HandleActUser(delete)` 与 `HandleActWorkspace(delete)` 未同步撤销 `api_keys`/待处理邀请，且 `HandleActUser(delete)` 未置 `edge_changes` 或检查唯一团队 Owner；② `HandleTransitionStaffTicket` 中 `approve`/`reject` 缺少对 `curStatus` 的前置状态检查且 `reopen` 可直接绕过 `closed`；③ `HandlePatchStaffTicket` 未校验 `title`/`description` 长度上限与非空约束 |
| **P2** | **5** | ① `HandleCreateStaffTicket` 的 `related_kind`/`workspace_id`/`assigned_staff_id` 缺少存在性与白名单校验（外键错误返回 500 而非 400）；② `HandleActWorkspace(set_plan/update/delete)` 与 `HandleActResource(delete)` 未在审计中统一记录 `super_admin_override: true`；③ `HandleDecideReport` 中当 `reviewOfID != nil` 时重新查 `agent_id` 且无 `FOR UPDATE`、以及 `ticket_comments` 公开返回中 `author_id` 仅隐去了 staff 但 `HandleListCustomerTickets` 仍接受 `internal` 状态外的其他筛选静默忽略；④ `internal/staff/auth_captcha.go:173` `ensureStaffCSRFCookie` 传入了空 `&http.Request{}` 虽因 `rotate=true` 未出错但属脆弱写法，且 `resolveStaffPrincipal` 与 `RequireStaff` 重复查询 DB 逻辑；⑤ `internal/httpapi/client_ip.go:66` 将全部 RFC1918/ULA（`IsPrivate()`）视为可信代理且忽略了 `TRUSTED_PROXY_CIDRS` 显式配置（且未处理 IPv6 zone / 链接本地） |
| **建议** | **3** | ① `layout.html` 在部分不支持 `background-image: linear-gradient` 的旧版 Outlook 桌面端已备 `background-color` 兜底，但可补充 VML 圆角按钮增强；② `catalog.json` `ticket_replied` 邮件的 `reply_preview` 虽经 HTML 转义，建议明确提示敏感信息勿在工单正文传输；③ `PROGRESS.md` 与 `qa/audit/ui-ux-report.md` 含测试服务器 IP 记录，公开发布或开源前需脱敏核查 |

---

## 二、6 大重点核查逐项证据

### 1. 认证 / 会话隔离与安全响应头
- **18080 vs 18082 严格隔离**：
  - `internal/httpapi/routers.go:254,291-292`：客户口 18080 显式拦截 `/api/v1/staff*` 与 `/staff/auth*` 并返 404。
  - `internal/httpapi/routers.go:497,508`：员工口 18082 挂载 `RejectCustomerCookies`，拒绝客户会话/CSRF Cookie（403）。
  - `internal/httpapi/routers.go:593-612`：`/staff/auth/login` 与人机验证在全环境挂载；`dev-login` 仍严格限定 `deps.Config.IsDevOrTest()`。
- **CSRF 与 OriginCheck**：`internal/httpapi/middleware.go:75-169` — `OriginCheck` 拒绝非白名单写源；`CSRF` 恒定时间比对，并在任意方法下拦截 Bearer + 会话 Cookie 混用（400）。
- **新增安全响应头**：`internal/httpapi/middleware.go:37-45` — `SecurityHeaders` 已完整设置 `X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、`X-Content-Type-Options: nosniff`、`Permissions-Policy: camera=(), microphone=(), geolocation=()` 及 `Cache-Control: no-store`。
- **员工密码登录与防爆破**：`internal/staff/auth_captcha.go:220-264` — 真实 Argon2id 密码校验、人机验证（`captcha.SceneStaffLogin`）、Redis 限流（20/5min）与 15 分钟空闲超时 `lk:staff:seen:*`；`EnsureBootstrapSuperAdmin` 强制口令长度 12–128 字符且零硬编码密码。

### 2. ClientIP 信任边界（`internal/httpapi/client_ip.go`）
- **实测防线**：
  - `:19`：仅当 `RemoteAddr` 满足 `isTrustedProxyIP(remoteAddr)`（`IsLoopback() || IsPrivate()`）时才解析 `CF-Connecting-IP` → `X-Real-IP` → `X-Forwarded-For` 首个合法 IP。
  - `:50-63`：`parseIPToken` 限制长度 `<= 64`、拦截 `\r\n\t `（防 CRLF/头部注入），调用 `netip.ParseAddr` + `addr.Unmap()` 规范化 IPv4-mapped IPv6（防止 `::ffff:203.0.113.1` 绕过）。
  - `internal/staff/tickets.go:470-487`：`CreateCustomerTicketInput` 结构体**不含任何 IP 字段**，配合 `jsonx.DecodeStrict`（拒未知字段），客户绝无法在请求体自报 `created_ip`；服务端强制写入 `httpapi.ClientIP(r)`（`:516`）。
  - `internal/httpapi/client_ip_test.go:1-51`：已覆盖公网伪造头拒信、回环反代优先 `CF-Connecting-IP`、RFC1918 跳过非法注入值与 IPv6 提取。
- **发现的 P2 加固点**：`isTrustedProxyIP`（`client_ip.go:66`）无条件信任全部 `IsPrivate()`（RFC1918 + RFC4193 ULA），未复用 `config.TrustedProxyCIDRs` 精细收敛（在共享云内网 VPC 中若存在非反代节点直接连入应用端口，可能伪造代理头）；另 `netip.ParseAddr` 允许带 zone 的 IPv6（如 `fe80::1%eth0`），建议 `addr.Zone() != ""` 时拒绝。

### 3. 权限矩阵、防越权与防锁死

#### 3.1 `super_admin` Root 直通与防锁死
- `internal/staff/m7_handlers.go:53`（`requireAnyRole`）与 `internal/staff/service.go:423`（`requireReviewRole`）：`p.Role == "super_admin"` 正确直通全部员工端点。
- `db/postgres/004_tickets_and_super_admin.sql:7-22`：动态幂等移除 `moderation_actions` 上含 `reviewed_by` 的 CHECK 约束，保留服务层校验。
- `HandleDecideReport`（`service.go:599-608,679`）与 `HandleDecideAppeal`（`m7_handlers.go:208,243`）：普通员工触发 `409 self_review_forbidden`；`super_admin` 直通并写入 `super_admin_override: true`。
- `HandleTransitionStaffTicket`（`tickets.go:1252,1300,1322,1331`）：普通员工自提/自建单审批触发 `409 self_approval_forbidden`；`super_admin` 直通并写入 `super_admin_override: true`。
- **防锁死保护（严格生效）**：`HandleActStaff`（`m7_handlers.go:1999-2085`）禁止操作本人（`self_action_forbidden`）；在 `disable`、`delete` 与 `set_role` 降权前均在事务锁行下校验 `SELECT COUNT(*) FROM staff WHERE role = 'super_admin' AND active = true`，若 `<= 1` 强制拒绝并返回 `409 last_super_admin`。
- **非超管隔离**：`HandleActUser`（`:591`）、`HandleActWorkspace`（`:771`）、`HandleActResource`（`:976`）、`HandleActDomain`（`:1108`）、`HandleCreateFlag`（`:1606`）、`HandleDeleteFlag`（`:1675`）、`HandleActStaff`（`:2019`）、`HandleDeleteStaffTicket`（`tickets.go:1068`）均严格拦截非 `super_admin` 返回 `403 forbidden`。

#### 3.2 客户工单防 IDOR 与内部备注隔离
- `HandleListCustomerTickets`（`tickets.go:416`）：SQL 强制 `t.user_id = $1`。
- `HandleGetCustomerTicket`（`tickets.go:577`）：SQL 强制 `t.id = $1 AND t.user_id = $2`（越权返回 `404`）。
- `HandleCustomerTicketComment`（`tickets.go:641`）：`SELECT ... WHERE id = $1 AND user_id = $2 FOR UPDATE`（越权返回 `404`）。
- `listTicketComments(ctx, tid, false)`（`tickets.go:319`）：**强制 `AND internal = false`**，且 `:345` 对 `authorKind == "staff"` 隐去 `author_id`、`:348` 不下发 `meta`，绝不泄露内部备注、审批人 ID、员工邮箱或密码哈希。
- `HandleCreateCustomerTicket`（`tickets.go:498-503`）：可选 `workspace_id` 强制查询 `members(workspace_id, user_id)` 校验归属，非成员返 `403 forbidden`。

#### 3.3 改/删副作用核查
- `004_tickets_and_super_admin.sql:24-57`：已将 `staff_sessions` 改为 `ON DELETE CASCADE`，其余引用 `staff(id)` 的 6 处既有外键与新建 `tickets` 3 处外键全部为 `ON DELETE SET NULL`，删除测试/离职员工不破坏审计历史。
- `HandleActDomain(delete)`（`m7_handlers.go:1143-1166`）：正确拦截删除平台公共域（`wsID == nil || prov == "platform"`），并将自定义域地址置 `tombstone`、撤销 `access_grants`、写 `edge_changes(invalidate)` 并唤醒 Redis。
- `HandleActResource(delete)`（`m7_handlers.go:994-1020`）：正确软删并写 `edge_changes(invalidate)` 与唤醒 Redis。
- **P1 遗漏点（见下文详述）**：`HandleActUser(delete)`（`:654-666`）未撤销名下 `api_keys`/个人空间边缘资源；`HandleActWorkspace(delete)`（`:830-874`）未撤销 `api_keys` 与未接受邀请。

### 4. 邮件模板与 XSS 安全
- `product/mail/layout.html`（78 行）：响应式 580px 表格布局、钴蓝→青色 3px 顶条、`prefers-color-scheme: dark` 与 `color-scheme: light dark`、备用链接盒 `word-break:break-all`、防钓鱼安全提示页脚；**完整保留全部 9 个 `{{...}}` 占位符且无多余脚本/追踪像素/外部图片**。
- `product/mail/layout.txt`（15 行）：清晰纯文本降级版本。
- `product/mail/catalog.json`（40 条）：新增 `ticket_created`、`ticket_replied`、`ticket_resolved` 均含完整必需变量与纯简体中文文案。
- `internal/adapter/mail/mail.go:120-210`：所有渲染字段均经 `htmltpl.EscapeString` 全量转义，校验必填变量、防主题 CRLF、`action_url`/`support_url` 白名单域名与仅允许 `http/https`。
- **发信安全**：`internal/staff/tickets.go:127-163` 使用 `s.Cipher.Encrypt` 加密收件人邮箱并绑定 AAD `mail:<mail_id>`，通过事务 `outbox` 异步投递（受现有退信/投诉抑制表约束）。

### 5. 9 份法律文档合规核查（`product/legal/*.md`）
- 9 份文档（`abuse`/`aup`/`billing`/`cookies`/`dpa`/`privacy`/`retention`/`sla`/`terms`）全部重塑为结构清晰的国际化 SaaS 审阅稿，涵盖 GDPR / CCPA-CPRA / PIPL / DMCA / DSA 核心原则。
- **自动脚本核验结果**：
  - 英文开头 `##` 标题数：**`0 / 9`**（全部中文标题）。
  - `{{token}}` 占位符集合与 `README.md` 表格要求 **9/9 精确一致**。
  - 虚构认证/注册号/SLA 百分比扫描（`99.9%` / `99.99%` / `ISO 27001` / `SOC 2` / `HIPAA` / `PCI-DSS` / `营业执照` / `统一社会信用代码`）：**0 命中**。
  - 明文 `http://` 不安全链接扫描：**0 命中**。
- *说明*：全部 9 份文档仍为带占位符审阅草案（`apps/web/src/components/LegalDocPage.astro` 已保持 `noIndex={true}` 以兼容 `m8.final.spec.ts:45`），正式上线前须法务填齐占位符并审签。

### 6. 全仓库敏感信息扫描（零输出密码值）
- 全部未跟踪新增文件扫描（私钥头、`AKIA*`、`sk_live_*`、`sk_test_*`、`ghp_*`、`whsec_*`、测试服 IP）：**0 命中**。
- 全部已修改源码文件（`internal/`、`cmd/`、`product/`、`apps/`、`packages/`、`contracts/`、`ops/`）扫描：**0 命中**。
- 仅在文档 `PROGRESS.md`（8 处）与 `qa/audit/ui-ux-report.md`（11 处）命中既有测试服公网 IP 字符串（无密码、无私钥、无 Token）；若后续公开传播或对外共享仓库，建议统一脱敏。

---

## 三、发现明细与整改建议

### P1（3 项）

1. **V8-P1-01 · `HandleActUser(delete)` 与 `HandleActWorkspace(delete)` 清理副作用不完整**
   - 位置：`internal/staff/m7_handlers.go:654-666`（user delete）、`:830-874`（workspace delete）
   - 问题：`HandleActUser(delete)` 仅将 `users.state='closed'`、`auth_epoch+1` 与吊销 `sessions`，**未撤销该用户签发的 `api_keys`、未处理其名下个人空间资源下线**；`HandleActWorkspace(delete)` 置 `state='closed'` 并失效边缘资源，但**未撤销该空间全部 `api_keys` 与待接受 `invitations`**（对照 `workspaces/m2_handlers.go:355-360` 已撤销）。
   - 建议：在 `HandleActWorkspace(delete)` 事务内同步 `UPDATE api_keys SET revoked_at = now()` 与 `UPDATE invitations SET revoked_at = now()`；在 `HandleActUser(delete)` 中撤销该用户关联的 `api_keys`（及按策略冻结/提示其唯一拥有的团队空间）。

2. **V8-P1-02 · `HandleTransitionStaffTicket` 缺失状态机前置流转校验**
   - 位置：`internal/staff/tickets.go:1199-1325`
   - 问题：除 `approve`/`reject` 校验普通员工禁自批外，未校验当前状态 `curStatus` 是否允许目标动作（例如：可直接对 `closed` 工单执行 `approve`，或对 `open` 工单执行 `reject`；`resolved` 状态也可直接重复 `resolve` 并重复发送 `ticket_resolved` 邮件）。
   - 建议：建立轻量合法流转矩阵（如 `approve`/`reject` 仅限 `pending_approval`、`resolve` 不得重复发送 `resolved` 邮件），并在不合规流转时返回 `409 invalid_transition`（`super_admin` 若需强制 override 可显式记 `super_admin_override: true`）。

3. **V8-P1-03 · `HandlePatchStaffTicket` 缺少 `title`/`description` 长度与非空校验**
   - 位置：`internal/staff/tickets.go:1013-1025`
   - 问题：直接将 `strings.TrimSpace(*input.Title)` 与 `*input.Description` 写入 DB，未校验空标题或超长文本（对照 `HandleCreateStaffTicket` 已严格限制 2–120 / 5–4000 字符）。
   - 建议：复用创建时的长度与非空校验规则，拒绝空串与超限内容（400）。

### P2（5 项）

1. **V8-P2-01**：`HandleCreateStaffTicket`（`internal/staff/tickets.go:831-855`）未校验 `workspace_id`/`assigned_staff_id` 是否存在及 `related_kind` 白名单，不存在的 UUID 会触发 PostgreSQL FK 错误返回 `500` 而非 `400`。
2. **V8-P2-02**：`HandleActWorkspace`（`set_plan`/`update`/`delete`，`m7_handlers.go:876-883`）与 `HandleActResource`（`delete`，`:1020`）审计 `facts` 未统一写入 `super_admin_override: true`（建议与 `users`/`domains`/`flags`/`tickets` 对齐）。
3. **V8-P2-03**：`internal/staff/service.go:650-656` `HandleDecideReport` 查询 `agent_id` 回填时未加 `FOR UPDATE` 且存在无必要二次查询（可与 `:595` 合并）；`HandleListCustomerTickets` 遇到非法 `status`/`category` 参数静默忽略，建议记录或文档注明。
4. **V8-P2-04**：`internal/staff/auth_captcha.go:173` `ensureStaffCSRFCookie(w, &http.Request{}, true)` 传空请求体属脆弱写法，建议改为显式接收 `r` 或拆为 `issueStaffCSRFCookie(w)`；`resolveStaffPrincipal` 与 `RequireStaff` 存在重复查库代码可合并。
5. **V8-P2-05**：`internal/httpapi/client_ip.go:66` 无条件信任全部 `IsPrivate()`，建议后续对接 `config.TrustedProxyCIDRs` 并过滤 `addr.Zone() != ""`。

### 建议（3 项）

1. `product/mail/layout.html` 可在需要更佳兼容性时补充 Outlook 桌面端 VML 兜底（目前已有纯色 `background-color: #2563eb` 兜底，已可读可用）。
2. `product/mail/catalog.json` `ticket_replied` 模板可在正文或页脚提醒勿在回复中粘贴密码/密钥/Token。
3. 若仓库需对外开放或迁移，建议复核并脱敏 `PROGRESS.md` 与 `qa/audit/ui-ux-report.md` 中的测试服务器 IP 记录。
