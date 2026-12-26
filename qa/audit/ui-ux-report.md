# Linketic 全端 UI/UX 独立审查报告（Wave 2 · 整改前基线）

> **审查方法声明**：`Method: single-context audit + deterministic impeccable detect (live URLs) + Playwright 120 captures + pixel inspection`
> - 审查范围：全部 **10 类页面** × **桌面端 `1440×900` / 平板端 `768×1024` / 移动端 `390×844`** × **亮色/暗色主题**（共计 **120 组**截图与实时 DOM/CSS 采集）。
> - 依据规范：`impeccable`（`critique.md` / `audit.md` / `polish.md` / `craft-floor.md`）与 `emil-design-eng`（Design Engineering 交互动效与细节哲学）。
> - 权限声明：本报告仅基于只读审查与合成账号测试（`ux-audit-*@linketic.test`），未修改任何应用源码或既有验收文件；所有截图均不含真实凭证、Token 或用户隐私。

---

## 一、总览与健康评分

### 1.1 自动采集与检测指标汇总

| 指标 | 实测结果 | 说明 |
| --- | --- | --- |
| Playwright 采集总数 | **120 组** | 覆盖全部 10 类页面、3 种视口与亮暗双主题 |
| 横向溢出（`scrollWidth > clientWidth`） | **0 页** | 所有受测视口均无整页横向滚动条 |
| JS 运行时报错（`pageerror`） | **0 页** | 无未捕获异常 |
| 控制台错误（`console.error`） | **24 次** | 含非预期 **`404 /api/v1/plans`（5 次）**、未登录 **`401`（13 次）** 及预期 403/404 探测（6 次） |
| 非预期 HTTP ≥400 请求 | **18 次** | 详见第四章网络错误汇总 |
| 对比度不达标（WCAG AA `<4.5:1`） | **8 组** | **6 组实锤**：边缘访客页暗色模式链接 `3.98:1`；另 2 组为 `/_lk/report` 302 跳转体误报 |
| 超小字号（`<12px`） | **48 组** | 覆盖登录页 `11px`、控制台侧栏标签 `11px`、管理后台全部 7 页 `10px/11px` |
| `impeccable detect --json` 源码扫描 | `[]`（0 条） | 扫描 `packages/ui/src`、`apps/{web,dashboard,admin}/src`（注：静态无告警不代表布局合格） |
| `impeccable detect --json` 实时 URL 扫描 | **7 条 warning** | `/` `icon-tile-stack`（4 条）；`/pricing` `side-tab`（1 条）；`dashboard/login` `tiny-text`（1 条）；`admin/login` `side-tab` + `nested-cards`（2 条） |
| `lang="zh-CN"` / `alt` / 表单 `label` | **基本完整** | 仅 `/_lk/report` 302 重定向响应体无 `lang`（浏览器实际自动跳 `/abuse`） |

### 1.2 技术质量评分（对照 `impeccable audit.md`）

| # | 维度 | 得分 | 核心发现 |
| --- | --- | --- | --- |
| 1 | Accessibility（无障碍） | **2.5 / 4** | 边缘页暗色链接对比度 `3.98:1` 不达标；多处 `10px–11px` 极小字号；移动端部分按钮/链接低于 `44px`；`prefers-reduced-motion` 使用全局 `0.01ms` 一刀切禁用 |
| 2 | Performance（性能） | **3.5 / 4** | 分包清晰无重型冗余依赖；仅 `FilesPage` 上传进度条与 `QuotaBar` 动画 `width` 布局属性（可改 `scaleX`） |
| 3 | Theming（主题与令牌） | **2.5 / 4** | 控制台/官网共用 `tokens.css` 质量良好；但**边缘访客页使用另一套暗色色板**（`#0f172a` vs `#10141c`）；`.lk-btn-danger` 硬编码 `#fff`/`#2b060c` |
| 4 | Responsive Design（响应式） | **3.0 / 4** | **0 横向溢出**；但 `/pricing` 平板 `768px` 呈现 `3+2` 网格空洞，管理后台 `users` 页长 UUID 折 4 行严重拉长表格，移动端 tab/页脚链接触控高度 `24px–38px` |
| 5 | Implementation Integrity（实现一致性） | **2.5 / 4** | `EmptyState` 默认短链文案泄漏到账单与 API Keys 空态；账单页裸露原始字节 `1,000,000,000`、`PRO` 与 `(BILLING_MODE=fixture)`；官网与控制台套餐中英混用；注册页条款无链接 |
| **总分** | | **14 / 20** | **Good（局部关键缺陷需在 Wave 3 定向收敛）** |

### 1.3 Nielsen 十大启发式评分（对照 `impeccable critique.md`）

| # | 启发式原则 | 得分 | 关键问题 |
| --- | --- | --- | --- |
| 1 | 系统状态可见性 | 3 / 4 | 审核中/上传队列/主题状态清晰；但 `/pricing` 控制台静默报错 404 `/api/v1/plans` 且后台 403 仍保留右侧详情占位提示 |
| 2 | 匹配现实世界与用户语言 | 2 / 4 | 多处暴露内部工程术语：`closing`、`auth_epoch=1`、`(BILLING_MODE=fixture)`、`(dnd-kit 拖动 + 键盘排序)`、`UUIDv5`、`暂存 Lite 意图` |
| 3 | 用户控制与自由 | 3 / 4 | 抽屉支持 ESC、删除有二次确认、邮箱验证防预取设计优秀；注册页无法点击查阅服务条款与隐私告知 |
| 4 | 一致性与标准 | 2 / 4 | 按钮 `:active` 不一致（`scale(0.97)` vs `translateY(1px)`）；套餐命名跨端不一致；暗色色板边缘端与主站分裂 |
| 5 | 错误预防 | 3 / 4 | 表单校验、幂等键、防自审提示完备；资源库/Bio 空态存在重复的主操作按钮且命名不一 |
| 6 | 识别而非回忆 | 3 / 4 | 导航与状态徽章清楚；登录页 Google/GitHub 按钮缺品牌图标；文件页域名下拉框缺语义标签 |
| 7 | 灵活性与效率 | 3 / 4 | Bio 支持键盘排序、表格有列开关；管理后台列表缺搜索/筛选与 sticky 详情栏，长 UUID 换行降低扫描速度 |
| 8 | 美学与极简设计 | 3 / 4 | 整体克制干净、专业度高；首页 `icon-tile-stack`、`.lk-alert` `side-tab` 竖条、后台 `nested-cards` 与 `/help` 左偏宽距需精简 |
| 9 | 错误恢复 | 3 / 4 | 错误信息大多给出简体中文说明与下一步；`/pricing` 与 `/login` 未登录探测应避免制造无意义的浏览器红色控制台 404/401 |
| 10 | 帮助与文档 | 3 / 4 | 帮助中心、法律草案、API 文档内容扎实；帮助中心容器宽度与页头不对齐，法律条款占位符行高偏紧 |
| **总分** | | **28 / 40** | **Good（已具备高质量产品骨架，通过 P1/P2 精细打磨可跃升至 34+）** |

---

## 二、十维度逐项评审

1. **视觉层级**：首页 Hero、定价表、控制台概览、举报详情与 API 文档主次分明；但首页 H1「一个链接，分享网址、/文件、文本和主页。」逗号悬挂、副标题出现孤字（「录。」「容。」「弹/回」），`/help` 的 `780px` 居中容器导致左边缘与 `1160px` 顶栏 Logo 严重错位，削弱了整站网格锚定感。
2. **字体与字号**：中文系统字体栈清晰、数字使用 `tabular-nums`（做得很好）。但存在 **48 组页面 `<12px` 字号**，包括登录页适配器提示 `11px`、控制台侧栏标签 `11px`、管理后台侧栏角色标签 `10px` 与详情 `<dt>` 标签 `11px`，在高分屏与暗色环境下辨识吃力。
3. **图标**：主站统一采用 `lucide-react` 线性图标，描边一致。缺失点：登录页 `Google 登录` / `GitHub 登录` 按钮纯文字无品牌 SVG 标识；公开 Bio 主页外链箭头仍使用 Unicode 字符 `↗`（`bio_serve.go:325`），未与 SVG 图标体系对齐。
4. **色彩与对比度**：亮色模式主色 `#1649c6` 对比鲜明克制。核心缺陷：边缘端（`internal/edge/pages.go`、`bio_serve.go`）使用另一套暗色色板（`#0f172a` / `#1e293b` / `#3b82f6`），其中暗色模式下链接 `举报异常链接` 对卡片背景对比度仅 **`3.98:1`**（低于 WCAG AA `4.5:1`）。`.lk-btn-danger` 硬编码 `#fff` 与 `#2b060c` 未收口至 `tokens.css`。
5. **间距与对齐**：`--s1`–`--s12` 间距标尺一致，留白克制。需修正处：控制台资源库筛选栏与操作按钮在 `1440px` 折成不对称两行；数据分析页 `包含机器人流量` 复选框与左侧下拉框基线不齐；开发者页权限勾选框 7 项成 2 列左下孤儿且 `resources.read` 说明文字换行；管理后台 `reports` 页状态下拉框被拉至 ~800px 宽。
6. **布局与容器**：后台管理面 `users` 页左侧长 UUID 被挤压成 4 行，导致行高暴增且列表极长；右侧详情面板未 `sticky`，滚动时空白大片；无权 403 状态（`invoices`）与空列表状态（`flags`）右侧仍展示「请选择左侧记录」造成语义冲突。
7. **组件一致性**：最典型的系统级问题是 **`EmptyState` 默认副标题硬编码了短链文案**（「点击下方按钮创建第一条记录，创建后可随时编辑、复制或暂停。」），直接泄漏到了**账单发票**与**API Keys** 空状态中。此外，`.lk-alert` 使用 `border-left-width: 3px` + 圆角 `8px`（`impeccable` `side-tab` 警告），后台登录页将 Alert 嵌入卡片触发 `nested-cards` 警告，首页 4 张能力卡触发 `icon-tile-stack` 警告。
8. **交互与动效（`emil-design-eng` 专项）**：值得肯定的是源码中**未发现 `transition: all`** 与 **`scale(0)` 入场**，也无 `ease-in`。但存在 5 项明显打磨空间：① `.lk-btn:active` 用 `translateY(1px)` 而 `.lk-icon-btn:active` 用 `scale(0.97)`，按压反馈不统一；② `.dash-nav-link`、`.adm-nav-item`、`.composer-tab`、`.segmented-btn`、边缘端 `button` 均无 `:active` 反馈；③ `--ease-standard: cubic-bezier(0.2, 0, 0, 1)` 偏弱，未采用更干脆的 `--ease-out: cubic-bezier(0.23, 1, 0.32, 1)`；④ **全站零处 `@media (hover: hover) and (pointer: fine)`** 包裹 hover，移动端点击易出现黏滞 hover；⑤ `prefers-reduced-motion` 使用全局 `0.01ms !important` 粗暴抹除，破坏了透明度/色彩状态过渡反馈；⑥ `FilesPage` 与 `QuotaBar` 动画 `width` 属性而非 GPU `transform: scaleX()`；⑦ `.lk-table-col-menu`、`.lk-dialog`、`.dash-drawer-panel` 缺乏克制的 `transform-origin` / 过渡动画。
9. **暗色模式**：官网、控制台、管理后台暗色表现整体稳定和谐，层次明确，无纯黑刺眼背景。唯独边缘访客页（`pages.go` 与 `bio_serve.go`）暗色色板脱节且对比度不足 `4.5:1`，且官网首页暗色 Hero 顶部光晕几乎不可见。
10. **响应式适配**：**120 组采集中 `0` 横向溢出**，移动端抽屉与排版基础稳固。但仍有三处明显优化点：① `/pricing` 在 `768px` 平板呈现 `3+2` 网格空洞；② 移动端多个导航/tab/分段按钮/页脚链接高度低于 `44px`（`24px–38px`）；③ 管理后台移动端副标题 `Linketic 独立管理面（完整 9 大…` 被截断且与实际 14 个菜单不符。

