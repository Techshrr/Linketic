// P0-05 隔离演练脚本：静态检查 + 受控沙箱 8 场景实演（不触碰真实服务、数据库或生产环境）
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ROOT } from "./_env.mjs";

const scriptPath = path.join(ROOT, "ops", "upgrade", "linketic-upgrade.sh");
const script = fs.readFileSync(scriptPath, "utf8");

function findBash() {
  // Windows 下优先使用 usr\bin\bash.exe：Git\bin\bash.exe 包装器会强行前置 /mingw64/bin:/usr/bin 到 PATH
  const candidates = process.platform === "win32"
    ? [
        "D:\\Git\\usr\\bin\\bash.exe",
        "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
        "C:\\Program Files (x86)\\Git\\usr\\bin\\bash.exe",
        "D:\\Git\\bin\\bash.exe",
        "C:\\Program Files\\Git\\bin\\bash.exe",
        "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
      ]
    : ["/bin/bash", "/usr/bin/bash", "bash"];
  for (const c of candidates) {
    if (c === "bash" || fs.existsSync(c)) {
      try {
        execFileSync(c, ["--noprofile", "--norc", "-c", "echo ok"], { stdio: "pipe" });
        return c;
      } catch {
        // 跳过不可用 bash（例如未配置的 WSL）
      }
    }
  }
  return null;
}

function toPosix(p) {
  if (process.platform !== "win32") return p;
  return p.replace(/\\/g, "/").replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`);
}

const checks = [
  {
    name: "升级脚本使用严格 LF 换行符（无 CRLF）",
    pass: !script.includes("\r"),
  },
  {
    name: "强制检查 pg_dump 与 pg_restore 可用性（禁止无备份继续）",
    pass: script.includes("command -v pg_dump") && script.includes("command -v pg_restore") && script.includes("pg_restore --list"),
  },
  {
    name: "生成 backup-manifest.json 并记录 prev_version 与 db_dump_sha256",
    pass: script.includes("backup-manifest.json") && script.includes("prev_version") && script.includes("db_dump_sha256"),
  },
  {
    name: "增量 SQL 与 goose_db_version 在同一单事务提交",
    pass: script.includes("--single-transaction -v ON_ERROR_STOP=1") && script.includes("INSERT INTO goose_db_version"),
  },
  {
    name: "回滚阶段严禁忽略 systemctl restart 失败",
    pass: !/systemctl\s+restart\s+"\$svc"\s*\|\|\s*true/.test(script),
  },
  {
    name: "健康检查同时校验 /livez、/readyz、/api/v1/meta 版本与 /api/v1/plans，且支持 LINKETIC_HEALTH_TIMEOUT_SEC",
    pass:
      script.includes("/livez") &&
      script.includes("/readyz") &&
      script.includes("/api/v1/meta") &&
      script.includes("/api/v1/plans") &&
      script.includes("LINKETIC_HEALTH_TIMEOUT_SEC"),
  },
  {
    name: "不兼容迁移回滚输出 MANUAL_DB_RESTORE_REQUIRED=true 且禁止自动用旧 db.dump 覆盖新数据",
    pass:
      script.includes("manual_db_restore_required") &&
      script.includes("MANUAL_DB_RESTORE_REQUIRED=true") &&
      script.includes("rollback_manual_db_required") &&
      script.includes("禁止自动用旧 db.dump 覆盖新数据"),
  },
  {
    name: "禁止无条件静默吞掉二进制或静态文件备份错误",
    pass: !script.includes('cp -a "$INSTALL_ROOT/bin/." "$BACKUP_DIR/bin/" 2>/dev/null || true'),
  },
  {
    name: "提前退出终态保障（fail_early / BACKUP_COMPLETE / on_exit / 状态文件）",
    pass:
      script.includes("BACKUP_COMPLETE=0") &&
      script.includes("BACKUP_COMPLETE=1") &&
      script.includes("fail_early()") &&
      script.includes("TERMINAL_WRITTEN=0") &&
      script.includes("LINKETIC_RUN_STATE_DIR") &&
      script.includes("备份未完成，禁止从不完整目录回滚"),
  },
];

// 受控沙箱基础 POSIX 工具白名单（精确省略 pg_dump，且绝不把 /usr/bin 或 /bin 加回子进程 PATH）
const ALLOWED_POSIX_TOOLS = [
  "date",
  "mktemp",
  "mkdir",
  "cp",
  "mv",
  "rm",
  "awk",
  "sed",
  "grep",
  "tr",
  "head",
  "cut",
  "sort",
  "basename",
  "tar",
  "sha256sum",
  "install",
  "chmod",
  "sleep",
  "cat",
  "dirname",
  "ls",
];

function buildSandboxBin(bashBin, sandboxBin) {
  fs.mkdirSync(sandboxBin, { recursive: true });
  const lookupCmd = ALLOWED_POSIX_TOOLS.map((t) => `printf '%s=%s\\n' '${t}' "$(command -v '${t}' 2>/dev/null || true)"`).join("; ");
  const lookupPath = process.platform === "win32"
    ? `${toPosix(path.dirname(bashBin))}:/usr/bin:/bin`
    : (process.env.PATH || "/usr/bin:/bin");
  const out = execFileSync(bashBin, ["--noprofile", "--norc", "-c", lookupCmd], {
    env: { ...process.env, PATH: lookupPath },
    stdio: "pipe",
  }).toString("utf8");
  const missing = [];
  for (const line of out.split(/\r?\n/)) {
    if (!line) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const name = line.slice(0, eq);
    const resolved = line.slice(eq + 1).trim();
    if (!resolved) {
      missing.push(name);
      continue;
    }
    const target = path.join(sandboxBin, name);
    if (process.platform === "win32") {
      const bashPosix = toPosix(bashBin);
      const wrapper = `#!${bashPosix}\nexec "${resolved}" "$@"\n`;
      fs.writeFileSync(target, wrapper, { encoding: "utf8", mode: 0o755 });
    } else {
      fs.symlinkSync(resolved, target);
    }
  }
  if (missing.length > 0) {
    throw new Error(`sandboxBin 缺少基础 POSIX 工具: ${missing.join(", ")}`);
  }
  if (fs.existsSync(path.join(sandboxBin, "pg_dump"))) {
    throw new Error("sandboxBin 不得包含 pg_dump");
  }
}

