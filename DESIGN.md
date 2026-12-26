# Linketic V6 设计系统规范（DESIGN.md）

> 适用范围：官网（`apps/web`）、用户控制台（`apps/dashboard`）、运营后台（`apps/admin`）及访客分发页。共享令牌、排版标尺与核心原语统一维护于 `packages/ui`。

## 1. 设计世界：「极光琉璃 · 活态交互」

Linketic V6 以 Stripe / Linear / NameClub 级光学琉璃美学为基准，核心品牌三极色：**极光钴蓝 `#2563EB` × 晶透青碧 `#06B6D4` × 星云靛紫 `#6366F1`**。

- **日间模式（Porcelain Lumina 护眼珠光浅蓝）**
  - 画布 `--bg: #f2f5fc`（天顶 `--bg-sky-top: #e6f0ff`），柔和护眼，拒绝刺眼满屏纯白。
  - 光学玻璃 `--glass-bg: rgba(255, 255, 255, 0.76)`、`--glass-border: rgba(37, 99, 235, 0.12)`、`--glass-highlight: inset 0 1px 0 rgba(255, 255, 255, 0.96)`。
  - 品牌渐变 `--grad-brand: linear-gradient(135deg, #2563eb 0%, #3b82f6 52%, #06b6d4 100%)`；立体主按钮 `--grad-primary-btn: linear-gradient(180deg, #3b82f6 0%, #2563eb 55%, #1d4ed8 100%)`。
- **夜间模式（Obsidian Aurora 深邃午夜极光）**
  - 画布 `--bg: #060913`（天顶 `--bg-sky-top: #0b1228`），分层晶体表面 `--surface: #0d1324` / `--surface-elevated: #131c34`。
  - 光学玻璃 `--glass-bg: rgba(13, 19, 36, 0.74)`、`--glass-border: rgba(96, 165, 250, 0.16)`、`--glass-highlight: inset 0 1px 0 rgba(255, 255, 255, 0.10)`。
  - 品牌渐变 `--grad-brand: linear-gradient(135deg, #60a5fa 0%, #22d3ee 50%, #818cf8 100%)`；立体主按钮 `--grad-primary-btn: linear-gradient(135deg, #3b82f6 0%, #2563eb 55%, #0891b2 100%)`。

## 2. 色彩令牌与对比度约束（WCAG 2.2 AA）

所有既有 CSS 变量名保持向后兼容，正文与占位文本对比度 `≥ 4.5:1`，大字 `≥ 3:1`。

| 语义 | 日间（Porcelain Lumina） | 夜间（Obsidian Aurora） | 用途 |
| --- | --- | --- | --- |
| `--bg` | `#f2f5fc` | `#060913` | 主画布底色 |
| `--surface` | `#ffffff` | `#0d1324` | 基础卡片与表单表面 |
| `--surface-elevated` | `rgba(255, 255, 255, 0.94)` | `#131c34` | 弹窗、定制下拉、浮起面板 |
| `--surface-subtle` | `#eaf0fa` | `#10182d` | 表头、只读底、分段槽 |
| `--surface-hover` | `#dfe8f7` | `#182342` | 悬停底色（仅精细指针设备） |
| `--fg` | `#0b1224` | `#f3f7ff` | 主文字（对比度 >16:1） |
| `--muted` | `#4b5a78` | `#94a7c8` | 辅助说明文字（对比度 >5.9:1） |
| `--brand` / `--brand-hover` | `#2563eb` / `#1d4ed8` | `#3b82f6` / `#60a5fa` | 核心品牌钴蓝 |
| `--accent` / `--accent-ink` | `#06b6d4` / `#0e7490` | `#22d3ee` / `#67e8f9` | 晶透青碧强调 |
| `--indigo` | `#6366f1` | `#818cf8` | 星云靛紫辅色 |
| `--focus` | `#2563eb` | `#38bdf8` | 键盘 `:focus-visible` 焦点环 |
| `--ok` / `--warn` / `--danger` | `#15803d` / `#b45309` / `#dc2626` | `#4ade80` / `#fbbf24` / `#f87171` | 语义状态圆点与提示 |

