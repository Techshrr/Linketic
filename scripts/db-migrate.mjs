// pnpm db:migrate：使用 Goose 向 linketic_dev 与 linketic_test 应用迁移，并幂等执行 ClickHouse 001_analytics.sql
import fs from "node:fs";
import path from "node:path";
import {
  ROOT,
  assertSafeLocalTarget,
  ensureComposeEnv,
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

// 幂等初始化与增量迁移 ClickHouse 分析表（若容器可达）
const chDir = path.join(ROOT, "db", "clickhouse");
if (fs.existsSync(chDir) && target !== "postgres-only") {
  const chFiles = fs.readdirSync(chDir).filter((f) => f.endsWith(".sql")).sort();
  if (chFiles.length > 0) {
    const composeEnv = ensureComposeEnv();
    const chUrl = (process.env.CLICKHOUSE_HTTP_URL || composeEnv.CLICKHOUSE_HTTP_URL || "http://127.0.0.1:8123").replace(/\/+$/, "");
    const chDb = composeEnv.CLICKHOUSE_DB || "linketic_analytics_dev";
    const chUser = composeEnv.CLICKHOUSE_USER || "linketic_local";
    const chPass = composeEnv.CLICKHOUSE_PASSWORD || "";
    try {
      const pingRes = await fetch(`${chUrl}/ping`, { signal: AbortSignal.timeout(2500) });
      if (pingRes.ok) {
        const auth = Buffer.from(`${chUser}:${chPass}`).toString("base64");
        const resCreateDb = await fetch(`${chUrl}/`, {
          method: "POST",
          headers: { Authorization: `Basic ${auth}` },
          body: `CREATE DATABASE IF NOT EXISTS ${chDb}`,
        });
        if (!resCreateDb.ok) throw new Error(`CREATE DATABASE 失败: ${resCreateDb.status} ${await resCreateDb.text()}`);
        for (const chName of chFiles) {
          const ddl = fs.readFileSync(path.join(chDir, chName), "utf8");
          const statements = ddl.split(";").map((s) => s.trim()).filter(Boolean);
          for (const stmt of statements) {
            const resDdl = await fetch(`${chUrl}/?database=${encodeURIComponent(chDb)}`, {
              method: "POST",
              headers: { Authorization: `Basic ${auth}` },
              body: stmt,
            });
            if (!resDdl.ok) throw new Error(`ClickHouse DDL (${chName}) 失败: ${resDdl.status} ${await resDdl.text()}`);
          }
          console.log(`正在迁移 [clickhouse] 已应用 ${chName}`);
        }
        const resVerify = await fetch(`${chUrl}/?database=${encodeURIComponent(chDb)}&query=${encodeURIComponent("EXISTS TABLE analytics_events")}`, {
          headers: { Authorization: `Basic ${auth}` },
        });
        const existsFlag = (await resVerify.text()).trim();
        console.log(`正在迁移 [clickhouse] url=${chUrl} db=${chDb} analytics_events=${existsFlag === "1" ? "OK" : "MISSING"}`);
        if (existsFlag !== "1") {
          throw new Error("ClickHouse analytics_events 表校验失败");
        }
      } else {
        console.log(`[WARN] ClickHouse 未就绪 (${chUrl}/ping status=${pingRes.status})，跳过分析表迁移。`);
      }
    } catch (err) {
      console.log(`[WARN] ClickHouse 不可达或迁移失败: ${err.message}`);
    }
  }
}

console.log("数据库迁移完成。");
