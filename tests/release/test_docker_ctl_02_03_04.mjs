#!/usr/bin/env node
/**
 * Linketic v1.2.2 复查与修复验收单 02 / 03 / 04 自动化测试
 *
 * 覆盖范围：
 * - 02: Caddyfile.tls.tmpl 探针 + docker-compose.gateway.yml healthcheck + Caddy validate + wait_stack_ready()
 * - 03: resolve_effective_db_target() + cmd_backup() + cmd_restore() + 双隔离临时 PostgreSQL 容器实测
 * - 04: wait_init_ok() 5 场景 × (linux / bt / 1panel) 三套派生脚本
 *
 * 安全红线：
 * - 严禁触碰任何已有容器、卷或网络
 * - 临时容器仅接入随机命名隔离网络并在 finally 中强制清理
 * - 所有测试密码均随机生成，并全程断言输出与 meta.json 零密码泄漏
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..", "..");
const CTL_PATH = path.join(ROOT, "ops", "docker", "base", "docker-ctl.sh");
const GW_COMPOSE_PATH = path.join(ROOT, "ops", "docker", "base", "docker-compose.gateway.yml");
const CADDY_TLS_PATH = path.join(ROOT, "ops", "docker", "gateway", "Caddyfile.tls.tmpl");

const APP_IMAGE = process.env.LINKETIC_TEST_IMAGE || "linketic/linketic:1.2.2";
const PG_IMAGE = "postgres:16-alpine";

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

/**
 * 剥离 docker-ctl.sh 末尾 CLI 分发块，便于直接 source 测试内部函数（零生产侵入）
 */
function buildSourceableCtl(ctlContent) {
  const marker = 'ACTION="${1:-help}"';
  const idx = ctlContent.indexOf(marker);
  if (idx < 0) throw new Error("未找到 docker-ctl.sh 的 ACTION 分发锚点");
  return ctlContent.slice(0, idx);
}

