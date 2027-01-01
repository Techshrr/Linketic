# Linketic 第三方组件与随附声明

本文件用于定位第三方材料及其使用范围。上游许可原文、版权、署名和附加声明继续有效。项目自身的权利说明不覆盖第三方材料。归属清单和自动识别结果不构成对具体发行方式的法律结论。

## 查找一项依赖

在 [逐版本清单](compliance/components.tsv) 中检索组件名。最后一列列出上游文件名及正文摘要，可在同目录的 texts-*.txt 中按 64 位摘要找到正文。相同正文只存一份。仅统一换行、去行尾空白和首尾空行。摘要用于归属匹配，不代替包管理器的制品完整性校验。inventory.json 记录输入与结果摘要。标为「-」的项目未提取到根目录独立文本，不能据此判断无需署名。

## 本次样本

以下区分**构建期/开发期依赖**、**随包/运行时依赖**与**实际制品复核证据**（`go.mod`、`go.sum`、`pnpm-lock.yaml` 与 `v1.2.7` / `v1.5.2` / `v1.5.3` / `v1.5.4` 保持字节级一致，零新增依赖，`compliance/*` 未改动）：

- **构建期 / 开发期依赖（锁文件与取样样本）**：
  - `pnpm-lock.yaml` 共 601 个包版本（与 `v1.2.7` / `v1.5.2` / `v1.5.3` / `v1.5.4` 哈希完全一致，零新增依赖）。当前 `compliance/inventory.json` 为 **Windows x64** 宿主机样本（此前因 `ops/docker/Dockerfile` 与 5 个工作区 `package.json` 的 `lint` 脚本调整而更新输入哈希）：共取样 467 个（生产依赖图 420 个、开发依赖图 47 个），其余 134 个因跨平台可选依赖未在当前宿主机安装而标作「锁定未取样」。对比同一锁文件在 **Linux x64** 宿主机的基线为取样 472 个（生产依赖图 424 个、开发依赖图 48 个）、129 个未取样、13 个缺根目录独立许可文本。
  - Windows x64 样本中未收集到根目录独立许可文本的 11 个已安装版本为：`@esbuild/win32-x64`（`0.25.12`、`0.27.7`）、`@redocly/openapi-core`（`1.34.25`）、`@tailwindcss/oxide-wasm32-wasi`（`4.3.5`）、`boolbase`（`1.0.0`）、`change-case`（`5.4.4`）、`dlv`（`1.1.3`）、`piccolore`（`0.1.3`）、`retext`（`9.0.0`）、`retext-latin`（`4.0.0`）、`retext-stringify`（`4.0.0`）。完整版本号见 TSV；Linux x64 基线下 `@esbuild/win32-x64` ×2 对应 `@esbuild/linux-x64` ×2，另含 `@img/sharp-libvips-linux-x64` 与 `@img/sharp-libvips-linuxmusl-x64`。上述 11 / 13 项均属构建期/开发期工具链依赖，未进入浏览器静态产物。
- **随包 / 运行时依赖（实际交付内容）**：
  - Go 依赖来自 `go.mod`，共 10 个直接、22 个间接（合计 32 个模块，与 `v1.2.7` / `v1.5.2` / `v1.5.3` / `v1.5.4` 完全一致，零新增依赖），编入 5 个交付 Go 二进制。上游模块根目录均取得许可文本；AWS SDK 与 Smithy 随附的 NOTICE 也在索引内。Go 运行时须单独核对实际构建工具链根目录的 `LICENSE`、`PATENTS` 及随附声明，不能用模块数量代替。
  - 前端随包交付部分为构建打包后的 JS/CSS 运行时库；Docker 应用镜像另包含基础镜像层（`alpine:3.21` 系统包与 `caddy:2.9-alpine`，实查摘要见下文）。
