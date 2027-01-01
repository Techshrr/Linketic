# 01 · 认识系统与选服务器

> **适用版本**：Linketic v1.6.4（`zh-CN` 简体中文单语版）\
> **前提条件**：无（从零开始阅读）  
> **操作账号**：本地决策 / 云控制台账号  
> **目标机器**：规划中的 Linux 服务器（尚未登录执行命令）  
> **是否停机**：否  
> **是否产生外部写入**：否（仅做选购与规划）  
> **预计耗时**：10 分钟

---

## 1. 系统由哪几部分组成

Linketic 是一套多租户链接与内容分发平台，采用**三端页面 + 四个 Go 后端服务 + 隔离存储**架构。所有面向用户的官网、控制台、运营后台、访客短链与文件下载入口彼此分离，避免误操作或权限串联。

```mermaid
flowchart LR
  V[访客浏览器] -->|s.example.com / f.example.com / 自定义域| GW[反向代理 / 网关\nNginx / OpenResty / Caddy]
  U[注册用户] -->|www.example.com / app.example.com| GW
  S[平台员工] -->|admin.example.com| GW

  GW -->|静态资源| WEB[官网 apps/web]
  GW -->|静态资源 + /api/v1| DASH[控制台 apps/dashboard]
  GW -->|静态资源 + /api/v1/staff| ADM[运营后台 apps/admin]

  GW -->|客户 API :18080| CORE[core-api]
  GW -->|员工 API :18082| CORE
  GW -->|访客分发 :18081| EDGE[edge-router]

  CORE --> PG[(PostgreSQL 16)]
  CORE --> RD[(Redis 7)]
  CORE --> S3[(S3 / R2 / MinIO 私有桶)]
  EDGE --> PG
  EDGE --> RD
  EDGE --> S3

  WRK[worker :18083] --> PG
  WRK --> RD
  WRK --> S3
  AWRK[analytics-worker :18084] --> RD
  AWRK --> CH[(ClickHouse 24.12)]
```

| 组件 | 内部端口（仅本机回环/内网） | 职责说明 |
| --- | --- | --- |
| `core-api`（客户口） | `127.0.0.1:18080` | 用户注册登录、短链/文件/文本/Bio 管理、回调 `/callbacks/stripe` 与 `/callbacks/ses`，**不挂载员工接口** |
| `edge-router` | `127.0.0.1:18081` | 访客短链重定向、输密访问、阅后即焚、文件 Range 下载、Bio 主页 SSR 与 Caddy TLS 询问接口 `/_internal/caddy/ask` |
| `core-api`（员工口） | `127.0.0.1:18082` | 平台运营后台 API，独立员工会话，**拒绝客户 Cookie** |
| `worker` | `127.0.0.1:18083`（仅健康） | 异步消费 outbox（发邮件、文件扫描、域名验证、隐私导出、计费对账、过期清理） |
| `analytics-worker` | `127.0.0.1:18084`（仅健康） | 消费 Redis Streams 批量写入 ClickHouse（统计不可用时不阻塞短链跳转） |
| PostgreSQL 16 | `5432`（内网） | 主业务数据库（Schema 版本 `v15`，`001`–`015` 增量迁移） |
| Redis 7 | `6379`（内网） | 限流、路由二级缓存、失效广播、统计事件队列 |
| ClickHouse 24.12 | `8123` / `9000`（内网） | 访问统计明细与聚合报表（按 `REGION` 隔离） |
| MinIO / R2 / S3 | `9000`（内网或外置） | 私有对象存储桶（文件上传、隐私导出加密 ZIP，禁止匿名读取） |

> **安全边界提示**：PostgreSQL、Redis、ClickHouse、MinIO 控制台和 `18080–18084` 均**严禁直接暴露到公网**。公网仅开放 `80/443`（HTTP/HTTPS）及管理员自己的 SSH 端口。

---

## 2. 四种部署路线怎么选

你只需**任选一条路线**完成安装，不需要在同一台服务器上同时安装宝塔和 1Panel，也不要混装 Docker 版与原生版。

| 我的服务器现状 | 推荐路线 | 入口与证书 | 后续升级方式 | 独立教程 |
| --- | --- | --- | --- | --- |
| 已装 **宝塔面板** | 宝塔 Docker 容器编排 | 保留宝塔现有 Nginx 和站点证书 | 宝塔容器编排管理 / 更新镜像 | [宝塔 + Docker 教程](deploy-baota-docker.md) |
| 已装 **1Panel 面板** | 1Panel 容器编排 | 保留 1Panel OpenResty 和站点证书 | 1Panel 编排项目管理 / 更新镜像 | [1Panel + Docker 教程](deploy-1panel-docker.md) |
| **干净 Linux**，习惯容器 | 无面板 Linux + Docker Compose | 可选自带 Caddy 网关，或复用已有网关 | Docker Compose CLI (`docker-ctl.sh`) | [Linux Docker 教程](deploy-linux-docker.md) |
| **干净 Linux**，希望轻量直装或从 v1.1.3 升级 | 无面板 Linux 原生 systemd | 保留/自动生成 Caddy 与 HTTPS 证书 | `linketicctl upgrade` 或受控升级助手 | [Linux 原生教程](deploy-linux-native.md) |

---