---

## 三、`emil-design-eng` 必选对照表（Before / After / Why）

> Wave 2 阶段 `After` 列为建议整改目标与预期效果；Wave 4 复检后将补填实测结果与对比截图。

| Before | After | Why |
| --- | --- | --- |
| `packages/ui/src/styles/tokens.css`: `--ease-standard: cubic-bezier(0.2, 0, 0, 1)` | 新增 `--ease-out: cubic-bezier(0.23, 1, 0.32, 1)`、`--ease-drawer: cubic-bezier(0.32, 0.72, 0, 1)` 并用于交互入场/切换 | 原内置曲线收尾偏弱，更强的 ease-out 让按钮、抽屉与下拉菜单响应更利落 |
| `components.css:123`: `.lk-btn:active { transform: translateY(1px); }` 与 `.lk-icon-btn:active { transform: scale(0.97); }` 不一致 | 统一可按压按钮与 `.lk-btn` 为 `transform: scale(0.97)`（`140ms var(--ease-out)`），并补充 `.composer-tab`、`.segmented-btn`、`.dash-nav-link`、`.adm-nav-item` 与边缘端 `button` 的 `:active` 态 | 统一的物理缩放按压手感让整个产品的每次点击都有即时、可信的触觉反馈 |
| 全站 `packages/ui` / `apps/*` 零处 `@media (hover: hover) and (pointer: fine)` | 将所有非焦点态 `:hover` 视觉位移/高亮包裹于 `@media (hover: hover) and (pointer: fine)` | 防止触控设备（手机/平板）点击后触发虚假的黏滞 hover 态 |
| `packages/ui/src/styles/base.css:103`: `@media (prefers-reduced-motion: reduce)` 下全局 `transition-duration: 0.01ms !important` | 移除全局 `0.01ms` 一刀切抹除，改为保留短时 `opacity`/`color` 过渡、仅关闭 `transform`/`spin`/位移类动画 | `impeccable audit.md` 明确要求：减少动效不等于毁灭一切有用的状态切换反馈 |
| `components.css:430`: `.lk-alert { border-left-width: 3px; border-radius: 8px; }`（`side-tab`） | 改为四周 `1px` 语义色低透明边框 + 柔和背景色底 + 左侧图标区分严重度，移除单侧粗竖条 | 消除 `craft-floor.md` 明令拒绝的 `side-tab` 样式习气，让告警条更克制现代 |
| `components.css:186,191`: `.lk-btn-danger` 硬编码 `color: #fff` / `#2b060c` | 在 `tokens.css` 新增 `--on-danger`（亮色 `#fff` / 暗色 `#2b060c`）令牌并引用 | 保持全部色彩 100% 由语义令牌驱动，避免暗色/主题扩展漂移 |
| `components.css:1007`（`.lk-table-col-menu`）无过渡直接显隐 | 添加 `transform-origin: top right` 与 `scale(0.96) + opacity` → `scale(1) + opacity`（`150ms var(--ease-out)`） | Popover 须从触发源自然展开，禁止突兀闪现或从 `center`/`scale(0)` 弹出 |
| `FilesPage.tsx:369` & `QuotaBar.tsx`: `transition: width` | 改为 `transform-origin: left; transform: scaleX(var(--progress)); transition: transform 180ms var(--ease-out)` | 只动画 GPU 合成属性 `transform`/`opacity`，避免反复触发布局重排（layout thrash） |
| `internal/edge/pages.go` & `bio_serve.go`: 独立暗色色板（链接 `#3b82f6` on `#1e293b` 仅 `3.98:1`） | 同步 `tokens.css` 色板（暗色 `--bg: #10141c`、`--card: #171e2a`、`--brand: #a0bbff`，对比度 **`>8.5:1`**）并给 `button` 加 `transition` 与 `:active` | 统一跨表面视觉语言并彻底修复访客页暗色模式 WCAG AA 对比度违规 |
| `base.css`: 缺浏览器默认表层定制（`::selection`、`caret-color`、滚动条） | 从品牌令牌派生 `::selection { background: var(--brand-soft); color: var(--fg); }` 与 `caret-color: var(--brand)`，并优化暗色滚动条配色 | `craft-floor.md` 指出：选中文本、光标等浏览器默认面是区分「拼装页」与「精造产品」的关键信号 |
| 首页 `index.astro` 4 张能力卡使用 `36×36` 圆角方块图标垂直堆叠在 `h3` 上方（`icon-tile-stack`） | 改为图标与 `h3` 水平并排（或去方块底框的轻量线稿图标），强化标题与文案节奏 | 消除 AI 通用模板卡片感，让首页 4 类能力排版更具 Linketic 自身编辑感 |
| `AuthPages.tsx`: Google/GitHub 按钮纯文字、密码显隐按钮占外侧宽位、底部说明 `11px` | 增加标准品牌单色/官方简洁 SVG 图标与「或使用第三方账号」分隔线；密码显隐改输入框右侧内嵌图标按钮；说明升至 `12px` | 提高认证流程辨识度、可信度与移动端输入区横向利用率 |

---

## 四、控制台报错、网络错误与溢出检测汇总

### 4.1 控制台与网络错误明细

| 来源页面 | 状态/错误 | 次数 | 性质 | 定位与建议 |
| --- | --- | --- | --- | --- |
| 官网 `/pricing` | `HTTP 404` `http://127.0.0.1:4321/api/v1/plans` | 5 | **非预期（P1）** | `PricingCalculator.tsx:96` 在静态预览域盲请求 `/api/v1/plans` 触发浏览器红色 404；应仅在配置了 `PUBLIC_API_ORIGIN` 时请求，否则直接使用构建期注入的 `product/plans.json` |
| 控制台 `/login` `/register` `/forgot-password` `/verify-email` | `HTTP 401` `http://127.0.0.1:5173/api/v1/me` | 11 | **非预期体验噪声（P2）** | `AuthProvider` 在未登录认证页加载时直接打 `/api/v1/me` 导致每次都打印红色 401；可在认证路由或仅在 `/api/v1/auth/bootstrap` 返回 `authenticated: true` 后再请求 `/me` |
| 后台 `/login` | `HTTP 401` `http://127.0.0.1:5174/api/v1/staff/bootstrap` | 2 | **预期鉴权探测（可优化 P2）** | 未登录返回 401 属安全隔离正常行为；若希望控制台干净，可由 bootstrap 返回 `{authenticated:false}`（200）替代 401 |
| 官网 `/nonexistent-ux-audit-404` | `HTTP 404` 文档自身 | 5 | **预期行为** | 404 测试页正常返回 404，样式正常 |
| 后台 `/invoices`（以 `security` 角色访问） | `HTTP 403` | 1 | **预期行为** | RBAC 正常拦截（UI 需隐藏右侧误导性详情提示） |
| 边缘端 `s.gojet.test/_lk/report` | 302 跳转体 `<a href="/abuse">Found</a>.` | 2 | **误报（脚本未跟随跳转）** | 实测 `curl -D -` 返回 `302 Found -> Location: http://127.0.0.1:4321/abuse`，浏览器用户可正常打开官网举报页；仅 `HEAD /_lk/report` 返回 `405`（可顺带兼容） |

### 4.2 横向溢出检测汇总

- **全量 120 组采集（`1440×900` / `768×1024` / `390×844`，亮暗双主题）横向溢出数：`0`**。
- 潜在窄屏风险点：`PricingCalculator.tsx:246` 年付副标题加了 `white-space: nowrap`，虽在 `1440px` 当前数值下未溢出，但若金额更长或字体放大至 125% 时需允许合理断行或缩短前缀。

---

## 五、按优先级分级的 Executable 整改清单

### P0（阻断 / 严重无障碍与一致性缺陷）

| # | 问题 | 精确位置 / 路由 | 负责人 | 整改要求 |
| --- | --- | --- | --- | --- |
| P0-1 | **边缘访客页暗色模式链接对比度不达标（`3.98:1 < 4.5:1`）**且暗色色板与主站分裂 | `internal/edge/pages.go`（`commonPageCSS`、`renderStatusPage` 等）、`internal/edge/bio_serve.go`（`#0f172a`/`#1e293b`/`#3b82f6`） | `edge-worker` | 同步 `packages/ui/src/styles/tokens.css` 亮暗色板（暗色 `--bg:#10141c`、`--card:#171e2a`、`--ink:#f2f5fa`、`--muted:#b6c3d6`、`--brand:#a0bbff`），确保全部文字与链接对比度 `≥ 4.5:1`；给 `button` 加 `transition` 与 `:active { transform: scale(0.97) }`；并将 Bio 外链 `↗` 改为轻量内联 SVG 图标 |

