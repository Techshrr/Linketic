// pnpm drill:dr（AT-063）：零破坏主库灾备导出、隔离临时实例恢复与注销/删除清单重放演练
// 结果写入 artifacts/qa/m8-dr-drill.json（快照 artifacts/qa/m8-dr-snapshot.sql 不纳入 Git）
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ROOT, ensureComposeEnv, runCapture } from "./_env.mjs";

const composeEnv = ensureComposeEnv();
const pgUser = composeEnv.POSTGRES_USER || "linketic_local";
const pgPass = composeEnv.POSTGRES_PASSWORD;
const tmpName = "linketic-dr-ephemeral";
const tmpPort = 54391;
const tmpPass = crypto.randomBytes(12).toString("hex");
const outDir = path.join(ROOT, "artifacts", "qa");
fs.mkdirSync(outDir, { recursive: true });
const snapshotPath = path.join(outDir, "m8-dr-snapshot.sql");
const reportPath = path.join(outDir, "m8-dr-drill.json");

function execDocker(args, opts = {}) {
  const res = runCapture("docker", args, opts);
  if (res.status !== 0 && !opts.allowFail) {
    throw new Error(`docker ${args.join(" ")} 失败 (exit ${res.status}): ${(res.stderr || res.stdout).trim()}`);
  }
  return res;
}

function queryScalar(container, user, db, sql) {
  const res = execDocker(["exec", container, "psql", "-U", user, "-d", db, "-At", "-v", "ON_ERROR_STOP=1", "-c", sql]);
  return res.stdout.trim();
}

