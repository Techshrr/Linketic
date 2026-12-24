# 前后端技术栈选型与工程架构规范

**文档属性**：技术选型与工程基建标准（团队协作版）  
**架构模式**：前后端彻底解耦 + Go 核心引擎 + 独立边缘跳转网关  
**适用场景**：出海 SaaS 订阅 + 国内团队协作 + 未来企业 Docker 私有化交付  

---

## 一、前端技术栈（官网与控制台彻底解耦）

前端拆分为两个独立应用，避免营销页与重交互控制台互相拖累构建速度和发布节奏。

### 1.1 官网、定价页与帮助文档（`apps/web`）
| 维度 | 选型方案 | 选型理由 |
| :--- | :--- | :--- |
| **核心框架** | **Astro 5** | 纯静态构建（SSG），零冗余 JS 运行时，极致 SEO 与首屏加载速度 |
| **样式方案** | **Tailwind CSS v4** | 原子化样式，快速还原高转化微光/留白视觉设计 |
| **国际化（i18n）** | **Astro 原生 i18n 路由** | 原生支持 `/en/`、`/zh-CN/`、`/ja/` 等多语言静态路径与独立 SEO Meta |
| **首屏交互组件** | **React Islands（局部水合）** | 仅在首屏“四合一试用工作台（短链/文本/文件/主页）”局部加载 React，其余页面保持纯 HTML |
| **部署托管** | **Cloudflare Pages / 静态 CDN** | 全球边缘秒开，与后端发版完全隔离 |

### 1.2 SaaS 控制台与 Bio 编辑器（`apps/dashboard`）
| 维度 | 选型方案 | 选型理由 |
| :--- | :--- | :--- |
| **核心框架** | **React 19 + TypeScript + Vite** | 生态最成熟，团队招聘与协作成本最低，Vite 本地热更新极快 |
| **UI 组件库** | **shadcn/ui + Radix UI + Tailwind CSS** | 源码级可控，无样式黑盒，极易定制暗黑模式与品牌主题 |
| **路由管理** | **TanStack Router**（或 React Router v7） | 强类型路由参数与搜索条件校验，适合复杂筛选列表 |
| **服务端状态** | **TanStack Query (React Query)** | 自动处理接口缓存、乐观更新、分页游标与失败重试 |
| **表单与校验** | **React Hook Form + Zod** | 高性能复杂表单（智能路由规则、UTM 模板），Zod 校验与后端 Schema 对齐 |
| **Bio 拖拽编辑器** | **dnd-kit** | 轻量无障碍拖拽库，完美支持列表/网格双布局模块排序 |
| **大文件直传** | **Uppy（或 tus-js-client）** | 原生支持 Presigned URL 直传、大文件分片断点续传与进度条 |
| **数据可视化** | **Recharts / Apache ECharts** | 支撑点击趋势折线图、世界/中国地理分布热力图与设备占比饼图 |
| **API 类型同步** | **openapi-typescript + openapi-fetch** | 根据后端 `openapi.yaml` 自动生成强类型请求客户端，消灭手写接口类型 |

---

## 二、后端技术栈（业务 API 与边缘网关分离）

后端统一使用 **Go**，在保证极高并发和极低内存占用的同时，天然支持编译为单二进制文件，方便后续打包企业私有化版本。

### 2.1 核心业务服务（`services/core-api`）
| 维度 | 选型方案 | 选型理由 |
| :--- | :--- | :--- |
| **开发语言** | **Go 1.23+** | 强类型、并发模型清晰、编译与部署极简 |
| **Web 框架** | **Chi**（或 Gin / Echo） | 贴近标准库 `net/http`，中间件生态完善，无过度封装 |
| **OpenAPI 代码生成** | **oapi-codegen** | 从 `openapi.yaml` 自动生成路由接口与参数校验结构体（Contract-First） |
| **数据库访问** | **pgx/v5 + sqlc** | 直接从标准 SQL 生成类型安全的 Go 代码，零反射开销、无 ORM 性能黑盒 |
| **数据库迁移** | **Goose**（或 golang-migrate） | 标准化 SQL 版本控制，CI/CD 自动执行变更 |
| **身份认证与权限** | **JWT (Access/Refresh) + 自建 OAuth2 适配层** | 统一接入 Email Magic Link、Google、GitHub 以及国内企微/飞书/钉钉登录 |
| **对象存储 SDK** | **AWS SDK for Go v2 (S3 兼容)** | 一套代码同时兼容 Cloudflare R2、阿里云 OSS、腾讯云 COS 与本地 MinIO |
| **结构化日志与监控** | **log/slog + OpenTelemetry + Prometheus** | 标准库高性能 JSON 日志，全链路追踪与指标暴露 |

