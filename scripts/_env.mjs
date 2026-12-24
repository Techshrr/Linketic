// Linketic 跨平台工程脚本公共环境探测模块（Windows / Linux / macOS）
// 自动优先使用系统 go / 工具，缺失时回退到仓库内隔离目录 .local/go/bin 与 .local/bin。
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, "..");
export const LOCAL_DIR = path.join(ROOT, ".local");
export const LOCAL_GO_BIN = path.join(LOCAL_DIR, "go", "bin");
export const LOCAL_BIN = path.join(LOCAL_DIR, "bin");
export const LOCAL_GOPATH = path.join(LOCAL_DIR, "gopath");
export const COMPOSE_ENV_PATH = path.join(LOCAL_DIR, "compose.env");
export const DEV_SECRETS_PATH = path.join(LOCAL_DIR, "dev-secrets.json");
export const IS_WIN = process.platform === "win32";
export const EXE = IS_WIN ? ".exe" : "";

export function findExecutable(name, fallbackDirs = []) {
  const pathEnv = process.env.PATH || "";
  const dirs = [...pathEnv.split(path.delimiter).filter(Boolean), ...fallbackDirs];
  const candidates = IS_WIN ? [`${name}.exe`, `${name}.cmd`, `${name}.bat`, name] : [name];
  for (const dir of dirs) {
    for (const candidate of candidates) {
      const full = path.join(dir, candidate);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          return full;
        }
      } catch {
        // 忽略不可访问目录
      }
    }
  }
  return null;
}

export function resolveGoToolchain() {
  const localGo = path.join(LOCAL_GO_BIN, `go${EXE}`);
  const sysGo = findExecutable("go");
  const goBin = sysGo || (fs.existsSync(localGo) ? localGo : null);
  const usingLocalGo = Boolean(goBin && goBin.toLowerCase() === localGo.toLowerCase());

  const extraDirs = [LOCAL_BIN];
  if (usingLocalGo) {
    extraDirs.unshift(LOCAL_GO_BIN);
  }

  return {
    go: goBin,
    usingLocalGo,
    goose: findExecutable("goose", extraDirs),
    sqlc: findExecutable("sqlc", extraDirs),
    oapiCodegen: findExecutable("oapi-codegen", extraDirs),
    extraPathDirs: extraDirs,
  };
}

export function buildChildEnv(extra = {}) {
  const tc = resolveGoToolchain();
  const pathParts = [
    ...tc.extraPathDirs.filter((d) => fs.existsSync(d)),
    ...(process.env.PATH || "").split(path.delimiter).filter(Boolean),
  ];
  const deduped = [];
  const seen = new Set();
  for (const p of pathParts) {
    const key = IS_WIN ? p.toLowerCase() : p;
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(p);
    }
  }

  const env = {
    ...process.env,
    PATH: deduped.join(path.delimiter),
    GOBIN: LOCAL_BIN,
    GOPATH: LOCAL_GOPATH,
    GOMODCACHE: path.join(LOCAL_GOPATH, "pkg", "mod"),
    GOCACHE: path.join(LOCAL_DIR, "gocache"),
    CGO_ENABLED: process.env.CGO_ENABLED || "0",
    ...extra,
  };
  if (tc.usingLocalGo) {
    env.GOROOT = path.join(LOCAL_DIR, "go");
  }
  return env;
}

function quoteWinArg(arg) {
  const s = String(arg);
  if (s === "") return '""';
  if (!/[\s"&|<>^()]/.test(s)) return s;
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

export function resolvePnpmInvocation(args) {
  const execPath = process.env.npm_execpath;
  if (execPath && /\.(c?js|mjs)$/i.test(execPath) && fs.existsSync(execPath)) {
    return { cmd: process.execPath, args: [execPath, ...args], opts: { shell: false } };
  }
  if (IS_WIN) {
    const cmdLine = ["pnpm", ...args].map(quoteWinArg).join(" ");
    return {
      cmd: process.env.ComSpec || "cmd.exe",
      args: ["/d", "/s", "/c", `"${cmdLine}"`],
      opts: { shell: false, windowsVerbatimArguments: true },
    };
  }
  return { cmd: "pnpm", args, opts: { shell: false } };
}

export function runPnpm(args, opts = {}) {
  const inv = resolvePnpmInvocation(args);
  return run(inv.cmd, inv.args, { ...inv.opts, ...opts });
}

export function runPnpmCapture(args, opts = {}) {
  const inv = resolvePnpmInvocation(args);
  return runCapture(inv.cmd, inv.args, { ...inv.opts, ...opts });
}

export function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    cwd: opts.cwd || ROOT,
    env: opts.env || buildChildEnv(),
    stdio: opts.stdio || "inherit",
    shell: opts.shell || false,
    windowsVerbatimArguments: opts.windowsVerbatimArguments || false,
    encoding: "utf8",
  });
  if (opts.allowFail) {
    return res;
  }
  if (res.error) {
    throw res.error;
  }
  if (res.status !== 0) {
    throw new Error(`命令执行失败 (exit ${res.status}): ${cmd} ${args.join(" ")}`);
  }
  return res;
}