function writeExecutable(dir, name, content) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content.replace(/\r\n/g, "\n"), { encoding: "utf8", mode: 0o755 });
  return file;
}

function readCallLines(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").trim().split(/\r?\n/).filter(Boolean);
}

function writeRecordingPsql(mockBin, sqlLogPath) {
  writeExecutable(
    mockBin,
    "psql",
    `#!/bin/bash
printf '%s\\n' "$*" >> "${toPosix(sqlLogPath)}"
exit 0
`,
  );
}

function runInSandbox(bashBin, args, env) {
  const runner = 'export PATH="$1"; hash -r; shift; script="$1"; shift; source "$script" "$@"';
  const res = spawnSync(bashBin, ["--noprofile", "--norc", "-c", runner, "lk-sandbox", env.PATH, toPosix(scriptPath), ...args], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
  });
  return {
    status: res.status ?? -1,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
    combined: `${res.stdout || ""}${res.stderr || ""}`,
    error: res.error ? String(res.error) : null,
  };
}

function makeBaseEnv(mockBin, sandboxBin, installRoot, backupRoot, envFile, extra = {}) {
  return {
    PATH: `${toPosix(mockBin)}:${toPosix(sandboxBin)}`,
    BASH_ENV: "",
    SYSTEMROOT: process.env.SYSTEMROOT || "C:\\Windows",
    TEMP: os.tmpdir(),
    TMP: os.tmpdir(),
    HOME: path.dirname(envFile),
    LINKETIC_ROOT: toPosix(installRoot),
    LINKETIC_BACKUP_ROOT: toPosix(backupRoot),
    LINKETIC_ENV_FILE: toPosix(envFile),
    ...extra,
  };
}

const bashBin = findBash();
let bashSyntax = "SKIPPED (no usable bash)";
const sandboxResults = [];

