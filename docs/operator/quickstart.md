# Linketic v1.1.6 · 快速安装指南

> **目标**：1 分钟选对安装路线，用最短路径跑通你的第一套 Linketic 站点。详细图文与回滚步骤请查阅完整离线手册。

## 第一步：你属于哪种情况？

| 情况 | 请直接走这一条 | 核心命令 / 入口 |
| --- | --- | --- |
| **已经装好 v1.1.3（原生）** | **保留数据升级**（禁重跑初装！） | `sudo linketicctl upgrade --package <新包> --sha256 <哈希>` |
| **服务器装了宝塔面板** | 宝塔 → Docker → 容器编排 | 上传 `docker-bundle` 与镜像包 → 导入 `bt/docker-compose.bt.yml`（详见 [deploy-baota-docker.md](deploy-baota-docker.md)） |
| **服务器装了 1Panel** | 1Panel → 容器 → 编排 | 上传 `docker-bundle` 与镜像包 → 导入 `1panel/docker-compose.1panel.yml`（详见 [deploy-1panel-docker.md](deploy-1panel-docker.md)） |
| **干净 Linux，想用 Docker** | SSH + Docker Compose | `docker load` → `cp .env.example .env` → `bash ./docker-ctl.sh check` → `USE_GATEWAY=1 bash ./docker-ctl.sh up`（详见 [deploy-linux-docker.md](deploy-linux-docker.md)） |
| **干净 Linux，想原生直装** | SSH + systemd + Caddy | `sudo bash ops/install.sh --check` → `--plan` → `--install`（详见 [deploy-linux-native.md](deploy-linux-native.md)） |

## 第二步：先准备好 5 个子域名（A 记录指向服务器 IP）

- `www.example.com`（官网）
- `app.example.com`（用户控制台与 API）
- `admin.example.com`（运营后台）
- `s.example.com`（短链与 Bio 访客）
- `f.example.com`（文件下载访客）

## 第三步：核对下载校验值（忽略 Source code）

Windows PowerShell：
```powershell
Get-FileHash -Algorithm SHA256 .\linketic-v1.1.6-*.tar.gz
Get-Content .\SHA256SUMS
```

Linux 服务器：
```bash
sha256sum -c --ignore-missing SHA256SUMS
```

## 第四步：创建首位管理员并验收 5 项指标

```bash
# 原生路线
sudo linketicctl admin init && sudo linketicctl status
# Docker 路线
bash ./docker-ctl.sh admin-init && bash ./docker-ctl.sh status
```

打开浏览器核对：
1. `https://www.example.com` 官网正常加载且无证书错误；
2. `https://admin.example.com/login` 使用刚创建的账号成功登录；
3. `/api/v1/meta` 返回 `"version":"1.1.6"` 与对应的 `deploy_mode`；
4. 立即将 `.env`（尤其是 `FIELD_ENCRYPTION_KEY`）**加密离线备份**；
5. 默认保持 `ALLOW_REAL_EMAIL=false`、`ALLOW_PAID_CHECKOUT=false`、`ALLOW_EXTERNAL_PUBLISH=false`，完成验收后再按第 08 章按需开启。