### P1（显著影响可用性、信任感与跨端一致性）

| # | 问题 | 精确位置 / 路由 | 负责人 | 整改要求 |
| --- | --- | --- | --- | --- |
| P1-1 | **账单页配额裸露原始字节整数**（`0 / 1,000,000,000`、`0 / 10,000,000,000`）、目标套餐下拉显示纯英文 `PRO`、暴露内部变量 `(BILLING_MODE=fixture)` | `apps/dashboard/src/pages/BillingPage.tsx`（`/w/$slug/billing`） | `app-console` | 对存储空间/分发流量指标按十进制格式化为 `GB`/`MB`/`TB`/`B`（与官网 `/pricing` 口径一致）；套餐下拉用简体中文名；沙箱提示文案改为面向用户的「当前为本地沙箱计费模式，不会产生真实扣款」 |
| P1-2 | **`EmptyState` 默认副标题泄漏短链文案到账单与 API Keys** | `packages/ui/src/components/EmptyState.tsx`、`apps/dashboard/src/pages/BillingPage.tsx`、`apps/dashboard/src/pages/DevelopersPage.tsx` | `web-ui` + `app-console` | 修改 `EmptyState` 默认描述为中性提示（如「当前暂无记录」），并在 `BillingPage`（「暂无发票记录」）与 `DevelopersPage`（「还没有签发 API 密钥」）显式传入准确文案 |
| P1-3 | **注册页无法点击阅读所同意的服务条款与隐私告知** | `apps/dashboard/src/routes.tsx`（`RegisterPage`） | `app-console` | 将勾选框内「服务条款」「隐私告知」变为新标签页可点击链接（指向官网 `/legal/terms`、`/legal/privacy`），并消除副标题孤字「容。」 |
| P1-4 | **官网 `/pricing` 控制台固定报 404 `/api/v1/plans`** + 套餐中英混用与工程化按钮文案 + 平板 `768px` 3+2 网格空洞 | `apps/web/src/components/PricingCalculator.tsx`、`apps/web/src/styles/site.css`（`/pricing`） | `web-ui` | 仅在显式配置 API 基址或确认代理存在时请求 `/api/v1/plans`（消除每次进页红色 404）；统一中文套餐名（`免费版`、`轻量版`、`专业版`、`商业版`、`企业版`），按钮改为自然文案；优化 `768px` 为 `repeat(2, minmax(0, 1fr))` 并收拢企业版整行展示或平衡布局；去掉「（十进制 GB / TB）」技术括注移至表注 |
| P1-5 | **管理后台 `users` / `flags` / `invoices(403)` 列表可读性与空/无权状态缺陷** | `apps/admin/src/pages/StaffModulePage.tsx`、`apps/admin/src/pages/ReportsPages.tsx`（`/users`, `/reports`, `/flags`, `/invoices`） | `app-console` | 补充 `closing -> 注销冷静期` 等中文状态映射；`facts` 摘要格式化为清晰中文标签而非 `auth_epoch=1 · email_masked=...`；为 ID 列设置合理 `min-width` + 省略/等宽复制，避免 4 行折行拉长表格；右侧详情栏加 `lg:sticky lg:top-6`；403 无权态隐藏右侧「请选择左侧记录」占位；`ReportsPages` 筛选下拉框限制宽度 `max-w-[220px]`；去掉 `（<code>{row.category}</code>）` 与 `（<code>{row.state}</code>）` 双语冗余 |
| P1-6 | **全站 48 组 `<12px` 超小字号**（10px 角色徽标、11px 标签与提示） | `apps/admin/src/components/AdminShell.tsx:141`、`apps/admin/src/routes.tsx:55`、`apps/admin/src/pages/ReportsPages.tsx`、`apps/admin/src/pages/StaffModulePage.tsx:296`、`apps/dashboard/src/components/DashboardShell.tsx:120,171`、`apps/dashboard/src/pages/AuthPages.tsx:501`、`apps/dashboard/src/pages/BioPage.tsx:178,853,905` | `app-console` | 统一将 `text-[10px]` / `text-[11px]` 提升至 `text-xs`（`12px`）或 `13px`，保证高分屏与暗色模式可读性 |
| P1-7 | **动效与交互底层规范统一**（`--ease-out`、`:active` 一致性、`hover: hover` 保护、`prefers-reduced-motion`、去掉 `side-tab`） | `packages/ui/src/styles/tokens.css`、`base.css`、`components.css`、`apps/web/src/styles/site.css`、`apps/dashboard/src/index.css`、`apps/admin/src/index.css` | `web-ui` | 按第三章对照表统一曲线、按压缩放、触控媒体查询保护、减弱动效策略、`.lk-alert` 去单侧粗竖条、新增 `--on-danger` 与 `::selection`/`caret-color` 浏览器表面定制，并将 `QuotaBar`/`FilesPage` 宽度动画改为 `transform: scaleX()` |

### P2（体验打磨、排版细节与工程文案清理）

| # | 问题 | 精确位置 / 路由 | 负责人 | 整改要求 |
| --- | --- | --- | --- | --- |
| P2-1 | **官网首页 `icon-tile-stack` 模板感与断行孤字** | `apps/web/src/pages/index.astro`、`apps/web/src/styles/site.css` | `web-ui` | 4 张能力卡改为图标与标题水平并排（或去底框轻量图标）；微调 H1 与副标题 `max-width` / `text-wrap: balance` 避免「录。」等孤字悬挂；暗色 Hero 顶部光晕微调可见度 |
| P2-2 | **帮助中心内容与顶栏网格错位** | `apps/web/src/pages/help.astro`、`apps/web/src/styles/site.css`（`.doc-page`） | `web-ui` | 将 `.doc-page` 外层改为与顶栏一致的 `1160px` 左对齐或侧栏目录+正文阅读布局，消除左右大面积失衡空隙 |
| P2-3 | **登录页第三方入口缺乏品牌图标、文案断行与认证页 401 控制台噪声** | `apps/dashboard/src/pages/AuthPages.tsx`、`apps/dashboard/src/lib/auth.tsx` | `app-console` | 为 Google / GitHub 登录按钮补充标准简洁内联 SVG 图标与「或使用第三方账号」分隔线；密码显隐改输入框内嵌按钮；调整副标题断行；认证页初始化避免无意义红色 401 控制台报错；明确顶栏「返回官网」与「返回控制台」区分 |
| P2-4 | **资源库、Bio、文件页空态与文案细节** | `apps/dashboard/src/pages/WorkspaceResourcesPage.tsx`、`BioPage.tsx`、`FilesPage.tsx`、`AnalyticsPage.tsx`、`DevelopersPage.tsx` | `app-console` | ① 资源库空态去掉重复的 `+ 新建短网址` / `+ 新建第一条短网址` 双主按钮，筛选工具栏整理成对齐的一行/两区；② Bio 页去掉内部库名 `(dnd-kit 拖动 + 键盘排序)` 与重复新建按钮；③ 文件页为域名下拉补充标签与拖拽上传提示区；④ 数据分析页对齐 `包含机器人流量` 复选框垂直基线；⑤ 开发者页 7 个 scope 勾选框防换行并均衡排版 |
| P2-5 | **运营后台开发态文案清理与顶栏徽章去重** | `apps/admin/src/routes.tsx`、`apps/admin/src/components/AdminShell.tsx`、`apps/admin/src/pages/StaffModulePage.tsx` | `app-console` | 修正「完整 9 大菜单已就绪」（实际 14 个菜单）并去掉移动端截断副标题；顶栏徽章去掉重复显示的角色名（`local-dev:security` 旁不再重复 `security`）；功能开关页去掉 `UUIDv5`/`expected_version` 开发术语；后台 `/login` 外层卡片去嵌套告警条 |
| P2-6 | **移动端触控目标补强（`24px–38px` → `≥44px`）与 `HEAD /_lk/report` 兼容** | `apps/web/src/styles/site.css`、`internal/edge/router.go` | `web-ui` + `edge-worker` | 移动端（`<768px`）`.composer-tab`、`.segmented-btn`、`.page-subnav-link`、`.help-toc a`、`.site-footer-links a`、`.composer-advanced-toggle` 提高点击热区至 `min-height: 44px`；`/_lk/report` 顺带支持 `HEAD` 返回 302 避免误报 405 |
| P2-7 | **法律条款占位符行高呼吸感与后台 popover 入场过渡** | `apps/web/src/styles/site.css`（`.legal-body`）、`packages/ui/src/styles/components.css`（`.lk-table-col-menu` / `.lk-dialog`） | `web-ui` | 法律正文 `line-height` 调至 `1.85` 避免 `{{...}}` 虚线徽章粘连；下拉菜单补 `transform-origin: top right` 与 `scale(0.96)` 轻量过渡 |

---

## 六、值得保留的优势（Positive Findings）

- **全端 0 横向溢出、0 `pageerror`**：120 组桌面/平板/手机实测无任何布局崩裂或脚本异常。
- **克制、成熟的 SaaS 视觉基线**：亮暗双主题配色稳重专业，无浮夸渐变字、玻璃拟态滥用或霓虹发光，严格遵循简体中文无语言前缀规范。
- **安全与隐私交互设计扎实**：邮箱验证页防预取设计、密码管理器兼容与 15–128 位提示、API Key 单次明文展示警告、匿名举报免登录回执、公开 Bio 防 XSS 转义与外链视频不自动加载 iframe、管理后台独立会话隔离提示均清晰到位。
- **数据展示诚信克制**：定价明确标示草案、数据分析页明确标示 UTC 口径与估算值、无虚假客户 Logo / SLA / 认证背书。
- **代码洁净度高**：全量无 `transition: all`、无 `scale(0)`、无 `ease-in`、无 Emoji 冒充图标系统。

---

## 七、Wave 4B 整改后复检实测报告（Before vs After）

> 复检环境：基于最新 `feat/phase2-audit-remediation` 全部 5 个 Go 二进制及前端 `build` 产物（preview 模式），使用 `UX_AUDIT_PHASE=after` 重跑 `tests/e2e/audit_ux.spec.ts`（**121 组**截图，新增 `/appeals` 复审页）与 `impeccable detect --json` 实时 URL 扫描。