if (bashBin) {
  try {
    execFileSync(bashBin, ["-n", toPosix(scriptPath)], { stdio: "pipe" });
    bashSyntax = "PASS";
  } catch (err) {
    bashSyntax = `FAIL: ${err.stderr?.toString() || err.message}`;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lk-upgrade-drill-"));
  try {
    const sandboxBin = path.join(tmp, "sandboxbin");
    buildSandboxBin(bashBin, sandboxBin);

    const setupScenario = (name) => {
      const sDir = path.join(tmp, name);
      const installRoot = path.join(sDir, "opt");
      const backupRoot = path.join(sDir, "backups");
      const stateDir = path.join(sDir, "run-states");
      const mockBin = path.join(sDir, "mockbin");
      const envFile = path.join(sDir, "test.env");
      const sqlLog = path.join(sDir, "psql.sql.log");
      const svcLog = path.join(sDir, "systemctl.log");
      fs.mkdirSync(path.join(installRoot, "bin"), { recursive: true });
      fs.mkdirSync(path.join(installRoot, "product"), { recursive: true });
      fs.mkdirSync(backupRoot, { recursive: true });
      fs.mkdirSync(stateDir, { recursive: true });
      fs.mkdirSync(mockBin, { recursive: true });
      fs.writeFileSync(path.join(installRoot, "bin", "core-api"), "old-bin", "utf8");
      fs.writeFileSync(envFile, "POSTGRES_DSN=postgres://dummy:dummy@127.0.0.1:1/none\n", "utf8");
      return { sDir, installRoot, backupRoot, stateDir, mockBin, envFile, sqlLog, svcLog };
    };

    const setupBackup = (backupRoot, manifest) => {
      const bakDir = path.join(backupRoot, "bak-drill");
      fs.mkdirSync(path.join(bakDir, "bin"), { recursive: true });
      fs.mkdirSync(path.join(bakDir, "product"), { recursive: true });
      fs.writeFileSync(path.join(bakDir, "bin", "core-api"), "restored-bin", "utf8");
      fs.writeFileSync(path.join(bakDir, "backup-manifest.json"), JSON.stringify(manifest) + "\n", "utf8");
      return bakDir;
    };

    // 前置沙箱隔离自检
    {
      const s = setupScenario("preflight-isolation");
      const env = makeBaseEnv(s.mockBin, sandboxBin, s.installRoot, s.backupRoot, s.envFile);
      const checkRes = spawnSync(
        bashBin,
        [
          "--noprofile", "--norc", "-c",
          'export PATH="$1"; hash -r; printf "PATH=%s\\nPG_DUMP=%s\\nCURL=%s\\n" "$PATH" "$(command -v pg_dump || true)" "$(command -v curl || true)"',
          "lk-check", env.PATH,
        ],
        { env, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" },
      );
      const out = checkRes.stdout || "";
      const pass =
        checkRes.status === 0 &&
        out.includes(`PATH=${env.PATH}\n`) &&
        out.includes("PG_DUMP=\n") &&
        out.includes("CURL=\n");
      sandboxResults.push({
        name: "沙箱隔离自检：受控 PATH 严格排除 /usr/bin 与 /mingw64/bin（pg_dump 与宿主机 curl 不可见）",
        pass,
        output: out.trim(),
      });
    }

    // 演练 1：缺失 pg_dump
    {
      const s = setupScenario("case1-no-pgdump");
      const pkgPath = path.join(s.sDir, "pkg.tar.gz");
      fs.writeFileSync(pkgPath, "not-used-without-backup", "utf8");
      writeRecordingPsql(s.mockBin, s.sqlLog);
      writeExecutable(s.mockBin, "pg_restore", "#!/bin/bash\nexit 0\n");
      const env = makeBaseEnv(s.mockBin, sandboxBin, s.installRoot, s.backupRoot, s.envFile, {
        LINKETIC_CURRENT_VERSION: "1.1.2",
        LINKETIC_RUN_STATE_DIR: toPosix(s.stateDir),
      });
      const res = runInSandbox(
        bashBin,
        ["--run-id", "drill-1", "--source", "upload", "--package", toPosix(pkgPath)],
        env,
      );
      const oldStillIntact = fs.readFileSync(path.join(s.installRoot, "bin", "core-api"), "utf8") === "old-bin";
      const pass =
        res.status !== 0 &&
        res.status !== 127 &&
        res.stderr.includes("缺少 POSTGRES_DSN 或 pg_dump/pg_restore/psql 工具") &&
        oldStillIntact;
      sandboxResults.push({
        name: "沙箱演练 1：缺失 pg_dump 立即阻断（exit!=0 且 !=127、精确 stderr、旧二进制完好）",
        pass,
        exit_code: res.status,
        stderr: res.stderr.trim(),
      });
    }

    // 演练 2：回滚时 systemctl restart 失败
    {
      const s = setupScenario("case2-systemctl-fail");
      const bakDir = setupBackup(s.backupRoot, {
        schema_compatibility: "backward_compatible",
        prev_version: "1.1.2",
      });
      writeRecordingPsql(s.mockBin, s.sqlLog);
      writeExecutable(s.mockBin, "systemctl", `#!/bin/bash\necho "$*" >> "${toPosix(s.svcLog)}"\nexit 1\n`);
      writeExecutable(s.mockBin, "curl", "#!/bin/bash\necho '{\"version\":\"1.1.2\"}'\nexit 0\n");
      const env = makeBaseEnv(s.mockBin, sandboxBin, s.installRoot, s.backupRoot, s.envFile, {
        LINKETIC_HEALTH_TIMEOUT_SEC: "2",
        LINKETIC_RUN_STATE_DIR: toPosix(s.stateDir),
      });
      const res = runInSandbox(
        bashBin,
        ["--run-id", "drill-2", "--source", "rollback", "--backup-path", toPosix(bakDir)],
        env,
      );
      const svcCalls = readCallLines(s.svcLog);
      const sqlLines = readCallLines(s.sqlLog);
      const lastSql = sqlLines[sqlLines.length - 1] || "";
      const pass =
        res.status !== 0 &&
        svcCalls.length >= 1 &&
        lastSql.includes("state='failed'") &&
        lastSql.includes("finished_at=now()") &&
        !lastSql.includes("rolled_back");
      sandboxResults.push({
        name: "沙箱演练 2：回滚时 systemctl restart 失败必须报错退出且 SQL 记 failed 不含 rolled_back",
        pass,
        exit_code: res.status,
        systemctl_calls: svcCalls.length,
        last_sql: lastSql,
      });
    }

    // 演练 3：回滚后健康探针失败
    {
      const s = setupScenario("case3-health-fail");
      const bakDir = setupBackup(s.backupRoot, {
        schema_compatibility: "backward_compatible",
        prev_version: "1.1.2",
      });
      const curlLog = path.join(s.sDir, "curl.log");
      writeRecordingPsql(s.mockBin, s.sqlLog);
      writeExecutable(s.mockBin, "systemctl", `#!/bin/bash\necho "$*" >> "${toPosix(s.svcLog)}"\nexit 0\n`);
      writeExecutable(s.mockBin, "curl", `#!/bin/bash\necho "\${@: -1}" >> "${toPosix(curlLog)}"\necho 'HTTP 503' >&2\nexit 22\n`);
      const env = makeBaseEnv(s.mockBin, sandboxBin, s.installRoot, s.backupRoot, s.envFile, {
        LINKETIC_HEALTH_TIMEOUT_SEC: "2",
        LINKETIC_RUN_STATE_DIR: toPosix(s.stateDir),
      });
      const res = runInSandbox(
        bashBin,
        ["--run-id", "drill-3", "--source", "rollback", "--backup-path", toPosix(bakDir)],
        env,
      );
      const svcCalls = readCallLines(s.svcLog);
      const curlCalls = readCallLines(curlLog);
      const sqlLines = readCallLines(s.sqlLog);
      const lastSql = sqlLines[sqlLines.length - 1] || "";
      const pass =
        res.status !== 0 &&
        svcCalls.length === 4 &&
        curlCalls.length >= 1 &&
        lastSql.includes("state='failed'") &&
        lastSql.includes("finished_at=now()") &&
        !lastSql.includes("rolled_back");
      sandboxResults.push({
        name: "沙箱演练 3：回滚后健康探针失败必须报错退出且 SQL 记 failed 不含 rolled_back",
        pass,
        exit_code: res.status,
        systemctl_calls: svcCalls.length,
        curl_calls: curlCalls.length,
        last_sql: lastSql,
      });
    }

    // 演练 4：回滚后版本不匹配
    {
      const s = setupScenario("case4-version-mismatch");
      const bakDir = setupBackup(s.backupRoot, {
        schema_compatibility: "backward_compatible",
        prev_version: "1.1.2",
      });
      const curlLog = path.join(s.sDir, "curl.log");
      writeRecordingPsql(s.mockBin, s.sqlLog);
      writeExecutable(s.mockBin, "systemctl", `#!/bin/bash\necho "$*" >> "${toPosix(s.svcLog)}"\nexit 0\n`);
      writeExecutable(
        s.mockBin,
        "curl",
        `#!/bin/bash
url="\${@: -1}"
echo "$url" >> "${toPosix(curlLog)}"
case "$url" in
  */api/v1/meta) echo '{"version":"9.9.9"}' ;;
  */livez|*/readyz|*/api/v1/plans) echo '{"ok":true}' ;;
  *) exit 22 ;;
esac
exit 0
`,
      );
      const env = makeBaseEnv(s.mockBin, sandboxBin, s.installRoot, s.backupRoot, s.envFile, {
        LINKETIC_HEALTH_TIMEOUT_SEC: "2",
        LINKETIC_RUN_STATE_DIR: toPosix(s.stateDir),
      });
      const res = runInSandbox(
        bashBin,
        ["--run-id", "drill-4", "--source", "rollback", "--backup-path", toPosix(bakDir)],
        env,
      );
      const svcCalls = readCallLines(s.svcLog);
      const curlCalls = readCallLines(curlLog);
      const hitMeta = curlCalls.some((u) => u.endsWith("/api/v1/meta"));
      const sqlLines = readCallLines(s.sqlLog);
      const lastSql = sqlLines[sqlLines.length - 1] || "";
      const pass =
        res.status !== 0 &&
        svcCalls.length === 4 &&
        hitMeta &&
        lastSql.includes("state='failed'") &&
        lastSql.includes("finished_at=now()") &&
        !lastSql.includes("rolled_back");
      sandboxResults.push({
        name: "沙箱演练 4：回滚后版本不匹配（9.9.9 != 1.1.2）必须报错退出且 SQL 记 failed 不含 rolled_back",
        pass,
        exit_code: res.status,
        systemctl_calls: svcCalls.length,
        hit_meta: hitMeta,
        last_sql: lastSql,
      });
    }

    // 演练 5：manual_db_restore_required 回滚
    {
      const s = setupScenario("case5-manual-db-restore");
      const bakDir = setupBackup(s.backupRoot, {
        schema_compatibility: "manual_db_restore_required",
        prev_version: "1.1.2",
      });
      const curlLog = path.join(s.sDir, "curl.log");
      const sentinelFile = path.join(s.sDir, "pg_restore.called");
      writeRecordingPsql(s.mockBin, s.sqlLog);
      writeExecutable(s.mockBin, "systemctl", `#!/bin/bash\necho "$*" >> "${toPosix(s.svcLog)}"\nexit 0\n`);
      writeExecutable(
        s.mockBin,
        "curl",
        `#!/bin/bash
url="\${@: -1}"
echo "$url" >> "${toPosix(curlLog)}"
case "$url" in
  */api/v1/meta) echo '{"version":"1.1.2"}' ;;
  */livez|*/readyz|*/api/v1/plans) echo '{"ok":true}' ;;
  *) exit 22 ;;
esac
exit 0
`,
      );
      writeExecutable(
        s.mockBin,
        "pg_restore",
        `#!/bin/bash
echo "CALLED" >> "${toPosix(sentinelFile)}"
exit 99
`,
      );
      const env = makeBaseEnv(s.mockBin, sandboxBin, s.installRoot, s.backupRoot, s.envFile, {
        LINKETIC_HEALTH_TIMEOUT_SEC: "5",
        LINKETIC_RUN_STATE_DIR: toPosix(s.stateDir),
      });
      const res = runInSandbox(
        bashBin,
        ["--run-id", "drill-5", "--source", "rollback", "--backup-path", toPosix(bakDir)],
        env,
      );
      const svcCalls = readCallLines(s.svcLog);
      const curlCalls = readCallLines(curlLog);
      const sqlLines = readCallLines(s.sqlLog);
      const lastSql = sqlLines[sqlLines.length - 1] || "";
      const hitMeta = curlCalls.some((u) => u.endsWith("/api/v1/meta"));
      const hitPlans = curlCalls.some((u) => u.endsWith("/api/v1/plans"));
      const restoredOK = fs.readFileSync(path.join(s.installRoot, "bin", "core-api"), "utf8") === "restored-bin";
      const pgRestoreCalls = readCallLines(sentinelFile).length;
      const pass =
        res.status === 0 &&
        svcCalls.length === 4 &&
        hitMeta &&
        hitPlans &&
        restoredOK &&
        lastSql.includes("state='rolled_back'") &&
        lastSql.includes("finished_at=now()") &&
        res.combined.includes("MANUAL_DB_RESTORE_REQUIRED=true") &&
        res.combined.includes("禁止自动用旧 db.dump 覆盖新数据") &&
        pgRestoreCalls === 0;
      sandboxResults.push({
        name: "沙箱演练 5：manual_db_restore_required 回滚恢复程序并通过健康与版本校验（pg_restore 调用=0）",
        pass,
        exit_code: res.status,
        systemctl_calls: svcCalls.length,
        hit_meta: hitMeta,
        hit_plans: hitPlans,
        pg_restore_calls: pgRestoreCalls,
        last_sql: lastSql,
      });
    }

    // 演练 6：提前失败（缺 pg_dump）-> 断言 SQL 最终写 failed+finished_at、无 backup_path、零 systemctl、状态文件=failed
    {
      const s = setupScenario("case6-early-no-pgdump-sql");
      const pkgPath = path.join(s.sDir, "pkg.tar.gz");
      fs.writeFileSync(pkgPath, "synthetic-pkg", "utf8");
      writeRecordingPsql(s.mockBin, s.sqlLog);
      writeExecutable(s.mockBin, "pg_restore", "#!/bin/bash\nexit 0\n");
      writeExecutable(s.mockBin, "systemctl", `#!/bin/bash\necho "$*" >> "${toPosix(s.svcLog)}"\nexit 0\n`);
      const env = makeBaseEnv(s.mockBin, sandboxBin, s.installRoot, s.backupRoot, s.envFile, {
        LINKETIC_CURRENT_VERSION: "1.1.2",
        LINKETIC_RUN_STATE_DIR: toPosix(s.stateDir),
      });
      const res = runInSandbox(
        bashBin,
        ["--run-id", "drill-6", "--source", "upload", "--package", toPosix(pkgPath)],
        env,
      );
      const sqlLines = readCallLines(s.sqlLog);
      const lastSql = sqlLines[sqlLines.length - 1] || "";
      const anyBackupPath = sqlLines.some((l) => l.includes("backup_path="));
      const svcCalls = readCallLines(s.svcLog).length;
      const oldStillIntact = fs.readFileSync(path.join(s.installRoot, "bin", "core-api"), "utf8") === "old-bin";
      const stateFile = path.join(s.stateDir, "drill-6.status");
      const stateContent = fs.existsSync(stateFile) ? fs.readFileSync(stateFile, "utf8") : "";
      const pass =
        res.status === 1 &&
        lastSql.includes("UPDATE upgrade_runs") &&
        lastSql.includes("state='failed'") &&
        lastSql.includes("finished_at=now()") &&
        !anyBackupPath &&
        svcCalls === 0 &&
        oldStillIntact &&
        stateContent.includes('"state":"failed"');
      sandboxResults.push({
        name: "沙箱演练 6：缺 pg_dump 提前失败必须落库 failed+finished_at（无 backup_path、零回滚）",
        pass,
        exit_code: res.status,
        systemctl_calls: svcCalls,
        any_backup_path: anyBackupPath,
        state_file: stateContent.trim(),
        last_sql: lastSql,
      });
    }

    // 演练 7：提前失败（升级包不存在）-> SQL failed+finished_at、无 backup_path、零 systemctl
    {
      const s = setupScenario("case7-early-missing-pkg");
      const missingPkg = path.join(s.sDir, "does-not-exist.tar.gz");
      writeRecordingPsql(s.mockBin, s.sqlLog);
      writeExecutable(s.mockBin, "systemctl", `#!/bin/bash\necho "$*" >> "${toPosix(s.svcLog)}"\nexit 0\n`);
      const env = makeBaseEnv(s.mockBin, sandboxBin, s.installRoot, s.backupRoot, s.envFile, {
        LINKETIC_RUN_STATE_DIR: toPosix(s.stateDir),
      });
      const res = runInSandbox(
        bashBin,
        ["--run-id", "drill-7", "--source", "upload", "--package", toPosix(missingPkg)],
        env,
      );
      const sqlLines = readCallLines(s.sqlLog);
      const lastSql = sqlLines[sqlLines.length - 1] || "";
      const anyBackupPath = sqlLines.some((l) => l.includes("backup_path="));
      const svcCalls = readCallLines(s.svcLog).length;
      const oldStillIntact = fs.readFileSync(path.join(s.installRoot, "bin", "core-api"), "utf8") === "old-bin";
      const pass =
        res.status === 1 &&
        res.stderr.includes("升级包不存在") &&
        lastSql.includes("UPDATE upgrade_runs") &&
        lastSql.includes("state='failed'") &&
        lastSql.includes("finished_at=now()") &&
        !anyBackupPath &&
        svcCalls === 0 &&
        oldStillIntact;
      sandboxResults.push({
        name: "沙箱演练 7：升级包不存在提前失败必须落库 failed+finished_at（无 backup_path、零回滚）",
        pass,
        exit_code: res.status,
        systemctl_calls: svcCalls,
        any_backup_path: anyBackupPath,
        last_sql: lastSql,
      });
    }

    // 演练 8：提前失败（SHA-256 校验和不符）-> SQL failed+finished_at、无 backup_path、零 systemctl
    {
      const s = setupScenario("case8-early-sha-mismatch");
      const pkgPath = path.join(s.sDir, "pkg.tar.gz");
      fs.writeFileSync(pkgPath, "synthetic-pkg-bytes", "utf8");
      writeRecordingPsql(s.mockBin, s.sqlLog);
      writeExecutable(s.mockBin, "systemctl", `#!/bin/bash\necho "$*" >> "${toPosix(s.svcLog)}"\nexit 0\n`);
      const env = makeBaseEnv(s.mockBin, sandboxBin, s.installRoot, s.backupRoot, s.envFile, {
        LINKETIC_RUN_STATE_DIR: toPosix(s.stateDir),
      });
      const res = runInSandbox(
        bashBin,
        ["--run-id", "drill-8", "--source", "upload", "--package", toPosix(pkgPath), "--sha256", "0".repeat(64)],
        env,
      );
      const sqlLines = readCallLines(s.sqlLog);
      const lastSql = sqlLines[sqlLines.length - 1] || "";
      const anyBackupPath = sqlLines.some((l) => l.includes("backup_path="));
      const svcCalls = readCallLines(s.svcLog).length;
      const oldStillIntact = fs.readFileSync(path.join(s.installRoot, "bin", "core-api"), "utf8") === "old-bin";
      const pass =
        res.status === 1 &&
        res.stderr.includes("SHA-256 校验失败") &&
        lastSql.includes("UPDATE upgrade_runs") &&
        lastSql.includes("state='failed'") &&
        lastSql.includes("finished_at=now()") &&
        !anyBackupPath &&
        svcCalls === 0 &&
        oldStillIntact;
      sandboxResults.push({
        name: "沙箱演练 8：SHA-256 不符提前失败必须落库 failed+finished_at（无 backup_path、零回滚）",
        pass,
        exit_code: res.status,
        systemctl_calls: svcCalls,
        any_backup_path: anyBackupPath,
        last_sql: lastSql,
      });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const report = {
  checked_at: new Date().toISOString(),
  script: "ops/upgrade/linketic-upgrade.sh",
  bash_bin: bashBin,
  bash_syntax: bashSyntax,
  checks,
  sandbox_results: sandboxResults,
  passed:
    checks.every((c) => c.pass) &&
    sandboxResults.length === 9 &&
    sandboxResults.every((c) => c.pass) &&
    bashSyntax === "PASS",
};

const outDir = path.join(ROOT, "artifacts", "qa");
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, "upgrade-drill.json"), JSON.stringify(report, null, 2) + "\n", "utf8");

console.log("=== P0-05 升级脚本安全护栏与沙箱演练 ===");
console.log(`bash: ${bashBin || "none"} | bash -n: ${bashSyntax}`);
for (const c of [...checks, ...sandboxResults]) {
  console.log(`${c.pass ? "PASS" : "FAIL"}  ${c.name}`);
  if (!c.pass) {
    if ("exit_code" in c) console.log(`  exit_code=${c.exit_code}`);
    if (c.stderr) console.log(`  stderr=${c.stderr}`);
    if (c.output) console.log(`  output=${c.output}`);
    if ("last_sql" in c) console.log(`  last_sql=${c.last_sql}`);
    if ("state_file" in c) console.log(`  state_file=${c.state_file}`);
    if ("systemctl_calls" in c) console.log(`  systemctl_calls=${c.systemctl_calls}`);
    if ("any_backup_path" in c) console.log(`  any_backup_path=${c.any_backup_path}`);
    if ("pg_restore_calls" in c) console.log(`  pg_restore_calls=${c.pg_restore_calls}`);
  }
}
if (!report.passed) process.exit(1);
console.log("UPGRADE_DRILL=PASS");
