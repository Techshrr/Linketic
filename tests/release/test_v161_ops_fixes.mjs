import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..", "..");

const LINKETICCTL = path.join(ROOT, "ops", "linketicctl");
const UPGRADE_SH = path.join(ROOT, "ops", "upgrade", "linketic-upgrade.sh");
const DOCKER_CTL = path.join(ROOT, "ops", "docker", "base", "docker-ctl.sh");
const BASE_COMPOSE = path.join(ROOT, "ops", "docker", "base", "docker-compose.base.yml");
const GW_COMPOSE = path.join(ROOT, "ops", "docker", "base", "docker-compose.gateway.yml");
const INSTALL_SH = path.join(ROOT, "ops", "install.sh");
const NATIVE_CADDY = path.join(ROOT, "ops", "native", "Caddyfile.linketic.template");
const BT_ADMIN_TMPL = path.join(ROOT, "ops", "docker", "gateway", "nginx-bt", "admin.conf.tmpl");
const PANEL_ADMIN_TMPL = path.join(ROOT, "ops", "docker", "gateway", "openresty-1panel", "admin.conf.tmpl");
const BUILD_RELEASE_SH = path.join(ROOT, "scripts", "build-release.sh");
const RELEASE_GATE_MJS = path.join(ROOT, "scripts", "release-gate.mjs");
const VERIFY_ARTIFACTS_MJS = path.join(ROOT, "scripts", "verify-release-artifacts.mjs");

function findBash() {
  const candidates =
    process.platform === "win32"
      ? [
          "D:\\Git\\usr\\bin\\bash.exe",
          "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
          "D:\\Git\\bin\\bash.exe",
          "C:\\Program Files\\Git\\bin\\bash.exe",
        ]
      : ["/bin/bash", "/usr/bin/bash", "bash"];
  for (const c of candidates) {
    if (c === "bash" || fs.existsSync(c)) {
      const probe = spawnSync(c, ["--noprofile", "--norc", "-c", "echo ok"], { encoding: "utf8" });
      if (probe.status === 0) return c;
    }
  }
  return null;
}

