# 核心接口契约（OpenAPI 3.1）、数据库 DDL 与 JSON Schema 规范

**文档属性**：研发契约规范（Contract-First）  
**适用角色**：前端、后端、网关与测试工程师  
**使用方式**：后端维护 `openapi.yaml`，CI 自动运行 `oapi-codegen`（生成 Go 服务端代码）与 `openapi-typescript`（生成 React 前端 SDK）。

---

## 一、核心数据库表结构（ER 核心 DDL）

### 1.1 PostgreSQL（核心业务与路由层）

```sql
-- 1. 工作空间（多租户核心，个人账号也默认建一个 Personal Workspace）
CREATE TABLE workspaces (
    id              UUID PRIMARY KEY, -- 使用 UUIDv7，自带时间有序性
    name            VARCHAR(100) NOT NULL,
    slug            VARCHAR(64) UNIQUE NOT NULL,
    plan_tier       VARCHAR(32) NOT NULL DEFAULT 'free', -- free / lite / pro / business / enterprise
    quota_config    JSONB NOT NULL DEFAULT '{}',         -- 链接数、存储上限、数据留存天数等
    stripe_cust_id  VARCHAR(128),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 2. 域名管理表（同时支撑官方公共域、国内专用域与客户自定义域名）
CREATE TABLE domains (
    id               UUID PRIMARY KEY,
    workspace_id     UUID REFERENCES workspaces(id), -- NULL 表示平台公共域
    hostname         VARCHAR(255) UNIQUE NOT NULL,   -- 如 s.brand.io / go.acme.com
    domain_role      VARCHAR(24) NOT NULL,           -- short_link / file_cdn / bio_only
    region_group     VARCHAR(24) NOT NULL DEFAULT 'global', -- global / cn
    ssl_provider     VARCHAR(32) NOT NULL,           -- cloudflare_saas / caddy_acme
    verify_status    VARCHAR(24) NOT NULL DEFAULT 'pending', -- pending / dns_verified / ssl_issuing / active / failed
    default_redirect TEXT,                           -- 根路径访问时的默认跳转地址
    not_found_url    TEXT,                           -- 404 兜底跳转地址
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 3. 物理文件对象表（按 SHA-256 哈希去重，支持秒传与全平台一键哈希封禁）
CREATE TABLE file_blobs (
    id               UUID PRIMARY KEY,
    sha256           CHAR(64) UNIQUE NOT NULL,
    storage_provider VARCHAR(24) NOT NULL,           -- r2_global / oss_cn
    object_key       VARCHAR(512) NOT NULL,          -- 对象存储路径
    mime_type        VARCHAR(128) NOT NULL,
    size_bytes       BIGINT NOT NULL,
    audit_status     VARCHAR(24) NOT NULL DEFAULT 'pending', -- pending / safe / blocked
    ref_count        INT NOT NULL DEFAULT 1,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 4. 统一短链资源表（URL / 文件 / 文本 / 个人主页统一在此寻址）
CREATE TABLE short_resources (
    id               UUID PRIMARY KEY,
    workspace_id     UUID NOT NULL REFERENCES workspaces(id),
    domain_id        UUID NOT NULL REFERENCES domains(id),
    slug             VARCHAR(128) NOT NULL,          -- 短码或自定义别名
    resource_type    VARCHAR(16) NOT NULL,           -- url / file / text / bio
    title            VARCHAR(160),

    -- 按类型使用的载荷字段
    target_url       TEXT,                           -- resource_type = 'url'
    file_blob_id     UUID REFERENCES file_blobs(id), -- resource_type = 'file'
    file_meta        JSONB,                          -- 原文件名、强制下载/内联预览标记
    content_payload  JSONB,                          -- text(语言/内容或R2键) 或 bio(主题/模块Schema)

    -- 统一横向能力：智能路由与访问控制
    routing_rules    JSONB NOT NULL DEFAULT '{}',    -- 详见第三节 JSON Schema
    password_hash    TEXT,                           -- Argon2/Bcrypt，非空则开启密码门控
    active_from      TIMESTAMPTZ,                    -- 定时生效时间
    expires_at       TIMESTAMPTZ,                    -- 定时失效时间
    max_clicks       INT,                            -- 达到点击次数上限后失效
    status           VARCHAR(24) NOT NULL DEFAULT 'active', -- active / paused / expired / blocked_abuse

    created_by       UUID NOT NULL,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at       TIMESTAMPTZ
);

-- 核心热查询索引：网关仅凭 (domain_id, slug) 唯一命中
CREATE UNIQUE INDEX idx_resources_domain_slug
    ON short_resources (domain_id, slug)
    WHERE deleted_at IS NULL;

CREATE INDEX idx_resources_workspace_type
    ON short_resources (workspace_id, resource_type, created_at DESC);
```

