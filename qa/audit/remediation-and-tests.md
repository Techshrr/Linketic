# Linketic 1.0.1 · 整改追踪与回归验证清单（Wave 4 复核定稿）

- **审计基线**：`feat/phase2-audit-remediation`（基于 `main` @ `720a090ba4dd7cb5e38a385e6997b0129db59052`）
- **说明**：本清单逐项对应 Wave 2 [engineering-audit.md](file:///d:/Project/www.linketic.com/qa/audit/engineering-audit.md) 的 **37 项工程发现（P0=6, P1=18, P2=13）** 及 `ux-auditor` 的 **15 项 UI/UX 发现**。最终 Wave 4B 全量 E2E、CI `-race` 与重跑结果将在修复 `cmd/worker/main.go:270` 与回滚演练断言后统一回填。

## 一、工程 P0 整改追踪（6 项 + 1 项新引入编译阻断）

| 编号 | 问题描述 | 负责人 | 主要整改文件 | 独立复核状态 |
|---|---|---|---|---|
| ENG-P0-01 | 全局 `Idempotency` 位于鉴权前（跨用户共享 `anonymous`） | `go-backend` | `internal/httpapi/idempotency.go:75-106,348`、`httpapi_test.go` | **代码已闭环**（`TestIdempotencyPrincipalIsolationAndReports` PASS；注意跨版本回滚匿名键变更影响见 W4-P1-01） |
| ENG-P0-02 | `closing` 状态账号绕过 TOTP MFA | `go-backend` | `internal/auth/service.go:899-917`、`m2_security.go:875-930`、`m2_social_privacy.go:824-858` | **代码已闭环** |
| ENG-P0-03 | 封禁工作空间后短链仍照常分发 | `go-backend` + `edge-worker` | `internal/staff/m7_handlers.go:678-715`、`internal/edge/service.go:892`、`bio_serve.go:87` | **代码已闭环** |
| ENG-P0-04 | 运营后台 `/appeals` 双重断链（`/actions` vs `/decisions` + 字段丢弃） | `app-console` | `apps/admin/src/routes.tsx:257-274`、`StaffModulePage.tsx:78-120` | **代码已闭环** |
| ENG-P0-05 | `staffActDomains` 将 `release` 误置 `active` 且无缓存失效/入队 | `go-backend` | `internal/staff/m7_handlers.go:924-980` | **代码已闭环** |
| ENG-P0-06 | 生产第三方适配器与员工 SSO 全缺 | `go-backend` + `edge-worker` + `app-console` | `internal/adapter/{oauth,mail,threat,filescan,domain}/`、`internal/messaging/sns_verify.go`、`internal/billing/stripe_client.go`、`cmd/{core-api,worker}/main.go` | **部分闭环**（OAuth/SES/SNS/WebRisk/ClamAV/CF/Caddy/Stripe 均已实现真实适配器与协议单测，缺真实凭证；**员工 OIDC SSO 仍未实现**） |
| **W4-P0-01** | Wave 4A 新增 `file.purge` 误写 `fileW.S3`（应为 `fileW.Storage`） | `edge-worker` | `cmd/worker/main.go:270-271` | **已闭环并复验**（#209 改调 `fileW.Storage.DeleteObject` 并补纯标准库 SigV4 幂等单测；`worker.exe` 与 26/26 包全 PASS） |

## 二、工程 P1 整改追踪（18 项）

| 编号 | 问题描述 | 负责人 | 独立复核状态 |
|---|---|---|---|
| ENG-P1-01 | 认证/MFA/解锁无速率限制 | `go-backend` + `edge-worker` | **代码已闭环**（`internal/auth/ratelimit.go`、`staff/service.go`、`edge/unlock.go`） |
| ENG-P1-02 | `HandleVerifyMFA` 恢复码与 token 核销非同事务 | `go-backend` | **代码已闭环**（单事务 `FOR UPDATE`） |
| ENG-P1-03 | `privacyRequest(export)` 无 worker / `correct` 丢明细 | `go-backend` | **部分闭环**（`export` 已诚实返 `501`，`correct` 落通知；导出作业本身待建） |
| ENG-P1-04 | `HandleCreateAppeal` IDOR | `go-backend` | **代码已闭环**（`m2_social_privacy.go:912`） |
| ENG-P1-05 | `HandleClose` 未校验确认文本且不撤密钥/边缘 | `go-backend` | **代码已闭环**（`workspaces/m2_handlers.go:335-375`） |
| ENG-P1-06 | `HandleResendInvitation` 可复活过期邀请并绕席位 | `go-backend` | **代码已闭环**（`workspaces/m2_handlers.go:804-815`） |
| ENG-P1-07 | `HandleRestoreVersion` 缺创建者/状态/If-Match 校验 | `go-backend` | **代码已闭环**（`resources/m3_handlers.go:838-880`） |
| ENG-P1-08 | `HandlePreview` 泄露 `target_url` | `go-backend` | **代码已闭环**（`resources/m3_handlers.go:1009-1013`） |
| ENG-P1-09 | `HandleSaveBioDraft` 无体积上限与权限/`file_card` 复查 | `go-backend` | **代码已闭环**（`resources/m5_bio.go:658-703`，512 KiB） |
| ENG-P1-10 | `HandlePurgeFile` 非原子删 S3 与吞错 | `go-backend` + `edge-worker` | **已闭环并复验**（`files/service.go:804-875` 事务+`file.purge` outbox，`cmd/worker/main.go` 接通 `fileW.Storage.DeleteObject`，`worker.exe` 构建与测试全 PASS） |
| ENG-P1-11 | 取消订阅邮件 `action_url: ""` 必失败 | `go-backend` | **代码已闭环**（`billing/service.go:725`） |
| ENG-P1-12 | `receipt` 返沙箱 URL / 退款断链 | `go-backend` | **代码已闭环**（`billing/service.go:317-333`、`staff/m7_handlers.go:322-380`） |
| ENG-P1-13 | 后台 `mail`/`jobs`/`privacy` 空壳 / `flags` 无消费者 / `staffIdleTTL` 未检 | `go-backend` | **部分闭环**（`mail` 诚实返 `501`、`staffIdleTTL` Redis 已接；`HandleActJob`/`HandleActPrivacy` 与 `flags` 消费仍未闭环） |
| ENG-P1-14 | `editDomain` 缺审计与缓存失效 / Bio 无点击上报 | `go-backend` + `edge-worker` | **部分闭环**（`editDomain` 已闭环；Bio 保持无脚本严格 CSP 未注入 JS 上报） |
| ENG-P1-15 | `BioPage` 缺 3 种组件编辑器/假值/定时器泄漏 | `app-console` | **代码已闭环**（`apps/dashboard/src/pages/BioPage.tsx`） |
| ENG-P1-16 | 后台全模块缺分页/详情/筛选、退款随机 `request_id` | `app-console` | **部分闭环**（前端已接详情/固定 `request_id`/币种上限/筛选；后端列表仍 `next_cursor: nil`） |
| ENG-P1-17 | 硬编码 `18081`、假 `ETag`、定时器泄漏、社交绑定跳 `/login`、`/pricing` 404、官网过时文案 | `app-console` + `web-ui` | **代码已闭环**（全部 0 命中确认） |
| ENG-P1-18 | AT-065 回滚演练误标 M7 为 M8 且仅测健康+裸 SQL | `arch-db` | **已闭环并复验 PASS**（#211：`9a181eb[M7]`、`436ms`、**14/14 checks 全过**，如实标注 P0-01 `expected_security_diff` 与旧版自身幂等重放/409 冲突全绿） |

## 三、工程 P2 整改追踪（13 项）

| 编号 | 简述 | 状态 |
|---|---|---|
| ENG-P2-01 | `internal/edge` 测试清理 FK 噪音 | **已闭环**（`mustExec` 严格断言，实测 0 报错） |
| ENG-P2-02 | TXT 主机名 `_linketic-verify.` 与错误字段不一致 | **已闭环** |
| ENG-P2-03 | 统计导出同步写本地盘 / `TimeZone` / 可信代理 IP | **部分闭环**（`TRUSTED_PROXY_CIDRS` 已闭环；导出异步 S3 与时区待后续） |
| ENG-P2-04 | `FILESCAN_MODE` 与 `staging` 校验及密钥长度对齐 | **已闭环**（`config.go` 与 `release-gate.mjs` 一致） |
| ENG-P2-05 | `dr-drill.mjs` 去掉硬编码 `60`/`"2"` 并补断言 | **已闭环**（实测 **`passed: true`, RTO=5821ms**） |
| ENG-P2-06 | 删 `NewEdgeRouter` 死代码、`ERROR_BASE_URL`、扩展脱敏词表 | **已闭环** |
| ENG-P2-07 | 资源/文件上传校验、锁与防吞错 | **已闭环** |
| ENG-P2-08 | `VerifyEmail` 硬编码、`changePassword` 撤会话、`FinishSignup` 校验、`m6_keys` 节流 | **已闭环** |
| ENG-P2-09 | `staff` 登出 `Secure`、补 Go 单测 | **部分闭环**（`staff/m7_handlers_test.go` 与 `billing/stripe_client_test.go` 已补；`m6_keys`/`domains` handler 单测待补） |
| ENG-P2-10 | 举报/申诉处置通知与举报摘要 | **未完全闭环**（延期至真实邮件联调阶段） |
| ENG-P2-11 | Range 重试 `bytes=0-N` 重复计 `download` | **已闭环**（Redis `SetNX` 去重） |
| ENG-P2-12 | 前端英文枚举残留、URL 令牌 `replaceState`、错误态 | **代码已大幅闭环**（以 `ux-auditor` Wave 4B 复测为准） |
| ENG-P2-13 | `LegalDocPage` 内联 `onclick`、`QrCodeModal` SVG、`CopyField` 冗余三元 | **已闭环** |

## 四、UI/UX 15 项整改概况（对照 `qa/audit/ui-ux-report.md`）

- **P0-1（边缘暗色对比度 3.98:1）**：`edge-worker` 已统一对齐主站 `tokens.css` 暗色色板、按钮 `:active`、`hover: hover`、下划线（待 `ux-auditor` Wave 4B 截图复测确认 ≥4.5:1）。
- **P1-1 ~ P1-7（账单裸字节/空态泄漏/条款链接/定价页 404 与 768px 网格/后台裸枚举/字号 ≥12px/动效体系）**：`web-ui` 与 `app-console` 已逐项完成代码改动（`packages/ui`、`apps/web`、`apps/dashboard`、`apps/admin`）。
- **P2-1 ~ P2-7（图标卡堆叠、帮助中心宽度、登录图标、重复按钮、移动端 44px 触控热区）**：已完成代码改动，待 `ux-auditor` Wave 4B Playwright 120 组复测确认。

## 五、Wave 4 实测证据汇总（已定稿）

- **`pnpm run doctor` / `qa/validate.py` / `m0_static_audit.mjs`（`qa-verifier` #213）**：`23/23 [OK]`、5 个常驻 Docker 容器 `healthy`、契约校验 PASS（155 ops / 19 schemas / 37 中文消息）、静态安全审计 **0 阻断**（8 warnings）。
- **全仓构建与测试（`qa-verifier` #213）**：`go vet` 与 `go test -count=1 ./internal/...` **26/26 包全 PASS（0 FK 清理报错）**；`pnpm lint && pnpm typecheck && pnpm test && pnpm build` 全部 exit `0`（零 `>500 kB` chunk 警告，全部 5 个 Go 二进制重编通过）；M0–M2 集成回归 `22.495s` PASS。
- **`artifacts/qa/m8-dr-drill.json`**（`2026-12-25T06:06:21Z`）：**PASS**（快照 `1,697.3 KiB`，导出 `630 ms`，恢复+安全重放 **RTO = `5,821 ms`**，动态 60 表/Goose v2/189 空间/162 用户全一致，`deleted_grants_revoked: true`）。
- **`artifacts/qa/m8-rollback-drill.json`**（#211 / #213）：**PASS**（`prev_commit: 9a181eb` M7、`working_tree_dirty: true`、`rollback_switch_ms: 436 ms`、**14/14 checks 全过**，如实标注 P0-01 预期跨版本安全变更差异，旧版自身幂等重放与 409 冲突均通过）。
- **`artifacts/qa/m8-release-gate.json`**（`qa-verifier` #213）：按预期阻断，退出码 **`1`**（17 阻断项 / 3 提示项，含 `EMPTY_FILESCAN_MODE`）。
- **UI/UX Wave 4B 复检（`ux-auditor` #215，`artifacts/audit/ux-after/` 121 组）**：**PASS**（`impeccable audit` `14/20 → 18/20`、Nielsen `28/40 → 35/40`、`impeccable detect --json` `7 warning → 0`、`<12px` 字号 `48 → 0`、对比度 `<4.5:1` 实锤 `6 → 0`、`/pricing` 404 与客户认证页 401 **清零**、横向溢出与 `pageerror` 持续 `0 / 0`）。
- **Linux CI `-race` 验证**：待 PR #2 提交并由 GitHub Actions `ubuntu-latest` 实测后补记至最终交付报告。
