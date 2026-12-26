#!/usr/bin/env node
/**
 * Linketic v1.1.4 Docker 三路线隔离验收脚本
 *
 * 安全红线：
 * - 严禁停止、删除或修改任何现有 linketic-* / openforum-* 容器与卷！
 * - 全部实测仅在独立 compose 项目 `lk-v114-verify` 内执行，结束后仅清理 `lk-v114-verify`。
 * - 所有测试口令与密钥均在运行时通过 crypto.randomBytes 临时生成，绝不硬编码或回显到日志。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..", "..");
const DIST_DOCKER = path.join(ROOT, "dist", "docker");
const VERSION = fs.readFileSync(path.join(ROOT, "VERSION"), "utf8").trim();
const BUNDLE_DIR = path.join(DIST_DOCKER, `linketic-v${VERSION}-docker-bundle`);

const PROJECT = "lk-v114-verify";
const WORK_DIR = path.join(ROOT, "artifacts", "docker-verify-tmp");
const GATEWAY_PORT = 28088; // 独立高位端口，避开现有服务与 80/443

const KEEP_ON_FAIL = process.argv.includes("--keep-on-fail");
const SKIP_BUILD = process.argv.includes("--skip-build");
const SKIP_LIVE = process.argv.includes("--config-only");

const results = [];
function record(name, ok, detail = "") {
  results.push({ name, ok, detail });
  const mark = ok ? "PASS" : "FAIL";
  console.log(`[${mark}] ${name}${detail ? " — " + detail : ""}`);
}

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    encoding: "utf8",
    stdio: opts.stdio || "pipe",
    cwd: opts.cwd || ROOT,
    env: { ...process.env, ...(opts.env || {}) },
    input: opts.input,
  });
  if (opts.check !== false && res.status !== 0) {
    throw new Error(
      `命令失败 (${cmd} ${args.join(" ")}): exit=${res.status}\n${res.stderr || res.stdout || ""}`,
    );
  }
  return res;
}

function httpReq({ port, host, method = "GET", reqPath = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method,
        path: reqPath,
        headers: { Host: host, ...headers },
        timeout: 15000,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("HTTP timeout")));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function writeTempEnv(envPath, { webHost, appHost, adminHost, shortHost, fileHost, image, pgPassword, redisPassword, chPassword, minioPassword, sessionSecret, fieldKey, analyticsKey, port }) {
  const content = [
    `COMPOSE_PROJECT_NAME=${PROJECT}`,
    `LINKETIC_IMAGE=${image}`,
    `LINKETIC_DEPLOY_MODE=docker`,
    `COMPOSE_PROFILES=builtin-postgres,builtin-redis,builtin-clickhouse,builtin-storage`,
    `GATEWAY_HTTP_PORT=${port}`,
    `GATEWAY_MODE=internal`,
    `APP_ENV=test`,
    `REGION=global`,
    `BRAND_NAME=LinketicVerify`,
    `COOKIE_SECURE=false`,
    `WEB_ORIGIN=http://${webHost}`,
    `APP_ORIGIN=http://${appHost}`,
    `STAFF_ORIGIN=http://${adminHost}`,
    `SHORT_HOST=${shortHost}`,
    `FILE_HOST=${fileHost}`,
    `SAAS_TARGET=cname.${shortHost}`,
    `TRUSTED_PROXY_CIDRS=10.0.0.0/8,172.16.0.0/12,192.168.0.0/16`,
    `CADDY_ASK_ALLOWED_CIDRS=10.0.0.0/8,172.16.0.0/12,192.168.0.0/16`,
    `SESSION_SECRET=${sessionSecret}`,
    `FIELD_ENCRYPTION_KEY=${fieldKey}`,
    `ANALYTICS_DAILY_KEY=${analyticsKey}`,
    `POSTGRES_USER=linketic_v`,
    `POSTGRES_PASSWORD=${pgPassword}`,
    `POSTGRES_DB=linketic_verify`,
    `POSTGRES_DSN=postgres://linketic_v:${pgPassword}@postgres:5432/linketic_verify?sslmode=disable`,
    `REDIS_PASSWORD=${redisPassword}`,
    `REDIS_URL=redis://:${redisPassword}@redis:6379/0`,
    `CLICKHOUSE_USER=linketic_v`,
    `CLICKHOUSE_PASSWORD=${chPassword}`,
    `CLICKHOUSE_DB=linketic_analytics_v`,
    `CLICKHOUSE_DSN=http://linketic_v:${chPassword}@clickhouse:8123/linketic_analytics_v`,
    `MINIO_ROOT_USER=lk_verify_s3`,
    `MINIO_ROOT_PASSWORD=${minioPassword}`,
    `S3_ENDPOINT=http://minio:9000`,
    `S3_PRIVATE_BUCKET=linketic-verify-private`,
    `S3_REGION=us-east-1`,
    `S3_ACCESS_KEY_ID=lk_verify_s3`,
    `S3_SECRET_ACCESS_KEY=${minioPassword}`,
    `PRIVACY_EXPORT_TTL_HOURS=24`,
    `PRIVACY_EXPORT_COOLDOWN_HOURS=24`,
    `PRIVACY_EXPORT_MAX_BYTES=104857600`,
    `MAIL_MODE=mailpit`,
    `AUTH_MODE=local_fixture`,
    `THREAT_MODE=fixture`,
    `FILESCAN_MODE=fixture`,
    `DOMAIN_MODE=fixture`,
    `BILLING_MODE=fixture`,
    `ALLOW_REAL_EMAIL=false`,
    `ALLOW_EXTERNAL_PUBLISH=false`,
    `ALLOW_PAID_CHECKOUT=false`,
    `UPGRADE_ALLOW_LIVE_EXEC=false`,
    "",
  ].join("\n");
  fs.writeFileSync(envPath, content, { encoding: "utf8", mode: 0o600 });
}

function cleanupProject() {
  try {
    run("docker", ["compose", "-p", PROJECT, "down", "-v", "--remove-orphans"], { check: false });
  } catch {
    // 忽略清理异常
  }
  try {
    if (fs.existsSync(WORK_DIR)) {
      fs.rmSync(WORK_DIR, { recursive: true, force: true });
    }
  } catch {
    // 忽略清理异常
  }
}

async function waitForHealth(host, reqPath, port, timeoutMs = 90000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await httpReq({ port, host, reqPath });
      if (res.status >= 200 && res.status < 400) return res;
    } catch {
      // 等待启动
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`等待 ${host}${reqPath} 就绪超时（${timeoutMs}ms）`);
}

function verifyExistingUntouched(beforeNames) {
  const after = run("docker", ["ps", "--format", "{{.Names}}"]).stdout
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const name of beforeNames) {
    // 跳过其他并行演练产生的瞬时容器（如 *-ephemeral）
    if (name.endsWith("-ephemeral")) continue;
    if (!after.includes(name)) {
      throw new Error(`严重违规：原有容器 ${name} 不再运行！`);
    }
  }
}

async function main() {
  const beforeContainers = run("docker", ["ps", "--format", "{{.Names}}"]).stdout
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);

  // 确保隔离工作目录与随机密钥
  if (fs.existsSync(WORK_DIR)) fs.rmSync(WORK_DIR, { recursive: true, force: true });
  fs.mkdirSync(WORK_DIR, { recursive: true });

  const secrets = {
    pgPassword: crypto.randomBytes(18).toString("hex"),
    redisPassword: crypto.randomBytes(18).toString("hex"),
    chPassword: crypto.randomBytes(18).toString("hex"),
    minioPassword: crypto.randomBytes(18).toString("hex"),
    sessionSecret: crypto.randomBytes(32).toString("hex"),
    fieldKey: crypto.randomBytes(32).toString("hex"),
    analyticsKey: crypto.randomBytes(32).toString("hex"),
  };

  let hadError = false;
  try {
    // 1. 生成三路线发行包（不带构建先验证静态生成 + compose config）
    if (!fs.existsSync(BUNDLE_DIR)) {
      run("node", [path.join(ROOT, "scripts", "build-docker-bundle.mjs")], { stdio: "inherit" });
    }

    const dummyEnv = path.join(WORK_DIR, "config-check.env");
    writeTempEnv(dummyEnv, {
      webHost: "www.alpha.example",
      appHost: "app.alpha.example",
      adminHost: "admin.alpha.example",
      shortHost: "s.alpha.example",
      fileHost: "f.alpha.example",
      image: `linketic/linketic:${VERSION}`,
      port: GATEWAY_PORT,
      ...secrets,
    });

    // 2. 校验三路线 Compose 语法与安全红线
    const routeChecks = [
      ["linux", path.join(BUNDLE_DIR, "linux", "docker-compose.yml"), []],
      [
        "linux+gateway",
        path.join(BUNDLE_DIR, "linux", "docker-compose.yml"),
        ["-f", path.join(BUNDLE_DIR, "linux", "docker-compose.gateway.yml")],
      ],
      ["bt", path.join(BUNDLE_DIR, "bt", "docker-compose.bt.yml"), []],
      ["1panel", path.join(BUNDLE_DIR, "1panel", "docker-compose.1panel.yml"), []],
    ];
    for (const [label, file, extra] of routeChecks) {
      const res = run("docker", [
        "compose",
        "-p",
        `${PROJECT}-cfg`,
        "--env-file",
        dummyEnv,
        "-f",
        file,
        ...extra,
        "config",
        "-q",
      ], { check: false });
      record(`compose config [${label}]`, res.status === 0, res.status === 0 ? "语法校验通过" : res.stderr.trim());
    }

    // 检查 bt & 1panel 无 profiles、无 docker.sock、1panel 仅 gateway 入 1panel-network
    const stripComments = (s) =>
      s
        .split("\n")
        .filter((l) => !/^\s*#/.test(l))
        .join("\n");
    const btActive = stripComments(
      fs.readFileSync(path.join(BUNDLE_DIR, "bt", "docker-compose.bt.yml"), "utf8"),
    );
    const opActive = stripComments(
      fs.readFileSync(path.join(BUNDLE_DIR, "1panel", "docker-compose.1panel.yml"), "utf8"),
    );
    record(
      "bt 单文件无 profiles、无 docker.sock 且端口仅绑 127.0.0.1",
      !btActive.includes("profiles:") && !btActive.includes("docker.sock") && btActive.includes("127.0.0.1:"),
    );
    record(
      "1panel 单文件无 profiles、无 docker.sock 且仅 gateway 接入 1panel-network",
      !opActive.includes("profiles:") && !opActive.includes("docker.sock") && (opActive.match(/1panel-network:/g) || []).length === 2,
    );

    // 检查 bash -n 语法与 LF 行尾（优先从 git 安装路径定位 Git Bash，避免 Windows system32 WSL 占位 bash）
    const bashCandidates = [];
    try {
      const gitPath = execFileSync("where", ["git"], { encoding: "utf8" }).split(/\r?\n/)[0].trim();
      if (gitPath) {
        const gitRoot = path.dirname(path.dirname(gitPath));
        bashCandidates.push(path.join(gitRoot, "bin", "bash.exe"), path.join(gitRoot, "usr", "bin", "bash.exe"));
      }
    } catch {
      // 忽略 where 异常
    }
    bashCandidates.push("C:\\Program Files\\Git\\bin\\bash.exe", "bash");
    let bashBin = "bash";
    for (const c of bashCandidates) {
      if (c === "bash" || fs.existsSync(c)) {
        bashBin = c;
        break;
      }
    }
    for (const sh of [
      path.join(ROOT, "ops", "docker", "entrypoint.sh"),
      path.join(ROOT, "ops", "docker", "base", "docker-ctl.sh"),
      path.join(BUNDLE_DIR, "linux", "docker-ctl.sh"),
      path.join(BUNDLE_DIR, "bt", "docker-ctl.sh"),
      path.join(BUNDLE_DIR, "1panel", "docker-ctl.sh"),
    ]) {
      const raw = fs.readFileSync(sh, "utf8");
      const lfOk = !raw.includes("\r\n");
      const bn = run(bashBin, ["-n", sh], { check: false });
      const rel = path.relative(ROOT, sh);
      record(`LF + bash -n [${rel}]`, lfOk && bn.status === 0, `lf=${lfOk} exit=${bn.status}${bn.stderr ? " " + bn.stderr.trim() : ""}`);
    }

    if (SKIP_LIVE) {
      return;
    }

    // 3. 构建生产镜像（默认当前 VERSION + 演练升级版本 vNext）
    const imageV1 = `linketic/linketic:${VERSION}`;
    const verV2 = `${VERSION}-r2drill`;
    const imageV2 = `linketic/linketic:${verV2}`;
    if (!SKIP_BUILD) {
      run("node", [
        path.join(ROOT, "scripts", "build-docker-bundle.mjs"),
        "--build-image",
        "--version",
        VERSION,
      ], { stdio: "inherit" });
      record("生产镜像构建 (linux/amd64)", true, imageV1);

      // 演练第二版本镜像标签（验证真实两版本更新与回滚）
      execFileSync("docker", [
        "build",
        "--platform", "linux/amd64",
        "-f", path.join(ROOT, "ops", "docker", "Dockerfile"),
        "--build-arg", `VERSION=${verV2}`,
        "--build-arg", "GIT_COMMIT=drill002",
        "--build-arg", `BUILD_TIME=${new Date().toISOString().replace(/\.\d{3}Z$/, "Z")}`,
        "-t", imageV2,
        ROOT,
      ], { stdio: "inherit" });
      record("演练第二版本镜像构建", true, imageV2);
    }

    // 4. 在 lk-v114-verify 启动路线 C（linux/docker-compose.yml）
    const linuxCompose = path.join(BUNDLE_DIR, "linux", "docker-compose.yml");
    const envPath = path.join(WORK_DIR, ".env");
    writeTempEnv(envPath, {
      webHost: "www.alpha.example",
      appHost: "app.alpha.example",
      adminHost: "admin.alpha.example",
      shortHost: "s.alpha.example",
      fileHost: "f.alpha.example",
      image: imageV1,
      port: GATEWAY_PORT,
      ...secrets,
    });

    const dc = (dcArgs, opts = {}) =>
      run(
        "docker",
        ["compose", "-p", PROJECT, "--env-file", envPath, "-f", linuxCompose, ...dcArgs],
        { ...opts, env: { ...(opts.env || {}), ENV_FILE: envPath } },
      );

    dc(["up", "-d"], { stdio: "inherit" });
    await waitForHealth("s.alpha.example", "/_gw/healthz", GATEWAY_PORT);
    record("路线 C 启动与网关健康探针", true);

    // 5. 验证 db-init 幂等（重复执行 init 仅成功不重置数据）
    const initAgain = dc(["run", "--rm", "init"], { check: false });
    record("init db-init 二次幂等执行", initAgain.status === 0);

    // 5b. 验证 admin init 首位管理员创建与二次拒绝（运行时生成随机密码，不打印明文）
    const adminPass = "Lk!" + crypto.randomBytes(12).toString("hex");
    const adminEmail = "ops-verify@alpha.example";
    const adminInit1 = run("docker", [
      "compose", "-p", PROJECT, "--env-file", envPath, "-f", linuxCompose,
      "exec", "-T", "core-api", "/app/bin/linketic-cli",
      "admin", "init", "--email", adminEmail, "--display-name", "验收超管", "--password-stdin",
    ], { check: false, input: adminPass + "\n" });
    const adminInit2 = run("docker", [
      "compose", "-p", PROJECT, "--env-file", envPath, "-f", linuxCompose,
      "exec", "-T", "core-api", "/app/bin/linketic-cli",
      "admin", "init", "--email", "ops-verify2@alpha.example", "--display-name", "二次超管", "--password-stdin",
    ], { check: false, input: adminPass + "\n" });
    record(
      "admin init 首位超管创建且二次拒绝",
      adminInit1.status === 0 && adminInit2.status !== 0 && !adminInit1.stdout.includes(adminPass),
      `first=${adminInit1.status} second=${adminInit2.status}`,
    );

    // 5c. 校验内置 MinIO 私有桶策略（匿名 HTTP GET 返回 403，不开启公开读，且不向宿主机暴露端口）
    const minioHttp = dc(["exec", "-T", "core-api", "curl", "-sS", "-o", "/dev/null", "-w", "%{http_code}", "http://minio:9000/linketic-verify-private/"], { check: false });
    record("内置 MinIO 私有桶未开启公开读（匿名返回 403）", minioHttp.status === 0 && minioHttp.stdout.trim() === "403", `http=${minioHttp.stdout.trim()}`);

    // 6. 验证路由隔离（零 basic_auth、零 /_mailpit/、员工与客户严格隔离）
    const wwwStaff = await httpReq({ port: GATEWAY_PORT, host: "www.alpha.example", reqPath: "/api/v1/staff/me" });
    const appStaff = await httpReq({ port: GATEWAY_PORT, host: "app.alpha.example", reqPath: "/api/v1/staff/me" });
    const adminCust = await httpReq({ port: GATEWAY_PORT, host: "admin.alpha.example", reqPath: "/api/v1/me" });
    const mailpitCheck = await httpReq({ port: GATEWAY_PORT, host: "www.alpha.example", reqPath: "/_mailpit/" });
    const metaResp = await httpReq({ port: GATEWAY_PORT, host: "app.alpha.example", reqPath: "/api/v1/meta" });
    const rcResp = await httpReq({ port: GATEWAY_PORT, host: "app.alpha.example", reqPath: "/runtime-config.js" });

    record(
      "员工/客户路由隔离 + 封禁 /_mailpit/",
      wwwStaff.status === 404 && appStaff.status === 404 && adminCust.status === 404 && mailpitCheck.status === 404,
      `wwwStaff=${wwwStaff.status} appStaff=${appStaff.status} adminCust=${adminCust.status} mailpit=${mailpitCheck.status}`,
    );
    record(
      "/api/v1/meta 暴露 deploy_mode=docker 与正确版本",
      metaResp.status === 200 && metaResp.text.includes('"docker"') && metaResp.text.includes(VERSION),
      `status=${metaResp.status}`,
    );
    record(
      "首套域名 runtime-config.js 零 localhost/.test 残留",
      rcResp.status === 200 && rcResp.text.includes("www.alpha.example") && !rcResp.text.includes("localhost") && !rcResp.text.includes(".test"),
    );

    // 6b. 核心功能闭环：员工登录、系统升级页返回 deploy_mode=docker 且拒绝在线执行、用户注册/登录/建空间/短链 302 与暂停/导出/统计/任务
    const parseCookies = (setCookies, jar) => {
      for (const line of setCookies || []) {
        const pair = line.split(";")[0];
        const eq = pair.indexOf("=");
        if (eq > 0) jar[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
      }
    };
    const cookieHeader = (jar) =>
      Object.entries(jar)
        .map(([k, v]) => `${k}=${v}`)
        .join("; ");

    // 隔离测试库临时关闭人机验证以便自动化接口冒烟（生产与发布镜像默认仍保持启用 builtin）
    dc([
      "exec", "-T", "postgres", "psql", "-U", "linketic_v", "-d", "linketic_verify", "-v", "ON_ERROR_STOP=1", "-c",
      "UPDATE captcha_settings SET active_provider = 'none', enable_login = false, enable_register = false, enable_forgot_password = false, enable_staff_login = false WHERE id = 1;",
    ]);
    // 稍候让内存缓存失效（如无缓存立即生效）
    dc(["exec", "-T", "postgres", "psql", "-U", "linketic_v", "-d", "linketic_verify", "-Atc", "SELECT active_provider FROM captcha_settings WHERE id=1;"]);

    // 员工登录（先访问免 CSRF 的 /staff/auth/bootstrap 获取 CSRF Cookie）
    const staffJar = {};
    const staffBoot = await httpReq({
      port: GATEWAY_PORT,
      host: "admin.alpha.example",
      reqPath: "/staff/auth/bootstrap",
    });
    parseCookies(staffBoot.headers["set-cookie"], staffJar);
    const getStaffCsrf = () =>
      staffJar["__Host-lk-staff-csrf"] ||
      staffJar.lk_dev_staff_csrf ||
      staffJar.lk_staff_csrf ||
      staffJar["__Host-lk_staff_csrf"] ||
      Object.entries(staffJar).find(([k]) => k.toLowerCase().includes("csrf"))?.[1] ||
      "";
    const staffLogin = await httpReq({
      port: GATEWAY_PORT,
      host: "admin.alpha.example",
      method: "POST",
      reqPath: "/staff/auth/login",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://admin.alpha.example",
        Cookie: cookieHeader(staffJar),
        "X-CSRF-Token": getStaffCsrf(),
      },
      body: JSON.stringify({ email: adminEmail, password: adminPass }),
    });
    parseCookies(staffLogin.headers["set-cookie"], staffJar);
    const staffCsrf = getStaffCsrf();
    const staffUpgrade = await httpReq({
      port: GATEWAY_PORT,
      host: "admin.alpha.example",
      reqPath: "/api/v1/staff/system/upgrade",
      headers: { Cookie: cookieHeader(staffJar), "X-CSRF-Token": staffCsrf },
    });
    const staffExec = await httpReq({
      port: GATEWAY_PORT,
      host: "admin.alpha.example",
      method: "POST",
      reqPath: "/api/v1/staff/system/upgrade/execute",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://admin.alpha.example",
        Cookie: cookieHeader(staffJar),
        "X-CSRF-Token": staffCsrf,
      },
      body: JSON.stringify({ source: "online", dry_run: false, to_version: "9.9.9" }),
    });
    record(
      "员工登录成功且 Docker 模式拒绝在线执行升级助手",
      staffLogin.status === 200 && staffUpgrade.status === 200 && staffUpgrade.text.includes('"docker"') && staffExec.status === 409,
      `login=${staffLogin.status} upgrade=${staffUpgrade.status} exec=${staffExec.status}${staffLogin.status !== 200 ? " body=" + staffLogin.text.slice(0, 120) : ""}`,
    );

    // 客户注册、建空间、建短链、302 跳转、暂停、导出策略查询、统计与任务检查
    const custJar = {};
    const custEmail = `cust-${crypto.randomBytes(4).toString("hex")}@alpha.example`;
    const custPass = "Cu!" + crypto.randomBytes(12).toString("hex");
    const custBoot = await httpReq({ port: GATEWAY_PORT, host: "app.alpha.example", reqPath: "/api/v1/auth/bootstrap" });
    parseCookies(custBoot.headers["set-cookie"], custJar);
    const getCustCsrf = () =>
      custJar["__Host-lk-csrf"] ||
      custJar.lk_dev_csrf ||
      custJar.lk_csrf ||
      custJar["__Host-lk_csrf"] ||
      Object.entries(custJar).find(([k]) => k.toLowerCase().includes("csrf"))?.[1] ||
      "";
    // 隔离测试库从 legal_versions 读取最新条款/隐私 ID（实际列名为 document / effective_at）
    const legalRow = dc([
      "exec", "-T", "postgres", "psql", "-U", "linketic_v", "-d", "linketic_verify", "-Atc",
      "SELECT COALESCE((SELECT id::text FROM legal_versions WHERE document='terms' ORDER BY effective_at DESC LIMIT 1),'') || '|' || COALESCE((SELECT id::text FROM legal_versions WHERE document='privacy' ORDER BY effective_at DESC LIMIT 1),'');",
    ], { check: false }).stdout.trim().split("|");
    const termsId = legalRow[0] || "";
    const privacyId = legalRow[1] || "";
    const regBody = {
      email: custEmail,
      password: custPass,
      confirm_password: custPass,
      ...(termsId && privacyId ? { legal: { terms_id: termsId, privacy_id: privacyId, accept_terms: true, marketing: false } } : {}),
    };
    const custReg = await httpReq({
      port: GATEWAY_PORT,
      host: "app.alpha.example",
      method: "POST",
      reqPath: "/api/v1/auth/register",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://app.alpha.example",
        Cookie: cookieHeader(custJar),
        "X-CSRF-Token": getCustCsrf(),
        "Idempotency-Key": crypto.randomUUID(),
      },
      body: JSON.stringify(regBody),
    });
    parseCookies(custReg.headers["set-cookie"], custJar);
    // 隔离测试库直接标记邮箱已验证并激活账户（未启用 Mailpit）
    dc([
      "exec", "-T", "postgres", "psql", "-U", "linketic_v", "-d", "linketic_verify", "-c",
      `UPDATE user_emails SET verified_at = now(), is_primary = true WHERE email_key = lower('${custEmail}'); UPDATE users SET state = 'active' WHERE id IN (SELECT user_id FROM user_emails WHERE email_key = lower('${custEmail}'));`,
    ]);
    const custLogin = await httpReq({
      port: GATEWAY_PORT,
      host: "app.alpha.example",
      method: "POST",
      reqPath: "/api/v1/auth/login",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://app.alpha.example",
        Cookie: cookieHeader(custJar),
        "X-CSRF-Token": getCustCsrf(),
      },
      body: JSON.stringify({ email: custEmail, password: custPass }),
    });
    parseCookies(custLogin.headers["set-cookie"], custJar);
    const custCsrf = getCustCsrf();
    const custHeaders = (extra = {}) => ({
      "Content-Type": "application/json",
      Origin: "http://app.alpha.example",
      Cookie: cookieHeader(custJar),
      "X-CSRF-Token": custCsrf,
      ...extra,
    });

    const wsRes = await httpReq({
      port: GATEWAY_PORT,
      host: "app.alpha.example",
      method: "POST",
      reqPath: "/api/v1/workspaces",
      headers: custHeaders({ "Idempotency-Key": crypto.randomUUID() }),
      body: JSON.stringify({ name: "Docker验收空间", slug: "dk-" + crypto.randomBytes(3).toString("hex") }),
    });
    let wid = "";
    try {
      wid = JSON.parse(wsRes.text).id || "";
    } catch {
      wid = "";
    }
    const domRes = wid
      ? await httpReq({
          port: GATEWAY_PORT,
          host: "app.alpha.example",
          reqPath: `/api/v1/workspaces/${wid}/domains`,
          headers: custHeaders(),
        })
      : { status: 0, text: "" };
    let domainId = "";
    try {
      const domJson = JSON.parse(domRes.text);
      const list = domJson.items || [];
      const shortDom = list.find((d) => d.hostname === "s.alpha.example" || d.purpose === "link" || d.purpose === "short") || list.find((d) => d.purpose !== "file" && d.purpose !== "bio");
      domainId = (shortDom && shortDom.id) || "";
    } catch {
      domainId = "";
    }
    const slug = "dk" + crypto.randomBytes(3).toString("hex");
    const linkRes = wid && domainId
      ? await httpReq({
          port: GATEWAY_PORT,
          host: "app.alpha.example",
          method: "POST",
          reqPath: `/api/v1/workspaces/${wid}/resources`,
          headers: custHeaders({ "Idempotency-Key": crypto.randomUUID() }),
          body: JSON.stringify({
            resource_type: "url",
            domain_id: domainId,
            title: "Docker验收短链",
            slug,
            target_url: "https://example.org/docker-ok",
          }),
        })
      : { status: 0, text: "" };
    let rid = "";
    try {
      const linkJson = JSON.parse(linkRes.text);
      rid = linkJson.id || (linkJson.resource && linkJson.resource.id) || "";
    } catch {
      rid = "";
    }
    // 轮询等待 worker 审核变为 active 且边缘 302 生效（最多 10s）
    let redirRes = { status: 0, headers: {} };
    if (rid) {
      for (let i = 0; i < 20; i++) {
        redirRes = await httpReq({ port: GATEWAY_PORT, host: "s.alpha.example", reqPath: `/${slug}` });
        if (redirRes.status === 302 || redirRes.status === 301 || redirRes.status === 307) break;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    // 获取资源详情 ETag 后携带 If-Match 暂停短链
    let etag = "";
    if (wid && rid) {
      const detRes = await httpReq({
        port: GATEWAY_PORT,
        host: "app.alpha.example",
        reqPath: `/api/v1/workspaces/${wid}/resources/${rid}`,
        headers: custHeaders(),
      });
      etag = detRes.headers?.etag || "";
    }
    // 暂停短链并校验不再 302
    const pauseRes = wid && rid
      ? await httpReq({
          port: GATEWAY_PORT,
          host: "app.alpha.example",
          method: "PATCH",
          reqPath: `/api/v1/workspaces/${wid}/resources/${rid}`,
          headers: custHeaders({
            "Idempotency-Key": crypto.randomUUID(),
            ...(etag ? { "If-Match": etag } : {}),
          }),
          body: JSON.stringify({ status: "paused" }),
        })
      : { status: 0, text: "" };
    let pausedRes = { status: 0 };
    if (slug) {
      for (let i = 0; i < 10; i++) {
        pausedRes = await httpReq({ port: GATEWAY_PORT, host: "s.alpha.example", reqPath: `/${slug}` });
        if (pausedRes.status === 410 || pausedRes.status === 404 || pausedRes.status === 403 || pausedRes.status === 423) break;
        await new Promise((r) => setTimeout(r, 300));
      }
    }
    // 导出策略与统计摘要
    const expList = await httpReq({
      port: GATEWAY_PORT,
      host: "app.alpha.example",
      reqPath: "/api/v1/me/privacy/exports",
      headers: custHeaders(),
    });
    const anaRes = wid
      ? await httpReq({
          port: GATEWAY_PORT,
          host: "app.alpha.example",
          method: "POST",
          reqPath: `/api/v1/workspaces/${wid}/analytics/summary`,
          headers: custHeaders({ "Idempotency-Key": crypto.randomUUID() }),
          body: JSON.stringify({
            from: new Date(Date.now() - 86400_000).toISOString(),
            to: new Date(Date.now() + 3600_000).toISOString(),
            group_by: "timeseries",
          }),
        })
      : { status: 0, text: "" };
    const redirOk = redirRes.status === 302 || redirRes.status === 301 || redirRes.status === 307;
    const pausedOk = pausedRes.status === 410 || pausedRes.status === 404 || pausedRes.status === 403 || pausedRes.status === 423;
    record(
      "客户注册/登录/建空间/短链跳转与暂停/导出策略/统计闭环",
      custLogin.status === 200 && wsRes.status === 201 && linkRes.status === 201 && redirOk && pauseRes.status === 200 && pausedOk && expList.status === 200 && (anaRes.status === 200 || anaRes.status === 503),
      `login=${custLogin.status} ws=${wsRes.status} dom=${domRes.status} link=${linkRes.status} redir=${redirRes.status} pause=${pauseRes.status} pausedEdge=${pausedRes.status} exports=${expList.status} analytics=${anaRes.status}${linkRes.status !== 201 ? " linkBody=" + linkRes.text.slice(0, 320) : ""}${domRes.status === 200 && linkRes.status !== 201 ? " domBody=" + domRes.text.slice(0, 220) : ""}${anaRes.status !== 200 && anaRes.status !== 503 ? " anaBody=" + anaRes.text.slice(0, 220) : ""}`,
    );

    // 7. 验证两套域名切换（刷新网关后无旧站残留）
    writeTempEnv(envPath, {
      webHost: "www.beta.example",
      appHost: "app.beta.example",
      adminHost: "admin.beta.example",
      shortHost: "s.beta.example",
      fileHost: "f.beta.example",
      image: imageV1,
      port: GATEWAY_PORT,
      ...secrets,
    });
    dc(["up", "-d", "--force-recreate", "--no-deps", "gateway"], { stdio: "inherit" });
    await waitForHealth("s.beta.example", "/_gw/healthz", GATEWAY_PORT);
    const rcBeta = await httpReq({ port: GATEWAY_PORT, host: "app.beta.example", reqPath: "/runtime-config.js" });
    record(
      "第二套域名切换零旧站残留",
      rcBeta.status === 200 && rcBeta.text.includes("www.beta.example") && !rcBeta.text.includes("alpha.example") && !rcBeta.text.includes("localhost"),
    );

    // 8. 验证两版本镜像升级与回滚（保留卷数据）
    writeTempEnv(envPath, {
      webHost: "www.beta.example",
      appHost: "app.beta.example",
      adminHost: "admin.beta.example",
      shortHost: "s.beta.example",
      fileHost: "f.beta.example",
      image: imageV2,
      port: GATEWAY_PORT,
      ...secrets,
    });
    dc(["up", "-d", "--no-deps", "core-api", "edge-router", "worker", "analytics-worker", "gateway"], { stdio: "inherit" });
    await waitForHealth("s.beta.example", "/_gw/healthz", GATEWAY_PORT);
    const verUp = dc(["exec", "-T", "core-api", "/app/bin/linketic-cli", "version"]);
    record("两版本测试镜像升级成功", verUp.stdout.includes(verV2));

    // 回滚回 v1
    writeTempEnv(envPath, {
      webHost: "www.beta.example",
      appHost: "app.beta.example",
      adminHost: "admin.beta.example",
      shortHost: "s.beta.example",
      fileHost: "f.beta.example",
      image: imageV1,
      port: GATEWAY_PORT,
      ...secrets,
    });
    dc(["up", "-d", "--no-deps", "core-api", "edge-router", "worker", "analytics-worker", "gateway"], { stdio: "inherit" });
    await waitForHealth("s.beta.example", "/_gw/healthz", GATEWAY_PORT);
    const verRb = dc(["exec", "-T", "core-api", "/app/bin/linketic-cli", "version"]);
    record("两版本测试镜像回滚成功", verRb.stdout.includes(VERSION) && !verRb.stdout.includes(verV2));

    // 8b. 验证重启保数据（整套服务重启后管理员与工作空间记录依然存在）
    dc(["restart", "core-api", "edge-router", "worker", "analytics-worker", "gateway"], { stdio: "inherit" });
    await waitForHealth("s.beta.example", "/_gw/healthz", GATEWAY_PORT);
    const superCntAfter = dc(["exec", "-T", "postgres", "psql", "-U", "linketic_v", "-d", "linketic_verify", "-tAc", "SELECT count(*) FROM staff WHERE role='super_admin';"]);
    record("重启后超级管理员与数据保持完整", parseInt(superCntAfter.stdout.trim(), 10) === 1, `super_admin_count=${superCntAfter.stdout.trim()}`);

    // 9. 验证备份与异库恢复（在同一 postgres 容器内建新库 linketic_restore_test 验证 pg_dump -> pg_restore）
    const dumpPath = path.join(WORK_DIR, "verify.dump");
    const dumpRes = spawnSync(
      "docker",
      ["compose", "-p", PROJECT, "--env-file", envPath, "-f", linuxCompose, "exec", "-T", "postgres", "pg_dump", "-U", "linketic_v", "-d", "linketic_verify", "-Fc"],
      { maxBuffer: 64 * 1024 * 1024 },
    );
    fs.writeFileSync(dumpPath, dumpRes.stdout);
    dc(["exec", "-T", "postgres", "createdb", "-U", "linketic_v", "linketic_restore_test"]);
    const restoreRes = spawnSync(
      "docker",
      ["compose", "-p", PROJECT, "--env-file", envPath, "-f", linuxCompose, "exec", "-T", "postgres", "pg_restore", "-U", "linketic_v", "-d", "linketic_restore_test", "--no-owner", "--no-privileges"],
      { input: fs.readFileSync(dumpPath), encoding: "utf8" },
    );
    const tblCount = dc(["exec", "-T", "postgres", "psql", "-U", "linketic_v", "-d", "linketic_restore_test", "-tAc", "SELECT count(*) FROM information_schema.tables WHERE table_schema='public';"]);
    record("备份与异库恢复验证", dumpRes.status === 0 && restoreRes.status === 0 && parseInt(tblCount.stdout.trim(), 10) >= 60, `tables=${tblCount.stdout.trim()}`);

    // 9b. 故障诊断：DB 不可达超时（不回显 DSN 密码）与强制构建参数缺失检查
    const fakeSecretPass = "SENTINEL_DB_PASS_" + crypto.randomBytes(6).toString("hex");
    const dbFailRes = run("docker", [
      "run", "--rm",
      "-e", `POSTGRES_DSN=postgres://baduser:${fakeSecretPass}@127.0.0.1:59999/bad_db?sslmode=disable`,
      "-e", "DB_WAIT_TIMEOUT_SECONDS=4",
      imageV1, "init",
    ], { check: false });
    const dbFailOut = (dbFailRes.stdout || "") + "\n" + (dbFailRes.stderr || "");
    record(
      "故障诊断：DB 未就绪明确报错且不泄露 DSN 密码",
      dbFailRes.status !== 0 && dbFailOut.includes("超时") && !dbFailOut.includes(fakeSecretPass),
      `exit=${dbFailRes.status}`,
    );

    // 端口冲突诊断（利用已占用的 GATEWAY_PORT 验证明确失败提示）
    const portConflictRes = run("docker", [
      "run", "--rm",
      "-p", `127.0.0.1:${GATEWAY_PORT}:8080`,
      imageV1, "cli", "version",
    ], { check: false });
    const pcOut = (portConflictRes.stderr || "") + "\n" + (portConflictRes.stdout || "");
    record(
      "故障诊断：宿主机端口占用明确失败提示",
      portConflictRes.status !== 0 && /port is already allocated|address already in use/i.test(pcOut),
      `exit=${portConflictRes.status}`,
    );

    // 9c. Dockerfile 强制 ARG VERSION / GIT_COMMIT / BUILD_TIME 非空校验 + 生产 fail-closed 拒启检查
    const prodGuardRes = run("docker", [
      "run", "--rm",
      "-e", "APP_ENV=production",
      "-e", "MAIL_MODE=mailpit",
      "-e", "AUTH_MODE=local_fixture",
      "-e", "COOKIE_SECURE=false",
      imageV1, "core-api",
    ], { check: false });
    record("生产环境门禁：拒绝 mailpit/local_fixture/insecure cookie 启动", prodGuardRes.status !== 0, `exit=${prodGuardRes.status}`);

    const badBuildRes = run("docker", [
      "build",
      "--platform", "linux/amd64",
      "-f", path.join(ROOT, "ops", "docker", "Dockerfile"),
      "--build-arg", "VERSION=",
      "--build-arg", "GIT_COMMIT=",
      "--build-arg", "BUILD_TIME=",
      "-t", "linketic/linketic:should-fail",
      ROOT,
    ], { check: false });
    record("Dockerfile 缺失 VERSION/GIT_COMMIT/BUILD_TIME 强制失败", badBuildRes.status !== 0, `exit=${badBuildRes.status}`);

    // 10. 确认原有开发容器完好无损
    verifyExistingUntouched(beforeContainers);
    record("原有 linketic-* / openforum-* 容器零影响", true, `${beforeContainers.length} 个原有容器保持运行`);
  } catch (err) {
    hadError = true;
    record("执行中断", false, err.message);
  } finally {
    if (!hadError || !KEEP_ON_FAIL) {
      cleanupProject();
    }
    const passed = results.filter((r) => r.ok).length;
    const failed = results.filter((r) => !r.ok).length;
    console.log(`\n汇总：PASS=${passed}, FAIL=${failed}`);
    if (failed > 0) process.exit(1);
  }
}

main();