### 7.1 核心指标前后对比

| 指标 | Wave 2（整改前） | Wave 4B（整改后） | 变化 / 结论 |
| --- | --- | --- | --- |
| Playwright 采集总数 | 120 组 | **121 组** | 新增 `/appeals` 复审队列核验 |
| 横向溢出（`scrollWidth > clientWidth`） | 0 | **0** | 持续达标 |
| JS 运行时报错（`pageerror`） | 0 | **0** | 持续达标 |
| **`<12px` 超小字号页数** | 48 组 | **0 组** | **清零（-100%）** |
| **对比度不达标（`<4.5:1`）** | 8 组（**6 组实锤** + 2 组 302 误报） | **2 组**（**0 组实锤**，仅 302 跳转体误报） | **实锤清零（边缘暗色链接由 3.98:1 升至 >8:1）** |
| **非预期 HTTP ≥400 请求** | 18 次（含 `/pricing` 404×5、认证页 401×11） | **2 次**（仅 `admin/login` `staff/bootstrap` 预期 401） | **下降 88.9%；`/pricing` 404 与客户认证页 401 全部清零** |
| **控制台错误（`console.error`）** | 24 次 | **8 次**（6 次预期 403/404 探测 + 2 次预期后台 bootstrap 401） | **下降 66.7%；非预期控制台报错清零** |
| **`impeccable detect --json`（4 大核心 URL）** | **7 条 warning**（`icon-tile-stack`×4、`side-tab`×2、`tiny-text`×1、`nested-cards`×1） | **0 条（全部 `[]`）** | **清零（-100%）** |
| 静态动效与交互检查 | `hover:hover` = **0**、`:active` = **2**、`--ease-out` = **0** | `hover:hover` = **25**、`:active` = **11**、`--ease-out` = **全面接入**、`transition: all` = **0** | 全面达标 |
| `HEAD /_lk/report` | `405 Method Not Allowed` | **`302 Found -> /abuse`** | 已修复 |

### 7.2 评分前后对比

| 评价体系 | Wave 2 整改前 | Wave 4B 整改后 | 提升 |
| --- | --- | --- | --- |
| `impeccable audit` 技术质量总分 | 14 / 20（Good） | **18 / 20（Excellent）** | **+4 分** |
| Nielsen 十大启发式总分 | 28 / 40（Good） | **35 / 40（Good，接近 Excellent）** | **+7 分** |

### 7.3 `emil-design-eng` 整改实测状态核验

| 原问题 | 整改后实测结果 | 状态 |
| --- | --- | --- |
| 缺 `--ease-out` 曲线 | `tokens.css` 与 `site.css`/`dashboard`/`admin` 已全面接入 `--ease-out`（`cubic-bezier(0.23, 1, 0.32, 1)`） | **已实测通过** |
| 按钮 `:active` 不一致 | 统一 `:active` 缩放反馈，全仓 `:active` 规则增至 **11 处** | **已实测通过** |
| 零 `@media (hover: hover)` 保护 | 全仓已覆盖 **25 处** `@media (hover: hover) and (pointer: fine)` | **已实测通过** |
| `.lk-alert` `side-tab` 竖条 | `/pricing` 与 `admin/login` 实时检测均已清零 `[]` | **已实测通过** |
| `QuotaBar` / `FilesPage` 动画 `width` | 已改为 GPU 合成属性 `transform: scaleX(...)` | **已实测通过** |
| `::selection` / `caret-color` / 滚动条 | 已在 `packages/ui/src/styles/base.css` 接入品牌令牌定制 | **已实测通过** |
| 边缘访客页暗色色板分裂与对比度 `3.98:1` | 已同步主站暗色色板，`05-edge-paused` 等全部暗色页对比度实测 **0 违规** | **已实测通过** |
| 首页 `icon-tile-stack` 卡片与孤字 | 4 张能力卡已改为图标+标题水平并排，实时检测 `[]` | **已实测通过** |
| 登录页第三方入口缺品牌图标 | Google / GitHub 均已补充标准 SVG 图标与「或使用第三方账号」分隔线，密码显隐内嵌输入框 | **已实测通过** |

### 7.4 P0 / P1 / P2 修复状态与残留微瑕说明

- **P0-1（边缘暗色对比度）**：**已修复并通过**（0 处实锤 `<4.5:1`）。
- **P1-1（账单页字节与工程文案）**：**已修复并通过**（`0 B / 1 GB`、`0 B / 10 GB`、`专业版（Pro）`、中性沙箱提示）。
- **P1-2（`EmptyState` 默认文案泄漏）**：**已修复并通过**（资源库显示「暂无记录」，账单显示「暂无发票记录」，API Keys 显示「还没有签发 API 密钥」）。
- **P1-3（注册页条款可点击链接）**：**已修复并通过**（`服务条款` 与 `隐私告知` 为可点击链接）。
- **P1-4（`/pricing` 404 + 中文套餐 + 768px 布局）**：**已修复并通过**（0 次 404、统一中文套餐名、平板端呈现优雅 `2+2+1 横向企业条` 布局）。
- **P1-5（管理后台可读性与 403/空态）**：**基本修复并通过**（`closing -> 注销冷静期`、`会话版本 / 掩码邮箱` 中文摘要、搜索/筛选框、403/空态隐藏右侧占位、`/appeals` 正常调用 `/decisions` 渲染）。
  - *残留微瑕（Wave 5 可顺手微调）*：桌面 `1440px` 下 `/users` 表格「更新时间」列略微超出左卡片可视区（卡片内有横向滚动条），需稍微收窄「摘要」列宽度或对 `1440px` 左右分栏比例微调（如 `grid-cols-[minmax(0,1.45fr)_minmax(300px,1fr)]`），移动端「查看详情」滚动提示也更直观。
- **P1-6（48 组 `<12px` 小字号）**：**已修复并通过**（复检 `tinyText = 0`）。
- **P1-7（动效与交互底层规范）**：**已修复并通过**（见 7.3 实测）。
- **P2-1 ~ P2-7**：**绝大多数已修复并通过**（首页水平并排、`/help` 侧栏+正文与顶栏左边缘对齐、登录页品牌图标与 0 个 401、资源库/文件页/分析页/API Keys 排版与空态优化、后台 `14 个受控模块` 与去嵌套登录卡片、`HEAD /_lk/report` 302）。
  - *残留微瑕（可后续打磨）*：公开 Bio 主页（`07-edge-bio-public-desktop-light.png`）`安全示例` 外链右侧箭头仍使用 `↗` 字符，且 `BioPage` 副标题仍含「（支持拖动与键盘排序）」（已去掉库名 `dnd-kit`）；`admin/login` 仍有 2 次未登录 `401 /api/v1/staff/bootstrap` 控制台提示（属预期隔离探测）；移动端少量行内文字链接/checkbox (`16×16`) /复制小按钮高度 `<40px`（多为符合 WCAG SC 2.5.8 间距例外的行内或带 `label` 控件）。

### 7.5 最终审查结论

- **UI/UX 复检结论：PASS（可合并发布）**。全部 P0 与核心 P1 已清零，`impeccable` 4 大核心页面零告警，`<12px` 字号清零，实锤对比度缺陷清零，非预期控制台 404/401 清零。仅余 2 项低风险微瑕（后台 `/users` `1440px` 表格右侧「更新时间」列内滚裁剪、Bio 外链 `↗` 字符）记入后续迭代打磨。

---

## 八、Round 5 · NameClub 灵感审美渐进精修终审（V2）

> 复检范围：已落地的 `DESIGN.md`、`packages/ui/**`、`apps/web/**`、`apps/dashboard/**`、`apps/admin/**` 及重编后的 `dist/bin/edge-router.exe`（`internal/edge/{pages,bio_serve}.go`）。  
> 采集输出：`artifacts/audit/ux-v2-after/`（**121 组**截图 + `metrics.json`，未覆盖旧 `ux-before/` / `ux-after/`）。

### 8.1 V1 → V2 核心指标与评分对比

| 指标 | Wave 2 基线 | Wave 4B（V1 整改） | Round 5（V2 审美终审） | 结论 |
| --- | --- | --- | --- | --- |
| Playwright 采集总数 | 120 组 | 121 组 | **121 组** | 全覆盖 10 类页面 × 3 视口 × 亮暗双主题 |
| 横向溢出 / `pageerror` | 0 / 0 | 0 / 0 | **0 / 0** | 持续零异常 |
| `<12px` 超小字号页数 | 48 组 | 0 组 | **0 组** | 持续清零 |
| 实锤对比度 `<4.5:1` | 6 组 | 0 组 | **0 组**（注¹） | 全部真实可读区域均达标 |
| 非预期 HTTP ≥400 | 18 次 | 2 次 | **2 次** | 仅 `admin/login` 预期 `staff/bootstrap` 401 |
| 静态红线（`100vw` / `transition: all` / `scale(0)` / `ease-in` / `border-left-width`） | 存在多处 | 0 | **0** | 零违规命中（仅文件注释说明） |
| `@media (hover: hover)` 保护 / `:active` 规则数 | 0 / 2 | 25 / 11 | **38 / 19** | 触感与触控保护全面深化 |
| `impeccable detect --json`（4 大核心 URL） | 7 warning | 0 warning | **1 warning**（注²） | `/pricing`、`dashboard/login`、`admin/login` 均 `[]` |
| `prefers-reduced-motion: reduce` / `Esc` 抽屉 | 未专项测 | 通过 | **通过** | 实测 `orbitAnimName="none"`, `opacity="0"`, `escClosed=true` |
| `impeccable audit` 技术总分 | 14 / 20 | 18 / 20 | **19 / 20（Excellent）** | **+5 分（较基线）** |
| Nielsen 十大启发式总分 | 28 / 40 | 35 / 40 | **37 / 40（Excellent）** | **+9 分（较基线）** |

- 注¹：`metrics.json` 报告 `contrast=5`，逐项核验**全部为采集脚本解析限制导致的误报**：① `10-edge-report`（×2）为 `302 Found` 跳转体；② `01-web-home`（×3）为采集器 `effectiveBg` 未解析 `linear-gradient(...)` 背景导致将透明顶栏及深海夜幕渐变 Hero 误判为浅灰/白底（实图核验白字在深海夜幕底上对比度极高）。
- 注²：`impeccable detect --json http://127.0.0.1:4321/` 命中 1 条 `ai-color-palette` warning（`div.composer-orbit-shell` 静态 1.5px 边框含 `rgba(51, 215, 220, 0.18)` 青色渐变）。

