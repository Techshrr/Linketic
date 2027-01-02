# Batch 1 · B01–B09 · 个人主页共用编辑器与 21 套独立主题验收证据

> **集成状态**：已合入 `feat/full-b1-r-b-w`，当前为 **`待复验`**（原开发分支自测草稿，待 Batch 1 双路独立验证智能体复跑真实业务入口与 Playwright 后置为 `通过`）。

- **基线提交**：`b7456b4f2fe2f49a38c77d46bf4eda897c2fb5a8`
- **分支**：`feat/full-b-bio-themes`
- **范围**：`B01`–`B09`（对应 `T01`–`T21` 全部 21 套个人主页主题）
- **契约说明**：详见 `docs/api-delta-b.md`（本分支未直接修改 `contracts/openapi.yaml`、`contracts/schemas/Bio.json`、`packages/api-client/src/schema.d.ts` 及历史迁移 `db/postgres/*`）。

## 1. 21 套主题独立排版与结构矩阵（T01–T21）

所有 21 套主题在容器宽度、头部/头像组合、分隔样式、卡片/按钮层次与网格节奏上均具备唯一可验证签名（Playwright 实机采集 21 个不同 `signature`，零重复）：

| 编号 | `preset_id` | 中文名 | 分组 | 权益门禁 | 推荐布局 | 桌面宽度 / 独立排版结构 | 实机验证（1440×900 & 390×844） |
|---|---|---|---|---|---|---|---|
| T01 | `minimal_light` | 简明白 | 基础经典 | 免费 | `list` | `580px`，浅色中性单列，无渐变/无滤镜（100% 回归一致） | PASS（溢出 `0/0`，焦点 `2px/solid`，动效 `0`，外链请求 `0`） |
| T02 | `carbon_dark` | 深色碳黑 | 基础经典 | 免费 | `list` | `580px`，暗色碳黑单列，无渐变/无滤镜（100% 回归一致） | PASS（溢出 `0/0`，焦点 `2px/solid`，动效 `0`，外链请求 `0`） |
| T03 | `emerald_glow` | 翡翠微光 | 精选风格 | Lite+/权益 | `list` | `560px`，深绿画布 + 静态柔和翡翠光晕 + 头像光环 + 眉标胶囊 | PASS（溢出 `0/0`，焦点 `2px/solid`，动效 `0`，外链请求 `0`） |
| T04 | `glass_frost` | 磨砂玻璃 | 精选风格 | Lite+/权益 | `list` | `580px`，分层半透明面板 + `@supports not (backdrop-filter:blur(1px))` 实色回退 | PASS（溢出 `0/0`，焦点 `2px/solid`，动效 `0`，外链请求 `0`） |
| T05 | `editorial_serif` | 杂志衬线 | 精选风格 | Lite+/权益 | `list` | `620px`，系统中文衬线（零外链字体）+ 双线刊头 + 竖线导语 + 底部横线条目行 | PASS（溢出 `0/0`，焦点 `2px/solid`，动效 `0`，外链请求 `0`） |
| T06 | `bento_grid` | 便当网格 | 精选风格 | Lite+/权益 | `bento` | `660px`，分栏 Hero 卡片 + 双栏密度网格 + 奇数块自动跨列填平空洞 + 手机单列 | PASS（溢出 `0/0`，焦点 `2px/solid`，动效 `0`，外链请求 `0`） |
| T07 | `neo_brutal` | 新粗野主义 | 精选风格 | Lite+/权益 | `list` | `580px`，明黄粗边头部盒 + `2.5px` 硬边框 + `4px 4px 0` 偏移阴影 + 零抖动按压反馈 | PASS（溢出 `0/0`，焦点 `2px/solid`，动效 `0`，外链请求 `0`） |
| T08 | `sunset_mesh` | 落日渐变 | 精选风格 | Lite+/权益 | `list` | `580px`，纯色 `#fff3ea` 回退 + 静态暖色网格背景 + 暖阳顶条卡片头 + 深咖高对比文字 | PASS（溢出 `0/0`，焦点 `2px/solid`，动效 `0`，外链请求 `0`） |
| T09 | `paper_note` | 纸笺 | 场景专题 | Lite+/权益 | `list` | `600px`，横线信笺纸底 + 左侧红竖线装订 + 右上虚线签标 + 虚线分隔行 | PASS（溢出 `0/0`，焦点 `2px/solid`，动效 `0`，外链请求 `0`） |
| T10 | `gallery_frame` | 画廊 | 场景专题 | Lite+/权益 | `grid_2col` | `720px`，宽幅展厅 + 装裱方框头像 + 双列居中极简展品题注卡片 | PASS（溢出 `0/0`，焦点 `2px/solid`，动效 `0`，外链请求 `0`） |
| T11 | `business_card` | 名片 | 场景专题 | Lite+/权益 | `grid_2col` | `600px`，顶色条名片卡座 + 左文案右头像横向双栏 + 底部信息条与双列入口 | PASS（溢出 `0/0`，焦点 `2px/solid`，动效 `0`，外链请求 `0`） |
| T12 | `podcast_show` | 播客 | 场景专题 | Lite+/权益 | `list` | `600px`，暗色封面徽章头图 + 条纹分集纵向清单 + 两位序号芯片 + 播放三角按钮 | PASS（溢出 `0/0`，焦点 `2px/solid`，动效 `0`，外链请求 `0`） |
| T13 | `product_catalog` | 产品目录 | 场景专题 | Lite+/权益 | `grid_2col` | `680px`，双列陈列卡片墙 + 顶部规格标签留白槽 + 底部动作栏（零虚构价格） | PASS（溢出 `0/0`，焦点 `2px/solid`，动效 `0`，外链请求 `0`） |
| T14 | `photo_book` | 摄影集 | 场景专题 | Lite+/权益 | `grid_2col` | `700px`，画册宽边距 + 白色胶片留白相框 + 低干扰衬线题注双列 | PASS（溢出 `0/0`，焦点 `2px/solid`，动效 `0`，外链请求 `0`） |
| T15 | `reading_list` | 阅读清单 | 场景专题 | Lite+/权益 | `list` | `600px`，左对齐书签线脊柱 + 书单编号行（`01`/`02`）+ 紧凑摘要排版 | PASS（溢出 `0/0`，焦点 `2px/solid`，动效 `0`，外链请求 `0`） |
| T16 | `event_schedule` | 日程 | 场景专题 | Lite+/权益 | `list` | `640px`，左侧竖线时间轴 + 圆形节点 + 序号徽标 + 真实 `end_at` 截止标签 | PASS（溢出 `0/0`，焦点 `2px/solid`，动效 `0`，外链请求 `0`） |
| T17 | `resume_sheet` | 个人简历 | 场景专题 | Lite+/权益 | `list` | `720px`，A4 纸张外框 + 双栏摘要头 + `2px` 粗下划线分节 + 高密度条目行 | PASS（溢出 `0/0`，焦点 `2px/solid`，动效 `0`，外链请求 `0`） |
| T18 | `music_album` | 音乐专辑 | 场景专题 | Lite+/权益 | `list` | `600px`，暗色封面 + 静态 CSS 黑胶唱片圈 + 曲目分隔行（`LINK`）+ 等宽袖套注脚 | PASS（溢出 `0/0`，焦点 `2px/solid`，动效 `0`，外链请求 `0`） |
| T19 | `works_index` | 作品索引 | 场景专题 | Lite+/权益 | `list` | `680px`，瑞士档案索引表头（序号/条目名称/类型）+ 三位等宽序号三栏对齐（含失效文件卡对齐） | PASS（溢出 `0/0`，焦点 `2px/solid`，动效 `0`，外链请求 `0`） |
| T20 | `club_notice` | 社团公告 | 场景专题 | Lite+/权益 | `list` | `620px`，斜纹公告板顶栏 + 首项置顶强调边框与「置顶」徽标 + 分区列表 | PASS（溢出 `0/0`，焦点 `2px/solid`，动效 `0`，外链请求 `0`） |
| T21 | `travel_journal` | 旅行手记 | 场景专题 | Lite+/权益 | `list` | `640px`，右上圆形「手记」邮戳 + 拍立得头像框 + 虚线分隔线 + 宽松章节行距 | PASS（溢出 `0/0`，焦点 `2px/solid`，动效 `0`，外链请求 `0`） |

