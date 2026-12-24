// pnpm generate：从 contracts/openapi.yaml 生成 TS 客户端类型，检查 Go oapi-codegen 兼容状态与 sqlc（若存在查询）
import fs from "node:fs";
import path from "node:path";
import { ROOT, resolveGoToolchain, run, runCapture, runPnpm } from "./_env.mjs";

const openapiPath = path.join(ROOT, "contracts", "openapi.yaml");
const tsOut = path.join(ROOT, "packages", "api-client", "src", "schema.d.ts");
const goGenDir = path.join(ROOT, "contracts", "generated");

fs.mkdirSync(path.dirname(tsOut), { recursive: true });
fs.mkdirSync(goGenDir, { recursive: true });

console.log("1/3 生成 TypeScript OpenAPI 类型定义 (packages/api-client/src/schema.d.ts)...");
runPnpm(["--filter", "@linketic/api-client", "exec", "openapi-typescript", "../../contracts/openapi.yaml", "-o", "src/schema.d.ts"]);

console.log("2/3 检查 sqlc 查询代码生成...");
const tc = resolveGoToolchain();
const queriesDir = path.join(ROOT, "db", "queries");
if (fs.existsSync(queriesDir) && fs.readdirSync(queriesDir).some((f) => f.endsWith(".sql"))) {
  if (!tc.sqlc) {
    throw new Error("未找到 sqlc 可执行文件");
  }
  run(tc.sqlc, ["generate"]);
} else {
  console.log("  跳过 sqlc：db/queries 暂无 .sql 查询文件（后续领域开发阶段按需添加）。");
}

console.log("3/3 检查 Go oapi-codegen 对 OpenAPI 3.1 源契约的兼容度...");
if (tc.oapiCodegen) {
  const probe = runCapture(tc.oapiCodegen, [
    "-generate",
    "types",
    "-package",
    "oapi",
    openapiPath,
  ]);
  if (probe.status === 0) {
    const outPath = path.join(goGenDir, "openapi_types.gen.go");
    fs.writeFileSync(outPath, probe.stdout, "utf8");
    console.log(`  oapi-codegen 直接生成成功 -> ${path.relative(ROOT, outPath)}`);
  } else {
    console.log("  oapi-codegen 不直接兼容 OpenAPI 3.1 源契约（符合 docs/16 预期），详情见 contracts/generated/README.md");
  }
} else {
  console.log("  跳过 oapi-codegen：未检测到可执行文件");
}

console.log("generate 完成。");