function runBash(script, env = {}, timeoutMs = 60000) {
  const res = spawnSync(BASH, ["-c", script], {
    encoding: "utf8",
    timeout: timeoutMs,
    env: { ...process.env, ...env },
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

function runBashAsync(script, env = {}, timeoutMs = 60000) {
  return new Promise((resolve) => {
    const child = spawn(BASH, ["-c", script], {
      env: { ...process.env, ...env },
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

function makeMockDockerBin(tmpDir, scriptBody) {
  const binDir = path.join(tmpDir, "mock-bin");
  fs.mkdirSync(binDir, { recursive: true });
  const dockerPath = path.join(binDir, "docker");
  writeLF(dockerPath, `#!/usr/bin/env bash\n${scriptBody}\n`);
  try {
    fs.chmodSync(dockerPath, 0o755);
  } catch {
    // Windows 下忽略 chmod
  }
  return binDir;
}

function listenServer(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve(server.address().port);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server) return resolve();
    server.close(() => resolve());
  });
}

function generateSelfSignedCert(tmpDir, host) {
  const dir = path.join(tmpDir, "tls");
  fs.mkdirSync(dir, { recursive: true });
  const caKey = path.join(dir, "ca.key");
  const caCrt = path.join(dir, "ca.crt");
  const srvKey = path.join(dir, "srv.key");
  const srvCsr = path.join(dir, "srv.csr");
  const srvCrt = path.join(dir, "srv.crt");
  const extFile = path.join(dir, "ext.cnf");

  writeLF(
    extFile,
    [
      "basicConstraints=CA:FALSE",
      "keyUsage=digitalSignature,keyEncipherment",
      "extendedKeyUsage=serverAuth",
      `subjectAltName=DNS:${host}`,
    ].join("\n") + "\n",
  );

  // 使用 Windows 正斜杠路径传给 mingw64 openssl（避免 MSYS_NO_PATHCONV 下 /c/... 不可识别）
  const d = path.resolve(dir).replace(/\\/g, "/");
  const res = runBash(
    [
      "set -euo pipefail",
      "export MSYS_NO_PATHCONV=1",
      `openssl genrsa -out "${d}/ca.key" 2048`,
      `openssl req -x509 -new -nodes -key "${d}/ca.key" -sha256 -days 2 -subj "/CN=LinketicTestCA" -out "${d}/ca.crt"`,
      `openssl genrsa -out "${d}/srv.key" 2048`,
      `openssl req -new -key "${d}/srv.key" -subj "/CN=${host}" -out "${d}/srv.csr"`,
      `openssl x509 -req -in "${d}/srv.csr" -CA "${d}/ca.crt" -CAkey "${d}/ca.key" -CAcreateserial -out "${d}/srv.crt" -days 2 -sha256 -extfile "${d}/ext.cnf"`,
    ].join(" && "),
  );
  if (res.status !== 0) {
    throw new Error(`生成测试 TLS 证书失败: ${res.combined}`);
  }
  return { caKey, caCrt, srvKey, srvCsr, srvCrt };
}

function renderTlsCaddyfile(tmpl) {
  return tmpl
    .replaceAll("__WEB_HOST__", "www.example.com")
    .replaceAll("__APP_HOST__", "app.example.com")
    .replaceAll("__ADMIN_HOST__", "admin.example.com")
    .replaceAll("__SHORT_HOST__", "s.example.com")
    .replaceAll("__FILE_HOST__", "f.example.com")
    .replaceAll("__CORE_UPSTREAM__", "core-api:18080")
    .replaceAll("__STAFF_UPSTREAM__", "core-api:18082")
    .replaceAll("__EDGE_UPSTREAM__", "edge-router:18081")
    .replaceAll("__HTTP_PORT__", "8080")
    .replaceAll("__HTTPS_PORT__", "8443")
    .replaceAll("__STATIC_DIR__", "/var/lib/linketic/static")
    .replaceAll("__ACME_EMAIL__", "ops@example.com");
}

function hasDockerImage(img) {
  const res = spawnSync("docker", ["image", "inspect", img], { stdio: "ignore" });
  return res.status === 0;
}

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`[PASS] ${name}`);
  } catch (err) {
    results.push({ name, ok: false, error: err?.message || String(err) });
    console.error(`[FAIL] ${name}`);
    console.error(`       ${err?.message || String(err)}`);
  }
}

async function runTests() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lk-test-020304-"));
  const randSuffix = crypto.randomBytes(4).toString("hex");
  const secretBuiltIn = `LK_SEC_BUILTIN_${crypto.randomBytes(12).toString("hex")}`;
  const secretExt = `LK_SEC_EXT_${crypto.randomBytes(12).toString("hex")}`;
  const secretMig = `LK_SEC_MIG_${crypto.randomBytes(12).toString("hex")}`;
  const allSecrets = [secretBuiltIn, secretExt, secretMig];

  function assertNoSecretLeak(text, label) {
    for (const s of allSecrets) {
      assert.ok(!text.includes(s), `${label} 泄漏了敏感密码哨兵！`);
    }
  }

  let pgNet = "";
  let pgBuiltinName = "";
  let pgExtName = "";

  try {
    // ======================== 00. 纯 LF 检查 ========================
    await test("00. 目标脚本与模板均为纯 LF", () => {
      for (const f of [CTL_PATH, GW_COMPOSE_PATH, CADDY_TLS_PATH]) {
        const s = fs.readFileSync(f, "utf8");
        assert.equal(s.includes("\r\n"), false, `${f} 包含 CRLF`);
      }
    });

    // ======================== 02. 网关就绪探针 ========================
    await test("02a. Caddyfile.tls.tmpl 含 127.0.0.1 探针块与 __APP_HOST__ /_gw/healthz", () => {
      const tmpl = fs.readFileSync(CADDY_TLS_PATH, "utf8");
      assert.match(
        tmpl,
        /http:\/\/127\.0\.0\.1:__HTTP_PORT__\s*\{[\s\S]*?\/_gw\/healthz[\s\S]*?respond\s+"ok"\s+200[\s\S]*?respond\s+"[^"]*"\s+404[\s\S]*?\}/,
        "缺少 http://127.0.0.1:__HTTP_PORT__ 返回 /_gw/healthz 200 ok 其余 404 的站点块",
      );
      const appIdx = tmpl.indexOf("__APP_HOST__ {");
      assert.ok(appIdx >= 0, "未找到 __APP_HOST__ 站点块");
      const adminIdx = tmpl.indexOf("__ADMIN_HOST__ {", appIdx);
      const appBlock = tmpl.slice(appIdx, adminIdx > appIdx ? adminIdx : undefined);
      assert.match(
        appBlock,
        /handle\s+\/_gw\/healthz\s*\{\s*respond\s+"ok"\s+200\s*\}/,
        "__APP_HOST__ 下缺少 handle /_gw/healthz { respond \"ok\" 200 }",
      );
    });

    await test("02b. docker-compose.gateway.yml healthcheck 使用 curl -fsS /_gw/healthz", () => {
      const yml = fs.readFileSync(GW_COMPOSE_PATH, "utf8");
      assert.match(
        yml,
        /test:\s*\["CMD",\s*"curl",\s*"-fsS",\s*"http:\/\/127\.0\.0\.1:8080\/_gw\/healthz"\]/,
        "docker-compose.gateway.yml healthcheck 未更新为 curl -fsS http://127.0.0.1:8080/_gw/healthz",
      );
    });

    await test("02c. 用 linketic 镜像内 caddy validate 校验渲染后的 Caddyfile.tls.tmpl", () => {
      assert.ok(hasDockerImage(APP_IMAGE), `缺少镜像 ${APP_IMAGE}`);
      const rendered = renderTlsCaddyfile(fs.readFileSync(CADDY_TLS_PATH, "utf8"));
      const caddyFile = path.join(tmpRoot, "Caddyfile.tls.rendered");
      writeLF(caddyFile, rendered);
      const res = spawnSync(
        "docker",
        [
          "run",
          "--rm",
          "-i",
          "--entrypoint",
          "/usr/local/bin/caddy",
          APP_IMAGE,
          "validate",
          "--config",
          "-",
          "--adapter",
          "caddyfile",
        ],
        { input: rendered, encoding: "utf8" },
      );
      assert.equal(res.status, 0, `caddy validate 失败: ${res.stderr || res.stdout}`);
    });

    // 准备 wait_stack_ready 公共 mock docker
    const srcCtl = buildSourceableCtl(fs.readFileSync(CTL_PATH, "utf8"));
    const srcCtlFile = path.join(tmpRoot, "ctl-sourceable.sh");
    writeLF(srcCtlFile, srcCtl);

    async function runWaitStackReady({
      envFileContent,
      useGateway = "0",
      expectedVer = "1.2.2",
      timeoutSec = "3",
      port8080 = "",
      port8443 = "",
      caCertWin = "",
      extraEnv = {},
    }) {
      const caseDir = fs.mkdtempSync(path.join(tmpRoot, "w02-"));
      const envFile = path.join(caseDir, ".env");
      const execLog = path.join(caseDir, "docker-exec.log");
      writeLF(envFile, envFileContent);
      const mockBin = makeMockDockerBin(
        caseDir,
        `
if [[ "$1" == "compose" ]]; then
  shift
  while [[ "$1" == "-f" || "$1" == "--env-file" ]]; do shift 2; done
  if [[ "$1" == "ps" && "$2" == "-a" && "$3" == "-q" ]]; then
    echo "cid-$4"
    exit 0
  fi
  if [[ "$1" == "port" && "$2" == "gateway" && "$3" == "8080" ]]; then
    [[ -n "${port8080}" ]] && echo "${port8080}" && exit 0
    exit 1
  fi
  if [[ "$1" == "port" && "$2" == "gateway" && "$3" == "8443" ]]; then
    [[ -n "${port8443}" ]] && echo "${port8443}" && exit 0
    exit 1
  fi
  if [[ "$1" == "exec" ]]; then
    echo "EXEC:$*" >> "${toPosixPath(execLog)}"
    echo '{"version":"${expectedVer}"}'
    exit 0
  fi
  exit 0
fi
if [[ "$1" == "inspect" ]]; then
  echo "running|healthy"
  exit 0
fi
exit 0
`,
      );
      if (caCertWin) {
        // Windows Git Bash 的 curl 为 Schannel 构建，测试侧仅在提供自签测试 CA（无 CRL）时透传 --cacert 与 --ssl-no-revoke（生产脚本零 -k/零测试后门）
        const realCurl = runBash("command -v curl").stdout.trim();
        const curlWrapper = path.join(mockBin, "curl");
        writeLF(
          curlWrapper,
          `#!/usr/bin/env bash\nexec "${realCurl}" --cacert "${caCertWin}" --ssl-no-revoke "$@"\n`,
        );
        try {
          fs.chmodSync(curlWrapper, 0o755);
        } catch {
          // Windows 下忽略 chmod
        }
      }
      const res = await runBashAsync(
        `set -euo pipefail; export PATH="${toPosixPath(mockBin)}:$PATH"; source "${toPosixPath(srcCtlFile)}"; wait_stack_ready "${expectedVer}"`,
        {
          ENV_FILE: toPosixPath(envFile),
          USE_GATEWAY: useGateway,
          DOCKER_HEALTH_TIMEOUT_SEC: timeoutSec,
          ...extraEnv,
        },
        20000,
      );
      const execCalls = fs.existsSync(execLog) ? fs.readFileSync(execLog, "utf8") : "";
      return { ...res, execCalls };
    }

    await test("02d. wait_stack_ready 正常反代模式（HTTP 200 ok + 版本匹配，零绕过 core-api）", async () => {
      const server = http.createServer((req, res) => {
        if (req.url === "/_gw/healthz") {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("ok");
          return;
        }
        if (req.url === "/api/v1/meta" && req.headers.host?.split(":")[0] === "app.proxy.test") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ version: "1.2.2" }));
          return;
        }
        res.writeHead(404);
        res.end("not found");
      });
      const port = await listenServer(server);
      try {
        const r = await runWaitStackReady({
          envFileContent: `APP_ORIGIN=http://app.proxy.test\nGATEWAY_HTTP_PORT=${port}\n`,
          useGateway: "0",
          port8080: `127.0.0.1:${port}`,
        });
        assert.equal(r.status, 0, `预期通过，实际失败: ${r.combined}`);
        assert.equal(r.execCalls, "", "严禁绕过网关调用 dc exec core-api");
      } finally {
        await closeServer(server);
      }
    });

    await test("02e. wait_stack_ready 正常 TLS SNI 模式（USE_GATEWAY=1 + 证书可信 + 版本匹配）", async () => {
      const host = "app.tls.test";
      const certs = generateSelfSignedCert(tmpRoot, host);
      const server = https.createServer(
        { key: fs.readFileSync(certs.srvKey), cert: fs.readFileSync(certs.srvCrt) },
        (req, res) => {
          if (req.url === "/_gw/healthz") {
            res.writeHead(200, { "Content-Type": "text/plain" });
            res.end("ok");
            return;
          }
          if (req.url === "/api/v1/meta" && req.headers.host?.split(":")[0] === host) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ version: "1.2.2" }));
            return;
          }
          res.writeHead(404);
          res.end("nope");
        },
      );
      const port = await listenServer(server);
      try {
        const r = await runWaitStackReady({
          envFileContent: `APP_ORIGIN=https://${host}\nGATEWAY_HTTPS_PORT=${port}\nGATEWAY_PROBE_CONNECT_IP=127.0.0.1\n`,
          useGateway: "1",
          port8443: `0.0.0.0:${port}`,
          caCertWin: certs.caCrt.replace(/\\/g, "/"),
        });
        assert.equal(r.status, 0, `TLS SNI 探测失败: ${r.combined}`);
        assert.equal(r.execCalls, "", "严禁绕过网关调用 dc exec core-api");
      } finally {
        await closeServer(server);
      }
    });

    await test("02f. wait_stack_ready 仅凭 Compose 映射 8443（未映射 18088）自动进入 TLS 模式", async () => {
      const host = "app.autodetect.test";
      const certs = generateSelfSignedCert(tmpRoot, host);
      const server = https.createServer(
        { key: fs.readFileSync(certs.srvKey), cert: fs.readFileSync(certs.srvCrt) },
        (req, res) => {
          if (req.url === "/_gw/healthz") {
            res.writeHead(200);
            res.end("ok");
            return;
          }
          if (req.url === "/api/v1/meta") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ version: "1.2.2" }));
            return;
          }
          res.writeHead(404);
          res.end();
        },
      );
      const port = await listenServer(server);
      try {
        const r = await runWaitStackReady({
          envFileContent: `APP_ORIGIN=https://${host}\nGATEWAY_HTTP_PORT=18088\n`,
          useGateway: "0",
          port8080: "0.0.0.0:80",
          port8443: `0.0.0.0:${port}`,
          caCertWin: certs.caCrt.replace(/\\/g, "/"),
        });
        assert.equal(r.status, 0, `自动判定 TLS 模式失败: ${r.combined}`);
        assert.equal(r.execCalls, "", "严禁绕过网关调用 dc exec core-api");
      } finally {
        await closeServer(server);
      }
    });

    await test("02g. wait_stack_ready TLS 证书未就绪（不被信任的自签证书）必须失败且零回退", async () => {
      const host = "app.badcert.test";
      const certs = generateSelfSignedCert(tmpRoot, host);
      const server = https.createServer(
        { key: fs.readFileSync(certs.srvKey), cert: fs.readFileSync(certs.srvCrt) },
        (req, res) => {
          res.writeHead(200);
          res.end(req.url === "/_gw/healthz" ? "ok" : JSON.stringify({ version: "1.2.2" }));
        },
      );
      const port = await listenServer(server);
      try {
        const r = await runWaitStackReady({
          envFileContent: `APP_ORIGIN=https://${host}\nGATEWAY_HTTPS_PORT=${port}\n`,
          useGateway: "1",
          port8443: `0.0.0.0:${port}`,
          timeoutSec: "2",
        });
        assert.notEqual(r.status, 0, "证书未就绪必须返回非零");
        assert.match(r.combined, /TLS 网关探针失败/);
        assert.equal(r.execCalls, "", "严禁绕过网关调用 dc exec core-api");
      } finally {
        await closeServer(server);
      }
    });

    await test("02h. wait_stack_ready /_gw/healthz 返回 HTTP 500 或错误正文必须失败", async () => {
      const server500 = http.createServer((req, res) => {
        if (req.url === "/_gw/healthz") {
          res.writeHead(500);
          res.end("ok");
          return;
        }
        res.writeHead(200);
        res.end(JSON.stringify({ version: "1.2.2" }));
      });
      const port500 = await listenServer(server500);
      const serverBadBody = http.createServer((req, res) => {
        if (req.url === "/_gw/healthz") {
          res.writeHead(200);
          res.end("healthy-but-not-ok");
          return;
        }
        res.writeHead(200);
        res.end(JSON.stringify({ version: "1.2.2" }));
      });
      const portBad = await listenServer(serverBadBody);
      try {
        const r1 = await runWaitStackReady({
          envFileContent: `APP_ORIGIN=http://app.e500.test\nGATEWAY_HTTP_PORT=${port500}\n`,
          useGateway: "0",
          port8080: `127.0.0.1:${port500}`,
          timeoutSec: "2",
        });
        assert.notEqual(r1.status, 0, "HTTP 500 必须失败");
        assert.match(r1.combined, /500/);
        assert.equal(r1.execCalls, "", "严禁绕过网关");

        const r2 = await runWaitStackReady({
          envFileContent: `APP_ORIGIN=http://app.badbody.test\nGATEWAY_HTTP_PORT=${portBad}\n`,
          useGateway: "0",
          port8080: `127.0.0.1:${portBad}`,
          timeoutSec: "2",
        });
        assert.notEqual(r2.status, 0, "正文非精确 ok 必须失败");
        assert.match(r2.combined, /正文非精确 ok/);
        assert.equal(r2.execCalls, "", "严禁绕过网关");
      } finally {
        await closeServer(server500);
        await closeServer(serverBadBody);
      }
    });

    await test("02i. wait_stack_ready /api/v1/meta 版本不符必须失败且零绕过", async () => {
      const server = http.createServer((req, res) => {
        if (req.url === "/_gw/healthz") {
          res.writeHead(200);
          res.end("ok");
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ version: "1.2.1" }));
      });
      const port = await listenServer(server);
      try {
        const r = await runWaitStackReady({
          envFileContent: `APP_ORIGIN=http://app.ver.test\nGATEWAY_HTTP_PORT=${port}\n`,
          useGateway: "0",
          port8080: `127.0.0.1:${port}`,
          expectedVer: "1.2.2",
          timeoutSec: "2",
        });
        assert.notEqual(r.status, 0, "版本不符必须失败");
        assert.match(r.combined, /版本不匹配/);
        assert.equal(r.execCalls, "", "严禁绕过网关调用 dc exec core-api");
      } finally {
        await closeServer(server);
      }
    });

    await test("02j. wait_stack_ready 18088 被无关应用占用时不得误判通过或绕过网关", async () => {
      const rogue = http.createServer((req, res) => {
        if (req.url === "/_gw/healthz") {
          res.writeHead(200);
          res.end("ok");
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ version: "1.2.2" }));
      });
      const roguePort = await listenServer(rogue);
      const deadPort = await (async () => {
        const s = http.createServer();
        const p = await listenServer(s);
        await closeServer(s);
        return p;
      })();
      try {
        // TLS 模式下 18088（roguePort）返回虚假 200 ok，但真实 8443（deadPort）不可用
        const r1 = await runWaitStackReady({
          envFileContent: `APP_ORIGIN=https://app.rogue.test\nGATEWAY_HTTP_PORT=${roguePort}\nGATEWAY_HTTPS_PORT=${deadPort}\n`,
          useGateway: "1",
          port8080: `127.0.0.1:${roguePort}`,
          port8443: `0.0.0.0:${deadPort}`,
          timeoutSec: "2",
        });
        assert.notEqual(r1.status, 0, "TLS 模式严禁回退 HTTP 18088");
        assert.equal(r1.execCalls, "", "严禁绕过网关调用 dc exec core-api");

        // 反代模式下 dc port 返回实际 gateway 端口（deadPort），不得回退去问无关 18088（roguePort）
        const r2 = await runWaitStackReady({
          envFileContent: `APP_ORIGIN=http://app.rogue2.test\nGATEWAY_HTTP_PORT=${roguePort}\n`,
          useGateway: "0",
          port8080: `127.0.0.1:${deadPort}`,
          timeoutSec: "2",
        });
        assert.notEqual(r2.status, 0, "反代模式必须使用 dc port gateway 8080，不得回退无关端口");
        assert.equal(r2.execCalls, "", "严禁绕过网关调用 dc exec core-api");
      } finally {
        await closeServer(rogue);
      }
    });

    // ======================== 03. 数据库目标解析、备份与恢复校验 ========================
    await test("03a. resolve_effective_db_target 冲突/库名不一致/容器未运行/外部覆盖内置", () => {
      const caseDir = path.join(tmpRoot, "r03-unit");
      fs.mkdirSync(caseDir, { recursive: true });
      const runTarget = (envText, runningBuiltin) => {
        const ef = path.join(caseDir, `.env-${crypto.randomBytes(3).toString("hex")}`);
        writeLF(ef, envText);
        const mockBin = makeMockDockerBin(
          path.join(caseDir, crypto.randomBytes(3).toString("hex")),
          `
if [[ "$1" == "compose" ]]; then
  shift
  while [[ "$1" == "-f" || "$1" == "--env-file" ]]; do shift 2; done
  if [[ "$1" == "ps" && "$2" == "--status" && "$3" == "running" ]]; then
    ${runningBuiltin ? 'echo "postgres"' : 'true'}
    exit 0
  fi
fi
exit 0
`,
        );
        return runBash(
          `set -euo pipefail; export PATH="${toPosixPath(mockBin)}:$PATH"; source "${toPosixPath(srcCtlFile)}"; resolve_effective_db_target; printf 'MODE=%s HOST=%s PORT=%s DB=%s\\n' "$DB_TARGET_MODE" "$DB_TARGET_HOST" "$DB_TARGET_PORT" "$DB_TARGET_DB"`,
          {
            ENV_FILE: toPosixPath(ef),
          },
          15000,
        );
      };

      // 1) DSN 与 MIGRATE_DSN 冲突
      const rConflict = runTarget(
        [
          `POSTGRES_DB=lk_main`,
          `POSTGRES_DSN=postgres://u1:${secretBuiltIn}@postgres:5432/lk_main?sslmode=disable`,
          `POSTGRES_MIGRATE_DSN=postgres://u2:${secretMig}@external-pg:5433/lk_other?sslmode=require`,
        ].join("\n"),
        true,
      );
      assert.notEqual(rConflict.status, 0, "DSN 与 MIGRATE_DSN 目标不一致必须失败");
      assert.match(rConflict.combined, /external-pg/, "应包含脱敏冲突主机名");
      assertNoSecretLeak(rConflict.combined, "03a 冲突报错");

      // 2) key=value 与 URI 指向同一库（含空格引号密码）→ 通过
      const rKvMatch = runTarget(
        [
          `POSTGRES_DB=lk_ext`,
          `POSTGRES_DSN=host=ext.db.internal port=5433 dbname=lk_ext user=app password='${secretExt} with space' sslmode=require`,
          `POSTGRES_MIGRATE_DSN=postgresql://migrator:${secretMig}@ext.db.internal:5433/lk_ext?sslmode=require`,
        ].join("\n"),
        true,
      );
      assert.equal(rKvMatch.status, 0, `同目标 key=value + URI 应成功: ${rKvMatch.combined}`);
      assert.match(rKvMatch.stdout, /MODE=external HOST=ext\.db\.internal PORT=5433 DB=lk_ext/);
      assertNoSecretLeak(rKvMatch.combined, "03a key=value");

      // 3) 指向 postgres 但库名不一致 → 报错停止
      const rDbMismatch = runTarget(
        [
          `POSTGRES_DB=lk_expected`,
          `POSTGRES_DSN=postgres://u:${secretBuiltIn}@postgres:5432/lk_wrong?sslmode=disable`,
        ].join("\n"),
        true,
      );
      assert.notEqual(rDbMismatch.status, 0, "postgres 主机但库名与 POSTGRES_DB 不一致必须报错");
      assertNoSecretLeak(rDbMismatch.combined, "03a 库名不一致");

      // 4) 指向 postgres 但内置容器未运行 → 报错停止
      const rNotRunning = runTarget(
        [
          `POSTGRES_DB=lk_main`,
          `POSTGRES_DSN=postgres://u:${secretBuiltIn}@postgres:5432/lk_main?sslmode=disable`,
        ].join("\n"),
        false,
      );
      assert.notEqual(rNotRunning.status, 0, "postgres 主机但容器未运行必须报错");
      assertNoSecretLeak(rNotRunning.combined, "03a 容器未运行");

      // 5) 指向外部库但旧内置容器仍在运行 → 必须 external + WARN
      const rBoth = runTarget(
        [
          `POSTGRES_DB=lk_main`,
          `COMPOSE_PROFILES=builtin-postgres`,
          `POSTGRES_DSN=postgres://u:${secretExt}@external-pg:5432/lk_ext?sslmode=disable`,
        ].join("\n"),
        true,
      );
      assert.equal(rBoth.status, 0, `双库共存应成功判定 external: ${rBoth.combined}`);
      assert.match(rBoth.stdout, /MODE=external HOST=external-pg PORT=5432 DB=lk_ext/);
      assert.match(rBoth.stderr, /WARN/i, "旧内置容器仍在运行时应输出 WARN");
      assertNoSecretLeak(rBoth.combined, "03a 双库共存");
    });

    await test("03b. 双隔离临时 PostgreSQL 容器实测：builtin / external / 双库共存 / 拒绝恢复外部库 / 恢复到第3空白库 / meta拦截", () => {
      assert.ok(hasDockerImage(PG_IMAGE), `缺少镜像 ${PG_IMAGE}`);
      pgNet = `lk-test03-net-${randSuffix}`;
      pgBuiltinName = `lk-test03-builtin-${randSuffix}`;
      pgExtName = `lk-test03-ext-${randSuffix}`;

      execFileSync("docker", ["network", "create", pgNet], { stdio: "pipe" });
      execFileSync(
        "docker",
        [
          "run",
          "-d",
          "--name",
          pgBuiltinName,
          "--network",
          pgNet,
          "--network-alias",
          "postgres",
          "-e",
          "POSTGRES_USER=lk_b",
          "-e",
          `POSTGRES_PASSWORD=${secretBuiltIn}`,
          "-e",
          "POSTGRES_DB=lk_test_builtin",
          PG_IMAGE,
        ],
        { stdio: "pipe" },
      );
      execFileSync(
        "docker",
        [
          "run",
          "-d",
          "--name",
          pgExtName,
          "--network",
          pgNet,
          "--network-alias",
          "external-pg",
          "-e",
          "POSTGRES_USER=lk_e",
          "-e",
          `POSTGRES_PASSWORD=${secretExt}`,
          "-e",
          "POSTGRES_DB=lk_test_ext",
          PG_IMAGE,
        ],
        { stdio: "pipe" },
      );

      const waitReady = (cname, user, db) => {
        for (let i = 0; i < 40; i++) {
          const r = spawnSync("docker", ["exec", cname, "pg_isready", "-U", user, "-d", db], { stdio: "ignore" });
          if (r.status === 0) return;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
        }
        throw new Error(`临时 PG ${cname} 未就绪`);
      };
      waitReady(pgBuiltinName, "lk_b", "lk_test_builtin");
      waitReady(pgExtName, "lk_e", "lk_test_ext");

      // 写入不同标记 + 在内置容器建第 3 空白库 lk_test_restore
      execFileSync(
        "docker",
        [
          "exec",
          pgBuiltinName,
          "psql",
          "-U",
          "lk_b",
          "-d",
          "lk_test_builtin",
          "-v",
          "ON_ERROR_STOP=1",
          "-c",
          "CREATE TABLE marker (src text PRIMARY KEY); INSERT INTO marker VALUES ('FROM_BUILTIN');",
        ],
        { stdio: "pipe" },
      );
      execFileSync(
        "docker",
        ["exec", pgBuiltinName, "psql", "-U", "lk_b", "-d", "lk_test_builtin", "-c", "CREATE DATABASE lk_test_restore;"],
        { stdio: "pipe" },
      );
      execFileSync(
        "docker",
        [
          "exec",
          pgExtName,
          "psql",
          "-U",
          "lk_e",
          "-d",
          "lk_test_ext",
          "-v",
          "ON_ERROR_STOP=1",
          "-c",
          "CREATE TABLE marker (src text PRIMARY KEY); INSERT INTO marker VALUES ('FROM_EXTERNAL');",
        ],
        { stdio: "pipe" },
      );

      // 构造测试用 docker wrapper：仅将 `docker compose ...` 路由到我们的临时内置容器，其余（如 docker run pg_dump）透传真 docker
      const caseDir = path.join(tmpRoot, "r03-live");
      const backupDir = path.join(caseDir, "backups");
      fs.mkdirSync(backupDir, { recursive: true });
      const realDockerPosix = runBash("command -v docker").stdout.trim();
      const mockBin = makeMockDockerBin(
        caseDir,
        `
if [[ "$1" == "compose" ]]; then
  shift
  while [[ "$1" == "-f" || "$1" == "--env-file" ]]; do shift 2; done
  if [[ "$1" == "ps" && "$2" == "--status" && "$3" == "running" ]]; then
    echo "postgres"
    exit 0
  fi
  if [[ "$1" == "exec" ]]; then
    shift
    flags=()
    while [[ "$1" == -* ]]; do
      if [[ "$1" == "-T" ]]; then
        # docker compose exec -T 关闭 TTY，对应 docker exec 默认非 TTY（仅保留 stdin）
        flags+=("-i")
      else
        flags+=("$1")
      fi
      shift
    done
    svc="$1"; shift
    if [[ "$svc" == "postgres" ]]; then
      exec "${realDockerPosix}" exec "\${flags[@]}" "${pgBuiltinName}" "$@"
    fi
  fi
  exit 0
fi
exec "${realDockerPosix}" "$@"
`,
      );

      const commonEnv = {
        DOCKER_BACKUP_NETWORK: pgNet,
        BACKUP_DIR: toPosixPath(backupDir),
        MSYS_NO_PATHCONV: "0",
      };
      const mockPathPrefix = `export PATH="${toPosixPath(mockBin)}:$PATH"; `;

      // 1) 备份 builtin
      const envBuiltin = path.join(caseDir, "builtin.env");
      writeLF(
        envBuiltin,
        [
          `LINKETIC_IMAGE=linketic/linketic:1.2.2`,
          `COMPOSE_PROFILES=builtin-postgres`,
          `POSTGRES_USER=lk_b`,
          `POSTGRES_DB=lk_test_builtin`,
          `POSTGRES_PASSWORD=${secretBuiltIn}`,
          `POSTGRES_DSN=postgres://lk_b:${secretBuiltIn}@postgres:5432/lk_test_builtin?sslmode=disable`,
        ].join("\n"),
      );
      const bIn = runBash(
        `${mockPathPrefix}"${toPosixPath(CTL_PATH)}" backup "${toPosixPath(path.join(backupDir, "in"))}"`,
        { ...commonEnv, ENV_FILE: toPosixPath(envBuiltin) },
        60000,
      );
      assert.equal(bIn.status, 0, `内置库备份失败: ${bIn.combined}`);
      assertNoSecretLeak(bIn.combined, "03b 内置备份输出");
      const inMetaFiles = fs.readdirSync(path.join(backupDir, "in")).filter((f) => f.endsWith(".meta.json"));
      assert.equal(inMetaFiles.length, 1, "应生成 1 个 builtin meta.json");
      const inMetaRaw = fs.readFileSync(path.join(backupDir, "in", inMetaFiles[0]), "utf8");
      assertNoSecretLeak(inMetaRaw, "03b 内置 meta.json");
      const inMeta = JSON.parse(inMetaRaw);
      assert.equal(inMeta.mode, "builtin");
      assert.equal(inMeta.source_host, "postgres");
      assert.equal(inMeta.source_port, "5432");
      assert.equal(inMeta.database, "lk_test_builtin");
      assert.equal(inMeta.app_version, "1.2.2");
      assert.ok(inMeta.image && inMeta.created_at && inMeta.sha256 && inMeta.file);

      // 2) 双库共存：旧内置 postgres 仍在运行，但 DSN 指向 external-pg → 必须备份外部库
      const envExt = path.join(caseDir, "ext.env");
      writeLF(
        envExt,
        [
          `LINKETIC_IMAGE=linketic/linketic:1.2.2`,
          `COMPOSE_PROFILES=builtin-postgres`,
          `POSTGRES_USER=lk_b`,
          `POSTGRES_DB=lk_test_builtin`,
          `POSTGRES_PASSWORD=${secretBuiltIn}`,
          `POSTGRES_DSN=postgres://lk_e:${secretExt}@external-pg:5432/lk_test_ext?sslmode=disable`,
        ].join("\n"),
      );
      const bExt = runBash(
        `${mockPathPrefix}"${toPosixPath(CTL_PATH)}" backup "${toPosixPath(path.join(backupDir, "ext"))}"`,
        { ...commonEnv, ENV_FILE: toPosixPath(envExt) },
        60000,
      );
      assert.equal(bExt.status, 0, `外部库备份失败: ${bExt.combined}`);
      assert.match(bExt.stderr, /WARN/i, "双库共存备份外部库时应打印 WARN");
      assertNoSecretLeak(bExt.combined, "03b 外部备份输出");
      const extDir = path.join(backupDir, "ext");
      const extMetaFile = fs.readdirSync(extDir).find((f) => f.endsWith(".meta.json"));
      const extDumpFile = fs.readdirSync(extDir).find((f) => f.endsWith(".dump"));
      assert.ok(extMetaFile && extDumpFile, "应生成外部备份 dump 与 meta.json");
      const extMetaRaw = fs.readFileSync(path.join(extDir, extMetaFile), "utf8");
      assertNoSecretLeak(extMetaRaw, "03b 外部 meta.json");
      const extMeta = JSON.parse(extMetaRaw);
      assert.equal(extMeta.mode, "external");
      assert.equal(extMeta.source_host, "external-pg");
      assert.equal(extMeta.source_port, "5432");
      assert.equal(extMeta.database, "lk_test_ext");
      assert.equal(extMeta.app_version, "1.2.2");

      // 3) 恢复外部库必须被拒绝（即使传 CONFIRM_RESTORE=YES）
      const rExtDeny = runBash(
        `${mockPathPrefix}CONFIRM_RESTORE=YES "${toPosixPath(CTL_PATH)}" restore "${toPosixPath(path.join(extDir, extDumpFile))}"`,
        { ...commonEnv, ENV_FILE: toPosixPath(envExt) },
        30000,
      );
      assert.notEqual(rExtDeny.status, 0, "外部库恢复必须被拒绝");
      assert.match(rExtDeny.combined, /PGPASSFILE/, "应打印 0600 PGPASSFILE 人工步骤");
      assert.match(rExtDeny.combined, /pg_restore/, "应打印 pg_restore 人工步骤");
      assertNoSecretLeak(rExtDeny.combined, "03b 拒绝外部恢复输出");

      // 4) 用内置目标恢复外部备份（meta mode/database 不一致）必须被拒绝
      const rMetaMismatch = runBash(
        `${mockPathPrefix}CONFIRM_RESTORE=YES "${toPosixPath(CTL_PATH)}" restore "${toPosixPath(path.join(extDir, extDumpFile))}"`,
        { ...commonEnv, ENV_FILE: toPosixPath(envBuiltin) },
        30000,
      );
      assert.notEqual(rMetaMismatch.status, 0, "meta mode/database 不一致必须拒绝恢复");
      assertNoSecretLeak(rMetaMismatch.combined, "03b meta 不一致输出");

      // 5) 将外部备份恢复到第 3 空白库 lk_test_restore，校验标记为 FROM_EXTERNAL 且原两库不变
      const dumpBytes = fs.readFileSync(path.join(extDir, extDumpFile));
      const restoreRes = spawnSync(
        "docker",
        ["exec", "-i", pgBuiltinName, "pg_restore", "-U", "lk_b", "-d", "lk_test_restore", "--no-owner", "--no-privileges"],
        { input: dumpBytes, stdio: ["pipe", "pipe", "pipe"] },
      );
      assert.equal(restoreRes.status, 0, `恢复到第 3 空白库失败: ${restoreRes.stderr?.toString()}`);

      const q = (cname, user, db) =>
        execFileSync(
          "docker",
          ["exec", cname, "psql", "-U", user, "-d", db, "-t", "-A", "-c", "SELECT src FROM marker;"],
          { encoding: "utf8" },
        ).trim();
      assert.equal(q(pgBuiltinName, "lk_b", "lk_test_restore"), "FROM_EXTERNAL", "第 3 库应恢复出 FROM_EXTERNAL");
      assert.equal(q(pgBuiltinName, "lk_b", "lk_test_builtin"), "FROM_BUILTIN", "原内置库不得变化");
      assert.equal(q(pgExtName, "lk_e", "lk_test_ext"), "FROM_EXTERNAL", "原外部库不得变化");
    });

    // ======================== 04. wait_init_ok 超时真实生效（3 套派生脚本） ========================
    const routes = [
      { name: "linux", compose: "docker-compose.yml" },
      { name: "bt", compose: "docker-compose.bt.yml" },
      { name: "1panel", compose: "docker-compose.1panel.yml" },
    ];

    for (const route of routes) {
      await test(`04 [${route.name}] wait_init_ok 5 场景全覆盖`, () => {
        const routeDir = path.join(tmpRoot, `r04-${route.name}`);
        fs.mkdirSync(routeDir, { recursive: true });
        const derivedCtl = deriveRouteCtl(route.compose);
        const derivedSrc = path.join(routeDir, "docker-ctl.sourceable.sh");
        writeLF(derivedSrc, buildSourceableCtl(derivedCtl));
        const envFile = path.join(routeDir, ".env");
        writeLF(envFile, `LINKETIC_IMAGE=linketic/linketic:1.2.2\n`);

        const runScenario = (mode, timeoutSec = "2") => {
          const mockDir = path.join(routeDir, `mock-${mode}-${crypto.randomBytes(2).toString("hex")}`);
          const mockBin = makeMockDockerBin(
            mockDir,
            `
MODE="${mode}"
if [[ "$1" == "compose" ]]; then
  shift
  while [[ "$1" == "-f" || "$1" == "--env-file" ]]; do shift 2; done
  if [[ "$1" == "wait" && "$2" == "init" ]]; then
    case "$MODE" in
      ok|nonzero|missing) exit 0 ;;
      hang) sleep 30; exit 0 ;;
      waiterr) echo "daemon connection refused" >&2; exit 125 ;;
    esac
  fi
  if [[ "$1" == "ps" && "$2" == "-a" && "$3" == "-q" && "$4" == "init" ]]; then
    [[ "$MODE" == "missing" ]] && exit 0
    echo "init-cid-123"
    exit 0
  fi
  exit 0
fi
if [[ "$1" == "inspect" ]]; then
  case "$MODE" in
    ok) echo "exited|0" ;;
    nonzero) echo "exited|2" ;;
    *) echo "running|0" ;;
  esac
  exit 0
fi
exit 0
`,
          );
          const t0 = Date.now();
          const res = runBash(
            `set -euo pipefail; export PATH="${toPosixPath(mockBin)}:$PATH"; source "${toPosixPath(derivedSrc)}"; wait_init_ok`,
            {
              ENV_FILE: toPosixPath(envFile),
              DOCKER_INIT_TIMEOUT_SEC: timeoutSec,
            },
            15000,
          );
          return { ...res, elapsedMs: Date.now() - t0 };
        };

        // 1) 正常退出 0
        const sOk = runScenario("ok", "5");
        assert.equal(sOk.status, 0, `[${route.name}] ok 场景失败: ${sOk.combined}`);
        assert.match(sOk.stdout, /ExitCode=0/);

        // 2) 非零退出
        const sNz = runScenario("nonzero", "5");
        assert.notEqual(sNz.status, 0, `[${route.name}] nonzero 必须失败`);
        assert.match(sNz.combined, /wait_init_ok/);
        assert.match(sNz.combined, /\.\/docker-ctl\.sh logs init/);
        assert.match(sNz.combined, /\.\/docker-ctl\.sh status/);
        assert.match(sNz.combined, /已保留现有数据卷，中止后续切换/);

        // 3) 容器缺失
        const sMiss = runScenario("missing", "5");
        assert.notEqual(sMiss.status, 0, `[${route.name}] missing 必须失败`);
        assert.match(sMiss.combined, /wait_init_ok/);
        assert.match(sMiss.combined, /已保留现有数据卷，中止后续切换/);

        // 4) 持续阻塞超时
        const sHang = runScenario("hang", "2");
        assert.notEqual(sHang.status, 0, `[${route.name}] hang 必须超时失败`);
        assert.ok(sHang.elapsedMs < 10000, `[${route.name}] 超时未生效，耗时 ${sHang.elapsedMs}ms`);
        assert.match(sHang.combined, /wait_init_ok/);
        assert.match(sHang.combined, /超时/);
        assert.match(sHang.combined, /\.\/docker-ctl\.sh logs init/);
        assert.match(sHang.combined, /\.\/docker-ctl\.sh status/);
        assert.match(sHang.combined, /已保留现有数据卷，中止后续切换/);

        // 5) wait 命令本身出错
        const sErr = runScenario("waiterr", "5");
        assert.notEqual(sErr.status, 0, `[${route.name}] waiterr 必须失败`);
        assert.match(sErr.combined, /wait_init_ok/);
        assert.match(sErr.combined, /\.\/docker-ctl\.sh logs init/);
        assert.match(sErr.combined, /\.\/docker-ctl\.sh status/);
        assert.match(sErr.combined, /已保留现有数据卷，中止后续切换/);

        // 附加：非法超时值回退默认 180 且不崩溃
        const sBadTimeout = runScenario("ok", "abc");
        assert.equal(sBadTimeout.status, 0, `[${route.name}] 非法超时值应回退默认并正常完成`);
      });
    }
  } finally {
    // 严格只清理本次测试创建的临时容器、临时网络与临时目录
    for (const c of [pgBuiltinName, pgExtName]) {
      if (c) spawnSync("docker", ["rm", "-f", c], { stdio: "ignore" });
    }
    if (pgNet) spawnSync("docker", ["network", "rm", pgNet], { stdio: "ignore" });
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // 忽略 Windows 临时文件占用
    }
  }

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  console.log(`\n=== SUMMARY: ${passed}/${results.length} PASS, ${failed} FAIL ===`);
  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
