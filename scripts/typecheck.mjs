// pnpm typecheck：运行所有 TypeScript 包/应用的严格类型检查与 Go 编译检查
import { resolveGoToolchain, run, runPnpm } from "./_env.mjs";

console.log("1/2 TypeScript 工作区类型检查...");
runPnpm(["-r", "--if-present", "typecheck"]);

console.log("2/2 Go 类型与编译检查 (go build ./...)...");
const tc = resolveGoToolchain();
if (!tc.go) {
  throw new Error("未找到 Go 工具链");
}
run(tc.go, ["test", "-run=^$", "./..."]);

console.log("typecheck 检查通过。");
