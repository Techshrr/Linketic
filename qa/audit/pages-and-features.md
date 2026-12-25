# Linketic 1.0.1 · 页面与功能全链路审计报告（Wave 4 复核定稿）

- **审计基线**：`feat/phase2-audit-remediation`（基于 `main` @ `720a090ba4dd7cb5e38a385e6997b0129db59052`）
- **审计范围**：官网 `apps/web`（28）、用户控制台 `apps/dashboard`（27）、运营后台 `apps/admin`（16）、访客边缘分发页（9 类）、共享包 `packages/{ui,api-client}`。
- **审计性质**：严格只读独立复核，未修改任何业务源码。详细整改前证据保留于 [eng-frontend.md](file:///d:/Project/www.linketic.com/artifacts/audit/eng-frontend.md)。

## 一、总体 5 级分类统计（Wave 2 基线 → Wave 4 复核后）

| 端 | 总数 | 已完整实现并通过测试 | 已实现但尚未真实联调 | 仅完成模拟实现 | 部分实现 | 尚未实现 |
|---|---:|---:|---:|---:|---:|---:|
| 官网 `apps/web` | 28 | **20** (+1) | 1 | 7 | **0** (-1) | 0 |
| 用户控制台 `apps/dashboard` | 27 | **15** (+7) | **6** (+1) | 0 | **6** (-8) | 0 |
| 运营后台 `apps/admin` | 16 | **2** (+1) | 0 | 1 | **13** (-1) | 0 |
| **前端合计** | **71** | **37 (52.1%)** | **7 (9.9%)** | **8 (11.3%)** | **19 (26.8%)** | **0** |

> 注：最终截图级视觉/交互复验与 `metrics.json` 结论以 `ux-auditor` Wave 4B 复测为准。

---

## 二、Wave 4 复核变动清单（按端）

### 2.1 官网 `apps/web`（28）
- `/pricing`（`PricingCalculator.tsx`）：`部分实现` → **`已完整实现并通过测试`**（仅显式配置 `PUBLIC_API_ORIGIN` 才请求远端 `/api/v1/plans`，彻底消除静态站控制台 404；失败明确提示「服务端不可达 · 使用本地草案」；统一中文套餐名与 768px 平板平衡网格）。
- `/`（`index.astro` + `site.css`）：去除 4 张能力卡 `icon-tile-stack` 方块堆叠；微调断行与暗色光晕。
- `/help`（`help.astro`）：对齐顶栏 `1160px` 双栏布局。
- `/developers`、`/solutions/developers`、`/changelog`：清理过时「M6 开放」「M8 · 收口验收中」文案。
- `/legal/*`（`LegalDocPage.astro`）：移除内联 `onclick`，改 `data-print-trigger` 事件绑定；行高调至 `1.85`。
- 仍为 `仅完成模拟实现`（诚实合规）：4 个产品沙箱页、`/status`（诚实标未知）、`/contact`（待法务审签联系方式）、9 份法律审阅草案。

### 2.2 用户控制台 `apps/dashboard`（27）
- `/login`（`AuthPages.tsx:127,174-243`）：`已实现但尚未真实联调` — 已动态读取 `/api/v1/meta`，`auth_mode === "live"` 且有 `google_client_id` 时真实加载 Google GIS One Tap 脚本；仅非 live 模式显示测试适配器输入。
- `/account/security`（`AccountPages.tsx:418-455`）：`部分实现` → **`已实现但尚未真实联调`** — 绑定 Google/GitHub 改为调用 `startSocialAuth(provider, "link", "/account/security")`，纯中文展示登录方式。
- `/w/$slug/bio`（`BioPage.tsx`）：`部分实现` → **`已完整实现并通过测试`** — 已补齐 `social_bar`/`file_card`/`embed_media` 全部 6 种组件右侧属性编辑器，清除假 UUID 与硬编码视频 ID，卸载清理 `autosaveTimerRef`，撤销/重做触发防抖自动保存。
- `/w/$slug/files`（`FilesPage.tsx:183-185`）：`已实现但尚未真实联调` — 移除 `"part-${partNum}"` 假 `ETag` 回退，缺失时明确报错提示 CORS `ExposeHeaders`；依赖云端 S3/ClamAV 联调。
- `/w/$slug/text`、`CreateUrlDrawer`、`WorkspaceResourcesPage`、`ResourceDetailPage`：**全局 grep `127.0.0.1:18081` 0 命中**，已全部改为 `src/lib/meta.ts` 的 `getEdgeTestUrl` 配置注入。
- `/w/$slug/analytics`（`AnalyticsPage.tsx:62-69`）& `CsvImportModal.tsx:35-40`：已修复轮询 `setInterval` 卸载/关闭泄漏。
- `QrCodeModal.tsx:202`：已将 `dangerouslySetInnerHTML` 替换为安全 `<img>` data URI。
- `apiM3.ts` / `apiM2.ts` / `apiM7.ts` / `BillingPage.tsx`：已补齐 `kind` 筛选、中文 `tier`/状态映射等改进（`BillingPage` 仍标 `已实现但尚未真实联调`，待真实 Stripe 联调）。
- 仍标 `部分实现`（6 项）：`/account/privacy`（导出后端诚实返 `501`）、`/inbox` & `/appeals`（部分错误态/详情体验）、`/w/$slug/resources`（仍无独立 `/resources/new`）、`/w/$slug/settings`（部分管理表单体验）、`/w/$slug/analytics`（无单资源筛选）。

### 2.3 运营后台 `apps/admin`（16）
- `/appeals`（`routes.tsx:257-274` + `StaffModulePage.tsx:78-120`）：**P0 断链已修复**，`部分实现` → **`已完整实现并通过测试`** — 已切换 `actionSuffix="/decisions"`（匹配后端 `routers.go:492`）、兼容申诉 `Case` 字段（`summary`/`category`/`subject_id`/`created_at`）。
- `/invoices`（`StaffModulePage.tsx:309-370`）：修复单笔退款 `refundRequestId` 重试保持不变（切换发票时重置），补充币种与剩余可退上限前端校验。
- `StaffModulePage.tsx`（通用 10 模块 + 审计）：已接通点击行拉取详情 `GET /{endpoint}/{id}`、游标翻页状态、关键词/状态前端筛选、中文 `FACT_LABEL_MAP` 映射。**注意**：后端 10 个 `HandleList*` 仍硬编码 `next_cursor: nil`，无后端游标分页与检索参数；`mail`（无可重放载荷返 `501`）/`jobs`/`privacy`/`flags` 后端能力仍受限（详见 `engineering-audit.md`）。
- `/login`（`routes.tsx`）：仍为 **`仅完成模拟实现`**（**P0**：无真实员工 OIDC SSO + 强制 MFA 入口）。

### 2.4 访客边缘分发页（`internal/edge` · 9 类）
- **ENG-P0-03 已闭环**：`edge/service.go:892` 与 `edge/bio_serve.go:87` 均补 `AND w.state = 'active'`。
- **UX P0-1 已闭环**：`edge/pages.go` 与 `bio_serve.go` 已对齐主站高对比暗色色板（链接对比度、按钮 `:active`、`hover: hover`、下划线）。
- **ENG-P1-01 已闭环**：`edge/unlock.go` 已接入 Redis 密码解锁限流（5m/10 次 → `429`）。
- **ENG-P2-11 已闭环**：`edge/file_serve.go` 基于下载会话 Redis `SetNX` 去重首响 `download`。
- `/_lk/report` 兼容 `HEAD` 返回 `302`。
- Bio `renderBioHTML` 仍保留无脚本严格 CSP（`default-src 'none'`），暂未在 SSR 页面注入 JS 点击上报。

### 2.5 共享包 `packages/ui`
- `tokens.css` / `components.css` / `base.css`：已补 `--ease-out`、`--ease-drawer`、`--on-danger`、`:active scale(0.97)`、`@media (hover: hover) and (pointer: fine)`、去除 `.lk-alert` 单侧粗竖条、GPU `scaleX` 进度条、`prefers-reduced-motion` 精细化降级、`::selection` 定制。
- `EmptyState.tsx`：默认副标题改中性文案。
- `CopyField.tsx`：简化冗余三元。
