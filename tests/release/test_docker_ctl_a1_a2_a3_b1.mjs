#!/usr/bin/env node
/**
 * Linketic v1.2.3 复查修复（A1 / A2 / A3 / B1）TDD 回归测试
 *
 * 覆盖范围：
 * - A1 (P1): 统一 verify_backup_artifact 强校验、目录拒绝、--sha256/EXPECTED_SHA256、
 *            .meta.json 字段/文件名/SHA-256/库名/模式拦截、空库零写入、三路线派生脚本
 * - A2 (P1): USE_GATEWAY 显式区分、init-env --gateway、cmd_up 持久化 GATEWAY_MODE=tls (0600)、
 *            detect_running_gateway_mode、resolve_gateway_mode 冲突拦截与 ALLOW_GATEWAY_MODE_SWITCH=YES
 * - A3 (P1): semver_lt、check_rollback_compatibility (v10->v9 兼容窗口与超窗拦截)、
 *            wait_stack_ready GATEWAY_PROBE_CACERT 与 <1.2.3 TLS 4 项严格兼容探针、
 *            真实 v1.2.1 (308) 与 v1.2.3 (200 ok) 容器 healthcheck 实测
 * - B1 (P2): 同秒连续（成功+成功、成功+失败）与并行（成功+成功、成功+失败）原子临时文件与硬链接发布、
 *            第一份归档与清单零破坏且零 .tmp 残留
 *
 * 安全红线：
 * - 仅使用随机命名隔离临时容器、临时网络与临时目录，并在 after 中强制清理
 * - 严禁触碰任何已有容器、卷、网络、历史 Tag/镜像
 * - 所有测试密码随机生成并全程断言输出与清单零密码泄漏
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
const ENV_EXAMPLE_PATH = path.join(ROOT, "ops", "docker", "base", ".env.docker.example");

const PG_IMAGE = "postgres:16-alpine";
const IMG_121 = "linketic/linketic:1.2.1";
const IMG_123 = "linketic/linketic:1.2.3";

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

function makeExecScript(filePath, content) {
  writeLF(filePath, content);
  try {
    fs.chmodSync(filePath, 0o755);
  } catch {
    // Windows 下忽略
  }
}

function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function hasDockerImage(img) {
  return spawnSync("docker", ["image", "inspect", img], { stdio: "ignore" }).status === 0;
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
      `openssl req -x509 -new -nodes -key "${d}/ca.key" -sha256 -days 2 -subj "/CN=LinketicA3TestCA" -out "${d}/ca.crt"`,
      `openssl genrsa -out "${d}/srv.key" 2048`,
      `openssl req -new -key "${d}/srv.key" -subj "/CN=${hosts[0]}" -out "${d}/srv.csr"`,
      `openssl x509 -req -in "${d}/srv.csr" -CA "${d}/ca.crt" -CAkey "${d}/ca.key" -CAcreateserial -out "${d}/srv.crt" -days 2 -sha256 -extfile "${d}/ext.cnf"`,
    ].join(" && "),
  );
  if (res.status !== 0) {
    throw new Error(`生成多 SAN 测试证书失败: ${res.combined}`);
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
  for (let i = 0; i < 50; i++) {
    const r = spawnSync("docker", ["exec", containerName, "pg_isready", "-U", user, "-d", db], { stdio: "ignore" });
    if (r.status === 0) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
  }
  throw new Error(`隔离 PG 容器 ${containerName} 未就绪`);
}

let tmpRoot = "";
let randId = "";
let pgNet = "";
let pgSrcName = "";
let pgRestoreTargetName = "";
let pgExtName = "";
let hcContainers = [];
let realDockerPosix = "";

const secSrc = `LK_A1_SRC_${crypto.randomBytes(10).toString("hex")}`;
const secTgt = `LK_A1_TGT_${crypto.randomBytes(10).toString("hex")}`;
const secExt = `LK_A1_EXT_${crypto.randomBytes(10).toString("hex")}`;
const allSecrets = [secSrc, secTgt, secExt];

function assertNoSecretLeak(text, label) {
  for (const s of allSecrets) {
    assert.ok(!text.includes(s), `${label} 泄漏了测试密码哨兵！`);
  }
}

function makePgRoutingDockerMock(dir, targetContainerName, extraLogic = "") {
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  makeExecScript(
    path.join(binDir, "docker"),
    `#!/usr/bin/env bash
${extraLogic}
if [[ "$1" == "compose" ]]; then
  shift
  while [[ "$1" == "-f" || "$1" == "--env-file" ]]; do shift 2; done
  if [[ "$1" == "ps" && "$2" == "--status" && "$3" == "running" && "$4" == "--services" ]]; then
    echo "postgres"
    exit 0
  fi
  if [[ "$1" == "ps" && "$*" == *"gateway"* ]]; then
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
  if [[ "$1" == "config" ]]; then
    exit 0
  fi
  exit 0
fi
exec "${realDockerPosix}" "$@"
`,
  );
  return binDir;
}

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lk-v124-tdd-"));
  randId = crypto.randomBytes(4).toString("hex");
  realDockerPosix = runBash("command -v docker").stdout.trim();

  assert.ok(hasDockerImage(PG_IMAGE), `缺少镜像 ${PG_IMAGE}`);
  pgNet = `lk-tdd-net-${randId}`;
  pgSrcName = `lk-tdd-pgsrc-${randId}`;
  pgRestoreTargetName = `lk-tdd-pgtgt-${randId}`;
  pgExtName = `lk-tdd-pgext-${randId}`;

  execFileSync("docker", ["network", "create", pgNet], { stdio: "pipe" });

  // 源内置 PG 容器：含 lk_db_app (写 FIRST) 与 lk_db_second (写 SECOND) 与 lk_db_b1 (B1 备份演练)
  execFileSync(
    "docker",
    [
      "run", "-d", "--name", pgSrcName, "--network", pgNet, "--network-alias", "pg-src",
      "-e", "POSTGRES_USER=lk_u", "-e", `POSTGRES_PASSWORD=${secSrc}`, "-e", "POSTGRES_DB=lk_db_app",
      PG_IMAGE,
    ],
    { stdio: "pipe" },
  );
  // 还原目标内置 PG 容器：含同名空库 lk_db_app（零表），以及 schema 兼容测试库 lk_schema_db
  execFileSync(
    "docker",
    [
      "run", "-d", "--name", pgRestoreTargetName, "--network", pgNet, "--network-alias", "pg-tgt",
      "-e", "POSTGRES_USER=lk_u", "-e", `POSTGRES_PASSWORD=${secTgt}`, "-e", "POSTGRES_DB=lk_db_app",
      PG_IMAGE,
    ],
    { stdio: "pipe" },
  );
  // 外接 PG 容器
  execFileSync(
    "docker",
    [
      "run", "-d", "--name", pgExtName, "--network", pgNet, "--network-alias", "external-pg",
      "-e", "POSTGRES_USER=lk_ext_u", "-e", `POSTGRES_PASSWORD=${secExt}`, "-e", "POSTGRES_DB=lk_ext_db",
      PG_IMAGE,
    ],
    { stdio: "pipe" },
  );

  waitPgReady(pgSrcName, "lk_u", "lk_db_app");
  waitPgReady(pgRestoreTargetName, "lk_u", "lk_db_app");
  waitPgReady(pgExtName, "lk_ext_u", "lk_ext_db");

  psqlExec(pgSrcName, "lk_u", "lk_db_app", "CREATE TABLE marker (val text PRIMARY KEY); INSERT INTO marker VALUES ('FIRST');");
  psqlExec(pgSrcName, "lk_u", "lk_db_app", "CREATE DATABASE lk_db_second;");
  psqlExec(pgSrcName, "lk_u", "lk_db_second", "CREATE TABLE marker (val text PRIMARY KEY); INSERT INTO marker VALUES ('SECOND');");
  psqlExec(pgSrcName, "lk_u", "lk_db_app", "CREATE DATABASE lk_db_b1;");
  psqlExec(pgSrcName, "lk_u", "lk_db_b1", "CREATE TABLE b1_data (tag text PRIMARY KEY); INSERT INTO b1_data VALUES ('B1_V1');");

  psqlExec(pgRestoreTargetName, "lk_u", "lk_db_app", "CREATE DATABASE lk_schema_db;");
  psqlExec(
    pgRestoreTargetName,
    "lk_u",
    "lk_schema_db",
    "CREATE TABLE goose_db_version (id serial PRIMARY KEY, version_id bigint NOT NULL, is_applied boolean NOT NULL, tstamp timestamp DEFAULT now()); INSERT INTO goose_db_version (version_id, is_applied) VALUES (0, true), (9, true), (10, true);",
  );

  psqlExec(pgExtName, "lk_ext_u", "lk_ext_db", "CREATE TABLE marker (val text PRIMARY KEY); INSERT INTO marker VALUES ('FROM_EXT');");
});

after(() => {
  for (const c of [pgSrcName, pgRestoreTargetName, pgExtName, ...hcContainers]) {
    if (c) spawnSync("docker", ["rm", "-f", c], { stdio: "ignore" });
  }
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
// 00. 换行符与安全守卫
// ============================================================================
test("00. 目标运维脚本与配置均为纯 LF 且严禁 curl -k / --insecure", () => {
  for (const f of [CTL_PATH, GW_COMPOSE_PATH, ENV_EXAMPLE_PATH]) {
    const raw = fs.readFileSync(f, "utf8");
    assert.equal(raw.includes("\r\n"), false, `${f} 不得包含 CRLF`);
  }
  const ctlActive = fs
    .readFileSync(CTL_PATH, "utf8")
    .split("\n")
    .filter((l) => !/^\s*#/.test(l))
    .join("\n");
  assert.doesNotMatch(ctlActive, /\bcurl\b[^\n]*(\s-k\b|--insecure\b)/, "docker-ctl.sh 严禁使用 curl -k / --insecure");
});

// ============================================================================
// A1 · P1 · 统一备份归档与 .meta.json 强校验
// ============================================================================
test("A1.1. 存在 verify_backup_artifact 并拒绝目录路径、空文件、损坏归档与坏清单", () => {
  const raw = fs.readFileSync(CTL_PATH, "utf8");
  assert.match(raw, /verify_backup_artifact\s*\(\)/, "docker-ctl.sh 必须定义统一函数 verify_backup_artifact");

  const caseDir = fs.mkdtempSync(path.join(tmpRoot, "a1-unit-"));
  const subDir = path.join(caseDir, "some-dir");
  fs.mkdirSync(subDir, { recursive: true });
  const envFile = path.join(caseDir, ".env");
  writeLF(
    envFile,
    [
      `LINKETIC_IMAGE=${IMG_123}`,
      "COMPOSE_PROFILES=builtin-postgres",
      "POSTGRES_USER=lk_u",
      "POSTGRES_DB=lk_db_app",
      `POSTGRES_PASSWORD=${secTgt}`,
      `POSTGRES_DSN=postgres://lk_u:${secTgt}@postgres:5432/lk_db_app?sslmode=disable`,
    ].join("\n"),
  );
  const mockBin = makePgRoutingDockerMock(caseDir, pgRestoreTargetName);
  const pathPrefix = `export PATH="${toPosixPath(mockBin)}:$PATH"; `;

  for (const route of [
    { name: "linux", compose: "docker-compose.yml" },
    { name: "bt", compose: "docker-compose.bt.yml" },
    { name: "1panel", compose: "docker-compose.1panel.yml" },
  ]) {
    const rDir = path.join(caseDir, route.name);
    const rCtl = path.join(rDir, "docker-ctl.sh");
    makeExecScript(rCtl, deriveRouteCtl(route.compose));

    // 目录路径必须全部拒绝并提示传入 .dump 普通文件
    const rVerifyDir = runBash(
      `${pathPrefix}"${toPosixPath(rCtl)}" verify-backup "${toPosixPath(subDir)}"`,
      { ENV_FILE: toPosixPath(envFile) },
    );
    assert.notEqual(rVerifyDir.status, 0, `[${route.name}] verify-backup 必须拒绝目录`);
    assert.match(rVerifyDir.combined, /\.dump|目录/, `[${route.name}] 应提示传入 .dump 普通文件`);

    const rRestoreDir = runBash(
      `${pathPrefix}CONFIRM_RESTORE=YES "${toPosixPath(rCtl)}" restore "${toPosixPath(subDir)}"`,
      { ENV_FILE: toPosixPath(envFile) },
    );
    assert.notEqual(rRestoreDir.status, 0, `[${route.name}] restore 必须拒绝目录`);
    assert.match(rRestoreDir.combined, /\.dump|目录/, `[${route.name}] restore 应提示传入 .dump 普通文件`);

    const rUpgDir = runBash(
      `${pathPrefix}"${toPosixPath(rCtl)}" upgrade linketic/linketic:1.2.4 --external-backup "${toPosixPath(subDir)}"`,
      { ENV_FILE: toPosixPath(envFile) },
    );
    assert.notEqual(rUpgDir.status, 0, `[${route.name}] upgrade --external-backup 必须拒绝目录`);
    assert.match(rUpgDir.combined, /\.dump|目录/, `[${route.name}] upgrade 应提示传入 .dump 普通文件`);
  }

  // 空文件与损坏归档
  const emptyDump = path.join(caseDir, "empty.dump");
  fs.writeFileSync(emptyDump, "");
  const badDump = path.join(caseDir, "corrupt.dump");
  fs.writeFileSync(badDump, "NOT_A_PG_DUMP_ARCHIVE_CORRUPT_BYTES");

  const rEmpty = runBash(
    `${pathPrefix}"${toPosixPath(CTL_PATH)}" verify-backup "${toPosixPath(emptyDump)}"`,
    { ENV_FILE: toPosixPath(envFile) },
  );
  assert.notEqual(rEmpty.status, 0, "空归档必须失败");

  const rBad = runBash(
    `${pathPrefix}"${toPosixPath(CTL_PATH)}" verify-backup "${toPosixPath(badDump)}"`,
    { ENV_FILE: toPosixPath(envFile) },
  );
  assert.notEqual(rBad.status, 0, "损坏归档必须失败");

  // 坏 .meta.json 字段拦截（mode 非法 / source_port 非数字 / file 名不符）
  const goodFixtureDir = path.join(caseDir, "good-fixture");
  fs.mkdirSync(goodFixtureDir, { recursive: true });
  const fxDump = path.join(goodFixtureDir, "fx.dump");
  const dumpBin = execFileSync("docker", ["exec", pgSrcName, "pg_dump", "-U", "lk_u", "-d", "lk_db_app", "-Fc"]);
  fs.writeFileSync(fxDump, dumpBin);
  const fxSha = sha256File(fxDump);
  const fxMeta = path.join(goodFixtureDir, "fx.meta.json");

  const badMetas = [
    { label: "mode非法", obj: { mode: "weird", source_host: "postgres", source_port: "5432", database: "lk_db_app", created_at: "20261227T200000Z", sha256: fxSha, file: "fx.dump" } },
    { label: "source_port非数字", obj: { mode: "builtin", source_host: "postgres", source_port: "abc", database: "lk_db_app", created_at: "20261227T200000Z", sha256: fxSha, file: "fx.dump" } },
    { label: "file字段不符", obj: { mode: "builtin", source_host: "postgres", source_port: "5432", database: "lk_db_app", created_at: "20261227T200000Z", sha256: fxSha, file: "other.dump" } },
  ];
  for (const bm of badMetas) {
    writeLF(fxMeta, JSON.stringify(bm.obj) + "\n");
    const rBm = runBash(
      `${pathPrefix}"${toPosixPath(CTL_PATH)}" verify-backup "${toPosixPath(fxDump)}"`,
      { ENV_FILE: toPosixPath(envFile) },
    );
    assert.notEqual(rBm.status, 0, `坏清单（${bm.label}）必须被拒绝`);
  }
});

test("A1.2. 真实 PG 实测：有效归档还原 FIRST、调包 SECOND 全面拦截零写入、缺清单三分支、错库名、--standalone 与外部库保护（3 路线）", () => {
  const caseDir = fs.mkdtempSync(path.join(tmpRoot, "a1-live-"));
  const bkpSrcDir = path.join(caseDir, "bkp-first");
  const bkpSecDir = path.join(caseDir, "bkp-second");
  const bkpExtDir = path.join(caseDir, "bkp-ext");
  fs.mkdirSync(bkpSrcDir, { recursive: true });
  fs.mkdirSync(bkpSecDir, { recursive: true });
  fs.mkdirSync(bkpExtDir, { recursive: true });

  const envSrcFirst = path.join(caseDir, "src-first.env");
  writeLF(
    envSrcFirst,
    [
      `LINKETIC_IMAGE=${IMG_123}`,
      "COMPOSE_PROFILES=builtin-postgres",
      "POSTGRES_USER=lk_u",
      "POSTGRES_DB=lk_db_app",
      `POSTGRES_PASSWORD=${secSrc}`,
      `POSTGRES_DSN=postgres://lk_u:${secSrc}@postgres:5432/lk_db_app?sslmode=disable`,
    ].join("\n"),
  );
  const envSrcSecond = path.join(caseDir, "src-second.env");
  writeLF(
    envSrcSecond,
    [
      `LINKETIC_IMAGE=${IMG_123}`,
      "COMPOSE_PROFILES=builtin-postgres",
      "POSTGRES_USER=lk_u",
      "POSTGRES_DB=lk_db_second",
      `POSTGRES_PASSWORD=${secSrc}`,
      `POSTGRES_DSN=postgres://lk_u:${secSrc}@postgres:5432/lk_db_second?sslmode=disable`,
    ].join("\n"),
  );
  const envTgt = path.join(caseDir, "tgt.env");
  writeLF(
    envTgt,
    [
      `LINKETIC_IMAGE=${IMG_123}`,
      "COMPOSE_PROFILES=builtin-postgres",
      "POSTGRES_USER=lk_u",
      "POSTGRES_DB=lk_db_app",
      `POSTGRES_PASSWORD=${secTgt}`,
      `POSTGRES_DSN=postgres://lk_u:${secTgt}@postgres:5432/lk_db_app?sslmode=disable`,
    ].join("\n"),
  );
  const envWrongDb = path.join(caseDir, "wrong-db.env");
  writeLF(
    envWrongDb,
    [
      `LINKETIC_IMAGE=${IMG_123}`,
      "COMPOSE_PROFILES=builtin-postgres",
      "POSTGRES_USER=lk_u",
      "POSTGRES_DB=lk_other_db",
      `POSTGRES_PASSWORD=${secTgt}`,
      `POSTGRES_DSN=postgres://lk_u:${secTgt}@postgres:5432/lk_other_db?sslmode=disable`,
    ].join("\n"),
  );
  const envExt = path.join(caseDir, "ext.env");
  writeLF(
    envExt,
    [
      `LINKETIC_IMAGE=${IMG_123}`,
      "COMPOSE_PROFILES=builtin-postgres",
      "POSTGRES_USER=lk_u",
      "POSTGRES_DB=lk_db_app",
      `POSTGRES_PASSWORD=${secTgt}`,
      `POSTGRES_DSN=postgres://lk_ext_u:${secExt}@external-pg:5432/lk_ext_db?sslmode=disable`,
    ].join("\n"),
  );

  const srcBin = makePgRoutingDockerMock(path.join(caseDir, "mock-src"), pgSrcName);
  const upCallLog = path.join(caseDir, "upgrade-up.log");
  const tgtBin = makePgRoutingDockerMock(
    path.join(caseDir, "mock-tgt"),
    pgRestoreTargetName,
    `if [[ "$1" == "compose" && "$*" == *" up "* ]]; then echo "UP:$*" >> "${toPosixPath(upCallLog)}"; fi`,
  );

  // 1) 从源容器备份 FIRST、SECOND 与外部库
  const b1 = runBash(
    `export PATH="${toPosixPath(srcBin)}:$PATH"; "${toPosixPath(CTL_PATH)}" backup "${toPosixPath(bkpSrcDir)}"`,
    { ENV_FILE: toPosixPath(envSrcFirst), DOCKER_BACKUP_NETWORK: pgNet },
  );
  assert.equal(b1.status, 0, `备份 FIRST 失败: ${b1.combined}`);
  assertNoSecretLeak(b1.combined, "A1 备份 FIRST");

  const b2 = runBash(
    `export PATH="${toPosixPath(srcBin)}:$PATH"; "${toPosixPath(CTL_PATH)}" backup "${toPosixPath(bkpSecDir)}"`,
    { ENV_FILE: toPosixPath(envSrcSecond), DOCKER_BACKUP_NETWORK: pgNet },
  );
  assert.equal(b2.status, 0, `备份 SECOND 失败: ${b2.combined}`);

  const bExt = runBash(
    `export PATH="${toPosixPath(tgtBin)}:$PATH"; "${toPosixPath(CTL_PATH)}" backup "${toPosixPath(bkpExtDir)}"`,
    { ENV_FILE: toPosixPath(envExt), DOCKER_BACKUP_NETWORK: pgNet },
  );
  assert.equal(bExt.status, 0, `备份外部库失败: ${bExt.combined}`);

  const firstDump = path.join(bkpSrcDir, fs.readdirSync(bkpSrcDir).find((f) => f.endsWith(".dump")));
  const firstMeta = path.join(bkpSrcDir, fs.readdirSync(bkpSrcDir).find((f) => f.endsWith(".meta.json")));
  const secondDump = path.join(bkpSecDir, fs.readdirSync(bkpSecDir).find((f) => f.endsWith(".dump")));
  const extDump = path.join(bkpExtDir, fs.readdirSync(bkpExtDir).find((f) => f.endsWith(".dump")));
  const firstSha = sha256File(firstDump);
  const secondSha = sha256File(secondDump);
  assert.notEqual(firstSha, secondSha, "FIRST 与 SECOND 归档摘要必须不同");

  const resetEmptyTargetDb = () => {
    psqlExec(pgRestoreTargetName, "lk_u", "lk_db_app", "DROP TABLE IF EXISTS marker;");
  };
  const countTargetTables = () =>
    Number(
      psqlExec(
        pgRestoreTargetName,
        "lk_u",
        "lk_db_app",
        "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public';",
      ),
    );

  // 2) 有效归档：verify-backup 通过 + restore 还原空库查得 FIRST
  resetEmptyTargetDb();
  assert.equal(countTargetTables(), 0, "空库初始表数应为 0");
  const rValidVerify = runBash(
    `export PATH="${toPosixPath(tgtBin)}:$PATH"; "${toPosixPath(CTL_PATH)}" verify-backup "${toPosixPath(firstDump)}"`,
    { ENV_FILE: toPosixPath(envTgt) },
  );
  assert.equal(rValidVerify.status, 0, `有效归档 verify-backup 失败: ${rValidVerify.combined}`);

  const rValidRestore = runBash(
    `export PATH="${toPosixPath(tgtBin)}:$PATH"; CONFIRM_RESTORE=YES "${toPosixPath(CTL_PATH)}" restore "${toPosixPath(firstDump)}"`,
    { ENV_FILE: toPosixPath(envTgt) },
  );
  assert.equal(rValidRestore.status, 0, `有效归档 restore 失败: ${rValidRestore.combined}`);
  assert.equal(psqlExec(pgRestoreTargetName, "lk_u", "lk_db_app", "SELECT val FROM marker;"), "FIRST");

  // 3) 调包攻击：同名文件换成 SECOND，保留原 first.meta.json → 3 套派生脚本均拦截 verify-backup / restore / upgrade --external-backup 且空库零写入
  const swapDir = path.join(caseDir, "swapped");
  fs.mkdirSync(swapDir, { recursive: true });
  const swappedDump = path.join(swapDir, path.basename(firstDump));
  const swappedMeta = path.join(swapDir, path.basename(firstMeta));
  fs.copyFileSync(secondDump, swappedDump);
  fs.copyFileSync(firstMeta, swappedMeta);

  for (const route of [
    { name: "linux", compose: "docker-compose.yml" },
    { name: "bt", compose: "docker-compose.bt.yml" },
    { name: "1panel", compose: "docker-compose.1panel.yml" },
  ]) {
    resetEmptyTargetDb();
    const rCtl = path.join(caseDir, `ctl-${route.name}.sh`);
    makeExecScript(rCtl, deriveRouteCtl(route.compose));
    const rEnv = path.join(caseDir, `env-upg-${route.name}.env`);
    fs.copyFileSync(envTgt, rEnv);
    const beforeEnvText = fs.readFileSync(rEnv, "utf8");

    const vRes = runBash(
      `export PATH="${toPosixPath(tgtBin)}:$PATH"; "${toPosixPath(rCtl)}" verify-backup "${toPosixPath(swappedDump)}"`,
      { ENV_FILE: toPosixPath(rEnv) },
    );
    assert.notEqual(vRes.status, 0, `[${route.name}] 调包归档 verify-backup 必须中止`);
    assert.ok(
      vRes.combined.includes(firstSha.slice(0, 12)) && vRes.combined.includes(secondSha.slice(0, 12)),
      `[${route.name}] verify-backup 必须打印清单摘要前缀与实际摘要前缀: ${vRes.combined}`,
    );

    const restRes = runBash(
      `export PATH="${toPosixPath(tgtBin)}:$PATH"; CONFIRM_RESTORE=YES "${toPosixPath(rCtl)}" restore "${toPosixPath(swappedDump)}"`,
      { ENV_FILE: toPosixPath(rEnv) },
    );
    assert.notEqual(restRes.status, 0, `[${route.name}] 调包归档 restore 必须中止`);
    assert.ok(
      restRes.combined.includes(firstSha.slice(0, 12)) && restRes.combined.includes(secondSha.slice(0, 12)),
      `[${route.name}] restore 必须打印清单摘要前缀与实际摘要前缀: ${restRes.combined}`,
    );
    assert.equal(countTargetTables(), 0, `[${route.name}] 调包归档 restore 后空库必须零写入`);

    const upgRes = runBash(
      `export PATH="${toPosixPath(tgtBin)}:$PATH"; "${toPosixPath(rCtl)}" upgrade linketic/linketic:1.2.4 --external-backup "${toPosixPath(swappedDump)}"`,
      { ENV_FILE: toPosixPath(rEnv) },
    );
    assert.notEqual(upgRes.status, 0, `[${route.name}] 调包归档 upgrade --external-backup 必须中止`);
    assert.ok(
      upgRes.combined.includes(firstSha.slice(0, 12)) && upgRes.combined.includes(secondSha.slice(0, 12)),
      `[${route.name}] upgrade 必须打印清单摘要前缀与实际摘要前缀: ${upgRes.combined}`,
    );
    assert.equal(fs.readFileSync(rEnv, "utf8"), beforeEnvText, `[${route.name}] upgrade 中止后不得修改 .env`);
    assert.equal(fs.existsSync(upCallLog), false, `[${route.name}] upgrade 校验失败前绝不得执行 docker compose up`);
    assert.equal(countTargetTables(), 0, `[${route.name}] upgrade 中止后空库必须零写入`);
    assertNoSecretLeak(`${vRes.combined}\n${restRes.combined}\n${upgRes.combined}`, `A1 [${route.name}] 调包`);
  }

  // 4) 缺 .meta.json 三种分支
  const orphanDir = path.join(caseDir, "orphan");
  fs.mkdirSync(orphanDir, { recursive: true });
  const orphanDump = path.join(orphanDir, "legacy-backup.dump");
  fs.copyFileSync(firstDump, orphanDump);

  // 4a) verify-backup 无清单无 --sha256 → 仅警告放行
  const rOrphanWarn = runBash(
    `export PATH="${toPosixPath(tgtBin)}:$PATH"; "${toPosixPath(CTL_PATH)}" verify-backup "${toPosixPath(orphanDump)}"`,
    { ENV_FILE: toPosixPath(envTgt) },
  );
  assert.equal(rOrphanWarn.status, 0, `无清单 verify-backup 应警告放行: ${rOrphanWarn.combined}`);
  assert.match(rOrphanWarn.combined, /仅完成归档可读性检查.*--sha256/);

  // 4b) verify-backup 无清单 + 正确 --sha256 及 EXPECTED_SHA256 环境变量 → 通过并明确打印独立 SHA-256 校验通过
  const rOrphanShaOk = runBash(
    `export PATH="${toPosixPath(tgtBin)}:$PATH"; "${toPosixPath(CTL_PATH)}" verify-backup "${toPosixPath(orphanDump)}" --sha256 "${firstSha.toUpperCase()}"`,
    { ENV_FILE: toPosixPath(envTgt) },
  );
  assert.equal(rOrphanShaOk.status, 0, `无清单 + 正确 --sha256 应通过: ${rOrphanShaOk.combined}`);
  assert.match(rOrphanShaOk.combined, /归档可读且独立 SHA-256 校验通过/);

  const rOrphanEnvShaOk = runBash(
    `export PATH="${toPosixPath(tgtBin)}:$PATH"; "${toPosixPath(CTL_PATH)}" verify-backup "${toPosixPath(orphanDump)}"`,
    { ENV_FILE: toPosixPath(envTgt), EXPECTED_SHA256: firstSha },
  );
  assert.equal(rOrphanEnvShaOk.status, 0, `无清单 + EXPECTED_SHA256 环境变量应通过: ${rOrphanEnvShaOk.combined}`);
  assert.match(rOrphanEnvShaOk.combined, /归档可读且独立 SHA-256 校验通过/);

  // 4c) verify-backup 无清单 + 错误 --sha256 → 拒绝
  const rOrphanShaBad = runBash(
    `export PATH="${toPosixPath(tgtBin)}:$PATH"; "${toPosixPath(CTL_PATH)}" verify-backup "${toPosixPath(orphanDump)}" --sha256 "${secondSha}"`,
    { ENV_FILE: toPosixPath(envTgt) },
  );
  assert.notEqual(rOrphanShaBad.status, 0, "无清单 + 错误 --sha256 必须失败");

  // 4d) restore 无清单无 --sha256 → 默认拒绝并打印人工核验路径，零写入
  resetEmptyTargetDb();
  const rOrphanRestoreDeny = runBash(
    `export PATH="${toPosixPath(tgtBin)}:$PATH"; CONFIRM_RESTORE=YES "${toPosixPath(CTL_PATH)}" restore "${toPosixPath(orphanDump)}"`,
    { ENV_FILE: toPosixPath(envTgt) },
  );
  assert.notEqual(rOrphanRestoreDeny.status, 0, "无清单无 --sha256 的 restore 必须默认拒绝");
  assert.match(rOrphanRestoreDeny.combined, /sha256sum/);
  assert.match(rOrphanRestoreDeny.combined, /pg_restore --list/);
  assert.match(rOrphanRestoreDeny.combined, /--sha256/);
  assert.match(rOrphanRestoreDeny.combined, /ALLOW_UNVERIFIED_ARCHIVE=YES/);
  assert.equal(countTargetTables(), 0, "拒绝后空库必须零写入");

  // 4e) upgrade --external-backup 无清单无 --sha256 → 默认拒绝
  const rOrphanUpgDeny = runBash(
    `export PATH="${toPosixPath(tgtBin)}:$PATH"; "${toPosixPath(CTL_PATH)}" upgrade linketic/linketic:1.2.4 --external-backup "${toPosixPath(orphanDump)}"`,
    { ENV_FILE: toPosixPath(envTgt) },
  );
  assert.notEqual(rOrphanUpgDeny.status, 0, "无清单无 --sha256 的 upgrade --external-backup 必须默认拒绝");
  assert.match(rOrphanUpgDeny.combined, /ALLOW_UNVERIFIED_ARCHIVE=YES/);

  // 4f) restore 无清单 + 正确 --sha256 → 通过并还原 FIRST
  const rOrphanRestoreOk = runBash(
    `export PATH="${toPosixPath(tgtBin)}:$PATH"; CONFIRM_RESTORE=YES "${toPosixPath(CTL_PATH)}" restore "${toPosixPath(orphanDump)}" --sha256 "${firstSha}"`,
    { ENV_FILE: toPosixPath(envTgt) },
  );
  assert.equal(rOrphanRestoreOk.status, 0, `无清单 + --sha256 应允许 restore: ${rOrphanRestoreOk.combined}`);
  assert.equal(psqlExec(pgRestoreTargetName, "lk_u", "lk_db_app", "SELECT val FROM marker;"), "FIRST");

  // 5) 错库名拒绝 & verify-backup --standalone 跨库离线检查
  const rWrongDbVerify = runBash(
    `export PATH="${toPosixPath(tgtBin)}:$PATH"; "${toPosixPath(CTL_PATH)}" verify-backup "${toPosixPath(firstDump)}"`,
    { ENV_FILE: toPosixPath(envWrongDb) },
  );
  assert.notEqual(rWrongDbVerify.status, 0, "错库名 verify-backup 必须拒绝");

  const rStandaloneVerify = runBash(
    `export PATH="${toPosixPath(tgtBin)}:$PATH"; "${toPosixPath(CTL_PATH)}" verify-backup --standalone "${toPosixPath(firstDump)}"`,
    { ENV_FILE: toPosixPath(path.join(caseDir, "non-existent.env")) },
  );
  assert.equal(rStandaloneVerify.status, 0, `verify-backup --standalone 应支持离线跨库检查: ${rStandaloneVerify.combined}`);

  const rWrongDbUpg = runBash(
    `export PATH="${toPosixPath(tgtBin)}:$PATH"; "${toPosixPath(CTL_PATH)}" upgrade linketic/linketic:1.2.4 --external-backup "${toPosixPath(firstDump)}"`,
    { ENV_FILE: toPosixPath(envWrongDb) },
  );
  assert.notEqual(rWrongDbUpg.status, 0, "错库名 upgrade --external-backup 必须拒绝");

  // 6) 外部库拒绝自动恢复（打印 0600 PGPASSFILE 手工命令）
  const rExtRestoreDeny = runBash(
    `export PATH="${toPosixPath(tgtBin)}:$PATH"; CONFIRM_RESTORE=YES "${toPosixPath(CTL_PATH)}" restore "${toPosixPath(extDump)}"`,
    { ENV_FILE: toPosixPath(envExt) },
  );
  assert.notEqual(rExtRestoreDeny.status, 0, "外部库必须拒绝自动恢复");
  assert.match(rExtRestoreDeny.combined, /PGPASSFILE/);
  assert.match(rExtRestoreDeny.combined, /0600/);
  assertNoSecretLeak(rExtRestoreDeny.combined, "A1 外部库拒恢复");
});

// ============================================================================
// A2 · P1 · 持久化网关模式与防意外切换保护
// ============================================================================
test("A2.1. init-env 支持 --gateway <internal|tls> 且 bt/1panel 严禁 tls", () => {
  const caseDir = fs.mkdtempSync(path.join(tmpRoot, "a2-init-"));
  const envTmpl = fs.readFileSync(ENV_EXAMPLE_PATH, "utf8").replace(/\r\n/g, "\n").replaceAll("__VERSION__", "1.2.4");

  // Linux 目录（含 docker-compose.gateway.yml）
  const linuxDir = path.join(caseDir, "linux");
  fs.mkdirSync(linuxDir, { recursive: true });
  writeLF(path.join(linuxDir, ".env.example"), envTmpl);
  writeLF(path.join(linuxDir, "docker-compose.yml"), "services:\n  gateway:\n    image: alpine\n");
  writeLF(path.join(linuxDir, "docker-compose.gateway.yml"), fs.readFileSync(GW_COMPOSE_PATH, "utf8"));
  const linuxCtl = path.join(linuxDir, "docker-ctl.sh");
  makeExecScript(linuxCtl, deriveRouteCtl("docker-compose.yml"));

  const rDef = runBash(`"${toPosixPath(linuxCtl)}" init-env --domain a2-def.example.com`, {}, 30000, ["USE_GATEWAY"]);
  assert.equal(rDef.status, 0, `linux init-env 默认应成功: ${rDef.combined}`);
  assert.match(fs.readFileSync(path.join(linuxDir, ".env"), "utf8"), /^GATEWAY_MODE=internal$/m);

  const rTls = runBash(
    `"${toPosixPath(linuxCtl)}" init-env --domain a2-tls.example.com --gateway tls --force`,
    {},
    30000,
    ["USE_GATEWAY"],
  );
  assert.equal(rTls.status, 0, `linux init-env --gateway tls 应成功: ${rTls.combined}`);
  assert.match(fs.readFileSync(path.join(linuxDir, ".env"), "utf8"), /^GATEWAY_MODE=tls$/m);

  // bt / 1panel（无 docker-compose.gateway.yml）
  for (const route of [
    { name: "bt", compose: "docker-compose.bt.yml" },
    { name: "1panel", compose: "docker-compose.1panel.yml" },
  ]) {
    const rDir = path.join(caseDir, route.name);
    fs.mkdirSync(rDir, { recursive: true });
    writeLF(path.join(rDir, ".env.example"), envTmpl);
    writeLF(path.join(rDir, route.compose), "services:\n  gateway:\n    image: alpine\n");
    const rCtl = path.join(rDir, "docker-ctl.sh");
    makeExecScript(rCtl, deriveRouteCtl(route.compose));

    const rDenyInit = runBash(
      `"${toPosixPath(rCtl)}" init-env --domain a2.example.com --gateway tls --force`,
      {},
      30000,
      ["USE_GATEWAY"],
    );
    assert.notEqual(rDenyInit.status, 0, `[${route.name}] init-env --gateway tls 必须报错`);

    writeLF(path.join(rDir, ".env"), "GATEWAY_MODE=tls\nLINKETIC_IMAGE=linketic/linketic:1.2.3\n");
    const rDenyUp = runBash(`"${toPosixPath(rCtl)}" up`, {}, 30000, ["USE_GATEWAY"]);
    assert.notEqual(rDenyUp.status, 0, `[${route.name}] .env 含 GATEWAY_MODE=tls 时 up 必须报错`);

    writeLF(path.join(rDir, ".env"), "GATEWAY_MODE=internal\nLINKETIC_IMAGE=linketic/linketic:1.2.3\n");
    const rDenyEnv = runBash(`"${toPosixPath(rCtl)}" up`, { USE_GATEWAY: "1" });
    assert.notEqual(rDenyEnv.status, 0, `[${route.name}] 显式 USE_GATEWAY=1 时 up 必须报错`);
  }
});

test("A2.2. detect_running_gateway_mode、up 写回 GATEWAY_MODE=tls、无 USE_GATEWAY 继承与冲突保护", async () => {
  const raw = fs.readFileSync(CTL_PATH, "utf8");
  assert.match(raw, /detect_running_gateway_mode\s*\(\)/, "必须实现 detect_running_gateway_mode");
  assert.match(raw, /resolve_gateway_mode\s*\(\)/, "必须实现 resolve_gateway_mode");

  const caseDir = fs.mkdtempSync(path.join(tmpRoot, "a2-flow-"));
  const linuxDir = path.join(caseDir, "linux");
  fs.mkdirSync(linuxDir, { recursive: true });
  writeLF(
    path.join(linuxDir, "docker-compose.yml"),
    fs.readFileSync(BASE_COMPOSE_PATH, "utf8").replace(/\r\n/g, "\n").replaceAll("__VERSION__", "1.2.3"),
  );
  writeLF(path.join(linuxDir, "docker-compose.gateway.yml"), fs.readFileSync(GW_COMPOSE_PATH, "utf8"));
  const linuxCtl = path.join(linuxDir, "docker-ctl.sh");
  makeExecScript(linuxCtl, deriveRouteCtl("docker-compose.yml"));
  const envFile = path.join(linuxDir, ".env");

  const writeMinimalEnv = (gwMode) => {
    writeLF(
      envFile,
      [
        "COMPOSE_PROJECT_NAME=lk_a2_test",
        `LINKETIC_IMAGE=${IMG_123}`,
        `GATEWAY_MODE=${gwMode}`,
        "GATEWAY_HTTP_PORT=18088",
        "WEB_ORIGIN=https://www.a2.test",
        "APP_ORIGIN=https://app.a2.test",
        "STAFF_ORIGIN=https://admin.a2.test",
        "SHORT_HOST=s.a2.test",
        "FILE_HOST=f.a2.test",
        "SESSION_SECRET=0123456789abcdef0123456789abcdef",
        "FIELD_ENCRYPTION_KEY=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        "ANALYTICS_DAILY_KEY=0123456789abcdef0123456789abcdef",
        "POSTGRES_USER=lk_u",
        "POSTGRES_DB=lk_db",
        `POSTGRES_PASSWORD=${secSrc}`,
        `POSTGRES_DSN=postgres://lk_u:${secSrc}@postgres:5432/lk_db?sslmode=disable`,
        "REDIS_PASSWORD=rdpass",
        "REDIS_URL=redis://:rdpass@redis:6379/0",
        "CLICKHOUSE_PASSWORD=chpass",
        "CLICKHOUSE_DSN=http://linketic:chpass@clickhouse:8123/linketic_analytics",
        "MINIO_ROOT_USER=lk_s3",
        "MINIO_ROOT_PASSWORD=mnpass",
        "S3_ENDPOINT=http://minio:9000",
        "S3_PUBLIC_HOST=s3.a2.test",
        "S3_PUBLIC_ENDPOINT=https://s3.a2.test",
      ].join("\n") + "\n",
    );
  };

  const makeA2DockerMock = (runningState, logFile) => {
    const binDir = fs.mkdtempSync(path.join(caseDir, `mock-${runningState}-`));
    makeExecScript(
      path.join(binDir, "docker"),
      `#!/usr/bin/env bash
STATE="${runningState}"
if [[ "$1" == "compose" ]]; then
  echo "COMPOSE:$*" >> "${toPosixPath(logFile)}"
  shift
  while [[ "$1" == "-f" || "$1" == "--env-file" ]]; do shift 2; done
  if [[ "$1" == "ps" ]]; then
    if [[ "$*" == *"gateway"* ]]; then
      [[ "$STATE" == "none" ]] && exit 0
      echo "cid-gw-1"
      exit 0
    fi
    if [[ "$*" == *"init"* ]]; then
      echo "cid-init-1"
      exit 0
    fi
    echo "cid-svc-1"
    exit 0
  fi
  if [[ "$1" == "wait" && "$2" == "init" ]]; then exit 0; fi
  if [[ "$1" == "config" ]]; then exit 0; fi
  if [[ "$1" == "version" ]]; then echo "2.30.0"; exit 0; fi
  exit 0
fi
if [[ "$1" == "inspect" ]]; then
  if [[ "$*" == *"cid-gw-1"* ]]; then
    if [[ "$STATE" == "tls" ]]; then
      if [[ "$*" == *"NetworkSettings.Ports"* || "$*" == *"config_files"* || "$*" == *"Config.Env"* ]]; then
        printf 'running|GATEWAY_MODE=tls|/opt/linux/docker-compose.yml,/opt/linux/docker-compose.gateway.yml|8080/tcp->0.0.0.0:80;8443/tcp->0.0.0.0:443;\n'
        exit 0
      fi
    else
      if [[ "$*" == *"NetworkSettings.Ports"* || "$*" == *"config_files"* || "$*" == *"Config.Env"* ]]; then
        printf 'running|GATEWAY_MODE=internal|/opt/linux/docker-compose.yml|8080/tcp->127.0.0.1:18088;\n'
        exit 0
      fi
    fi
    echo "running|healthy"
    exit 0
  fi
  if [[ "$*" == *"cid-init-1"* ]]; then echo "exited|0"; exit 0; fi
  echo "running|healthy"
  exit 0
fi
if [[ "$1" == "version" ]]; then echo "29.0.0"; exit 0; fi
exit 0
`,
    );
    return binDir;
  };

  // 1) 无运行中容器，.env=internal，显式 USE_GATEWAY=1 up → 自动持久化 GATEWAY_MODE=tls 到 .env
  writeMinimalEnv("internal");
  const logUp = path.join(caseDir, "up-tls.log");
  const mockNone = makeA2DockerMock("none", logUp);
  const rUp = runBash(
    `export PATH="${toPosixPath(mockNone)}:$PATH"; "${toPosixPath(linuxCtl)}" up`,
    { USE_GATEWAY: "1" },
  );
  assert.equal(rUp.status, 0, `首次 USE_GATEWAY=1 up 应成功: ${rUp.combined}`);
  assert.match(fs.readFileSync(logUp, "utf8"), /docker-compose\.gateway\.yml/, "up 应叠加 docker-compose.gateway.yml");
  assert.match(fs.readFileSync(envFile, "utf8"), /^GATEWAY_MODE=tls$/m, "up 必须将 GATEWAY_MODE=tls 写回 .env");

  // 2) 全新无 USE_GATEWAY 环境，.env=tls + 运行中 tls → check/status/restart/apply-domain/upgrade/rollback 全部自动叠加 docker-compose.gateway.yml
  const logInherit = path.join(caseDir, "inherit.log");
  const mockTls = makeA2DockerMock("tls", logInherit);
  for (const act of ["check", "status", "restart"]) {
    const rAct = runBash(
      `export PATH="${toPosixPath(mockTls)}:$PATH"; "${toPosixPath(linuxCtl)}" ${act}`,
      {},
      30000,
      ["USE_GATEWAY"],
    );
    assert.equal(rAct.status, 0, `新终端无 USE_GATEWAY 执行 ${act} 应成功: ${rAct.combined}`);
  }
  const inheritLines = fs
    .readFileSync(logInherit, "utf8")
    .split("\n")
    .filter((l) => l.includes(" config ") || l.includes(" restart") || l.includes(" ps -a"));
  assert.ok(inheritLines.length >= 3, "应记录 check/status/restart 的 compose 调用");
  for (const l of inheritLines) {
    assert.match(l, /docker-compose\.gateway\.yml/, `新终端无 USE_GATEWAY 必须自动叠加 gateway.yml: ${l}`);
  }

  // 2b) 全新无 USE_GATEWAY 环境下 apply-domain / upgrade / rollback 同样自动叠加 docker-compose.gateway.yml
  const tlsOpsHost = "app.a2.test";
  const tlsOpsCerts = generateMultiSanCert(caseDir, [tlsOpsHost, "s.a2.test"]);
  const tlsOpsServer = https.createServer(
    { key: fs.readFileSync(tlsOpsCerts.srvKey), cert: fs.readFileSync(tlsOpsCerts.srvCrt) },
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
  const tlsOpsPort = await listenServer(tlsOpsServer);
  try {
    // 准备一个合法备份文件供 upgrade --external-backup 使用
    const a2Dump = path.join(caseDir, "a2-ext.dump");
    const a2Meta = path.join(caseDir, "a2-ext.meta.json");
    fs.writeFileSync(a2Dump, execFileSync("docker", ["exec", pgSrcName, "pg_dump", "-U", "lk_u", "-d", "lk_db_app", "-Fc"]));
    writeLF(
      a2Meta,
      JSON.stringify({
        mode: "builtin",
        source_host: "postgres",
        source_port: "5432",
        database: "lk_db",
        created_at: "20261227T200000Z",
        sha256: sha256File(a2Dump),
        file: "a2-ext.dump",
      }) + "\n",
    );

    const logLifecycle = path.join(caseDir, "lifecycle-tls.log");
    const binLifecycle = fs.mkdtempSync(path.join(caseDir, "mock-lc-"));
    makeExecScript(
      path.join(binLifecycle, "docker"),
      `#!/usr/bin/env bash
if [[ "$1" == "compose" ]]; then
  echo "COMPOSE:$*" >> "${toPosixPath(logLifecycle)}"
  shift
  while [[ "$1" == "-f" || "$1" == "--env-file" ]]; do shift 2; done
  if [[ "$1" == "ps" ]]; then
    if [[ "$*" == *"--services"* ]]; then echo "postgres"; exit 0; fi
    if [[ "$*" == *"gateway"* ]]; then echo "cid-gw-1"; exit 0; fi
    if [[ "$*" == *"init"* ]]; then echo "cid-init-1"; exit 0; fi
    echo "cid-svc-1"; exit 0
  fi
  if [[ "$1" == "port" && "$2" == "gateway" && "$3" == "8443" ]]; then echo "0.0.0.0:${tlsOpsPort}"; exit 0; fi
  if [[ "$1" == "port" && "$2" == "gateway" && "$3" == "8080" ]]; then echo "0.0.0.0:80"; exit 0; fi
  if [[ "$1" == "exec" && "$*" == *"pg_restore"* ]]; then
    exec "${realDockerPosix}" exec -i "${pgSrcName}" pg_restore --list
  fi
  if [[ "$1" == "exec" && "$*" == *"goose_db_version"* ]]; then
    echo "10"
    exit 0
  fi
  if [[ "$1" == "wait" && "$2" == "init" ]]; then exit 0; fi
  if [[ "$1" == "config" ]]; then exit 0; fi
  exit 0
fi
if [[ "$1" == "image" && "$2" == "inspect" ]]; then exit 0; fi
if [[ "$1" == "run" && "$*" == *"cli version"* ]]; then
  printf 'Linketic 1.2.3 (V1.2.3)\\n期望 Schema: v10\\n'
  exit 0
fi
if [[ "$1" == "inspect" ]]; then
  if [[ "$*" == *"cid-gw-1"* && ( "$*" == *"NetworkSettings.Ports"* || "$*" == *"config_files"* ) ]]; then
    printf 'running|GATEWAY_MODE=tls|/opt/linux/docker-compose.yml,/opt/linux/docker-compose.gateway.yml|8080/tcp->0.0.0.0:80;8443/tcp->0.0.0.0:443;\\n'
    exit 0
  fi
  if [[ "$*" == *"cid-init-1"* ]]; then echo "exited|0"; exit 0; fi
  echo "running|healthy"
  exit 0
fi
exit 0
`,
    );
    const lcEnv = {
      GATEWAY_PROBE_CACERT: toPosixPath(tlsOpsCerts.caCrt),
      GATEWAY_HTTPS_PORT: String(tlsOpsPort),
      GATEWAY_PROBE_CONNECT_IP: "127.0.0.1",
      DOCKER_HEALTH_TIMEOUT_SEC: "15",
    };

    const rApply = await runBashAsync(
      `export PATH="${toPosixPath(binLifecycle)}:$PATH"; "${toPosixPath(linuxCtl)}" apply-domain`,
      lcEnv,
      30000,
      ["USE_GATEWAY"],
    );
    assert.equal(rApply.status, 0, `新终端无 USE_GATEWAY 执行 apply-domain 应成功: ${rApply.combined}`);

    const rUpg = await runBashAsync(
      `export PATH="${toPosixPath(binLifecycle)}:$PATH"; "${toPosixPath(linuxCtl)}" upgrade linketic/linketic:1.2.4 --external-backup "${toPosixPath(a2Dump)}"`,
      lcEnv,
      45000,
      ["USE_GATEWAY"],
    );
    assert.equal(rUpg.status, 0, `新终端无 USE_GATEWAY 执行 upgrade 应成功: ${rUpg.combined}`);

    const rRb = await runBashAsync(
      `export PATH="${toPosixPath(binLifecycle)}:$PATH"; "${toPosixPath(linuxCtl)}" rollback "${IMG_123}"`,
      lcEnv,
      30000,
      ["USE_GATEWAY"],
    );
    assert.equal(rRb.status, 0, `新终端无 USE_GATEWAY 执行 rollback 应成功: ${rRb.combined}`);

    const upOps = fs
      .readFileSync(logLifecycle, "utf8")
      .split("\n")
      .filter((l) => l.includes(" up -d "));
    assert.ok(upOps.length >= 4, `应记录 apply-domain/upgrade/rollback 全部 up -d 调用，实际: ${upOps.length}`);
    for (const l of upOps) {
      assert.match(l, /docker-compose\.gateway\.yml/, `apply-domain/upgrade/rollback 必须自动叠加 gateway.yml: ${l}`);
    }
  } finally {
    await closeServer(tlsOpsServer);
  }

  // 3) 用真实 docker compose config 核验：tls 叠加保留 80/443 与 caddydata/caddyconfig 卷；普通模式仅 127.0.0.1:18088
  const rRealTlsCfg = runBash(
    `docker compose -f "${toPosixPath(path.join(linuxDir, "docker-compose.yml"))}" -f "${toPosixPath(path.join(linuxDir, "docker-compose.gateway.yml"))}" --env-file "${toPosixPath(envFile)}" config`,
  );
  assert.equal(rRealTlsCfg.status, 0, `真实 TLS compose config 失败: ${rRealTlsCfg.combined}`);
  assert.match(rRealTlsCfg.stdout, /published:\s*"?443"?/);
  assert.match(rRealTlsCfg.stdout, /published:\s*"?80"?/);
  assert.match(rRealTlsCfg.stdout, /caddydata:/);
  assert.match(rRealTlsCfg.stdout, /caddyconfig:/);

  writeMinimalEnv("internal");
  const rRealIntCfg = runBash(
    `docker compose -f "${toPosixPath(path.join(linuxDir, "docker-compose.yml"))}" --env-file "${toPosixPath(envFile)}" config`,
  );
  assert.equal(rRealIntCfg.status, 0, `真实 internal compose config 失败: ${rRealIntCfg.combined}`);
  assert.match(rRealIntCfg.stdout, /127\.0\.0\.1/);
  assert.match(rRealIntCfg.stdout, /published:\s*"?18088"?/);
  assert.doesNotMatch(rRealIntCfg.stdout, /published:\s*"?443"?/);

  // 4) 模式冲突精准拦截：运行中 tls 占 80/443，但 .env 为 internal（未传 USE_GATEWAY）→ 拒绝
  const logConflict1 = path.join(caseDir, "conflict1.log");
  const mockTlsC1 = makeA2DockerMock("tls", logConflict1);
  for (const act of ["up", "apply-domain", "restart", "check"]) {
    const rC1 = runBash(
      `export PATH="${toPosixPath(mockTlsC1)}:$PATH"; "${toPosixPath(linuxCtl)}" ${act}`,
      {},
      30000,
      ["USE_GATEWAY"],
    );
    assert.notEqual(rC1.status, 0, `运行中 tls + .env=internal 时 ${act} 必须拦截`);
    assert.match(rC1.combined, /ALLOW_GATEWAY_MODE_SWITCH=YES/, `${act} 报错必须说明切换开关`);
    assert.match(rC1.combined, /tls|80|443/i, `${act} 报错必须说明运行中模式/端口冲突`);
  }
  const c1LogText = fs.existsSync(logConflict1) ? fs.readFileSync(logConflict1, "utf8") : "";
  assert.doesNotMatch(c1LogText, / up /, "模式冲突拦截后严禁执行 docker compose up");

  // 5) 模式冲突精准拦截：运行中 tls + .env=tls，但误传 USE_GATEWAY=0 → 拒绝
  writeMinimalEnv("tls");
  const logConflict2 = path.join(caseDir, "conflict2.log");
  const mockTlsC2 = makeA2DockerMock("tls", logConflict2);
  const rC2 = runBash(
    `export PATH="${toPosixPath(mockTlsC2)}:$PATH"; "${toPosixPath(linuxCtl)}" up`,
    { USE_GATEWAY: "0" },
  );
  assert.notEqual(rC2.status, 0, "运行中 tls + 误传 USE_GATEWAY=0 必须拦截");
  assert.match(rC2.combined, /ALLOW_GATEWAY_MODE_SWITCH=YES/);

  // 6) 显式 ALLOW_GATEWAY_MODE_SWITCH=YES + USE_GATEWAY=0 → 允许切换并同步更新 .env 为 internal
  const logSwitch = path.join(caseDir, "switch.log");
  const mockTlsSw = makeA2DockerMock("tls", logSwitch);
  const rSw = runBash(
    `export PATH="${toPosixPath(mockTlsSw)}:$PATH"; ALLOW_GATEWAY_MODE_SWITCH=YES "${toPosixPath(linuxCtl)}" up`,
    { USE_GATEWAY: "0" },
  );
  assert.equal(rSw.status, 0, `显式 ALLOW_GATEWAY_MODE_SWITCH=YES 切换应成功: ${rSw.combined}`);
  assert.match(fs.readFileSync(envFile, "utf8"), /^GATEWAY_MODE=internal$/m, "切换后必须同步更新 .env 为 internal");
  const swUpLine = fs.readFileSync(logSwitch, "utf8").split("\n").find((l) => l.includes(" up ")) || "";
  assert.doesNotMatch(swUpLine, /docker-compose\.gateway\.yml/, "切回 internal 后不应叠加 gateway.yml");

  // 7) 反向验证：运行中 internal + .env=internal，误传 USE_GATEWAY=1 必须拦截；加 ALLOW_GATEWAY_MODE_SWITCH=YES 放行并写回 tls
  const logConflict3 = path.join(caseDir, "conflict3.log");
  const mockIntC3 = makeA2DockerMock("internal", logConflict3);
  const rC3 = runBash(
    `export PATH="${toPosixPath(mockIntC3)}:$PATH"; "${toPosixPath(linuxCtl)}" up`,
    { USE_GATEWAY: "1" },
  );
  assert.notEqual(rC3.status, 0, "运行中 internal + 误传 USE_GATEWAY=1 必须拦截");

  const rSw2 = runBash(
    `export PATH="${toPosixPath(mockIntC3)}:$PATH"; ALLOW_GATEWAY_MODE_SWITCH=YES "${toPosixPath(linuxCtl)}" up`,
    { USE_GATEWAY: "1" },
  );
  assert.equal(rSw2.status, 0, `ALLOW_GATEWAY_MODE_SWITCH=YES 从 internal 切 tls 应成功: ${rSw2.combined}`);
  assert.match(fs.readFileSync(envFile, "utf8"), /^GATEWAY_MODE=tls$/m, "切回 tls 后必须同步更新 .env 为 tls");
});

// ============================================================================
// A3 · P1 · TLS 模式下安全回退至 v1.2.2 的严格版本兼容探针与前置检查
// ============================================================================
test("A3.1. semver_lt 精确语义化版本比较", () => {
  const srcFile = path.join(tmpRoot, "a3-semver-src.sh");
  writeLF(srcFile, buildSourceableCtl(fs.readFileSync(CTL_PATH, "utf8")));

  const checkCase = (a, b, expectTrue) => {
    const r = runBash(`source "${toPosixPath(srcFile)}"; semver_lt "${a}" "${b}"`);
    assert.equal(r.status === 0, expectTrue, `semver_lt(${a}, ${b}) 预期 ${expectTrue}，实际 exit=${r.status} ${r.stderr}`);
  };
  checkCase("1.2.2", "1.2.3", true);
  checkCase("v1.2.2", "1.2.3", true);
  checkCase("1.2.1", "1.2.3", true);
  checkCase("1.2.3", "1.2.3", false);
  checkCase("1.2.4", "1.2.3", false);
  checkCase("1.10.0", "1.2.3", false);
  checkCase("2.0.0", "1.9.9", false);
  checkCase("1.2.3-rc1", "1.2.3", true);
  checkCase("1.2.3", "1.2.3-rc1", false);
  checkCase("invalid", "1.2.3", false);
});

test("A3.2. check_rollback_compatibility 真实镜像与真实 PG goose_db_version 兼容窗口检查", () => {
  assert.ok(hasDockerImage(IMG_121), `缺少真实镜像 ${IMG_121}`);
  assert.ok(hasDockerImage(IMG_123), `缺少真实镜像 ${IMG_123}`);

  const caseDir = fs.mkdtempSync(path.join(tmpRoot, "a3-compat-"));
  const srcFile = path.join(caseDir, "ctl-src.sh");
  writeLF(srcFile, buildSourceableCtl(fs.readFileSync(CTL_PATH, "utf8")));
  const envFile = path.join(caseDir, ".env");
  writeLF(
    envFile,
    [
      `LINKETIC_IMAGE=${IMG_123}`,
      "COMPOSE_PROFILES=builtin-postgres",
      "POSTGRES_USER=lk_u",
      "POSTGRES_DB=lk_schema_db",
      `POSTGRES_PASSWORD=${secTgt}`,
      `POSTGRES_DSN=postgres://lk_u:${secTgt}@postgres:5432/lk_schema_db?sslmode=disable`,
    ].join("\n"),
  );
  const pgMockBin = makePgRoutingDockerMock(caseDir, pgRestoreTargetName);
  const runCompat = (img) =>
    runBash(
      `set -euo pipefail; export PATH="${toPosixPath(pgMockBin)}:$PATH"; source "${toPosixPath(srcFile)}"; check_rollback_compatibility "${img}"`,
      { ENV_FILE: toPosixPath(envFile) },
    );

  // 1) 未加载镜像 → 切换前中止
  const rMissingImg = runCompat("linketic/linketic:9.9.9-does-not-exist");
  assert.notEqual(rMissingImg.status, 0, "未加载的回滚镜像必须被拒绝");

  // 2) DB=v10 -> 真实 linketic/linketic:1.2.1 (期望 Schema v9) → 命中 v10->v9 兼容窗口，放行！
  psqlExec(pgRestoreTargetName, "lk_u", "lk_schema_db", "DELETE FROM goose_db_version WHERE version_id > 10;");
  const rWin = runCompat(IMG_121);
  assert.equal(rWin.status, 0, `DB v10 -> v9 兼容窗口应放行: ${rWin.combined}`);
  assert.match(rWin.combined, /plan_intents|兼容/);

  // 3) DB=v10 -> 真实 linketic/linketic:1.2.3 (期望 Schema v10) → 放行！
  const rSame = runCompat(IMG_123);
  assert.equal(rSame.status, 0, `DB v10 -> v10 应放行: ${rSame.combined}`);

  // 4) DB=v11（未知高版本 Schema）-> 1.2.1 (v9) 或 1.2.3 (v10) → 超出兼容窗口，切换前中止！
  psqlExec(pgRestoreTargetName, "lk_u", "lk_schema_db", "INSERT INTO goose_db_version (version_id, is_applied) VALUES (11, true);");
  const rHigh = runCompat(IMG_121);
  assert.notEqual(rHigh.status, 0, "DB v11 -> v9 超出兼容窗口必须中止");
  assert.match(rHigh.combined, /11/);
  assert.match(rHigh.combined, /恢复|备份|兼容/);

  const rHigh2 = runCompat(IMG_123);
  assert.notEqual(rHigh2.status, 0, "DB v11 -> v10 超出兼容窗口必须中止");

  // 清理恢复 schema 表为 v10
  psqlExec(pgRestoreTargetName, "lk_u", "lk_schema_db", "DELETE FROM goose_db_version WHERE version_id > 10;");
});

test("A3.3. wait_stack_ready GATEWAY_PROBE_CACERT 与 <1.2.3 TLS 4 项严格兼容探针（零 -k、绝不把 HTML 200 当成功）", async () => {
  const caseDir = fs.mkdtempSync(path.join(tmpRoot, "a3-probe-"));
  const srcFile = path.join(caseDir, "ctl-src.sh");
  writeLF(srcFile, buildSourceableCtl(fs.readFileSync(CTL_PATH, "utf8")));

  const appHost = "app.a3probe.test";
  const shortHost = "s.a3probe.test";
  const certs = generateMultiSanCert(caseDir, [appHost, shortHost]);

  async function runTlsProbe({ expectedVer, handler, useCaCert = true, svcHealth = "running|healthy" }) {
    const server = https.createServer(
      { key: fs.readFileSync(certs.srvKey), cert: fs.readFileSync(certs.srvCrt) },
      handler,
    );
    const port = await listenServer(server);
    try {
      const subDir = fs.mkdtempSync(path.join(caseDir, "run-"));
      const envFile = path.join(subDir, ".env");
      writeLF(
        envFile,
        [
          `APP_ORIGIN=https://${appHost}`,
          `SHORT_HOST=${shortHost}`,
          "GATEWAY_MODE=tls",
          `GATEWAY_HTTPS_PORT=${port}`,
          "GATEWAY_PROBE_CONNECT_IP=127.0.0.1",
        ].join("\n") + "\n",
      );
      const mockBin = path.join(subDir, "bin");
      fs.mkdirSync(mockBin, { recursive: true });
      makeExecScript(
        path.join(mockBin, "docker"),
        `#!/usr/bin/env bash
if [[ "$1" == "compose" ]]; then
  shift
  while [[ "$1" == "-f" || "$1" == "--env-file" ]]; do shift 2; done
  if [[ "$1" == "ps" && "$2" == "-a" && "$3" == "-q" ]]; then echo "cid-$4"; exit 0; fi
  if [[ "$1" == "port" && "$2" == "gateway" && "$3" == "8443" ]]; then echo "0.0.0.0:${port}"; exit 0; fi
  if [[ "$1" == "port" && "$2" == "gateway" && "$3" == "8080" ]]; then echo "0.0.0.0:80"; exit 0; fi
  exit 0
fi
if [[ "$1" == "inspect" ]]; then
  if [[ "$*" == *"cid-edge-router"* ]]; then echo "${svcHealth}"; exit 0; fi
  echo "running|healthy"
  exit 0
fi
exit 0
`,
      );
      const env = {
        ENV_FILE: toPosixPath(envFile),
        USE_GATEWAY: "1",
        DOCKER_HEALTH_TIMEOUT_SEC: "2",
      };
      if (useCaCert) {
        env.GATEWAY_PROBE_CACERT = toPosixPath(certs.caCrt);
      }
      return await runBashAsync(
        `set -euo pipefail; export PATH="${toPosixPath(mockBin)}:$PATH"; source "${toPosixPath(srcFile)}"; wait_stack_ready "${expectedVer}"`,
        env,
        15000,
      );
    } finally {
      await closeServer(server);
    }
  }

  const legacyGoodHandler = (req, res) => {
    const h = (req.headers.host || "").split(":")[0];
    if (h === appHost && req.url === "/_gw/healthz") {
      // 真实旧版 v1.2.2 SPA fallback 返回 HTML 200
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><body>Dashboard SPA</body></html>");
      return;
    }
    if (h === appHost && req.url === "/api/v1/meta") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ version: "1.2.2", deploy_mode: "docker" }));
      return;
    }
    if (h === appHost && req.url === "/runtime-config.js") {
      res.writeHead(200, { "Content-Type": "application/javascript" });
      res.end(`window.__LINKETIC_CONFIG__ = {"appOrigin":"https://${appHost}","deployMode":"docker"};\n`);
      return;
    }
    if (h === shortHost && req.url === "/_probe_not_found_linketic") {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found");
      return;
    }
    res.writeHead(404);
    res.end();
  };

  // 1) 目标 >= 1.2.3 时，/_gw/healthz 返回 HTML 200 必须失败（绝不放宽 >=1.2.3）
  const rNewHtml = await runTlsProbe({
    expectedVer: "1.2.3",
    handler: (req, res) => {
      if (req.url === "/api/v1/meta") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ version: "1.2.3", deploy_mode: "docker" }));
        return;
      }
      legacyGoodHandler(req, res);
    },
  });
  assert.notEqual(rNewHtml.status, 0, "v1.2.3+ 绝不允许 HTML 200 通过 /_gw/healthz");

  // 2) 目标 1.2.2 (<1.2.3) + GATEWAY_PROBE_CACERT + 全部 4 项合规 → 通过！
  const rLegacyOk = await runTlsProbe({ expectedVer: "1.2.2", handler: legacyGoodHandler });
  assert.equal(rLegacyOk.status, 0, `旧版 1.2.2 严格 TLS 4 项探针应通过: ${rLegacyOk.combined}`);

  // 3) 目标 1.2.2 但未信任 CA（未传 GATEWAY_PROBE_CACERT）→ 必须失败（零 -k）
  const rNoCa = await runTlsProbe({ expectedVer: "1.2.2", handler: legacyGoodHandler, useCaCert: false });
  assert.notEqual(rNoCa.status, 0, "未传可信 CA 时必须严格拒绝自签证书");

  // 4) 目标 1.2.2 但 /api/v1/meta 也落入 SPA HTML 200 → 必须失败
  const rMetaHtml = await runTlsProbe({
    expectedVer: "1.2.2",
    handler: (req, res) => {
      if (req.url === "/api/v1/meta") {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end("<html>not json</html>");
        return;
      }
      legacyGoodHandler(req, res);
    },
  });
  assert.notEqual(rMetaHtml.status, 0, "旧版 /api/v1/meta 返回 HTML 200 必须失败");

  // 5) 目标 1.2.2 但 /api/v1/meta 缺 deploy_mode:docker → 必须失败
  const rNoDeployMode = await runTlsProbe({
    expectedVer: "1.2.2",
    handler: (req, res) => {
      if (req.url === "/api/v1/meta") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ version: "1.2.2", deploy_mode: "native" }));
        return;
      }
      legacyGoodHandler(req, res);
    },
  });
  assert.notEqual(rNoDeployMode.status, 0, "旧版 /api/v1/meta 非 deploy_mode:docker 必须失败");

  // 6) 目标 1.2.2 但 /runtime-config.js appOrigin 不符 → 必须失败
  const rBadRc = await runTlsProbe({
    expectedVer: "1.2.2",
    handler: (req, res) => {
      if (req.url === "/runtime-config.js") {
        res.writeHead(200, { "Content-Type": "application/javascript" });
        res.end('window.__LINKETIC_CONFIG__ = {"appOrigin":"https://wrong.example.com"};\n');
        return;
      }
      legacyGoodHandler(req, res);
    },
  });
  assert.notEqual(rBadRc.status, 0, "旧版 /runtime-config.js appOrigin 不符必须失败");

  // 7) 目标 1.2.2 但 short_host 返回 502 → 必须失败
  const rEdge502 = await runTlsProbe({
    expectedVer: "1.2.2",
    handler: (req, res) => {
      if ((req.headers.host || "").split(":")[0] === shortHost) {
        res.writeHead(502);
        res.end("bad gateway");
        return;
      }
      legacyGoodHandler(req, res);
    },
  });
  assert.notEqual(rEdge502.status, 0, "旧版 short_host 返回 502 必须失败");

  // 8) 目标 1.2.2 但 edge-router 容器 unhealthy → 必须失败
  const rUnhealthy = await runTlsProbe({
    expectedVer: "1.2.2",
    handler: legacyGoodHandler,
    svcHealth: "running|unhealthy",
  });
  assert.notEqual(rUnhealthy.status, 0, "业务容器 unhealthy 时必须失败");
});

test("A3.4. 真实容器实测：docker-compose.gateway.yml healthcheck 在真实旧版 v1.2.1/v1.2.2 (308) 与 v1.2.3 (200 ok) 下均 healthy", () => {
  const IMG_122 = "linketic/linketic:1.2.2";
  assert.ok(hasDockerImage(IMG_121), `缺少真实镜像 ${IMG_121}`);
  assert.ok(hasDockerImage(IMG_122), `缺少真实镜像 ${IMG_122}`);
  assert.ok(hasDockerImage(IMG_123), `缺少真实镜像 ${IMG_123}`);

  const gwYml = fs.readFileSync(GW_COMPOSE_PATH, "utf8");
  const m = gwYml.match(/test:\s*\["CMD",\s*([^\]]+)\]/);
  assert.ok(m, "未能从 docker-compose.gateway.yml 解析 healthcheck 命令");
  const hcCmd = m[1]
    .split(",")
    .map((s) => s.trim().replace(/^"|"$/g, ""))
    .join(" ");

  const v122TagTmpl = execFileSync("git", ["-C", ROOT, "show", "v1.2.2:ops/docker/gateway/Caddyfile.tls.tmpl"], {
    encoding: "utf8",
  }).replace(/\r\n/g, "\n");
  const v122TagTmplPath = path.join(tmpRoot, "Caddyfile.tls.v122tag.tmpl");
  writeLF(v122TagTmplPath, v122TagTmpl);

  const startGatewayTestContainer = (img, tag, customTmplHostPath = "") => {
    const cname = `lk-a3-hc-${tag}-${randId}`;
    hcContainers.push(cname);
    const tmplInContainer = customTmplHostPath ? "/tmp/custom.Caddyfile.tls.tmpl" : "/app/gateway/Caddyfile.tls.tmpl";
    const mountArgs = customTmplHostPath ? ["-v", `${path.resolve(customTmplHostPath)}:${tmplInContainer}:ro`] : [];
    execFileSync(
      "docker",
      [
        "run", "-d", "--name", cname,
        ...mountArgs,
        "--entrypoint", "/bin/sh",
        `--health-cmd=${hcCmd}`,
        "--health-interval=2s",
        "--health-timeout=2s",
        "--health-retries=4",
        "--health-start-period=1s",
        img,
        "-c",
        [
          "mkdir -p /tmp/s/web /tmp/s/dashboard /tmp/s/admin /tmp/c",
          "echo ok > /tmp/s/dashboard/index.html",
          `sed -e "s|__WEB_HOST__|www.example.com|g" -e "s|__APP_HOST__|app.example.com|g" -e "s|__ADMIN_HOST__|admin.example.com|g" -e "s|__SHORT_HOST__|s.example.com|g" -e "s|__FILE_HOST__|f.example.com|g" -e "s|__CORE_UPSTREAM__|127.0.0.1:18080|g" -e "s|__STAFF_UPSTREAM__|127.0.0.1:18082|g" -e "s|__EDGE_UPSTREAM__|127.0.0.1:18081|g" -e "s|__HTTP_PORT__|8080|g" -e "s|__HTTPS_PORT__|8443|g" -e "s|__STATIC_DIR__|/tmp/s|g" -e "s|__ACME_EMAIL__|ops@example.com|g" ${tmplInContainer} > /tmp/c/Caddyfile`,
          "exec /usr/local/bin/caddy run --config /tmp/c/Caddyfile --adapter caddyfile",
        ].join(" && "),
      ],
      { stdio: "pipe" },
    );
    let status = "";
    for (let i = 0; i < 20; i++) {
      status = execFileSync(
        "docker",
        ["inspect", "--format", "{{.State.Health.Status}}", cname],
        { encoding: "utf8" },
      ).trim();
      if (status === "healthy") break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    }
    const rawCode = execFileSync(
      "docker",
      ["exec", cname, "curl", "-sS", "-o", "/dev/null", "-w", "%{http_code}", "http://127.0.0.1:8080/_gw/healthz"],
      { encoding: "utf8" },
    ).trim();
    return { status, rawCode };
  };

  // 1) 真实 linketic/linketic:1.2.1 镜像（原生返回 308）
  const r121 = startGatewayTestContainer(IMG_121, "121");
  assert.equal(r121.rawCode, "308", "旧版 v1.2.1 Caddyfile.tls.tmpl 应返回 308");
  assert.equal(r121.status, "healthy", "旧版返回 308 时 gateway healthcheck 仍应进入 healthy");

  // 2) 真实 linketic/linketic:1.2.2 容器（使用正式 Git tag v1.2.2 的 Caddyfile.tls.tmpl 返回 308）
  const r122Tag = startGatewayTestContainer(IMG_122, "122tag", v122TagTmplPath);
  assert.equal(r122Tag.rawCode, "308", "正式 tag v1.2.2 Caddyfile.tls.tmpl 在真实 1.2.2 容器下应返回 308");
  assert.equal(r122Tag.status, "healthy", "真实 1.2.2 容器返回 308 时 gateway healthcheck 应进入 healthy");

  // 3) 真实 linketic/linketic:1.2.2 容器默认配置 + linketic/linketic:1.2.3 容器（返回 200 ok）
  const r122 = startGatewayTestContainer(IMG_122, "122");
  assert.equal(r122.status, "healthy", "真实 linketic/linketic:1.2.2 容器 gateway healthcheck 应进入 healthy");

  const r123 = startGatewayTestContainer(IMG_123, "123");
  assert.equal(r123.rawCode, "200", "v1.2.3 Caddyfile.tls.tmpl 应返回 200");
  assert.equal(r123.status, "healthy", "v1.2.3 gateway healthcheck 应进入 healthy");
});

// ============================================================================
// B1 · P2 · 同秒连续与并发备份的原子临时文件与零破坏发布
// ============================================================================
test("B1.1. 真实 PG 同秒连续（成功+成功、成功+失败）与并行（成功+成功、成功+失败）原子发布且零 .tmp 残留", async () => {
  const caseDir = fs.mkdtempSync(path.join(tmpRoot, "b1-live-"));
  const fixedTs = "20261227T195500Z";

  const envB1 = path.join(caseDir, "b1.env");
  writeLF(
    envB1,
    [
      `LINKETIC_IMAGE=${IMG_123}`,
      "COMPOSE_PROFILES=builtin-postgres",
      "POSTGRES_USER=lk_u",
      "POSTGRES_DB=lk_db_b1",
      `POSTGRES_PASSWORD=${secSrc}`,
      `POSTGRES_DSN=postgres://lk_u:${secSrc}@postgres:5432/lk_db_b1?sslmode=disable`,
    ].join("\n"),
  );

  // 带固定秒 date mock 的 docker wrapper（可选 failFlagFile 触发 pg_dump 模拟失败）
  const makeB1Bin = (subName, failPgDump = false) => {
    const binDir = path.join(caseDir, `bin-${subName}`);
    fs.mkdirSync(binDir, { recursive: true });
    makeExecScript(
      path.join(binDir, "date"),
      `#!/usr/bin/env bash
if [[ "$*" == *"+%Y%m%dT%H%M%SZ"* ]]; then
  echo "${fixedTs}"
  exit 0
fi
exec /usr/bin/date "$@"
`,
    );
    const failSnippet = failPgDump
      ? `if [[ "$1" == "compose" && "$*" == *"pg_dump"* ]]; then echo "simulated pg_dump failure" >&2; exit 1; fi`
      : "";
    makeExecScript(
      path.join(binDir, "docker"),
      `#!/usr/bin/env bash
${failSnippet}
if [[ "$1" == "compose" ]]; then
  shift
  while [[ "$1" == "-f" || "$1" == "--env-file" ]]; do shift 2; done
  if [[ "$1" == "ps" && "$2" == "--status" && "$3" == "running" ]]; then echo "postgres"; exit 0; fi
  if [[ "$1" == "exec" ]]; then
    shift
    flags=()
    while [[ "$1" == -* ]]; do
      if [[ "$1" == "-T" ]]; then flags+=("-i"); else flags+=("$1"); fi
      shift
    done
    svc="$1"; shift
    if [[ "$svc" == "postgres" ]]; then
      exec "${realDockerPosix}" exec "\${flags[@]}" "${pgSrcName}" "$@"
    fi
  fi
  exit 0
fi
exec "${realDockerPosix}" "$@"
`,
    );
    return binDir;
  };

  const okBin = makeB1Bin("ok", false);
  const failBin = makeB1Bin("fail", true);

  const assertNoTmpFiles = (dir, label) => {
    const leftovers = fs.readdirSync(dir).filter((f) => f.includes(".tmp"));
    assert.deepEqual(leftovers, [], `${label} 不得残留 .tmp 临时文件`);
  };

  // --- 场景 1: 同秒连续「成功 + 成功」 ---
  const seqDir = path.join(caseDir, "seq-ok-ok");
  fs.mkdirSync(seqDir, { recursive: true });

  const s1 = runBash(
    `export PATH="${toPosixPath(okBin)}:$PATH"; "${toPosixPath(CTL_PATH)}" backup "${toPosixPath(seqDir)}"`,
    { ENV_FILE: toPosixPath(envB1) },
  );
  assert.equal(s1.status, 0, `同秒第 1 次备份失败: ${s1.combined}`);
  const firstDumpPath = path.join(seqDir, `linketic-pg-${fixedTs}.dump`);
  const firstMetaPath = path.join(seqDir, `linketic-pg-${fixedTs}.meta.json`);
  assert.ok(fs.existsSync(firstDumpPath) && fs.existsSync(firstMetaPath), "应生成首选文件名归档与清单");
  const firstBytes = fs.readFileSync(firstDumpPath);
  const firstSha = sha256File(firstDumpPath);
  const firstMetaText = fs.readFileSync(firstMetaPath, "utf8");
  const firstToc = execFileSync("docker", ["exec", "-i", pgSrcName, "pg_restore", "--list"], {
    input: firstBytes,
    encoding: "utf8",
  });

  // 改动数据后同秒执行第 2 次备份
  psqlExec(pgSrcName, "lk_u", "lk_db_b1", "INSERT INTO b1_data VALUES ('B1_V2') ON CONFLICT DO NOTHING;");
  const s2 = runBash(
    `export PATH="${toPosixPath(okBin)}:$PATH"; "${toPosixPath(CTL_PATH)}" backup "${toPosixPath(seqDir)}"`,
    { ENV_FILE: toPosixPath(envB1) },
  );
  assert.equal(s2.status, 0, `同秒第 2 次备份失败: ${s2.combined}`);
  assertNoTmpFiles(seqDir, "同秒连续成功+成功");

  // 第一份 100% 不变
  assert.equal(sha256File(firstDumpPath), firstSha, "第一份 .dump SHA-256 必须 100% 不变");
  assert.equal(fs.readFileSync(firstMetaPath, "utf8"), firstMetaText, "第一份 .meta.json 必须 100% 不变");
  const firstTocAfter = execFileSync("docker", ["exec", "-i", pgSrcName, "pg_restore", "--list"], {
    input: fs.readFileSync(firstDumpPath),
    encoding: "utf8",
  });
  assert.equal(firstTocAfter, firstToc, "第一份归档 TOC 必须 100% 不变");

  const seqDumps = fs.readdirSync(seqDir).filter((f) => f.endsWith(".dump")).sort();
  const seqMetas = fs.readdirSync(seqDir).filter((f) => f.endsWith(".meta.json")).sort();
  assert.equal(seqDumps.length, 2, `同秒连续成功应保留 2 份独立 .dump，实际: ${seqDumps}`);
  assert.equal(seqMetas.length, 2, `同秒连续成功应保留 2 份独立 .meta.json，实际: ${seqMetas}`);
  for (const df of seqDumps) {
    const fullDump = path.join(seqDir, df);
    const fullMeta = path.join(seqDir, df.replace(/\.dump$/, ".meta.json"));
    const meta = JSON.parse(fs.readFileSync(fullMeta, "utf8"));
    assert.equal(meta.file, df, `meta.file 必须精确等于 ${df}`);
    assert.equal(meta.sha256, sha256File(fullDump), `meta.sha256 必须等于实际文件摘要 (${df})`);
  }

  // --- 场景 2: 同秒连续「成功 + 模拟失败」 ---
  const sFail = runBash(
    `export PATH="${toPosixPath(failBin)}:$PATH"; "${toPosixPath(CTL_PATH)}" backup "${toPosixPath(seqDir)}"`,
    { ENV_FILE: toPosixPath(envB1) },
  );
  assert.notEqual(sFail.status, 0, "模拟失败备份必须返回非零");
  assertNoTmpFiles(seqDir, "同秒连续成功+失败");
  assert.ok(fs.existsSync(firstDumpPath) && fs.existsSync(firstMetaPath), "失败备份严禁删除已发布的第 1 份文件！");
  assert.equal(sha256File(firstDumpPath), firstSha, "失败备份后第 1 份 .dump 必须 100% 不变");
  assert.equal(fs.readFileSync(firstMetaPath, "utf8"), firstMetaText, "失败备份后第 1 份 .meta.json 必须 100% 不变");

  // --- 场景 3: 同秒并行「成功 + 成功」 ---
  const parOkDir = path.join(caseDir, "par-ok-ok");
  fs.mkdirSync(parOkDir, { recursive: true });
  const [p1, p2] = await Promise.all([
    runBashAsync(
      `export PATH="${toPosixPath(okBin)}:$PATH"; "${toPosixPath(CTL_PATH)}" backup "${toPosixPath(parOkDir)}"`,
      { ENV_FILE: toPosixPath(envB1) },
    ),
    runBashAsync(
      `export PATH="${toPosixPath(okBin)}:$PATH"; "${toPosixPath(CTL_PATH)}" backup "${toPosixPath(parOkDir)}"`,
      { ENV_FILE: toPosixPath(envB1) },
    ),
  ]);
  assert.equal(p1.status, 0, `并行备份 #1 失败: ${p1.combined}`);
  assert.equal(p2.status, 0, `并行备份 #2 失败: ${p2.combined}`);
  assertNoTmpFiles(parOkDir, "同秒并行成功+成功");
  const parDumps = fs.readdirSync(parOkDir).filter((f) => f.endsWith(".dump")).sort();
  assert.equal(parDumps.length, 2, `并行双成功必须产出 2 份完整归档，实际: ${parDumps}`);
  for (const df of parDumps) {
    const fullDump = path.join(parOkDir, df);
    const fullMeta = path.join(parOkDir, df.replace(/\.dump$/, ".meta.json"));
    assert.ok(fs.existsSync(fullMeta), `缺少配套清单 ${fullMeta}`);
    const meta = JSON.parse(fs.readFileSync(fullMeta, "utf8"));
    assert.equal(meta.file, df);
    assert.equal(meta.sha256, sha256File(fullDump));
    const vr = runBash(
      `export PATH="${toPosixPath(okBin)}:$PATH"; "${toPosixPath(CTL_PATH)}" verify-backup "${toPosixPath(fullDump)}"`,
      { ENV_FILE: toPosixPath(envB1) },
    );
    assert.equal(vr.status, 0, `并行产出归档 ${df} verify-backup 失败: ${vr.combined}`);
  }

  // --- 场景 4: 同秒并行「成功 + 模拟失败」 ---
  const parMixDir = path.join(caseDir, "par-ok-fail");
  fs.mkdirSync(parMixDir, { recursive: true });
  const [pmOk, pmFail] = await Promise.all([
    runBashAsync(
      `export PATH="${toPosixPath(okBin)}:$PATH"; "${toPosixPath(CTL_PATH)}" backup "${toPosixPath(parMixDir)}"`,
      { ENV_FILE: toPosixPath(envB1) },
    ),
    runBashAsync(
      `export PATH="${toPosixPath(failBin)}:$PATH"; "${toPosixPath(CTL_PATH)}" backup "${toPosixPath(parMixDir)}"`,
      { ENV_FILE: toPosixPath(envB1) },
    ),
  ]);
  assert.equal(pmOk.status, 0, `并行混合中的成功进程失败: ${pmOk.combined}`);
  assert.notEqual(pmFail.status, 0, "并行混合中的失败进程必须返回非零");
  assertNoTmpFiles(parMixDir, "同秒并行成功+失败");
  const mixDumps = fs.readdirSync(parMixDir).filter((f) => f.endsWith(".dump"));
  assert.equal(mixDumps.length, 1, `并行成功+失败应完整保留 1 份有效归档，实际: ${mixDumps}`);
  const mixDumpFull = path.join(parMixDir, mixDumps[0]);
  const mixMetaFull = path.join(parMixDir, mixDumps[0].replace(/\.dump$/, ".meta.json"));
  assert.ok(fs.existsSync(mixMetaFull), "并行成功+失败必须完整保留配套清单");
  const mixMeta = JSON.parse(fs.readFileSync(mixMetaFull, "utf8"));
  assert.equal(mixMeta.sha256, sha256File(mixDumpFull));
});