## 3. 护眼电影级日夜切换（零黑圆残影）

- **纯透明度柔和交叉溶解**：使用 `document.startViewTransition` 配合 `::view-transition-old(root)`（`opacity: 1 -> 0`）与 `::view-transition-new(root)`（`opacity: 0; brightness(0.94) -> opacity: 1; brightness(1)`），统一 `420ms cubic-bezier(0.22, 1, 0.36, 1)`，**严禁任何 `clip-path` 几何圆！**
- **跨子域同步与光场联动**：同步写入 `localStorage("linketic-theme")` + Cookie `lk_theme`（`.linketic.com` 共享，`Max-Age=31536000; SameSite=Lax`），并派发 `window.dispatchEvent(new CustomEvent("lk-theme-change", { detail: { theme } }))` 供 Canvas 光场平滑 `lerp` 变色。
- **降级与减弱动效**：不支持 `startViewTransition` 时使用 `data-theme-switching="true"` 精准属性过渡；`prefers-reduced-motion: reduce` 立即切换零动画。

## 4. 八级中文语义排版标尺（`typography.css`）

系统字体栈：`system-ui, "PingFang SC", "HarmonyOS Sans SC", "Microsoft YaHei", sans-serif`（零外部网络字体请求）。等宽与数字使用 `--font-mono` 与 `font-variant-numeric: tabular-nums`。

## 5. V6 核心交互原语

- **`Button`**：主按钮采用 `--grad-primary-btn` 微立体渐变 + 顶边 `1px` 玻璃高光 + `--shadow-brand` 弥散彩影 + 悬停柔和斜向扫光（`::before` sheen sweep）与 `-1px` 微浮起 + `:active scale(0.97)` 回弹；次按钮采用光学磨砂玻璃表面 + 悬停电光蓝微光边框。
- **`PasswordInput`**：继承 `InputHTMLAttributes<HTMLInputElement>`，初始态严格 `type="password"`，右侧内置 `Eye` / `EyeOff` 精致切换钮（圆角 `7px`、悬停柔底、按压微缩放、完整 `aria-label` 与 `title`）。
- **`Select`（原地重构定制磨砂玻璃下拉框）**：100% 向下兼容 `<Select><option /></Select>` 语义与合成 `onChange` 事件；`44px` 高、`10px` 圆角触发器 + 丝滑旋转 `ChevronDown` + `createPortal` 渲染防裁剪磨砂玻璃弹出列表（弹性淡入 `scale(0.96) translateY(-6px) -> scale(1) translateY(0)`、选中 `Check` 图标、完整键盘上下/Home/End/Enter/Space/Esc 与点击外部关闭）。
- **`Field`**：标签行精致对齐，支持可选 `optional?: boolean` 显示右侧柔和「选填」提示，错误态带 `AlertCircle` 平滑淡入与珊瑚红微光环。
- **统一控件基准**：`--control-height: 44px`、`--radius-control: 10px`、`--radius-panel: 16px`、`--radius-dialog: 18px`。
- **复合骨架屏 & `CaptchaWidget`**：GPU 品牌光晕扫光骨架（`PageSkeleton` / `CardGridSkeleton` / `TableSkeleton` / `CaptchaSkeleton`），验证码加载锁定等高零跳动。
- **`StatusBadge` / `EmptyState`**：中性细边 + `6px` 实心语义圆点徽章；开放式无虚线边框空态。

## 6. 明确禁止清单（红线）

1. 禁止在主题切换中使用任何 `clip-path` 圆形扩散。
2. 禁止 `transition: all`、`scale(0)` 入场、`ease-in` 曲线与硬偏移块影。
3. 禁止眉标（eyebrow / kicker）、单侧粗竖条（`side-tab`）与 `<12px` 字号。
4. 禁止按钮文字折行与整页横向溢出（`100vw`）。
5. 禁止删除既有 CSS 变量名或组件导出，保证四端向后兼容。
6. 禁止外部字体/CDN、英文枚举混入、语言前缀或虚假品牌资产/背书/SLA。
