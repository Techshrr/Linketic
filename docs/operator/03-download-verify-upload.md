# 03 · 下载、验包与上传

> **适用版本**：Linketic v1.6.5\
> **前提条件**：已选定部署路线（Docker 或原生），且持有可访问本私有仓库的 GitHub 账号（或已提前离线留存发布包）  
> **操作账号**：Windows 本机 + FinalShell SSH（`root` 或具 `sudo` 权限的用户）  
> **目标机器**：Windows 电脑 → Linux 服务器  
> **是否停机**：否  
> **是否产生外部写入**：否（仅下载并上传到独立目录）  
> **预计耗时**：5–10 分钟（取决于网速）

---

## 1. 如何区分 Release 中的不同文件

登录有权限访问本项目私有仓库的 GitHub 账号，打开 Release 页面（`v1.6.5`），你会看到以下几类文件。**严禁**把 GitHub 自动生成的 `Source code (zip)` 或 `Source code (tar.gz)` 当成安装包使用——那里面没有预编译的 Go 程序和构建好的前端页面。

| 文件名（以实际 Release 为准） | 用途 | 适用路线 |
| --- | --- | --- |
| `linketic-v1.6.5-linux-amd64.tar.gz` | **原生安装包 / 升级包**（含 4 个 Go 服务、`linketic-cli`、三端静态模板、`db/`、`product/`、`ops/`） | 无面板 Linux 原生 systemd / 从 v1.1.3 / v1.1.6 / v1.1.7 / v1.1.8 升级 |
| `linketic-v1.6.5-docker-bundle.tar.gz` | **Docker 编排配置包**（含 `linux/`、`bt/`、`1panel/` 三套独立编排、含 `s3.conf` 的反代模板与 `docker-ctl.sh`） | 宝塔 / 1Panel / 无面板 Docker |
| `linketic-v1.6.5-docker-images-amd64.tar.gz` | **Docker 预编译应用镜像归档**（`linux/amd64`，无需现场编译） | 无镜像仓库或内网环境导入 |
| `SHA256SUMS` / `SHA256SUMS.txt` | 官方校验摘要清单，用于确认文件完整未被篡改 | **所有路线必下** |
| `Linketic-v1.6.5-operator-manual-zh.html` | 单文件离线手册（稳定 ASCII 资产名，双击浏览器直接打开） | 离线查阅 |
| ~~`Source code (zip / tar.gz)`~~ | GitHub 自动生成的源码快照 | **站长安装请忽略** |

> **提示**：任何“最新版本”入口都必须核对到固定版本号 `v1.6.5` 和对应的 `SHA256SUMS` 校验值。

---

## 2. 路线 A：Windows 下载校验后用 FinalShell 上传

### 步骤 1：在 Windows 上严格校验下载包 SHA-256

1. **目标与当前画面**：在上传服务器前，严格确认下载的每个安装包在 `SHA256SUMS` 中恰好匹配 1 条且哈希逐字一致（缺条、重复、冲突或篡改都会立即报错中止）。
2. **操作入口**：打开 Windows PowerShell，切换到你下载文件所在的目录（例如 `Downloads`）。
3. **替换值说明**：原生路线校验 `linketic-v1.6.5-linux-amd64.tar.gz`；Docker 路线请改为双文件数组 `@("linketic-v1.6.5-docker-bundle.tar.gz", "linketic-v1.6.5-docker-images-amd64.tar.gz")`。
4. **独立可复制命令（Docker 双文件示例；原生单文件将数组改为单元素即可）**：

