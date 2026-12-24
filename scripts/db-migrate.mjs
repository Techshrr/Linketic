// pnpm db:migrate：使用 Goose 向 linketic_dev 与 linketic_test（可指定 --target=dev|test|all）应用 db/postgres 迁移
import path from "node:path";
import {
  ROOT,
  assertSafeLocalTarget,
  getLocalDatabaseDSNs,
  resolveGoToolchain,
  run,
} from "./_env.mjs";

const tc = resolveGoToolchain();
if (!tc.goose) {
  console.error("错误：未找到 goose 可执行文件（请检查 .local/bin 或系统 PATH）。");
  process.exit(1);
}

const targetArg = process.argv.find((a) => a.startsWith("--target="));
const target = targetArg ? targetArg.split("=")[1] : "all";
const dsns = getLocalDatabaseDSNs();
const targets =
  target === "dev"
    ? [["linketic_dev", process.env.POSTGRES_DSN || dsns.dev]]
    : target === "test"
      ? [["linketic_test", process.env.POSTGRES_TEST_DSN || dsns.test]]
      : [
          ["linketic_dev", process.env.POSTGRES_DSN || dsns.dev],
          ["linketic_test", process.env.POSTGRES_TEST_DSN || dsns.test],
        ];

const migrationsDir = path.join(ROOT, "db", "postgres");

for (const [label, dsn] of targets) {
  const info = assertSafeLocalTarget(dsn);
  console.log(`正在迁移 [${label}] host=${info.host} port=${info.port} db=${info.dbName} user=${info.user}`);
  run(tc.goose, ["-dir", migrationsDir, "postgres", dsn, "up"]);
  run(tc.goose, ["-dir", migrationsDir, "postgres", dsn, "status"]);
}
console.log("数据库迁移完成。");
