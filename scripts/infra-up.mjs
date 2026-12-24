// pnpm infra:up：生成本地随机 compose.env 并拉起 postgres/redis/mailpit（可选 --storage --analytics）
import { COMPOSE_ENV_PATH, ensureComposeEnv, run, runCapture } from "./_env.mjs";

const args = process.argv.slice(2);
const profiles = ["--profile", "storage", "--profile", "analytics"];
const services = ["postgres", "redis", "mailpit", "minio", "clickhouse"];
if (args.includes("--minimal")) {
  profiles.length = 0;
  services.length = 0;
  services.push("postgres", "redis", "mailpit");
}

const env = ensureComposeEnv();

// 先校验 Docker Linux 引擎可用
const info = runCapture("docker", ["info", "--format", "{{.OSType}} {{.ServerVersion}}"]);
if (info.status !== 0 || !info.stdout.includes("linux")) {
  console.error("错误：Docker Linux 引擎未就绪，请先启动 Docker Desktop。");
  console.error((info.stderr || info.stdout || "").trim());
  process.exit(1);
}

console.log(`正在拉起本地基础设施 (${services.join(", ")}) ...`);
run("docker", [
  "compose",
  "-p",
  "linketic",
  "--env-file",
  COMPOSE_ENV_PATH,
  ...profiles,
  "up",
  "-d",
  "--wait",
  "--wait-timeout",
  "120",
  ...services,
]);

console.log("基础设施已就绪（全部端口仅绑定 127.0.0.1）：");
console.log("  PostgreSQL : 127.0.0.1:54329 (库: linketic_dev / linketic_test)");
console.log("  Redis      : 127.0.0.1:63799");
console.log("  Mailpit    : SMTP 127.0.0.1:10259 | Web/API http://127.0.0.1:8025");
if (services.includes("minio")) {
  const bucket = env.S3_PRIVATE_BUCKET || "linketic-dev-private";
  console.log(`正在初始化 MinIO 私有桶 ${bucket}（禁止匿名访问）...`);
  run("docker", [
    "exec",
    "-e",
    `MC_USER=${env.MINIO_ROOT_USER}`,
    "-e",
    `MC_PASS=${env.MINIO_ROOT_PASSWORD}`,
    "-e",
    `MC_BUCKET=${bucket}`,
    "linketic-minio",
    "sh",
    "-c",
    'mc alias set local http://127.0.0.1:9000 "$MC_USER" "$MC_PASS" >/dev/null && mc mb --ignore-existing "local/$MC_BUCKET" >/dev/null && mc anonymous set none "local/$MC_BUCKET" >/dev/null && mc ls local',
  ]);
  console.log(`  MinIO      : S3 http://127.0.0.1:9000 | Console http://127.0.0.1:9001 | 私有桶 ${bucket}`);
}
if (services.includes("clickhouse")) {
  console.log(`  ClickHouse : HTTP ${env.CLICKHOUSE_HTTP_URL || "http://127.0.0.1:8123"} | Native 127.0.0.1:19000 | 库 ${env.CLICKHOUSE_DB || "linketic_analytics_dev"}`);
}