```powershell
Set-Location "$env:USERPROFILE\Downloads"
$targets = @(
  "linketic-v1.6.5-docker-bundle.tar.gz",
  "linketic-v1.6.5-docker-images-amd64.tar.gz"
)
$sumLines = Get-Content -LiteralPath .\SHA256SUMS | ForEach-Object { $_.TrimEnd("`r") } | Where-Object { $_.Trim() -ne "" }
foreach ($f in $targets) {
  $hits = @($sumLines | Where-Object { $_ -match "^([0-9a-fA-F]{64})\s+\*?(\./)?$([regex]::Escape($f))$" })
  if ($hits.Count -ne 1) { throw "SHA256SUMS 中 $f 匹配条数异常：$($hits.Count)（必须恰好 1 条）" }
  $expected = ($hits[0] -split '\s+')[0].ToLowerInvariant()
  $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath ".\$f").Hash.ToLowerInvariant()
  if ($actual -ne $expected) { throw "SHA-256 不一致：$f`n预期：$expected`n实测：$actual" }
  Write-Host "$f: OK ($actual)"
}
```

   - **运行位置**：Windows 本机 PowerShell（下载目录）｜**成功特征**：每个文件打印 `<文件名>: OK (<64 位哈希>)`｜**失败处理**：删除问题文件重新下载，确认未误下 `Source code`｜**数据风险**：无（只读本地校验）。
   预期输出：每个目标文件均打印 `<文件名>: OK (<64 位哈希>)` 且无任何异常抛出。预计耗时：2–5 秒。
5. **失败排查**：如果提示条数异常或哈希不一致，**严禁继续上传或执行**！删除损坏文件重新下载，确认网络未中途断开、且未误下 `Source code`。可安全重试。

### 步骤 2：在 Linux 创建独立接收目录并通过 FinalShell 上传

1. **目标与当前画面**：将安装包上传到站点公开目录**之外**的独立目录，防止误把安装包暴露给访客下载。
2. **操作入口**：FinalShell 远端 Linux 终端（建立空目录）→ FinalShell 底部 SFTP 文件栏（拖拽上传两个文件到该目录）。
3. **替换值说明**：无需替换；目录统一使用 `/opt/linketic-pkg`（仅存放下载包，不影响线上数据）。
4. **独立可复制命令**：

```bash
sudo mkdir -p /opt/linketic-pkg && sudo chmod 750 /opt/linketic-pkg
```

   预期输出：命令静默成功（无报错）。预计耗时：1 秒。下一步：在 FinalShell 底部文件浏览器进入 `/opt/linketic-pkg`，将安装包与 `SHA256SUMS` 拖入上传。
5. **失败排查**：若提示 `Permission denied`，确认当前 SSH 账号有 `sudo` 权限，或改为先上传到个人目录 `~/` 再 `sudo mv` 移入。

### 步骤 3：在 Linux 严格复核 SHA-256 并查看目录结构

1. **目标与当前画面**：确认 SFTP 上传过程中文件未损坏或截断，且目标文件在 `SHA256SUMS` 中恰好匹配 1 条合法 64 位哈希（旧版跳过缺失条目的校验参数在双文件场景存在漏检风险，**现已全面禁用**）。
2. **操作入口**：FinalShell 远端 Linux 终端，工作目录 `/opt/linketic-pkg`（Docker 路线为 `/opt/linketic-docker` 或 `/opt/linketic-1panel`）。
3. **替换值说明**：如果已把 Release 全部 5 份资产下载到同一目录，可直接运行 `sha256sum -c SHA256SUMS`；如果只下载了本路线所需资产，请运行下方严格单条匹配校验函数。**从旧版升级过渡时，避免要求旧脚本先校验新版包**，标准顺序为：**站长本机验包 → 服务器 `verify_one` → 隔离目录提取已校验的新版运维工具 → 先备份旧脚本再覆盖安装 → 用新版脚本执行 `verify-release-files` / `upgrade-local` / `linketicctl upgrade`**。纯离线升级模式须明确输入高于当前运行版本的目标版本号，降级请走独立回滚流程（`docker-ctl.sh rollback <旧镜像标签>` 或原生 `linketicctl rollback <BACKUP_DIR>`）。
4. **独立可复制命令**：

```bash
cd /opt/linketic-pkg
# 情形 1：已将全部 5 份 Release 资产放入当前目录时，直接全量严格校验
# sha256sum -c SHA256SUMS

# 情形 2：仅放入本路线所需资产时，执行严格单条匹配校验（缺条/重复/冲突/畸形行均报错中止）
verify_one() {
  local target="$1" sums="SHA256SUMS" expected actual
  [ -f "$target" ] && [ -f "$sums" ] || { echo "缺少文件：$target 或 $sums" >&2; return 1; }
  expected="$(awk -v t="$target" '
    { sub(/\r$/, ""); if ($0 ~ /^[[:space:]]*$/) next
      if ($0 !~ /^[0-9a-fA-F]+[[:space:]]+\*?(\.\/)?[^[:space:]]+$/) { bad=1; next }
      h = tolower($1); if (length(h) != 64) { bad=1; next }
      rest = $0; sub(/^[0-9a-fA-F]+[[:space:]]+\*?(\.\/)?/, "", rest)
      if (rest == t) { c++; print h }
    } END { if (bad) exit 2; if (c != 1) exit 3 }' "$sums")" || { echo "SHA256SUMS 校验失败（存在畸形行或 $target 非恰好 1 条）" >&2; return 1; }
  actual="$(sha256sum "$target" | awk '{print tolower($1)}')"
  [ "$actual" = "$expected" ] || { echo "SHA-256 不匹配：$target" >&2; return 1; }
  echo "$target: OK"
}
verify_one linketic-v1.6.5-linux-amd64.tar.gz
# Docker 双文件路线请改为依次执行：
# verify_one linketic-v1.6.5-docker-bundle.tar.gz
# verify_one linketic-v1.6.5-docker-images-amd64.tar.gz
```

   - **运行位置**：Linux 终端 `/opt/linketic-pkg`（Docker 为 `/opt/linketic-docker` 或 `/opt/linketic-1panel`）｜**成功特征**：每个文件打印 `<文件名>: OK`｜**失败处理**：删除远端损坏文件后通过 SFTP 重新上传，严禁跳过校验｜**数据风险**：无（只读校验，不修改线上服务或数据）。
   预期输出：每个目标文件均显示 `<文件名>: OK`。预计耗时：2–5 秒。
5. **失败排查**：如输出失败、缺失、重复或畸形行提示，删除远端问题文件后重新通过 SFTP 上传。**校验失败时绝对禁止解压或运行安装脚本。**

---

## 3. 路线 B（备选）：服务器直接下载（仅限仓库保持公开且网络可达 GitHub 时）

> **默认推荐路线 A**：本仓库默认面向**有权限访问私有仓库的站长**，请登录 GitHub 下载后通过路线 A 上传并离线校验。当仓库转为 Private 后，服务器匿名 `curl` 会返回 404，无法用于下载 Release 资产；详见 [12 · 升级与回滚](12-upgrade-and-rollback.md)。

1. **目标与当前画面**：当仓库保持公开且服务器本身能流畅访问 GitHub Release 时，跳过本地中转直接拉取并严格校验。
2. **操作入口**：FinalShell 远端 Linux 终端（身份 `root` 或 `sudo`）。
3. **替换值说明**：将 `<RELEASE_BASE_URL>` 替换为官方固定版本 Release 下载前缀（例如 `https://github.com/Techshrr/Linketic/releases/download/v1.6.5`）。
4. **独立可复制命令**：

