import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..", "..");

function readUtf8(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

function findGoBinary() {
  const candidates = [
    path.join("D:", "Project", "www.linketic.com", ".local", "go", "bin", "go.exe"),
    path.join(ROOT, ".local", "go", "bin", "go.exe"),
    path.join(ROOT, ".local", "go", "bin", "go"),
    "go",
  ];
  for (const bin of candidates) {
    const res = spawnSync(bin, ["version"], { encoding: "utf8" });
    if (res.status === 0) return bin;
  }
  return null;
}

function createFakeDockerAppRoot(dir, expectedSchema, version) {
  const write = (rel, content) => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  };
  for (const bin of ["core-api", "worker", "edge-router", "analytics-worker", "linketic-cli"]) {
    write(`bin/${bin}`, "stub-binary");
  }
  for (let i = 1; i <= expectedSchema; i++) {
    write(`db/postgres/${String(i).padStart(3, "0")}_m.sql`, "-- +goose Up\nSELECT 1;\n");
  }
  write("db/clickhouse/001_analytics.sql", "CREATE TABLE analytics_events (x UInt8) ENGINE=Memory;");
  write("db/clickhouse/002_analytics_status_geo.sql", "CREATE TABLE analytics_status_geo (x UInt8) ENGINE=Memory;");
  write("product/mail/catalog.json", "{}");
  write("product/mail/layout.html", "<html></html>");
  write("product/mail/layout.txt", "mail");
  write("product/plans.json", '[{"tier":"free"}]');
  for (const doc of ["abuse", "aup", "billing", "cookies", "dpa", "privacy", "retention", "sla", "terms"]) {
    write(`product/legal/${doc}.md`, "草案 {{operator}}");
  }
  for (const app of ["web", "dashboard", "admin"]) {
    write(`static-src/${app}/index.html`, "<html></html>");
  }
  write(
    "manifest.json",
    JSON.stringify(
      {
        version,
        stage: `V${version}`,
        commit: "abc1234",
        built_at: "2026-12-30T00:00:00Z",
        expected_schema: expectedSchema,
        target_schema_version: expectedSchema,
        deploy_mode: "docker",
        platform: "linux/amd64",
        components: ["core-api", "worker", "edge-router", "analytics-worker", "linketic-cli"],
      },
      null,
      2,
    ),
  );
}

test("Dockerfile 打包 product/plans.json 并生成真实 /app/manifest.json", () => {
  const df = readUtf8("ops/docker/Dockerfile");
  assert.match(df, /COPY\s+--chown=linketic:linketic\s+product\/plans\.json\s+\/app\/product\/plans\.json/);
  assert.match(df, /\/app\/bin\/linketic-cli\s+version\s+--json/);
  assert.match(df, /deploy_mode:\s*"docker"/);
  assert.match(df, /expected_schema:\s*\.expected_schema/);
  assert.match(df, /target_schema_version:\s*\.expected_schema/);
  assert.match(df, />\s*\/app\/manifest\.json/);
  assert.ok(!df.includes("\r"), "ops/docker/Dockerfile 不应含 CRLF");
});

test("docker-ctl.sh 纯 LF 且 cmd_release_gate 执行宿主机校验并注入 --deploy-mode docker", () => {
  const ctl = readUtf8("ops/docker/base/docker-ctl.sh");
  assert.ok(!ctl.includes("\r"), "ops/docker/base/docker-ctl.sh 必须保持纯 LF");
  const fnMatch = ctl.match(/cmd_release_gate\(\)\s*\{[\s\S]*?\n\}/);
  assert.ok(fnMatch, "未找到 cmd_release_gate 函数");
  const fnBody = fnMatch[0];
  assert.match(fnBody, /check_env/);
  assert.match(fnBody, /dc config -q 1>&2/);
  assert.match(fnBody, /--root \/app/);
  assert.match(fnBody, /--deploy-mode docker/);
  assert.match(fnBody, /dc exec -T core-api \/app\/bin\/linketic-cli release-gate/);
  assert.match(fnBody, /return "\$\{rc\}"/);
  assert.ok(!/\binfo\s/.test(fnBody), "cmd_release_gate 禁止向 stdout 打印 info 提示");
});

