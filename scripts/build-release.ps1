# Linketic Linux amd64 发布包一键构建脚本（Windows PowerShell）
# 产物：dist/releases/linketic-v<Version>-linux-amd64.tar.gz 及 SHA256SUMS
param(
  [string]$Version = "1.1.2",
  [string]$Channel = "stable",
  [string]$Changelog = "版本升级包",
  [switch]$IncludeStatic,
  [ValidateSet("backward_compatible", "manual_db_restore_required")]
  [string]$SchemaCompatibility = "backward_compatible"
)
$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $PSScriptRoot
$OutDir = Join-Path $Root "dist\releases"
$Stage = Join-Path $OutDir "stage-v$Version"
if (Test-Path $Stage) {
  throw "暂存目录已存在，请先手动移至回收站清理：$Stage"
}
New-Item -ItemType Directory -Force -Path "$Stage\bin", "$Stage\db\postgres", "$Stage\product" | Out-Null

$env:GOROOT = Join-Path $Root ".local\go"
$env:GOPATH = Join-Path $Root ".local\gopath"
$env:GOMODCACHE = Join-Path $Root ".local\gopath\pkg\mod"
$env:GOCACHE = Join-Path $Root ".local\gocache"
$env:GOOS = "linux"
$env:GOARCH = "amd64"
$env:CGO_ENABLED = "0"
$Go = Join-Path $env:GOROOT "bin\go.exe"
$Commit = (git -C $Root rev-parse --short HEAD 2>$null)
if (-not $Commit) { $Commit = "local" }
$BuildTime = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
$Ldflags = "-s -w -X github.com/linketic/linketic/internal/platform/version.Version=$Version -X github.com/linketic/linketic/internal/platform/version.GitCommit=$Commit -X github.com/linketic/linketic/internal/platform/version.BuildTime=$BuildTime"

$components = @("core-api", "worker", "edge-router", "analytics-worker", "db_migrations", "product_mail", "product_legal")
foreach ($svc in @("core-api", "worker", "edge-router", "analytics-worker")) {
  Write-Host "编译 $svc (linux/amd64)..."
  & $Go build -trimpath -ldflags $Ldflags -o "$Stage\bin\$svc" "./cmd/$svc"
  if ($LASTEXITCODE -ne 0) { throw "编译 $svc 失败" }
}

Copy-Item "$Root\db\postgres\*.sql" "$Stage\db\postgres\" -Force
Copy-Item "$Root\product\mail" "$Stage\product\mail" -Recurse -Force
Copy-Item "$Root\product\legal" "$Stage\product\legal" -Recurse -Force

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
  frontend_version = if ($IncludeStatic) { $Version } else { "external" }
  channel = $Channel
  target_schema_version = 7
  schema_compatibility = $SchemaCompatibility
  components = $components
  changelog_md = $Changelog
  released_at = $BuildTime
  commit = $Commit
} | ConvertTo-Json -Depth 4
[System.IO.File]::WriteAllText("$Stage\manifest.json", $Manifest, [System.Text.UTF8Encoding]::new($false))

$Archive = Join-Path $OutDir "linketic-v$Version-linux-amd64.tar.gz"
tar -czf $Archive -C $Stage .
$Hash = (Get-FileHash -Algorithm SHA256 $Archive).Hash.ToLower()
[System.IO.File]::WriteAllText((Join-Path $OutDir "SHA256SUMS"), "$Hash  $(Split-Path -Leaf $Archive)`n", [System.Text.UTF8Encoding]::new($false))
Write-Host "构建完成: $Archive"
Write-Host "SHA256: $Hash"