### 8.2 `emil-design-eng` 终审对照表（V1 → V2 实测）

| Before（V1 整改后） | After（V2 精修实测） | Why |
| --- | --- | --- |
| 官网 `/` 全页单一冰雾亮底，4 张能力卡仍呈矩形网格 | 三段呼吸节奏：**深海夜幕 Hero**（磨砂顶栏随 `scrollY > 40` 切换）→ **冰雾蓝白非对称工作台示意 + 4 条水平链接** → **暖奶油三栏治理 + FAQ 手风琴** → **深海收口 CTA** | 层次清晰、节奏舒缓，打破同类 SaaS 模板千篇一律感 |
| `HomeComposer` 静态白卡，新访客缺示例引导 | 深色毛玻璃胶囊工作台 + 平滑滑动分段切换器 + `12s linear infinite` 低速轨道流光（`prefers-reduced-motion: reduce` 自动隐藏静止）+ 4 个可点击示例场景胶囊 | 唯一主角动效克制吸睛，移动端 2×2 胶囊首屏完整露出、1 秒上手 |
| 移动端 `390×844` 官网 Hero H1 折 3 行偏孤立 | 调整字号阶梯后整洁落 **2 行**（`一个链接， / 分享网址、文件、文本和主页。`），零劈词孤字 | 显著提升首屏可读性与视觉稳重感 |
| `/pricing` 副标题断行与滑块贴边、`商业版` `无硬上限*` | 副标题单行、`.segmented-sliding` 四周 `6px` 对称呼吸、`专业版` 与「推荐」徽章舒展、口径统一 `无固定上限*` | 消除微小的排版与文案摩擦 |
| `/login` `Google 登录` / `GitHub 登录` 图标与文字**折成两行** | 显式 `inline-flex items-center justify-center gap-2 whitespace-nowrap`，严格**单行水平居中对齐**，衬托冰雾/深海渐变悬浮卡 | 根治最刺眼的组件对齐缺陷，认证页质感跃升 |
| 管理后台 `1440×900` `/users` 左卡片内表格「更新时间」列轻微内滚裁剪 | 调整分栏为 `xl:grid-cols-[minmax(0,1.72fr)_minmax(320px,1fr)]` 并收敛 ID/摘要列宽，**`1440×900` 下「更新时间」列完整可见无内滚裁剪** | 提高运营人员高频检索的扫描效率 |
| 访客边缘页旧色板且公开 Bio 外链右侧使用 Unicode `↗` 字符 | 全量同步冰雾蓝白/深海夜幕双色板（`--accent-ink` 对比度 `>6:1` / 暗色 `>10:1`），`bio_serve.go:325` 替换为轻量内联 `<svg>`（16×16 `stroke-width="2"`） | 彻底对齐 `DESIGN.md` 视觉世界与 `craft-floor.md` 图标红线 |
| 共享 `QuotaBar` / `Button` / `Select` 原语基础态 | 新增 `--shadow-sm/--shadow-md/--shadow-card-hover`、深靛→青碧渐变 `QuotaBar`、统一 SVG 下拉箭头、`HarmonyOS Sans SC` 字体栈与 `CopyField` 绿色成功过渡 | 细节在全仓 3 端 + 访客页一致叠加，整体如「精造」而非「拼装」 |

### 8.3 V2 终审结论与可选后续微调

- **终审结论：PASS（已达 Excellent 交付标准）**。本轮重点验收项（官网三段节奏、移动端 2 行 H1、定价页滑块、登录页第三方按钮单行对齐、`/users` `1440×900` 表格完整度、`/appeals` 正常渲染、边缘暗色对比度、Bio 内联 SVG 图标、`prefers-reduced-motion` 与 `Esc` 关闭）**全部实测通过**。
- **可选后续微调（非阻断）**：
  1. `apps/web/src/styles/site.css` `div.composer-orbit-shell` 静态 1.5px 边框可由青色渐变收敛为中性细银蓝 `rgba(160, 195, 255, 0.20)`（仅保留流光高光层的青碧），即可消除 `impeccable detect` 唯一一条 `ai-color-palette` warning。
  2. `apps/admin/src/routes.tsx` 暗色员工登录页外置「本地模拟登录提示」告警正文可略微提亮前景色，进一步增强暗底对比舒适度。

---

## 九、V3 日夜双世界全系统彻底重构与真实动效验收（2026-12-25）

针对用户明确指出的「日间/夜间整体不合格、UI/UX 全是 AI 味、按钮/视觉/布局/动效/背景全部重做」反馈，本轮组织 Swarm 专职团队（`ui-core`、`web-ui`、`app-console`、`admin-ui`、`edge-worker`、`ux-auditor`、`qa-verifier`）完成 **V3 全系统彻底重构** 并经历两轮严格眼检与精准修复（`artifacts/audit/ux-v3-round1/` → `artifacts/audit/ux-v3-round2/`）。

### 9.1 核心重塑对照表（Before / After / Why）

| Before | After | Why |
| --- | --- | --- |
| 日间官网 Hero 与收口 CTA 锁死纯黑深蓝，切换主题几乎无变化；夜间是扁平 Tailwind Slate-900 `#0c1220` | 日间「天光晨雾 · 极光玻璃 · 暖杏纸感」（`--bg #eef4fc`、Hero `lum=0.880`），夜间「曜石深海 · 晶体折射」（`--bg #080915`、Hero `lum=0.011`），亮度差达 80 倍 | 彻底终结日夜割裂与廉价灰蓝模板感，建立两套真正自洽的材质世界 |
| 单调纯色深蓝/亮青方块按钮，零内发光、零箭头位移、零按压波纹 | `packages/ui` 新增 6 档按钮工艺（`primary` 立体渐变、`aurora` 三色流转、`bubble` 双层底部内发光、`outline-glow` `mask-composite` 渐变描边）+ 悬停箭头右移 `5px` + `:active scale(0.965)` + 松开波纹光环 | 提供清晰视觉锚点与真实物理按压反馈，告别平庸 AI 表单感 |
| 背景空洞无层次，Bio/文本页一片空白荒原 | 官网 Hero/信任区/收口舞台配置 3D 晶体多面体与三层悬浮玻璃菱形视差叠层；认证舞台与访客边缘页配置柔和光影几何棱面（边缘页 100% 纯 CSS + 内联 SVG，严守无脚本 CSP） | 赋予界面纵深与品牌辨识度，消除塑料平板感 |
| 动效几乎缺失；`ThemeToggle` 硬切 | 启用双彗星 `offset-path` 轨道流光（`10s`）、6 卡无缝跑马灯（`42s`）、rAF 克制滚动视差（7/10 实测位移变化）、单卡光标聚光灯、`ThemeToggle` 以按钮为圆心 `420ms` 圆形 `clip-path` View Transition 扩散、4 栏产品 Mega-Menu、全端 `Skeleton` 骨架屏 | 让每个交互都有明确因果与呼吸感，并完整保留 `prefers-reduced-motion` 退化 |
| `[data-lk-reveal]` 初始 `opacity: 0` 导致未滚动截图整屏空白 | 改为 `opacity: 0.92; transform: translate3d(0,18px,0) scale(0.992)`（`hiddenBelow90=0`） | 杜绝慢速加载、锚点直跳或无 JS 场景下整屏隐身 |
| `prefers-reduced-motion: reduce` 下 `.lk-skip-link` 的 `transform: none !important` 导致未聚焦时常驻露出 | 默认未聚焦态增加 `opacity: 0; pointer-events: none; clip-path: inset(50%);`，聚焦时恢复可见（实测 `hidden: true`） | 兼顾减弱动效无位移与键盘无障碍焦点可见性 |
| 官网首页 6 张场景卡图标垂直堆叠在标题上方（`icon-tile-stack ×6`） | 改为 `.spotlight-card-head` 水平并排布局，图标与 `h3` 垂直居中对齐 | 彻底清零 `impeccable detect` 全部 6 条 `icon-tile-stack` 告警 |
| 定价页 5 列窄卡挤成一排 | 改为 4 列宽敞呼吸网格（专业版极光描边浮起锚点）+ 下方全宽独立「企业定制版」横幅卡 | 消除信息拥挤与 AI 等宽卡片墙，突出商业层级 |
| 控制台首页含「缓存按 wid 分区 / 接口隔离边界 404」等调试废话；运营后台含 `http://127.0.0.1:18082` 代理提示 | 控制台重做为欢迎与快捷行动带 + 4 张真实业务摘要卡 + 空间卡网格 + 快速上手双栏；后台收敛为 32px 安全身份条 + 员工职责摘要卡 + 分组功能矩阵 | 面向真实运营与客户视角表达，零工程内部调试噪音 |
| `BioPage` 空态误写「右上角」且按钮为浅灰；`FilesPage` 出现双 `aurora` 主按钮抢焦 | 修正为「点击上方「新建主页」…」并升级主色按钮；`FilesPage` 顶栏降为 `secondary`，拖拽区保留唯一 `aurora` 主行动 | 消除文案错位与视觉主次冲突 |

### 9.2 实测量化与动效硬断言（`artifacts/audit/ux-v3-round2/`）

- **页面覆盖**：121 组日/夜成对截图（桌面 `1440×900`、平板 `768×1024`、手机 `390×844`），`overflow=0`、`tinyText=0`、`pageErr=0`、`hiddenBelow90=0`、`skipLinkVisibleAfterScroll=false`。
- **日夜亮度差**：日间 Hero `lum=0.880` vs 夜间 Hero `lum=0.011`（80 倍清晰反差）。
- **动效运行验证**：双彗星 `cometCount=2`（`lk-orbit-travel`, `10s`, `running`）、跑马灯（`lk-marquee-scroll`, `42s`, `running`）、视差 `7/10` 元素真实 `transform` 变化、Mega-Menu 开/关 `true/true`、FAQ 展开 `false→true`、`ThemeToggle` `light→dark` 均 PASS。
- **`impeccable detect`**：`/pricing`、`dashboard/login`、`admin/login` 均 `[]`（0 告警）；`/` 从 Round 1 的 13 条降至 7 条（6 条 `icon-tile-stack` 全部清零，剩余 7 条为明确设计的双彗星/极光/跑马灯等主动视觉特征）。

