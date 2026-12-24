// pnpm dev：并发启动本地已实现的 Go 服务与前端开发服务器，Ctrl+C 优雅停止全部子进程
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  COMPOSE_ENV_PATH,
  DEV_SECRETS_PATH,
  ROOT,
  buildChildEnv,
  ensureComposeEnv,
  getLocalDatabaseDSNs,
  resolveGoToolchain,
  resolvePnpmInvocation,
} from "./_env.mjs";

const tc = resolveGoToolchain();
const dsns = getLocalDatabaseDSNs();
const composeEnv = ensureComposeEnv();
const isWin = process.platform === "win32";

const tasks = [];
const goCmds = [
  ["core-api", "cmd/core-api"],
  ["edge-router", "cmd/edge-router"],
  ["worker", "cmd/worker"],
  ["analytics-worker", "cmd/analytics-worker"],
];

if (tc.go) {
  for (const [name, rel] of goCmds) {
    if (fs.existsSync(path.join(ROOT, rel, "main.go"))) {
      tasks.push({
        name,
        cmd: tc.go,
        args: ["run", `./${rel}`],
        env: buildChildEnv({
          APP_ENV: process.env.APP_ENV || "development",
          REGION: process.env.REGION || "global",
          POSTGRES_DSN: process.env.POSTGRES_DSN || dsns.dev,
          REDIS_URL: process.env.REDIS_URL || dsns.redis,
          SMTP_TEST_HOST: process.env.SMTP_TEST_HOST || dsns.smtpHost,
          SMTP_TEST_PORT: process.env.SMTP_TEST_PORT || String(dsns.smtpPort),
          S3_ENDPOINT: process.env.S3_ENDPOINT || composeEnv.S3_ENDPOINT || "http://127.0.0.1:9000",
          S3_PRIVATE_BUCKET: process.env.S3_PRIVATE_BUCKET || composeEnv.S3_PRIVATE_BUCKET || "linketic-dev-private",
          S3_REGION: process.env.S3_REGION || composeEnv.S3_REGION || "us-east-1",
          S3_ACCESS_KEY: process.env.S3_ACCESS_KEY || composeEnv.MINIO_ROOT_USER,
          S3_SECRET_KEY: process.env.S3_SECRET_KEY || composeEnv.MINIO_ROOT_PASSWORD,
          CLICKHOUSE_HTTP_URL: process.env.CLICKHOUSE_HTTP_URL || dsns.clickhouseHttp,
          CLICKHOUSE_DSN: process.env.CLICKHOUSE_DSN || dsns.clickhouseDsn,
          CLICKHOUSE_DB: process.env.CLICKHOUSE_DB || dsns.clickhouseDb,
          CLICKHOUSE_USER: process.env.CLICKHOUSE_USER || composeEnv.CLICKHOUSE_USER,
          CLICKHOUSE_PASSWORD: process.env.CLICKHOUSE_PASSWORD || composeEnv.CLICKHOUSE_PASSWORD,
          COMPOSE_ENV_PATH,
          DEV_SECRETS_PATH,
        }),
        shell: false,
      });
    }
  }
}

const webApps = [
  ["web", "@linketic/web", "apps/web"],
  ["dashboard", "@linketic/dashboard", "apps/dashboard"],
  ["admin", "@linketic/admin", "apps/admin"],
];
for (const [name, pkg, rel] of webApps) {
  if (fs.existsSync(path.join(ROOT, rel, "package.json"))) {
    const inv = resolvePnpmInvocation(["--filter", pkg, "dev"]);
    tasks.push({
      name,
      cmd: inv.cmd,
      args: inv.args,
      env: process.env,
      shell: inv.opts.shell,
      windowsVerbatimArguments: inv.opts.windowsVerbatimArguments || false,
    });
  }
}

if (tasks.length === 0) {
  console.error("未找到可启动的 Go 服务或前端应用。");
  process.exit(1);
}

console.log(`正在启动 ${tasks.length} 个本地服务: ${tasks.map((t) => t.name).join(", ")}`);
const children = [];
let shuttingDown = false;

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n收到 ${signal}，正在优雅停止子进程...`);
  for (const child of children) {
    try {
      if (isWin && child.pid) {
        spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
      } else {
        child.kill("SIGTERM");
      }
    } catch {
      // 忽略已退出进程
    }
  }
  setTimeout(() => process.exit(0), 500);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

for (const t of tasks) {
  const child = spawn(t.cmd, t.args, {
    cwd: ROOT,
    env: t.env,
    shell: t.shell,
    windowsVerbatimArguments: t.windowsVerbatimArguments || false,
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  const prefix = `[${t.name}] `;
  child.stdout.on("data", (buf) => {
    for (const line of buf.toString("utf8").split(/\r?\n/)) {
      if (line) console.log(prefix + line);
    }
  });
  child.stderr.on("data", (buf) => {
    for (const line of buf.toString("utf8").split(/\r?\n/)) {
      if (line) console.error(prefix + line);
    }
  });
  child.on("exit", (code) => {
    if (!shuttingDown) {
      console.error(`${prefix}异常退出 (code=${code})`);
    }
  });
}
