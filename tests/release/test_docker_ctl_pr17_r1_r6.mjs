#!/usr/bin/env node
/**
 * Linketic PR #17（5b39bcb）补修项 R1 / R2 / R3 / R4 / R6 TDD 回归测试
 *
 * 覆盖范围：
 * - R1 (P1): verify_backup_artifact purpose=upgrade fail-closed、external/builtin 同名异主机/同主机异端口拦截、
 *            --allow-source / ALLOW_BACKUP_SOURCE（含 IPv6 与大小写无关）、ALLOW_BACKUP_SOURCE_MISMATCH=YES、
 *            强约束 mode/database/file/sha256、离线 verify-backup --standalone
 * - R2 (P1): check_rollback_compatibility 有方向 Schema 兼容性（0->10、9->10 拒并提示 upgrade；
 *            10->10、10->9 放行；11->10、12->9 拒并提示人工恢复；拒场景 .env 原样未改且零容器重建）
 * - R3 (P2): restart 绝不持久化新网关模式（即使 ALLOW_GATEWAY_MODE_SWITCH=YES 也拒绝）、模式一致仅重启指定服务、
 *            up/apply-domain 先 0600 备份 .env 再写入、up 切换强制重建 gateway、config/up 失败自动还原 .env
 * - R4 (P2): 保留全部真实冲突保护 + 窄范围旧版 TLS 自动对齐（up/apply-domain/upgrade/rollback 备份写入与失败还原；
 *            check 只读警告不改 .env；restart 拒绝不改 .env；含初次启动路径）
 * - R6 (P2): check-empty-db 子命令（3 路线派生、环境变量透传 COMPOSE_PROJECT_NAME 不向 dc_args 塞 -p、
 *            空库通过/非空拒绝报数量/查询失败或非整数拒绝/外接库拒绝打印 SQL 指引）与 restore --require-empty
 *
 * 安全红线：
 * - 仅使用随机命名隔离临时容器/网络/目录并在 after 强制清理
 * - 严禁触碰任何已有容器、卷或网络；严禁 curl -k / --insecure；全程断言零密码泄漏
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..", "..");
const CTL_PATH = path.join(ROOT, "ops", "docker", "base", "docker-ctl.sh");
const BASE_COMPOSE_PATH = path.join(ROOT, "ops", "docker", "base", "docker-compose.base.yml");
const GW_COMPOSE_PATH = path.join(ROOT, "ops", "docker", "base", "docker-compose.gateway.yml");

const PG_IMAGE = "postgres:16-alpine";
const IMG_121 = "linketic/linketic:1.2.1";
const IMG_123 = "linketic/linketic:1.2.3";
const IMG_124 = "linketic/linketic:1.2.4";

function findBash() {
  const candidates = [
    process.env.BASH_PATH,
    "D:\\Git\\bin\\bash.exe",
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return "bash";
}
const BASH = findBash();

function toPosixPath(p) {
  const abs = path.resolve(p);
  const m = abs.match(/^([A-Za-z]):\\(.*)$/);
  if (m) return `/${m[1].toLowerCase()}/${m[2].replace(/\\/g, "/")}`;
  return abs.replace(/\\/g, "/");
}

function writeLF(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content.replace(/\r\n/g, "\n"), "utf8");
}

function deriveRouteCtl(routeComposeName) {
  const raw = fs.readFileSync(CTL_PATH, "utf8").replace(/\r\n/g, "\n");
  return raw.replace(
    'COMPOSE_FILE="${COMPOSE_FILE:-${SCRIPT_DIR}/docker-compose.yml}"',
    `COMPOSE_FILE="\${COMPOSE_FILE:-\${SCRIPT_DIR}/${routeComposeName}}"`,
  );
}

function buildSourceableCtl(ctlContent) {
  const marker = 'ACTION="${1:-help}"';
  const idx = ctlContent.indexOf(marker);
  if (idx < 0) throw new Error("未找到 docker-ctl.sh 的 ACTION 分发锚点");
  return ctlContent.slice(0, idx);
}

function makeExecScript(filePath, content) {
  writeLF(filePath, content);
  try {
    fs.chmodSync(filePath, 0o755);
  } catch {
    // Windows 下忽略 chmod
  }
}

function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function hasDockerImage(img) {
  return spawnSync("docker", ["image", "inspect", img], { stdio: "ignore" }).status === 0;
}

function runBash(script, env = {}, timeoutMs = 60000, unsetKeys = []) {
  const mergedEnv = { ...process.env, ...env };
  for (const k of unsetKeys) delete mergedEnv[k];
  const res = spawnSync(BASH, ["-c", script], {
    encoding: "utf8",
    timeout: timeoutMs,
    env: mergedEnv,
  });
  return {
    status: res.status,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
    signal: res.signal,
    error: res.error,
    combined: `${res.stdout || ""}\n${res.stderr || ""}`,
  };
}

function runBashAsync(script, env = {}, timeoutMs = 60000, unsetKeys = []) {
  const mergedEnv = { ...process.env, ...env };
  for (const k of unsetKeys) delete mergedEnv[k];
  return new Promise((resolve) => {
    const child = spawn(BASH, ["-c", script], {
      env: mergedEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        child.kill("SIGKILL");
        resolve({ status: null, stdout, stderr, combined: `${stdout}\n${stderr}`, timedOut: true });
      }
    }, timeoutMs);
    child.stdout.on("data", (c) => {
      stdout += c.toString("utf8");
    });
    child.stderr.on("data", (c) => {
      stderr += c.toString("utf8");
    });
    child.on("close", (code, signal) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve({ status: code, signal, stdout, stderr, combined: `${stdout}\n${stderr}` });
      }
    });
    child.on("error", (err) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve({ status: -1, error: err, stdout, stderr, combined: `${stdout}\n${stderr}` });
      }
    });
  });
}

function listenServer(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server) return resolve();
    server.close(() => resolve());
  });
}

function generateMultiSanCert(tmpDir, hosts) {
  const dir = fs.mkdtempSync(path.join(tmpDir, "tls-"));
  const d = path.resolve(dir).replace(/\\/g, "/");
  const sanLine = hosts.map((h) => `DNS:${h}`).join(",");
  writeLF(
    path.join(dir, "ext.cnf"),
    [
      "basicConstraints=CA:FALSE",
      "keyUsage=digitalSignature,keyEncipherment",
      "extendedKeyUsage=serverAuth",
      `subjectAltName=${sanLine}`,
    ].join("\n") + "\n",
  );
  const res = runBash(
    [
      "set -euo pipefail",
      "export MSYS_NO_PATHCONV=1",
      `openssl genrsa -out "${d}/ca.key" 2048`,
      `openssl req -x509 -new -nodes -key "${d}/ca.key" -sha256 -days 2 -subj "/CN=LinketicR1R6TestCA" -out "${d}/ca.crt"`,
      `openssl genrsa -out "${d}/srv.key" 2048`,
      `openssl req -new -key "${d}/srv.key" -subj "/CN=${hosts[0]}" -out "${d}/srv.csr"`,
      `openssl x509 -req -in "${d}/srv.csr" -CA "${d}/ca.crt" -CAkey "${d}/ca.key" -CAcreateserial -out "${d}/srv.crt" -days 2 -sha256 -extfile "${d}/ext.cnf"`,
    ].join(" && "),
  );
  if (res.status !== 0) {
    throw new Error(`生成测试 TLS 证书失败: ${res.combined}`);
  }
  return {
    caCrt: path.join(dir, "ca.crt"),
    srvKey: path.join(dir, "srv.key"),
    srvCrt: path.join(dir, "srv.crt"),
  };
}

function psqlExec(containerName, user, db, sql) {
  return execFileSync(
    "docker",
    ["exec", containerName, "psql", "-U", user, "-d", db, "-v", "ON_ERROR_STOP=1", "-t", "-A", "-c", sql],
    { encoding: "utf8" },
  ).trim();
}

function waitPgReady(containerName, user, db) {
  let okStreak = 0;
  for (let i = 0; i < 80; i++) {
    const r = spawnSync(
      "docker",
      ["exec", containerName, "psql", "-U", user, "-d", db, "-v", "ON_ERROR_STOP=1", "-t", "-A", "-c", "SELECT 1"],
      { encoding: "utf8", stdio: "pipe" },
    );
    if (r.status === 0 && (r.stdout || "").trim() === "1") {
      okStreak += 1;
      if (okStreak >= 2) return;
    } else {
      okStreak = 0;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  }
  throw new Error(`隔离 PG 容器 ${containerName} 未就绪`);
}

let tmpRoot = "";
let randId = "";
let pgNet = "";
let pgBuiltinName = "";
let realDockerPosix = "";
let validDumpBytes = null;

const secMain = `LK_PR17_MAIN_${crypto.randomBytes(10).toString("hex")}`;
const secMig = `LK_PR17_MIG_${crypto.randomBytes(10).toString("hex")}`;
const allSecrets = [secMain, secMig];

function assertNoSecretLeak(text, label) {
  for (const s of allSecrets) {
    assert.ok(!text.includes(s), `${label} 泄漏了测试密码哨兵！`);
  }
}

function makePgDockerMock(dir, targetContainerName, { logFile = "", extraBefore = "" } = {}) {
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const logStmt = logFile
    ? `echo "COMPOSE|PROJ=\${COMPOSE_PROJECT_NAME:-}|ARGS=$*" >> "${toPosixPath(logFile)}"`
    : "";
  makeExecScript(
    path.join(binDir, "docker"),
    `#!/usr/bin/env bash
${extraBefore}
if [[ "$1" == "compose" ]]; then
  ${logStmt}
  shift
  while [[ "$1" == "-f" || "$1" == "--env-file" ]]; do shift 2; done
  if [[ "$1" == "ps" && "$2" == "--status" && "$3" == "running" && "$4" == "--services" ]]; then
    echo "postgres"
    exit 0
  fi
  if [[ "$1" == "ps" && "$*" == *"gateway"* ]]; then
    exit 0
  fi
  if [[ "$1" == "ps" && "$*" == *"init"* ]]; then
    echo "cid-init"
    exit 0
  fi
  if [[ "$1" == "wait" && "$2" == "init" ]]; then
    exit 0
  fi
  if [[ "$1" == "config" ]]; then
    exit 0
  fi
  if [[ "$1" == "exec" ]]; then
    shift
    flags=()
    while [[ "$1" == -* ]]; do
      if [[ "$1" == "-T" ]]; then
        flags+=("-i")
      else
        flags+=("$1")
      fi
      shift
    done
    svc="$1"; shift
    if [[ "$svc" == "postgres" ]]; then
      exec "${realDockerPosix}" exec "\${flags[@]}" "${targetContainerName}" "$@"
    fi
  fi
  exit 0
fi
exec "${realDockerPosix}" "$@"
`,
  );
  return binDir;
}

function setupLinuxDir(parentDir, name = "linux") {
  const dir = path.join(parentDir, name);
  fs.mkdirSync(dir, { recursive: true });
  writeLF(
    path.join(dir, "docker-compose.yml"),
    fs.readFileSync(BASE_COMPOSE_PATH, "utf8").replace(/\r\n/g, "\n").replaceAll("__VERSION__", "1.2.3"),
  );
  writeLF(path.join(dir, "docker-compose.gateway.yml"), fs.readFileSync(GW_COMPOSE_PATH, "utf8"));
  const ctl = path.join(dir, "docker-ctl.sh");
  makeExecScript(ctl, deriveRouteCtl("docker-compose.yml"));
  return { dir, ctl, envFile: path.join(dir, ".env") };
}

function makeEnvContent({
  image = IMG_123,
  gatewayMode = "internal",
  projectName = "lk_pr17_proj",
  pgDb = "lk_pr17_db",
  pgDsn = `postgres://lk_u:${secMain}@postgres:5432/${pgDb}?sslmode=disable`,
  pgMigDsn = "",
  omitPgDsn = false,
  omitGatewayMode = false,
  httpsPort = "443",
  httpPort = "18088",
  appOrigin = "https://app.pr17.test",
  shortHost = "s.pr17.test",
} = {}) {
  const lines = [
    `COMPOSE_PROJECT_NAME=${projectName}`,
    `LINKETIC_IMAGE=${image}`,
    `GATEWAY_HTTP_PORT=${httpPort}`,
    `GATEWAY_HTTPS_PORT=${httpsPort}`,
    `WEB_ORIGIN=https://www.pr17.test`,
    `APP_ORIGIN=${appOrigin}`,
    `STAFF_ORIGIN=https://admin.pr17.test`,
    `SHORT_HOST=${shortHost}`,
    `FILE_HOST=f.pr17.test`,
    `SESSION_SECRET=0123456789abcdef0123456789abcdef`,
    `FIELD_ENCRYPTION_KEY=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef`,
    `ANALYTICS_DAILY_KEY=0123456789abcdef0123456789abcdef`,
    `COMPOSE_PROFILES=builtin-postgres`,
    `POSTGRES_USER=lk_u`,
    `POSTGRES_DB=${pgDb}`,
    `POSTGRES_PASSWORD=${secMain}`,
    `REDIS_PASSWORD=rdpass`,
    `REDIS_URL=redis://:rdpass@redis:6379/0`,
    `CLICKHOUSE_PASSWORD=chpass`,
    `CLICKHOUSE_DSN=http://linketic:chpass@clickhouse:8123/linketic_analytics`,
    `MINIO_ROOT_USER=lk_s3`,
    `MINIO_ROOT_PASSWORD=mnpass`,
    `S3_ENDPOINT=http://minio:9000`,
    `S3_PUBLIC_HOST=s3.pr17.test`,
    `S3_PUBLIC_ENDPOINT=https://s3.pr17.test`,
  ];
  if (!omitGatewayMode) lines.push(`GATEWAY_MODE=${gatewayMode}`);
  if (!omitPgDsn && pgDsn) lines.push(`POSTGRES_DSN=${pgDsn}`);
  if (pgMigDsn) lines.push(`POSTGRES_MIGRATE_DSN=${pgMigDsn}`);
  return lines.join("\n") + "\n";
}

function makeBackupFixture(dir, baseName, metaObj) {
  fs.mkdirSync(dir, { recursive: true });
  const dumpPath = path.join(dir, `${baseName}.dump`);
  const metaPath = path.join(dir, `${baseName}.meta.json`);
  fs.writeFileSync(dumpPath, validDumpBytes);
  const sha = sha256File(dumpPath);
  const finalMeta = {
    mode: "external",
    source_host: "db-a.internal",
    source_port: "5432",
    database: "appdb",
    app_version: "1.2.3",
    image: IMG_123,
    created_at: "20261227T210000Z",
    sha256: sha,
    file: `${baseName}.dump`,
    ...metaObj,
  };
  writeLF(metaPath, JSON.stringify(finalMeta) + "\n");
  return { dumpPath, metaPath, sha, meta: finalMeta };
}

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lk-pr17-r1r6-"));
  randId = crypto.randomBytes(4).toString("hex");
  realDockerPosix = runBash("command -v docker").stdout.trim();

  assert.ok(hasDockerImage(PG_IMAGE), `缺少镜像 ${PG_IMAGE}`);
  pgNet = `lk-pr17-net-${randId}`;
  pgBuiltinName = `lk-pr17-pg-${randId}`;

  execFileSync("docker", ["network", "create", pgNet], { stdio: "pipe" });
  execFileSync(
    "docker",
    [
      "run", "-d", "--name", pgBuiltinName, "--network", pgNet, "--network-alias", "postgres",
      "-e", "POSTGRES_USER=lk_u", "-e", `POSTGRES_PASSWORD=${secMain}`, "-e", "POSTGRES_DB=lk_src_seed",
      PG_IMAGE,
    ],
    { stdio: "pipe" },
  );
  waitPgReady(pgBuiltinName, "lk_u", "lk_src_seed");

  // 源库（用于生成真实 pg_dump -Fc 归档）
  psqlExec(pgBuiltinName, "lk_u", "lk_src_seed", "CREATE TABLE seed_marker (val text PRIMARY KEY); INSERT INTO seed_marker VALUES ('SEED_OK');");
  validDumpBytes = execFileSync("docker", ["exec", pgBuiltinName, "pg_dump", "-U", "lk_u", "-d", "lk_src_seed", "-Fc"]);

  // R2 schema 演练库
  psqlExec(pgBuiltinName, "lk_u", "lk_src_seed", "CREATE DATABASE lk_r2_schema;");
  psqlExec(
    pgBuiltinName,
    "lk_u",
    "lk_r2_schema",
    "CREATE TABLE goose_db_version (id serial PRIMARY KEY, version_id bigint NOT NULL, is_applied boolean NOT NULL, tstamp timestamp DEFAULT now());",
  );

  // R1 / R6 还原与空库核验库
  psqlExec(pgBuiltinName, "lk_u", "lk_src_seed", "CREATE DATABASE lk_r6_empty;");
  psqlExec(pgBuiltinName, "lk_u", "lk_src_seed", "CREATE DATABASE lk_r6_nonempty;");
  psqlExec(
    pgBuiltinName,
    "lk_u",
    "lk_r6_nonempty",
    "CREATE TABLE existing_one (id int PRIMARY KEY); CREATE TABLE existing_two (id int PRIMARY KEY); INSERT INTO existing_one VALUES (42);",
  );
  psqlExec(pgBuiltinName, "lk_u", "lk_src_seed", "CREATE DATABASE lk_r1_restore;");
});

after(() => {
  if (pgBuiltinName) spawnSync("docker", ["rm", "-f", pgBuiltinName], { stdio: "ignore" });
  if (pgNet) spawnSync("docker", ["network", "rm", pgNet], { stdio: "ignore" });
  if (tmpRoot) {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // 忽略 Windows 临时目录清理占用
    }
  }
});

// ============================================================================
// 00. 纯 LF、安全红线与帮助文档检查
// ============================================================================
test("00. docker-ctl.sh 纯 LF、零 curl -k 且 help 包含 R1/R6 新参数与子命令", () => {
  const raw = fs.readFileSync(CTL_PATH, "utf8");
  assert.equal(raw.includes("\r\n"), false, "docker-ctl.sh 必须严格纯 LF");
  const active = raw
    .split("\n")
    .filter((l) => !/^\s*#/.test(l))
    .join("\n");
  assert.doesNotMatch(active, /\bcurl\b[^\n]*(\s-k\b|--insecure\b)/, "严禁使用 curl -k / --insecure");

  const rHelp = runBash(`"${toPosixPath(CTL_PATH)}" help`);
  assert.equal(rHelp.status, 0, `help 执行失败: ${rHelp.combined}`);
  assert.match(rHelp.stdout, /--allow-source/, "help 必须包含 --allow-source");
  assert.match(rHelp.stdout, /ALLOW_BACKUP_SOURCE=/, "help 必须包含 ALLOW_BACKUP_SOURCE");
  assert.match(rHelp.stdout, /ALLOW_BACKUP_SOURCE_MISMATCH=YES/, "help 必须包含 ALLOW_BACKUP_SOURCE_MISMATCH=YES");
  assert.match(rHelp.stdout, /check-empty-db/, "help 必须包含 check-empty-db");
  assert.match(rHelp.stdout, /--require-empty/, "help 必须包含 --require-empty");
});

// ============================================================================
// R1 · P1 · 外接同名库升级备份来源强校验与目标解析 fail-closed
// ============================================================================
test("R1.1. upgrade --external-backup 目标解析 fail-closed（缺 DSN / 坏 DSN / 主迁 DSN 冲突 / builtin 与 POSTGRES_DB 不一致）", () => {
  const caseDir = fs.mkdtempSync(path.join(tmpRoot, "r1-failclosed-"));
  const { ctl, envFile } = setupLinuxDir(caseDir);
  const bkp = makeBackupFixture(path.join(caseDir, "bkp"), "ext-a", {
    mode: "external",
    source_host: "db-a.internal",
    source_port: "5432",
    database: "appdb",
  });
  const bkpBuiltinSameDb = makeBackupFixture(path.join(caseDir, "bkp-bi"), "bi-a", {
    mode: "builtin",
    source_host: "postgres",
    source_port: "5432",
    database: "appdb",
  });
  const callLog = path.join(caseDir, "calls.log");
  const mockBin = makePgDockerMock(caseDir, pgBuiltinName, { logFile: callLog });

  const cases = [
    {
      label: "缺失 POSTGRES_DSN 与 POSTGRES_MIGRATE_DSN（即使有 POSTGRES_DB 且匹配 builtin 清单）",
      envText: makeEnvContent({ pgDb: "appdb", omitPgDsn: true }),
      dumpPath: bkpBuiltinSameDb.dumpPath,
    },
    {
      label: "损坏的 POSTGRES_DSN",
      envText: makeEnvContent({ pgDb: "appdb", pgDsn: `not-a-dsn-at-all-${secMain}` }),
      dumpPath: bkp.dumpPath,
    },
    {
      label: "POSTGRES_DSN 与 POSTGRES_MIGRATE_DSN 冲突",
      envText: makeEnvContent({
        pgDb: "appdb",
        pgDsn: `postgres://u1:${secMain}@db-a.internal:5432/appdb?sslmode=disable`,
        pgMigDsn: `postgres://u2:${secMig}@db-b.internal:5432/appdb?sslmode=disable`,
      }),
      dumpPath: bkp.dumpPath,
    },
    {
      label: "builtin 主机但 DSN 库名与 POSTGRES_DB 不一致",
      envText: makeEnvContent({
        pgDb: "appdb_expected",
        pgDsn: `postgres://lk_u:${secMain}@postgres:5432/appdb?sslmode=disable`,
      }),
      dumpPath: bkpBuiltinSameDb.dumpPath,
    },
  ];

  for (const c of cases) {
    if (fs.existsSync(callLog)) fs.unlinkSync(callLog);
    writeLF(envFile, c.envText);
    const beforeEnv = fs.readFileSync(envFile, "utf8");
    const r = runBash(
      `export PATH="${toPosixPath(mockBin)}:$PATH"; "${toPosixPath(ctl)}" upgrade "${IMG_124}" --external-backup "${toPosixPath(c.dumpPath)}"`,
      { ENV_FILE: toPosixPath(envFile) },
    );
    assert.notEqual(r.status, 0, `[${c.label}] upgrade 必须 fail-closed 拒绝`);
    assert.equal(fs.readFileSync(envFile, "utf8"), beforeEnv, `[${c.label}] 拒绝后不得改写 .env`);
    const calls = fs.existsSync(callLog) ? fs.readFileSync(callLog, "utf8") : "";
    assert.doesNotMatch(calls, /ARGS=.* up /, `[${c.label}] 拒绝前严禁启动 init 或任何容器`);
    assertNoSecretLeak(r.combined, `R1.1 ${c.label}`);
  }
});

test("R1.2. external/builtin 同名异主机与同主机异端口拦截、--allow-source/ALLOW_BACKUP_SOURCE（含 IPv6/大小写）、ALLOW_BACKUP_SOURCE_MISMATCH=YES 与强字段约束", async () => {
  const caseDir = fs.mkdtempSync(path.join(tmpRoot, "r1-source-"));
  const { ctl, envFile } = setupLinuxDir(caseDir);
  const callLog = path.join(caseDir, "calls.log");

  // 准备一个轻量 HTTP 探针服务端，使合法 upgrade 用例可以完整跑通到 exit 0
  const tlsHost = "app.pr17.test";
  const certs = generateMultiSanCert(caseDir, [tlsHost, "s.pr17.test"]);
  const srv = https.createServer(
    { key: fs.readFileSync(certs.srvKey), cert: fs.readFileSync(certs.srvCrt) },
    (req, res) => {
      if (req.url === "/_gw/healthz") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("ok");
        return;
      }
      if (req.url === "/api/v1/meta") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ version: "1.2.4", deploy_mode: "docker" }));
        return;
      }
      res.writeHead(404);
      res.end();
    },
  );
  const httpsPort = await listenServer(srv);

  try {
    const mockBin = makePgDockerMock(caseDir, pgBuiltinName, {
      logFile: callLog,
      extraBefore: `
if [[ "$1" == "run" && "$*" == *"goose_db_version"* ]]; then echo "10"; exit 0; fi
if [[ "$1" == "compose" && "$*" == *" port gateway 8443"* ]]; then echo "0.0.0.0:${httpsPort}"; exit 0; fi
if [[ "$1" == "compose" && "$*" == *" port gateway 8080"* ]]; then echo "0.0.0.0:80"; exit 0; fi
if [[ "$1" == "compose" && "$*" == *" ps -a -q "* ]]; then
  if [[ "$*" == *" init"* ]]; then echo "cid-init"; else echo "cid-app"; fi
  exit 0
fi
if [[ "$1" == "inspect" ]]; then
  if [[ "$*" == *"cid-init"* ]]; then echo "exited|0"; exit 0; fi
  echo "running|healthy"
  exit 0
fi
`,
    });

    const commonProbeEnv = {
      GATEWAY_PROBE_CACERT: toPosixPath(certs.caCrt),
      GATEWAY_HTTPS_PORT: String(httpsPort),
      GATEWAY_PROBE_CONNECT_IP: "127.0.0.1",
      DOCKER_HEALTH_TIMEOUT_SEC: "15",
    };

    const runUpg = async (envText, extraArgs, extraEnv = {}) => {
      if (fs.existsSync(callLog)) fs.unlinkSync(callLog);
      writeLF(envFile, envText);
      const beforeEnv = fs.readFileSync(envFile, "utf8");
      const r = await runBashAsync(
        `export PATH="${toPosixPath(mockBin)}:$PATH"; "${toPosixPath(ctl)}" upgrade "${IMG_124}" ${extraArgs}`,
        { ENV_FILE: toPosixPath(envFile), ...commonProbeEnv, ...extraEnv },
        35000,
        ["USE_GATEWAY"],
      );
      const afterEnv = fs.readFileSync(envFile, "utf8");
      const calls = fs.existsSync(callLog) ? fs.readFileSync(callLog, "utf8") : "";
      assertNoSecretLeak(r.combined, `R1.2 upgrade ${extraArgs}`);
      return { ...r, beforeEnv, afterEnv, calls };
    };

    const bkpExtHostA = makeBackupFixture(path.join(caseDir, "ext-a"), "ext-host-a", {
      mode: "external",
      source_host: "DB-A.Internal",
      source_port: "5432",
      database: "appdb",
    });

    const envExtHostB = makeEnvContent({
      gatewayMode: "tls",
      httpsPort: String(httpsPort),
      pgDb: "appdb",
      pgDsn: `postgres://u:${secMain}@db-b.internal:5432/appdb?sslmode=disable`,
    });
    const envExtHostAPort5433 = makeEnvContent({
      gatewayMode: "tls",
      httpsPort: String(httpsPort),
      pgDb: "appdb",
      pgDsn: `postgres://u:${secMain}@db-a.internal:5433/appdb?sslmode=disable`,
    });
    const envExtHostASame = makeEnvContent({
      gatewayMode: "tls",
      httpsPort: String(httpsPort),
      pgDb: "appdb",
      pgDsn: `postgres://u:${secMain}@db-a.internal:5432/appdb?sslmode=disable`,
    });

    // 1) 外接同名异主机：upgrade 与 restore 默认均拒绝，零改 .env、零启动 init
    const rDiffHost = await runUpg(envExtHostB, `--external-backup "${toPosixPath(bkpExtHostA.dumpPath)}"`);
    assert.notEqual(rDiffHost.status, 0, "外接同名异主机 upgrade 必须默认拒绝");
    assert.equal(rDiffHost.afterEnv, rDiffHost.beforeEnv, "拒绝时不得修改 .env");
    assert.doesNotMatch(rDiffHost.calls, /ARGS=.* up /, "拒绝时不得启动 init 或容器");
    assert.match(rDiffHost.combined, /--allow-source|ALLOW_BACKUP_SOURCE/);

    writeLF(envFile, envExtHostB);
    const rRestoreDiffHost = runBash(
      `export PATH="${toPosixPath(mockBin)}:$PATH"; CONFIRM_RESTORE=YES "${toPosixPath(ctl)}" restore "${toPosixPath(bkpExtHostA.dumpPath)}"`,
      { ENV_FILE: toPosixPath(envFile) },
    );
    assert.notEqual(rRestoreDiffHost.status, 0, "外接同名异主机 restore 必须拒绝");
    assert.match(rRestoreDiffHost.combined, /--allow-source|来源/);

    // 2) 外接同主机异端口：upgrade 与 restore 默认均拒绝
    const rDiffPort = await runUpg(envExtHostAPort5433, `--external-backup "${toPosixPath(bkpExtHostA.dumpPath)}"`);
    assert.notEqual(rDiffPort.status, 0, "外接同主机异端口 upgrade 必须默认拒绝");
    assert.equal(rDiffPort.afterEnv, rDiffPort.beforeEnv, "异端口拒绝时不得修改 .env");
    assert.doesNotMatch(rDiffPort.calls, /ARGS=.* up /, "异端口拒绝时不得启动 init 或容器");

    writeLF(envFile, envExtHostAPort5433);
    const rRestoreDiffPort = runBash(
      `export PATH="${toPosixPath(mockBin)}:$PATH"; CONFIRM_RESTORE=YES "${toPosixPath(ctl)}" restore "${toPosixPath(bkpExtHostA.dumpPath)}"`,
      { ENV_FILE: toPosixPath(envFile) },
    );
    assert.notEqual(rRestoreDiffPort.status, 0, "外接同主机异端口 restore 必须拒绝");

    // 3) 合法同源（大小写无关 DB-A.Internal == db-a.internal）→ 通过！
    const rSameOrigin = await runUpg(envExtHostASame, `--external-backup "${toPosixPath(bkpExtHostA.dumpPath)}"`);
    assert.equal(rSameOrigin.status, 0, `大小写无关同源归档应通过: ${rSameOrigin.combined}`);
    assert.match(rSameOrigin.afterEnv, /^LINKETIC_IMAGE=linketic\/linketic:1\.2\.4$/m);

    // 4) --allow-source 精确匹配（大小写无关）与 ALLOW_BACKUP_SOURCE 环境变量 → 通过！
    const rAllowCli = await runUpg(
      envExtHostB,
      `--external-backup "${toPosixPath(bkpExtHostA.dumpPath)}" --allow-source "db-a.internal:5432"`,
    );
    assert.equal(rAllowCli.status, 0, `--allow-source 精确匹配应通过: ${rAllowCli.combined}`);

    const rAllowEnv = await runUpg(
      envExtHostB,
      `--external-backup "${toPosixPath(bkpExtHostA.dumpPath)}"`,
      { ALLOW_BACKUP_SOURCE: "DB-A.INTERNAL:5432" },
    );
    assert.equal(rAllowEnv.status, 0, `ALLOW_BACKUP_SOURCE 环境变量匹配应通过: ${rAllowEnv.combined}`);

    // 5) --allow-source 不匹配或格式非法 → 全部拒绝
    const rAllowWrong = await runUpg(
      envExtHostB,
      `--external-backup "${toPosixPath(bkpExtHostA.dumpPath)}" --allow-source "db-c.internal:5432"`,
    );
    assert.notEqual(rAllowWrong.status, 0, "--allow-source 与清单来源不匹配必须拒绝");
    assert.equal(rAllowWrong.afterEnv, rAllowWrong.beforeEnv);

    for (const badSpec of ["no-port", "host:abc", "host:0", "host:70000", ":5432", "2001:db8::1:5432", "[2001:db8::1]", "host:5432/db"]) {
      const rBadSpec = await runUpg(
        envExtHostB,
        `--external-backup "${toPosixPath(bkpExtHostA.dumpPath)}" --allow-source "${badSpec}"`,
      );
      assert.notEqual(rBadSpec.status, 0, `非法 --allow-source=${badSpec} 必须拒绝`);
      assert.equal(rBadSpec.afterEnv, rBadSpec.beforeEnv);
    }

    // 6) IPv6 [host]:port 兼容
    const bkpIpv6 = makeBackupFixture(path.join(caseDir, "ext-v6"), "ext-ipv6", {
      mode: "external",
      source_host: "2001:DB8::1",
      source_port: "5433",
      database: "appdb",
    });
    const envIpv6Target2 = makeEnvContent({
      gatewayMode: "tls",
      httpsPort: String(httpsPort),
      pgDb: "appdb",
      pgDsn: `postgres://u:${secMain}@[2001:db8::2]:5433/appdb?sslmode=disable`,
    });
    const rV6Deny = await runUpg(envIpv6Target2, `--external-backup "${toPosixPath(bkpIpv6.dumpPath)}"`);
    assert.notEqual(rV6Deny.status, 0, "IPv6 异主机默认必须拒绝");
    const rV6Allow = await runUpg(
      envIpv6Target2,
      `--external-backup "${toPosixPath(bkpIpv6.dumpPath)}" --allow-source "[2001:db8::1]:5433"`,
    );
    assert.equal(rV6Allow.status, 0, `IPv6 --allow-source 匹配应通过: ${rV6Allow.combined}`);

    // 7) ALLOW_BACKUP_SOURCE_MISMATCH=YES 放行同名异主机并打印醒目警告
    const rOverride = await runUpg(
      envExtHostB,
      `--external-backup "${toPosixPath(bkpExtHostA.dumpPath)}"`,
      { ALLOW_BACKUP_SOURCE_MISMATCH: "YES" },
    );
    assert.equal(rOverride.status, 0, `ALLOW_BACKUP_SOURCE_MISMATCH=YES 应放行: ${rOverride.combined}`);
    assert.match(rOverride.stderr, /WARN/i, "ALLOW_BACKUP_SOURCE_MISMATCH=YES 必须打印醒目警告");

    // 8) 即使传入 --allow-source 或 ALLOW_BACKUP_SOURCE_MISMATCH=YES，错 mode / 错 database / 错 file / 篡改 sha256 仍必须拒绝！
    const badMetaVariants = [
      { label: "错mode", patch: { mode: "builtin" } },
      { label: "错database", patch: { database: "other_db" } },
      { label: "错file", patch: { file: "renamed.dump" } },
      { label: "错sha256", patch: { sha256: "0".repeat(64) } },
    ];
    for (const v of badMetaVariants) {
      const fx = makeBackupFixture(path.join(caseDir, `bad-${v.label}`), `fx-${v.label}`, {
        mode: "external",
        source_host: "db-a.internal",
        source_port: "5432",
        database: "appdb",
        ...v.patch,
      });
      const r1 = await runUpg(
        envExtHostB,
        `--external-backup "${toPosixPath(fx.dumpPath)}" --allow-source "db-a.internal:5432"`,
      );
      assert.notEqual(r1.status, 0, `--allow-source 下 ${v.label} 仍必须拒绝`);
      assert.equal(r1.afterEnv, r1.beforeEnv);

      const r2 = await runUpg(
        envExtHostB,
        `--external-backup "${toPosixPath(fx.dumpPath)}"`,
        { ALLOW_BACKUP_SOURCE_MISMATCH: "YES" },
      );
      assert.notEqual(r2.status, 0, `ALLOW_BACKUP_SOURCE_MISMATCH=YES 下 ${v.label} 仍必须拒绝`);
      assert.equal(r2.afterEnv, r2.beforeEnv);
    }

    // 9) builtin 模式 restore：来源主机 db:5432 与目标 postgres:5432 不一致 → 默认拒绝零写入；加 --allow-source db:5432 → 成功还原！
    psqlExec(pgBuiltinName, "lk_u", "lk_r1_restore", "DROP TABLE IF EXISTS seed_marker;");
    const bkpBuiltinAlias = makeBackupFixture(path.join(caseDir, "builtin-alias"), "builtin-db-alias", {
      mode: "builtin",
      source_host: "db",
      source_port: "5432",
      database: "lk_r1_restore",
    });
    const envBuiltinRestore = makeEnvContent({
      pgDb: "lk_r1_restore",
      pgDsn: `postgres://lk_u:${secMain}@postgres:5432/lk_r1_restore?sslmode=disable`,
    });
    writeLF(envFile, envBuiltinRestore);
    const rBuiltinDeny = runBash(
      `export PATH="${toPosixPath(mockBin)}:$PATH"; CONFIRM_RESTORE=YES "${toPosixPath(ctl)}" restore "${toPosixPath(bkpBuiltinAlias.dumpPath)}"`,
      { ENV_FILE: toPosixPath(envFile) },
    );
    assert.notEqual(rBuiltinDeny.status, 0, "builtin 来源主机不一致（db vs postgres）必须默认拒绝");
    assert.equal(
      psqlExec(pgBuiltinName, "lk_u", "lk_r1_restore", "SELECT count(*) FROM information_schema.tables WHERE table_schema='public';"),
      "0",
      "拒绝后目标库必须零写入",
    );

    const rBuiltinAllow = runBash(
      `export PATH="${toPosixPath(mockBin)}:$PATH"; CONFIRM_RESTORE=YES "${toPosixPath(ctl)}" restore "${toPosixPath(bkpBuiltinAlias.dumpPath)}" --allow-source "db:5432"`,
      { ENV_FILE: toPosixPath(envFile) },
    );
    assert.equal(rBuiltinAllow.status, 0, `builtin --allow-source db:5432 应通过并还原: ${rBuiltinAllow.combined}`);
    assert.equal(psqlExec(pgBuiltinName, "lk_u", "lk_r1_restore", "SELECT val FROM seed_marker;"), "SEED_OK");

    // 10) 离线 verify-backup --standalone 仍可用（无 .env）
    const rStandalone = runBash(
      `export PATH="${toPosixPath(mockBin)}:$PATH"; "${toPosixPath(ctl)}" verify-backup --standalone "${toPosixPath(bkpExtHostA.dumpPath)}"`,
      { ENV_FILE: toPosixPath(path.join(caseDir, "does-not-exist.env")) },
    );
    assert.equal(rStandalone.status, 0, `verify-backup --standalone 应保持可用: ${rStandalone.combined}`);
  } finally {
    await closeServer(srv);
  }
});

// ============================================================================
// R2 · P1 · 有方向 Schema 兼容性判断（拒绝数据库低于目标镜像）
// ============================================================================
test("R2. 有方向 Schema 兼容性：0->10、9->10 拒绝并提示 upgrade；10->10、10->9 放行；11->10、12->9 拒绝（.env 原样且零容器重建）", () => {
  assert.ok(hasDockerImage(IMG_121), `缺少镜像 ${IMG_121}`);
  assert.ok(hasDockerImage(IMG_123), `缺少镜像 ${IMG_123}`);

  const caseDir = fs.mkdtempSync(path.join(tmpRoot, "r2-schema-"));
  const { ctl, envFile } = setupLinuxDir(caseDir);
  const srcFile = path.join(caseDir, "ctl-src.sh");
  writeLF(srcFile, buildSourceableCtl(fs.readFileSync(CTL_PATH, "utf8")));
  const callLog = path.join(caseDir, "r2-calls.log");
  const mockBin = makePgDockerMock(caseDir, pgBuiltinName, { logFile: callLog });

  const envText = makeEnvContent({
    image: IMG_124,
    gatewayMode: "internal",
    pgDb: "lk_r2_schema",
    pgDsn: `postgres://lk_u:${secMain}@postgres:5432/lk_r2_schema?sslmode=disable`,
  });

  const setDbSchema = (ver) => {
    psqlExec(pgBuiltinName, "lk_u", "lk_r2_schema", "TRUNCATE TABLE goose_db_version;");
    if (ver > 0) {
      psqlExec(
        pgBuiltinName,
        "lk_u",
        "lk_r2_schema",
        `INSERT INTO goose_db_version (version_id, is_applied) VALUES (0, true), (${ver}, true);`,
      );
    }
  };

  const runRollbackCmd = (targetImg) => {
    if (fs.existsSync(callLog)) fs.unlinkSync(callLog);
    writeLF(envFile, envText);
    const beforeEnv = fs.readFileSync(envFile, "utf8");
    const r = runBash(
      `export PATH="${toPosixPath(mockBin)}:$PATH"; "${toPosixPath(ctl)}" rollback "${targetImg}"`,
      { ENV_FILE: toPosixPath(envFile) },
      30000,
      ["USE_GATEWAY"],
    );
    const afterEnv = fs.readFileSync(envFile, "utf8");
    const calls = fs.existsSync(callLog) ? fs.readFileSync(callLog, "utf8") : "";
    return { ...r, beforeEnv, afterEnv, calls };
  };

  const runCompatOnly = (targetImg) => {
    writeLF(envFile, envText);
    return runBash(
      `set -euo pipefail; export PATH="${toPosixPath(mockBin)}:$PATH"; source "${toPosixPath(srcFile)}"; check_rollback_compatibility "${targetImg}"`,
      { ENV_FILE: toPosixPath(envFile) },
    );
  };

  // 1) 0 -> 10 (DB=v0 -> 1.2.3 要求 v10)：拒绝，.env 原样未改，零容器重建，明确提示 upgrade
  setDbSchema(0);
  const r0to10 = runRollbackCmd(IMG_123);
  assert.notEqual(r0to10.status, 0, "DB v0 -> 目标 v10 必须拒绝回滚");
  assert.equal(r0to10.afterEnv, r0to10.beforeEnv, "0->10 拒绝后 .env 必须原样未改");
  assert.doesNotMatch(r0to10.calls, /ARGS=.* up /, "0->10 拒绝后必须零容器重建");
  assert.match(r0to10.combined, /v0/, "应明确指出当前 DB Schema v0");
  assert.match(r0to10.combined, /v10/, "应明确指出目标镜像要求 v10");
  assert.match(r0to10.combined, /init/, "应说明 rollback 不会运行 init 执行增量迁移");
  assert.match(r0to10.combined, /\.\/docker-ctl\.sh upgrade/, "应指引使用 ./docker-ctl.sh upgrade");

  // 2) 9 -> 10 (DB=v9 -> 1.2.3 要求 v10)：拒绝，.env 原样未改，零容器重建，明确提示 upgrade
  setDbSchema(9);
  const r9to10 = runRollbackCmd(IMG_123);
  assert.notEqual(r9to10.status, 0, "DB v9 -> 目标 v10 必须拒绝回滚");
  assert.equal(r9to10.afterEnv, r9to10.beforeEnv, "9->10 拒绝后 .env 必须原样未改");
  assert.doesNotMatch(r9to10.calls, /ARGS=.* up /, "9->10 拒绝后必须零容器重建");
  assert.match(r9to10.combined, /v9/);
  assert.match(r9to10.combined, /v10/);
  assert.match(r9to10.combined, /\.\/docker-ctl\.sh upgrade/);

  // 3) 10 -> 10 (DB=v10 -> 1.2.3 要求 v10)：放行
  setDbSchema(10);
  const r10to10 = runCompatOnly(IMG_123);
  assert.equal(r10to10.status, 0, `10->10 应放行: ${r10to10.combined}`);

  // 4) 10 -> 9 (DB=v10 -> 1.2.1 要求 v9)：命中已验证向后兼容窗口，放行
  const r10to9 = runCompatOnly(IMG_121);
  assert.equal(r10to9.status, 0, `10->9 兼容窗口应放行: ${r10to9.combined}`);
  assert.match(r10to9.combined, /plan_intents/);

  // 5) 11 -> 10 (DB=v11 -> 1.2.3 要求 v10)：超窗拒绝，.env 原样未改，零容器重建，提示人工恢复库
  setDbSchema(11);
  const r11to10 = runRollbackCmd(IMG_123);
  assert.notEqual(r11to10.status, 0, "11->10 超窗必须拒绝");
  assert.equal(r11to10.afterEnv, r11to10.beforeEnv, "11->10 拒绝后 .env 必须原样未改");
  assert.doesNotMatch(r11to10.calls, /ARGS=.* up /, "11->10 拒绝后必须零容器重建");
  assert.match(r11to10.combined, /恢复|备份/);

  // 6) 12 -> 9 (DB=v12 -> 1.2.1 要求 v9)：超窗拒绝
  setDbSchema(12);
  const r12to9 = runRollbackCmd(IMG_121);
  assert.notEqual(r12to9.status, 0, "12->9 超窗必须拒绝");
  assert.equal(r12to9.afterEnv, r12to9.beforeEnv);
  assert.doesNotMatch(r12to9.calls, /ARGS=.* up /);
});

// ============================================================================
// R3 · P2 · restart 不得持久化新网关模式；受控重建失败必须还原 .env
// ============================================================================
test("R3. restart 绝不持久化新网关模式（含 ALLOW_GATEWAY_MODE_SWITCH=YES）、模式一致仅重启 worker、up/apply-domain 失败自动还原 .env", () => {
  const caseDir = fs.mkdtempSync(path.join(tmpRoot, "r3-gw-"));
  const { dir: linuxDir, ctl, envFile } = setupLinuxDir(caseDir);

  const makeGwMock = ({ runningMode = "tls", failOn = "", logFile = "" }) => {
    const binDir = fs.mkdtempSync(path.join(caseDir, "mock-r3-"));
    makeExecScript(
      path.join(binDir, "docker"),
      `#!/usr/bin/env bash
STATE="${runningMode}"
FAIL_ON="${failOn}"
if [[ "$1" == "compose" ]]; then
  ${logFile ? `echo "COMPOSE:$*" >> "${toPosixPath(logFile)}"` : ""}
  shift
  while [[ "$1" == "-f" || "$1" == "--env-file" ]]; do shift 2; done
  if [[ "$1" == "ps" ]]; then
    if [[ "$*" == *"gateway"* ]]; then
      [[ "$STATE" == "none" ]] && exit 0
      echo "cid-gw"
      exit 0
    fi
    if [[ "$*" == *"init"* ]]; then echo "cid-init"; exit 0; fi
    echo "cid-svc"
    exit 0
  fi
  if [[ "$1" == "config" ]]; then
    [[ "$FAIL_ON" == "config" ]] && { echo "mock compose config error" >&2; exit 1; }
    exit 0
  fi
  if [[ "$1" == "up" ]]; then
    if [[ "$FAIL_ON" == "up-all" ]]; then echo "mock up error" >&2; exit 1; fi
    if [[ "$FAIL_ON" == "up-gw" && "$*" == *"--force-recreate"* && "$*" == *"gateway"* ]]; then
      echo "mock gateway recreate error" >&2
      exit 1
    fi
    if [[ "$FAIL_ON" == "up-init" && "$*" == *"init"* ]]; then
      echo "mock init up error" >&2
      exit 1
    fi
    if [[ "$FAIL_ON" == "up-services" && "$*" == *"core-api"* ]]; then
      echo "mock services recreate error" >&2
      exit 1
    fi
    exit 0
  fi
  if [[ "$1" == "wait" && "$2" == "init" ]]; then exit 0; fi
  if [[ "$1" == "restart" ]]; then exit 0; fi
  exit 0
fi
if [[ "$1" == "inspect" ]]; then
  if [[ "$*" == *"cid-gw"* && ( "$*" == *"NetworkSettings.Ports"* || "$*" == *"config_files"* || "$*" == *"Config.Env"* ) ]]; then
    if [[ "$STATE" == "tls" ]]; then
      printf 'running|GATEWAY_MODE=tls|/opt/linux/docker-compose.yml,/opt/linux/docker-compose.gateway.yml|8080/tcp->0.0.0.0:80;8443/tcp->0.0.0.0:443;\\n'
    else
      printf 'running|GATEWAY_MODE=internal|/opt/linux/docker-compose.yml|8080/tcp->127.0.0.1:18088;\\n'
    fi
    exit 0
  fi
  if [[ "$*" == *"cid-init"* ]]; then echo "exited|0"; exit 0; fi
  echo "running|healthy"
  exit 0
fi
exit 0
`,
    );
    return binDir;
  };

  // 1) 运行 tls + .env=tls + USE_GATEWAY=0 + ALLOW_GATEWAY_MODE_SWITCH=YES restart → 立即拒绝，零改 .env，零 restart 调用
  writeLF(envFile, makeEnvContent({ gatewayMode: "tls" }));
  const beforeTls = fs.readFileSync(envFile, "utf8");
  const logR1 = path.join(caseDir, "r3-restart-deny1.log");
  const mockTls = makeGwMock({ runningMode: "tls", logFile: logR1 });
  const rDenySwitch = runBash(
    `export PATH="${toPosixPath(mockTls)}:$PATH"; ALLOW_GATEWAY_MODE_SWITCH=YES "${toPosixPath(ctl)}" restart`,
    { USE_GATEWAY: "0" },
  );
  assert.notEqual(rDenySwitch.status, 0, "restart 即使传 ALLOW_GATEWAY_MODE_SWITCH=YES 也必须拒绝模式切换");
  assert.equal(fs.readFileSync(envFile, "utf8"), beforeTls, "restart 拒绝后不得修改 .env");
  assert.match(rDenySwitch.combined, /docker compose restart/, "报错应说明 docker compose restart 不会应用端口/挂载/环境变量变更");
  assert.match(rDenySwitch.combined, /ALLOW_GATEWAY_MODE_SWITCH=YES\s+USE_GATEWAY=0\s+bash\s+\.\/docker-ctl\.sh\s+up/);
  assert.match(rDenySwitch.combined, /apply-domain/);
  const r1Log = fs.existsSync(logR1) ? fs.readFileSync(logR1, "utf8") : "";
  assert.doesNotMatch(r1Log, / restart/, "拒绝后不得执行 docker compose restart");

  // 2) 运行 internal + .env=internal + USE_GATEWAY=1 + ALLOW_GATEWAY_MODE_SWITCH=YES restart → 同样拒绝
  writeLF(envFile, makeEnvContent({ gatewayMode: "internal" }));
  const beforeInt = fs.readFileSync(envFile, "utf8");
  const mockInt = makeGwMock({ runningMode: "internal" });
  const rDenySwitch2 = runBash(
    `export PATH="${toPosixPath(mockInt)}:$PATH"; ALLOW_GATEWAY_MODE_SWITCH=YES "${toPosixPath(ctl)}" restart`,
    { USE_GATEWAY: "1" },
  );
  assert.notEqual(rDenySwitch2.status, 0, "internal -> tls 的 restart 即使传 ALLOW_GATEWAY_MODE_SWITCH=YES 也必须拒绝");
  assert.equal(fs.readFileSync(envFile, "utf8"), beforeInt, "restart 拒绝后不得修改 .env");
  assert.match(rDenySwitch2.combined, /ALLOW_GATEWAY_MODE_SWITCH=YES\s+USE_GATEWAY=1\s+bash\s+\.\/docker-ctl\.sh\s+up/);

  // 3) 模式一致时执行 restart worker → 仅重启 worker，不修改 .env 也不动 gateway
  writeLF(envFile, makeEnvContent({ gatewayMode: "tls" }));
  const beforeWorker = fs.readFileSync(envFile, "utf8");
  const logWorker = path.join(caseDir, "r3-restart-worker.log");
  const mockTlsOk = makeGwMock({ runningMode: "tls", logFile: logWorker });
  const rWorker = runBash(
    `export PATH="${toPosixPath(mockTlsOk)}:$PATH"; "${toPosixPath(ctl)}" restart worker`,
    {},
    30000,
    ["USE_GATEWAY"],
  );
  assert.equal(rWorker.status, 0, `模式一致 restart worker 应成功: ${rWorker.combined}`);
  assert.equal(fs.readFileSync(envFile, "utf8"), beforeWorker, "restart worker 不得修改 .env");
  const workerLines = fs.readFileSync(logWorker, "utf8").split("\n").filter((l) => l.includes(" restart"));
  assert.equal(workerLines.length, 1, "应只调用一次 dc restart");
  assert.match(workerLines[0], / restart worker$/);
  assert.doesNotMatch(workerLines[0], / gateway/);

  // 4) cmd_up 模式切换成功 → 强制重建 gateway 且更新 .env 且无残留备份文件
  writeLF(envFile, makeEnvContent({ gatewayMode: "tls" }));
  const logUpSw = path.join(caseDir, "r3-up-switch.log");
  const mockUpSw = makeGwMock({ runningMode: "tls", logFile: logUpSw });
  const rUpSw = runBash(
    `export PATH="${toPosixPath(mockUpSw)}:$PATH"; ALLOW_GATEWAY_MODE_SWITCH=YES "${toPosixPath(ctl)}" up`,
    { USE_GATEWAY: "0" },
  );
  assert.equal(rUpSw.status, 0, `up 受控切换应成功: ${rUpSw.combined}`);
  assert.match(fs.readFileSync(envFile, "utf8"), /^GATEWAY_MODE=internal$/m);
  const upSwLog = fs.readFileSync(logUpSw, "utf8");
  assert.match(upSwLog, /up -d --force-recreate --no-deps gateway/, "up 模式切换必须强制重建 gateway");
  assert.deepEqual(
    fs.readdirSync(linuxDir).filter((f) => f.startsWith(".env.pre-")),
    [],
    "成功后不得残留临时 .env 备份",
  );

  // 5) cmd_up 模式切换时 config / up-all / up-gw 失败 → 自动还原 .env 为 tls 且无残留备份
  for (const failMode of ["config", "up-all", "up-gw"]) {
    writeLF(envFile, makeEnvContent({ gatewayMode: "tls" }));
    const origEnv = fs.readFileSync(envFile, "utf8");
    const mockFail = makeGwMock({ runningMode: "tls", failOn: failMode });
    const rFail = runBash(
      `export PATH="${toPosixPath(mockFail)}:$PATH"; ALLOW_GATEWAY_MODE_SWITCH=YES "${toPosixPath(ctl)}" up`,
      { USE_GATEWAY: "0" },
    );
    assert.notEqual(rFail.status, 0, `up (${failMode} 失败) 必须返回非零`);
    assert.equal(fs.readFileSync(envFile, "utf8"), origEnv, `up (${failMode} 失败) 必须自动还原 .env 为 GATEWAY_MODE=tls`);
    assert.deepEqual(
      fs.readdirSync(linuxDir).filter((f) => f.startsWith(".env.pre-")),
      [],
      `up (${failMode} 失败) 还原后不得残留临时备份`,
    );
  }

  // 6) cmd_apply_domain 模式切换时 config / up-init / up-services 失败 → 自动还原 .env 为 tls
  for (const failMode of ["config", "up-init", "up-services"]) {
    writeLF(envFile, makeEnvContent({ gatewayMode: "tls" }));
    const origEnv = fs.readFileSync(envFile, "utf8");
    const mockFail = makeGwMock({ runningMode: "tls", failOn: failMode });
    const rFail = runBash(
      `export PATH="${toPosixPath(mockFail)}:$PATH"; ALLOW_GATEWAY_MODE_SWITCH=YES "${toPosixPath(ctl)}" apply-domain`,
      { USE_GATEWAY: "0" },
    );
    assert.notEqual(rFail.status, 0, `apply-domain (${failMode} 失败) 必须返回非零`);
    assert.equal(fs.readFileSync(envFile, "utf8"), origEnv, `apply-domain (${failMode} 失败) 必须自动还原 .env`);
    assert.deepEqual(
      fs.readdirSync(linuxDir).filter((f) => f.startsWith(".env.pre-")),
      [],
      `apply-domain (${failMode} 失败) 还原后不得残留临时备份`,
    );
  }
});

// ============================================================================
// R4 · P2 · 保留冲突保护 + 窄范围旧版 TLS 自动对齐
// ============================================================================
test("R4. 保留全部真实冲突拦截 + 窄范围旧版 TLS 自动对齐（up/upgrade/apply-domain/rollback/check/restart 及初次启动）", async () => {
  const caseDir = fs.mkdtempSync(path.join(tmpRoot, "r4-align-"));
  const { dir: linuxDir, ctl, envFile } = setupLinuxDir(caseDir);
  const tlsHost = "app.pr17.test";
  const certs = generateMultiSanCert(caseDir, [tlsHost, "s.pr17.test"]);

  const srv = https.createServer(
    { key: fs.readFileSync(certs.srvKey), cert: fs.readFileSync(certs.srvCrt) },
    (req, res) => {
      if (req.url === "/_gw/healthz") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("ok");
        return;
      }
      if (req.url === "/api/v1/meta") {
        const curImg = fs.readFileSync(envFile, "utf8").match(/^LINKETIC_IMAGE=(.+)$/m)?.[1] || IMG_123;
        const curVer = curImg.split(":").pop();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ version: curVer, deploy_mode: "docker" }));
        return;
      }
      res.writeHead(404);
      res.end();
    },
  );
  const httpsPort = await listenServer(srv);

  try {
    const bkpBuiltin = makeBackupFixture(path.join(caseDir, "bkp"), "r4-builtin", {
      mode: "builtin",
      source_host: "postgres",
      source_port: "5432",
      database: "lk_pr17_db",
    });

    const makeR4Mock = ({ runningMode = "tls", failOn = "", logFile = "" }) => {
      const binDir = fs.mkdtempSync(path.join(caseDir, "mock-r4-"));
      makeExecScript(
        path.join(binDir, "docker"),
        `#!/usr/bin/env bash
STATE="${runningMode}"
FAIL_ON="${failOn}"
if [[ "$1" == "compose" ]]; then
  ${logFile ? `echo "COMPOSE:$*" >> "${toPosixPath(logFile)}"` : ""}
  shift
  while [[ "$1" == "-f" || "$1" == "--env-file" ]]; do shift 2; done
  if [[ "$1" == "ps" ]]; then
    if [[ "$*" == *"--services"* ]]; then echo "postgres"; exit 0; fi
    if [[ "$*" == *"gateway"* ]]; then
      [[ "$STATE" == "none" ]] && exit 0
      echo "cid-gw"
      exit 0
    fi
    if [[ "$*" == *"init"* ]]; then echo "cid-init"; exit 0; fi
    echo "cid-svc"
    exit 0
  fi
  if [[ "$1" == "port" && "$2" == "gateway" && "$3" == "8443" ]]; then echo "0.0.0.0:${httpsPort}"; exit 0; fi
  if [[ "$1" == "port" && "$2" == "gateway" && "$3" == "8080" ]]; then echo "0.0.0.0:80"; exit 0; fi
  if [[ "$1" == "exec" && "$*" == *"pg_restore"* ]]; then
    exec "${realDockerPosix}" exec -i "${pgBuiltinName}" pg_restore --list
  fi
  if [[ "$1" == "exec" && "$*" == *"goose_db_version"* ]]; then echo "10"; exit 0; fi
  if [[ "$1" == "wait" && "$2" == "init" ]]; then exit 0; fi
  if [[ "$1" == "config" ]]; then
    [[ "$FAIL_ON" == "config" ]] && exit 1
    exit 0
  fi
  if [[ "$1" == "up" ]]; then
    [[ "$FAIL_ON" == "up" ]] && exit 1
    exit 0
  fi
  if [[ "$1" == "version" ]]; then echo "2.30.0"; exit 0; fi
  exit 0
fi
if [[ "$1" == "image" && "$2" == "inspect" ]]; then exit 0; fi
if [[ "$1" == "run" && "$*" == *"cli version"* ]]; then
  printf 'Linketic 1.2.3 (V1.2.3)\\n期望 Schema: v10\\n'
  exit 0
fi
if [[ "$1" == "inspect" ]]; then
  if [[ "$*" == *"cid-gw"* && ( "$*" == *"NetworkSettings.Ports"* || "$*" == *"config_files"* || "$*" == *"Config.Env"* ) ]]; then
    if [[ "$STATE" == "tls" ]]; then
      printf 'running|GATEWAY_MODE=tls|/opt/linux/docker-compose.yml,/opt/linux/docker-compose.gateway.yml|8080/tcp->0.0.0.0:80;8443/tcp->0.0.0.0:443;\\n'
    else
      printf 'running|GATEWAY_MODE=internal|/opt/linux/docker-compose.yml|8080/tcp->127.0.0.1:18088;\\n'
    fi
    exit 0
  fi
  if [[ "$*" == *"cid-init"* ]]; then echo "exited|0"; exit 0; fi
  echo "running|healthy"
  exit 0
fi
if [[ "$1" == "version" ]]; then echo "29.0.0"; exit 0; fi
exit 0
`,
      );
      return binDir;
    };

    const probeEnv = {
      GATEWAY_PROBE_CACERT: toPosixPath(certs.caCrt),
      GATEWAY_HTTPS_PORT: String(httpsPort),
      GATEWAY_PROBE_CONNECT_IP: "127.0.0.1",
      DOCKER_HEALTH_TIMEOUT_SEC: "4",
    };

    // 1) 保留全部真实冲突拦截
    // 1a) 运行 tls + .env=internal + 未传 USE_GATEWAY → 拒绝
    writeLF(envFile, makeEnvContent({ gatewayMode: "internal", httpsPort: String(httpsPort) }));
    const mockTls = makeR4Mock({ runningMode: "tls" });
    const rRealC1 = runBash(`export PATH="${toPosixPath(mockTls)}:$PATH"; "${toPosixPath(ctl)}" up`, {}, 20000, ["USE_GATEWAY"]);
    assert.notEqual(rRealC1.status, 0, "运行 tls 且未传 USE_GATEWAY=1 仍必须拒绝");
    assert.match(fs.readFileSync(envFile, "utf8"), /^GATEWAY_MODE=internal$/m);

    // 1b) 运行 tls + .env=internal + USE_GATEWAY=0 → 拒绝
    const rRealC2 = runBash(`export PATH="${toPosixPath(mockTls)}:$PATH"; "${toPosixPath(ctl)}" up`, { USE_GATEWAY: "0" });
    assert.notEqual(rRealC2.status, 0, "运行 tls 且传 USE_GATEWAY=0 仍必须拒绝");

    // 1c) 运行 internal + .env=internal + USE_GATEWAY=1 → 拒绝
    const mockInt = makeR4Mock({ runningMode: "internal" });
    const rRealC3 = runBash(`export PATH="${toPosixPath(mockInt)}:$PATH"; "${toPosixPath(ctl)}" up`, { USE_GATEWAY: "1" });
    assert.notEqual(rRealC3.status, 0, "运行 internal 且传 USE_GATEWAY=1 仍必须拒绝");

    // 1d) 未运行 + .env=tls + USE_GATEWAY=0 → 拒绝
    writeLF(envFile, makeEnvContent({ gatewayMode: "tls", httpsPort: String(httpsPort) }));
    const mockNone = makeR4Mock({ runningMode: "none" });
    const rRealC4 = runBash(`export PATH="${toPosixPath(mockNone)}:$PATH"; "${toPosixPath(ctl)}" up`, { USE_GATEWAY: "0" });
    assert.notEqual(rRealC4.status, 0, "未运行且 .env=tls 传 USE_GATEWAY=0 仍必须拒绝");

    // 2) 窄范围旧版 TLS 自动对齐：running=tls + USE_GATEWAY=1 + .env=internal + 存在 gateway.yml
    // 2a) check → 只读警告、exit 0、绝不修改 .env
    writeLF(envFile, makeEnvContent({ gatewayMode: "internal", httpsPort: String(httpsPort) }));
    const envBeforeCheck = fs.readFileSync(envFile, "utf8");
    const rAlignCheck = runBash(
      `export PATH="${toPosixPath(mockTls)}:$PATH"; "${toPosixPath(ctl)}" check`,
      { USE_GATEWAY: "1" },
    );
    assert.equal(rAlignCheck.status, 0, `旧版 TLS 对齐下 check 应只读警告放行: ${rAlignCheck.combined}`);
    assert.match(rAlignCheck.stderr, /WARN/i, "check 必须打印只读警告提示对齐 .env");
    assert.equal(fs.readFileSync(envFile, "utf8"), envBeforeCheck, "check 绝不得修改 .env");

    // 2b) restart（含传 ALLOW_GATEWAY_MODE_SWITCH=YES）→ 拒绝、绝不修改 .env，提示先对齐或执行 USE_GATEWAY=1 up/upgrade
    const rAlignRestart = runBash(
      `export PATH="${toPosixPath(mockTls)}:$PATH"; ALLOW_GATEWAY_MODE_SWITCH=YES "${toPosixPath(ctl)}" restart`,
      { USE_GATEWAY: "1" },
    );
    assert.notEqual(rAlignRestart.status, 0, "旧版 TLS 对齐下 restart 必须拒绝");
    assert.equal(fs.readFileSync(envFile, "utf8"), envBeforeCheck, "restart 绝不得修改 .env");
    assert.match(rAlignRestart.combined, /USE_GATEWAY=1/);
    assert.match(rAlignRestart.combined, /up|upgrade/);

    // 2c) up（无需 ALLOW_GATEWAY_MODE_SWITCH=YES）→ 识别为旧版 TLS 配置对齐、写回 GATEWAY_MODE=tls
    writeLF(envFile, makeEnvContent({ gatewayMode: "internal", httpsPort: String(httpsPort) }));
    const logAlignUp = path.join(caseDir, "align-up.log");
    const mockAlignUp = makeR4Mock({ runningMode: "tls", logFile: logAlignUp });
    const rAlignUp = runBash(
      `export PATH="${toPosixPath(mockAlignUp)}:$PATH"; "${toPosixPath(ctl)}" up`,
      { USE_GATEWAY: "1" },
      20000,
      ["ALLOW_GATEWAY_MODE_SWITCH"],
    );
    assert.equal(rAlignUp.status, 0, `旧版 TLS 自动对齐 up 应成功: ${rAlignUp.combined}`);
    assert.match(rAlignUp.combined, /旧版 TLS 配置对齐/);
    assert.match(fs.readFileSync(envFile, "utf8"), /^GATEWAY_MODE=tls$/m);
    assert.match(fs.readFileSync(logAlignUp, "utf8"), /docker-compose\.gateway\.yml/);

    // 2d) up 对齐路径失败时自动还原 .env
    writeLF(envFile, makeEnvContent({ gatewayMode: "internal", httpsPort: String(httpsPort) }));
    const origBeforeUpFail = fs.readFileSync(envFile, "utf8");
    const mockAlignUpFail = makeR4Mock({ runningMode: "tls", failOn: "up" });
    const rAlignUpFail = runBash(
      `export PATH="${toPosixPath(mockAlignUpFail)}:$PATH"; "${toPosixPath(ctl)}" up`,
      { USE_GATEWAY: "1" },
      20000,
      ["ALLOW_GATEWAY_MODE_SWITCH"],
    );
    assert.notEqual(rAlignUpFail.status, 0, "旧版 TLS 对齐 up 失败应返回非零");
    assert.equal(fs.readFileSync(envFile, "utf8"), origBeforeUpFail, "旧版 TLS 对齐 up 失败必须自动还原 .env");

    // 2e) upgrade（无需 ALLOW_GATEWAY_MODE_SWITCH=YES）→ 识别为旧版 TLS 配置对齐、写回 GATEWAY_MODE=tls 与新镜像
    writeLF(envFile, makeEnvContent({ image: IMG_123, gatewayMode: "internal", httpsPort: String(httpsPort) }));
    const logAlignUpg = path.join(caseDir, "align-upg.log");
    const mockAlignUpg = makeR4Mock({ runningMode: "tls", logFile: logAlignUpg });
    const rAlignUpg = await runBashAsync(
      `export PATH="${toPosixPath(mockAlignUpg)}:$PATH"; "${toPosixPath(ctl)}" upgrade "${IMG_124}" --external-backup "${toPosixPath(bkpBuiltin.dumpPath)}"`,
      { ...probeEnv, USE_GATEWAY: "1" },
      20000,
      ["ALLOW_GATEWAY_MODE_SWITCH"],
    );
    assert.equal(rAlignUpg.status, 0, `旧版 TLS 自动对齐 upgrade 应成功: ${rAlignUpg.combined}`);
    assert.match(rAlignUpg.combined, /旧版 TLS 配置对齐/);
    assert.match(fs.readFileSync(envFile, "utf8"), /^GATEWAY_MODE=tls$/m);
    assert.match(fs.readFileSync(envFile, "utf8"), /^LINKETIC_IMAGE=linketic\/linketic:1\.2\.4$/m);

    // 2f) upgrade 对齐路径在 config/up 失败时自动还原 .env
    for (const fm of ["config", "up"]) {
      writeLF(envFile, makeEnvContent({ image: IMG_123, gatewayMode: "internal", httpsPort: String(httpsPort) }));
      const origUpg = fs.readFileSync(envFile, "utf8");
      const mockUpgFail = makeR4Mock({ runningMode: "tls", failOn: fm });
      const rUpgFail = await runBashAsync(
        `export PATH="${toPosixPath(mockUpgFail)}:$PATH"; "${toPosixPath(ctl)}" upgrade "${IMG_124}" --external-backup "${toPosixPath(bkpBuiltin.dumpPath)}"`,
        { ...probeEnv, USE_GATEWAY: "1" },
        20000,
        ["ALLOW_GATEWAY_MODE_SWITCH"],
      );
      assert.notEqual(rUpgFail.status, 0, `旧版 TLS 对齐 upgrade (${fm} 失败) 应返回非零`);
      assert.equal(fs.readFileSync(envFile, "utf8"), origUpg, `旧版 TLS 对齐 upgrade (${fm} 失败) 必须自动还原 .env`);
    }

    // 2g) apply-domain 与 rollback 对齐路径也放行并持久化 GATEWAY_MODE=tls
    writeLF(envFile, makeEnvContent({ image: IMG_123, gatewayMode: "internal", httpsPort: String(httpsPort) }));
    const rAlignApply = await runBashAsync(
      `export PATH="${toPosixPath(mockTls)}:$PATH"; "${toPosixPath(ctl)}" apply-domain`,
      { ...probeEnv, USE_GATEWAY: "1" },
      20000,
      ["ALLOW_GATEWAY_MODE_SWITCH"],
    );
    assert.equal(rAlignApply.status, 0, `旧版 TLS 对齐 apply-domain 应成功: ${rAlignApply.combined}`);
    assert.match(fs.readFileSync(envFile, "utf8"), /^GATEWAY_MODE=tls$/m);

    writeLF(envFile, makeEnvContent({ image: IMG_124, gatewayMode: "internal", httpsPort: String(httpsPort) }));
    const rAlignRb = await runBashAsync(
      `export PATH="${toPosixPath(mockTls)}:$PATH"; "${toPosixPath(ctl)}" rollback "${IMG_123}"`,
      { ...probeEnv, USE_GATEWAY: "1" },
      20000,
      ["ALLOW_GATEWAY_MODE_SWITCH"],
    );
    assert.equal(rAlignRb.status, 0, `旧版 TLS 对齐 rollback 应成功: ${rAlignRb.combined}`);
    assert.match(fs.readFileSync(envFile, "utf8"), /^GATEWAY_MODE=tls$/m);
    assert.match(fs.readFileSync(envFile, "utf8"), /^LINKETIC_IMAGE=linketic\/linketic:1\.2\.3$/m);

    // 2h) rollback 对齐路径在 config/up 失败时自动还原 .env
    for (const fm of ["config", "up"]) {
      writeLF(envFile, makeEnvContent({ image: IMG_124, gatewayMode: "internal", httpsPort: String(httpsPort) }));
      const origRb = fs.readFileSync(envFile, "utf8");
      const mockRbFail = makeR4Mock({ runningMode: "tls", failOn: fm });
      const rRbFail = await runBashAsync(
        `export PATH="${toPosixPath(mockRbFail)}:$PATH"; "${toPosixPath(ctl)}" rollback "${IMG_123}"`,
        { ...probeEnv, USE_GATEWAY: "1" },
        20000,
        ["ALLOW_GATEWAY_MODE_SWITCH"],
      );
      assert.notEqual(rRbFail.status, 0, `旧版 TLS 对齐 rollback (${fm} 失败) 应返回非零`);
      assert.equal(fs.readFileSync(envFile, "utf8"), origRb, `旧版 TLS 对齐 rollback (${fm} 失败) 必须自动还原 .env`);
    }

    // 3) 初次启动路径：running=none + .env=internal + USE_GATEWAY=1 up → 持久化 tls（失败自动还原）
    writeLF(envFile, makeEnvContent({ gatewayMode: "internal", httpsPort: String(httpsPort) }));
    const rFirstUp = runBash(
      `export PATH="${toPosixPath(mockNone)}:$PATH"; "${toPosixPath(ctl)}" up`,
      { USE_GATEWAY: "1" },
      20000,
      ["ALLOW_GATEWAY_MODE_SWITCH"],
    );
    assert.equal(rFirstUp.status, 0, `初次启动 USE_GATEWAY=1 up 应成功: ${rFirstUp.combined}`);
    assert.match(fs.readFileSync(envFile, "utf8"), /^GATEWAY_MODE=tls$/m);
    assert.deepEqual(
      fs.readdirSync(linuxDir).filter((f) => f.startsWith(".env.pre-")),
      [],
    );
  } finally {
    await closeServer(srv);
  }
});

// ============================================================================
// R6 · P2 · check-empty-db（3 路线、环境变量透传 COMPOSE_PROJECT_NAME）与 restore --require-empty
// ============================================================================
test("R6.1. check-empty-db 覆盖 3 路线派生、空库通过、非空库报数量拒绝、查询失败/非整数拒绝、外接库拒绝打印 SQL 指引", () => {
  const caseDir = fs.mkdtempSync(path.join(tmpRoot, "r6-empty-"));

  // 1) 3 套派生脚本（linux / bt / 1panel）实测真实内置空库 + 校验 COMPOSE_PROJECT_NAME 透传且 dc_args 绝无 -p
  for (const route of [
    { name: "linux", compose: "docker-compose.yml", proj: "lk_proj_linux" },
    { name: "bt", compose: "docker-compose.bt.yml", proj: "lk_proj_bt" },
    { name: "1panel", compose: "docker-compose.1panel.yml", proj: "lk_proj_1panel" },
  ]) {
    const rDir = path.join(caseDir, route.name);
    fs.mkdirSync(rDir, { recursive: true });
    const rCtl = path.join(rDir, "docker-ctl.sh");
    makeExecScript(rCtl, deriveRouteCtl(route.compose));
    const rEnv = path.join(rDir, ".env");
    writeLF(
      rEnv,
      makeEnvContent({
        projectName: route.proj,
        pgDb: "lk_r6_empty",
        pgDsn: `postgres://lk_u:${secMain}@postgres:5432/lk_r6_empty?sslmode=disable`,
      }),
    );
    const callLog = path.join(rDir, "dc.log");
    const mockBin = makePgDockerMock(rDir, pgBuiltinName, { logFile: callLog });

    const rOk = runBash(
      `export PATH="${toPosixPath(mockBin)}:$PATH"; "${toPosixPath(rCtl)}" check-empty-db`,
      { ENV_FILE: toPosixPath(rEnv) },
      30000,
      ["COMPOSE_PROJECT_NAME", "COMPOSE_FILE"],
    );
    assert.equal(rOk.status, 0, `[${route.name}] 内置空库 check-empty-db 应通过: ${rOk.combined}`);
    assert.ok(rOk.stdout.includes(route.proj), `[${route.name}] 输出应包含项目名 ${route.proj}: ${rOk.stdout}`);
    assert.ok(rOk.stdout.includes(route.compose), `[${route.name}] 输出应包含 Compose 文件名 ${route.compose}: ${rOk.stdout}`);
    assert.ok(rOk.stdout.includes("lk_r6_empty"), `[${route.name}] 输出应包含目标库名 lk_r6_empty: ${rOk.stdout}`);

    const dcLog = fs.readFileSync(callLog, "utf8");
    assert.match(dcLog, new RegExp(`PROJ=${route.proj}\\|`), `[${route.name}] 必须通过环境变量 COMPOSE_PROJECT_NAME 透传项目名`);
    assert.match(dcLog, new RegExp(`-f [^ ]*${route.compose.replace(".", "\\.")}`), `[${route.name}] 应使用派生 Compose 文件`);
    assert.match(dcLog, /--env-file /, `[${route.name}] 应传递 --env-file`);
    assert.doesNotMatch(dcLog, /ARGS=.*(?:\s-p\s|--project-name)/, `[${route.name}] 绝不得往 dc_args 硬塞 -p / --project-name`);
    assertNoSecretLeak(rOk.combined, `R6.1 ${route.name}`);
  }

  // 2) 真实内置非空库（含 2 张表）→ exit 1 并报告表数 2
  const nonEmptyEnv = path.join(caseDir, "nonempty.env");
  writeLF(
    nonEmptyEnv,
    makeEnvContent({
      projectName: "lk_proj_nonempty",
      pgDb: "lk_r6_nonempty",
      pgDsn: `postgres://lk_u:${secMain}@postgres:5432/lk_r6_nonempty?sslmode=disable`,
    }),
  );
  const pgMock = makePgDockerMock(path.join(caseDir, "pgmock"), pgBuiltinName);
  const rNonEmpty = runBash(
    `export PATH="${toPosixPath(pgMock)}:$PATH"; "${toPosixPath(CTL_PATH)}" check-empty-db`,
    { ENV_FILE: toPosixPath(nonEmptyEnv) },
  );
  assert.notEqual(rNonEmpty.status, 0, "内置非空库 check-empty-db 必须返回非零");
  assert.match(rNonEmpty.combined, /2/, "报错应报告实际表数 2");

  // 3) 查询失败与非纯整数输出 → 全部 exit 1
  for (const badCase of [
    { label: "psql失败", body: 'echo "connection failed" >&2; exit 2' },
    { label: "非整数文本", body: 'echo "not-a-number"; exit 0' },
    { label: "空输出", body: 'echo ""; exit 0' },
    { label: "多行输出", body: 'printf "0\\n1\\n"; exit 0' },
  ]) {
    const bDir = fs.mkdtempSync(path.join(caseDir, "bad-q-"));
    makeExecScript(
      path.join(bDir, "docker"),
      `#!/usr/bin/env bash
if [[ "$1" == "compose" ]]; then
  shift
  while [[ "$1" == "-f" || "$1" == "--env-file" ]]; do shift 2; done
  if [[ "$1" == "ps" && "$2" == "--status" && "$3" == "running" ]]; then echo "postgres"; exit 0; fi
  if [[ "$1" == "exec" && "$*" == *"information_schema.tables"* ]]; then
    ${badCase.body}
  fi
  exit 0
fi
exit 0
`,
    );
    const rBad = runBash(
      `export PATH="${toPosixPath(bDir)}:$PATH"; "${toPosixPath(CTL_PATH)}" check-empty-db`,
      { ENV_FILE: toPosixPath(nonEmptyEnv) },
    );
    assert.notEqual(rBad.status, 0, `[${badCase.label}] 必须返回非零并停止恢复`);
  }

  // 4) 外接库模式 → 拒绝并打印手工空库核验 SQL 指引，零密码泄漏
  const extEnv = path.join(caseDir, "ext.env");
  writeLF(
    extEnv,
    makeEnvContent({
      pgDb: "lk_ext_app",
      pgDsn: `postgres://lk_ext_u:${secMain}@external-pg.internal:5432/lk_ext_app?sslmode=require`,
    }),
  );
  const rExt = runBash(
    `export PATH="${toPosixPath(pgMock)}:$PATH"; "${toPosixPath(CTL_PATH)}" check-empty-db`,
    { ENV_FILE: toPosixPath(extEnv) },
  );
  assert.notEqual(rExt.status, 0, "外接库 check-empty-db 必须拒绝");
  assert.match(rExt.combined, /information_schema\.tables/, "外接库拒绝输出必须包含手工核验 SQL");
  assert.match(rExt.combined, /PGPASSFILE/, "外接库拒绝输出必须包含 0600 PGPASSFILE 指引");
  assertNoSecretLeak(rExt.combined, "R6.1 外接库");
});

test("R6.2. restore --require-empty 在非空库阻止覆盖、空库成功还原，且不破坏既有不带标志的覆盖恢复", () => {
  const caseDir = fs.mkdtempSync(path.join(tmpRoot, "r6-restore-"));
  const pgMock = makePgDockerMock(caseDir, pgBuiltinName);

  const bkpNonEmpty = makeBackupFixture(path.join(caseDir, "bkp-ne"), "ne-restore", {
    mode: "builtin",
    source_host: "postgres",
    source_port: "5432",
    database: "lk_r6_nonempty",
  });
  const envNonEmpty = path.join(caseDir, "ne.env");
  writeLF(
    envNonEmpty,
    makeEnvContent({
      pgDb: "lk_r6_nonempty",
      pgDsn: `postgres://lk_u:${secMain}@postgres:5432/lk_r6_nonempty?sslmode=disable`,
    }),
  );

  // 1) 非空库 + --require-empty → 拒绝，不执行 pg_restore，原数据 existing_one 保持 42
  const rDenyNe = runBash(
    `export PATH="${toPosixPath(pgMock)}:$PATH"; CONFIRM_RESTORE=YES "${toPosixPath(CTL_PATH)}" restore "${toPosixPath(bkpNonEmpty.dumpPath)}" --require-empty`,
    { ENV_FILE: toPosixPath(envNonEmpty) },
  );
  assert.notEqual(rDenyNe.status, 0, "非空库传 --require-empty 必须拒绝恢复");
  assert.match(rDenyNe.combined, /2|非空/);
  assert.equal(psqlExec(pgBuiltinName, "lk_u", "lk_r6_nonempty", "SELECT id FROM existing_one;"), "42", "原数据不得被破坏");

  // 2) 空库 + --require-empty → 通过并成功还原 seed_marker=SEED_OK
  psqlExec(pgBuiltinName, "lk_u", "lk_r6_empty", "DROP TABLE IF EXISTS seed_marker;");
  const bkpEmpty = makeBackupFixture(path.join(caseDir, "bkp-empty"), "empty-restore", {
    mode: "builtin",
    source_host: "postgres",
    source_port: "5432",
    database: "lk_r6_empty",
  });
  const envEmpty = path.join(caseDir, "empty.env");
  writeLF(
    envEmpty,
    makeEnvContent({
      pgDb: "lk_r6_empty",
      pgDsn: `postgres://lk_u:${secMain}@postgres:5432/lk_r6_empty?sslmode=disable`,
    }),
  );
  const rOkEmpty = runBash(
    `export PATH="${toPosixPath(pgMock)}:$PATH"; CONFIRM_RESTORE=YES "${toPosixPath(CTL_PATH)}" restore "${toPosixPath(bkpEmpty.dumpPath)}" --require-empty`,
    { ENV_FILE: toPosixPath(envEmpty) },
  );
  assert.equal(rOkEmpty.status, 0, `空库 --require-empty 应恢复成功: ${rOkEmpty.combined}`);
  assert.equal(psqlExec(pgBuiltinName, "lk_u", "lk_r6_empty", "SELECT val FROM seed_marker;"), "SEED_OK");

  // 3) 同一非空库不传 --require-empty → 既有覆盖恢复仍正常工作
  const rOverwrite = runBash(
    `export PATH="${toPosixPath(pgMock)}:$PATH"; CONFIRM_RESTORE=YES "${toPosixPath(CTL_PATH)}" restore "${toPosixPath(bkpEmpty.dumpPath)}"`,
    { ENV_FILE: toPosixPath(envEmpty) },
  );
  assert.equal(rOverwrite.status, 0, `不传 --require-empty 的既有覆盖恢复应继续通过: ${rOverwrite.combined}`);
  assert.equal(psqlExec(pgBuiltinName, "lk_u", "lk_r6_empty", "SELECT val FROM seed_marker;"), "SEED_OK");
});
