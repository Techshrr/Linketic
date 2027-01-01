import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..", "..");

const DOCKER_CTL = path.join(ROOT, "ops", "docker", "base", "docker-ctl.sh");
const BASE_COMPOSE = path.join(ROOT, "ops", "docker", "base", "docker-compose.base.yml");
const GW_COMPOSE = path.join(ROOT, "ops", "docker", "base", "docker-compose.gateway.yml");
const ENTRYPOINT = path.join(ROOT, "ops", "docker", "entrypoint.sh");
const DOCKERFILE = path.join(ROOT, "ops", "docker", "Dockerfile");
const INSTALL_SH = path.join(ROOT, "ops", "install.sh");
const LINKETICCTL = path.join(ROOT, "ops", "linketicctl");
const UPGRADE_SH = path.join(ROOT, "ops", "upgrade", "linketic-upgrade.sh");
const BUILD_RELEASE_SH = path.join(ROOT, "scripts", "build-release.sh");
const BUILD_BUNDLE_MJS = path.join(ROOT, "scripts", "build-docker-bundle.mjs");
const VERIFY_ARTIFACTS_MJS = path.join(ROOT, "scripts", "verify-release-artifacts.mjs");
const ENV_EXAMPLE = path.join(ROOT, "ops", "env.example");
const NATIVE_CADDY = path.join(ROOT, "ops", "native", "Caddyfile.linketic.template");
const CI_YML = path.join(ROOT, ".github", "workflows", "ci.yml");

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

