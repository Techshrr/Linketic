// pnpm drill:rollback（AT-065）：双版本兼容迁移与回滚演练（在隔离临时 PostgreSQL 上实测）
// 导出上一提交 e2b4171 至 .local/rollback-prev/，对比当前版与上一版 core-api 启停与防重行为
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ROOT, buildChildEnv, resolveGoToolchain, run, runCapture } from "./_env.mjs";

const prevCommit = process.env.ROLLBACK_PREV_COMMIT || "e2b4171";
const prevDir = path.join(ROOT, ".local", "rollback-prev");
const tmpName = "linketic-rollback-ephemeral";
const tmpPort = 54392;
const tmpPass = crypto.randomBytes(12).toString("hex");
const tmpUser = "linketic_rb";
const tmpDb = "linketic_rb_test";
const dsn = `postgres://${tmpUser}:${tmpPass}@127.0.0.1:${tmpPort}/${tmpDb}?sslmode=disable&TimeZone=UTC`;
const apiPort = 18180;
const staffPort = 18182;

const outDir = path.join(ROOT, "artifacts", "qa");
fs.mkdirSync(outDir, { recursive: true });
const reportPath = path.join(outDir, "m8-rollback-drill.json");

const tc = resolveGoToolchain();
if (!tc.go || !tc.goose) {
  throw new Error("缺少隔离 Go 或 goose 工具");
}

function execDocker(args, opts = {}) {
  const res = runCapture("docker", args, opts);
  if (res.status !== 0 && !opts.allowFail) {
    throw new Error(`docker ${args.join(" ")} 失败: ${(res.stderr || res.stdout).trim()}`);
  }
  return res;
}

async function waitHealth(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return res.status;
    } catch {
      // 等待启动
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`健康检查超时: ${url}`);
}

