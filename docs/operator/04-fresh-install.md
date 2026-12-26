# 04 · 全新安装总览与引导

> **适用版本**：Linketic v1.1.4  
> **前提条件**：已完成 [01 服务器选型](01-overview-and-server.md)、[02 域名解析](02-domains-and-ports.md) 与 [03 验包上传](03-download-verify-upload.md)  
> **操作账号**：SSH `root` 或具 `sudo` 权限的用户（面板路线另需面板管理员账号）  
> **目标机器**：目标 Linux 服务器  
> **是否停机**：否（仅针对空白新实例；共存服务器不影响已有网站）  
> **是否产生外部写入**：否（安装阶段默认关闭真实发信、真实收款与外部域名发布）  
> **预计耗时**：15–30 分钟

> **警示**：如果你**已经安装过** Linketic（如 v1.1.3），**严禁重跑全新安装**！请立即跳转到 [12 · 升级与回滚](12-upgrade-and-rollback.md)。

---

## 1. 请按你的部署环境进入唯一对应教程

四份部署教程均已写为**完全独立、从零可走完**的手册，无需先读另外三份：

| 你的环境 | 直达教程 | 主要安装入口 |
| --- | --- | --- |
| **宝塔面板** | [deploy-baota-docker.md](deploy-baota-docker.md) | 宝塔 → Docker → 容器编排 + 宝塔网站反向代理 |
| **1Panel 面板** | [deploy-1panel-docker.md](deploy-1panel-docker.md) | 1Panel → 容器 → 编排 + OpenResty 反向代理 |
| **无面板 Linux（推荐容器）** | [deploy-linux-docker.md](deploy-linux-docker.md) | FinalShell SSH + Docker Compose CLI (`docker-ctl.sh`) |
| **无面板 Linux（原生直装）** | [deploy-linux-native.md](deploy-linux-native.md) | FinalShell SSH + `ops/install.sh` + systemd + Caddy |

---

## 2. 安装过程会自动完成什么 vs 需要你手工完成什么

| 环节 | 安装器 / `init` 自动完成 | 需要站长手工完成 |
| --- | --- | --- |
| 系统与环境预检 | 检查架构、内存、磁盘、端口、已有面板/反代、Docker/依赖 | 决定是否共存或更换服务器 |
| 私密主密钥生成 | 自动生成高强度 `SESSION_SECRET`、`FIELD_ENCRYPTION_KEY`、`ANALYTICS_DAILY_KEY`（绝不在日志打印明文） | 安装完成后**立刻离线备份 `.env`** |
| 域名渲染 | 调用 `linketic-cli render-site` 生成无编译三端 `runtime-config.js` 并替换静态页面 canonical/OG/法律链接 | 提前在 DNS 控制台解析 5 个子域 |
| 数据库初始化 | 等待数据库就绪 → 校验空库/项目标识 → 幂等执行 PostgreSQL `001`–`008` 与 ClickHouse `001_analytics.sql`（**绝不导入测试用户或演示订单**） | 外置数据库时提前准备库与账号 |
| 首位超级管理员 | 提供交互式一次性命令 `admin init`（隐藏输入密码，不输出明文，二次运行拒绝） | 保存好自己的邮箱与强密码（建议开启 MFA） |
| 反向代理与证书 | 原生路线生成 Caddy 片段；Docker 路线提供网关/Nginx/OpenResty 模板 | 面板路线需逐个站点新建反代并申请 SSL |
| 第三方服务 | 默认全部安全关闭（`ALLOW_REAL_EMAIL=false`、`ALLOW_PAID_CHECKOUT=false`、`ALLOW_EXTERNAL_PUBLISH=false`） | 验收通过后按 [第 08 章](08-third-party-integrations.md) 逐项接入 |

---

## 3. 中断续装、重跑保护与清理新建空实例

### 中断续装与二次运行保护
- **原生安装器 `ops/install.sh`**：每完成一个阶段写入状态文件，中断后直接重跑 `sudo bash ops/install.sh --install` 会从断点继续，并**严格保护**已存在的 `/opt/linketic/.env` 密钥、数据库和上传文件，绝不覆写已有数据。
- **Docker 路线 `init` 容器**：容器重启或 `docker compose up -d` 重复执行时，`linketic-cli db-init` 仅应用缺失的新增量迁移，绝不重置密钥、账户、文件或权限。

### 只清理“本次新建的空实例”（绝不碰既有系统）
> **严禁执行全盘清理命令（如 `docker system prune -a --volumes` 或 `rm -rf /opt/*`）！** 若某次全新空机安装失败需要重来，必须先核对确认数据库里**没有任何真实用户数据**，再只针对本项目标识操作：

- **Docker 路线**：仅在本次创建的独立项目目录执行 `docker compose -p linketic down`（如需同时丢弃本次空测试卷，确认无业务数据后再单独核对项目前缀 `linketic_` 卷名）。
- **原生路线**：停用 `linketic-*` 四个 systemd 服务，仅移走本次新建的空目录 `/opt/linketic`（建议先备份 `.env`）。

---

## 4. 安装完成后的首次验证与截图参考

安装完毕后，请先打开官网 `https://www.example.com`、控制台 `https://app.example.com` 与后台 `https://admin.example.com/login` 确认均可正常加载且无证书报错，然后进入 [05 · 配置参考与首次接管](05-config-and-admin-takeover.md)。

![控制台登录页脱敏截图](../../artifacts/audit/v113-staging-verify/app-login-1440-light.png)