### 9.3 全量回归验证与测试服同步状态

- `go vet ./...` 与 `go test -count=1 ./internal/edge/... ./internal/adapter/mail/... ./internal/platform/config/...`：**PASS（exit 0，0 FK 报错）**
- `node tests/security/m0_static_audit.mjs --report`：**0 阻断**
- `pnpm typecheck && pnpm test && pnpm build`：**PASS（exit 0，155 ops / 37 中文消息，26 静态页，零 `>500 kB` chunk 警告）**
- Playwright `m0.smoke.spec.ts`：**12/12 PASS**；`m1.flow.spec.ts`：**1/1 PASS（16.2s）**
- 测试服同步包：`linketic-ui-v3.tar.gz` 已预构建并核验无 `127.0.0.1` 链接泄露；**待上传至 `测试服（IP 已脱敏）`**（因无免密私钥与主机指纹需人工确认）。

---

## 十、V4.5 安全闭环、真 3D 磨砂玻璃资产与测试服实测验收（2026-12-25）

基于用户对 V3/V4 的明确反馈（缺少超管、注册缺确认密码与验证码、缺后台多引擎人机验证、未登录可进控制台、按钮滥用箭头与半底色胶囊、容器套容器、文字层级与行距不规范、官网/边缘硬画 `<polygon>` SVG 且不能退化成死板纯白/纯黑），本轮完成 **V4.5 全栈升级** 并部署至测试服 `测试服（IP 已脱敏）` 完成线上端到端核验。

### 10.1 V4.5 整改对照表（Before / After / Why）

| Before | After | Why |
| --- | --- | --- |
| 后台仅有 5 个普通运营角色，无 `super_admin` 与真实密码登录 | 新增数据库迁移 `003_super_admin_and_captcha.sql` 扩展 `super_admin` 角色、`email_key`、`password_hash`、`captcha_settings` 与 `captcha_challenges`；全环境挂载 `POST /staff/auth/login`、`POST /api/v1/staff/staff` 及角色/启停/重置密码管理（保留禁止自审/自停/自降与最后一名超管守卫） | 打通完整生产级平台超管与账号生命周期 |
| 注册页无确认密码、无人机验证；后台无法切换验证引擎 | 注册页强制 `confirm_password` 校验与人机验证；内置零依赖 4 位无歧义 SVG 图形验证码（剔除 `0/O/1/I/L`、原子一次性核销），并实现 Turnstile、reCAPTCHA v2/v3、hCaptcha、GeeTest v4 真实服务端核验与 AEAD 加密存储；后台 `/security-captcha` 支持 6 引擎与 4 场景热切换及乐观锁 | 防自动化恶意注册/爆破，支持按需零代码切换主流人机验证 |
| 未登录访问控制台/后台直接渲染侧栏并触发多个 `401` 控制台红字 | 客户侧 `RequireAuth` + 公开 `GET /api/v1/auth/bootstrap`（`authenticated: bool`）、员工侧 `RequireStaffAuth` + 公开 `GET /staff/auth/bootstrap`（`200`）；未登录直接跳转 `/login?next=<safe_path>`，零侧栏闪烁、零 `401` 报错 | 根治未授权页面暴露与浏览器控制台噪音 |
| 按钮滥用 `→` 箭头与塑料半底色胶囊，多层容器套容器，中文字号/行距散乱 | 建立 8 级中文排版与行高规范 `packages/ui/src/styles/typography.css`（`.lk-display`–`.lk-label`）；移除默认按钮箭头与极光彩虹按钮；`StatusBadge` 改为中性细描边 + `6px` 语义圆点；`EmptyState` 去边框；收平嵌套卡片 | 彻底去除 AI 模板感，建立克制专业的 SaaS 排版与层级 |
| 官网与边缘页含手绘多边形 `<polygon>` SVG；若退回纯白/纯黑则动效不可见 | 保留呼吸感冰雾蓝白亮底（`#eef4ff`）与午夜曜石深底（`#0b0e1e`）；生成并核验 6 张无文字/无水印/无假标的 **3D 磨砂玻璃美术资产**（`apps/web/public/art/*.jpg`：`hero-prism-light.jpg`、`hero-prism-dark.jpg`、`art-cube-frost.jpg`、`art-orbs-glass.jpg`、`art-prism-trust.jpg`、`art-layers-cta.jpg`）；清零全部 `<polygon>` SVG；接入 60fps 阻尼 `lerp` 视差、单层双彗星轨道流光、6 卡 GPU 无缝跑马灯及 2px 阅读进度条；边缘页同步磨砂玻璃氛围与严格无脚本 CSP | 在保持高雅克制的前提下呈现真正顺滑的视觉纵深与动效 |
| `apps/dashboard/src/components/CreateUrlDrawer.tsx:83` 定时聚焦未清理 | 补充 `return () => window.clearTimeout(timer)` | 消除组件快速卸载时的内存/引用隐患 |
| 测试服首次超管引导时随机密码含 `%` 字符，触发 systemd `Invalid slot` 忽略环境变量导致 `staff` 表空 | 改为通过临时 `EnvironmentFile=临时隔离环境文件`（`chmod 600`）注入 28 位无 `%`/`$` 随机密码（存放于服务器 `测试服受限凭据文件（路径已脱敏）`），验证入库后立即清理临时 drop-in 与 env 文件并重启 | 彻底消除 systemd specifier 转义隐患，确保超管引导幂等且不留明文环境 |

### 10.2 本地独立复验与测试服线上实测结果

- **本地独立视觉审计（`ux-auditor` · `artifacts/audit/ux-v45-after/`）**：
  - 6 张 `/art/*.jpg` 全部正常加载（`naturalWidth > 0`），`svg polygon = 0`，双彗星 ×2、跑马灯、阻尼 `lerp` 视差 `5/5`、2px 阅读进度条、Mega-Menu、FAQ、`ThemeToggle` 均 PASS。
  - `overflow = false`、`tiny = 0`、`pageErrors = []`；`/security-captcha` 持久化验证（`none → 重载 → builtin → 重载`）PASS；`superadmin` `/staff` 新建按钮验证 PASS。
  - *非阻断微瑕记录*：`v45-polish-trust-dark.png` 暗色信任区左侧（`mix-blend-mode: screen`）相比右侧 `#0b0e1e` 偏柔和中灰（八面体清晰、无接缝），可作为后续可选精修。
- **本地全量回归（`qa-verifier`）**：
  - `go vet ./...` 与 7 个 Go 测试包（`captcha`、`auth`、`staff`、`edge`、`httpapi`、`adapter/mail`、`platform/config`）：**PASS**
  - `qa/validate.py`：**PASS（160 ops / 37 中文消息）**
  - `node tests/security/m0_static_audit.mjs --report`：**0 阻断**
  - `pnpm typecheck && pnpm test && pnpm build`：**PASS（零 `>500 kB` 警告）**
  - Playwright `m0.smoke.spec.ts`：**12/12 PASS（严格 0 条控制台 401）**；`m1.flow.spec.ts`：**1/1 PASS（42.7s，含确认密码不一致拦截与真实 SVG 验证码识别提交）**
- **测试服 `测试服（IP 已脱敏）` 实测（V4.5 已上线）**：
  - 迁移 `003_super_admin_and_captcha.sql` 已应用（DB 版本 **v3**）；4 个 Linux `amd64` 二进制与 3 端静态产物已切换（旧二进制备份于 `/opt/linketic/bin.bak-v45/`）。
  - 全部 5 个 systemd 服务 `active`，5 端口（`18080–18084`）`/readyz = 200`；临时 `临时隔离环境文件`、bootstrap drop-in 与 `/tmp/linketic-v45*` 均已清理。
  - 外网 HTTPS：`www` / `www/pricing` / 全部 6 张 `/art/*.jpg` / `app` / `admin` 未鉴权均返回 `401`、Basic Auth 鉴权后均返回 `200`。
  - 外网超管完整闭环（`ALL_EXTERNAL_STAFF_E2E=PASS`）：`GET /staff/auth/bootstrap` (`200`, `authenticated=False`, `dev_login_enabled=False`) → `POST /staff/auth/captcha/challenge` (`200`, `expires_in=300`, 4 位解析成功) → `POST /staff/auth/login` (`200`, `role=super_admin`) → `GET /api/v1/staff/captcha` (`200`, `active_provider=builtin`, `version=1`) → `GET /api/v1/staff/staff` (`200`, `count=1`, 含 `super_admin`) → `POST /api/v1/staff/logout` (`200`) → 登出后 `bootstrap` (`200`, `authenticated=False`)，DB 核验 `live_staff_sessions = 0`。

---

## 十一、V5 彻底视觉与体验重做（基于 3 分 16 秒实录视频打回重做 · 2026-12-25）

针对用户上传的 3 分 16 秒录屏逐帧审查后定位的 6 项致命问题（日夜切换黑圆残影与跨子域不同步、AI 假 3D 贴图硬切与脏灰/发黄矩形补丁、日间底部收口黑块、首屏 `HomeComposer` 臃肿、登录页「控制台」死循环与验证码加载上下猛跳、页眉/页脚简陋及缺少结构化骨架屏），本轮组织 Swarm 全栈团队完成 **V5 彻底视觉与体验重做**，并通过独立 Playwright 硬断言、全量自动化回归与测试服 `测试服（IP 已脱敏）` 线上 HTTPS 实测验收。

### 11.1 V5 整改对照表（Before / After / Why）