### 2.2 边缘跳转与渲染网关（`services/edge-router`）
| 维度 | 选型方案 | 选型理由 |
| :--- | :--- | :--- |
| **运行形态** | **独立无状态 Go 服务** | 与 `core-api` 共享内部 Domain 包，但不依赖重业务逻辑，可全球多点轻量部署 |
| **进程内 L1 缓存** | **maypok86/otter**（或 dgraph-io/ristretto） | 极高吞吐的并发 LRU/W-TinyLFU 内存缓存，扛住单条爆款短链突发流量 |
| **地理与 UA 解析** | **MaxMind GeoIP2 (本地 mmdb) + ua-parser** | 纯本地内存毫秒级解析国家/城市与设备信息，绝不调用外部慢接口 |
| **文本与 Bio 渲染** | **Go `html/template` + 边缘缓存** | 服务端直出轻量 HTML（内置 Tailwind 精简样式），保证全球移动端秒开与 SEO |
| **异步日志队列** | **内存 Ring Buffer → Redis Streams** | 跳转请求零阻塞，后台协程批量上报至 ClickHouse 消费者 |

---

## 三、数据存储与基础设施技术栈

| 层级 | 选型方案 | 核心职责 |
| :--- | :--- | :--- |
| **核心关系库 (OLTP)** | **PostgreSQL 16+** | 存储租户、域名、短链资源、文件元数据与 JSONB 路由/Bio 配置 |
| **缓存与消息队列** | **Redis 7 / Valkey** | L2 热短链缓存、API 令牌桶限流、Redis Streams 点击队列、Pub/Sub 缓存失效广播 |
| **实时分析库 (OLAP)** | **ClickHouse** | 承接高并发点击/下载事件写入，毫秒级多维下钻聚合与 UV 去重 |
| **对象存储（海外/国内）** | **Cloudflare R2 + 阿里云 OSS（可选）** | R2 零出口流量费守住利润底线；OSS 作为国内高速付费存储区 |
| **自定义域名 SSL** | **Cloudflare for SaaS + Caddy 2** | 海外走 CF for SaaS 自动签发；国内及私有化节点走 Caddy On-Demand TLS |
| **事务邮件与防刷** | **Amazon SES + Cloudflare Turnstile** | 高到达率低成本邮件；海内外通用的无感人机验证 |
| **全球与国内支付** | **Stripe**（含 Alipay/WeChat Pay） | 一套 Webhook 打通双边订阅；海外个人业务后期可评估 Paddle/Creem |

---

## 四、推荐 Monorepo 工程目录结构

```text
unified-link-platform/
├── apps/
│   ├── web/                    # Astro 官网、定价页、多语言 SEO 与文档
│   └── dashboard/              # React + Vite 控制台、数据看板、Bio 拖拽编辑器
├── services/
│   ├── core-api/               # Go 核心业务 API（认证、CRUD、计费、风控、开放 API）
│   ├── edge-router/            # Go 边缘跳转网关（301/302、智能路由、SSR 渲染）
│   └── analytics-worker/       # Go 异步消费者（Redis Streams -> ClickHouse 批量落库）
├── packages/
│   ├── api-spec/               # openapi.yaml 与 JSON Schema 唯一真理源
│   └── internal-go/            # Go 共享包（数据库模型、缓存键规范、风控工具）
├── deploy/
│   ├── docker-compose.dev.yml  # 本地一键全栈环境（PG + Redis + ClickHouse + MinIO + Caddy）
│   └── caddy/                  # 国内/私有化节点 Caddyfile 生产配置
└── Makefile                    # 统一命令：make gen-api / make dev / make test
```