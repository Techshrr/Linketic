// pnpm bench:perf（AT-064）：edge-router 本机开发环境基准压测
// 预置 10,000 条合成短链，分档测试热缓存 / 混合冷热 / 受保护资源 / 限次确认页 / 统计停机不阻塞
// 输出真实 QPS、p50/p95/p99、5xx 与 RSS 至 artifacts/qa/m8-perf-bench.json（不虚构生产指标）
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ROOT, buildChildEnv, ensureComposeEnv, getLocalDatabaseDSNs, runCapture } from "./_env.mjs";

const composeEnv = ensureComposeEnv();
const dsns = getLocalDatabaseDSNs();
const pgUser = composeEnv.POSTGRES_USER || "linketic_local";
const edgePort = 18181;
const edgeBase = `http://127.0.0.1:${edgePort}`;
const runTag = crypto.randomBytes(3).toString("hex");
const wsID = "00000000-0000-4000-8000-000000008001";
const userID = "00000000-0000-4000-8000-000000008002";
const domID = "00000000-0000-4000-8000-000000008003";
const planFreeID = "00000000-0000-4000-8000-000000000051";
const totalLinks = 10000;
const hotCount = 200;

const outDir = path.join(ROOT, "artifacts", "qa");
fs.mkdirSync(outDir, { recursive: true });
const reportPath = path.join(outDir, "m8-perf-bench.json");

function execPg(sql) {
  const res = runCapture("docker", [
    "exec", "-i", "linketic-postgres", "psql", "-U", pgUser, "-d", "linketic_test", "-v", "ON_ERROR_STOP=1", "-At",
  ], {
    // 下面使用 spawnSync 以支持大 SQL input
  });
  void res;
}