let tmpStarted = false;
try {
  // 清理可能残留的同名临时容器
  execDocker(["rm", "-f", tmpName], { allowFail: true });

  console.log("1/5 导出 linketic_dev 只读逻辑快照（零修改主库）...");
  const t0 = Date.now();
  const dumpRes = spawnSync(
    "docker",
    ["exec", "linketic-postgres", "pg_dump", "-U", pgUser, "-d", "linketic_dev", "--clean", "--if-exists"],
    { encoding: "utf8", maxBuffer: 128 * 1024 * 1024 },
  );
  if (dumpRes.status !== 0) {
    throw new Error(`pg_dump 失败 (exit ${dumpRes.status}): ${(dumpRes.stderr || "").slice(0, 500)}`);
  }
  fs.writeFileSync(snapshotPath, dumpRes.stdout, "utf8");
  const dumpMs = Date.now() - t0;
  const dumpBytes = Buffer.byteLength(dumpRes.stdout, "utf8");
  const rpoTimestamp = new Date().toISOString();

  // 记录主库关键基准统计
  const sourceTables = Number(queryScalar("linketic-postgres", pgUser, "linketic_dev",
    "SELECT count(*) FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' AND table_name<>'goose_db_version';"));
  const sourceGoose = queryScalar("linketic-postgres", pgUser, "linketic_dev",
    "SELECT max(version_id) FROM goose_db_version;");
  const sourcePlans = Number(queryScalar("linketic-postgres", pgUser, "linketic_dev", "SELECT count(*) FROM plan_versions;"));
  const sourceDomains = Number(queryScalar("linketic-postgres", pgUser, "linketic_dev", "SELECT count(*) FROM domains;"));
  const sourceWorkspaces = Number(queryScalar("linketic-postgres", pgUser, "linketic_dev", "SELECT count(*) FROM workspaces;"));
  const sourceUsers = Number(queryScalar("linketic-postgres", pgUser, "linketic_dev", "SELECT count(*) FROM users;"));

  console.log(`  快照大小: ${(dumpBytes / 1024).toFixed(1)} KiB | 导出耗时: ${dumpMs}ms | 表=${sourceTables} | goose=${sourceGoose}`);

  console.log("2/5 启动全新无卷隔离临时 PostgreSQL 16 容器...");
  const restoreStart = Date.now();
  execDocker([
    "run", "-d", "--rm",
    "--name", tmpName,
    "-p", `127.0.0.1:${tmpPort}:5432`,
    "-e", `POSTGRES_USER=${pgUser}`,
    "-e", `POSTGRES_PASSWORD=${tmpPass}`,
    "-e", "POSTGRES_DB=linketic_dr_verify",
    "-e", "TZ=UTC",
    "postgres:16-alpine",
  ]);
  tmpStarted = true;

  let ready = false;
  for (let i = 0; i < 40; i++) {
    const chk = execDocker(["exec", tmpName, "pg_isready", "-U", pgUser, "-d", "linketic_dr_verify"], { allowFail: true });
    if (chk.status === 0) {
      ready = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!ready) throw new Error("临时恢复容器未就绪");

  console.log("3/5 恢复快照至临时实例...");
  const restoreProc = spawnSync(
    "docker",
    ["exec", "-i", tmpName, "psql", "-U", pgUser, "-d", "linketic_dr_verify", "-v", "ON_ERROR_STOP=1"],
    { input: fs.readFileSync(snapshotPath, "utf8"), encoding: "utf8", maxBuffer: 128 * 1024 * 1024 },
  );
  if (restoreProc.status !== 0) {
    throw new Error(`恢复快照失败: ${(restoreProc.stderr || restoreProc.stdout).slice(0, 600)}`);
  }

  console.log("4/5 重放灾备后安全清单（撤销全部会话、清除模拟已注销对象密文、冻结外发/计费/DNS 积压）...");
  const replaySQL = `
    BEGIN;
    -- 1) 强制撤销恢复实例中的所有会话与员工会话，要求用户/员工重新认证
    UPDATE sessions SET revoked_at = COALESCE(revoked_at, now()) WHERE revoked_at IS NULL;
    UPDATE staff_sessions SET revoked_at = COALESCE(revoked_at, now()) WHERE revoked_at IS NULL;
    -- 2) 重放注销/阅后即焚清理：确保已消费的 burn 资源不含残留密文
    UPDATE resources SET payload = jsonb_build_object('format', COALESCE(payload->>'format','plain'), 'editable', false, 'burn', true, 'consumed', true)
      WHERE burn = true AND consumed_at IS NOT NULL AND payload ? 'cipher_b64';
    -- 3) 重放已软删/注销资源与关闭账号保护清单：已软删资源不保留活跃授权，关闭账号会话全部失效
    UPDATE access_grants SET revoked_at = COALESCE(revoked_at, now())
      WHERE revoked_at IS NULL AND resource_id IN (SELECT id FROM resources WHERE deleted_at IS NOT NULL OR state = 'deleted');
    -- 4) 恢复演练隔离：禁止恢复库向外重发邮件、域名、计费或扫描积压任务
    UPDATE outbox SET finished_at = now(), last_error_code = 'dr_drill_suppressed'
      WHERE finished_at IS NULL AND topic IN ('mail.send', 'domain.verify', 'domain.detach', 'resource.scan', 'file.scan');
    COMMIT;
  `;
  execDocker(["exec", tmpName, "psql", "-U", pgUser, "-d", "linketic_dr_verify", "-v", "ON_ERROR_STOP=1", "-c", replaySQL]);

  const rtoMs = Date.now() - restoreStart;

  console.log("5/5 校验恢复完整性与安全断言...");
  const targetTables = Number(queryScalar(tmpName, pgUser, "linketic_dr_verify",
    "SELECT count(*) FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' AND table_name<>'goose_db_version';"));
  const targetGoose = queryScalar(tmpName, pgUser, "linketic_dr_verify",
    "SELECT max(version_id) FROM goose_db_version;");
  const targetPlans = Number(queryScalar(tmpName, pgUser, "linketic_dr_verify", "SELECT count(*) FROM plan_versions;"));
  const targetDomains = Number(queryScalar(tmpName, pgUser, "linketic_dr_verify", "SELECT count(*) FROM domains;"));
  const targetWorkspaces = Number(queryScalar(tmpName, pgUser, "linketic_dr_verify", "SELECT count(*) FROM workspaces;"));
  const targetUsers = Number(queryScalar(tmpName, pgUser, "linketic_dr_verify", "SELECT count(*) FROM users;"));
  const liveSessions = Number(queryScalar(tmpName, pgUser, "linketic_dr_verify", "SELECT count(*) FROM sessions WHERE revoked_at IS NULL;"));
  const liveStaffSessions = Number(queryScalar(tmpName, pgUser, "linketic_dr_verify", "SELECT count(*) FROM staff_sessions WHERE revoked_at IS NULL;"));
  const liveDeletedGrants = Number(queryScalar(tmpName, pgUser, "linketic_dr_verify",
    "SELECT count(*) FROM access_grants WHERE revoked_at IS NULL AND resource_id IN (SELECT id FROM resources WHERE deleted_at IS NOT NULL OR state = 'deleted');"));
  const leakedBurnCipher = Number(queryScalar(tmpName, pgUser, "linketic_dr_verify",
    "SELECT count(*) FROM resources WHERE burn=true AND consumed_at IS NOT NULL AND payload ? 'cipher_b64';"));
  const pendingOutbox = Number(queryScalar(tmpName, pgUser, "linketic_dr_verify",
    "SELECT count(*) FROM outbox WHERE finished_at IS NULL AND topic IN ('mail.send','domain.verify','domain.detach','resource.scan','file.scan');"));

  const checks = {
    tables_match: sourceTables === targetTables && targetTables > 0,
    goose_version_match: sourceGoose === targetGoose && sourceGoose !== "",
    plans_match: sourcePlans === targetPlans && targetPlans > 0,
    domains_match: sourceDomains === targetDomains,
    workspaces_match: sourceWorkspaces === targetWorkspaces,
    users_match: sourceUsers === targetUsers,
    sessions_revoked: liveSessions === 0 && liveStaffSessions === 0,
    deleted_grants_revoked: liveDeletedGrants === 0,
    burn_cipher_cleared: leakedBurnCipher === 0,
    external_outbox_suppressed: pendingOutbox === 0,
  };
  const passed = Object.values(checks).every(Boolean);

  const report = {
    executed_at: new Date().toISOString(),
    scope: "local_logical_backup_and_ephemeral_postgres_restore",
    snapshot_file: path.relative(ROOT, snapshotPath),
    snapshot_bytes: dumpBytes,
    rpo_snapshot_time_utc: rpoTimestamp,
    rpo_note: "本次为逻辑快照点恢复演练，RPO 约等于快照间隔（生产需配合 PITR WAL 归档达成分钟级 RPO）",
    dump_duration_ms: dumpMs,
    rto_duration_ms: rtoMs,
    source: { tables: sourceTables, goose: sourceGoose, plans: sourcePlans, domains: sourceDomains, workspaces: sourceWorkspaces, users: sourceUsers },
    restored: { tables: targetTables, goose: targetGoose, plans: targetPlans, domains: targetDomains, workspaces: targetWorkspaces, users: targetUsers, live_sessions: liveSessions, leaked_burn_cipher: leakedBurnCipher, pending_external_outbox: pendingOutbox },
    checks,
    passed,
  };
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(`DR 演练结果: ${passed ? "PASS" : "FAIL"} | RTO=${rtoMs}ms | 报告 -> ${path.relative(ROOT, reportPath)}`);
  if (!passed) {
    console.error("失败项:", JSON.stringify(checks));
    process.exit(1);
  }
} finally {
  if (tmpStarted) {
    execDocker(["stop", tmpName], { allowFail: true });
  }
}