| Before（用户实录视频问题） | After（V5 实测结果） | Why |
| --- | --- | --- |
| 日夜切换 `startViewTransition` + `clip-path` 大圆出现黑圆弧残影与固定顶栏撕裂；`localStorage` 子域隔离 | 彻底删除 `startViewTransition` 与全部 `::view-transition-*`；改用 `data-theme-switching="true"` `220ms` 精准属性过渡 + 跨子域 Cookie `lk_theme`（三端 `<head>` 首帧优先读取，无白闪） | 100% 根治鬼畜黑圆撕裂，跨 `www`/`app`/`admin` 无缝同步主题 |
| Hero 冰块贴图下沿硬切平、暗色三球脏灰糊斑、信任区灰/黄大矩形拼缝 | 移除全部 6 张 AI 假 3D JPG 贴图（已移入回收站，`dist/art` 不存在）；采用无接缝多源柔和极光渐变 + 顶部极淡建筑网格线渐隐；信任区重构为 2×2 光学玻璃架构指标卡 | 消除廉价贴图拼接感，建立通透统一的瓷白日间（`#f8fafc`）与石墨夜空（`#090a0f`）双世界 |
| 日间模式底部收口 CTA 仍是一整块纯黑大铁块 | 日间为晴空通透缎面玻璃大卡（`#f8fcff → #eff6ff → #f0fdf9`），夜间为深空曜石极光大卡 | 保持日夜两套视觉世界的材质自洽与呼吸感 |
| 首页 `HomeComposer` 首次打开就展开大块草稿蓝条与多行表单，紧贴灰扑扑跑马灯 | 极致瘦身至默认高度 **`222px`**（滑块 Segmented 切换器 + 主输入行 + 主按钮 + 一行示例标签）；高级选项与草稿提示默认折叠，完整保留 `handoff` 票据流程 | 恢复高端 SaaS 首屏聚焦感与呼吸感 |
| 顶栏单薄无悬浮质感、Mega-Menu 白框生硬；页脚暗色下糊成一片 | `64px` 顶栏滚动 `>28px` 平滑切换为居中悬浮磨砂胶囊条（`max-width: 1120px`, `border-radius: 16px`）；重做双栏 Mega-Menu（`scale(0.97)->1` + Esc 关闭）；重构 5 栏黄金比例页脚（含状态点链接与独立底栏） | 强化全站骨架秩序与品牌完成度 |
| 未登录认证页顶栏保留指向 `/` 的「控制台」按钮导致死循环；`CaptchaWidget` 加载塌陷导致卡片猛跳；缺复合骨架 | `AuthLayout` 彻底移除 `/` 死循环入口（改链官网，右侧仅「返回官网」+「免费注册」/「去登录」）；新增并接入 `PageSkeleton` / `CardGridSkeleton` / `TableSkeleton` / 固定等高 `CaptchaSkeleton`（GPU `translateX` 扫光） | 根治点击死循环与 CLS 高度抖动，提升加载体感 |
| 开发者页 `curl` 长行因 `pre-wrap` 断词成 `/resour` / `ces"` | `.dev-terminal-code` 改为 `white-space: pre; overflow-x: auto;` 并将 `curl` 拆为两行单行完整展示（`codeOverflow: false`） | 保证代码可读性与复制准确性 |

### 11.2 独立审计量化断言（`artifacts/audit/ux-v5-after/`）

- **日夜切换与跨子域**：`t100/t200/t400` 零 `::view-transition`、零黑圆；`lk_theme=dark` Cookie 写入并被 `dashboard/login`、`admin/login` 首帧直接读取（无白闪）。
- **零贴图与排版红线**：`img[src*="/art/"] = 0`；**18/18** 受测页 `overflow: false`、`tiny: 0`、`polygons: 0`；日间收口 CTA 为浅色晴空缎面玻璃。
- **首屏与页眉**：`HomeComposer` 初始高度 **`222px`**；悬浮胶囊顶栏 `1120px` / `16px` 圆角；Mega-Menu 开/关 PASS；5 栏页脚日夜清晰。
- **认证与防抖（含独立干净 `browser.newContext()` 复验）**：
  - `dashboard/login`：顶栏无 `/` 死循环；延迟 `350ms` 卡片高度 **`649px → 649px`（差值 `0px`）**；控制台 `401` 严格 `0`。
  - `admin/login`（独立干净 context 排除本地 `127.0.0.1` 跨端口 `lk_csrf` 干扰）：`/staff/auth/{bootstrap,captcha/config,captcha/challenge}` 均 `200`；零红字报错、`dev-login` 正常可见；延迟 `400ms` 亮/暗双模式卡片高度均 **`632px → 632px`（差值 `0px`）**；控制台 `401` 严格 `0`。
- **核心截图**：`v5-01-web-home-hero-light.png`、`v5-02-web-scrolled-capsule-light.png`、`v5-03-web-home-full-light.png`、`v5-05-web-home-full-dark.png`、`v5-09-dash-login-dark.png`、`v5-11-dash-register-light.png`、`v5-13-admin-login-dark.png`、`v5-14-admin-login-light.png`、`v5-sub-pricing-dark.png`、`v5-sub-developers-dark.png`、`v5-edge-paused-dark.png`。

### 11.3 全量回归与测试服 `测试服（IP 已脱敏）` 线上验证

- **本地全量回归（`qa-verifier`）**：`pnpm typecheck && pnpm test && pnpm build` PASS（160 ops / 37 中文消息 / 50 ok Go 测试 / 零 `>500 kB` 警告 / `dist/art` 不存在且 `/art/` 匹配 `0`）；`go vet ./...` 与 7 核心包 `go test -count=1` PASS；`m0_static_audit.mjs --report` 0 阻断；Playwright `m0.smoke.spec.ts` **12/12 PASS（严格 0 条 401）**、`m1.flow.spec.ts` **1/1 PASS（33.4s）**。
- **测试服 `测试服（IP 已脱敏）` 线上实测（V5 已上线）**：
  - 交叉编译 `edge-router`（`linux/amd64`）与三端静态产物已备份（`/opt/linketic/bak-v5/`）并原子切换，5 个 systemd 服务全部 `active`，`18080–18084` `/readyz = 200`，旧 `/opt/linketic/web/art` 与 `/tmp/linketic-v5*` 均已清理。
  - 外网 HTTPS（`ALL_V5_EXTERNAL_CHECKS=PASS`）：`www`/`app`/`admin` 未鉴权均 `401`；鉴权后 `www`（`/`, `/pricing`, `/developers`, `/help`, `/status`）、`app`、`admin` 均 `200` 且全含 `lk_theme`、**0 处 `/art/` 引用**；旧图 `/art/hero-prism-light.jpg` 返回 `404`；边缘 404 页含 `#f8fafc` / `#090a0f` V5 双世界色板。
  - 外网超管闭环（`ALL_EXTERNAL_STAFF_E2E=PASS`）：`bootstrap(200)` → `challenge(200)` → `login(200, super_admin)` → `staff/captcha(200)` → `staff/staff(200)` → `logout(200)` → `live_staff_sessions = 0`。

---

## 十二、V6「极光琉璃 · 活态交互」全面设计工程重做（2026-12-26）

针对用户指出的「V5 过度压平为纯黑白灰、缺品牌色彩与动效、表单控件停留在原生级、密码框为『显示/隐藏』文字、日夜切换卡闪刺眼、首屏缺少 3 秒停留钩子」反馈，经与用户确认选定 **A1（极光钴蓝 `#2563EB` × 晶透青碧 `#06B6D4` × 星云靛紫 `#6366F1`）+ A2（60fps 活态 Canvas 流体极光背景 + 左右双栏实时交付预览舞台）** 后，组织 Swarm 完成 **V6 全量重构**、严苛独立验收、全量回归与测试服 `测试服（IP 已脱敏）` 线上部署验收。

### 12.1 V6 整改对照表（Before / After / Why）

| Before（V5 痛点） | After（V6 实测结果） | Why |
| --- | --- | --- |
| 纯黑白灰过于单调、缺少品牌色彩记忆点与活态背景动效 | 建立 `Porcelain Lumina` 日间护眼珠光浅蓝（`#f2f5fc`）与 `Obsidian Aurora` 夜间深邃午夜极光（`#060913`）双世界；新增 `AmbientCanvas.tsx`（60fps 4 光球多层径向流体光场 + 阻尼鼠标视差 + `document.hidden` 自动休眠 + 600ms 主题色盘 `lerp` 过渡） | 第一眼拥有鲜明品牌色彩与柔和空间呼吸感，且零贴图拼缝 |
| 首屏仅为干瘪输入框，缺少让人停留超过 3 秒的交互钩子 | 重构为**左右双栏活态实时交付预览舞台**（外框 Conic Border Beam + 弹簧滑块 Tab）：短网址实时生成哈希 **15×15 SVG 二维码与扫描光效**、文件校验流光与外链开关、文本**阅后即焚模拟解密/消融**、主页 **3D 倾斜反光手机实时联动预览** | 访客进站 1 秒即可上手把玩，零注册预览、零官网 `/api/v1/` 请求 |
| 滚动动效因 `800ms` 强制兜底提前偷跑变为 `visible`，滚动时毫无动画 | 彻底移除 `800ms` 提前显现定时器；实测未滚动等待 `1500ms` 后视口下方 **`17/17` 严格保持 `pending`**，滚入视口后 **`17/17` 平滑浮现** | 让每一屏滚动都具备真实丝滑的叙事入场感 |
| 日夜切换卡闪、关灯切换瞬间刺眼 | 采用 `document.startViewTransition` 纯透明度柔和交叉溶解（`420ms cubic-bezier(0.22, 1, 0.36, 1)` + 微暗缓冲 `brightness(0.94 -> 1)`，**严禁 `clip-path: circle(...)` 黑圆**）+ 跨子域 `lk_theme` Cookie + `lk-theme-change` 事件联动 Canvas 同步变色 | 彻底消除卡闪与刺眼暴击，日夜过渡如拉上丝绒帷幕 |
| 全站密码框为纯文字「显示 / 隐藏」按钮 | 新增并导出 `<PasswordInput />`（`lucide-react` `Eye`/`EyeOff` 精致图标按钮）；全量替换 `dashboard` 7 处与 `admin` 5 处密码/密钥输入，零纯文字「显示/隐藏」残留 | 对齐现代 SaaS 表单直觉与无障碍语义 |
| 原生丑 `<select>` 下拉框与平庸按钮/输入框/必填项 | 原地重构 `<Select>` 为向下兼容的**定制磨砂玻璃下拉组件**（Portal 防裁剪、弹性展开、选中 `Check` 图标、完整键盘导航）；升级立体微光按钮（渐变 + 1px 高光 + 弥散彩影 + 悬停斜向扫光 + `:active scale(0.97)`）、`44px` 聚焦蓝光环输入框与精致必填/选填标注 | 一键焕新全站 38 处下拉框与核心表单控件质感 |

