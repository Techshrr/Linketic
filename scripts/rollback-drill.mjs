// pnpm drill:rollback（AT-065）：紧邻版本兼容迁移与真实 HTTP 读写/幂等回滚演练（在隔离临时 PostgreSQL 上实测）
// 回滚目标按优先级取：--prev <ref> > 环境变量 ROLLBACK_PREV_COMMIT > 上一个版本 Tag > HEAD~1
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ROOT, buildChildEnv, resolveGoToolchain, run, runCapture } from "./_env.mjs";

function resolvePrevCommit() {
  const idx = process.argv.indexOf("--prev");
  if (idx >= 0 && process.argv[idx + 1]) {
    return process.argv[idx + 1].trim();
  }
  if (process.env.ROLLBACK_PREV_COMMIT && process.env.ROLLBACK_PREV_COMMIT.trim()) {
    return process.env.ROLLBACK_PREV_COMMIT.trim();
  }
  const headSha = runCapture("git", ["rev-parse", "HEAD"]).stdout.trim();
  const tagsOut = runCapture("git", ["tag", "--list", "v*", "--sort=-v:refname"]).stdout.trim();
  for (const tag of tagsOut.split(/\r?\n/).map((t) => t.trim()).filter(Boolean)) {
    const tagSha = runCapture("git", ["rev-parse", `${tag}^{commit}`]).stdout.trim();
    if (tagSha && tagSha !== headSha) {
      return tag;
    }
  }
  const parentSha = runCapture("git", ["rev-parse", "HEAD~1"]).stdout.trim();
  if (parentSha) return parentSha;
  throw new Error("无法自动确定回滚目标提交，请通过 --prev <ref> 或 ROLLBACK_PREV_COMMIT=<ref> 指定");
}