### 1.2 ClickHouse（高并发点击与下载统计层）

为兼顾出海 GDPR 隐私合规与精准 UV 统计，不存明文 IP，由网关按 `HMAC_SHA256(IP + UA + 当日UTC日期, 每日轮换盐值)` 生成 `visitor_hash`：

```sql
CREATE TABLE analytics_events (
    occurred_at    DateTime64(3, 'UTC'),
    workspace_id   UUID,
    resource_id    UUID,
    domain_id      UUID,
    resource_type  LowCardinality(String), -- url / file / text / bio
    event_type     LowCardinality(String), -- click / download / view
    visitor_hash   FixedString(32),        -- 匿名去重访客指纹（用于 uniqCombined 计算 UV）
    country_code   LowCardinality(String),
    region         LowCardinality(String),
    city           LowCardinality(String),
    device_type    LowCardinality(String), -- desktop / mobile / tablet
    os_name        LowCardinality(String),
    browser_name   LowCardinality(String),
    referer_host   String,
    utm_source     LowCardinality(String),
    utm_medium     LowCardinality(String),
    utm_campaign   LowCardinality(String),
    ab_variant     LowCardinality(String), -- 记录 A/B 分流命中的目标分支
    is_bot         UInt8                   -- 1=爬虫/社交预览Bot，报表默认过滤
)
ENGINE = MergeTree()
PARTITION BY toYYYYMM(occurred_at)
ORDER BY (workspace_id, resource_id, occurred_at)
TTL occurred_at + INTERVAL 3 YEAR;
```

---

## 二、OpenAPI 3.1 核心接口契约草案

* **认证方式**：控制台使用 HttpOnly Cookie / Bearer JWT + 请求头 `X-Workspace-Id`；开发者 API 使用 `Authorization: Bearer sk_live_xxx`。
* **错误规范**：所有错误响应遵循 **RFC 9457 (Problem Details)** 标准。
* **生态兼容路由**：额外提供 `/api/compat/yourls-api.php` 与 `/api/compat/picgo`。