### 12.2 V6 独立验收量化断言（`artifacts/audit/ux-v6-after/`）

- **首屏与动效**：`AmbientCanvas` `1440×900` 正常绘制、`artImgs = 0`、`polygons = 0`；输入联动实时更新（`qrRectCount = 110`、`webApiHitsCount = 0`）；未滚动 `1500ms` 后 `pendingBelowFoldAfter1500ms = 17/17`，滚动后 `visibleCount = 17/17`。
- **日夜切换与跨子域**：`vt150/vt350` 均 `hasCircleClip: false`；`lk_theme=dark` 写入并同步。
- **密码小眼睛 & 下拉框 & 验证码零抖动**：
  - `dashboard/login`、`dashboard/register`、`admin/login`（独立干净 context）：`plainTextToggleBtnCount = 0`，`Eye`/`EyeOff` SVG 正常往返切换 `password <-> text <-> password`；验证码高度差 **`0px`**（`669px -> 669px` / `654px -> 654px`）；控制台 `401` 严格 `0`。
  - 定制磨砂玻璃 `<Select>` 展开态与 `Check` 图标在亮/暗双模式均验证清晰可读。
- **边缘访客页 & 基础卫生**：404 / 451 / Bio / Text 全部严守无脚本 CSP（`hasScript: false`）；15 项页面组合 `overflow = false`、`tiny = 0`、`pageErrors = []`。
- **核心截图**：`v6-audit-v6-01-web-home-hero-light.png`、`v6-audit-v6-05-web-home-hero-dark.png`、`v6-audit-v6-02-web-composer-url-light.png`、`v6-audit-v6-07b-web-tab-text-decrypted-dark.png`、`v6-audit-v6-08-web-tab-bio-dark.png`、`v6-audit-v6-12-dash-login-light.png`、`v6-audit-v6-16-admin-select-open-dark.png`、`v6-audit-v6-edge-paused-dark.png`。

### 12.3 全量回归与测试服 `测试服（IP 已脱敏）` 线上实测

- **本地全量回归（`qa-verifier` #331）**：`pnpm typecheck && pnpm test && pnpm build` PASS（160 ops / 37 中文消息 / 25 ok Go 测试 / 零 `>500 kB` 警告 / `dist/art` 不存在且 `/art/` 匹配 `0`）；`go vet ./...` 与 7 核心包 PASS；`m0_static_audit.mjs --report` 0 阻断；Playwright `m0.smoke.spec.ts` **12/12 PASS（严格 0 条 401）**、`m1.flow.spec.ts` **1/1 PASS（36.5s）**。
- **测试服 `测试服（IP 已脱敏）`（V6 已上线）**：交叉编译 `edge-router`（`linux/amd64`）与三端线上域名静态产物（9.40 MB），备份旧版至 `/opt/linketic/bak-v6/` 后原子切换；5 个 systemd 服务全部 `active`，`18080–18084` `/readyz = 200`；`ALL_V6_EXTERNAL_CHECKS=PASS`（未鉴权 `401`、鉴权全 `200`、`www/` 含 `AmbientCanvas` 与 `lk_theme` 且零 `/art/`、边缘 404 含 `#f2f5fc` / `#060913`）；`ALL_EXTERNAL_STAFF_E2E=PASS`（`live_staff_sessions = 0`）。

---

## 十三、V7 精品打磨、真二维码解码、自定义域名真实落地与全栈深度体检（2026-12-26）

针对用户实测 V6 后给出的 80 分反馈与 4 张特写截图（页眉下滚 1px 黑/白残线、首屏以下红框卡片缺悬停动效、首屏二维码为假矩阵、客户自定义域名真实落地及前后端全量体检），组织 Swarm 完成 **V7 精品打磨与真实域名链路贯通**，并通过 `jsqr` 真解码硬断言、独立验收、全量回归与测试服 `测试服（IP 已脱敏）`（`DOMAIN_MODE=caddy` + Caddy `on_demand_tls`）线上实测。

### 13.1 V7 整改对照表（Before / After / Why）

| Before（用户截图与反馈） | After（V7 实测结果） | Why |
| --- | --- | --- |
| 页眉下滚后下方出现 1px 黑/白横线 | 修复 `.site-mobile-drawer` 关闭态为 `background: transparent; border-bottom: 0; pointer-events: none; visibility: hidden;`，桌面端 `display: none;`；亮/暗滚动 `400px` 实测 `borderBottomWidth: 0px` | 根治移动抽屉底色渗入透明边框造成的水平杂线 |
| 首屏与中段二维码为手写假矩阵，手机无法扫描 | 新增并导出 `@linketic/ui` `<QrCodeSvg />`（基于 `qrcode@1.5.4`，ISO/IEC 18004 标准 + 精确 4-module 静区）；全量替换 `HomeComposer` 与 `HomeFeatureDemos`；经 `jsqr` **真实解码**精确匹配目标 URL | 真正可扫的矢量高清二维码，所见即所得 |
| 首屏以下红框全部卡片鼠标悬停无动效 | 补齐 `.hero-status-pill`、3 个 `.micro-demo`（上浮 `-5px` + 左上三点彩亮 + 光标追光）、6 个 `.matrix-cell`（配 6 枚图标 + 顶条 `scaleX(0->1)` + 彩色追光）、2×2 `.arch-card`（上浮 `-5px` + 编号高亮）、`.trust-item`（右移 `+4px` + 左细条）、`.closing-card`（上浮 `-4px` + 大尺度极光追光）及 `.plan-card` 等子页卡片动效 | 赋予整页一致且克制的交互呼吸感与触觉回馈 |
| 自定义域名后端硬编码 `.test`/默认 `'cloudflare'`、`HandleList` 漏返 `problem` 与逐条 DNS 状态、`DomainWorker` 把 `issuing` 误标 `failed`、`HandleEdit` 缺 `If-Match` | 动态从配置派生 `BrandDomain` 与 `ReservedHosts`；真实 `provider`（`caddy`/`cloudflare`）；`LEFT JOIN LATERAL` 精确返回 `problem` 与逐条 `records.{verified,reason}`；`HandleVerify` 保留 `issuing`/`verified` 状态；`verifyDNSCNAME` 支持 A 记录/展平公网 IP 交集匹配；`verifyDNSTXT` 兼容引号与多段拼接；`HandleEdit` 补齐 `If-Match` 并发保护；控制台新增配额展示、升级引导、复查自动轮询与双兜底跳转回显 | 让客户自定义域名从「演示级」升级为生产级全链路闭环 |
| 线上站 `developers` 含 `127.0.0.1:18080`、页脚含「本地开发预览版」、控制台提示 `Mailpit` | 官网按 `PUBLIC_SITE_ORIGIN`/`PUBLIC_APP_ORIGIN` 区分环境，线上显示正式说明与「公开预览版」；控制台 `Mailpit` 仅 `127.0.0.1`/`localhost` 可见；运营后台 `/domains` 中文翻译服务商与状态 | 彻底消除线上测试服的本地调试味 |

### 13.2 独立验收与全量回归证据（`artifacts/audit/ux-v7-after/`）

- **页眉下滚零残线**：亮/暗双模式滚动 `400px` 均 `display: none`、`visibility: hidden`、`borderBottomWidth: 0px`、`backgroundColor: rgba(0,0,0,0)`。
- **真二维码 `jsqr` 真实解码**：首屏 `https://www.linketic.com/pricing`（SVG 及 `107×107` 实际渲染 PNG 截图）、中段春/夏切换短链（`85×85` 实际渲染 PNG）**100% 解码匹配**。
- **卡片悬停动效**：8/8 组对比静止态与 Hover 态计算样式（`transform` / `boxShadow` / `borderColor` / `::before` / `::after`）均 PASS。
- **自定义域名 UI**：免费空间 `已用 0 / 上限 0` 引导升级；Pro 空间绑定 → TXT/CNAME 展平提示 → 立即复查轮询 → 逐条 `已通过` 绿标 + 证书到期 + 双兜底跳转回显保存全 PASS；`admin /domains`（`super_admin` 视角）清晰展示 `Caddy 自动签发` / `Cloudflare SaaS`。
- **全量回归（`qa-verifier` #347）**：`pnpm typecheck && pnpm test && pnpm build` PASS（零 `>500 kB` 警告）、`go vet ./...` 与 **10 个核心 Go 包** PASS、`qa/validate.py` PASS（160 ops / 37 中文消息）、`m0_static_audit.mjs --report` 0 阻断、Playwright `m0.smoke` **12/12 PASS（严格 0 条 401）**、`m1.flow` **1/1 PASS（32.0s）**。
- **非阻断 UI 微瑕备注**：`v7-12-dash-domains-fallback-dark.png` 中「设置兜底跳转」展开后的双输入框在 `footerActions` 右对齐 `flex` 下略窄，后续可改为 `w-full` 独占整行。

### 13.3 测试服 `测试服（IP 已脱敏）` 部署与真实自定义域名 Caddy On-Demand TLS 实测

- 交叉编译 `core-api`、`worker`、`edge-router`（`linux/amd64`）与三端线上域名静态产物（`linketic-v7-staging.tar.gz`, 29.58 MB），旧版二进制、静态目录、`.env` 与 `Caddyfile` 已备份至 `/opt/linketic/bak-v7/`。
- `.env` 已升级为 **`DOMAIN_MODE=caddy`** 并确保 `CADDY_ASK_ALLOWED_CIDRS=127.0.0.1/32,::1/128`；`Caddyfile` 已加入全局 `on_demand_tls { ask http://127.0.0.1:18081/_internal/caddy/ask }` 与 `:443` 客户自定义域名反代块（`caddy validate` 返回 `Valid configuration`）。
- 5 个 systemd 服务全部 `active`，`18080–18084` `/readyz = 200`；`CADDY_ASK_UNVERIFIED = 403`（防滥用白名单生效）；`ALL_V7_EXTERNAL_CHECKS=PASS`（`www` 全 6 页零 `127.0.0.1`、零「本地开发预览版」、零 `/art/`）；`ALL_EXTERNAL_STAFF_E2E=PASS`（`live_staff_sessions = 0`）。