export function runCapture(cmd, args, opts = {}) {
  return spawnSync(cmd, args, {
    cwd: opts.cwd || ROOT,
    env: opts.env || buildChildEnv(),
    stdio: ["ignore", "pipe", "pipe"],
    shell: opts.shell || false,
    windowsVerbatimArguments: opts.windowsVerbatimArguments || false,
    encoding: "utf8",
  });
}

export function parseEnvFile(filePath) {
  const map = {};
  if (!fs.existsSync(filePath)) return map;
  const content = fs.readFileSync(filePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    map[key] = val;
  }
  return map;
}

export function ensureComposeEnv() {
  fs.mkdirSync(LOCAL_DIR, { recursive: true });
  const existing = parseEnvFile(COMPOSE_ENV_PATH);
  let changed = false;
  const ensure = (key, gen) => {
    if (!existing[key]) {
      existing[key] = gen();
      changed = true;
    }
  };
  const randHex = (bytes = 20) => crypto.randomBytes(bytes).toString("hex");
  ensure("POSTGRES_USER", () => "linketic_local");
  ensure("POSTGRES_PASSWORD", () => randHex(16));
  ensure("MINIO_ROOT_USER", () => "linketic_local");
  ensure("MINIO_ROOT_PASSWORD", () => randHex(16));
  ensure("S3_ENDPOINT", () => "http://127.0.0.1:9000");
  ensure("S3_PRIVATE_BUCKET", () => "linketic-dev-private");
  ensure("S3_REGION", () => "us-east-1");
  ensure("CLICKHOUSE_USER", () => "linketic_local");
  ensure("CLICKHOUSE_PASSWORD", () => randHex(16));
  ensure("CLICKHOUSE_DB", () => "linketic_analytics_dev");
  ensure("CLICKHOUSE_HTTP_URL", () => "http://127.0.0.1:8123");

  if (changed || !fs.existsSync(COMPOSE_ENV_PATH)) {
    const lines = [
      "# 自动生成的本地开发基础设施随机密钥（仅 127.0.0.1 使用，严禁提交或用于生产）",
      ...Object.entries(existing).map(([k, v]) => `${k}=${v}`),
      "",
    ];
    fs.writeFileSync(COMPOSE_ENV_PATH, lines.join("\n"), { encoding: "utf8", mode: 0o600 });
  }
  return existing;
}

export function getLocalDatabaseDSNs() {
  const env = ensureComposeEnv();
  const user = encodeURIComponent(env.POSTGRES_USER);
  const pass = encodeURIComponent(env.POSTGRES_PASSWORD);
  const chUser = encodeURIComponent(env.CLICKHOUSE_USER);
  const chPass = encodeURIComponent(env.CLICKHOUSE_PASSWORD);
  const chDb = env.CLICKHOUSE_DB || "linketic_analytics_dev";
  return {
    dev: `postgres://${user}:${pass}@127.0.0.1:54329/linketic_dev?sslmode=disable&TimeZone=UTC`,
    test: `postgres://${user}:${pass}@127.0.0.1:54329/linketic_test?sslmode=disable&TimeZone=UTC`,
    redis: "redis://127.0.0.1:63799/0",
    smtpHost: "127.0.0.1",
    smtpPort: 10259,
    mailpitApi: "http://127.0.0.1:8025",
    clickhouseHttp: env.CLICKHOUSE_HTTP_URL || "http://127.0.0.1:8123",
    clickhouseDb: chDb,
    clickhouseDsn: `clickhouse://${chUser}:${chPass}@127.0.0.1:19000/${chDb}`,
  };
}

export function assertSafeLocalTarget(dsn) {
  const parsed = new URL(dsn);
  if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
    throw new Error(`安全拦截：本地迁移/种子仅允许连接回环地址，当前 host=${parsed.hostname}`);
  }
  const dbName = parsed.pathname.replace(/^\//, "");
  if (!dbName.startsWith("linketic_")) {
    throw new Error(`安全拦截：目标库名必须以 linketic_ 开头，当前 db=${dbName}`);
  }
  if (!/(dev|test)$/.test(dbName)) {
    throw new Error(`安全拦截：本地命令仅允许操作 *_dev 或 *_test 库，当前 db=${dbName}`);
  }
  return { host: parsed.hostname, port: parsed.port, dbName, user: decodeURIComponent(parsed.username) };
}

export function resolvePython() {
  const venvPy = IS_WIN
    ? path.join(ROOT, ".venv", "Scripts", "python.exe")
    : path.join(ROOT, ".venv", "bin", "python");
  if (fs.existsSync(venvPy)) return venvPy;
  return findExecutable("python") || findExecutable("python3");
}

export function resolvePnpm() {
  return findExecutable("pnpm") || "pnpm";
}
