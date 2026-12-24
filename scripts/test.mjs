// pnpm test：运行 Go 单元测试、工作区包测试，并提示/运行 qa/validate.py（若环境可用）
import fs from "node:fs";
import path from "node:path";
import { ROOT, resolveGoToolchain, resolvePython, run, runCapture, runPnpm } from "./_env.mjs";

const tc = resolveGoToolchain();
if (!tc.go) {
  throw new Error("未找到 Go 工具链");
}

console.log("1/3 Go 单元测试...");
run(tc.go, ["test", "-count=1", "./..."]);

console.log("2/3 前端工作区测试...");
runPnpm(["-r", "--if-present", "test"]);

console.log("3/3 契约与规范校验 (qa/validate.py)...");
const py = resolvePython();
let validated = false;
if (py) {
  const probe = runCapture(py, ["-c", "import yaml, jsonschema, openapi_spec_validator"]);
  if (probe.status === 0) {
    run(py, [path.join(ROOT, "qa", "validate.py")]);
    validated = true;
  }
}
if (!validated) {
  const dk = runCapture("docker", ["image", "inspect", "linketic-qa-py:3.12"]);
  if (dk.status === 0) {
    run("docker", [
      "run",
      "--rm",
      "-v",
      `${ROOT}:/workspace:ro`,
      "-w",
      "/workspace",
      "linketic-qa-py:3.12",
      "python",
      "qa/validate.py",
    ]);
    validated = true;
  } else if (fs.existsSync(path.join(ROOT, "qa", "validate.py"))) {
    console.log("  跳过 qa/validate.py：本地 Python 未安装 qa/requirements.txt 且未构建 linketic-qa-py:3.12 镜像。");
  }
}

console.log("test 执行完成。");