## 2. 安全、无障碍与兼容红线验证

- **零外链资源与严格 CSP**：全部 21 套 SSR 响应头保持 `default-src 'none'; style-src 'unsafe-inline'; img-src 'self' https:; base-uri 'none'; frame-ancestors 'none'`；Playwright 实机验证 21/21 套外部网络请求均为 `0`。
- **零脚本 / 零 iframe / 零尾随 `→`**：`internal/edge/bio_themes_test.go` 与 `tests/e2e/full-b-bio-21-themes.mjs` 均已逐套断言通过。
- **对比度与无障碍**：
  - 极端品牌色（`#ffffff`、`#000000`、`#ffff00`）经 WCAG `contrastRatio >= 4.5` 守卫验证，`accent-ink`、`on-brand` 均保持清晰可读。
  - 全部 19 套扩展主题均包含 `@media(prefers-reduced-motion:reduce)`、`@media(forced-colors:active)`，且 `:hover` 不使用 `transform` 避免文字模糊。
  - `glass_frost` 包含 `@supports not (backdrop-filter:blur(1px))` 实色回退。
  - `Tab` 键焦点均命中 `A` 元素且轮廓实测为 `2px solid`。
- **零字段丢失与边界覆盖**：
  - 前后端单测均验证在全部 21 套主题间往返切换，`blocks` 中 6 种互斥块及 `start_at`、`end_at`、`grid_span`、`icon`、`seo`、`avatar_url` 字段深拷贝完整保留、顺序不变。
  - 覆盖 `0` / `1` / `60` 块通过与 `61` 块 `422` 拒绝、无头像首字占位、隐藏/未来/过期块过滤、已失效 `file_card` 降级、隐私安全 `embed_media` 卡片及受保护页屏蔽 SEO/OG/头像。