function startCoreAPI(binPath) {
  const child = spawn(binPath, [], {
    cwd: ROOT,
    env: buildChildEnv({
      APP_ENV: "test",
      REGION: "global",
      CORE_API_ADDR: `127.0.0.1:${apiPort}`,
      STAFF_API_ADDR: `127.0.0.1:${staffPort}`,
      POSTGRES_DSN: dsn,
      REDIS_URL: "redis://127.0.0.1:63799/14",
      AUTH_MODE: "local_fixture",
      THREAT_MODE: "fixture",
      BILLING_MODE: "fixture",
      DOMAIN_MODE: "fixture",
      MAIL_MODE: "mailpit",
      SESSION_SECRET: crypto.randomBytes(32).toString("base64url"),
      FIELD_ENCRYPTION_KEY: crypto.randomBytes(32).toString("base64"),
      ANALYTICS_DAILY_KEY: crypto.randomBytes(32).toString("base64url"),
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  return child;
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  try {
    if (process.platform === "win32" && child.pid) {
      runCapture("taskkill", ["/pid", String(child.pid), "/T", "/F"]);
    } else {
      child.kill("SIGTERM");
    }
  } catch {
    // 忽略
  }
  await new Promise((r) => setTimeout(r, 400));
}

let tmpStarted = false;
let activeChild = null;
try {
  execDocker(["rm", "-f", tmpName], { allowFail: true });
  fs.rmSync(prevDir, { recursive: true, force: true });
  fs.mkdirSync(prevDir, { recursive: true });

  console.log(`1/5 导出上一版本 (${prevCommit}) 并编译两版 core-api...`);
  const tarPath = path.join(prevDir, "prev.tar");
  run("git", ["archive", "--format=tar", "-o", tarPath, prevCommit, "--", "go.mod", "go.sum", "cmd", "internal", "db", "product"]);
  run("tar", ["-xf", tarPath, "-C", prevDir]);
  fs.rmSync(tarPath, { force: true });

  const prevBin = path.join(prevDir, "core-api-prev.exe");
  const curBin = path.join(ROOT, "dist", "bin", "core-api.exe");
  run(tc.go, ["build", "-trimpath", "-o", prevBin, "./cmd/core-api"], { cwd: prevDir });
  run(tc.go, ["build", "-trimpath", "-o", curBin, "./cmd/core-api"], { cwd: ROOT });

  console.log("2/5 启动临时隔离 PostgreSQL 并执行 Goose 001/002...");
  execDocker([
    "run", "-d", "--rm",
    "--name", tmpName,
    "-p", `127.0.0.1:${tmpPort}:5432`,
    "-e", `POSTGRES_USER=${tmpUser}`,
    "-e", `POSTGRES_PASSWORD=${tmpPass}`,
    "-e", `POSTGRES_DB=${tmpDb}`,
    "-e", "TZ=UTC",
    "postgres:16-alpine",
  ]);
  tmpStarted = true;
  for (let i = 0; i < 40; i++) {
    const chk = execDocker(["exec", tmpName, "pg_isready", "-U", tmpUser, "-d", tmpDb], { allowFail: true });
    if (chk.status === 0) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  run(tc.goose, ["-dir", path.join(ROOT, "db", "postgres"), "postgres", dsn, "up"]);

  console.log("3/5 启动当前版 core-api 写入测试幂等键与 outbox...");
  activeChild = startCoreAPI(curBin);
  const curLive = await waitHealth(`http://127.0.0.1:${apiPort}/livez`);
  const curReady = await waitHealth(`http://127.0.0.1:${apiPort}/readyz`);
  const curMeta = await (await fetch(`http://127.0.0.1:${apiPort}/api/v1/meta`)).json();

  // 写入一条带幂等键与 outbox 的兼容数据
  const testSql = `
    INSERT INTO idempotency (principal, operation, request_key, body_digest, result_ref, response_code, expires_at)
    VALUES ('rb:user', 'create_url', 'rb-idem-key-001', E'\\\\x01020304', 'res-rb-001', 201, now() + interval '1 day');
    INSERT INTO outbox (id, topic, business_key, payload)
    VALUES ('00000000-0000-4000-8000-000000009001', 'mail.send', 'rb:biz:001', '{"template":"welcome"}');
  `;
  execDocker(["exec", tmpName, "psql", "-U", tmpUser, "-d", tmpDb, "-v", "ON_ERROR_STOP=1", "-c", testSql]);

  // 停当前版
  await stopChild(activeChild);
  activeChild = null;

  console.log(`4/5 回滚切回上一版 (${prevCommit}) 并验证兼容与防重...`);
  const rbStart = Date.now();
  activeChild = startCoreAPI(prevBin);
  const prevLive = await waitHealth(`http://127.0.0.1:${apiPort}/livez`);
  const prevReady = await waitHealth(`http://127.0.0.1:${apiPort}/readyz`);
  const prevMeta = await (await fetch(`http://127.0.0.1:${apiPort}/api/v1/meta`)).json();
  const prevStaffReady = await waitHealth(`http://127.0.0.1:${staffPort}/readyz`);
  const rollbackMs = Date.now() - rbStart;

  // 验证重复插入同幂等键与 outbox.business_key 被库级防重拦截
  const dupIdem = execDocker([
    "exec", tmpName, "psql", "-U", tmpUser, "-d", tmpDb, "-At", "-c",
    "INSERT INTO idempotency (principal, operation, request_key, body_digest, expires_at) VALUES ('rb:user','create_url','rb-idem-key-001',E'\\\\x01020304',now()+interval '1 day') ON CONFLICT DO NOTHING;",
  ]);
  const dupOutbox = execDocker([
    "exec", tmpName, "psql", "-U", tmpUser, "-d", tmpDb, "-At", "-c",
    "INSERT INTO outbox (id, topic, business_key, payload) VALUES ('00000000-0000-4000-8000-000000009002','mail.send','rb:biz:001','{}') ON CONFLICT (topic, business_key) DO NOTHING;",
  ]);
  const idemCount = Number(execDocker(["exec", tmpName, "psql", "-U", tmpUser, "-d", tmpDb, "-At", "-c", "SELECT count(*) FROM idempotency;"]).stdout.trim());
  const finalOutboxCount = Number(execDocker(["exec", tmpName, "psql", "-U", tmpUser, "-d", tmpDb, "-At", "-c", "SELECT count(*) FROM outbox;"]).stdout.trim());

  const checks = {
    cur_live_200: curLive === 200,
    cur_ready_200: curReady === 200,
    prev_live_200: prevLive === 200,
    prev_ready_200: prevReady === 200,
    prev_staff_ready_200: prevStaffReady === 200,
    idempotency_dedup_intact: dupIdem.stdout.includes("INSERT 0 0") && idemCount === 1,
    outbox_dedup_intact: dupOutbox.stdout.includes("INSERT 0 0") && finalOutboxCount === 1,
  };
  const passed = Object.values(checks).every(Boolean);

  const report = {
    executed_at: new Date().toISOString(),
    prev_commit: prevCommit,
    current_head: runCapture("git", ["rev-parse", "--short", "HEAD"]).stdout.trim(),
    cur_meta_stage: curMeta.stage || null,
    prev_meta_stage: prevMeta.stage || null,
    rollback_switch_ms: rollbackMs,
    checks,
    passed,
  };
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(`回滚演练结果: ${passed ? "PASS" : "FAIL"} | 切换耗时=${rollbackMs}ms | 报告 -> ${path.relative(ROOT, reportPath)}`);
  if (!passed) {
    console.error("失败项:", JSON.stringify(checks));
    process.exit(1);
  }
} finally {
  await stopChild(activeChild);
  if (tmpStarted) {
    execDocker(["stop", tmpName], { allowFail: true });
  }
  fs.rmSync(prevDir, { recursive: true, force: true });
}
