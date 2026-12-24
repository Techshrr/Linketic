// pnpm lint：运行 Go vet/gofmt 检查、工作区包 lint 与简体中文/隔离基础规范检查
import fs from "node:fs";
import path from "node:path";
import { ROOT, resolveGoToolchain, run, runCapture, runPnpm } from "./_env.mjs";

const tc = resolveGoToolchain();
const isWin = process.platform === "win32";

console.log("1/3 Go 静态检查 (go vet & gofmt)...");
if (!tc.go) {
  throw new Error("未找到 Go 工具链");
}
run(tc.go, ["vet", "./..."]);

const gofmt = findGofmt(tc);
if (gofmt) {
  const dirs = ["cmd", "internal"].filter((d) => fs.existsSync(path.join(ROOT, d)));
  if (dirs.length > 0) {
    const res = runCapture(gofmt, ["-l", ...dirs]);
    const unformatted = (res.stdout || "").trim();
    if (unformatted) {
      console.error("以下 Go 文件未通过 gofmt 格式化：\n" + unformatted);
      process.exit(1);
    }
  }
}

console.log("2/3 检查 archive/ 未被源码引用...");
checkNoArchiveImports();

console.log("3/3 工作区前端包 lint...");
runPnpm(["-r", "--if-present", "lint"]);

console.log("lint 检查通过。");

function findGofmt(toolchain) {
  if (!toolchain.go) return null;
  const binDir = path.dirname(toolchain.go);
  const candidate = path.join(binDir, isWin ? "gofmt.exe" : "gofmt");
  return fs.existsSync(candidate) ? candidate : null;
}

function checkNoArchiveImports() {
  const roots = ["cmd", "internal", "apps", "packages"].map((d) => path.join(ROOT, d));
  const violations = [];
  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (["node_modules", "dist", ".astro", "build"].includes(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (/\.(go|ts|tsx|js|jsx|mjs|astro|css)$/.test(entry.name)) {
        const text = fs.readFileSync(full, "utf8");
        if (/(?:from\s+["']|import\s+["']|require\(["'])[^"']*archive\//.test(text)) {
          violations.push(path.relative(ROOT, full));
        }
      }
    }
  }
  roots.forEach(walk);
  if (violations.length > 0) {
    console.error("禁止在源码中引用 archive/ 目录：" + violations.join(", "));
    process.exit(1);
  }
}
