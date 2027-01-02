# API 与契约增量说明（Batch 1 · B01–B09 · Bio 21 套主题）

本说明供集成器统一同步 `contracts/openapi.yaml`、`contracts/schemas/Bio.json`、`contracts/schemas/CreateResource.json`、`contracts/schemas/Detail.json` 与 `packages/api-client/src/schema.d.ts`。本分支严格未直接修改上述契约与生成文件。

## 1. `Theme.preset_id` 枚举扩展（8 -> 21）

在原有 `schema_version = 1`、`layout`、`button_style`、`brand_color`、`hide_platform_branding`、`blocks`（6 种互斥块）及 `seo` 字段 **100% 不变**的前提下，将 `Theme.preset_id` 扩展为以下 21 个稳定英文 ID：

| 编号 | `preset_id` | 中文展示名 | 分组 | 免费开放 | 推荐 `layout` |
|---|---|---|---|---|---|
| T01 | `minimal_light` | 简明白 | `classic`（基础经典） | 是 | `list` |
| T02 | `carbon_dark` | 深色碳黑 | `classic`（基础经典） | 是 | `list` |
| T03 | `emerald_glow` | 翡翠微光 | `featured`（精选风格） | 否（Lite+ / 权益） | `list` |
| T04 | `glass_frost` | 磨砂玻璃 | `featured`（精选风格） | 否（Lite+ / 权益） | `list` |
| T05 | `editorial_serif` | 杂志衬线 | `featured`（精选风格） | 否（Lite+ / 权益） | `list` |
| T06 | `bento_grid` | 便当网格 | `featured`（精选风格） | 否（Lite+ / 权益） | `bento` |
| T07 | `neo_brutal` | 新粗野主义 | `featured`（精选风格） | 否（Lite+ / 权益） | `list` |
| T08 | `sunset_mesh` | 落日渐变 | `featured`（精选风格） | 否（Lite+ / 权益） | `list` |
| T09 | `paper_note` | 纸笺 | `scene`（场景专题） | 否（Lite+ / 权益） | `list` |
| T10 | `gallery_frame` | 画廊 | `scene`（场景专题） | 否（Lite+ / 权益） | `grid_2col` |
| T11 | `business_card` | 名片 | `scene`（场景专题） | 否（Lite+ / 权益） | `grid_2col` |
| T12 | `podcast_show` | 播客 | `scene`（场景专题） | 否（Lite+ / 权益） | `list` |
| T13 | `product_catalog` | 产品目录 | `scene`（场景专题） | 否（Lite+ / 权益） | `grid_2col` |
| T14 | `photo_book` | 摄影集 | `scene`（场景专题） | 否（Lite+ / 权益） | `grid_2col` |
| T15 | `reading_list` | 阅读清单 | `scene`（场景专题） | 否（Lite+ / 权益） | `list` |
| T16 | `event_schedule` | 日程 | `scene`（场景专题） | 否（Lite+ / 权益） | `list` |
| T17 | `resume_sheet` | 个人简历 | `scene`（场景专题） | 否（Lite+ / 权益） | `list` |
| T18 | `music_album` | 音乐专辑 | `scene`（场景专题） | 否（Lite+ / 权益） | `list` |
| T19 | `works_index` | 作品索引 | `scene`（场景专题） | 否（Lite+ / 权益） | `list` |
| T20 | `club_notice` | 社团公告 | `scene`（场景专题） | 否（Lite+ / 权益） | `list` |
| T21 | `travel_journal` | 旅行手记 | `scene`（场景专题） | 否（Lite+ / 权益） | `list` |

## 2. 套餐与权益门禁规则（零历史迁移改动）

为避免修改已应用的 `db/postgres/002_plans.sql`，服务端 `internal/resources/bio_themes.go` 与边缘端 `internal/edge/bio_themes_css.go` 采用统一兼容判定顺序：

1. **有效 `entitlements` 显式授权**（`starts_at <= now() AND (ends_at IS NULL OR ends_at > now()) AND COALESCE(benefits->>'status','') NOT IN ('expired','refunded','revoked')`）：
   - `benefits.bio_themes` 为 `"all"` / `"premium"` / `"true"` / `"enabled"` 或 `true`
   - `benefits.premium_bio_themes` 为 `true`
   - 或 `benefits.mode = "prepaid"` 且 `benefits.tier IN ('lite','pro','team','business','enterprise')`
2. **`plan_versions.limits` 显式配置**：
   - `bio_themes`（字符串或布尔）与 `premium_bio_themes`（布尔）支持在未来新版本套餐修订中细粒度开启或关闭
   - 关闭值：`"free"` / `"basic"` / `"classic"` / `"none"` / `"false"` / `"disabled"` / `false`
3. **默认套餐层级兜底**：
   - `LOWER(plan_versions.tier) IN ('lite','pro','team','business','enterprise')` 允许全部 21 套主题
   - `free` 及未知层级默认仅允许 `minimal_light` 与 `carbon_dark`

> 后续 F 批/集成器如需在 `plan_versions` 新增修订或运营后台展示，建议统一补齐 `limits.bio_themes`（`free` 为 `"classic"`，`lite` 及以上为 `"all"`），无需修改历史迁移。

## 3. 接口错误与降级行为

- **创建/保存草稿/发布（`POST /workspaces/{wid}/resources`、`PUT .../bio`、`POST .../bio/publish`）**：
  - 未知 `preset_id`：`422 Unprocessable Entity`，`code: "validation_error"`
  - 无权益使用 T03–T21：`403 Forbidden`，`code: "feature_disabled"`，提示「该主题为扩展主题，当前空间仅可使用「简明白」与「深色碳黑」。请升级至 Lite 及以上套餐或开通主题权益后使用。」
- **边缘 SSR 渲染（`serveBioResource`）**：
  - 实时核验空间套餐 `tier`、`limits` 与有效 `entitlements`
  - 若降级后不再持有扩展主题权益，或快照中存在未知 `preset_id`，自动安全回退为 `minimal_light` 渲染，不中断访客访问且绝不泄露受保护页面 SEO/OG/头像
  - 响应 CSP 维持 `default-src 'none'; style-src 'unsafe-inline'; img-src 'self' https:; base-uri 'none'; frame-ancestors 'none'`，零外链字体、零脚本、零 `<iframe>`

## 4. 向后兼容说明

- `apps/dashboard/src/lib/apiM5.ts` 暂以本地 `BioThemeId` 扩展类型兼容尚未同步的 `packages/api-client/src/schema.d.ts`；待集成器更新契约并重新运行生成脚本后，可移除对应类型断言。
- 建议未来在 `Workspace` 响应中补充可选只读字段 `bio_themes_entitled?: boolean`，使控制台能够准确反映针对 `free` 空间单独授予的 `entitlements.bio_themes` 权益。当前控制台仅按 `workspace.tier` 预判锁徽标，最终权限仍完全由后端校验。
