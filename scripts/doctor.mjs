// pnpm doctor：校验工作区结构、必需文件、隔离工具链与本地基础设施状态
import fs from "node:fs";
import path from "node:path";
import {
  ROOT,
  ensureComposeEnv,
  resolveGoToolchain,
  resolvePython,
  runCapture,
  runPnpmCapture,
} from "./_env.mjs";

const requiredFiles = [
  "AGENTS.md",
  "contracts/openapi.yaml",
  "contracts/operations.csv",
  "db/postgres/001_core.sql",
  "db/postgres/002_plans.sql",
  "product/plans.json",
  "docker-compose.yml",
  "pnpm-workspace.yaml",
  "go.mod",
];

let failed = false;
function ok(label, detail) {
  console.log(`[OK]   ${label}: ${detail}`);
}
function warn(label, detail) {
  console.log(`[WARN] ${label}: ${detail}`);
}
function fail(label, detail) {
  failed = true;
  console.error(`[FAIL] ${label}: ${detail}`);
}

console.log(`工作区根目录: ${ROOT}`);
for (const rel of requiredFiles) {
  if (fs.existsSync(path.join(ROOT, rel))) {
    ok("文件存在", rel);
  } else {
    fail("缺少文件", rel);
  }
}

// 检查 Node 与 pnpm
ok("Node.js", process.version);
const pnpmVer = runPnpmCapture(["-v"]);
if (pnpmVer.status === 0) {
  ok("pnpm", pnpmVer.stdout.trim());
} else {
  fail("pnpm", "未找到 pnpm");
}

// 检查 Go 工具链
const tc = resolveGoToolchain();
if (tc.go) {
  const gv = runCapture(tc.go, ["version"]);
  ok(tc.usingLocalGo ? "Go (.local 隔离)" : "Go (系统)", gv.stdout.trim());
} else {
  fail("Go", "未找到系统 Go 或 .local/go/bin/go");
}

for (const [name, bin] of [
  ["goose", tc.goose],
  ["sqlc", tc.sqlc],
  ["oapi-codegen", tc.oapiCodegen],
]) {
  if (bin) {
    ok(name, bin);
  } else {
    fail(name, "未安装（应位于 .local/bin 或系统 PATH）");
  }
}

// 检查 Python
const py = resolvePython();
if (py) {
  const pv = runCapture(py, ["--version"]);
  const out = `${pv.stdout}${pv.stderr}`.trim();
  ok("Python", `${out} (${py})`);
} else {
  warn("Python", "未找到本地 Python，可回退至 Docker python:3.12-slim 执行 qa/validate.py");
}

// 检查 Docker 引擎
const dk = runCapture("docker", ["info", "--format", "{{.OSType}} {{.ServerVersion}}"]);
if (dk.status === 0 && dk.stdout.includes("linux")) {
  ok("Docker", dk.stdout.trim());
} else {
  fail("Docker", `${dk.stderr || dk.stdout}`.trim() || "Docker Linux 引擎未就绪");
}

// 检查本项目关键容器健康状态（非强制失败，仅提示）
const ps = runCapture("docker", [
  "compose",
  "-p",
  "linketic",
  "ps",
  "--format",
  "{{.Name}}={{.State}}({{.Health}})",
]);
if (ps.status === 0 && ps.stdout.trim()) {
  for (const line of ps.stdout.trim().split(/\r?\n/)) {
    if (line.includes("running") && (line.includes("healthy") || line.includes("()"))) {
      ok("容器", line);
    } else {
      warn("容器", line);
    }
  }
} else {
  warn("容器", "尚未启动本地基础设施（可运行 pnpm infra:up）");
}

// 检查 ClickHouse HTTP 探针与分析环境变量（非强制阻断）
const composeEnv = ensureComposeEnv();
const chUrl = (process.env.CLICKHOUSE_HTTP_URL || composeEnv.CLICKHOUSE_HTTP_URL || "http://127.0.0.1:8123").replace(/\/+$/, "");
try {
  const chRes = await fetch(`${chUrl}/ping`, { signal: AbortSignal.timeout(2000) });
  if (chRes.ok) {
    ok("ClickHouse", `${chUrl} (db=${composeEnv.CLICKHOUSE_DB || "linketic_analytics_dev"})`);
  } else {
    warn("ClickHouse", `${chUrl}/ping 返回 ${chRes.status}`);
  }
} catch {
  warn("ClickHouse", `${chUrl} 不可达（可运行 pnpm infra:up 拉起，或保持统计优雅降级）`);
}

if (failed) {
  console.error("\ndoctor 检查未通过，请根据 [FAIL] 项修复后重试。");
  process.exit(1);
}
console.log("\ndoctor 检查通过。");
