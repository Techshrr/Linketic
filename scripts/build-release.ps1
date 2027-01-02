# Linketic Linux amd64 发布包一键构建脚本（Windows PowerShell）
# 从根目录 VERSION 读取版本（缺失 VERSION 或 GitCommit 立即报错），
# 自动核对 db/postgres/*.sql 最高编号与 internal/platform/version.ExpectedSchema 一致，
# 打包 4 Go 服务 + linketic-cli + 三端静态模板 + product + db + ops + README-站长必读.txt。
# 用法说明：不传 -ReleaseMode 时默认按候选模式构建；传入 -ReleaseMode（[switch]，无需参数值）时按正式发版模式执行强门禁。
param(
  [string]$Version = "",
  [string]$Channel = "stable",
  [string]$Changelog = "版本升级与独立安装发布包",
  [switch]$IncludeStatic,
  [switch]$IncludeManual,
  [switch]$ReleaseMode,
  [string]$ReleaseMetaJson = "",
  [ValidateSet("backward_compatible", "manual_db_restore_required")]
  [string]$SchemaCompatibility = "backward_compatible"
)
$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($Version)) {
  $VersionFile = Join-Path $Root "VERSION"
  if (-not (Test-Path $VersionFile)) {
    throw "缺少根目录 VERSION 文件，禁止构建发布包"
  }
  $Version = (Get-Content $VersionFile -Raw).Trim()
}
if ([string]::IsNullOrWhiteSpace($Version)) {
  throw "VERSION 不能为空"
}

$Commit = (git -C $Root rev-parse --short HEAD 2>$null)
if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($Commit)) {
  throw "无法获取有效的 Git 提交哈希（GitCommit），禁止构建发布包"
}
$Commit = $Commit.Trim()

# 自动检测 db/postgres/*.sql 最高编号并核对与 version.ExpectedSchema 一致
$MigFiles = Get-ChildItem -Path (Join-Path $Root "db\postgres") -Filter "*.sql" | Sort-Object Name
if ($MigFiles.Count -eq 0) {
  throw "db/postgres/ 未找到任何迁移 SQL 文件"
}
$MaxSchema = 0
foreach ($f in $MigFiles) {
  if ($f.Name -match '^([0-9]+)_') {
    $n = [int]$Matches[1]
    if ($n -gt $MaxSchema) { $MaxSchema = $n }
  }
}
$VersionGoPath = Join-Path $Root "internal\platform\version\version.go"
$VersionGoContent = Get-Content $VersionGoPath -Raw
if ($VersionGoContent -notmatch 'ExpectedSchema\s*=\s*(\d+)') {
  throw "无法从 internal/platform/version/version.go 读取 ExpectedSchema"
}
$ExpectedSchema = [int]$Matches[1]
if ($MaxSchema -ne $ExpectedSchema) {
  throw "迁移编号不一致：db/postgres 最高编号=$MaxSchema，version.ExpectedSchema=$ExpectedSchema"
}

$ReleaseTag = "v$Version"
if ($ReleaseMode) {
  $ClArgs = @((Join-Path $Root "scripts\validate-changelog.mjs"), "--release-tag", $ReleaseTag, "--check-html", (Join-Path $Root "apps\web\dist"))
  & node @ClArgs
  if ($LASTEXITCODE -ne 0) {
    throw "正式发布更新日志门禁校验未通过，禁止构建正式发布包"
  }
  if (-not [string]::IsNullOrWhiteSpace($ReleaseMetaJson)) {
    & node (Join-Path $Root "scripts\sync-changelog-release.mjs") --tag $ReleaseTag --verify-release --release-json $ReleaseMetaJson
    if ($LASTEXITCODE -ne 0) {
      throw "正式发布 Release 元数据核验未通过，禁止构建正式发布包"
    }
  }
} else {
  Write-Host "[CANDIDATE-PREVIEW-BUILD] 当前为候选预览构建，不得直接作为正式 Release 资产上传"
  $ClArgs = @((Join-Path $Root "scripts\validate-changelog.mjs"))
  if ($IncludeStatic) {
    $ClArgs += @("--check-html", (Join-Path $Root "apps\web\dist"))
  }
  & node @ClArgs
  if ($LASTEXITCODE -ne 0) {
    throw "更新日志校验未通过，禁止构建发布包"
  }
}

$OutDir = Join-Path $Root "dist\releases"
$Stage = Join-Path $OutDir "stage-v$Version"
if (Test-Path $Stage) {
  throw "暂存目录已存在，请先手动移至回收站清理：$Stage"
}
New-Item -ItemType Directory -Force -Path `
  "$Stage\bin", "$Stage\db\postgres", "$Stage\db\clickhouse", `
  "$Stage\product", "$Stage\ops\upgrade", "$Stage\ops\native" | Out-Null