```yaml
openapi: 3.1.0
info:
  title: Unified Link & Content Distribution Platform API
  version: 1.0.0
servers:
  - url: https://api.brand.com/api/v1
    description: Global Control Plane
  - url: https://api.brand.cn/api/v1
    description: China Control Plane

security:
  - BearerAuth: []

paths:
  /resources:
    get:
      operationId: listResources
      summary: 分页查询工作空间下的资源列表
      parameters:
        - name: X-Workspace-Id
          in: header
          required: true
          schema: { type: string, format: uuid }
        - name: type
          in: query
          schema: { type: string, enum: [url, file, text, bio] }
        - name: domain_id
          in: query
          schema: { type: string, format: uuid }
        - name: tag
          in: query
          schema: { type: string }
        - name: q
          in: query
          schema: { type: string }
        - name: cursor
          in: query
          schema: { type: string }
        - name: limit
          in: query
          schema: { type: integer, minimum: 1, maximum: 100, default: 20 }
      responses:
        '200':
          description: 成功返回资源列表与游标
          content:
            application/json:
              schema:
                type: object
                properties:
                  items:
                    type: array
                    items: { $ref: '#/components/schemas/ShortResource' }
                  next_cursor: { type: string, nullable: true }

    post:
      operationId: createResource
      summary: 创建短链 / 文本分享 / 文件短链 / 个人主页
      parameters:
        - name: X-Workspace-Id
          in: header
          required: true
          schema: { type: string, format: uuid }
        - name: Idempotency-Key
          in: header
          schema: { type: string }
      requestBody:
        required: true
        content:
          application/json:
            schema: { $ref: '#/components/schemas/CreateResourceRequest' }
      responses:
        '201':
          description: 创建成功
          content:
            application/json:
              schema: { $ref: '#/components/schemas/ShortResource' }
        '409':
          description: 同域名下 Slug 已存在
        '422':
          description: 触发安全黑名单（钓鱼网址）或套餐配额超限

  /resources/{id}:
    patch:
      operationId: updateResource
      summary: 更新资源目标、路由规则、Bio 配置或访问策略（自动广播边缘缓存失效）
      parameters:
        - name: id
          in: path
          required: true
          schema: { type: string, format: uuid }
      requestBody:
        required: true
        content:
          application/json:
            schema: { $ref: '#/components/schemas/UpdateResourceRequest' }
      responses:
        '200':
          description: 更新成功
          content:
            application/json:
              schema: { $ref: '#/components/schemas/ShortResource' }

  /files/presign:
    post:
      operationId: presignFileUpload
      summary: 校验 SHA-256 秒传或签发对象存储直传 URL（支持大文件分片）
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [filename, size_bytes, mime_type, sha256]
              properties:
                filename: { type: string, maxLength: 255 }
                size_bytes: { type: integer, minimum: 1 }
                mime_type: { type: string }
                sha256: { type: string, pattern: '^[a-f0-9]{64}$' }
                storage_region: { type: string, enum: [r2_global, oss_cn], default: r2_global }
      responses:
        '200':
          description: 返回秒传命中状态或直传凭证
          content:
            application/json:
              schema:
                type: object
                required: [instant_hit]
                properties:
                  instant_hit: { type: boolean }
                  file_blob_id: { type: string, format: uuid }
                  upload_mode: { type: string, enum: [single_put, multipart_tus] }
                  upload_url: { type: string, format: uri }
                  upload_headers:
                    type: object
                    additionalProperties: { type: string }
                  expires_at: { type: string, format: date-time }

  /utm-templates:
    post:
      operationId: createUtmTemplate
      summary: 创建可复用的 UTM 广告活动追踪模板
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [name]
              properties:
                name: { type: string, maxLength: 80 }
                utm_source: { type: string }
                utm_medium: { type: string }
                utm_campaign: { type: string }
                utm_term: { type: string }
                utm_content: { type: string }
      responses:
        '201':
          description: 模板创建成功

  /domains:
    post:
      operationId: addCustomDomain
      summary: 绑定自定义品牌域名并触发 CF for SaaS 或 Caddy 注册
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [hostname, domain_role, region_group]
              properties:
                hostname: { type: string, example: "go.acme.com" }
                domain_role: { type: string, enum: [short_link, file_cdn, bio_only] }
                region_group: { type: string, enum: [global, cn] }
                default_redirect: { type: string, format: uri }
                not_found_redirect: { type: string, format: uri }
      responses:
        '201':
          description: 返回所需配置的 CNAME 与 TXT 验证记录
          content:
            application/json:
              schema: { $ref: '#/components/schemas/DomainRecord' }

  /domains/{id}/verify:
    post:
      operationId: verifyCustomDomain
      summary: 主动触发 DNS 解析与 SSL 证书签发状态检查
      parameters:
        - name: id
          in: path
          required: true
          schema: { type: string, format: uuid }
      responses:
        '200':
          description: 返回最新验证与证书状态
          content:
            application/json:
              schema: { $ref: '#/components/schemas/DomainRecord' }

  /analytics/summary:
    post:
      operationId: queryAnalytics
      summary: 按时间区间、资源 ID 与维度查询点击/下载报表
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [from, to, group_by]
              properties:
                resource_id: { type: string, format: uuid }
                domain_id: { type: string, format: uuid }
                from: { type: string, format: date-time }
                to: { type: string, format: date-time }
                interval: { type: string, enum: [hour, day, month], default: day }
                group_by:
                  type: string
                  enum: [timeseries, country, city, device, os, browser, referer, utm_source, ab_variant]
                include_bots: { type: boolean, default: false }
      responses:
        '200':
          description: 聚合统计结果

components:
  securitySchemes:
    BearerAuth:
      type: http
      scheme: bearer

  schemas:
    ShortResource:
      type: object
      required: [id, domain_id, slug, short_url, resource_type, status, created_at]
      properties:
        id: { type: string, format: uuid }
        workspace_id: { type: string, format: uuid }
        domain_id: { type: string, format: uuid }
        slug: { type: string }
        short_url: { type: string, format: uri }
        resource_type: { type: string, enum: [url, file, text, bio] }
        title: { type: string }
        target_url: { type: string, format: uri, nullable: true }
        file_blob_id: { type: string, format: uuid, nullable: true }
        file_meta: { type: object, nullable: true }
        routing_rules: { type: object }
        content_payload: { type: object, nullable: true }
        has_password: { type: boolean }
        active_from: { type: string, format: date-time, nullable: true }
        expires_at: { type: string, format: date-time, nullable: true }
        max_clicks: { type: integer, nullable: true }
        status: { type: string, enum: [active, paused, expired, blocked_abuse] }
        created_at: { type: string, format: date-time }

    CreateResourceRequest:
      type: object
      required: [domain_id, resource_type]
      properties:
        domain_id: { type: string, format: uuid }
        slug: { type: string, pattern: '^[a-zA-Z0-9._-]{2,128}$' }
        resource_type: { type: string, enum: [url, file, text, bio] }
        title: { type: string, maxLength: 160 }
        target_url: { type: string, format: uri }
        file_blob_id: { type: string, format: uuid }
        file_meta:
          type: object
          properties:
            download_filename: { type: string }
            disposition: { type: string, enum: [inline, attachment], default: inline }
        routing_rules: { type: object }
        content_payload: { type: object }
        password: { type: string, minLength: 4, maxLength: 64 }
        active_from: { type: string, format: date-time }
        expires_at: { type: string, format: date-time }
        max_clicks: { type: integer, minimum: 1 }
        tags:
          type: array
          items: { type: string }

    UpdateResourceRequest:
      allOf:
        - $ref: '#/components/schemas/CreateResourceRequest'
        - type: object
          properties:
            status: { type: string, enum: [active, paused] }

    DomainRecord:
      type: object
      properties:
        id: { type: string, format: uuid }
        hostname: { type: string }
        domain_role: { type: string, enum: [short_link, file_cdn, bio_only] }
        region_group: { type: string, enum: [global, cn] }
        verify_status: { type: string, enum: [pending, dns_verified, ssl_issuing, active, failed] }
        dns_instructions:
          type: array
          items:
            type: object
            properties:
              record_type: { type: string, enum: [CNAME, TXT, A] }
              host: { type: string }
              value: { type: string }
```

