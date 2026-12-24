// pnpm test:e2e：运行 Playwright 端到端测试（M0 若尚未创建用例则明确提示退出码 0）
import fs from "node:fs";
import path from "node:path";
import { ROOT, runPnpm } from "./_env.mjs";

const e2eDir = path.join(ROOT, "tests", "e2e");
const configCandidates = ["playwright.config.ts", "playwright.config.mjs", "playwright.config.js"];
const hasConfig =
  fs.existsSync(e2eDir) && configCandidates.some((f) => fs.existsSync(path.join(e2eDir, f)));
const hasSpec =
  fs.existsSync(e2eDir) &&
  fs.readdirSync(e2eDir, { recursive: true }).some((f) => String(f).match(/\.spec\.(ts|js|mjs)$/));

if (!hasConfig || !hasSpec) {
  console.log("提示：tests/e2e 尚未配置可执行的 Playwright 用例（将在 M1/验收阶段补充）。");
  process.exit(0);
}

runPnpm(["exec", "playwright", "test", "--config", path.join(e2eDir, configCandidates.find((f) => fs.existsSync(path.join(e2eDir, f))))]);