## 3. 实测命令与结果

| 类别 | 命令 | 结果 |
|---|---|---|
| Go 格式 | `gofmt -l cmd internal` | 通过（空输出） |
| 资源层单测 | `go test -v ./internal/resources -run "TestCheckBioThemesEntitlementDB\|TestValidateBio\|TestAll21BioThemes\|TestBioThemesEntitlement\|TestValidateAll21"` | PASS（含真实 PG `linketic_b_test` 验证 `free` 拒、`lite` 放行、权益生效与过期回收） |
| 边缘层单测 | `go test -v ./internal/edge -run "TestRenderBioHTML\|TestAll21Themes\|TestExtendedThemeEdgeCases\|TestNoForbidden\|TestEdgeBioThemesEntitlementDB"` | PASS（含真实 PG `linketic_b_test` + Redis `/4` 验证 Free 回退 `minimal_light`、Pro 正常渲染 `emerald_glow`） |
| 前端单测 | `node --test apps/dashboard/src/lib/bioThemes.test.ts` | PASS（3/3） |
| 前端静态检查 | `pnpm --filter @linketic/dashboard lint` | PASS（63 个文件） |
| 前端类型检查 | `pnpm --filter @linketic/dashboard typecheck` | PASS（0 错误） |
| 前端构建 | `pnpm --filter @linketic/dashboard build` | PASS（`vite build`，`1.83s`，`BioPage` chunk `61.16 kB`） |
| 实机浏览器回归 | `node tests/e2e/full-b-bio-21-themes.mjs` | PASS（21/21 套，桌面 `1440×900` + 移动 `390×844` + `reducedMotion: reduce` + 键盘焦点 + 唯一结构签名） |
| 临时资源清理 | DROP `linketic_b_test` + `redis-cli -n 4 FLUSHDB` | `CLEANUP_OK`（未触碰 `linketic_test` 或 `openforum-*`） |

## 4. 视觉抽检修复记录

实机截图抽检中发现并已当场修复 2 处细节，修复后已重新导出快照、重跑 Playwright 并二次核图确认：
1. `works_index`：已失效 `file_card` 原先仅渲染 2 个网格子元素导致 `004` 竖向折行；已对齐为严格 3 栏（`004` / `已失效文件卡` / `暂不可用`）。
2. `product_catalog`：已失效 `file_card` 原先缺少 `.catalog-slot` 与 `.catalog-foot` 导致与相邻卡片高度节奏不一致；已补齐统一商品卡片槽位结构。
3. `ThemePicker.tsx`：`club_notice` 缩略图中的置顶条目由单边 `border-l-2` 改为完整琥珀描边 + 圆点标识（符合设计检查规则）。

> 代表性全量桌面/移动截图已保存于本地临时目录 `brain/79ce166c-f93f-4047-bb4f-7349666dbe98/scratch/bio-screenshots/`（未提交至 Git，不会进入发行包）。

## 5. 尚未验证项

- 前端 `BioPage.tsx` 联调完整后端 API 流程（创建/自动保存/送审/发布 21 套主题端到端点击）待集成器合并 `contracts/openapi.yaml`、`schema.d.ts` 后在 Batch 集成阶段统一执行全栈 E2E。
