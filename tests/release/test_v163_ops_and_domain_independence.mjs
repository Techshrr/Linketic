import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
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
    assert.equal(apiEnv.MAIL_MODE, "smtp");
    assert.equal(apiEnv.AUTH_MODE, "live");
    assert.equal(apiEnv.THREAT_MODE, "webrisk");
    assert.equal(apiEnv.FILESCAN_MODE, "clamav");
    assert.equal(apiEnv.BILLING_MODE, "stripe");
    assert.equal(apiEnv.DOMAIN_MODE, "caddy");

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
  const backupOutDir = hadOutDir ? path.join(ROOT, "dist", `.docker-bak-${process.pid}`) : null;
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

test("r2 docker-ctl.sh: _redact_sensitive_output 全场景脱敏（JSON/引号空格/含@DSN/Header/Cookie/Stripe/AWS）", () => {
  const bashBin = findBash();
  assert.ok(bashBin, "需要可用 POSIX bash");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lk-v163-r2-redact-"));
  try {
    const srcCtl = makeSourceableDockerCtl(tmp);
    const sample = [
      '{"password": "CANARY_JSON_PW", "token": "CANARY_JSON_TOK", "POSTGRES_PASSWORD":"CANARY_JP_PW"}',
      'password="My SECRET_WORD 123"',
      "password='Single SECRET 456'",
      "dsn=postgres://u:CANARY_P1@P2@db:5432/lk",
      "Authorization: Basic CANARY_BASIC_AUTH",
      "Authorization: Bearer CANARY_BEARER_AUTH",
      "Authorization: Token CANARY_TOKEN_AUTH",
      "Cookie: __Host-lk=CANARY_COOKIE_VAL",
      "Set-Cookie: __Host-lk=CANARY_SETCOOKIE_VAL; HttpOnly; Secure",
      '{"Set-Cookie":"__Host-lk=CANARY_JSON_COOKIE"}',
      "stripe=sk_live_CANARY1234567890 test=sk_test_CANARY9876543210 wh=whsec_CANARYWHSEC",
      "aws=AKIAIOSFODNN7EXAMPLE",
      "url=https://s3.example/obj?X-Amz-Credential=CANARY_CRED&X-Amz-Signature=CANARY_SIG&X-Amz-Security-Token=CANARY_STS",
    ].join("\n") + "\n";

    const canaries = [
      "CANARY_JSON_PW",
      "CANARY_JSON_TOK",
      "CANARY_JP_PW",
      "My SECRET_WORD 123",
      "Single SECRET 456",
      "CANARY_P1@P2",
      "@P2",
      "CANARY_BASIC_AUTH",
      "CANARY_BEARER_AUTH",
      "CANARY_TOKEN_AUTH",
      "CANARY_COOKIE_VAL",
      "CANARY_SETCOOKIE_VAL",
      "CANARY_JSON_COOKIE",
      "CANARY1234567890",
      "CANARY9876543210",
      "CANARYWHSEC",
      "AKIAIOSFODNN7EXAMPLE",
      "CANARY_CRED",
      "CANARY_SIG",
      "CANARY_STS",
    ];

    const res = spawnSync(
      bashBin,
      ["--noprofile", "--norc", "-c", `set -euo pipefail; source "${toPosix(srcCtl)}"; _redact_sensitive_output`],
      { input: sample, env: { PATH: gitBashPath(bashBin), BASH_ENV: "" }, encoding: "utf8" },
    );
    assert.equal(res.status, 0, res.stderr);
    for (const c of canaries) {
      assert.equal(res.stdout.includes(c), false, `脱敏后仍泄露敏感值: ${c}\n输出:\n${res.stdout}`);
    }
    assert.match(res.stdout, /@db:5432\/lk/, "DSN 主机端口信息应保留");
    assert.match(res.stdout, /\*\*\*REDACTED\*\*\*/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("r2 docker-ctl.sh: read_env_val 与 warn_env_dollar_interpolation 对齐 Compose v5", () => {
  const bashBin = findBash();
  assert.ok(bashBin, "需要可用 POSIX bash");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lk-v163-r2-env-"));
  try {
    const srcCtl = makeSourceableDockerCtl(tmp);
    const envFile = path.join(tmp, ".env");
    fs.writeFileSync(
      envFile,
      [
        'SP_AFTER_Q="bar"   ',
        'Q_INLINE_COMMENT="baz" # note',
        "LEAD_SP=  bar",
        "INLINE_COMMENT=internal # note",
        "INLINE_NO_SP=abc#def",
        "EMPTY_UNQ=   # comment",
        'DBL_BS="a\\\\$b"',
        'DBL_ESC="a\\$b"',
        "UNQ_DOLLAR=pw$raw",
        "UNQ_ESC_DOLLAR=pw\\$raw",
        "UNQ_BS_DOLLAR=a\\\\$b",
        "UNQ_DD=pw$$raw",
        "SQ_DOLLAR='a$b'",
      ].join("\n") + "\n",
      "utf8",
    );
    const res = spawnSync(
      bashBin,
      [
        "--noprofile",
        "--norc",
        "-c",
        [
          "set -euo pipefail",
          `source "${toPosix(srcCtl)}"`,
          'printf "SP_AFTER_Q=[%s]\\n" "$(read_env_val SP_AFTER_Q)"',
          'printf "Q_INLINE_COMMENT=[%s]\\n" "$(read_env_val Q_INLINE_COMMENT)"',
          'printf "LEAD_SP=[%s]\\n" "$(read_env_val LEAD_SP)"',
          'printf "INLINE_COMMENT=[%s]\\n" "$(read_env_val INLINE_COMMENT)"',
          'printf "INLINE_NO_SP=[%s]\\n" "$(read_env_val INLINE_NO_SP)"',
          'printf "EMPTY_UNQ=[%s]\\n" "$(read_env_val EMPTY_UNQ)"',
          'printf "DBL_BS=[%s]\\n" "$(read_env_val DBL_BS)"',
          "warn_env_dollar_interpolation",
        ].join("; "),
      ],
      { env: { PATH: gitBashPath(bashBin), BASH_ENV: "", ENV_FILE: toPosix(envFile) }, encoding: "utf8" },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^SP_AFTER_Q=\[bar\]$/m);
    assert.match(res.stdout, /^Q_INLINE_COMMENT=\[baz\]$/m);
    assert.match(res.stdout, /^LEAD_SP=\[bar\]$/m);
    assert.match(res.stdout, /^INLINE_COMMENT=\[internal\]$/m);
    assert.match(res.stdout, /^INLINE_NO_SP=\[abc#def\]$/m);
    assert.match(res.stdout, /^EMPTY_UNQ=\[\]$/m);
    assert.match(res.stdout, /^DBL_BS=\[a\\\$b\]$/m);
    for (const k of ["DBL_BS", "UNQ_DOLLAR", "UNQ_ESC_DOLLAR", "UNQ_BS_DOLLAR"]) {
      assert.match(res.stderr, new RegExp(`\\b${k}\\b`), `应告警 ${k}`);
    }
    for (const okKey of ["DBL_ESC", "UNQ_DD", "SQ_DOLLAR"]) {
      assert.equal(new RegExp(`\\b${okKey}\\b`).test(res.stderr), false, `不应误报 ${okKey}`);
    }
    assert.equal(res.stderr.includes("pw$raw"), false, "告警严禁回显配置值");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("r2 docker-ctl.sh: extract_host/update_env_key/init-env 拒回环与纯 IP/cmd_up 异常日志 dump", () => {
  const bashBin = findBash();
  assert.ok(bashBin, "需要可用 POSIX bash");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lk-v163-r2-dctl-misc-"));
  try {
    const srcCtl = makeSourceableDockerCtl(tmp);
    const envFile = path.join(tmp, ".env");
    fs.writeFileSync(envFile, "A=1\n", "utf8");
    const rHost = spawnSync(
      bashBin,
      [
        "--noprofile",
        "--norc",
        "-c",
        [
          "set -euo pipefail",
          `source "${toPosix(srcCtl)}"`,
          'printf "%s|%s\\n" "$(extract_host "HTTPS://user:pw@[::1]:8443/path?q=1")" "$(extract_host "WWW.Brand.COM.:443/")"',
          'update_env_key "SPECIAL" "a&b\\\\c|d=e"',
          'read_env_val "SPECIAL"',
        ].join("; "),
      ],
      { env: { PATH: gitBashPath(bashBin), BASH_ENV: "", ENV_FILE: toPosix(envFile) }, encoding: "utf8" },
    );
    assert.equal(rHost.status, 0, rHost.stderr);
    assert.match(rHost.stdout, /^::1\|www\.brand\.com$/m);
    assert.match(rHost.stdout, /a&b\\c\|d=e$/m);

    // init-env 拒绝 127.0.0.1 / localhost / 0.0.0.0
    const appDir = path.join(tmp, "app");
    fs.mkdirSync(appDir, { recursive: true });
    fs.copyFileSync(DOCKER_CTL, path.join(appDir, "docker-ctl.sh"));
    fs.copyFileSync(path.join(ROOT, "ops", "docker", "base", ".env.docker.example"), path.join(appDir, ".env.example"));
    for (const badDom of ["127.0.0.1", "localhost", "0.0.0.0", "10.0.0.1"]) {
      const rBad = spawnSync(
        bashBin,
        ["--noprofile", "--norc", toPosix(path.join(appDir, "docker-ctl.sh")), "init-env", "--domain", badDom],
        { cwd: appDir, env: { PATH: gitBashPath(bashBin), BASH_ENV: "" }, encoding: "utf8" },
      );
      assert.notEqual(rBad.status, 0, `init-env 必须拒绝 ${badDom}`);
    }

    // cmd_up 失败时 dump 异常业务容器日志（且脱敏）
    const mockBin = path.join(tmp, "mockbin");
    fs.mkdirSync(mockBin, { recursive: true });
    writeExe(
      mockBin,
      "docker",
      `#!/usr/bin/env bash
if [[ "$1" == "compose" ]]; then
  if [[ "$*" == *"config -q"* ]]; then exit 0; fi
  if [[ "$*" == *"up -d --remove-orphans"* ]]; then exit 1; fi
  if [[ "$*" == *"ps -a -q core-api"* ]]; then echo "cid-api"; exit 0; fi
  if [[ "$*" == *"ps -a"* ]]; then echo "core-api Exit 1"; exit 0; fi
  if [[ "$*" == *"logs --no-color --tail=40 core-api"* ]]; then
    echo 'API_BOOT_FAIL password="My API SECRET 999"'
    exit 0
  fi
  if [[ "$*" == *"logs --no-color --tail=80 init"* ]]; then
    echo "INIT_LOG_OK"
    exit 0
  fi
  exit 0
fi
if [[ "$1" == "inspect" ]]; then
  echo "exited|none|1"
  exit 0
fi
exit 0
`,
    );
    fs.writeFileSync(path.join(appDir, "docker-compose.yml"), "services: {}\n", "utf8");
    fs.writeFileSync(path.join(appDir, ".env"), "GATEWAY_MODE=internal\nLINKETIC_IMAGE=linketic/linketic:1.6.3\n", "utf8");
    const rUpFail = spawnSync(
      bashBin,
      ["--noprofile", "--norc", toPosix(path.join(appDir, "docker-ctl.sh")), "up"],
      { cwd: appDir, env: { PATH: gitBashPath(bashBin, [mockBin]), BASH_ENV: "" }, encoding: "utf8" },
    );
    assert.notEqual(rUpFail.status, 0);
    assert.match(rUpFail.stderr, /INIT_LOG_OK/);
    assert.match(rUpFail.stderr, /API_BOOT_FAIL/);
    assert.equal(rUpFail.stderr.includes("My API SECRET 999"), false, "异常容器日志必须脱敏");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("r2 entrypoint.sh: 多段后缀回退与 CLI 优先、wait_for_postgres [::1]、render EXIT 清理、外置 R2 不误建 MinIO、static_site_is_current", () => {
  const bashBin = findBash();
  assert.ok(bashBin, "需要可用 POSIX bash");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lk-v163-r2-ep-"));
  try {
    const raw = fs.readFileSync(ENTRYPOINT, "utf8");
    const fnBlock = raw.slice(0, raw.indexOf('\ncase "${ROLE}" in'));
    const srcEp = path.join(tmp, "ep.sourceable.sh");
    fs.writeFileSync(srcEp, fnBlock.replace(/^set -euo pipefail$/m, "").replace(/^ROLE=.*$/m, 'ROLE="test"'), "utf8");

    // 1. 多段后缀回退表（覆盖 #1015 全部漏网后缀）
    const hosts = [
      ["portal.brand.co.za", "brand.co.za"],
      ["portal.brand.com.tr", "brand.com.tr"],
      ["portal.brand.co.id", "brand.co.id"],
      ["portal.brand.com.my", "brand.com.my"],
      ["portal.brand.com.vn", "brand.com.vn"],
      ["portal.brand.sh.cn", "brand.sh.cn"],
      ["portal.brand.me.uk", "brand.me.uk"],
      ["portal.brand.co.il", "brand.co.il"],
      ["portal.univ.ac.jp", "univ.ac.jp"],
      ["myorg.github.io", "myorg.github.io"],
      ["demo.pages.dev", "demo.pages.dev"],
      ["app.vercel.app", "app.vercel.app"],
      ["site.netlify.app", "site.netlify.app"],
    ];
    const checkCmd = hosts.map(([h]) => `echo "${h}=$(registrable_domain '${h}')"`).join("; ");
    const rDom = spawnSync(
      bashBin,
      ["--noprofile", "--norc", "-c", `set -euo pipefail; LINKETIC_CLI_BIN=/nonexistent/cli; source "${toPosix(srcEp)}"; ${checkCmd}`],
      { env: { PATH: gitBashPath(bashBin), BASH_ENV: "" }, encoding: "utf8" },
    );
    assert.equal(rDom.status, 0, rDom.stderr);
    for (const [h, exp] of hosts) {
      assert.match(rDom.stdout, new RegExp(`^${h.replaceAll(".", "\\.")}=${exp.replaceAll(".", "\\.")}$`, "m"), `${h} 应派生 ${exp}`);
    }

    // 2. LINKETIC_CLI_BIN 优先调用 registrable-domain；不支持时回退
    const mockCli = path.join(tmp, "mock-cli");
    fs.mkdirSync(mockCli, { recursive: true });
    const okCliPath = writeExe(
      mockCli,
      "ok-cli",
      "#!/usr/bin/env bash\nif [[ \"$1\" == \"registrable-domain\" ]]; then echo \"cli-derived.example\"; exit 0; fi\nexit 1\n",
    );
    const rCliPref = spawnSync(
      bashBin,
      ["--noprofile", "--norc", "-c", `set -euo pipefail; LINKETIC_CLI_BIN="${toPosix(okCliPath)}"; source "${toPosix(srcEp)}"; registrable_domain "a.b.c.example"`],
      { env: { PATH: gitBashPath(bashBin), BASH_ENV: "" }, encoding: "utf8" },
    );
    assert.equal(rCliPref.status, 0, rCliPref.stderr);
    assert.equal(rCliPref.stdout.trim(), "cli-derived.example");

    // 3. wait_for_postgres key=value host=[::1] 剥方括号
    const pgArgsLog = path.join(tmp, "pgargs.log");
    writeExe(mockCli, "pg_isready", `#!/usr/bin/env bash\nprintf '%s\\n' "$*" > "${toPosix(pgArgsLog)}"\nexit 0\n`);
    const rPg = spawnSync(
      bashBin,
      ["--noprofile", "--norc", "-c", `set -euo pipefail; source "${toPosix(srcEp)}"; POSTGRES_DSN='host=[::1] port=5433 dbname=lk' wait_for_postgres`],
      { env: { PATH: gitBashPath(bashBin, [mockCli]), BASH_ENV: "" }, encoding: "utf8" },
    );
    assert.equal(rPg.status, 0, rPg.stderr);
    assert.match(fs.readFileSync(pgArgsLog, "utf8"), /-h ::1 -p 5433/);

    // 4. render_static_site 失败退出时 EXIT 清理 .staging-* 与 /tmp/linketic-render-*.log
    const staticSrc = path.join(tmp, "ssrc");
    const staticOut = path.join(tmp, "sout");
    for (const app of ["web", "dashboard", "admin"]) {
      fs.mkdirSync(path.join(staticSrc, app), { recursive: true });
      fs.writeFileSync(path.join(staticSrc, app, "index.html"), "<html></html>", "utf8");
    }
    const failCli = writeExe(mockCli, "fail-cli", "#!/usr/bin/env bash\necho 'boom' >&2\nexit 1\n");
    const rRenderFail = spawnSync(
      bashBin,
      [
        "--noprofile",
        "--norc",
        "-c",
        `set -euo pipefail; LINKETIC_STATIC_SRC="${toPosix(staticSrc)}"; LINKETIC_STATIC_DIR="${toPosix(staticOut)}"; LINKETIC_CLI_BIN="${toPosix(failCli)}"; source "${toPosix(srcEp)}"; WEB_ORIGIN=https://www.a.example APP_ORIGIN=https://app.a.example STAFF_ORIGIN=https://admin.a.example SHORT_HOST=s.a.example FILE_HOST=f.a.example render_static_site`,
      ],
      { env: { PATH: gitBashPath(bashBin), BASH_ENV: "" }, encoding: "utf8" },
    );
    assert.notEqual(rRenderFail.status, 0);
    const leftStaging = fs.readdirSync(staticOut).filter((n) => n.startsWith(".staging-"));
    assert.deepEqual(leftStaging, [], `render 失败后不应残留 .staging-*: ${leftStaging}`);

    // 5. render_caddyfile 外置 R2/CDN（S3_ENDPOINT 不含 minio 且 S3_PUBLIC_HOST 为空）不误建 minio:9000 反代块
    const caddyWork = path.join(tmp, "cw");
    const tmplDir = path.join(tmp, "gtmpl");
    fs.mkdirSync(tmplDir, { recursive: true });
    fs.writeFileSync(path.join(tmplDir, "Caddyfile.internal.tmpl"), "__WEB_HOST__ {}\n", "utf8");
    const rawCaddyEp = raw.slice(0, raw.indexOf('\ncase "${ROLE}" in')).replaceAll("/app/gateway/", `${toPosix(tmplDir)}/`).replaceAll("/usr/local/bin/caddy", "true");
    const srcCaddyEp = path.join(tmp, "ep.caddy.sh");
    fs.writeFileSync(srcCaddyEp, rawCaddyEp.replace(/^set -euo pipefail$/m, "").replace(/^ROLE=.*$/m, 'ROLE="test"'), "utf8");
    const rR2 = spawnSync(
      bashBin,
      [
        "--noprofile",
        "--norc",
        "-c",
        `set -euo pipefail; LINKETIC_CADDY_WORK_DIR="${toPosix(caddyWork)}"; source "${toPosix(srcCaddyEp)}"; WEB_ORIGIN=https://www.mybrand.com APP_ORIGIN=https://app.mybrand.com STAFF_ORIGIN=https://admin.mybrand.com SHORT_HOST=s.mybrand.com FILE_HOST=f.mybrand.com S3_ENDPOINT=https://acct.r2.cloudflarestorage.com S3_PUBLIC_ENDPOINT=https://cdn.mybrand.com S3_PUBLIC_HOST="" render_caddyfile`,
      ],
      { env: { PATH: gitBashPath(bashBin), BASH_ENV: "" }, encoding: "utf8" },
    );
    assert.equal(rR2.status, 0, rR2.stderr);
    const renderedCaddy = fs.readFileSync(path.join(caddyWork, "Caddyfile"), "utf8");
    assert.equal(renderedCaddy.includes("minio:9000"), false, "外置 R2/CDN 不应误建 minio:9000 反代块");
    assert.equal(renderedCaddy.includes("cdn.mybrand.com"), false);

    // 6. static_site_is_current 校验 edge_origin、allow_test_hosts 与 trim/去多尾斜杠
    const curOut = path.join(tmp, "cur-out");
    for (const app of ["web", "dashboard", "admin"]) {
      fs.mkdirSync(path.join(curOut, app), { recursive: true });
      fs.writeFileSync(path.join(curOut, app, "index.html"), "ok", "utf8");
      fs.writeFileSync(path.join(curOut, app, "runtime-config.js"), "ok", "utf8");
    }
    fs.writeFileSync(
      path.join(curOut, ".linketic-rendered.json"),
      JSON.stringify({
        brand_name: "MyBrand",
        web_origin: "https://www.mybrand.com",
        app_origin: "https://app.mybrand.com",
        api_origin: "https://api.mybrand.com",
        staff_origin: "https://admin.mybrand.com",
        edge_origin: "https://s.mybrand.com",
        short_host: "s.mybrand.com",
        file_host: "f.mybrand.com",
        saas_target: "cname.mybrand.com",
        allow_test_hosts: "1",
        version: "1.6.3",
      }),
      "utf8",
    );
    const runCur = (extraEnv) =>
      spawnSync(
        bashBin,
        [
          "--noprofile",
          "--norc",
          "-c",
          `set -euo pipefail; LINKETIC_STATIC_DIR="${toPosix(curOut)}"; source "${toPosix(srcEp)}"; static_site_is_current`,
        ],
        {
          env: {
            PATH: gitBashPath(bashBin),
            BASH_ENV: "",
            BRAND_NAME: "MyBrand",
            WEB_ORIGIN: "  https://www.mybrand.com///  ",
            APP_ORIGIN: "https://app.mybrand.com//",
            API_ORIGIN: "https://api.mybrand.com/",
            STAFF_ORIGIN: "https://admin.mybrand.com///",
            SHORT_HOST: "s.mybrand.com",
            FILE_HOST: "f.mybrand.com",
            SAAS_TARGET: "cname.mybrand.com",
            LINKETIC_VERSION: "1.6.3",
            LINKETIC_ALLOW_TEST_HOSTS: "1",
            ...extraEnv,
          },
          encoding: "utf8",
        },
      );
    const jqProbe = spawnSync(bashBin, ["--noprofile", "--norc", "-c", "command -v jq"], { env: { PATH: gitBashPath(bashBin) }, encoding: "utf8" });
    if (jqProbe.status === 0) {
      assert.equal(runCur({}).status, 0, "trim 与去多尾斜杠且 allow_test_hosts 一致时应命中 current");
      assert.notEqual(runCur({ LINKETIC_ALLOW_TEST_HOSTS: "0" }).status, 0, "allow_test_hosts 从 1->0 切换必须失效重渲染");
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("r2 docker-ctl.sh: Schema 降级预检前移、fail-closed、--skip-schema-check、upgrade-local 降级还原", () => {
  const bashBin = findBash();
  assert.ok(bashBin, "需要可用 POSIX bash");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lk-v163-r2-schema-"));
  try {
    const appDir = path.join(tmp, "linux");
    fs.mkdirSync(appDir, { recursive: true });
    fs.copyFileSync(DOCKER_CTL, path.join(appDir, "docker-ctl.sh"));
    fs.writeFileSync(path.join(appDir, "docker-compose.yml"), "services: {}\n", "utf8");
    const envText = [
      "GATEWAY_MODE=internal",
      "LINKETIC_IMAGE=linketic/linketic:1.6.3",
      "POSTGRES_DB=linketic_prod",
      "POSTGRES_USER=linketic",
      "POSTGRES_DSN=postgres://linketic:pw@postgres:5432/linketic_prod?sslmode=disable",
      "",
    ].join("\n");
    fs.writeFileSync(path.join(appDir, ".env"), envText, "utf8");

    const callLog = path.join(tmp, "calls.log");
    const mockBin = path.join(tmp, "mockbin");
    fs.mkdirSync(mockBin, { recursive: true });
    writeExe(
      mockBin,
      "docker",
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${toPosix(callLog)}"
if [[ "$1" == "image" && "$2" == "inspect" ]]; then exit 0; fi
if [[ "$1" == "run" && "$*" == *"cli version"* ]]; then echo "Linketic v1.6.0 (Schema: v14)"; exit 0; fi
if [[ "$1" == "compose" ]]; then
  if [[ "$*" == *"ps --status running --services"* ]]; then echo "postgres"; exit 0; fi
  if [[ "$*" == *"exec -T postgres psql"* && "$*" == *"MAX(version_id)"* ]]; then
    if [[ "\${MOCK_PSQL_FAIL:-0}" == "1" ]]; then exit 2; fi
    echo "\${MOCK_CUR_SCHEMA:-15}"
    exit 0
  fi
  if [[ "$*" == *"exec -T postgres pg_dump"* ]]; then echo "SHOULD_NOT_BACKUP"; exit 0; fi
  if [[ "$*" == *"exec -T postgres pg_restore --list"* ]]; then echo "1; TABLE public x"; exit 0; fi
  exit 0
fi
exit 0
`,
    );

    // 1. 降级包在 cmd_backup 之前即被拦截（calls.log 中不得出现 pg_dump）
    const rDown = spawnSync(
      bashBin,
      ["--noprofile", "--norc", toPosix(path.join(appDir, "docker-ctl.sh")), "upgrade", "linketic/linketic:1.6.0"],
      { cwd: appDir, env: { PATH: gitBashPath(bashBin, [mockBin]), BASH_ENV: "", MOCK_CUR_SCHEMA: "15" }, encoding: "utf8" },
    );
    assert.notEqual(rDown.status, 0);
    assert.match(rDown.stderr, /Schema 降级/);
    assert.equal(fs.readFileSync(callLog, "utf8").includes("pg_dump"), false, "降级预检必须在 cmd_backup 之前拦截");

    // 2. 查询失败 fail-closed（同样不执行备份）
    fs.writeFileSync(callLog, "", "utf8");
    const rFailClosed = spawnSync(
      bashBin,
      ["--noprofile", "--norc", toPosix(path.join(appDir, "docker-ctl.sh")), "upgrade", "linketic/linketic:1.6.0"],
      { cwd: appDir, env: { PATH: gitBashPath(bashBin, [mockBin]), BASH_ENV: "", MOCK_PSQL_FAIL: "1" }, encoding: "utf8" },
    );
    assert.notEqual(rFailClosed.status, 0);
    assert.match(rFailClosed.stderr, /fail-closed|--skip-schema-check/);
    assert.equal(fs.readFileSync(callLog, "utf8").includes("pg_dump"), false);

    // 3. 外接库无本地 psql 时通过 PG_TOOL_IMAGE 容器兜底
    fs.writeFileSync(
      path.join(appDir, ".env"),
      envText.replace("postgres://linketic:pw@postgres:5432/linketic_prod?sslmode=disable", "postgres://linketic:pw@ext.db.example:5432/linketic_prod?sslmode=disable"),
      "utf8",
    );
    const extLog = path.join(tmp, "ext.log");
    const mockExtBin = path.join(tmp, "mockext");
    fs.mkdirSync(mockExtBin, { recursive: true });
    writeExe(
      mockExtBin,
      "psql",
      `#!/usr/bin/env bash
printf 'psql %s\\n' "$*" >> "${toPosix(extLog)}"
echo "15"
exit 0
`,
    );
    writeExe(
      mockExtBin,
      "docker",
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${toPosix(extLog)}"
if [[ "$1" == "image" && "$2" == "inspect" ]]; then exit 0; fi
if [[ "$1" == "run" && "$*" == *"cli version"* ]]; then echo "Linketic v1.6.0 (Schema: v14)"; exit 0; fi
if [[ "$1" == "run" && "$*" == *"postgres:16-alpine"* ]]; then echo "15"; exit 0; fi
exit 0
`,
    );
    // 3a. 为保证即使宿主预装 /usr/bin/psql 也不误连外网，用 PATH 前置 mock psql 返回 15 核验外接库降级拦截
    const extNoPsqlDir = path.join(tmp, "mockext-nopqsl");
    fs.mkdirSync(extNoPsqlDir, { recursive: true });
    fs.copyFileSync(path.join(mockExtBin, "docker"), path.join(extNoPsqlDir, "docker"));
    fs.chmodSync(path.join(extNoPsqlDir, "docker"), 0o755);
    const rExtDown = spawnSync(
      bashBin,
      ["--noprofile", "--norc", toPosix(path.join(appDir, "docker-ctl.sh")), "upgrade", "linketic/linketic:1.6.0"],
      { cwd: appDir, env: { PATH: gitBashPath(bashBin, [mockExtBin]), BASH_ENV: "" }, encoding: "utf8" },
    );
    assert.notEqual(rExtDown.status, 0);
    assert.match(rExtDown.stderr, /Schema 降级/);
    assert.match(fs.readFileSync(extLog, "utf8"), /psql /);

    // 3b. 显式覆盖无本地 psql 时走 PG_TOOL_IMAGE 容器兜底路径（通过 export -f command 隐藏宿主 psql）
    fs.writeFileSync(extLog, "", "utf8");
    const rExtDocker = spawnSync(
      bashBin,
      [
        "--noprofile",
        "--norc",
        "-c",
        `command() { if [[ "$1" == "-v" && "$2" == "psql" ]]; then return 1; fi; builtin command "$@"; }; export -f command; "${toPosix(bashBin)}" --noprofile --norc "${toPosix(path.join(appDir, "docker-ctl.sh"))}" upgrade linketic/linketic:1.6.0`,
      ],
      { cwd: appDir, env: { PATH: gitBashPath(bashBin, [extNoPsqlDir]), BASH_ENV: "" }, encoding: "utf8" },
    );
    assert.notEqual(rExtDocker.status, 0);
    assert.match(rExtDocker.stderr, /Schema 降级/);
    assert.match(fs.readFileSync(extLog, "utf8"), /postgres:16-alpine/);

    // 4. upgrade-local 降级拦截并还原受管文件与 .env
    const relDir = path.join(tmp, "rel");
    fs.mkdirSync(relDir, { recursive: true });
    const bundleSrc = path.join(tmp, "bsrc");
    fs.mkdirSync(path.join(bundleSrc, "linux"), { recursive: true });
    fs.writeFileSync(path.join(bundleSrc, "linux", "docker-compose.yml"), "# NEW_BAD_COMPOSE\nservices: {}\n", "utf8");
    const bundlePath = path.join(relDir, "linketic-v1.6.0-docker-bundle.tar.gz");
    execFileSync(bashBin, ["--noprofile", "--norc", "-c", `tar -czf "${toPosix(bundlePath)}" -C "${toPosix(bundleSrc)}" .`]);
    const imagesPath = path.join(relDir, "linketic-v1.6.0-docker-images-amd64.tar.gz");
    fs.writeFileSync(imagesPath, "fake-img", "utf8");
    const bSha = crypto.createHash("sha256").update(fs.readFileSync(bundlePath)).digest("hex");
    const iSha = crypto.createHash("sha256").update(fs.readFileSync(imagesPath)).digest("hex");
    fs.writeFileSync(path.join(relDir, "SHA256SUMS"), `${bSha}  linketic-v1.6.0-docker-bundle.tar.gz\n${iSha}  linketic-v1.6.0-docker-images-amd64.tar.gz\n`, "utf8");

    // 3b. --skip-schema-check 应急逃生允许绕过降级预检进入备份流程
    fs.writeFileSync(callLog, "", "utf8");
    fs.writeFileSync(path.join(appDir, ".env"), envText, "utf8");
    const rSkip = spawnSync(
      bashBin,
      ["--noprofile", "--norc", toPosix(path.join(appDir, "docker-ctl.sh")), "upgrade", "linketic/linketic:1.6.0", "--skip-schema-check"],
      { cwd: appDir, env: { PATH: gitBashPath(bashBin, [mockBin]), BASH_ENV: "", MOCK_CUR_SCHEMA: "15" }, encoding: "utf8" },
    );
    assert.match(rSkip.stderr, /--skip-schema-check/);
    assert.equal(fs.readFileSync(callLog, "utf8").includes("pg_dump"), true, "--skip-schema-check 应跳过预检进入备份流程");

    fs.writeFileSync(path.join(appDir, ".env"), envText, "utf8");
    const rLocalDown = spawnSync(
      bashBin,
      ["--noprofile", "--norc", toPosix(path.join(appDir, "docker-ctl.sh")), "upgrade-local", "--version", "1.6.0", "--dir", toPosix(relDir)],
      { cwd: appDir, env: { PATH: gitBashPath(bashBin, [mockBin]), BASH_ENV: "", MOCK_CUR_SCHEMA: "15" }, encoding: "utf8" },
    );
    assert.notEqual(rLocalDown.status, 0);
    assert.match(rLocalDown.stderr, /Schema 降级/);
    assert.equal(fs.readFileSync(path.join(appDir, "docker-compose.yml"), "utf8"), "services: {}\n", "upgrade-local 降级拦截必须还原原编排");
    assert.equal(fs.readFileSync(path.join(appDir, ".env"), "utf8"), envText, "upgrade-local 降级拦截必须还原 .env");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("r2 linketic-upgrade.sh: setup_pg_env 支持 URL 解码/无端口[::1]/引号空格 key=value 与 schema 查询 fail-closed", () => {
  const bashBin = findBash();
  assert.ok(bashBin, "需要可用 POSIX bash");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lk-v163-r2-upg-"));
  try {
    // 用 sed 提取干净函数，避免截断依赖
    const fnScript = `set -euo pipefail; eval "$(sed -n '/^urldecode_safe()/,/^}/p;/^escape_pgpass()/,/^}/p;/^cleanup_pgpass()/,/^}/p;/^setup_pg_env()/,/^}/p' "${toPosix(UPGRADE_SH)}")"`;
    const rV6 = spawnSync(
      bashBin,
      [
        "--noprofile",
        "--norc",
        "-c",
        `${fnScript}; POSTGRES_DSN='postgres://u%2B1:p%3A1@[::1]/my%20db?sslmode=require' setup_pg_env; printf '%s|%s|%s|%s\\n' "$PGHOST" "$PGPORT" "$PGUSER" "$PGDATABASE"; cleanup_pgpass`,
      ],
      { env: { PATH: gitBashPath(bashBin), BASH_ENV: "" }, encoding: "utf8" },
    );
    assert.equal(rV6.status, 0, rV6.stderr);
    assert.equal(rV6.stdout.trim(), "::1|5432|u+1|my db");

    const rKv = spawnSync(
      bashBin,
      [
        "--noprofile",
        "--norc",
        "-c",
        `${fnScript}; POSTGRES_DSN="host=[::1] port=5434 user='op user' password='a b' dbname='my db'" setup_pg_env; printf '%s|%s|%s|%s\\n' "$PGHOST" "$PGPORT" "$PGUSER" "$PGDATABASE"; cleanup_pgpass`,
      ],
      { env: { PATH: gitBashPath(bashBin), BASH_ENV: "" }, encoding: "utf8" },
    );
    assert.equal(rKv.status, 0, rKv.stderr);
    assert.equal(rKv.stdout.trim(), "::1|5434|op user|my db");

    // 降级查询失败必须 fail-closed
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
if [[ "$*" == *"MAX(version_id)"* ]]; then exit 3; fi
if [[ "$*" == *"RETURNING id"* ]]; then printf '%s' "$*" | sed -nE "s/.*WHERE id='([0-9a-fA-F-]+)'.*/\\1/p"; exit 0; fi
exit 0
`,
    );
    writeExe(mockBin, "pg_dump", "#!/usr/bin/env bash\necho DUMP\nexit 0\n");
    writeExe(mockBin, "pg_restore", "#!/usr/bin/env bash\nexit 0\n");
    writeExe(mockBin, "systemctl", "#!/usr/bin/env bash\nexit 0\n");
    const pkgSrc = path.join(tmp, "pkgsrc");
    fs.mkdirSync(path.join(pkgSrc, "db", "postgres"), { recursive: true });
    fs.writeFileSync(path.join(pkgSrc, "manifest.json"), '{"version":"1.6.3","target_schema_version":15}\n', "utf8");
    fs.writeFileSync(path.join(pkgSrc, "db", "postgres", "015_noop.sql"), "-- +goose Up\nSELECT 1;\n", "utf8");
    const pkgPath = path.join(tmp, "pkg.tar.gz");
    execFileSync(bashBin, ["--noprofile", "--norc", "-c", `tar -czf "${toPosix(pkgPath)}" -C "${toPosix(pkgSrc)}" .`]);
    const rQFail = spawnSync(
      bashBin,
      ["--noprofile", "--norc", toPosix(UPGRADE_SH), "--run-id", "00000000-0000-4000-8000-000000003099", "--source", "upload", "--package", toPosix(pkgPath)],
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
    assert.notEqual(rQFail.status, 0);
    assert.match(rQFail.stderr, /fail-closed/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("r2 linketicctl: --reload-caddy 域名校验/原子回滚/usage、JSON 安全转义与顶层键解析", () => {
  const bashBin = findBash();
  assert.ok(bashBin, "需要可用 POSIX bash");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lk-v163-r2-lkctl-"));
  try {
    const raw = fs.readFileSync(LINKETICCTL, "utf8");
    const srcCtl = path.join(tmp, "lkctl.sourceable.sh");
    fs.writeFileSync(srcCtl, raw.slice(0, raw.indexOf('\nSUB="${1:-}"')), "utf8");

    // 1. usage() 包含 --reload-caddy
    const rUsage = spawnSync(
      bashBin,
      ["--noprofile", "--norc", "-c", `set -euo pipefail; source "${toPosix(srcCtl)}"; usage`],
      { env: { PATH: gitBashPath(bashBin), BASH_ENV: "" }, encoding: "utf8" },
    );
    assert.equal(rUsage.status, 0, rUsage.stderr);
    assert.match(rUsage.stdout, /--reload-caddy/);

    // 2. 顶层 JSON 解析不受嵌套同名键遮蔽
    const nestedMeta = path.join(tmp, "nested.json");
    fs.writeFileSync(nestedMeta, '{"nested":{"database":"bad_db","source_host":"bad.host","db_dump_sha256":"0000"},"database":"good_db","source_host":"good.host","db_dump_sha256":"abcd"}\n', "utf8");
    const rTop = spawnSync(
      bashBin,
      [
        "--noprofile",
        "--norc",
        "-c",
        `set -euo pipefail; source "${toPosix(srcCtl)}"; printf "%s|%s|%s\\n" "$(extract_top_level_json_field_ctl '${toPosix(nestedMeta)}' database)" "$(extract_top_level_json_field_ctl '${toPosix(nestedMeta)}' source_host)" "$(extract_top_level_json_field_ctl '${toPosix(nestedMeta)}' db_dump_sha256)"`,
      ],
      { env: { PATH: gitBashPath(bashBin), BASH_ENV: "" }, encoding: "utf8" },
    );
    assert.equal(rTop.status, 0, rTop.stderr);
    assert.equal(rTop.stdout.trim(), "good_db|good.host|abcd");

    // 3. cmd_apply_domain --reload-caddy: 重复域名拦截 + reload 失败回滚原配置并清临时文件
    const rootDir = path.join(tmp, "root");
    const mockBin = path.join(tmp, "mockbin");
    const caddyDst = path.join(tmp, "caddy", "linketic.caddy");
    const caddyMain = path.join(tmp, "caddy", "Caddyfile");
    fs.mkdirSync(path.join(rootDir, "bin"), { recursive: true });
    fs.mkdirSync(path.join(rootDir, "ops", "native"), { recursive: true });
    fs.mkdirSync(mockBin, { recursive: true });
    fs.mkdirSync(path.dirname(caddyDst), { recursive: true });
    fs.writeFileSync(path.join(rootDir, "ops", "native", "Caddyfile.linketic.template"), "{{WEB_HOST}} {}\n{{APP_HOST}} {}\n{{STAFF_HOST}} {}\n{{SHORT_HOST}} {}\n{{FILE_HOST}} {}\n", "utf8");
    writeExe(path.join(rootDir, "bin"), "linketic-cli", "#!/usr/bin/env bash\nexit 0\n");
    writeExe(mockBin, "caddy", "#!/usr/bin/env bash\nexit 0\n");
    writeExe(mockBin, "systemctl", "#!/usr/bin/env bash\nif [[ \"$1\" == \"reload\" && \"$2\" == \"caddy\" ]]; then exit 1; fi\nexit 0\n");
    fs.writeFileSync(caddyDst, "OLD_CADDY_CONTENT\n", "utf8");
    fs.writeFileSync(caddyMain, "import linketic.caddy\n", "utf8");

    const dupEnv = path.join(tmp, "dup.env");
    fs.writeFileSync(dupEnv, "WEB_ORIGIN=https://www.x.example\nAPP_ORIGIN=https://www.x.example\nSTAFF_ORIGIN=https://admin.x.example\nSHORT_HOST=s.x.example\nFILE_HOST=f.x.example\n", "utf8");
    const rDup = spawnSync(
      bashBin,
      ["--noprofile", "--norc", toPosix(LINKETICCTL), "apply-domain", "--env-file", toPosix(dupEnv), "--reload-caddy"],
      { env: { PATH: gitBashPath(bashBin, [mockBin]), BASH_ENV: "", LINKETIC_ROOT: toPosix(rootDir), LINKETIC_CADDY_DST: toPosix(caddyDst), LINKETIC_CADDY_MAIN: toPosix(caddyMain) }, encoding: "utf8" },
    );
    assert.notEqual(rDup.status, 0);
    assert.match(rDup.stderr, /冲突/);
    assert.equal(fs.readFileSync(caddyDst, "utf8"), "OLD_CADDY_CONTENT\n");

    const goodEnv = path.join(tmp, "good.env");
    fs.writeFileSync(goodEnv, "WEB_ORIGIN=https://www.x.example\nAPP_ORIGIN=https://app.x.example\nSTAFF_ORIGIN=https://admin.x.example\nSHORT_HOST=s.x.example\nFILE_HOST=f.x.example\n", "utf8");
    const rReloadFail = spawnSync(
      bashBin,
      ["--noprofile", "--norc", toPosix(LINKETICCTL), "apply-domain", "--env-file", toPosix(goodEnv), "--reload-caddy"],
      { env: { PATH: gitBashPath(bashBin, [mockBin]), BASH_ENV: "", LINKETIC_ROOT: toPosix(rootDir), LINKETIC_CADDY_DST: toPosix(caddyDst), LINKETIC_CADDY_MAIN: toPosix(caddyMain) }, encoding: "utf8" },
    );
    assert.notEqual(rReloadFail.status, 0);
    assert.match(rReloadFail.stderr, /已自动还原/);
    assert.equal(fs.readFileSync(caddyDst, "utf8"), "OLD_CADDY_CONTENT\n", "reload 失败必须自动还原原 linketic.caddy");
    const leftovers = fs.readdirSync(path.dirname(caddyDst)).filter((n) => n.includes(".tmp-") || n.includes(".bak."));
    assert.deepEqual(leftovers, [], `失败后不应残留临时 Caddy 文件: ${leftovers}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