---

## 三、智能路由规则（`routing_rules`）JSON Schema 规范

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://schemas.brand.com/routing-rules.v1.json",
  "type": "object",
  "additionalProperties": false,
  "properties": {
    "http_status": {
      "type": "integer",
      "enum": [301, 302, 307, 308],
      "default": 302,
      "description": "含动态路由或 A/B 测试时网关自动降级为 302 防止浏览器强缓存"
    },
    "cloaking": {
      "type": "object",
      "properties": {
        "enabled": { "type": "boolean", "default": false },
        "page_title": { "type": "string", "maxLength": 120 },
        "favicon_url": { "type": "string", "format": "uri" }
      }
    },
    "expiration_fallback_url": {
      "type": "string",
      "format": "uri"
    },
    "social_og": {
      "type": "object",
      "properties": {
        "title": { "type": "string", "maxLength": 120 },
        "description": { "type": "string", "maxLength": 300 },
        "image_url": { "type": "string", "format": "uri" }
      }
    },
    "utm": {
      "type": "object",
      "properties": {
        "source": { "type": "string" },
        "medium": { "type": "string" },
        "campaign": { "type": "string" },
        "term": { "type": "string" },
        "content": { "type": "string" },
        "passthrough_query": { "type": "boolean", "default": true }
      }
    },
    "mobile_deep_links": {
      "type": "object",
      "properties": {
        "ios_url": { "type": "string", "format": "uri" },
        "ios_universal_app_id": { "type": "string" },
        "android_url": { "type": "string", "format": "uri" },
        "android_package": { "type": "string" }
      }
    },
    "geo_targets": {
      "type": "array",
      "maxItems": 50,
      "items": {
        "type": "object",
        "required": ["countries", "url"],
        "properties": {
          "countries": {
            "type": "array",
            "items": { "type": "string", "pattern": "^[A-Z]{2}$" }
          },
          "regions": {
            "type": "array",
            "items": { "type": "string" }
          },
          "url": { "type": "string", "format": "uri" }
        }
      }
    },
    "ab_testing": {
      "type": "object",
      "properties": {
        "enabled": { "type": "boolean", "default": false },
        "sticky_cookie": { "type": "boolean", "default": true },
        "variants": {
          "type": "array",
          "minItems": 2,
          "maxItems": 5,
          "items": {
            "type": "object",
            "required": ["key", "weight", "url"],
            "properties": {
              "key": { "type": "string", "maxLength": 16 },
              "weight": { "type": "integer", "minimum": 1, "maximum": 100 },
              "url": { "type": "string", "format": "uri" }
            }
          }
        }
      }
    }
  }
}
```

### `edge-router` 路由判定优先级流水线
1. **状态与风控门控**：检查 `status == blocked_abuse / paused`，直接返回 410/404。
2. **有效期与点击上限校验**：未到 `active_from`、超过 `expires_at` 或达 `max_clicks`，跳至 `expiration_fallback_url` 或渲染过期页。
3. **社媒预览 Bot 识别**：命中微信/Twitter/Telegram/Slack/Discord Bot UA 且配置了 `social_og`，直接返回轻量 HTML OG 卡片（点击事件标 `is_bot=1`）。
4. **密码保护拦截**：`password_hash` 非空且无有效签名 Cookie，渲染轻量密码输入页。
5. **目标地址决策**：按顺序匹配 **`mobile_deep_links` → `geo_targets` → `ab_testing` → 默认 `target_url`**。
6. **参数拼接与输出**：合并 `utm` 参数；若开启 `cloaking` 返回 iframe 壳页面，否则按 `http_status` 响应并异步上报日志。

---

## 四、个人主页（`bio_payload`）JSON Schema 规范

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://schemas.brand.com/bio-payload.v1.json",
  "type": "object",
  "required": ["schema_version", "profile", "theme", "blocks"],
  "properties": {
    "schema_version": { "type": "integer", "const": 1 },
    "profile": {
      "type": "object",
      "required": ["display_name"],
      "properties": {
        "avatar_url": { "type": "string", "format": "uri" },
        "display_name": { "type": "string", "maxLength": 60 },
        "bio_text": { "type": "string", "maxLength": 240 },
        "verified_badge": { "type": "boolean", "default": false }
      }
    },
    "theme": {
      "type": "object",
      "required": ["preset_id", "layout"],
      "properties": {
        "preset_id": {
          "type": "string",
          "enum": ["minimal_light", "carbon_dark", "emerald_glow", "glass_frost", "editorial_serif", "bento_grid", "neo_brutal", "sunset_mesh"]
        },
        "layout": { "type": "string", "enum": ["list", "grid_2col", "bento"] },
        "brand_color": { "type": "string", "pattern": "^#[0-9a-fA-F]{6}$" },
        "background": {
          "type": "object",
          "properties": {
            "type": { "type": "string", "enum": ["solid", "gradient", "image"] },
            "value": { "type": "string" }
          }
        },
        "button_style": { "type": "string", "enum": ["pill", "rounded", "sharp", "outline", "shadow"] },
        "hide_platform_branding": { "type": "boolean", "default": false }
      }
    },
    "seo": {
      "type": "object",
      "properties": {
        "title": { "type": "string", "maxLength": 80 },
        "description": { "type": "string", "maxLength": 200 },
        "og_image_url": { "type": "string", "format": "uri" },
        "no_index": { "type": "boolean", "default": false }
      }
    },
    "blocks": {
      "type": "array",
      "maxItems": 60,
      "items": {
        "type": "object",
        "required": ["id", "type", "visible", "data"],
        "properties": {
          "id": { "type": "string", "maxLength": 36 },
          "type": {
            "type": "string",
            "enum": ["link", "heading", "social_bar", "embed_media", "file_card", "divider", "email_capture"]
          },
          "visible": { "type": "boolean", "default": true },
          "grid_span": { "type": "integer", "enum": [1, 2], "default": 2 },
          "schedule": {
            "type": "object",
            "properties": {
              "start_at": { "type": "string", "format": "date-time" },
              "end_at": { "type": "string", "format": "date-time" }
            }
          },
          "data": { "type": "object" }
        }
      }
    }
  }
}
```