// P0-05 隔离演练脚本：静态检查 + Git Bash 沙箱实演（不触碰真实服务、数据库或生产环境）
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ROOT } from "./_env.mjs";

const scriptPath = path.join(ROOT, "ops", "upgrade", "linketic-upgrade.sh");
const script = fs.readFileSync(scriptPath, "utf8");

function findBash() {
  const candidates = process.platform === "win32"
    ? [
        "D:\\Git\\bin\\bash.exe",
        "D:\\Git\\usr\\bin\\bash.exe",
        "C:\\Program Files\\Git\\bin\\bash.exe",
        "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
        "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
      ]
    : ["/bin/bash", "/usr/bin/bash", "bash"];
  for (const c of candidates) {
    if (c === "bash" || fs.existsSync(c)) {
      try {
        execFileSync(c, ["-c", "echo ok"], { stdio: "pipe" });
        return c;
      } catch {
        // skip broken bash (e.g. unconfigured WSL)
      }
    }
  }
  return null;
}

const checks = [
  {
    name: "强制检查 pg_dump 与 pg_restore 可用性（禁止无备份继续）",
    pass: script.includes("command -v pg_dump") && script.includes("command -v pg_restore") && script.includes("pg_restore --list"),
  },
  {
    name: "生成 backup-manifest.json 并记录 db_dump_sha256",
    pass: script.includes("backup-manifest.json") && script.includes("db_dump_sha256"),
  },
  {
    name: "增量 SQL 与 goose_db_version 在同一单事务提交",
    pass: script.includes("--single-transaction -v ON_ERROR_STOP=1") && script.includes("INSERT INTO goose_db_version"),
  },
  {
    name: "健康检查同时校验 /livez、/readyz、/api/v1/meta 版本与 /api/v1/plans",
    pass: script.includes("/livez") && script.includes("/readyz") && script.includes("/api/v1/meta") && script.includes("/api/v1/plans"),
  },
  {
    name: "不兼容迁移回滚禁止自动用旧 db.dump 覆盖新数据",
    pass: script.includes("manual_db_restore_required") && script.includes("禁止自动用旧 db.dump 覆盖新数据"),
  },
  {
    name: "禁止无条件静默吞掉二进制或静态文件备份错误",
    pass: !script.includes('cp -a "$INSTALL_ROOT/bin/." "$BACKUP_DIR/bin/" 2>/dev/null || true'),
  },
];

const bashBin = findBash();
let bashSyntax = "SKIPPED (no usable bash)";
const sandboxResults = [];

function toPosix(p) {
  return p.replace(/\\/g, "/").replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`);
}

if (bashBin) {
  try {
    execFileSync(bashBin, ["-n", toPosix(scriptPath)], { stdio: "pipe" });
    bashSyntax = "PASS";
  } catch (err) {
    bashSyntax = `FAIL: ${err.stderr?.toString() || err.message}`;
  }

  // 在系统临时目录中演练缺失 pg_dump 阻断与不兼容回滚告警分支
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lk-upgrade-drill-"));
  try {
    const installRoot = path.join(tmp, "opt");
    const backupRoot = path.join(tmp, "backups");
    const envFile = path.join(tmp, "test.env");
    const pkgPath = path.join(tmp, "pkg.tar.gz");
    const mockBin = path.join(tmp, "mockbin");
    fs.mkdirSync(path.join(installRoot, "bin"), { recursive: true });
    fs.mkdirSync(path.join(installRoot, "product"), { recursive: true });
    fs.mkdirSync(backupRoot, { recursive: true });
    fs.mkdirSync(mockBin, { recursive: true });
    fs.writeFileSync(path.join(installRoot, "bin", "core-api"), "old-bin", "utf8");
    fs.writeFileSync(envFile, "POSTGRES_DSN=postgres://dummy:dummy@127.0.0.1:1/none\n", "utf8");
    fs.writeFileSync(pkgPath, "not-even-used", "utf8");

    // 场景 1：缺少 pg_dump 时必须立即拒绝退出非 0 且不篡改旧二进制
    let noDumpFailed = false;
    try {
      execFileSync(bashBin, [toPosix(scriptPath), "--run-id", "drill-1", "--source", "upload", "--package", toPosix(pkgPath)], {
        env: {
          ...process.env,
          PATH: process.platform === "win32" ? `${toPosix(mockBin)}:/usr/bin:/bin` : mockBin,
          LINKETIC_ROOT: toPosix(installRoot),
          LINKETIC_BACKUP_ROOT: toPosix(backupRoot),
          LINKETIC_ENV_FILE: toPosix(envFile),
        },
        stdio: "pipe",
      });
    } catch {
      noDumpFailed = true;
    }
    const oldStillIntact = fs.readFileSync(path.join(installRoot, "bin", "core-api"), "utf8") === "old-bin";
    sandboxResults.push({
      name: "沙箱演练 1：缺失 pg_dump 时立即失败且旧二进制完好",
      pass: noDumpFailed && oldStillIntact,
    });

    // 场景 2：带 manual_db_restore_required 清单执行回滚时必须输出不覆盖数据库告警
    const bakDir = path.join(backupRoot, "bak-compat");
    fs.mkdirSync(path.join(bakDir, "bin"), { recursive: true });
    fs.mkdirSync(path.join(bakDir, "product"), { recursive: true });
    fs.writeFileSync(path.join(bakDir, "bin", "core-api"), "restored-bin", "utf8");
    fs.writeFileSync(path.join(bakDir, "backup-manifest.json"), JSON.stringify({ schema_compatibility: "manual_db_restore_required" }), "utf8");
    // 创建无害 mock systemctl
    const mockSystemctl = path.join(mockBin, "systemctl");
    fs.writeFileSync(mockSystemctl, "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
    let rbOut = "";
    try {
      rbOut = execFileSync(
        bashBin,
        [toPosix(scriptPath), "--run-id", "drill-2", "--source", "rollback", "--backup-path", toPosix(bakDir)],
        {
          env: {
            ...process.env,
            PATH: `${toPosix(mockBin)}:/usr/bin:/bin`,
            LINKETIC_ROOT: toPosix(installRoot),
            LINKETIC_BACKUP_ROOT: toPosix(backupRoot),
            LINKETIC_ENV_FILE: toPosix(envFile),
          },
          stdio: "pipe",
        },
      ).toString("utf8");
    } catch (err) {
      rbOut = `${err.stdout?.toString() || ""}${err.stderr?.toString() || ""}`;
    }
    const restoredOK = fs.readFileSync(path.join(installRoot, "bin", "core-api"), "utf8") === "restored-bin";
    sandboxResults.push({
      name: "沙箱演练 2：不兼容迁移回滚恢复程序并显式提示禁止覆盖数据库",
      pass: restoredOK && rbOut.includes("禁止自动用旧 db.dump 覆盖新数据"),
    });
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
    sandboxResults.every((c) => c.pass) &&
    !bashSyntax.startsWith("FAIL"),
};

const outDir = path.join(ROOT, "artifacts", "qa");
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, "upgrade-drill.json"), JSON.stringify(report, null, 2) + "\n", "utf8");

console.log("=== P0-05 升级脚本安全护栏与沙箱演练 ===");
console.log(`bash: ${bashBin || "none"} | bash -n: ${bashSyntax}`);
for (const c of [...checks, ...sandboxResults]) {
  console.log(`${c.pass ? "PASS" : "FAIL"}  ${c.name}`);
}
if (!report.passed) process.exit(1);
console.log("UPGRADE_DRILL=PASS");
