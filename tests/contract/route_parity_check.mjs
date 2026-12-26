// 接口契约自动比对脚本：核对 contracts/operations.csv（211 项）与 internal/httpapi/routers.go 注册路由
import fs from "node:fs";
import path from "node:path";
import { ROOT } from "../../scripts/_env.mjs";

const csvPath = path.join(ROOT, "contracts", "operations.csv");
const routerPath = path.join(ROOT, "internal", "httpapi", "routers.go");

const csvLines = fs.readFileSync(csvPath, "utf8").trim().split(/\r?\n/).slice(1);
const routerSrc = fs.readFileSync(routerPath, "utf8");

// 从 routers.go 提取全部已注册方法+相对路径（兼容 .Get/.Post/.Put/.Patch/.Delete）
const routeMatches = [...routerSrc.matchAll(/\.(Get|Post|Put|Patch|Delete|HandleFunc)\(\s*"([^"]+)"/g)];
const registered = new Set();

function normalizePath(p) {
  return p.replace(/\/+$/, "") || "/";
}

for (const m of routeMatches) {
  const method = m[1].toUpperCase();
  const rawPath = normalizePath(m[2]);
  if (method === "HANDLEFUNC") continue;
  registered.add(`${method} ${rawPath}`);
  // 补齐 chi Route 常见前缀展开
  if (!rawPath.startsWith("/api/v1") && !rawPath.startsWith("/callbacks") && !rawPath.startsWith("/livez") && !rawPath.startsWith("/readyz")) {
    registered.add(`${method} /api/v1${rawPath}`);
    registered.add(`${method} /api/v1/staff${rawPath}`);
    registered.add(`${method} /staff/auth${rawPath}`);
  }
}

const v1Matched = [];
const v1Missing = [];
const v11Planned = [];

for (const line of csvLines) {
  if (!line.trim()) continue;
  const cols = line.split(",");
  const [opId, method, rawPath, , , phase] = cols;
  const norm = normalizePath(rawPath);
  const key = `${method.toUpperCase()} ${norm}`;
  const isStaff = norm.startsWith("/staff/");
  const candidates = isStaff
    ? [key, `${method.toUpperCase()} /api/v1${norm}`]
    : [key, `${method.toUpperCase()} /api/v1${norm}`];

  if (phase === "V1.1") {
    v11Planned.push({ opId, method, path: norm, note: "规划中（V1.1 暂未开放）" });
    continue;
  }
  const hit = candidates.some((c) => registered.has(c));
  if (hit) {
    v1Matched.push({ opId, method, path: norm });
  } else {
    v1Missing.push({ opId, method, path: norm, phase });
  }
}

console.log("=== 契约与路由自动比对报告 ===");
console.log(`operations.csv 总数: ${csvLines.length}`);
console.log(`V1 已匹配路由: ${v1Matched.length}`);
console.log(`V1 缺失路由: ${v1Missing.length}`);
console.log(`V1.1 规划未开放: ${v11Planned.length}`);
for (const p of v11Planned) {
  console.log(`  [PLANNED V1.1] ${p.method} ${p.path} (${p.opId})`);
}
if (v1Missing.length > 0) {
  for (const m of v1Missing) {
    console.error(`  [MISSING V1] ${m.method} ${m.path} (${m.opId}, phase=${m.phase})`);
  }
  process.exit(1);
}
console.log("ROUTE_PARITY=PASS");