$env:GOROOT = Join-Path $Root ".local\go"
$env:GOPATH = Join-Path $Root ".local\gopath"
$env:GOMODCACHE = Join-Path $Root ".local\gopath\pkg\mod"
$env:GOCACHE = Join-Path $Root ".local\gocache"
$env:GOOS = "linux"
$env:GOARCH = "amd64"
$env:CGO_ENABLED = "0"
$Go = Join-Path $env:GOROOT "bin\go.exe"
if (-not (Test-Path $Go)) {
  $Go = "go"
}
$BuildTime = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
$Ldflags = "-s -w -X github.com/linketic/linketic/internal/platform/version.Version=$Version -X github.com/linketic/linketic/internal/platform/version.GitCommit=$Commit -X github.com/linketic/linketic/internal/platform/version.BuildTime=$BuildTime"

$components = @("core-api", "worker", "edge-router", "analytics-worker", "linketic-cli", "db_postgres", "db_clickhouse", "product_mail", "product_legal", "product_plans", "ops_native")
foreach ($svc in @("core-api", "worker", "edge-router", "analytics-worker", "linketic-cli")) {
  Write-Host "编译 $svc (linux/amd64)..."
  & $Go build -trimpath -ldflags $Ldflags -o "$Stage\bin\$svc" "./cmd/$svc"
  if ($LASTEXITCODE -ne 0) { throw "编译 $svc 失败" }
}

Copy-Item "$Root\db\postgres\*.sql" "$Stage\db\postgres\" -Force
Copy-Item "$Root\db\clickhouse\*.sql" "$Stage\db\clickhouse\" -Force
Copy-Item "$Root\product\mail" "$Stage\product\mail" -Recurse -Force
Copy-Item "$Root\product\legal" "$Stage\product\legal" -Recurse -Force
Copy-Item "$Root\product\plans.json" "$Stage\product\plans.json" -Force
foreach ($item in @('LICENSE','COPYRIGHT','NOTICE','THIRD-PARTY-NOTICES.md','TRADEMARK-POLICY.md','COMMERCIAL-LICENSE.md')) {
  Copy-Item -LiteralPath (Join-Path $Root $item) -Destination $Stage -ErrorAction Stop
}
$rights = Join-Path $Stage 'compliance'
New-Item -ItemType Directory -Path $rights -ErrorAction Stop | Out-Null
foreach ($item in @('components.tsv', 'inventory.json', 'texts-*.txt')) {
  $sources = @(Get-Item -Path (Join-Path $Root "compliance/$item") -ErrorAction Stop)
  if (-not $sources.Count) { throw "Missing $item" }
  $sources | Copy-Item -Destination $rights -ErrorAction Stop
}
if (Test-Path "$Root\product\ui\logo-master.svg") {
  New-Item -ItemType Directory -Force -Path "$Stage\product\ui" | Out-Null
  Copy-Item "$Root\product\ui\logo-master.svg" "$Stage\product\ui\logo-master.svg" -Force
}

# 复制运维脚本与模板并强制 LF 行尾
function Copy-LF([string]$Src, [string]$Dst) {
  $txt = [System.IO.File]::ReadAllText($Src, [System.Text.UTF8Encoding]::new($false))
  $txt = $txt.Replace("`r`n", "`n").Replace("`r", "`n")
  [System.IO.File]::WriteAllText($Dst, $txt, [System.Text.UTF8Encoding]::new($false))
}

Copy-LF "$Root\ops\install.sh" "$Stage\ops\install.sh"
Copy-LF "$Root\ops\linketicctl" "$Stage\ops\linketicctl"
Copy-LF "$Root\ops\upgrade\linketic-upgrade.sh" "$Stage\ops\upgrade\linketic-upgrade.sh"
Copy-LF "$Root\ops\env.example" "$Stage\ops\env.example"
Get-ChildItem -Path "$Root\ops\native" -File | ForEach-Object {
  Copy-LF $_.FullName "$Stage\ops\native\$($_.Name)"
}
Copy-LF "$Root\ops\native\README-站长必读.txt" "$Stage\README-站长必读.txt"

if ($IncludeStatic) {
  foreach ($app in @("web", "dashboard", "admin")) {
    $distPath = Join-Path $Root "apps\$app\dist"
    if (-not (Test-Path $distPath)) {
      throw "缺少前端构建产物 $distPath，请先运行 pnpm build 后再加 -IncludeStatic"
    }
    New-Item -ItemType Directory -Force -Path "$Stage\static\$app" | Out-Null
    Copy-Item "$distPath\*" "$Stage\static\$app\" -Recurse -Force
    $components += "static_$app"
  }
}

$Manifest = @{
  version = $Version
  stage = "V$Version"
  frontend_version = if ($IncludeStatic) { $Version } else { "external" }
  channel = $Channel
  target_schema_version = $MaxSchema
  schema_compatibility = $SchemaCompatibility
  components = $components
  changelog_md = $Changelog
  released_at = $BuildTime
  commit = $Commit
  arch = "linux/amd64"
} | ConvertTo-Json -Depth 4
[System.IO.File]::WriteAllText("$Stage\manifest.json", $Manifest + "`n", [System.Text.UTF8Encoding]::new($false))