## 3. 服务器选型与配置建议

### 步骤 1：核对操作系统与硬件配置

1. **目标与当前画面**：确认待购或现有服务器满足运行条件，避免买错架构导致安装包无法运行。
2. **操作入口**：云厂商控制台（阿里云、腾讯云、AWS、DigitalOcean、Hetzner 等）→ 云服务器规格页。
3. **需要选择的值**：下表给出**当前实测支持范围**与保守推荐值（不含虚构并发数字，请上线前按实际业务压测确认）。

| 项目 | 最低起步（小范围自用/测试） | 推荐起步（正式单机部署） | 说明 |
| --- | --- | --- | --- |
| **CPU 架构** | `x86_64`（`linux/amd64`） | `x86_64`（`linux/amd64`） | 本版官方预编译包与 Docker 镜像为 `linux/amd64`；**ARM64 暂未提供官方预编译镜像** |
| **操作系统** | Debian 12 / 13 或 Ubuntu 22.04 / 24.04 LTS | Ubuntu 24.04 LTS 或 Debian 12/13 | 需支持 `systemd`（原生路线）或 Docker Engine 24+ 与 Compose v2（Docker 路线） |
| **CPU / 内存** | 2 核 / 4 GB（建议含 2 GB Swap） | 4 核 / 8 GB | 含 PostgreSQL、Redis、ClickHouse、MinIO 与 4 个 Go 服务同时运行；若数据库与对象存储外置可适当降低内存 |
| **磁盘空间** | 40 GB SSD（可用 ≥ 15 GB） | 80 GB+ SSD（可用 ≥ 40 GB） | 需预留 Docker 镜像、ClickHouse 日志、升级备份快照（`backup-manifest.json` + `db.dump`）和上传文件空间 |
| **带宽 / 地域** | 独立公网 IPv4，固定地域 | 根据访客所在区域选择 | 同一部署实例通过 `REGION=global` 或 `REGION=cn` 严格单区运行，不支持同一库自动跨区双写 |
| **时间同步** | 已启用 NTP（`chrony` / `systemd-timesyncd`） | UTC 时区 + NTP | TOTP 验证码、JWT/JWKS、S3 SigV4 与 Stripe Webhook 签名校验均强依赖准确系统时间 |

4. **检查系统环境（登录服务器后只读执行）**：

```bash
uname -m && cat /etc/os-release && free -h && df -h / && timedatectl status
```

   预期输出应包含 `x86_64`、Debian/Ubuntu 版本号、`Mem:` ≥ 3.5Gi、根分区可用空间 ≥ 15G 以及 `System clock synchronized: yes`。预计耗时：3 秒。下一步：阅读 [02 · 上线前填写表与域名](02-domains-and-ports.md)。

   - **2C4G 低内存默认配额（Docker 路线，老 `.env` 升级无需手改）**：编排文件已为全部服务内置可覆盖的 `mem_limit` 与运行时限额默认值——`POSTGRES_MEM_LIMIT=512m`（含 `shared_buffers=128MB`/`work_mem=4MB`）、`REDIS_MEM_LIMIT=192m`（`REDIS_MAXMEMORY=128mb`，保留 `noeviction`）、`CLICKHOUSE_MEM_LIMIT=512m`（`max_server_memory_usage=335544320`、`background_pool_size=4`，关闭 6 张高内存诊断表并自动收敛 `merge_tree` 池阈值）、`MINIO_MEM_LIMIT=384m`（`MINIO_GOMEMLIMIT=256MiB`）、`INIT_MEM_LIMIT=512m`、`CORE_API_MEM_LIMIT=512m`（`CORE_API_GOMEMLIMIT=384MiB`）、`EDGE_ROUTER_MEM_LIMIT` / `WORKER_MEM_LIMIT` / `ANALYTICS_WORKER_MEM_LIMIT` / `GATEWAY_MEM_LIMIT` 各 `256m`（对应 `*_GOMEMLIMIT=192MiB`）。高配服务器可按需在 `.env` 覆写后重启容器，无需改写编排文件。

5. **常见情况与处理建议**：
   - **已安装宝塔 / 1Panel 且跑着其他网站**：可以共存！走 Docker 路线并仅绑定 `127.0.0.1` 高位端口，**不要**启用自带 Caddy 抢占 `80/443`。
   - **80 / 443 / 5432 / 6379 / 8123 / 9000 端口被占**：先查占用进程（`ss -tulpn`）；Docker 路线可在 `.env` 修改宿主机发布端口，原生路线切勿强杀其他站点服务。
   - **ARM64（aarch64）服务器**：本版发行包仅提供 `linux/amd64`，建议更换为 `x86_64` 实例。
   - **想外置数据库或对象存储**：支持外置 PostgreSQL 16、Redis 7、ClickHouse 与 S3/R2 兼容对象存储（Docker 路线通过关闭对应 profile 不启动重复容器）。
   - **本机需要额外付费的第三方项**：服务器与域名本身需自购；AWS SES、Cloudflare R2/SaaS、Google Web Risk、Stripe 按各供应商官方计费，均可先留空/关闭，上线后再逐项开启。

6. **界面预览（脱敏参考）**：

![Linketic 官网首页桌面端脱敏截图](../assets/previews/www-home-1440-light.png)