test("build-docker-bundle.mjs 包含零 CRLF 检查与镜像 release-gate installable 冒烟门禁", () => {
  const script = readUtf8("scripts/build-docker-bundle.mjs");
  assert.match(script, /ZERO_CRLF_OK/);
  assert.match(script, /CRLF_DETECTED/);
  assert.match(script, /\/app\/manifest\.json/);
  assert.match(script, /\/app\/product\/plans\.json/);
  assert.match(script, /release-gate/);
  assert.match(script, /--deploy-mode/);
  assert.match(script, /--mode[\s\S]{0,30}installable/);
  assert.match(script, /cmd_release_gate/);
});

test("真实 linketic-cli 二进制在 Docker 与 native 模式下的纯 JSON stdout 及阻断语义", (t) => {
  const goBin = findGoBinary();
  if (!goBin) {
    t.skip("当前环境未检测到 Go 工具链，跳过二进制端到端验证（由 go-and-db job 覆盖）");
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lk-rg-e2e-"));
  try {
    const cliExe = path.join(tmpDir, process.platform === "win32" ? "linketic-cli.exe" : "linketic-cli");
    const build = spawnSync(goBin, ["build", "-o", cliExe, "./cmd/linketic-cli"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    assert.equal(build.status, 0, `构建 linketic-cli 失败：${build.stderr}`);

    const verRes = spawnSync(cliExe, ["version", "--json"], { encoding: "utf8" });
    assert.equal(verRes.status, 0);
    const verInfo = JSON.parse(verRes.stdout);

    // 1. 完整模拟 Docker /app 目录（无原生脚本）应通过且纯 JSON
    const appDir = path.join(tmpDir, "app");
    createFakeDockerAppRoot(appDir, verInfo.expected_schema, verInfo.version);

    const passRes = spawnSync(
      cliExe,
      ["release-gate", "--root", appDir, "--deploy-mode", "docker", "--mode", "installable", "--json"],
      { encoding: "utf8" },
    );
    assert.equal(passRes.status, 0, `预期通过，实际 stderr=${passRes.stderr}`);
    assert.equal(passRes.stderr.trim(), "", "通过时 stderr 应为空");
    const passJson = JSON.parse(passRes.stdout);
    assert.equal(passJson.passed, true);
    assert.equal(passJson.deploy_mode, "docker");
    assert.equal(passJson.installable.passed, true);

    // 2. 移除 manifest.json 和 product/plans.json 后必须阻断且 stdout 仍为纯合法 JSON
    fs.rmSync(path.join(appDir, "manifest.json"));
    fs.rmSync(path.join(appDir, "product", "plans.json"));
    const blockRes = spawnSync(
      cliExe,
      ["release-gate", "--root", appDir, "--deploy-mode", "docker", "--mode", "installable", "--json"],
      { encoding: "utf8" },
    );
    assert.equal(blockRes.status, 1, "缺关键资产必须返回 1");
    const blockJson = JSON.parse(blockRes.stdout);
    assert.equal(blockJson.passed, false);
    const codes = new Set(blockJson.installable.blockers.map((b) => b.code));
    assert.ok(codes.has("MISSING_MANIFEST"));
    assert.ok(codes.has("MISSING_PRODUCT_ASSET"));
    assert.match(blockRes.stderr, /未通过所选发布门禁/);

    // 3. 默认模式（无 deploy_mode 字段）按 native 判定，缺原生脚本必须阻断
    const nativeDir = path.join(tmpDir, "native");
    createFakeDockerAppRoot(nativeDir, verInfo.expected_schema, verInfo.version);
    const mPath = path.join(nativeDir, "manifest.json");
    const m = JSON.parse(fs.readFileSync(mPath, "utf8"));
    delete m.deploy_mode;
    fs.writeFileSync(mPath, JSON.stringify(m), "utf8");
    const nativeRes = spawnSync(
      cliExe,
      ["release-gate", "--root", nativeDir, "--mode", "installable", "--json"],
      { encoding: "utf8" },
    );
    assert.equal(nativeRes.status, 1);
    const nativeJson = JSON.parse(nativeRes.stdout);
    assert.equal(nativeJson.deploy_mode, "native");
    const nCodes = new Set(nativeJson.installable.blockers.map((b) => b.code));
    assert.ok(nCodes.has("MISSING_INSTALL_SH"));
    assert.ok(nCodes.has("MISSING_LINKETICCTL"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function findPosixBash() {
  if (process.platform !== "win32") {
    const res = spawnSync("bash", ["-c", "echo ok"], { encoding: "utf8" });
    return res.status === 0 ? "bash" : null;
  }
  const gitExec = spawnSync("git", ["--exec-path"], { encoding: "utf8" });
  if (gitExec.status === 0 && gitExec.stdout.trim()) {
    const execPath = gitExec.stdout.trim();
    const gitRoot = path.resolve(execPath, "..", "..", "..");
    const candidates = [
      path.join(gitRoot, "bin", "bash.exe"),
      path.join(gitRoot, "usr", "bin", "bash.exe"),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
  }
  const fallback = ["C:\\Program Files\\Git\\bin\\bash.exe", "D:\\Git\\bin\\bash.exe"];
  for (const c of fallback) {
    if (fs.existsSync(c)) return c;
  }
  const whereRes = spawnSync("where", ["bash"], { encoding: "utf8" });
  if (whereRes.status === 0) {
    const lines = whereRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const nonWsl = lines.find((l) => !l.toLowerCase().includes("system32\\bash.exe"));
    if (nonWsl) return nonWsl;
  }
  return null;
}

test("docker-ctl.sh release-gate 转发参数、保持纯 JSON stdout 与精确退出码", (t) => {
  const bashBin = findPosixBash();
  if (!bashBin) {
    t.skip("当前环境未检测到可用 POSIX bash（例如 Git Bash），跳过 stub 演练");
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lk-ctl-rg-"));
  try {
    const binDir = path.join(tmpDir, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "docker-compose.yml"), "services: {}\n", "utf8");
    fs.writeFileSync(path.join(tmpDir, ".env"), "APP_ENV=staging\n", "utf8");
    fs.copyFileSync(
      path.join(ROOT, "ops", "docker", "base", "docker-ctl.sh"),
      path.join(tmpDir, "docker-ctl.sh"),
    );

    // 伪造 docker 命令，记录 compose exec 参数并支持通过 FAKE_RC 控制退出码
    const fakeDocker = path.join(binDir, "docker");
    fs.writeFileSync(
      fakeDocker,
      `#!/usr/bin/env bash
if [[ "$*" == *"config -q"* ]]; then
  echo "compose warning line"
  exit 0
fi
printf '%s\\n' "$*" > "./docker.args"
echo '{"passed":true,"deploy_mode":"docker"}'
if [[ "\${FAKE_RC:-0}" != "0" ]]; then
  echo "错误：未通过所选发布门禁" >&2
  exit "\${FAKE_RC}"
fi
exit 0
`,
      { encoding: "utf8", mode: 0o755 },
    );

    const envPass = { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH}`, FAKE_RC: "0" };
    const pass = spawnSync(bashBin, ["docker-ctl.sh", "release-gate", "--mode", "installable", "--json"], {
      cwd: tmpDir,
      env: envPass,
      encoding: "utf8",
    });
    assert.equal(pass.status, 0, `stderr=${pass.stderr}`);
    assert.deepEqual(JSON.parse(pass.stdout), { passed: true, deploy_mode: "docker" });
    const argsTxt = fs.readFileSync(path.join(tmpDir, "docker.args"), "utf8");
    assert.match(argsTxt, /exec -T core-api \/app\/bin\/linketic-cli release-gate --root \/app --deploy-mode docker --mode installable --json/);

    const envFail = { ...envPass, FAKE_RC: "1" };
    const fail = spawnSync(bashBin, ["docker-ctl.sh", "release-gate", "--mode", "installable", "--json"], {
      cwd: tmpDir,
      env: envFail,
      encoding: "utf8",
    });
    assert.equal(fail.status, 1);
    assert.deepEqual(JSON.parse(fail.stdout), { passed: true, deploy_mode: "docker" });
    assert.match(fail.stderr, /未通过所选发布门禁/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