- **实测制品复核证据（`v1.5.3` / `v1.5.4` / `v1.5.5` / `v1.5.6` / `v1.6.0` / `v1.6.1` / `v1.6.2` / `v1.6.3`）与 `v1.6.4` 复核范围**：
  - 已核验 `v1.5.3` 制品：`linketic-v1.5.3-linux-amd64.tar.gz` 与 `linketic-v1.5.3-docker-bundle.tar.gz` 各自随附 `11/11` 份权利/合规文件且与源码一致；Docker 应用镜像内 `/app/rights` 含 `11` 份文件；5 个原生二进制与 Docker 应用镜像内二进制的 `go version -m` 模块并集各自与 `compliance/components.tsv` 完全一致（`32/32`）。
  - 已核验 `v1.5.4` 正式制品（Release `v1.5.4`，Tag `2875b2fa9031037227395519043f68f5b3a93cdd`）：`linketic-v1.5.4-linux-amd64.tar.gz` 与 `linketic-v1.5.4-docker-bundle.tar.gz` 各自随附 `11/11` 份权利/合规文件且与源码一致；原生二进制与 Docker 应用镜像的 `go version -m` 模块并集各自与 `compliance/components.tsv` 完全一致（`32/32`）。
  - 已核验 `v1.5.5` 历史制品（Release `v1.5.5`，Tag `65b09f77f321e08be73d5b4bb33d040ddfff9d09`）：原生包与 Docker 编排包各自随附 `11/11` 份权利/合规文件且与源码一致；原生与 Docker 镜像内 `core-api` 等 Go 二进制的依赖并集各自与 `compliance/components.tsv` 完全一致（`32/32`）。此项为 `v1.5.5` 历史核验记录。
  - 已核验 `v1.5.6` 历史制品（Release `v1.5.6`，Tag `bbb239cf2a04f61203d2455407f474e904add10a`）：`11/11` 份权利/合规文件与源码一致；Go 依赖模块并集与 `compliance/components.tsv` 完全一致（`32/32`）。此项为 `v1.5.6` 历史核验记录。
  - 已核验 `v1.6.0` 正式制品（Release `v1.6.0`，Tag 指向 `f4de48ad3d26266ad90a2daeb7016cd8e2cad0ae`）：原生包 `linketic-v1.6.0-linux-amd64.tar.gz`、Docker 编排包 `linketic-v1.6.0-docker-bundle.tar.gz` 与 Docker 应用镜像内 `/app/rights` 各自随附 `11/11` 份权利/合规文件且与源码一致；原生二进制与 Docker 应用镜像的 `go version -m` 模块并集各自与 `compliance/components.tsv` 完全一致（`32/32`）。此项为 `v1.6.0` 历史核验记录。
  - 已核验 `v1.6.1` 正式制品（Release `v1.6.1`，Tag 指向 `30321241c8bfff0700398707a684a7d1d5f777eb`）：原生包 `linketic-v1.6.1-linux-amd64.tar.gz`、Docker 编排包 `linketic-v1.6.1-docker-bundle.tar.gz` 与 Docker 应用镜像内 `/app/rights` 各自随附 `11/11` 份权利/合规文件且与源码一致；原生二进制与 Docker 应用镜像的 `go version -m` 模块并集各自与 `compliance/components.tsv` 完全一致（`32/32`）。此项为 `v1.6.1` 历史核验记录。
  - 已核验 `v1.6.2` 历史制品（Release `v1.6.2`，Tag 指向 `679ef00e5ff59cee393aaddabc4a29525150e9f1`）：原生包 `linketic-v1.6.2-linux-amd64.tar.gz`、Docker 编排包 `linketic-v1.6.2-docker-bundle.tar.gz` 与 Docker 应用镜像内 `/app/rights` 各自随附 `11/11` 份权利/合规文件且与源码一致；原生二进制与 Docker 应用镜像的 `go version -m` 模块并集各自与 `compliance/components.tsv` 完全一致（`32/32`）。此项为 `v1.6.2` 历史核验记录。
  - 历史记录 `v1.6.3`（Release `v1.6.3`，Tag 指向 `ef7c183f429f539f6b72a43702e973f72cb6fa48`）：无新增第三方依赖，`go.mod`、`go.sum`、`pnpm-lock.yaml` 字节未变（与 `v1.2.7`–`v1.6.2` 字节级一致）；因非依赖工程文件（`ops/docker/Dockerfile`、`ops/docker/base/docker-compose.base.yml`、`packages/ui/package.json`）变更曾重新生成 `compliance/inventory.json` 并确认 `components.tsv` 与 `texts-*.txt` 零新增依赖变更。
  - 本版 `v1.6.4` 无新增第三方依赖，`go.mod`、`go.sum`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`、`package.json` 及全部 `apps/*/package.json`、`packages/*/package.json` 字节均未变更（与 `v1.2.7`–`v1.6.3` 字节级一致）。仅因非依赖编排文件 `ops/docker/base/docker-compose.base.yml`（补充 2C4G 内存配额默认值与 ClickHouse 内联低内存配置）变更，已刷新 `compliance/inventory.json` 输入哈希并核验 `components.tsv` 与 `texts-*.txt` 零变更；最终 `v1.6.4` 制品构建后将重复执行上述 `11/11` 权利文件核验与 `32/32` Go 模块并集复核。
- **仍待核验事项与边界说明**：
  - 134 个跨平台可选 npm 依赖包未在当前 Windows x64 样本安装/取样；
  - `clickhouse/clickhouse-server:24.12-alpine` 镜像内层未在本地拉取核查；
  - Go 工具链自身的 `LICENSE`、`PATENTS` 须按实际构建工具链单独核对；
  - 本文件及 `compliance/` 归属清单仅用于核对与溯源，不构成法律结论或法律建议。上述数字只适用于本次样本，新的清单生成后需同步修改本页。

## 重点核对

| 材料 | 仓库中的用途 | 随包与使用注意事项 |
| --- | --- | --- |
| React、Astro、TanStack、Vite 等 | 页面和构建 | 区分最终 JS、CSS 与纯构建依赖，保留适用的许可和声明 |
| Lucide 和 Feather | 通用图标 | lucide-react 元数据写 ISC，包内另保留 Feather 图标的 MIT 声明，随附两部分 |
| world-atlas、topojson-client、d3-geo | 流量地图与底图 | 分别复核程序许可和 Natural Earth 底图来源。地图数据不可据此认作项目原创 |
| DOMPurify、Lightning CSS、libvips、victory-vendor | 净化、样式、图片处理及图表 | 核清双许可的适用分支、多许可并存、是否修改及实际交付范围。对适用的 MPL、LGPL 等要求单独核实源码和重新链接等义务 |
| Go 运行时、Caddy、Alpine、apk 包 | 原生二进制及应用容器 | 按实际工具链或镜像摘要另列运行时、内置模块、系统包及对应许可。应用镜像自身也需审核 |
| PostgreSQL、Redis、ClickHouse、MinIO | Compose 外部服务 | 引用镜像与重新分发镜像分开核对。redis:7-alpine 是浮动引用，核对实际小版本和摘要，不能由 go-redis 的 BSD 许可推断服务端许可。MinIO 需核对上游 AGPL、镜像供应方条款、修改与分发方式 |
| 字体、图标、商标、宣传图、手册截图 | 展示材料 | 对外发布前逐项留存素材来源和使用依据。系统字体名不等于分发字体文件。其他品牌仍属相应权利人 |
| Google、GitHub、Stripe、Cloudflare 等接口 | 可选外部服务 | 独立遵守各服务条款，SDK 许可不能替代服务合同。Mailpit 等测试设施单独识别 |

### 容器镜像实查摘要

- 应用镜像包含未修改的 `alpine:3.21`（实测 `3.21.10`）36 个系统包（含 `bash-5.2.37-r0` / `readline-8.2.13-r0` `GPL-3.0-or-later`、`postgresql16-client-16.16-r0` / `libpq-17.12-r0` PostgreSQL License、`curl`/`libcurl-8.14.1-r3`、`jq-1.8.2-r0`、`tzdata-2026f-r0`、`ca-certificates-20261020-r0`、`musl-1.2.5-r12`），以及 `caddy:2.9-alpine` 内 `caddy v2.9.1`（Apache-2.0，摘要 `sha256:b4e3952384eb9524a887633ce65c752dd7c71314d2c2acf98cd5c715aaa534f0`）。因 Go 程序采用 `CGO_ENABLED=0` 构建，未与系统 GPL 包链接；对外再分发应用镜像时须注明系统包来自 Alpine 官方源并保留对应源码获取途径。
- 外部基础镜像仅作引用、不随离线归档导出：`postgres:16-alpine` 实测 PostgreSQL `16.16`（PostgreSQL License）；`redis:7-alpine` 实测 Redis `7.4.12`（RSALv2 / SSPLv1 双源可用许可，非 BSD，切勿与 `go-redis/v9` BSD-2-Clause 混淆）；`clickhouse/clickhouse-server:24.12-alpine` 上游 Apache-2.0（本次未拉取镜像内层核查）；`cgr.dev/chainguard/minio@sha256:c993248207127cc1e7d551822093bfc1c23b11b23fa27dea9b97544de95571b7` 上游 AGPL-3.0，未获书面授权不得随包镜像或再分发。

## 发行复核

1. 对照锁文件和构建工具链重扫，核实实际 JS、二进制和镜像内容，按版本记录「已随附」「未进入制品及依据」「待补证」。对适用组件保留完整上游通知及必要的源码提供方式。
2. 原生和 Docker 编排压缩包根目录均应携带六份权利文件与 compliance。Docker 应用镜像对应 /app/rights。单独发布静态资源时也要核对适用通知的可获取性，不要把整个项目目录映射为公开静态站点。当前 `apps/{web,dashboard,admin}/dist` 与原生包 `static/` 内未内置独立通知文件或页面路由，若脱离完整发行包/容器单独托管静态站，须另行提供可公开访问的第三方声明入口。
3. 若采用离线镜像分发，在核清基础镜像再分发条件前不要添加 --include-base-images。当前索引没有包含镜像文件系统内的所有包。待核项未处理的实际制品不得标记为已完成许可审核。

参考入口：[GitHub 条款](https://docs.github.com/en/site-policy/github-terms/github-terms-of-service)、[Redis 版本许可](https://redis.io/legal/licenses/)、[Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0)、[GNU AGPLv3](https://www.gnu.org/licenses/agpl-3.0.html)、[Natural Earth](https://www.naturalearthdata.com/about/terms-of-use/)。