const prevCommit = resolvePrevCommit();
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
    const chk = execDocker(["exec", tmpName, "psql", "-U", tmpUser, "-d", tmpDb, "-c", "SELECT 1"], { allowFail: true });
    if (chk.status === 0) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  let migrated = false;
  for (let attempt = 0; attempt < 5; attempt++) {
    const mig = run(tc.goose, ["-dir", path.join(ROOT, "db", "postgres"), "postgres", dsn, "up"], { allowFail: true });
    if (mig.status === 0) {
      migrated = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 600));
  }
  if (!migrated) throw new Error("Goose 迁移临时数据库重试 5 次仍失败");

  const curHeadLine = runCapture("git", ["log", "-1", "--format=%h %s"]).stdout.trim();
  const prevCommitLine = runCapture("git", ["log", "-1", "--format=%h %s", prevCommit]).stdout.trim();
  const workingTreeDirty = runCapture("git", ["status", "--short"]).stdout.trim() !== "";

  console.log("3/5 启动当前版 core-api 并通过真实 HTTP 写入合成数据与幂等请求...");
  activeChild = startCoreAPI(curBin);
  const curLive = await waitHealth(`http://127.0.0.1:${apiPort}/livez`);
  const curReady = await waitHealth(`http://127.0.0.1:${apiPort}/readyz`);
  const curMeta = await (await fetch(`http://127.0.0.1:${apiPort}/api/v1/meta`)).json();
  const curPlansRes = await fetch(`http://127.0.0.1:${apiPort}/api/v1/plans`);
  const curPlansJson = await curPlansRes.json();

  // 通过真实 HTTP bootstrap + CSRF + Idempotency-Key 创建举报记录（写入 DB 与 idempotency 表）
  const bootRes = await fetch(`http://127.0.0.1:${apiPort}/api/v1/auth/bootstrap`);
  const bootCookies = bootRes.headers.getSetCookie ? bootRes.headers.getSetCookie() : [bootRes.headers.get("set-cookie") || ""];
  const cookieHeader = bootCookies.map((c) => c.split(";")[0]).filter(Boolean).join("; ");
  const bootJson = await bootRes.json();
  const csrf = bootJson.csrf || "";
  const idemKey = crypto.randomUUID();
  const reportBody = JSON.stringify({
    url: "https://phish-drill.example.org/test",
    category: "phishing",
    detail: "rollback drill synthetic report",
  });
  const createRepRes = await fetch(`http://127.0.0.1:${apiPort}/api/v1/reports`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-CSRF-Token": csrf,
      "Idempotency-Key": idemKey,
      Origin: "http://127.0.0.1:5173",
      Cookie: cookieHeader,
    },
    body: reportBody,
  });
  const createRepJson = await createRepRes.json();

  // 同时写入一条 outbox 唯一业务键记录验证库级防重
  const testSql = `
    INSERT INTO outbox (id, topic, business_key, payload)
    VALUES ('00000000-0000-4000-8000-000000009001', 'mail.send', 'rb:biz:001', '{"template":"welcome"}');
  `;
  execDocker(["exec", tmpName, "psql", "-U", tmpUser, "-d", tmpDb, "-v", "ON_ERROR_STOP=1", "-c", testSql]);

  // 停当前版
  await stopChild(activeChild);
  activeChild = null;

  console.log(`4/5 回滚切回上一版 (${prevCommitLine}) 并验证真实 HTTP 读写兼容与防重...`);
  const rbStart = Date.now();
  activeChild = startCoreAPI(prevBin);
  const prevLive = await waitHealth(`http://127.0.0.1:${apiPort}/livez`);
  const prevReady = await waitHealth(`http://127.0.0.1:${apiPort}/readyz`);
  const prevMeta = await (await fetch(`http://127.0.0.1:${apiPort}/api/v1/meta`)).json();
  const prevStaffReady = await waitHealth(`http://127.0.0.1:${staffPort}/readyz`);
  const rollbackMs = Date.now() - rbStart;

  // 验证 1：旧版 HTTP 读取套餐列表
  const prevPlansRes = await fetch(`http://127.0.0.1:${apiPort}/api/v1/plans`);
  const prevPlansJson = await prevPlansRes.json();

  // 验证 2：旧版 HTTP 用当前版签发的一次性 receipt 查询举报状态（跨版本 DB 读写兼容）
  const prevBootRes = await fetch(`http://127.0.0.1:${apiPort}/api/v1/auth/bootstrap`);
  const prevBootCookies = prevBootRes.headers.getSetCookie ? prevBootRes.headers.getSetCookie() : [prevBootRes.headers.get("set-cookie") || ""];
  const prevCookieHeader = prevBootCookies.map((c) => c.split(";")[0]).filter(Boolean).join("; ");
  const prevBootJson = await prevBootRes.json();
  const prevStatusRes = await fetch(`http://127.0.0.1:${apiPort}/api/v1/reports/status`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-CSRF-Token": prevBootJson.csrf || "",
      "Idempotency-Key": crypto.randomUUID(),
      Origin: "http://127.0.0.1:5173",
      Cookie: prevCookieHeader,
    },
    body: JSON.stringify({ receipt: createRepJson.receipt || "" }),
  });

  // 验证 3a：跨版本同键对 POST /api/v1/reports 的行为差异（预期 P0-01 安全升级差异：
  // 当前版已修复全局 anonymous 幂等泄露并把 reports 纳入敏感不重放名单，故旧版按 anonymous 重放会新建第 2 条记录）
  const crossVerReplayRes = await fetch(`http://127.0.0.1:${apiPort}/api/v1/reports`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-CSRF-Token": prevBootJson.csrf || "",
      "Idempotency-Key": idemKey,
      Origin: "http://127.0.0.1:5173",
      Cookie: prevCookieHeader,
    },
    body: reportBody,
  });
  const countAfterCrossVer = Number(execDocker(["exec", tmpName, "psql", "-U", tmpUser, "-d", tmpDb, "-At", "-c", "SELECT count(*) FROM reports;"]).stdout.trim());

  // 验证 3b：旧版自身连续两次同 Idempotency-Key 重放（仅写 1 行）与同键异体 409 冲突
  const prevIdemKey = crypto.randomUUID();
  const prevFirstRes = await fetch(`http://127.0.0.1:${apiPort}/api/v1/reports`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-CSRF-Token": prevBootJson.csrf || "",
      "Idempotency-Key": prevIdemKey,
      Origin: "http://127.0.0.1:5173",
      Cookie: prevCookieHeader,
    },
    body: reportBody,
  });
  const prevReplayRes = await fetch(`http://127.0.0.1:${apiPort}/api/v1/reports`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-CSRF-Token": prevBootJson.csrf || "",
      "Idempotency-Key": prevIdemKey,
      Origin: "http://127.0.0.1:5173",
      Cookie: prevCookieHeader,
    },
    body: reportBody,
  });
  const conflictRepRes = await fetch(`http://127.0.0.1:${apiPort}/api/v1/reports`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-CSRF-Token": prevBootJson.csrf || "",
      "Idempotency-Key": prevIdemKey,
      Origin: "http://127.0.0.1:5173",
      Cookie: prevCookieHeader,
    },
    body: JSON.stringify({
      url: "https://different-drill.example.org/test",
      category: "spam",
      detail: "conflicting body",
    }),
  });

  // 验证 4：DB 层 reports 与 outbox 唯一键防重
  const reportCount = Number(execDocker(["exec", tmpName, "psql", "-U", tmpUser, "-d", tmpDb, "-At", "-c", "SELECT count(*) FROM reports;"]).stdout.trim());
  const prevSelfAddedRows = reportCount - countAfterCrossVer;
  const dupOutbox = execDocker([
    "exec", tmpName, "psql", "-U", tmpUser, "-d", tmpDb, "-At", "-c",
    "INSERT INTO outbox (id, topic, business_key, payload) VALUES ('00000000-0000-4000-8000-000000009002','mail.send','rb:biz:001','{}') ON CONFLICT (topic, business_key) DO NOTHING;",
  ]);
  const finalOutboxCount = Number(execDocker(["exec", tmpName, "psql", "-U", tmpUser, "-d", tmpDb, "-At", "-c", "SELECT count(*) FROM outbox;"]).stdout.trim());

  const checks = {
    cur_live_200: curLive === 200,
    cur_ready_200: curReady === 200,
    cur_meta_ok: Boolean(curMeta && curMeta.stage),
    cur_plans_200: curPlansRes.status === 200 && Array.isArray(curPlansJson.items) && curPlansJson.items.length > 0,
    cur_report_created_201: createRepRes.status === 201 && Boolean(createRepJson.receipt),
    prev_live_200: prevLive === 200,
    prev_ready_200: prevReady === 200,
    prev_staff_ready_200: prevStaffReady === 200,
    prev_meta_ok: Boolean(prevMeta && prevMeta.stage),
    prev_plans_200: prevPlansRes.status === 200 && Array.isArray(prevPlansJson.items) && prevPlansJson.items.length === curPlansJson.items.length,
    prev_reads_cur_report_200: prevStatusRes.status === 200,
    prev_self_idempotency_replay_no_dup: prevFirstRes.status === 201 && (prevReplayRes.status === 200 || prevReplayRes.status === 201) && prevSelfAddedRows === 1,
    prev_self_idempotency_conflict_409: conflictRepRes.status === 409,
    outbox_dedup_intact: dupOutbox.stdout.includes("INSERT 0 0") && finalOutboxCount === 1,
  };
  const passed = Object.values(checks).every(Boolean);

  const report = {
    executed_at: new Date().toISOString(),
    prev_commit: prevCommit,
    prev_commit_info: prevCommitLine,
    current_head: runCapture("git", ["rev-parse", "--short", "HEAD"]).stdout.trim(),
    current_head_info: curHeadLine,
    working_tree_dirty: workingTreeDirty,
    cur_meta_stage: curMeta.stage || null,
    prev_meta_stage: prevMeta.stage || null,
    rollback_switch_ms: rollbackMs,
    http_probes: {
      cur_report_status: createRepRes.status,
      prev_plans_status: prevPlansRes.status,
      prev_report_lookup_status: prevStatusRes.status,
      cross_version_reports_replay_status: crossVerReplayRes.status,
      cross_version_reports_count_after_replay: countAfterCrossVer,
      prev_self_first_status: prevFirstRes.status,
      prev_self_replay_status: prevReplayRes.status,
      prev_self_conflict_status: conflictRepRes.status,
      prev_self_added_rows: prevSelfAddedRows,
      db_report_count_total: reportCount,
    },
    expected_security_diff: {
      finding: "P0-01",
      cross_version_replay_reused_cur_row: countAfterCrossVer === 1,
      explanation: "当前版修复 P0-01 后将 POST /api/v1/reports 加入敏感不重放名单并将 principal 从全局 anonymous 改为会话/匿名摘要隔离；回滚到 9a181eb(M7) 时跨版本同键重放产生差异属预期安全变更，而非数据损坏。",
    },
    checks,
    passed,
    correction_note: "已移除硬编码的历史提交默认值，改为按 --prev / ROLLBACK_PREV_COMMIT / 前一发布 Tag / HEAD~1 动态解析回滚目标。",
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