const { spawnSync } = await import("node:child_process");
function pgSql(sql) {
  const res = spawnSync(
    "docker",
    ["exec", "-i", "linketic-postgres", "psql", "-U", pgUser, "-d", "linketic_test", "-v", "ON_ERROR_STOP=1", "-At"],
    { input: sql, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (res.status !== 0) {
    throw new Error(`SQL 失败: ${(res.stderr || res.stdout).slice(0, 600)}`);
  }
  return res.stdout.trim();
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[idx].toFixed(2));
}

function getProcessRSSMB(pid) {
  if (!pid) return null;
  try {
    if (process.platform === "win32") {
      const res = runCapture("powershell", ["-NoProfile", "-Command", `(Get-Process -Id ${pid}).WorkingSet64`]);
      const bytes = Number(res.stdout.trim());
      return Number.isFinite(bytes) && bytes > 0 ? Number((bytes / (1024 * 1024)).toFixed(2)) : null;
    }
    const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
    const m = status.match(/VmRSS:\s+(\d+)\s+kB/);
    return m ? Number((Number(m[1]) / 1024).toFixed(2)) : null;
  } catch {
    return null;
  }
}

async function runLoad(name, { concurrency, durationMs, pickPath, expectStatus }) {
  const latencies = [];
  let ok = 0;
  let err5xx = 0;
  let other = 0;
  const start = Date.now();
  const deadline = start + durationMs;
  let counter = 0;

  async function worker() {
    while (Date.now() < deadline) {
      const i = counter++;
      const urlPath = pickPath(i);
      const t0 = performance.now();
      try {
        const res = await fetch(`${edgeBase}${urlPath}`, {
          redirect: "manual",
          headers: { Host: `perf-${runTag}.test` },
          signal: AbortSignal.timeout(5000),
        });
        const dt = performance.now() - t0;
        latencies.push(dt);
        if (res.status >= 500) {
          err5xx++;
        } else if (expectStatus.includes(res.status)) {
          ok++;
        } else {
          other++;
        }
        await res.arrayBuffer();
      } catch {
        err5xx++;
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const elapsedSec = (Date.now() - start) / 1000;
  const total = ok + err5xx + other;
  latencies.sort((a, b) => a - b);
  return {
    name,
    concurrency,
    duration_ms: Math.round(elapsedSec * 1000),
    total_requests: total,
    ok_requests: ok,
    other_status: other,
    err_5xx: err5xx,
    err_5xx_ratio: total > 0 ? Number((err5xx / total).toFixed(4)) : 0,
    qps: Number((total / Math.max(elapsedSec, 0.001)).toFixed(1)),
    p50_ms: percentile(latencies, 50),
    p95_ms: percentile(latencies, 95),
    p99_ms: percentile(latencies, 99),
  };
}

let edgeChild = null;
async function cleanup() {
  if (edgeChild && edgeChild.exitCode === null) {
    try {
      if (process.platform === "win32" && edgeChild.pid) {
        runCapture("taskkill", ["/pid", String(edgeChild.pid), "/T", "/F"]);
      } else {
        edgeChild.kill("SIGTERM");
      }
    } catch {
      // 忽略
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  try {
    pgSql(`
      DELETE FROM access_claims WHERE resource_id IN (SELECT id FROM resources WHERE workspace_id='${wsID}');
      DELETE FROM access_grants WHERE resource_id IN (SELECT id FROM resources WHERE workspace_id='${wsID}');
      DELETE FROM addresses WHERE workspace_id='${wsID}';
      DELETE FROM resources WHERE workspace_id='${wsID}';
      DELETE FROM domains WHERE id='${domID}';
      DELETE FROM members WHERE workspace_id='${wsID}';
      DELETE FROM workspaces WHERE id='${wsID}';
      DELETE FROM users WHERE id='${userID}';
    `);
  } catch {
    // 尽力清理
  }
}

try {
  console.log(`1/4 在 linketic_test 预置 ${totalLinks} 条合成短链...`);
  const seedSql = `
    BEGIN;
    INSERT INTO users(id, display_name, state) VALUES ('${userID}', 'Perf User', 'active') ON CONFLICT (id) DO NOTHING;
    INSERT INTO workspaces(id, name, slug, plan_id, region) VALUES ('${wsID}', 'Perf Bench', 'perf-bench-${runTag}', '${planFreeID}', 'global') ON CONFLICT (id) DO NOTHING;
    INSERT INTO members(workspace_id, user_id, role) VALUES ('${wsID}', '${userID}', 'owner') ON CONFLICT DO NOTHING;
    INSERT INTO domains(id, workspace_id, hostname, purpose, region, provider, state, verified_at)
      VALUES ('${domID}', '${wsID}', 'perf-${runTag}.test', 'short', 'global', 'cloudflare', 'active', now()) ON CONFLICT (id) DO NOTHING;

    INSERT INTO resources(id, workspace_id, created_by, kind, title, target_url, state, review)
    SELECT
      uuid_in(md5('perf-res-${runTag}-' || g)::cstring),
      '${wsID}',
      '${userID}',
      'url',
      'Perf Link ' || g,
      'https://example.org/p/' || g,
      'active',
      'approved'
    FROM generate_series(1, ${totalLinks}) AS g;

    INSERT INTO addresses(id, workspace_id, resource_id, domain_id, slug, status)
    SELECT
      uuid_in(md5('perf-addr-${runTag}-' || g)::cstring),
      '${wsID}',
      uuid_in(md5('perf-res-${runTag}-' || g)::cstring),
      '${domID}',
      'p' || g,
      'primary'
    FROM generate_series(1, ${totalLinks}) AS g;

    -- 受保护资源（带访问密码哈希占位）
    INSERT INTO resources(id, workspace_id, created_by, kind, title, target_url, access_hash, state, review)
    VALUES ('00000000-0000-4000-8000-000000008091', '${wsID}', '${userID}', 'url', 'Secret Title', 'https://example.org/secret', '$argon2id$v=19$m=65536,t=3,p=2$c2FsdHNhbHRzYWx0c2FsdA$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaGhhc2g', 'active', 'approved');
    INSERT INTO addresses(id, workspace_id, resource_id, domain_id, slug, status)
    VALUES ('00000000-0000-4000-8000-000000008092', '${wsID}', '00000000-0000-4000-8000-000000008091', '${domID}', 'protected-link', 'primary');

    -- 严限次资源
    INSERT INTO resources(id, workspace_id, created_by, kind, title, target_url, max_clicks, state, review)
    VALUES ('00000000-0000-4000-8000-000000008093', '${wsID}', '${userID}', 'url', 'Limited Link', 'https://example.org/limited', 50, 'active', 'approved');
    INSERT INTO addresses(id, workspace_id, resource_id, domain_id, slug, status)
    VALUES ('00000000-0000-4000-8000-000000008094', '${wsID}', '00000000-0000-4000-8000-000000008093', '${domID}', 'limited-link', 'primary');
    COMMIT;
  `;
  pgSql(seedSql);
  const actualCount = Number(pgSql(`SELECT count(*) FROM addresses WHERE workspace_id='${wsID}';`));
  console.log(`  已预置地址总数: ${actualCount} (含 ${totalLinks} 条普通短链 + 2 条专项资源)`);

  console.log("2/4 启动 edge-router（连接 linketic_test，禁用统计库模拟降级不阻塞）...");
  const edgeBin = path.join(ROOT, "dist", "bin", "edge-router.exe");
  edgeChild = spawn(edgeBin, [], {
    cwd: ROOT,
    env: buildChildEnv({
      APP_ENV: "test",
      REGION: "global",
      EDGE_ROUTER_ADDR: `127.0.0.1:${edgePort}`,
      POSTGRES_DSN: dsns.test,
      REDIS_URL: "redis://127.0.0.1:63799/14",
      SHORT_HOST: `perf-${runTag}.test`,
      FILE_HOST: "f.content.test",
      CLICKHOUSE_HTTP_URL: "",
      SESSION_SECRET: crypto.randomBytes(32).toString("base64url"),
      FIELD_ENCRYPTION_KEY: crypto.randomBytes(32).toString("base64"),
      ANALYTICS_DAILY_KEY: crypto.randomBytes(32).toString("base64url"),
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });

  let ready = false;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${edgeBase}/readyz`, { signal: AbortSignal.timeout(1000) });
      if (r.ok) {
        ready = true;
        break;
      }
    } catch {
      // 等待
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!ready) throw new Error("edge-router 启动超时");

  // 预热热点短链 L1/L2 缓存
  for (let i = 1; i <= hotCount; i++) {
    const r = await fetch(`${edgeBase}/p${i}`, { redirect: "manual", headers: { Host: `perf-${runTag}.test` } });
    await r.arrayBuffer();
  }

  console.log("3/4 执行分档压测...");
  const results = [];
  for (const conc of [10, 30, 60, 100]) {
    const res = await runLoad(`hot_cache_c${conc}`, {
      concurrency: conc,
      durationMs: 2500,
      pickPath: (i) => `/p${(i % hotCount) + 1}`,
      expectStatus: [302],
    });
    results.push(res);
    console.log(`  [${res.name}] QPS=${res.qps} p50=${res.p50_ms}ms p95=${res.p95_ms}ms p99=${res.p99_ms}ms 5xx=${res.err_5xx}`);
    if (res.err_5xx_ratio > 0.01) {
      console.log("  触发 5xx > 1% 自动停止后续加压档位。");
      break;
    }
  }

  const mixRes = await runLoad("mixed_90_hot_10_cold_c30", {
    concurrency: 30,
    durationMs: 2500,
    pickPath: (i) => (i % 10 === 0 ? `/p${hotCount + 1 + (i % (totalLinks - hotCount))}` : `/p${(i % hotCount) + 1}`),
    expectStatus: [302],
  });
  results.push(mixRes);
  console.log(`  [${mixRes.name}] QPS=${mixRes.qps} p50=${mixRes.p50_ms}ms p95=${mixRes.p95_ms}ms p99=${mixRes.p99_ms}ms 5xx=${mixRes.err_5xx}`);

  const protRes = await runLoad("protected_password_403_c20", {
    concurrency: 20,
    durationMs: 2000,
    pickPath: () => "/protected-link",
    expectStatus: [403],
  });
  results.push(protRes);
  console.log(`  [${protRes.name}] QPS=${protRes.qps} p50=${protRes.p50_ms}ms p95=${protRes.p95_ms}ms p99=${protRes.p99_ms}ms 5xx=${protRes.err_5xx}`);

  const limRes = await runLoad("limited_confirm_page_c20", {
    concurrency: 20,
    durationMs: 2000,
    pickPath: () => "/limited-link",
    expectStatus: [200],
  });
  results.push(limRes);
  console.log(`  [${limRes.name}] QPS=${limRes.qps} p50=${limRes.p50_ms}ms p95=${limRes.p95_ms}ms p99=${limRes.p99_ms}ms 5xx=${limRes.err_5xx}`);

  const rssMB = getProcessRSSMB(edgeChild.pid);
  const cpus = os.cpus();
  const report = {
    executed_at: new Date().toISOString(),
    environment_disclaimer: "本数据为 Windows 本机开发机实测基准（含回环网络与同机 Docker Postgres/Redis），不等价于独立 2C4G Linux 生产环境目标值。",
    hardware: {
      platform: `${os.platform()} ${os.release()} ${os.arch()}`,
      cpu_model: cpus[0]?.model || "unknown",
      cpu_cores: cpus.length,
      total_memory_gb: Number((os.totalmem() / (1024 ** 3)).toFixed(2)),
    },
    dataset: {
      seeded_normal_links: totalLinks,
      seeded_total_addresses: actualCount,
      hot_set_size: hotCount,
      analytics_clickhouse_enabled: false,
    },
    edge_router_rss_mb: rssMB,
    scenarios: results,
    passed: results.every((r) => r.err_5xx_ratio <= 0.01 && r.ok_requests > 0),
  };

  console.log("4/4 写入报告并清理合成压测数据...");
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(`基准压测结果: ${report.passed ? "PASS" : "FAIL"} | RSS=${rssMB ?? "n/a"} MB | 报告 -> ${path.relative(ROOT, reportPath)}`);
  if (!report.passed) {
    process.exit(1);
  }
} finally {
  await cleanup();
}
void execPg;
