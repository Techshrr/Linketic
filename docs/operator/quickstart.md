# Linketic v1.6.6 · 快速安装指南

> **目标**：1 分钟选对安装路线，用最短路径跑通你的第一套 Linketic 站点。详细图文与回滚步骤请查阅完整离线手册。

## 第一步：你属于哪种情况？

| 情况 | 请直接走这一条 | 核心命令 / 入口 |
| --- | --- | --- |
| **已经装好 v1.1.3 / v1.1.6 / v1.5.4 或准备转私有仓库** | **保留数据升级**（禁重跑初装或清卷！） | 原生：`sudo /opt/linketic/ops/linketicctl upgrade --package /opt/linketic-pkg/linketic-v1.6.6-linux-amd64.tar.gz --checksum-file /opt/linketic-pkg/SHA256SUMS --expected-version 1.6.6 --expected-arch linux/amd64`；Docker：`bash ./docker-ctl.sh upgrade-local --version 1.6.6 --dir /opt/linketic-docker`（详见 [12 · 升级与回滚](12-upgrade-and-rollback.md) 第 7 节） |
| **服务器装了宝塔面板** | 宝塔 → Docker → 容器编排 | 上传 `docker-bundle` 与镜像包 → 导入 `bt/docker-compose.bt.yml`（详见 [deploy-baota-docker.md](deploy-baota-docker.md)） |
| **服务器装了 1Panel** | 1Panel → 容器 → 编排 | 上传 `docker-bundle` 与镜像包 → 导入 `1panel/docker-compose.1panel.yml`（详见 [deploy-1panel-docker.md](deploy-1panel-docker.md)） |
| **干净 Linux，想用 Docker** | SSH + Docker Compose | `docker load` → `bash ./docker-ctl.sh init-env --domain example.com` → `bash ./docker-ctl.sh check` → `USE_GATEWAY=1 bash ./docker-ctl.sh up`（详见 [deploy-linux-docker.md](deploy-linux-docker.md)） |
| **干净 Linux，想原生直装** | SSH + systemd + Caddy | `sudo bash ops/install.sh --check` → `--plan` → `--install`（详见 [deploy-linux-native.md](deploy-linux-native.md)） |

## 第二步：先准备好子域名（A 记录指向服务器 IP）

- `www.example.com`（官网）
- `app.example.com`（用户控制台与 API）
- `admin.example.com`（运营后台）
- `s.example.com`（短链与 Bio 访客）
- `f.example.com`（文件下载访客）
- `s3.example.com`（使用 Docker 内置 MinIO 文件直传时必配；外置 R2/AWS S3 可跳过）

## 第三步：登录私有仓库下载并严格核对校验值（忽略 Source code）

登录有权限访问本项目私有仓库的 GitHub 账号，从 `v1.6.6` Release 页面下载所需资产与 `SHA256SUMS`（忽略自动生成的 `Source code`）。

Windows PowerShell（**运行位置**：本机下载目录｜**成功特征**：输出 `<文件名>: OK`｜**失败处理**：重新下载并核对未误下 `Source code`｜**数据风险**：无）：
```powershell
$files = Get-ChildItem -File .\linketic-v1.6.6-*.tar.gz
if ($files.Count -eq 0) { throw "未找到 linketic-v1.6.6-*.tar.gz 发行包" }
$sumLines = Get-Content -LiteralPath .\SHA256SUMS | ForEach-Object { $_.TrimEnd("`r") } | Where-Object { $_.Trim() -ne "" }
foreach ($item in $files) {
  $hits = @($sumLines | Where-Object { $_ -match "^([0-9a-fA-F]{64})\s+\*?(\./)?$([regex]::Escape($item.Name))$" })
  if ($hits.Count -ne 1) { throw "SHA256SUMS 中 $($item.Name) 匹配条数异常：$($hits.Count)" }
  $expected = ($hits[0] -split '\s+')[0].ToLowerInvariant()
  $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $item.FullName).Hash.ToLowerInvariant()
  if ($actual -ne $expected) { throw "SHA-256 不一致：$($item.Name)" }
  Write-Host "$($item.Name): OK"
}
```

Linux 服务器（**运行位置**：上传目录 `/opt/linketic-pkg` 或 `/opt/linketic-docker`｜**成功特征**：全部显示 `OK`｜**失败处理**：严禁解压或执行，重新上传｜**数据风险**：无，只读校验）：
```bash
# 全量下载全部 5 份资产时：
sha256sum -c SHA256SUMS
# Docker 路线部分下载双文件时（解压 bundle 后）：
bash /opt/linketic-docker/linux/docker-ctl.sh verify-release-files --version 1.6.6 --dir /opt/linketic-docker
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
3. `/api/v1/meta` 返回 `"version":"1.6.6"` 与对应的 `deploy_mode`；
4. 立即将 `.env`（尤其是 `FIELD_ENCRYPTION_KEY`）**加密离线备份**；
5. 默认保持 `ALLOW_REAL_EMAIL=false`、`ALLOW_PAID_CHECKOUT=false`、`ALLOW_EXTERNAL_PUBLISH=false`，完成验收后再按第 08 章按需开启。