# 安全门禁：禁止 qa/scope、补丁、压缩包或临时日志混入原生发行包暂存区
$ForbiddenHits = Get-ChildItem -Path $Stage -Recurse -Force | Where-Object {
  $rel = $_.FullName.Substring($Stage.Length).Replace('\', '/').TrimStart('/')
  $rel -match '(^|/)qa/scope(/|$)' -or
  $rel -match '\.(patch|zip|tar\.gz|tgz|log)$'
}
if ($ForbiddenHits) {
  $HitList = ($ForbiddenHits | ForEach-Object { $_.FullName.Substring($Stage.Length).Replace('\', '/').TrimStart('/') }) -join ', '
  throw "安全阻断：发行包暂存区包含禁止条目（qa/scope、补丁、压缩包或日志）：$HitList"
}

$Archive = Join-Path $OutDir "linketic-v$Version-linux-amd64.tar.gz"
# Windows 原生 tar.exe 会把 NTFS 文件写成 0666（丢失可执行位），统一改用 Python tarfile 写入精确 POSIX 权限：
# 目录=0755，bin/* 及 ops/install.sh、ops/linketicctl、ops/upgrade/*.sh=0755，其余普通文件=0644。
$PyBin = $null
foreach ($cand in @((Join-Path $Root ".venv\Scripts\python.exe"), "python3", "python")) {
  if (Get-Command $cand -ErrorAction SilentlyContinue) {
    $PyBin = $cand
    break
  }
}
if (-not $PyBin) {
  throw "未找到 Python 解释器（用于写入精确 POSIX tar 权限位，禁止输出 0666 损坏发行包）"
}
$PackPy = @'
import os, sys, tarfile

stage, archive = sys.argv[1], sys.argv[2]
exec_exact = {
    "ops/install.sh",
    "ops/linketicctl",
    "ops/upgrade/linketic-upgrade.sh",
}

def norm_mode(rel, is_dir):
    if is_dir:
        return 0o755
    if rel.startswith("bin/") or rel in exec_exact or (rel.startswith("ops/upgrade/") and rel.endswith(".sh")):
        return 0o755
    return 0o644

with tarfile.open(archive, "w:gz") as tf:
    for root, dirs, files in os.walk(stage):
        dirs.sort()
        files.sort()
        rel_dir = os.path.relpath(root, stage).replace("\\", "/")
        if rel_dir != ".":
            ti = tarfile.TarInfo(name=rel_dir)
            ti.type = tarfile.DIRTYPE
            ti.mode = 0o755
            ti.uid = 0
            ti.gid = 0
            ti.uname = "root"
            ti.gname = "root"
            ti.mtime = int(os.path.getmtime(root))
            tf.addfile(ti)
        for fn in files:
            full = os.path.join(root, fn)
            rel = fn if rel_dir == "." else f"{rel_dir}/{fn}"
            st = os.stat(full)
            ti = tarfile.TarInfo(name=rel)
            ti.size = st.st_size
            ti.mode = norm_mode(rel, False)
            ti.uid = 0
            ti.gid = 0
            ti.uname = "root"
            ti.gname = "root"
            ti.mtime = int(st.st_mtime)
            with open(full, "rb") as f:
                tf.addfile(ti, f)
'@
$PackPy | & $PyBin - $Stage $Archive
if ($LASTEXITCODE -ne 0) { throw "打包 tar.gz 失败（Python tarfile）" }
if ($ReleaseMode -and $IncludeStatic) {
  $CheckArchiveArgs = @((Join-Path $Root "scripts\sync-changelog-release.mjs"), "--tag", $ReleaseTag, "--check-archive", $Archive)
  if (-not [string]::IsNullOrWhiteSpace($ReleaseMetaJson)) {
    $CheckArchiveArgs += @("--release-json", $ReleaseMetaJson)
  }
  & node @CheckArchiveArgs
  if ($LASTEXITCODE -ne 0) {
    throw "正式发布包回读核验未通过（$Archive），禁止作为正式 Release 资产上传"
  }
}
$Hash = (Get-FileHash -Algorithm SHA256 $Archive).Hash.ToLower()
$ShaLines = @("$Hash  $(Split-Path -Leaf $Archive)")
if ($IncludeManual) {
  $ManualName = "Linketic-v$Version-operator-manual-zh.html"
  $ManualSrc = Join-Path $Root "dist\manual\$ManualName"
  if (-not (Test-Path $ManualSrc)) {
    throw "缺少离线手册产物 $ManualSrc，请先运行 node scripts/build-operator-manual.mjs"
  }
  $ManualDst = Join-Path $OutDir $ManualName
  Copy-Item $ManualSrc $ManualDst -Force
  $ManualHash = (Get-FileHash -Algorithm SHA256 $ManualDst).Hash.ToLower()
  $ShaLines += "$ManualHash  $ManualName"
}
[System.IO.File]::WriteAllText((Join-Path $OutDir "SHA256SUMS"), ($ShaLines -join "`n") + "`n", [System.Text.UTF8Encoding]::new($false))
Write-Host "构建完成: $Archive"
Write-Host "版本: $Version (commit=$Commit, schema=v$MaxSchema)"
Write-Host "SHA256: $Hash"