function findPython() {
  const candidates = [
    path.join(ROOT, ".venv", "Scripts", "python.exe"),
    "python3",
    "python",
  ];
  for (const c of candidates) {
    if (c.includes(path.sep) && !fs.existsSync(c)) continue;
    const probe = spawnSync(c, ["--version"], { encoding: "utf8" });
    if (probe.status === 0) return c;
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

function makeSourceableDockerCtl(tmpDir) {
  const raw = fs.readFileSync(DOCKER_CTL, "utf8");
  const marker = 'ACTION="${1:-help}"';
  const idx = raw.indexOf(marker);
  assert.ok(idx > 0, "未找到 docker-ctl.sh ACTION 分发入口");
  const out = path.join(tmpDir, "docker-ctl.sourceable.sh");
  fs.writeFileSync(out, raw.slice(0, idx), "utf8");
  return out;
}

test("wait_init_ok: Compose v5 返回 exit=1 且 stderr 为空时打印脱敏 init 日志与 exited|1", () => {
  const bashBin = findBash();
  assert.ok(bashBin, "需要可用 POSIX bash");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lk-v163-waitinit-"));
  try {
    const srcCtl = makeSourceableDockerCtl(tmp);
    const mockBin = path.join(tmp, "mockbin");
    fs.mkdirSync(mockBin, { recursive: true });
    const envFile = path.join(tmp, ".env");
    fs.writeFileSync(envFile, "LINKETIC_IMAGE=linketic/linketic:1.6.3\n", "utf8");

    // 合成敏感标记：均不得在 stderr/stdout 明文出现
    const canaries = [
      "CANARY_PG_PW_901",
      "CANARY_RD_PW_902",
      "CANARY_CH_PW_903",
      "CANARY_HTTP_PW_904",
      "CANARY_BEARER_905",
      "CANARY_SECRET_906",
      "CANARY_TOKEN_907",
      "CANARY_APIKEY_908",
    ];
    writeExe(
      mockBin,
      "docker",
      `#!/usr/bin/env bash
if [[ "$1" == "compose" ]]; then
  shift
  while [[ "$1" == "-f" || "$1" == "--env-file" ]]; do shift 2; done
  if [[ "$1" == "wait" && "$2" == "init" ]]; then
    echo 'container "linketic-init-1" exited with status code 1'
    exit 1
  fi
  if [[ "$1" == "ps" && "$2" == "-a" && "$3" == "-q" && "$4" == "init" ]]; then
    echo "init-cid-v5"
    exit 0
  fi
  if [[ "$1" == "logs" ]]; then
    cat <<'EOF'
REAL_INIT_FAILURE: render-site detected residual host
dsn=postgres://linketic:CANARY_PG_PW_901@postgres:5432/linketic_prod
redis=redis://:CANARY_RD_PW_902@redis:6379/0
ch=clickhouse://linketic:CANARY_CH_PW_903@clickhouse:9000/lk
proxy=https://ops:CANARY_HTTP_PW_904@proxy.internal:8443/path
Authorization: Bearer CANARY_BEARER_905
SESSION_SECRET=CANARY_SECRET_906
FILESCAN_HTTP_TOKEN=CANARY_TOKEN_907
WEBRISK_API_KEY=CANARY_APIKEY_908
EOF
    exit 0
  fi
  exit 0
fi
if [[ "$1" == "inspect" ]]; then
  echo "exited|1"
  exit 0
fi
exit 0
`,
    );

    const res = spawnSync(
      bashBin,
      ["--noprofile", "--norc", "-c", `set -euo pipefail; source "${toPosix(srcCtl)}"; wait_init_ok`],
      {
        env: { PATH: gitBashPath(bashBin, [mockBin]), BASH_ENV: "", ENV_FILE: toPosix(envFile), DOCKER_INIT_TIMEOUT_SEC: "5" },
        encoding: "utf8",
      },
    );
    assert.notEqual(res.status, 0, "Compose v5 init exit=1 必须返回非 0");
    assert.match(res.stderr, /exited\|1/, "必须报告真实状态 exited|1");
    assert.match(res.stderr, /REAL_INIT_FAILURE: render-site detected residual host/, "必须输出 init 真实报错");
    assert.match(res.stderr, /container "linketic-init-1" exited with status code 1/, "不得丢弃 wait stdout 信息");
    for (const c of canaries) {
      assert.equal(res.stderr.includes(c), false, `stderr 严禁泄露敏感标记 ${c}`);
      assert.equal(res.stdout.includes(c), false, `stdout 严禁泄露敏感标记 ${c}`);
    }
    assert.match(res.stderr, /\*\*\*REDACTED\*\*\*/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("docker-ctl.sh: read_env_val 剥离引号与 \\r、cmd_init_env 归一化大小写/端口/邮件域且零 sed 注入", () => {
  const bashBin = findBash();
  assert.ok(bashBin, "需要可用 POSIX bash");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lk-v163-env-"));
  try {
    const srcCtl = makeSourceableDockerCtl(tmp);
    const envFile = path.join(tmp, ".env");
    fs.writeFileSync(
      envFile,
      [
        'APP_ORIGIN="https://app.legacy.example"\r',
        "export GATEWAY_MODE='tls'\r",
        'QUOTED_ESC="a\\"b\\\\c\\$d"\r',
        'DOLLAR_WARN="pw$with$dollar"\r',
      ].join("\n") + "\n",
      "utf8",
    );
    const rVal = spawnSync(
      bashBin,
      [
        "--noprofile",
        "--norc",
        "-c",
        `set -euo pipefail; source "${toPosix(srcCtl)}"; printf 'APP=%s\\nGW=%s\\nESC=%s\\n' "$(read_env_val APP_ORIGIN)" "$(read_env_val GATEWAY_MODE)" "$(read_env_val QUOTED_ESC)"; warn_env_dollar_interpolation`,
      ],
      { env: { PATH: gitBashPath(bashBin), BASH_ENV: "", ENV_FILE: toPosix(envFile) }, encoding: "utf8" },
    );
    assert.equal(rVal.status, 0, rVal.stderr);
    assert.match(rVal.stdout, /^APP=https:\/\/app\.legacy\.example$/m);
    assert.match(rVal.stdout, /^GW=tls$/m);
    assert.match(rVal.stdout, /^ESC=a"b\\c\$d$/m);
    assert.match(rVal.stderr, /DOLLAR_WARN.*\$|双引号.*Compose v5/);
    assert.equal(rVal.stderr.includes("pw$with$dollar"), false, "告警严禁回显配置值");

    // 2. cmd_init_env 大小写 + 协议 + WWW. + 端口 + path + query + frag + 尾点
    const appDir = path.join(tmp, "route");
    fs.mkdirSync(appDir, { recursive: true });
    fs.copyFileSync(DOCKER_CTL, path.join(appDir, "docker-ctl.sh"));
    fs.copyFileSync(path.join(ROOT, "ops", "docker", "base", ".env.docker.example"), path.join(appDir, ".env.example"));
    const rInit = spawnSync(
      bashBin,
      [
        "--noprofile",
        "--norc",
        toPosix(path.join(appDir, "docker-ctl.sh")),
        "init-env",
        "--domain",
        "HTTPS://WWW.MyBrand.Com.Cn.:8443/path?x=1#top",
      ],
      { cwd: appDir, env: { PATH: gitBashPath(bashBin), BASH_ENV: "" }, encoding: "utf8" },
    );
    assert.equal(rInit.status, 0, rInit.stderr);
    const genEnv = fs.readFileSync(path.join(appDir, ".env"), "utf8");
    assert.match(genEnv, /^WEB_ORIGIN=https:\/\/www\.mybrand\.com\.cn$/m);
    assert.match(genEnv, /^APP_ORIGIN=https:\/\/app\.mybrand\.com\.cn$/m);
    assert.match(genEnv, /^STAFF_ORIGIN=https:\/\/admin\.mybrand\.com\.cn$/m);
    assert.match(genEnv, /^SHORT_HOST=s\.mybrand\.com\.cn$/m);
    assert.match(genEnv, /^FILE_HOST=f\.mybrand\.com\.cn$/m);
    assert.match(genEnv, /^S3_PUBLIC_HOST=s3\.mybrand\.com\.cn$/m);
    assert.match(genEnv, /^MAIL_FROM=noreply@mybrand\.com\.cn$/m);
    assert.match(genEnv, /^SUPPORT_EMAIL=support@mybrand\.com\.cn$/m);
    assert.match(genEnv, /^ABUSE_EMAIL=abuse@mybrand\.com\.cn$/m);
    assert.equal(/^MAIL_FROM=.*example\.com/m.test(genEnv), false);
    assert.equal(genEnv.includes("\r"), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("docker-ctl.sh cmd_check: 外接 DB/S3 跳过内置密码强检、拦截 redis://:@ 空密码绕过、urldecode_safe 与严格路线匹配", () => {
  const bashBin = findBash();
  assert.ok(bashBin, "需要可用 POSIX bash");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lk-v163-chk-"));
  try {
    const appDir = path.join(tmp, "linux");
    fs.mkdirSync(appDir, { recursive: true });
    fs.copyFileSync(DOCKER_CTL, path.join(appDir, "docker-ctl.sh"));
    fs.writeFileSync(path.join(appDir, "docker-compose.yml"), "services: {}\n", "utf8");
    const mockBin = path.join(tmp, "mockbin");
    fs.mkdirSync(mockBin, { recursive: true });
    writeExe(mockBin, "docker", "#!/usr/bin/env bash\nexit 0\n");
    const env = { PATH: gitBashPath(bashBin, [mockBin]), BASH_ENV: "" };

    // 1. 外接 DB/S3（COMPOSE_PROFILES=builtin-redis）无需 POSTGRES_PASSWORD 与 MINIO_ROOT_PASSWORD
    fs.writeFileSync(
      path.join(appDir, ".env"),
      [
        "COMPOSE_PROFILES=builtin-redis",
        "SESSION_SECRET=12345678901234567890123456789012",
        "FIELD_ENCRYPTION_KEY=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        "ANALYTICS_DAILY_KEY=abcdefghijklmnopqrstuvwxyz012345",
        "POSTGRES_DSN=postgres://ext:pw@db.ext.example:5432/lk?sslmode=require",
        "REDIS_PASSWORD=rdpw",
        "REDIS_URL=redis://:rdpw@redis:6379/0",
      ].join("\n") + "\n",
      "utf8",
    );
    const rExtOk = spawnSync(bashBin, ["--noprofile", "--norc", toPosix(path.join(appDir, "docker-ctl.sh")), "check"], {
      cwd: appDir,
      env,
      encoding: "utf8",
    });
    assert.equal(rExtOk.status, 0, `外接 DB/S3 check 应通过: ${rExtOk.stderr}`);

    // 2. redis://:@redis:6379/0 空密码绕过必须被拦截
    fs.writeFileSync(
      path.join(appDir, ".env"),
      fs.readFileSync(path.join(appDir, ".env"), "utf8").replace("redis://:rdpw@redis:6379/0", "redis://:@redis:6379/0"),
      "utf8",
    );
    const rRdBad = spawnSync(bashBin, ["--noprofile", "--norc", toPosix(path.join(appDir, "docker-ctl.sh")), "check"], {
      cwd: appDir,
      env,
      encoding: "utf8",
    });
    assert.notEqual(rRdBad.status, 0, "redis://:@ 空密码必须被拦截");
    assert.match(rRdBad.stderr, /REDIS_URL/);

    // 3. urldecode_safe 不误解码 +、\ 和孤立 %
    const srcCtl = makeSourceableDockerCtl(tmp);
    const rDec = spawnSync(
      bashBin,
      ["--noprofile", "--norc", "-c", `set -euo pipefail; source "${toPosix(srcCtl)}"; urldecode_safe 'a+b%2B%20c\\d%ZZ'`],
      { env, encoding: "utf8" },
    );
    assert.equal(rDec.status, 0, rDec.stderr);
    assert.equal(rDec.stdout, "a+b+ c\\d%ZZ");

    // 4. extract_meta_json_field 仅匹配顶层键，忽略嵌套同名键
    const metaFile = path.join(tmp, "m.meta.json");
    fs.writeFileSync(metaFile, '{"nested":{"database":"wrong_db"},"database":"real_db"}\n', "utf8");
    const rMeta = spawnSync(
      bashBin,
      ["--noprofile", "--norc", "-c", `set -euo pipefail; source "${toPosix(srcCtl)}"; extract_meta_json_field "${toPosix(metaFile)}" database`],
      { env, encoding: "utf8" },
    );
    assert.equal(rMeta.status, 0, rMeta.stderr);
    assert.equal(rMeta.stdout, "real_db");

    // 5. upgrade-local 严格匹配文件名（拒绝 custom-bt-test.yml 误判）
    const customCompose = path.join(appDir, "custom-bt-test.yml");
    fs.writeFileSync(customCompose, "services: {}\n", "utf8");
    const rBadRoute = spawnSync(
      bashBin,
      [
        "--noprofile",
        "--norc",
        toPosix(path.join(appDir, "docker-ctl.sh")),
        "upgrade-local",
        "--version",
        "1.6.3",
        "--bundle",
        toPosix(metaFile),
        "--images",
        toPosix(metaFile),
        "--checksums",
        toPosix(metaFile),
      ],
      { cwd: appDir, env: { ...env, COMPOSE_FILE: toPosix(customCompose) }, encoding: "utf8" },
    );
    assert.notEqual(rBadRoute.status, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("docker-compose.base.yml: 恢复非敏感安全默认值且 gateway 不继承后端密钥（真实 docker compose config 验证）", (t) => {
  const dcProbe = spawnSync("docker", ["compose", "version"], { encoding: "utf8" });
  if (dcProbe.status !== 0) return t.skip("当前环境未安装 Docker Compose");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lk-v163-compose-"));
  try {
    const legacyEnv = path.join(tmp, ".env");
    fs.writeFileSync(
      legacyEnv,
      [
        "COMPOSE_PROJECT_NAME=lk_legacy_test",
        "POSTGRES_PASSWORD=legacy_pg_pw",
        "REDIS_PASSWORD=legacy_rd_pw",
        "CLICKHOUSE_PASSWORD=legacy_ch_pw",
        "MINIO_ROOT_USER=legacy_mn_user",
        "MINIO_ROOT_PASSWORD=legacy_mn_pw",
        "SESSION_SECRET=legacy_session_secret_12345678901234",
        "FIELD_ENCRYPTION_KEY=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        "ANALYTICS_DAILY_KEY=legacy_analytics_key_12345678901234",
        "WEB_ORIGIN=https://www.legacy.example",
        "APP_ORIGIN=https://app.legacy.example",
        "STAFF_ORIGIN=https://admin.legacy.example",
        "SHORT_HOST=s.legacy.example",
        "FILE_HOST=f.legacy.example",
      ].join("\n") + "\n",
      "utf8",
    );
    const composePath = path.join(tmp, "docker-compose.yml");
    fs.writeFileSync(composePath, fs.readFileSync(BASE_COMPOSE, "utf8").replaceAll("__VERSION__", "1.6.3"), "utf8");
    const res = spawnSync(
      "docker",
      ["compose", "-f", composePath, "--env-file", legacyEnv, "config", "--format", "json"],
      { encoding: "utf8", env: { ...process.env, ENV_FILE: legacyEnv } },
    );
    assert.equal(res.status, 0, res.stderr);
    const cfg = JSON.parse(res.stdout);
    const apiEnv = cfg.services["core-api"].environment;
    assert.equal(apiEnv.APP_ENV, "production");
    assert.equal(apiEnv.REGION, "global");
    assert.equal(apiEnv.BRAND_NAME, "Linketic");
    assert.equal(apiEnv.COOKIE_SECURE, "true");
    assert.match(apiEnv.TRUSTED_PROXY_CIDRS, /172\.16\.0\.0\/12/);
    assert.match(apiEnv.CADDY_ASK_ALLOWED_CIDRS, /172\.16\.0\.0\/12/);
    assert.equal(apiEnv.PRIVACY_EXPORT_TTL_HOURS, "24");
    assert.equal(apiEnv.PRIVACY_EXPORT_COOLDOWN_HOURS, "24");
    assert.equal(apiEnv.PRIVACY_EXPORT_MAX_BYTES, "104857600");
    assert.equal(apiEnv.ALLOW_REAL_EMAIL, "false");
    assert.equal(apiEnv.ALLOW_EXTERNAL_PUBLISH, "false");
    assert.equal(apiEnv.ALLOW_PAID_CHECKOUT, "false");
    assert.equal(apiEnv.UPGRADE_ALLOW_LIVE_EXEC, "false");

    const gwEnv = cfg.services.gateway.environment || {};
    assert.equal(gwEnv.WEB_ORIGIN, "https://www.legacy.example");
    assert.equal(gwEnv.APP_ORIGIN, "https://app.legacy.example");
    assert.equal(gwEnv.BRAND_NAME, "Linketic");
    for (const secretKey of [
      "POSTGRES_PASSWORD",
      "REDIS_PASSWORD",
      "CLICKHOUSE_PASSWORD",
      "MINIO_ROOT_PASSWORD",
      "SESSION_SECRET",
      "FIELD_ENCRYPTION_KEY",
      "ANALYTICS_DAILY_KEY",
    ]) {
      assert.equal(secretKey in gwEnv, false, `gateway 严禁继承后端密钥 ${secretKey}`);
    }
    assert.ok(
      Object.prototype.hasOwnProperty.call(cfg.services.gateway.networks || {}, "linketic-internal"),
      "linux 路线 gateway 必须接入 linketic-internal",
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("build-docker-bundle.mjs: 产出确定性 POSIX 权限（目录与 docker-ctl.sh=0755、其余=0644）且 1panel 仅 gateway 入外部网络", () => {
  const pyBin = findPython();
  assert.ok(pyBin, "需要可用 Python 校验 tar 权限位");
  const outDir = path.join(ROOT, "dist", "docker");
  const hadOutDir = fs.existsSync(outDir);
  const backupOutDir = hadOutDir ? path.join(os.tmpdir(), `lk-dist-docker-bak-${process.pid}`) : null;
  if (hadOutDir) {
    fs.renameSync(outDir, backupOutDir);
  }
  try {
    const version = fs.readFileSync(path.join(ROOT, "VERSION"), "utf8").trim();
    const res = spawnSync(process.execPath, [BUILD_BUNDLE_MJS, "--version", version], {
      cwd: ROOT,
      encoding: "utf8",
    });
    assert.equal(res.status, 0, `${res.stderr}\n${res.stdout}`);
    const tarPath = path.join(outDir, `linketic-v${version}-docker-bundle.tar.gz`);
    assert.ok(fs.existsSync(tarPath), "缺少生成的 bundle tar.gz");

    const inspectPy = `
import json, sys, tarfile
bad = []
seen_ctl = []
with tarfile.open(sys.argv[1], "r:gz") as tf:
    for m in tf.getmembers():
        mode = m.mode & 0o777
        if m.isdir():
            if mode != 0o755:
                bad.append((m.name, oct(mode), "dir!=0755"))
        elif m.name.endswith("/docker-ctl.sh"):
            seen_ctl.append((m.name, oct(mode)))
            if mode != 0o755:
                bad.append((m.name, oct(mode), "ctl!=0755"))
        else:
            if mode != 0o644:
                bad.append((m.name, oct(mode), "file!=0644"))
print(json.dumps({"bad": bad, "seen_ctl": seen_ctl}))
`;
    const check = spawnSync(pyBin, ["-c", inspectPy, tarPath], { encoding: "utf8" });
    assert.equal(check.status, 0, check.stderr);
    const parsed = JSON.parse(check.stdout);
    assert.deepEqual(parsed.bad, [], `bundle tar 权限位异常: ${JSON.stringify(parsed.bad)}`);
    assert.equal(parsed.seen_ctl.length, 3, "应包含 3 份路线 docker-ctl.sh");

    // 校验 1panel 派生 YAML 合法且仅 gateway 接入 1panel-network
    const panelCompose = path.join(outDir, `linketic-v${version}-docker-bundle`, "1panel", "docker-compose.1panel.yml");
    const dcProbe = spawnSync("docker", ["compose", "version"], { encoding: "utf8" });
    if (dcProbe.status === 0) {
      const dummyEnv = path.join(outDir, `linketic-v${version}-docker-bundle`, "1panel", ".env.tmp");
      fs.writeFileSync(
        dummyEnv,
        "POSTGRES_PASSWORD=pw\nCLICKHOUSE_PASSWORD=pw\nMINIO_ROOT_USER=u\nMINIO_ROOT_PASSWORD=pw\n",
        "utf8",
      );
      try {
        const cfgRes = spawnSync(
          "docker",
          ["compose", "-f", panelCompose, "--env-file", dummyEnv, "config", "--format", "json"],
          { encoding: "utf8" },
        );
        assert.equal(cfgRes.status, 0, `1panel 派生 Compose 校验失败: ${cfgRes.stderr}`);
        const cfg = JSON.parse(cfgRes.stdout);
        for (const [svcName, svcDef] of Object.entries(cfg.services)) {
          const nets = Object.keys(svcDef.networks || {});
          if (svcName === "gateway") {
            assert.ok(nets.includes("1panel-network") && nets.includes("linketic-internal"));
            assert.equal("POSTGRES_PASSWORD" in (svcDef.environment || {}), false);
          } else {
            assert.equal(nets.includes("1panel-network"), false, `1panel 非网关服务 ${svcName} 严禁加入 1panel-network`);
          }
        }
      } finally {
        fs.rmSync(dummyEnv, { force: true });
      }
    }
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
    if (backupOutDir && fs.existsSync(backupOutDir)) {
      fs.renameSync(backupOutDir, outDir);
    }
  }
});

test("Git 可执行位、.gitattributes、Dockerfile、build-release.sh、env.example 与 CI 门禁校验", () => {
  const execScripts = [
    "ops/docker/base/docker-ctl.sh",
    "ops/docker/entrypoint.sh",
    "ops/install.sh",
    "ops/linketicctl",
    "ops/upgrade/linketic-upgrade.sh",
    "scripts/build-release.sh",
  ];
  const stageOut = execFileSync("git", ["-C", ROOT, "ls-files", "--stage", ...execScripts], { encoding: "utf8" });
  for (const rel of execScripts) {
    assert.match(stageOut, new RegExp(`^100755 .*\\t${rel.replaceAll(".", "\\.")}$`, "m"), `${rel} git 索引权限位必须为 100755`);
  }

  const gitattr = fs.readFileSync(path.join(ROOT, ".gitattributes"), "utf8");
  for (const rule of ["ops/**", "scripts/**", "db/**", "product/**", "*.sh", "*.service", "*.template", "*.tmpl", "*.yml", "*.mjs", "*.txt", "*.md", "*.json"]) {
    assert.ok(gitattr.includes(`${rule} text eol=lf`), `.gitattributes 缺少 LF 规则: ${rule}`);
  }

  assert.match(fs.readFileSync(DOCKERFILE, "utf8"), /\/app\/product.*sed -i 's\/\\r\$\/\/'/);
  assert.match(fs.readFileSync(BUILD_RELEASE_SH, "utf8"), /tr -d "\\r"/);
  assert.doesNotMatch(fs.readFileSync(ENV_EXAMPLE, "utf8"), /linketic\.test|gojet\.test|content\.test|edge\.test/);
  assert.match(fs.readFileSync(NATIVE_CADDY, "utf8"), /s3\.example\.com/);

  const verifyTxt = fs.readFileSync(VERIFY_ARTIFACTS_MJS, "utf8");
  assert.match(verifyTxt, /image-render-site-prod/);
  assert.match(verifyTxt, /archive-render-site-prod/);

  const ciTxt = fs.readFileSync(CI_YML, "utf8");
  assert.doesNotMatch(ciTxt, /5 场景/);
  assert.match(ciTxt, /test_docker_ctl_02_03_04\.mjs/);
  assert.match(ciTxt, /test_docker_ctl_a1_a2_a3_b1\.mjs/);
  assert.match(ciTxt, /test_docker_ctl_pr17_r1_r6\.mjs/);
  assert.match(ciTxt, /test_v163_ops_and_domain_independence\.mjs/);
  assert.match(ciTxt, /actions\/setup-go@v5/);
  assert.match(ciTxt, /mycorp\.com\.cn/);
});

test("entrypoint.sh: registrable_domain 多段后缀、重复主机名拒绝、replace_literal 安全替换", () => {
  const bashBin = findBash();
  assert.ok(bashBin, "需要可用 POSIX bash");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lk-v163-ep-"));
  try {
    const raw = fs.readFileSync(ENTRYPOINT, "utf8");
    const fnBlock = raw.slice(0, raw.indexOf("\ncase \"${ROLE}\" in"));
    const srcEp = path.join(tmp, "ep.sourceable.sh");
    fs.writeFileSync(srcEp, fnBlock.replace(/^set -euo pipefail$/m, "").replace(/^ROLE=.*$/m, 'ROLE="test"'), "utf8");

    const rDom = spawnSync(
      bashBin,
      [
        "--noprofile",
        "--norc",
        "-c",
        `set -euo pipefail; source "${toPosix(srcEp)}"; printf '%s|%s|%s\\n' "$(registrable_domain https://portal.mybrand.cn:8443/x)" "$(registrable_domain links.mybrand.com.cn.)" "$(registrable_domain www.acme.co.uk)"`,
      ],
      { env: { PATH: gitBashPath(bashBin), BASH_ENV: "" }, encoding: "utf8" },
    );
    assert.equal(rDom.status, 0, rDom.stderr);
    assert.equal(rDom.stdout.trim(), "mybrand.cn|mybrand.com.cn|acme.co.uk");

    // 重复主机名拒绝
    const rDup = spawnSync(
      bashBin,
      [
        "--noprofile",
        "--norc",
        "-c",
        `set -euo pipefail; source "${toPosix(srcEp)}"; WEB_ORIGIN=https://www.a.example APP_ORIGIN=https://app.a.example STAFF_ORIGIN=https://admin.a.example SHORT_HOST=s.a.example FILE_HOST=s.a.example render_caddyfile`,
      ],
      { env: { PATH: gitBashPath(bashBin), BASH_ENV: "" }, encoding: "utf8" },
    );
    // 注：/app/gateway 模板在宿主机不存在时用临时模板测试更严谨，下面用 replace_literal 直接验 &/|/\
    const tmpl = path.join(tmp, "t.tmpl");
    const out = path.join(tmp, "t.out");
    fs.writeFileSync(tmpl, "email=__ACME_EMAIL__\n", "utf8");
    const rLit = spawnSync(
      bashBin,
      ["--noprofile", "--norc", "-c", `set -euo pipefail; source "${toPosix(srcEp)}"; replace_literal "${toPosix(tmpl)}" "${toPosix(out)}" "__ACME_EMAIL__" 'a&b|c\\d@x.example'`],
      { env: { PATH: gitBashPath(bashBin), BASH_ENV: "" }, encoding: "utf8" },
    );
    assert.equal(rLit.status, 0, rLit.stderr);
    assert.equal(fs.readFileSync(out, "utf8").trim(), "email=a&b|c\\d@x.example");
    assert.notEqual(rDup.status, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("linketicctl: IPv6/URL解码/引号空格 DSN 解析、logs --lines 校验与 .err.log、backup schema_version", () => {
  const bashBin = findBash();
  assert.ok(bashBin, "需要可用 POSIX bash");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lk-v163-lkctl-"));
  try {
    const raw = fs.readFileSync(LINKETICCTL, "utf8");
    const srcCtl = path.join(tmp, "lkctl.sourceable.sh");
    fs.writeFileSync(srcCtl, raw.slice(0, raw.indexOf('\nSUB="${1:-}"')), "utf8");
    const env = { PATH: gitBashPath(bashBin), BASH_ENV: "" };

    // 1. IPv6 + URL 编码库名
    const rV6 = spawnSync(
      bashBin,
      [
        "--noprofile",
        "--norc",
        "-c",
        `set -euo pipefail; source "${toPosix(srcCtl)}"; setup_pg_env_from_dsn 'postgres://u%2B1:p%3A%2F@%5B::1%5D:5433/my%20db?sslmode=require' || setup_pg_env_from_dsn 'postgres://u%2B1:p%3A%2F@[::1]:5433/my%20db?sslmode=require'; printf '%s|%s|%s|%s\\n' "$PGHOST" "$PGPORT" "$PGUSER" "$PGDATABASE"; cleanup_pgpass`,
      ],
      { env, encoding: "utf8" },
    );
    assert.equal(rV6.status, 0, rV6.stderr);
    assert.equal(rV6.stdout.trim(), "::1|5433|u+1|my db");

    // 2. logs --lines 非正整数阻断 & .err.log 输出
    const logDir = path.join(tmp, "logs");
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(path.join(logDir, "core-api.err.log"), "ERR_LINE dsn=postgres://u:SECRETPW@db:5432/lk\n", "utf8");
    const rBadLines = spawnSync(
      bashBin,
      ["--noprofile", "--norc", toPosix(LINKETICCTL), "logs", "core-api", "--lines", "abc"],
      { env: { ...env, LINKETIC_LOG_DIR: toPosix(logDir) }, encoding: "utf8" },
    );
    assert.notEqual(rBadLines.status, 0);
    const rErrLog = spawnSync(
      bashBin,
      ["--noprofile", "--norc", toPosix(LINKETICCTL), "logs", "core-api", "--lines", "10"],
      { env: { ...env, LINKETIC_LOG_DIR: toPosix(logDir) }, encoding: "utf8" },
    );
    assert.equal(rErrLog.status, 0, rErrLog.stderr);
    assert.match(rErrLog.stdout, /ERR_LINE/);
    assert.equal(rErrLog.stdout.includes("SECRETPW"), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("linketic-upgrade.sh: 迁移前拦截 schema 降级包", () => {
  const bashBin = findBash();
  assert.ok(bashBin, "需要可用 POSIX bash");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lk-v163-downgrade-"));
  try {
    const rootDir = path.join(tmp, "opt");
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
    fs.writeFileSync(envFile, "POSTGRES_DSN=postgres://u:pw@127.0.0.1:5432/lk?sslmode=disable\n", "utf8");
    writeExe(
      mockBin,
      "psql",
      `#!/usr/bin/env bash
if [[ "$*" == *"MAX(version_id)"* ]]; then
  echo "15"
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
    writeExe(mockBin, "systemctl", "#!/usr/bin/env bash\nexit 0\n");

    const pkgSrc = path.join(tmp, "pkgsrc");
    fs.mkdirSync(path.join(pkgSrc, "db", "postgres"), { recursive: true });
    fs.writeFileSync(path.join(pkgSrc, "manifest.json"), '{"version":"1.6.0","target_schema_version":14}\n', "utf8");
    fs.writeFileSync(path.join(pkgSrc, "db", "postgres", "014_old.sql"), "-- +goose Up\nSELECT 1;\n", "utf8");
    const pkgPath = path.join(tmp, "downgrade.tar.gz");
    execFileSync(bashBin, ["--noprofile", "--norc", "-c", `tar -czf "${toPosix(pkgPath)}" -C "${toPosix(pkgSrc)}" .`]);

    const res = spawnSync(
      bashBin,
      [
        "--noprofile",
        "--norc",
        toPosix(UPGRADE_SH),
        "--run-id",
        "00000000-0000-4000-8000-000000003001",
        "--source",
        "upload",
        "--package",
        toPosix(pkgPath),
      ],
      {
        env: {
          PATH: gitBashPath(bashBin, [mockBin]),
          BASH_ENV: "",
          LINKETIC_ROOT: toPosix(rootDir),
          LINKETIC_BACKUP_ROOT: toPosix(bakRoot),
          LINKETIC_ENV_FILE: toPosix(envFile),
          LINKETIC_RUN_STATE_DIR: toPosix(stateDir),
        },
        encoding: "utf8",
      },
    );
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /schema 降级包/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
