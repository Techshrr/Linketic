// pnpm build：构建所有 Go 二进制（输出至 dist/bin/）与所有前端工作区包/应用
import fs from "node:fs";
import path from "node:path";
import { EXE, ROOT, resolveGoToolchain, run, runPnpm } from "./_env.mjs";

const tc = resolveGoToolchain();
if (!tc.go) {
  throw new Error("未找到 Go 工具链");
}
const binOutDir = path.join(ROOT, "dist", "bin");
fs.mkdirSync(binOutDir, { recursive: true });

console.log("1/2 构建 Go 服务二进制...");
const cmdDir = path.join(ROOT, "cmd");
if (fs.existsSync(cmdDir)) {
  for (const entry of fs.readdirSync(cmdDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const rel = path.join("cmd", entry.name);
    if (!fs.existsSync(path.join(ROOT, rel, "main.go"))) continue;
    const outFile = path.join(binOutDir, `${entry.name}${EXE}`);
    console.log(`  go build -> ${path.relative(ROOT, outFile)}`);
    run(tc.go, ["build", "-trimpath", "-o", outFile, `./${rel}`]);
  }
}

console.log("2/2 构建前端工作区包与应用...");
runPnpm(["-r", "--if-present", "build"]);

console.log("build 完成。");