```bash
sudo mkdir -p /opt/linketic-pkg && cd /opt/linketic-pkg
RELEASE_BASE="<RELEASE_BASE_URL>"
curl -fsSL --proto '=https' --tlsv1.2 -O "${RELEASE_BASE}/linketic-v1.6.5-linux-amd64.tar.gz"
curl -fsSL --proto '=https' --tlsv1.2 -O "${RELEASE_BASE}/SHA256SUMS"
verify_one() {
  local target="$1" sums="SHA256SUMS" expected actual
  [ -f "$target" ] && [ -f "$sums" ] || { echo "缺少文件：$target 或 $sums" >&2; return 1; }
  expected="$(awk -v t="$target" '
    { sub(/\r$/, ""); if ($0 ~ /^[[:space:]]*$/) next
      if ($0 !~ /^[0-9a-fA-F]+[[:space:]]+\*?(\.\/)?[^[:space:]]+$/) { bad=1; next }
      h = tolower($1); if (length(h) != 64) { bad=1; next }
      rest = $0; sub(/^[0-9a-fA-F]+[[:space:]]+\*?(\.\/)?/, "", rest)
      if (rest == t) { c++; print h }
    } END { if (bad) exit 2; if (c != 1) exit 3 }' "$sums")" || { echo "SHA256SUMS 校验失败（存在畸形行或 $target 非恰好 1 条）" >&2; return 1; }
  actual="$(sha256sum "$target" | awk '{print tolower($1)}')"
  [ "$actual" = "$expected" ] || { echo "SHA-256 不匹配：$target" >&2; return 1; }
  echo "$target: OK"
}
verify_one linketic-v1.6.5-linux-amd64.tar.gz
```

   预期输出：终端显示 `linketic-v1.6.5-linux-amd64.tar.gz: OK`。预计耗时：10–60 秒。
5. **失败排查**：
   - 下载超时：改用路线 A（Windows 下载后通过 FinalShell 上传）。
   - 提示 `No space left on device`：执行 `df -h` 检查 `/opt` 所在分区，清理无用旧包后再试。
   - 架构不符：执行 `uname -m`，非 `x86_64` 请勿继续安装。

---

## 4. 解压并确认包内容与权限

1. **目标与当前画面**：把安装包解开到独立临时目录，检查可执行文件与脚本是否齐全。
2. **操作入口**：FinalShell 远端 Linux 终端。
3. **独立可复制命令（以原生包为例）**：

```bash
mkdir -p /opt/linketic-pkg/extracted
tar -xzf /opt/linketic-pkg/linketic-v1.6.5-linux-amd64.tar.gz --no-same-owner -C /opt/linketic-pkg/extracted
ls -la /opt/linketic-pkg/extracted
```

   预期输出：可看到 `manifest.json`、`README-站长必读.txt`、`bin/`、`db/`、`ops/`、`product/`、`static/` 等目录。预计耗时：3–8 秒。下一步：根据你选择的路线进入对应安装教程：
   - [宝塔面板 + Docker 教程](deploy-baota-docker.md)
   - [1Panel + Docker 教程](deploy-1panel-docker.md)
   - [无面板 Linux + Docker Compose 教程](deploy-linux-docker.md)
   - [无面板 Linux 原生 systemd 教程](deploy-linux-native.md)
5. **失败排查**：若报 `gzip: stdin: not in gzip format`，说明文件下载成了 HTML 错误页（如需要登录的网页），请重新从正式 Release 资产链接下载。