function toPosix(p) {
  if (process.platform !== "win32") return p;
  return p.replace(/\\/g, "/").replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`);
}

function gitBashPath(bashBin, extraDirs = []) {
  const extras = extraDirs.map(toPosix);
  if (process.platform === "win32") {
    const usrBin = toPosix(path.dirname(bashBin));
    const gitRoot = path.resolve(path.dirname(bashBin), "..", "..");
    const mingwBin = toPosix(path.join(gitRoot, "mingw64", "bin"));
    return [...extras, usrBin, mingwBin, "/usr/bin", "/bin"].join(":");
  }
  return [...extras, process.env.PATH || "/usr/bin:/bin"].join(":");
}

function writeExe(dir, name, content) {
  const full = path.join(dir, name);
  const shebang = process.platform === "win32" ? "#!/usr/bin/bash" : "#!/usr/bin/env bash";
  const normalized = content.replace(/\r\n/g, "\n").replace(/^#!\/usr\/bin\/env bash\n/, `${shebang}\n`);
  fs.writeFileSync(full, normalized, { encoding: "utf8", mode: 0o755 });
  return full;
}

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function makeTarGz(bashBin, outPath, files) {
  const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), "lk-v161-tar-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(srcDir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, "utf8");
    }
    execFileSync(bashBin, ["--noprofile", "--norc", "-c", `tar -czf "${toPosix(outPath)}" -C "${toPosix(srcDir)}" .`]);
  } finally {
    fs.rmSync(srcDir, { recursive: true, force: true });
  }
  return sha256Hex(fs.readFileSync(outPath));
}

function deriveRouteCtl(composeName) {
  return fs
    .readFileSync(DOCKER_CTL, "utf8")
    .replace(
      'COMPOSE_FILE="${COMPOSE_FILE:-${SCRIPT_DIR}/docker-compose.yml}"',
      `COMPOSE_FILE="\${COMPOSE_FILE:-\${SCRIPT_DIR}/${composeName}}"`,
    );
}

test("ops/linketicctl: load_env 安全解析无命令执行、verify-backup 强制 64 位 SHA256、backup 含 db/ops/manifest 且不吞错、upgrade 强制摘要", () => {
  const bashBin = findBash();
  assert.ok(bashBin, "需要可用 POSIX bash");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lk-v161-ctl-"));
  try {
    // 1. load_env 安全解析：含 $(touch pwn) 与反引号均不得执行
    const pwnFile = path.join(tmp, "pwned");
    const envFile = path.join(tmp, ".env");
    fs.writeFileSync(
      envFile,
      [
        `SAFE_DOLLAR=abc$(touch "${toPosix(pwnFile)}")def`,
        `SAFE_TICK=\`touch "${toPosix(pwnFile)}"\``,
        "SAFE_SINGLE='p@ss word $()'",
        'SAFE_DOUBLE="hello \\"world\\" $X"',
        "export EXPORTED_KEY=val_123",
      ].join("\n") + "\n",
      "utf8",
    );
    const loadFn = `eval "$(sed -n '/^load_env_file_safe()/,/^}/p;/^load_env()/,/^}/p' "${toPosix(LINKETICCTL)}")"`;
    const loadRes = spawnSync(
      bashBin,
      [
        "--noprofile",
        "--norc",
        "-c",
        `ENV_FILE="${toPosix(envFile)}"; ${loadFn}; load_env; printf 'D=%s\\nT=%s\\nS=%s\\nQ=%s\\nE=%s\\n' "$SAFE_DOLLAR" "$SAFE_TICK" "$SAFE_SINGLE" "$SAFE_DOUBLE" "$EXPORTED_KEY"`,
      ],
      { env: { PATH: gitBashPath(bashBin) }, encoding: "utf8" },
    );
    assert.equal(loadRes.status, 0, loadRes.stderr);
    assert.equal(fs.existsSync(pwnFile), false, "load_env 严禁执行 .env 中的命令替换");
    assert.match(loadRes.stdout, /D=abc\$\(touch /);
    assert.match(loadRes.stdout, /T=`touch /);
    assert.match(loadRes.stdout, /S=p@ss word \$\(\)/);
    assert.match(loadRes.stdout, /Q=hello "world" \$X/);
    assert.match(loadRes.stdout, /E=val_123/);

    // 2. cmd_verify_backup 强制要求合法 64 位 db_dump_sha256
    const mockBin = path.join(tmp, "mockbin");
    fs.mkdirSync(mockBin, { recursive: true });
    writeExe(mockBin, "pg_restore", "#!/usr/bin/env bash\necho '1; TABLE public users'\nexit 0\n");
    const env = { PATH: gitBashPath(bashBin, [mockBin]), BASH_ENV: "" };

    for (const [label, manifest] of [
      ["缺失字段", { created_at: "2027-01-01T00:00:00Z" }],
      ["空字符串", { db_dump_sha256: "" }],
      ["非法格式", { db_dump_sha256: "not-a-sha256" }],
    ]) {
      const bdir = path.join(tmp, `bak-${label}`);
      fs.mkdirSync(bdir, { recursive: true });
      fs.writeFileSync(path.join(bdir, "db.dump"), "dump-bytes", "utf8");
      fs.writeFileSync(path.join(bdir, "backup-manifest.json"), JSON.stringify(manifest), "utf8");
      const res = spawnSync(bashBin, ["--noprofile", "--norc", toPosix(LINKETICCTL), "verify-backup", toPosix(bdir)], {
        env,
        encoding: "utf8",
      });
      assert.notEqual(res.status, 0, `verify-backup (${label}) 必须返回非 0`);
      assert.match(res.stderr, /db_dump_sha256/);
    }

    // 正例
    const goodBak = path.join(tmp, "bak-good");
    fs.mkdirSync(goodBak, { recursive: true });
    fs.writeFileSync(path.join(goodBak, "db.dump"), "dump-bytes", "utf8");
    fs.writeFileSync(
      path.join(goodBak, "backup-manifest.json"),
      JSON.stringify({ db_dump_sha256: sha256Hex(Buffer.from("dump-bytes")) }),
      "utf8",
    );
    const okRes = spawnSync(bashBin, ["--noprofile", "--norc", toPosix(LINKETICCTL), "verify-backup", toPosix(goodBak)], {
      env,
      encoding: "utf8",
    });
    assert.equal(okRes.status, 0, okRes.stderr);

    // 3. cmd_backup 不吞错且备份 db/、ops/、manifest.json
    const ctlTxt = fs.readFileSync(LINKETICCTL, "utf8");
    assert.ok(!ctlTxt.includes('cp -a "${INSTALL_ROOT}/bin/." "${out_dir}/bin/" 2>/dev/null || true'), "cmd_backup 不得吞掉 cp 错误");
    const rootDir = path.join(tmp, "inst");
    fs.mkdirSync(path.join(rootDir, "bin"), { recursive: true });
    fs.mkdirSync(path.join(rootDir, "db", "postgres"), { recursive: true });
    fs.mkdirSync(path.join(rootDir, "ops"), { recursive: true });
    fs.writeFileSync(path.join(rootDir, "bin", "core-api"), "bin", "utf8");
    fs.writeFileSync(path.join(rootDir, "db", "postgres", "001.sql"), "SELECT 1;", "utf8");
    fs.writeFileSync(path.join(rootDir, "ops", "linketicctl"), "#!/bin/sh\n", "utf8");
    fs.writeFileSync(path.join(rootDir, "manifest.json"), '{"version":"1.6.1"}\n', "utf8");
    fs.writeFileSync(path.join(rootDir, ".env"), "POSTGRES_DSN=postgres://u:p@127.0.0.1:5432/lk\n", "utf8");
    writeExe(mockBin, "pg_dump", "#!/usr/bin/env bash\necho DUMP\nexit 0\n");
    const outBak = path.join(tmp, "manual-bak");
    const bkRes = spawnSync(bashBin, ["--noprofile", "--norc", toPosix(LINKETICCTL), "backup", "--out", toPosix(outBak)], {
      env: { ...env, LINKETIC_ROOT: toPosix(rootDir), LINKETIC_ENV_FILE: toPosix(path.join(rootDir, ".env")) },
      encoding: "utf8",
    });
    assert.equal(bkRes.status, 0, bkRes.stderr);
    assert.ok(fs.existsSync(path.join(outBak, "db", "postgres", "001.sql")));
    assert.ok(fs.existsSync(path.join(outBak, "ops", "linketicctl")));
    assert.ok(fs.existsSync(path.join(outBak, "manifest.json")));
    const bm = JSON.parse(fs.readFileSync(path.join(outBak, "backup-manifest.json"), "utf8"));
    assert.ok(bm.includes.includes("db") && bm.includes.includes("ops") && bm.includes.includes("manifest.json"));

    // 4. upgrade 非测试场景强制 --sha256 / --require-sha256
    const upgArgsLog = path.join(tmp, "upg-args.log");
    fs.mkdirSync(path.join(rootDir, "ops", "upgrade"), { recursive: true });
    writeExe(
      path.join(rootDir, "ops", "upgrade"),
      "linketic-upgrade.sh",
      `#!/usr/bin/env bash\nprintf '%s\\n' "$*" > "${toPosix(upgArgsLog)}"\nexit 0\n`,
    );
    const pkgPath = path.join(tmp, "pkg.tar.gz");
    const pkgSha = makeTarGz(bashBin, pkgPath, { "manifest.json": '{"version":"1.6.1","target_schema_version":15}\n' });
    const noShaRes = spawnSync(
      bashBin,
      ["--noprofile", "--norc", toPosix(LINKETICCTL), "upgrade", "--package", toPosix(pkgPath), "--run-id", "00000000-0000-4000-8000-000000001001"],
      { env: { ...env, LINKETIC_ROOT: toPosix(rootDir), LINKETIC_ENV_FILE: toPosix(path.join(tmp, "no.env")) }, encoding: "utf8" },
    );
    assert.notEqual(noShaRes.status, 0, "未传 --sha256 时 upgrade 必须阻断");
    assert.equal(fs.existsSync(upgArgsLog), false);

    const withShaRes = spawnSync(
      bashBin,
      ["--noprofile", "--norc", toPosix(LINKETICCTL), "upgrade", "--package", toPosix(pkgPath), "--sha256", pkgSha, "--run-id", "00000000-0000-4000-8000-000000001002"],
      { env: { ...env, LINKETIC_ROOT: toPosix(rootDir), LINKETIC_ENV_FILE: toPosix(path.join(tmp, "no.env")) }, encoding: "utf8" },
    );
    assert.equal(withShaRes.status, 0, withShaRes.stderr);
    assert.match(fs.readFileSync(upgArgsLog, "utf8"), /--require-sha256/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ops/upgrade/linketic-upgrade.sh: 安全解析 .env、完整 JSON 转义、缺 pg_dump 仍预检、DB_MIGRATED=1 失败告警", () => {
  const bashBin = findBash();
  assert.ok(bashBin, "需要可用 POSIX bash");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lk-v161-upg-"));
  try {
    // 1. json_escape fallback（无 jq 路径）转义 \、"、\r、\n、\t（通过 env 传入，避开 Windows argv 转义歧义）
    const noJqBin = path.join(tmp, "nojq");
    fs.mkdirSync(noJqBin, { recursive: true });
    const rawSpecial = 'a\\b"c\nd\te\r';
    const escTest = spawnSync(
      bashBin,
      [
        "--noprofile",
        "--norc",
        "-c",
        `eval "$(sed -n '/^json_escape()/,/^}/p' "${toPosix(UPGRADE_SH)}")"; json_escape "$TEST_RAW"`,
      ],
      { env: { PATH: gitBashPath(bashBin, [noJqBin]), TEST_RAW: rawSpecial }, encoding: "utf8" },
    );
    assert.equal(escTest.status, 0, escTest.stderr);
    assert.equal(JSON.parse(escTest.stdout), rawSpecial);

    // 2. DB 迁移后 ClickHouse 阶段失败：必须告警 DB_MIGRATED=1 与最高迁移版本，且不泄露命令执行
    const pwnFile = path.join(tmp, "upg-pwned");
    const rootDir = path.join(tmp, "inst");
    const bakRoot = path.join(tmp, "baks");
    const stateDir = path.join(tmp, "states");
    const mockBin = path.join(tmp, "mockbin");
    fs.mkdirSync(path.join(rootDir, "bin"), { recursive: true });
    fs.mkdirSync(path.join(rootDir, "product"), { recursive: true });
    fs.mkdirSync(bakRoot, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(mockBin, { recursive: true });
    fs.writeFileSync(path.join(rootDir, "bin", "core-api"), "old", "utf8");
    const envFile = path.join(tmp, ".env");
    fs.writeFileSync(
      envFile,
      [
        "POSTGRES_DSN=postgres://u:pw@127.0.0.1:5432/lk?sslmode=disable",
        "CLICKHOUSE_DSN=http://u:pw@127.0.0.1:8123/lk",
        `CANARY=$(touch "${toPosix(pwnFile)}")`,
      ].join("\n") + "\n",
      "utf8",
    );
    const sqlLog = path.join(tmp, "sql.log");
    writeExe(
      mockBin,
      "psql",
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${toPosix(sqlLog)}"
if [[ "$*" == *"--single-transaction"* ]]; then
  cat >/dev/null
  exit 0
fi
if [[ "$*" == *"MAX(version_id)"* ]]; then
  echo "14"
  exit 0
fi
if [[ "$*" == *"SELECT COUNT(*)"* ]]; then
  echo "0"
  exit 0
fi
if [[ "$*" == *"RETURNING id"* ]]; then
  printf '%s' "$*" | sed -nE "s/.*WHERE id='([0-9a-fA-F-]+)'.*/\\1/p"
  exit 0
fi
exit 0
`,
    );
    writeExe(mockBin, "pg_dump", "#!/usr/bin/env bash\necho DUMP\nexit 0\n");
    writeExe(mockBin, "pg_restore", "#!/usr/bin/env bash\nexit 0\n");
    writeExe(mockBin, "systemctl", "#!/usr/bin/env bash\nexit 1\n");

    const pkgPath = path.join(tmp, "v161.tar.gz");
    const pkgSha = makeTarGz(bashBin, pkgPath, {
      "manifest.json": '{"version":"1.6.1","target_schema_version":15,"schema_compatibility":"manual_db_restore_required"}\n',
      "db/postgres/015_test.sql": "-- +goose Up\nSELECT 1;\n",
      "bin/core-api": "new",
    });

    const res = spawnSync(
      bashBin,
      [
        "--noprofile",
        "--norc",
        toPosix(UPGRADE_SH),
        "--run-id",
        "00000000-0000-4000-8000-000000001003",
        "--source",
        "upload",
        "--package",
        toPosix(pkgPath),
        "--sha256",
        pkgSha,
        "--require-sha256",
      ],
      {
        env: {
          PATH: gitBashPath(bashBin, [mockBin]),
          BASH_ENV: "",
          LINKETIC_ROOT: toPosix(rootDir),
          LINKETIC_BACKUP_ROOT: toPosix(bakRoot),
          LINKETIC_ENV_FILE: toPosix(envFile),
          LINKETIC_RUN_STATE_DIR: toPosix(stateDir),
          LINKETIC_CURRENT_VERSION: "1.6.0",
        },
        encoding: "utf8",
      },
    );
    assert.notEqual(res.status, 0);
    assert.equal(fs.existsSync(pwnFile), false, "linketic-upgrade.sh 不得执行 .env 中的命令替换");
    assert.match(res.stderr, /DB_MIGRATED=1/);
    assert.match(res.stderr, /最高已应用迁移版本=v15(?![0-9])/);
    assert.match(res.stderr, /manual_db_restore_required/);
    const stateJson = JSON.parse(fs.readFileSync(path.join(stateDir, "00000000-0000-4000-8000-000000001003.status"), "utf8"));
    assert.equal(stateJson.state, "failed");
    assert.match(stateJson.reason, /DB_MIGRATED=1/);
    assert.match(stateJson.reason, /最高已应用迁移版本=v15(?![0-9])/);
    assert.equal(fs.readFileSync(path.join(rootDir, "bin", "core-api"), "utf8"), "old");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function setupUpgradeFixture(tmp, bashBin, opts) {
  const rootDir = path.join(tmp, "inst");
  const bakRoot = path.join(tmp, "baks");
  const stateDir = path.join(tmp, "states");
  const mockBin = path.join(tmp, "mockbin");
  fs.mkdirSync(path.join(rootDir, "bin"), { recursive: true });
  fs.mkdirSync(path.join(rootDir, "product"), { recursive: true });
  fs.mkdirSync(bakRoot, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(mockBin, { recursive: true });
  fs.writeFileSync(path.join(rootDir, "bin", "core-api"), "old", "utf8");
  const envFile = path.join(tmp, ".env");
  fs.writeFileSync(envFile, opts.envLines.join("\n") + "\n", "utf8");
  const sqlLog = path.join(tmp, "sql.log");
  writeExe(mockBin, "psql", opts.psqlScript(sqlLog));
  writeExe(mockBin, "pg_dump", opts.pgDumpScript ?? "#!/usr/bin/env bash\necho DUMP\nexit 0\n");
  writeExe(mockBin, "pg_restore", "#!/usr/bin/env bash\nexit 0\n");
  writeExe(mockBin, "systemctl", "#!/usr/bin/env bash\nexit 1\n");
  const pkgPath = path.join(tmp, "pkg.tar.gz");
  const pkgSha = makeTarGz(bashBin, pkgPath, opts.pkgFiles);
  return { rootDir, bakRoot, stateDir, mockBin, envFile, sqlLog, pkgPath, pkgSha };
}

function runUpgradeScript(bashBin, fx, runId) {
  return spawnSync(
    bashBin,
    [
      "--noprofile",
      "--norc",
      toPosix(UPGRADE_SH),
      "--run-id",
      runId,
      "--source",
      "upload",
      "--package",
      toPosix(fx.pkgPath),
      "--sha256",
      fx.pkgSha,
      "--require-sha256",
    ],
    {
      env: {
        PATH: gitBashPath(bashBin, [fx.mockBin]),
        BASH_ENV: "",
        LINKETIC_ROOT: toPosix(fx.rootDir),
        LINKETIC_BACKUP_ROOT: toPosix(fx.bakRoot),
        LINKETIC_ENV_FILE: toPosix(fx.envFile),
        LINKETIC_RUN_STATE_DIR: toPosix(fx.stateDir),
        LINKETIC_CURRENT_VERSION: "1.6.0",
      },
      encoding: "utf8",
    },
  );
}

test("ops/upgrade/linketic-upgrade.sh: 未知版本路径（DB_MIGRATED=1 且最高版本为空/0/非正整数）输出 unknown 且不替换旧程序", () => {
  const bashBin = findBash();
  assert.ok(bashBin, "需要可用 POSIX bash");
  const cases = [
    { label: "empty", queryOutput: "", expectPattern: /最高已应用迁移版本=unknown/ },
    { label: "zero", queryOutput: "0", expectPattern: /最高已应用迁移版本=unknown/ },
    { label: "nonnum", queryOutput: "not_a_num", expectPattern: /最高已应用迁移版本=unknown/ },
    { label: "positive15", queryOutput: "15", expectPattern: /最高已应用迁移版本=v15(?![0-9])/ },
  ];
  for (let i = 0; i < cases.length; i++) {
    const tc = cases[i];
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `lk-v162-unk-${tc.label}-`));
    try {
      const rootDir = path.join(tmp, "inst");
      const bakDir = path.join(tmp, "baks", "bak-test");
      const stateDir = path.join(tmp, "states");
      const mockBin = path.join(tmp, "mockbin");
      fs.mkdirSync(path.join(rootDir, "bin"), { recursive: true });
      fs.mkdirSync(bakDir, { recursive: true });
      fs.mkdirSync(stateDir, { recursive: true });
      fs.mkdirSync(mockBin, { recursive: true });
      const oldBin = path.join(rootDir, "bin", "core-api");
      fs.writeFileSync(oldBin, "old", "utf8");
      const runId = `00000000-0000-4000-8000-00000000200${i}`;
      writeExe(
        mockBin,
        "psql",
        `#!/usr/bin/env bash
if [[ "$*" == *"MAX(version_id)"* ]]; then
  printf '%s\\n' "$TEST_QUERY_OUT"
  exit 0
fi
if [[ "$*" == *"RETURNING id"* ]]; then
  printf '%s' "$*" | sed -nE "s/.*WHERE id='([0-9a-fA-F-]+)'.*/\\1/p"
  exit 0
fi
exit 0
`,
      );
      const script = [
        "set -euo pipefail",
        `RUN_ID="${runId}"`,
        `RUN_STATE_DIR="${toPosix(stateDir)}"`,
        `BACKUP_DIR="${toPosix(bakDir)}"`,
        "PG_CONN_READY=1",
        "SWAPPED=0",
        "BACKUP_COMPLETE=1",
        "DB_MIGRATED=1",
        'DB_MAX_APPLIED_SCHEMA=""',
        "BACKUP_MANIFEST_MODIFIED=0",
        "TERMINAL_WRITTEN=0",
        `eval "$(sed -n '/^redact_sensitive()/,/^}/p;/^json_escape()/,/^}/p;/^write_state_file()/,/^}/p;/^log_step()/,/^}/p;/^on_err()/,/^}/p' "${toPosix(UPGRADE_SH)}")"`,
        "trap on_err ERR",
        "false",
      ].join("\n");
      const res = spawnSync(bashBin, ["--noprofile", "--norc", "-c", script], {
        env: { PATH: gitBashPath(bashBin, [mockBin]), BASH_ENV: "", TEST_QUERY_OUT: tc.queryOutput },
        encoding: "utf8",
      });
      assert.notEqual(res.status, 0, `${tc.label}: on_err 应返回非 0`);
      assert.match(res.stderr, tc.expectPattern, `${tc.label}: stderr 版本文案不匹配`);
      assert.doesNotMatch(res.stderr, /v0(?![0-9])|v1515/, `${tc.label}: stderr 不得出现 v0 或 v1515`);
      const stateJson = JSON.parse(fs.readFileSync(path.join(stateDir, `${runId}.status`), "utf8"));
      assert.equal(stateJson.state, "failed");
      assert.match(stateJson.reason, /DB_MIGRATED=1/);
      assert.match(stateJson.reason, tc.expectPattern, `${tc.label}: .status reason 版本文案不匹配`);
      assert.doesNotMatch(stateJson.reason, /v0(?![0-9])|v1515/, `${tc.label}: .status reason 不得出现 v0 或 v1515`);
      assert.equal(fs.readFileSync(oldBin, "utf8"), "old", `${tc.label}: 旧程序不得被替换`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test("ops/upgrade/linketic-upgrade.sh: 未迁移阶段失败（BACKUP_COMPLETE=1、DB_MIGRATED=0）提示切换前阶段失败且不替换旧程序", () => {
  const bashBin = findBash();
  assert.ok(bashBin, "需要可用 POSIX bash");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lk-v162-premig-"));
  try {
    const runId = "00000000-0000-4000-8000-000000002010";
    const fx = setupUpgradeFixture(tmp, bashBin, {
      envLines: [
        "POSTGRES_DSN=postgres://u:pw@127.0.0.1:5432/lk?sslmode=disable",
        "CLICKHOUSE_DSN=http://u:pw@127.0.0.1:8123/lk",
      ],
      psqlScript: (sqlLog) => `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${toPosix(sqlLog)}"
if [[ "$*" == *"MAX(version_id)"* ]]; then
  echo "15"
  exit 0
fi
if [[ "$*" == *"SELECT COUNT(*)"* ]]; then
  echo "1"
  exit 0
fi
if [[ "$*" == *"RETURNING id"* ]]; then
  printf '%s' "$*" | sed -nE "s/.*WHERE id='([0-9a-fA-F-]+)'.*/\\1/p"
  exit 0
fi
exit 0
`,
      pkgFiles: {
        "manifest.json": '{"version":"1.6.1","target_schema_version":15}\n',
        "db/postgres/015_test.sql": "-- +goose Up\nSELECT 1;\n",
        "bin/core-api": "new",
      },
    });
    const res = runUpgradeScript(bashBin, fx, runId);
    assert.notEqual(res.status, 0);
    assert.doesNotMatch(res.stderr, /DB_MIGRATED=1/);
    const stateJson = JSON.parse(fs.readFileSync(path.join(fx.stateDir, `${runId}.status`), "utf8"));
    assert.equal(stateJson.state, "failed");
    assert.match(stateJson.reason, /切换前阶段失败，线上旧程序与静态站保持未改动/);
    assert.doesNotMatch(stateJson.reason, /DB_MIGRATED=1/);
    assert.equal(fs.readFileSync(path.join(fx.rootDir, "bin", "core-api"), "utf8"), "old");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ops/upgrade/linketic-upgrade.sh: 备份失败（pg_dump 非零，BACKUP_COMPLETE=0）提示备份未完成且不替换旧程序", () => {
  const bashBin = findBash();
  assert.ok(bashBin, "需要可用 POSIX bash");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lk-v162-bakfail-"));
  try {
    const runId = "00000000-0000-4000-8000-000000002011";
    const fx = setupUpgradeFixture(tmp, bashBin, {
      envLines: ["POSTGRES_DSN=postgres://u:pw@127.0.0.1:5432/lk?sslmode=disable"],
      psqlScript: (sqlLog) => `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${toPosix(sqlLog)}"
if [[ "$*" == *"RETURNING id"* ]]; then
  printf '%s' "$*" | sed -nE "s/.*WHERE id='([0-9a-fA-F-]+)'.*/\\1/p"
  exit 0
fi
exit 0
`,
      pgDumpScript: "#!/usr/bin/env bash\necho 'mock pg_dump failure' >&2\nexit 1\n",
      pkgFiles: {
        "manifest.json": '{"version":"1.6.1","target_schema_version":15}\n',
        "db/postgres/015_test.sql": "-- +goose Up\nSELECT 1;\n",
        "bin/core-api": "new",
      },
    });
    const res = runUpgradeScript(bashBin, fx, runId);
    assert.notEqual(res.status, 0);
    const stateJson = JSON.parse(fs.readFileSync(path.join(fx.stateDir, `${runId}.status`), "utf8"));
    assert.equal(stateJson.state, "failed");
    assert.match(stateJson.reason, /备份未完成，禁止从不完整目录回滚/);
    assert.equal(fs.readFileSync(path.join(fx.rootDir, "bin", "core-api"), "utf8"), "old");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ops/upgrade/linketic-upgrade.sh: psql --single-transaction 消费 stdin 后退出 1 时 pipefail 触发 on_err 且不标记 DB_MIGRATED=1", () => {
  const bashBin = findBash();
  assert.ok(bashBin, "需要可用 POSIX bash");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lk-v162-pipefail-"));
  try {
    const runId = "00000000-0000-4000-8000-000000002012";
    const txStdinLog = path.join(tmp, "tx-stdin.sql");
    const fx = setupUpgradeFixture(tmp, bashBin, {
      envLines: ["POSTGRES_DSN=postgres://u:pw@127.0.0.1:5432/lk?sslmode=disable"],
      psqlScript: (sqlLog) => `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${toPosix(sqlLog)}"
if [[ "$*" == *"--single-transaction"* ]]; then
  cat > "${toPosix(txStdinLog)}"
  exit 1
fi
if [[ "$*" == *"MAX(version_id)"* ]]; then
  echo "14"
  exit 0
fi
if [[ "$*" == *"SELECT COUNT(*)"* ]]; then
  echo "0"
  exit 0
fi
if [[ "$*" == *"RETURNING id"* ]]; then
  printf '%s' "$*" | sed -nE "s/.*WHERE id='([0-9a-fA-F-]+)'.*/\\1/p"
  exit 0
fi
exit 0
`,
      pkgFiles: {
        "manifest.json": '{"version":"1.6.1","target_schema_version":15}\n',
        "db/postgres/015_test.sql": "-- +goose Up\nSELECT 1;\n",
        "bin/core-api": "new",
      },
    });
    const res = runUpgradeScript(bashBin, fx, runId);
    assert.notEqual(res.status, 0);
    assert.match(fs.readFileSync(fx.sqlLog, "utf8"), /--single-transaction/);
    assert.match(fs.readFileSync(txStdinLog, "utf8"), /INSERT INTO goose_db_version/);
    assert.doesNotMatch(res.stderr, /DB_MIGRATED=1/);
    const stateJson = JSON.parse(fs.readFileSync(path.join(fx.stateDir, `${runId}.status`), "utf8"));
    assert.equal(stateJson.state, "failed");
    assert.match(stateJson.reason, /切换前阶段失败，线上旧程序与静态站保持未改动/);
    assert.doesNotMatch(stateJson.reason, /DB_MIGRATED=1/);
    assert.equal(fs.readFileSync(path.join(fx.rootDir, "bin", "core-api"), "utf8"), "old");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ops/docker/base/docker-ctl.sh: upgrade-local 切换失败还原受管文件与动态兼容窗口判断", () => {
  const bashBin = findBash();
  assert.ok(bashBin, "需要可用 POSIX bash");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lk-v161-dctl-"));
  try {
    // 1. upgrade-local 在 dc config -q 失败时必须还原 docker-compose.bt.yml、docker-ctl.sh、nginx/site.conf 和 .env
    const relDir = path.join(tmp, "rel");
    fs.mkdirSync(relDir, { recursive: true });
    const bundlePath = path.join(relDir, "linketic-v1.6.1-docker-bundle.tar.gz");
    const imagesPath = path.join(relDir, "linketic-v1.6.1-docker-images-amd64.tar.gz");
    const bundleSha = makeTarGz(bashBin, bundlePath, {
      "bt/docker-compose.bt.yml": "# NEW_COMPOSE_V161\nservices: {}\n",
      "bt/docker-ctl.sh": deriveRouteCtl("docker-compose.bt.yml") + "\n# NEW_CTL_MARKER\n",
      "bt/nginx/site.conf": "# NEW_NGINX_V161\n",
    });
    fs.writeFileSync(imagesPath, "fake-img", "utf8");
    const imagesSha = sha256Hex(fs.readFileSync(imagesPath));
    fs.writeFileSync(
      path.join(relDir, "SHA256SUMS"),
      `${bundleSha}  linketic-v1.6.1-docker-bundle.tar.gz\n${imagesSha}  linketic-v1.6.1-docker-images-amd64.tar.gz\n`,
      "utf8",
    );

    const appDir = path.join(tmp, "bt");
    fs.mkdirSync(path.join(appDir, "nginx"), { recursive: true });
    fs.mkdirSync(path.join(appDir, "backups"), { recursive: true });
    const oldCtl = deriveRouteCtl("docker-compose.bt.yml");
    fs.writeFileSync(path.join(appDir, "docker-ctl.sh"), oldCtl, { encoding: "utf8", mode: 0o755 });
    fs.writeFileSync(path.join(appDir, "docker-compose.bt.yml"), "# OLD_COMPOSE_V160\nservices: {}\n", "utf8");
    fs.writeFileSync(path.join(appDir, "nginx", "site.conf"), "# OLD_NGINX_V160\n", "utf8");
    const oldEnv = [
      "GATEWAY_MODE=internal",
      "LINKETIC_IMAGE=linketic/linketic:1.6.0",
      "POSTGRES_DB=linketic_prod",
      "POSTGRES_USER=linketic",
      "POSTGRES_DSN=postgres://linketic:pw@postgres:5432/linketic_prod?sslmode=disable",
      "",
    ].join("\n");
    fs.writeFileSync(path.join(appDir, ".env"), oldEnv, "utf8");

    const mockBin = path.join(tmp, "mockbin");
    fs.mkdirSync(mockBin, { recursive: true });
    writeExe(
      mockBin,
      "docker",
      `#!/usr/bin/env bash
if [[ "$1" == "compose" ]]; then
  if [[ "$*" == *"ps --status running --services"* ]]; then echo "postgres"; exit 0; fi
  if [[ "$*" == *"exec -T postgres pg_dump"* ]]; then echo "MOCK_DUMP"; exit 0; fi
  if [[ "$*" == *"exec -T postgres pg_restore --list"* ]]; then echo "1; TABLE public x"; exit 0; fi
  if [[ "$*" == *"exec -T postgres psql"* && "$*" == *"MAX(version_id)"* ]]; then echo "15"; exit 0; fi
  if [[ "$*" == *"config -q"* ]]; then echo "bad compose" >&2; exit 1; fi
  exit 0
fi
if [[ "$1" == "load" ]]; then exit 0; fi
if [[ "$1" == "run" && "$*" == *"cli version"* ]]; then echo "Linketic v1.6.1 (Schema: v15)"; exit 0; fi
exit 0
`,
    );

    const res = spawnSync(
      bashBin,
      ["--noprofile", "--norc", toPosix(path.join(appDir, "docker-ctl.sh")), "upgrade-local", "--version", "1.6.1", "--dir", toPosix(relDir)],
      { cwd: appDir, env: { PATH: gitBashPath(bashBin, [mockBin]), BASH_ENV: "" }, encoding: "utf8" },
    );
    assert.notEqual(res.status, 0, "dc config -q 失败时 upgrade-local 必须返回非 0");
    assert.equal(fs.readFileSync(path.join(appDir, ".env"), "utf8"), oldEnv, ".env 必须还原");
    assert.equal(fs.readFileSync(path.join(appDir, "docker-compose.bt.yml"), "utf8"), "# OLD_COMPOSE_V160\nservices: {}\n", "compose 文件必须还原");
    assert.equal(fs.readFileSync(path.join(appDir, "nginx", "site.conf"), "utf8"), "# OLD_NGINX_V160\n", "nginx 配置必须还原");
    assert.equal(fs.readFileSync(path.join(appDir, "docker-ctl.sh"), "utf8"), oldCtl, "docker-ctl.sh 必须还原");

    // 2. 动态兼容窗口判断（15->14、14->13、13->12、10->9、自定义 16:15、拒绝未授权 16:15 与非法格式）
    const marker = 'ACTION="${1:-help}"';
    const rawCtl = fs.readFileSync(DOCKER_CTL, "utf8");
    const srcCtl = path.join(tmp, "ctl-src.sh");
    fs.writeFileSync(srcCtl, rawCtl.slice(0, rawCtl.indexOf(marker)), "utf8");

    const checkWindow = (cur, img, extraEnv = {}) =>
      spawnSync(
        bashBin,
        ["--noprofile", "--norc", "-c", `set -euo pipefail; source "${toPosix(srcCtl)}"; _lookup_rollback_compat_window "${cur}" "${img}"`],
        { env: { PATH: gitBashPath(bashBin), ...extraEnv }, encoding: "utf8" },
      );

    assert.equal(checkWindow(10, 9).status, 0);
    assert.equal(checkWindow(13, 12).status, 0);
    assert.equal(checkWindow(14, 13).status, 0);
    assert.equal(checkWindow(15, 14).status, 0);
    assert.notEqual(checkWindow(11, 10).status, 0);
    assert.notEqual(checkWindow(16, 15).status, 0);
    assert.equal(checkWindow(16, 15, { ROLLBACK_COMPAT_WINDOWS: "16:15" }).status, 0);
    assert.notEqual(checkWindow(16, 15, { ROLLBACK_COMPAT_WINDOWS: "bad-spec" }).status, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("docker-compose 与网关模板: 移除空默认覆写键、Caddy 剥离 CF-Connecting-IP 且含 alipay/wechat、面板后台放行 brand-assets", () => {
  const baseTxt = fs.readFileSync(BASE_COMPOSE, "utf8");
  for (const svc of ["x-app-env:", "x-app-common:", "core-api:", "worker:", "gateway:"]) {
    const start = baseTxt.indexOf(svc);
    assert.ok(start >= 0, `缺少 ${svc}`);
    const nextSvc = baseTxt.indexOf("\n  ", start + svc.length);
    const block = baseTxt.slice(start, svc.startsWith("x-") ? baseTxt.indexOf("\n\n", start) : baseTxt.indexOf("\n    depends_on:", start));
    assert.ok(block.length > 0 && nextSvc !== 0);
    assert.equal(/"\$\{[A-Z0-9_]+:-\}"/.test(block), false, `${svc} 不得包含会覆盖 env_file 的 "\${VAR:-}" 空默认键`);
  }
  const gwTxt = fs.readFileSync(GW_COMPOSE, "utf8");
  assert.equal(/\$\{[A-Z0-9_]+:-\}/.test(gwTxt), false, "docker-compose.gateway.yml 不得包含会覆盖 env_file 的 \${VAR:-} 空默认键");
  const caddy = fs.readFileSync(NATIVE_CADDY, "utf8");
  assert.match(caddy, /\/callbacks\/alipay/);
  assert.match(caddy, /\/callbacks\/wechat/);
  assert.equal((caddy.match(/header_up -CF-Connecting-IP/g) || []).length, 5, "所有 5 个 reverse_proxy 块均应剥离外部 CF-Connecting-IP");
  for (const f of [BT_ADMIN_TMPL, PANEL_ADMIN_TMPL]) {
    const txt = fs.readFileSync(f, "utf8");
    assert.match(txt, /api\/v1\/brand-assets/);
    assert.match(txt, /brand-assets/);
  }
});

test("ops/install.sh: write_initial_env 补齐生产必需模式默认项并完整透传 --env-file", () => {
  const bashBin = findBash();
  assert.ok(bashBin, "需要可用 POSIX bash");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lk-v161-inst-"));
  try {
    const inEnv = path.join(tmp, "input.env");
    const outEnv = path.join(tmp, "out.env");
    fs.writeFileSync(
      inEnv,
      [
        "APP_ENV=production",
        "WEB_ORIGIN=https://www.acme.example",
        "APP_ORIGIN=https://app.acme.example",
        "STAFF_ORIGIN=https://admin.acme.example",
        "SHORT_HOST=s.acme.example",
        "POSTGRES_DSN=postgres://u:p@db:5432/lk",
        "REDIS_URL=redis://redis:6379/0",
        "SMTP_HOST=smtp.acme.example",
        "SMTP_PASSWORD=p@ss$word(1)",
        "GOOGLE_CLIENT_ID=gid-123.apps.googleusercontent.com",
        "STRIPE_SECRET_KEY=sk_live_placeholder_test",
        "ALLOW_REAL_EMAIL=true",
      ].join("\n") + "\n",
      "utf8",
    );
    const fnSrc = [
      `INPUT_ENV_FILE="${toPosix(inEnv)}"`,
      `ENV_FILE="${toPosix(outEnv)}"`,
      `INSTALL_ROOT="/opt/linketic"`,
      `DATA_DIR="/var/lib/linketic"`,
      `BACKUP_DIR="/opt/linketic/backups"`,
      `ALLOW_TEST_HOSTS=0`,
      `CFG_APP_ENV=production CFG_REGION=global CFG_BRAND=Linketic`,
      `CFG_WEB_ORIGIN=https://www.acme.example CFG_APP_ORIGIN=https://app.acme.example CFG_STAFF_ORIGIN=https://admin.acme.example`,
      `CFG_SHORT_HOST=s.acme.example CFG_FILE_HOST=f.acme.example CFG_SAAS_TARGET=s.acme.example`,
      `CFG_PG_DSN=postgres://u:p@db:5432/lk CFG_PG_MIGRATE_DSN="" CFG_PG_RUNTIME_ROLE=""`,
      `CFG_REDIS_URL=redis://redis:6379/0 CFG_CLICKHOUSE_DSN=""`,
      `CFG_S3_ENDPOINT="" CFG_S3_BUCKET="" CFG_S3_REGION=auto CFG_S3_AK="" CFG_S3_SK=""`,
      `eval "$(sed -n '/^read_env_key()/,/^}/p' "${toPosix(INSTALL_SH)}")"`,
      `eval "$(sed -n '/^gen_rand_b64()/,/^}/p' "${toPosix(INSTALL_SH)}")"`,
      `eval "$(sed -n '/^gen_rand_hex()/,/^}/p' "${toPosix(INSTALL_SH)}")"`,
      `eval "$(sed -n '/^write_initial_env()/,/^}/p' "${toPosix(INSTALL_SH)}")"`,
      "write_initial_env",
    ].join("\n");
    const res = spawnSync(bashBin, ["--noprofile", "--norc", "-c", fnSrc], {
      env: { PATH: gitBashPath(bashBin) },
      encoding: "utf8",
    });
    assert.equal(res.status, 0, res.stderr);
    const out = fs.readFileSync(outEnv, "utf8");
    for (const expected of [
      "MAIL_MODE=smtp",
      "AUTH_MODE=live",
      "THREAT_MODE=webrisk",
      "FILESCAN_MODE=clamav",
      "BILLING_MODE=stripe",
      "DOMAIN_MODE=caddy",
      "TRUSTED_PROXY_CIDRS=127.0.0.1/32",
      "SMTP_HOST=smtp.acme.example",
      "SMTP_PASSWORD=p@ss$word(1)",
      "GOOGLE_CLIENT_ID=gid-123.apps.googleusercontent.com",
      "STRIPE_SECRET_KEY=sk_live_placeholder_test",
      "ALLOW_REAL_EMAIL=true",
    ]) {
      assert.ok(out.includes(expected), `输出 .env 缺少 ${expected}`);
    }
    assert.match(out, /^SESSION_SECRET=[0-9a-f]{64}$/m);
    assert.match(out, /^FIELD_ENCRYPTION_KEY=.+$/m);
    assert.match(out, /^ANALYTICS_DAILY_KEY=[0-9a-f]{64}$/m);
    assert.ok(!out.includes("POSTGRES_MIGRATE_DSN="), "运行 .env 不应包含 POSTGRES_MIGRATE_DSN");
    const installTxt = fs.readFileSync(INSTALL_SH, "utf8");
    assert.ok(!installTxt.includes("chmod 0640"), "ops/install.sh 不得将 .env 放宽至 0640");
    assert.match(installTxt, /chown "root:root" "\$ENV_FILE"/);
    const coreUnit = fs.readFileSync(path.join(ROOT, "ops", "native", "linketic-core-api.service"), "utf8");
    assert.ok(!coreUnit.includes("{{BACKUP_DIR}}"), "linketic-core-api.service ReadWritePaths 不得包含 {{BACKUP_DIR}}");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("scripts/release-gate.mjs: 解码校验 32 字节 FIELD_ENCRYPTION_KEY 并显式阻断缺依赖/未批准项", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lk-v161-rg-"));
  try {
    const envFile = path.join(tmp, "bad.env");
    fs.writeFileSync(
      envFile,
      [
        "APP_ENV=production",
        "AUTH_MODE=live",
        "THREAT_MODE=webrisk",
        "BILLING_MODE=stripe",
        "DOMAIN_MODE=caddy",
        "MAIL_MODE=smtp",
        "FILESCAN_MODE=clamav",
        "COOKIE_SECURE=true",
        "SESSION_SECRET=0123456789abcdef0123456789abcdef",
        "ANALYTICS_DAILY_KEY=0123456789abcdef0123456789abcdef",
        `FIELD_ENCRYPTION_KEY=${"a".repeat(32)}`,
        "WEB_ORIGIN=https://www.acme.example",
        "APP_ORIGIN=https://app.acme.example",
        "STAFF_ORIGIN=https://admin.acme.example",
      ].join("\n") + "\n",
      "utf8",
    );
    const res = spawnSync(process.execPath, [RELEASE_GATE_MJS, "--env-file", envFile], {
      cwd: ROOT,
      encoding: "utf8",
    });
    assert.equal(res.status, 1);
    const report = JSON.parse(fs.readFileSync(path.join(ROOT, "artifacts", "qa", "m8-release-gate.json"), "utf8"));
    const codes = new Set(report.blockers.map((b) => b.code));
    assert.ok(codes.has("INVALID_FIELD_ENCRYPTION_KEY"), "32 个 'a' 解码非 32 字节必须阻断");
    assert.ok(codes.has("MISSING_POSTGRES_DSN"));
    assert.ok(codes.has("MISSING_REDIS_URL"));
    assert.ok(codes.has("MISSING_SHORT_HOST"));
    assert.ok(codes.has("PRODUCTION_NOT_APPROVED"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("scripts/build-release.sh: manifest.json 使用 node 安全 JSON 序列化", () => {
  const txt = fs.readFileSync(BUILD_RELEASE_SH, "utf8");
  assert.ok(!txt.includes('"changelog_md": "${CHANGELOG}"'), "build-release.sh 不得未转义拼接 changelog_md");
  assert.match(txt, /JSON\.stringify\(manifest,\s*null,\s*2\)/);
  assert.match(txt, /release-gate --root "\$STAGE" --mode installable/);
});

test("scripts/verify-release-artifacts.mjs: 兼容可选 images-manifest.json 并校验 /app/rights 路径集合与内容 SHA-256", async () => {
  const bashBin = findBash();
  assert.ok(bashBin, "需要可用 POSIX bash");
  const mod = await import(`file://${VERIFY_ARTIFACTS_MJS.replace(/\\/g, "/")}`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lk-v161-vra-"));
  try {
    const assetsDir = path.join(tmp, "assets");
    fs.mkdirSync(assetsDir, { recursive: true });
    const ver = "1.6.1";
    const expectedAssets = [
      `linketic-v${ver}-linux-amd64.tar.gz`,
      `linketic-v${ver}-docker-bundle.tar.gz`,
      `linketic-v${ver}-docker-images-amd64.tar.gz`,
      `Linketic-v${ver}-operator-manual-zh.html`,
    ];
    const sumLines = [];
    for (const f of [...expectedAssets, "images-manifest.json"]) {
      const full = path.join(assetsDir, f);
      fs.writeFileSync(full, `payload-${f}\n`, "utf8");
      sumLines.push(`${sha256Hex(fs.readFileSync(full))}  ${f}`);
    }
    fs.writeFileSync(path.join(assetsDir, "SHA256SUMS"), sumLines.join("\n") + "\n", "utf8");

    // 1. images-manifest.json 在可选白名单内且摘要正确 -> 通过
    const shaOk = await mod.verifySha256Sums(assetsDir, expectedAssets);
    assert.equal(shaOk.ok, true, `images-manifest.json 应兼容通过: ${JSON.stringify(shaOk.errors)}`);

    // 2. 任意其他未预期文件仍必须阻断
    fs.writeFileSync(path.join(assetsDir, "unexpected.bin"), "x", "utf8");
    fs.appendFileSync(path.join(assetsDir, "SHA256SUMS"), `${sha256Hex(Buffer.from("x"))}  unexpected.bin\n`, "utf8");
    const shaBad = await mod.verifySha256Sums(assetsDir, expectedAssets);
    assert.equal(shaBad.ok, false);
    assert.ok(shaBad.errors.some((e) => e.includes("unexpected.bin")));

    // 3. 真实执行 probeScript 对照仓库权利源文件（正例 / 篡改 / 删一增一）
    const expectedMap = mod.buildExpectedImageRightsMap();
    const fakeRights = path.join(tmp, "rights");
    for (const rel of expectedMap.keys()) {
      const dst = path.join(fakeRights, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(ROOT, rel), dst);
    }
    const probePosix = toPosix(fakeRights);
    const runProbe = () =>
      spawnSync(bashBin, ["--noprofile", "--norc", "-c", mod.buildRightsProbeScript(probePosix)], {
        env: { PATH: gitBashPath(bashBin) },
        encoding: "utf8",
      });

    const pOk = runProbe();
    assert.equal(pOk.status, 0, pOk.stderr);
    const cmpOk = mod.compareImageRightsOutput("test:img", pOk.stdout, expectedMap);
    assert.equal(cmpOk.ok, true, JSON.stringify(cmpOk.errors));

    // 篡改 LICENSE 内容
    fs.writeFileSync(path.join(fakeRights, "LICENSE"), "tampered\n", "utf8");
    const pTamper = runProbe();
    assert.equal(pTamper.status, 0);
    const cmpTamper = mod.compareImageRightsOutput("test:img", pTamper.stdout, expectedMap);
    assert.equal(cmpTamper.ok, false, "篡改 /app/rights/LICENSE 必须被拦截");
    assert.ok(cmpTamper.errors.some((e) => e.includes("LICENSE") && e.includes("SHA-256")));

    // 删一增一（保持数量不变但路径集合不一致）
    fs.rmSync(path.join(fakeRights, "LICENSE"));
    fs.writeFileSync(path.join(fakeRights, "EXTRA.txt"), "extra\n", "utf8");
    const pSwap = runProbe();
    assert.equal(pSwap.status, 0);
    const cmpSwap = mod.compareImageRightsOutput("test:img", pSwap.stdout, expectedMap);
    assert.equal(cmpSwap.ok, false, "删一增一必须被拦截");
    assert.ok(cmpSwap.errors.some((e) => e.includes("缺少权利文件") && e.includes("LICENSE")));
    assert.ok(cmpSwap.errors.some((e) => e.includes("未预期文件") && e.includes("EXTRA.txt")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
