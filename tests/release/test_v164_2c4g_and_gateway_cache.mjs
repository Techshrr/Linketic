import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..", "..");

const BASE_COMPOSE = path.join(ROOT, "ops", "docker", "base", "docker-compose.base.yml");
const ENV_DOCKER_EXAMPLE = path.join(ROOT, "ops", "docker", "base", ".env.docker.example");
const CADDY_INTERNAL = path.join(ROOT, "ops", "docker", "gateway", "Caddyfile.internal.tmpl");
const CADDY_TLS = path.join(ROOT, "ops", "docker", "gateway", "Caddyfile.tls.tmpl");
const BUILD_BUNDLE_MJS = path.join(ROOT, "scripts", "build-docker-bundle.mjs");

function hasDockerCompose() {
  const res = spawnSync("docker", ["compose", "version"], { encoding: "utf8" });
  return res.status === 0;
}

function hasDockerImage(img) {
  const res = spawnSync("docker", ["image", "inspect", img], { encoding: "utf8" });
  return res.status === 0;
}

function pickCaddyImage() {
  for (const img of ["caddy:2.9-alpine", "linketic/linketic:1.6.3"]) {
    if (hasDockerImage(img)) {
      const bin = img.startsWith("caddy:") ? "/usr/bin/caddy" : "/usr/local/bin/caddy";
      return { img, bin };
    }
  }
  return null;
}

function renderTemplate(raw, staticDir = "/var/lib/linketic/static") {
  const replacements = {
    __WEB_HOST__: "www.acme.example",
    __APP_HOST__: "app.acme.example",
    __ADMIN_HOST__: "admin.acme.example",
    __SHORT_HOST__: "s.acme.example",
    __FILE_HOST__: "f.acme.example",
    __CORE_UPSTREAM__: "127.0.0.1:18080",
    __STAFF_UPSTREAM__: "127.0.0.1:18082",
    __EDGE_UPSTREAM__: "127.0.0.1:18081",
    __HTTP_PORT__: "8080",
    __HTTPS_PORT__: "8443",
    __STATIC_DIR__: staticDir,
    __ACME_EMAIL__: "ops@acme.example",
  };
  let out = raw.replace(/\r\n/g, "\n");
  for (const [k, v] of Object.entries(replacements)) {
    out = out.replaceAll(k, v);
  }
  return out;
}

function parseComposeJson(composePath, envFilePath) {
  const res = spawnSync(
    "docker",
    ["compose", "-f", composePath, "--env-file", envFilePath, "config", "--format", "json"],
    { encoding: "utf8", env: { ...process.env, ENV_FILE: envFilePath } },
  );
  assert.equal(res.status, 0, `docker compose config 失败 (${composePath}): ${res.stderr}`);
  return JSON.parse(res.stdout);
}

function legacyEnvText(extraLines = []) {
  return (
    [
      "COMPOSE_PROJECT_NAME=lk_v164_test",
      "COMPOSE_PROFILES=builtin-postgres,builtin-redis,builtin-clickhouse,builtin-storage",
      "POSTGRES_PASSWORD=test_pg_pw_v164",
      "REDIS_PASSWORD=test_rd_pw_v164",
      "CLICKHOUSE_PASSWORD=test_ch_pw_v164",
      "MINIO_ROOT_USER=test_mn_user",
      "MINIO_ROOT_PASSWORD=test_mn_pw_v164",
      "SESSION_SECRET=test_session_secret_123456789012345",
      "FIELD_ENCRYPTION_KEY=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      "ANALYTICS_DAILY_KEY=test_analytics_key_123456789012345",
      "WEB_ORIGIN=https://www.acme.example",
      "APP_ORIGIN=https://app.acme.example",
      "STAFF_ORIGIN=https://admin.acme.example",
      "SHORT_HOST=s.acme.example",
      "FILE_HOST=f.acme.example",
      ...extraLines,
    ].join("\n") + "\n"
  );
}

function assertMemBytes(actual, expectedMiB, label) {
  assert.equal(
    Number(actual),
    expectedMiB * 1024 * 1024,
    `${label} mem_limit 期望 ${expectedMiB}MiB (${expectedMiB * 1024 * 1024})，实际 ${actual}`,
  );
}

test("静态基线校验：目标文件零 CRLF、.env.docker.example 含全部 2C4G 可选注释项、gateway 锚点完好", () => {
  for (const f of [BASE_COMPOSE, ENV_DOCKER_EXAMPLE, CADDY_INTERNAL, CADDY_TLS]) {
    const raw = fs.readFileSync(f, "utf8");
    assert.equal(raw.includes("\r"), false, `${f} 不得包含 CR/CRLF`);
  }

  const baseTxt = fs.readFileSync(BASE_COMPOSE, "utf8");
  const gwDependsAnchor = [
    "    depends_on:",
    "      core-api:",
    "        condition: service_healthy",
    "      edge-router:",
    "        condition: service_healthy",
  ].join("\n");
  assert.ok(baseTxt.includes(gwDependsAnchor), "gateway depends_on 5 行锚点必须保持不变");

  const envExample = fs.readFileSync(ENV_DOCKER_EXAMPLE, "utf8");
  assert.match(envExample, /可选：2C4G 与高配服务器内存配额调优参数/);
  assert.match(envExample, /老 \.env 升级无需手改/);
  const expectedKeys = [
    "POSTGRES_MEM_LIMIT=512m",
    "POSTGRES_SHARED_BUFFERS=128MB",
    "POSTGRES_WORK_MEM=4MB",
    "POSTGRES_MAINTENANCE_WORK_MEM=32MB",
    "POSTGRES_EFFECTIVE_CACHE_SIZE=256MB",
    "POSTGRES_MAX_CONNECTIONS=100",
    "REDIS_MEM_LIMIT=192m",
    "REDIS_MAXMEMORY=128mb",
    "CLICKHOUSE_MEM_LIMIT=512m",
    "CLICKHOUSE_MAX_SERVER_MEMORY_USAGE=335544320",
    "CLICKHOUSE_MARK_CACHE_SIZE=67108864",
    "CLICKHOUSE_UNCOMPRESSED_CACHE_SIZE=33554432",
    "CLICKHOUSE_MAX_CONCURRENT_QUERIES=24",
    "CLICKHOUSE_BACKGROUND_POOL_SIZE=4",
    "MINIO_MEM_LIMIT=384m",
    "MINIO_GOMEMLIMIT=256MiB",
    "MINIO_API_REQUESTS_MAX=64",
    "INIT_MEM_LIMIT=512m",
    "CORE_API_MEM_LIMIT=512m",
    "CORE_API_GOMEMLIMIT=384MiB",
    "EDGE_ROUTER_MEM_LIMIT=256m",
    "EDGE_ROUTER_GOMEMLIMIT=192MiB",
    "WORKER_MEM_LIMIT=256m",
    "WORKER_GOMEMLIMIT=192MiB",
    "ANALYTICS_WORKER_MEM_LIMIT=256m",
    "ANALYTICS_WORKER_GOMEMLIMIT=192MiB",
    "GATEWAY_MEM_LIMIT=256m",
    "GATEWAY_GOMEMLIMIT=192MiB",
  ];
  for (const kv of expectedKeys) {
    assert.match(
      envExample,
      new RegExp(`^# ${kv.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"),
      `.env.docker.example 应以注释形式提供 ${kv}`,
    );
  }
});

test("docker-compose.base.yml: 2C4G 默认配额、.env 覆写与 gateway 零密钥隔离（真实 docker compose config）", (t) => {
  if (!hasDockerCompose()) return t.skip("当前环境未安装 Docker Compose");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lk-v164-base-"));
  try {
    const composePath = path.join(tmp, "docker-compose.yml");
    fs.writeFileSync(composePath, fs.readFileSync(BASE_COMPOSE, "utf8").replaceAll("__VERSION__", "1.6.4"), "utf8");

    // 1. 老 .env 默认 2C4G 配额校验
    const oldEnv = path.join(tmp, "old.env");
    fs.writeFileSync(oldEnv, legacyEnvText(), "utf8");
    const cfg = parseComposeJson(composePath, oldEnv);

    assertMemBytes(cfg.services.postgres.mem_limit, 512, "postgres");
    assert.deepEqual(cfg.services.postgres.command, [
      "postgres",
      "-c",
      "shared_buffers=128MB",
      "-c",
      "work_mem=4MB",
      "-c",
      "maintenance_work_mem=32MB",
      "-c",
      "effective_cache_size=256MB",
      "-c",
      "max_connections=100",
    ]);

    assertMemBytes(cfg.services.redis.mem_limit, 192, "redis");
    assert.equal(cfg.services.redis.environment.REDIS_MAXMEMORY, "128mb");
    const redisCmd = cfg.services.redis.command.join("\n");
    assert.equal(/(?<!\$)\$(?!\$)/.test(redisCmd), false, `redis command 不得含未转义裸 $:\n${redisCmd}`);
    const maxmemMatches = redisCmd.match(/--appendonly yes --maxmemory-policy noeviction --maxmemory "\$\$\{REDIS_MAXMEMORY:-128mb\}"/g) || [];
    assert.equal(maxmemMatches.length, 2, `redis 有/无密码两条分支均应包含 --maxmemory，实际:\n${redisCmd}`);

    assertMemBytes(cfg.services.clickhouse.mem_limit, 512, "clickhouse");
    assert.equal(cfg.services.clickhouse.environment.CLICKHOUSE_MAX_SERVER_MEMORY_USAGE, "335544320");
    assert.equal(cfg.services.clickhouse.environment.CLICKHOUSE_MARK_CACHE_SIZE, "67108864");
    assert.equal(cfg.services.clickhouse.environment.CLICKHOUSE_UNCOMPRESSED_CACHE_SIZE, "33554432");
    assert.equal(cfg.services.clickhouse.environment.CLICKHOUSE_MAX_CONCURRENT_QUERIES, "24");
    assert.equal(cfg.services.clickhouse.environment.CLICKHOUSE_BACKGROUND_POOL_SIZE, "4");
    const chEp = cfg.services.clickhouse.entrypoint.join("\n");
    assert.equal(/(?<!\$)\$(?!\$)/.test(chEp), false, `clickhouse entrypoint 不得含未转义裸 $:\n${chEp}`);
    assert.match(chEp, /linketic-lowmem\.xml/);
    assert.match(chEp, /exec \/entrypoint\.sh "\$\$@"/);
    assert.equal(cfg.services.clickhouse.entrypoint[cfg.services.clickhouse.entrypoint.length - 1], "--");

    assertMemBytes(cfg.services.minio.mem_limit, 384, "minio");
    assert.equal(cfg.services.minio.environment.GOMEMLIMIT, "256MiB");
    assert.equal(cfg.services.minio.environment.MINIO_API_REQUESTS_MAX, "64");

    assertMemBytes(cfg.services["minio-init"].mem_limit, 512, "minio-init");
    assertMemBytes(cfg.services.init.mem_limit, 512, "init");

    assertMemBytes(cfg.services["core-api"].mem_limit, 512, "core-api");
    assert.equal(cfg.services["core-api"].environment.GOMEMLIMIT, "384MiB");
    assertMemBytes(cfg.services["edge-router"].mem_limit, 256, "edge-router");
    assert.equal(cfg.services["edge-router"].environment.GOMEMLIMIT, "192MiB");
    assert.equal(cfg.services["edge-router"].environment.APP_ENV, "production", "edge-router 应保留 *app-env");
    assertMemBytes(cfg.services.worker.mem_limit, 256, "worker");
    assert.equal(cfg.services.worker.environment.GOMEMLIMIT, "192MiB");
    assert.equal(cfg.services.worker.environment.STATUS_PROBE_API_URL, "http://core-api:18080/readyz");
    assertMemBytes(cfg.services["analytics-worker"].mem_limit, 256, "analytics-worker");
    assert.equal(cfg.services["analytics-worker"].environment.GOMEMLIMIT, "192MiB");
    assert.equal(cfg.services["analytics-worker"].environment.APP_ENV, "production", "analytics-worker 应保留 *app-env");
    assertMemBytes(cfg.services.gateway.mem_limit, 256, "gateway");
    assert.equal(cfg.services.gateway.environment.GOMEMLIMIT, "192MiB");

    assert.equal(cfg.services.gateway.env_file, undefined, "gateway 严禁挂载 env_file");
    for (const secretKey of [
      "POSTGRES_PASSWORD",
      "REDIS_PASSWORD",
      "CLICKHOUSE_PASSWORD",
      "MINIO_ROOT_PASSWORD",
      "SESSION_SECRET",
      "FIELD_ENCRYPTION_KEY",
      "ANALYTICS_DAILY_KEY",
    ]) {
      assert.equal(secretKey in (cfg.services.gateway.environment || {}), false, `gateway 严禁含 ${secretKey}`);
    }

    // 2. 高配 .env 覆写验证
    const highEnv = path.join(tmp, "high.env");
    fs.writeFileSync(
      highEnv,
      legacyEnvText([
        "POSTGRES_MEM_LIMIT=2048m",
        "POSTGRES_SHARED_BUFFERS=512MB",
        "POSTGRES_WORK_MEM=16MB",
        "POSTGRES_MAINTENANCE_WORK_MEM=128MB",
        "POSTGRES_EFFECTIVE_CACHE_SIZE=1024MB",
        "POSTGRES_MAX_CONNECTIONS=200",
        "REDIS_MEM_LIMIT=512m",
        "REDIS_MAXMEMORY=384mb",
        "CLICKHOUSE_MEM_LIMIT=2048m",
        "CLICKHOUSE_MAX_SERVER_MEMORY_USAGE=1610612736",
        "CLICKHOUSE_MARK_CACHE_SIZE=268435456",
        "CLICKHOUSE_UNCOMPRESSED_CACHE_SIZE=134217728",
        "CLICKHOUSE_MAX_CONCURRENT_QUERIES=64",
        "CLICKHOUSE_BACKGROUND_POOL_SIZE=8",
        "MINIO_MEM_LIMIT=1024m",
        "MINIO_GOMEMLIMIT=768MiB",
        "MINIO_API_REQUESTS_MAX=128",
        "INIT_MEM_LIMIT=768m",
        "CORE_API_MEM_LIMIT=1024m",
        "CORE_API_GOMEMLIMIT=768MiB",
        "EDGE_ROUTER_MEM_LIMIT=512m",
        "EDGE_ROUTER_GOMEMLIMIT=384MiB",
        "WORKER_MEM_LIMIT=512m",
        "WORKER_GOMEMLIMIT=384MiB",
        "ANALYTICS_WORKER_MEM_LIMIT=512m",
        "ANALYTICS_WORKER_GOMEMLIMIT=384MiB",
        "GATEWAY_MEM_LIMIT=512m",
        "GATEWAY_GOMEMLIMIT=384MiB",
      ]),
      "utf8",
    );
    const highCfg = parseComposeJson(composePath, highEnv);
    assertMemBytes(highCfg.services.postgres.mem_limit, 2048, "high postgres");
    assert.ok(highCfg.services.postgres.command.includes("shared_buffers=512MB"));
    assert.ok(highCfg.services.postgres.command.includes("max_connections=200"));
    assertMemBytes(highCfg.services.redis.mem_limit, 512, "high redis");
    assert.equal(highCfg.services.redis.environment.REDIS_MAXMEMORY, "384mb");
    assertMemBytes(highCfg.services.clickhouse.mem_limit, 2048, "high clickhouse");
    assert.equal(highCfg.services.clickhouse.environment.CLICKHOUSE_MAX_SERVER_MEMORY_USAGE, "1610612736");
    assert.equal(highCfg.services.clickhouse.environment.CLICKHOUSE_MAX_CONCURRENT_QUERIES, "64");
    assertMemBytes(highCfg.services.minio.mem_limit, 1024, "high minio");
    assert.equal(highCfg.services.minio.environment.GOMEMLIMIT, "768MiB");
    assert.equal(highCfg.services.minio.environment.MINIO_API_REQUESTS_MAX, "128");
    assertMemBytes(highCfg.services.init.mem_limit, 768, "high init");
    assertMemBytes(highCfg.services["core-api"].mem_limit, 1024, "high core-api");
    assert.equal(highCfg.services["core-api"].environment.GOMEMLIMIT, "768MiB");
    assertMemBytes(highCfg.services["edge-router"].mem_limit, 512, "high edge-router");
    assert.equal(highCfg.services["edge-router"].environment.GOMEMLIMIT, "384MiB");
    assertMemBytes(highCfg.services.worker.mem_limit, 512, "high worker");
    assert.equal(highCfg.services.worker.environment.GOMEMLIMIT, "384MiB");
    assertMemBytes(highCfg.services["analytics-worker"].mem_limit, 512, "high analytics-worker");
    assert.equal(highCfg.services["analytics-worker"].environment.GOMEMLIMIT, "384MiB");
    assertMemBytes(highCfg.services.gateway.mem_limit, 512, "high gateway");
    assert.equal(highCfg.services.gateway.environment.GOMEMLIMIT, "384MiB");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("build-docker-bundle.mjs: linux/bt/1panel 三套编排全部合法、配额生效、1panel 仅 gateway 在 1panel-network", (t) => {
  if (!hasDockerCompose()) return t.skip("当前环境未安装 Docker Compose");
  const outDir = path.join(ROOT, "dist", "docker");
  const hadOutDir = fs.existsSync(outDir);
  const backupOutDir = hadOutDir ? path.join(ROOT, "dist", `.docker-bak-v164-${process.pid}`) : null;
  if (hadOutDir) fs.renameSync(outDir, backupOutDir);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lk-v164-routes-"));
  try {
    const version = fs.readFileSync(path.join(ROOT, "VERSION"), "utf8").trim();
    const buildRes = spawnSync(process.execPath, [BUILD_BUNDLE_MJS, "--version", version], {
      cwd: ROOT,
      encoding: "utf8",
    });
    assert.equal(buildRes.status, 0, `${buildRes.stderr}\n${buildRes.stdout}`);

    const stageDir = path.join(outDir, `linketic-v${version}-docker-bundle`);
    const envFile = path.join(tmp, ".env");
    fs.writeFileSync(envFile, legacyEnvText(), "utf8");

    const routes = [
      { name: "linux", file: path.join(stageDir, "linux", "docker-compose.yml") },
      { name: "bt", file: path.join(stageDir, "bt", "docker-compose.bt.yml") },
      { name: "1panel", file: path.join(stageDir, "1panel", "docker-compose.1panel.yml") },
    ];
    for (const r of routes) {
      const cfg = parseComposeJson(r.file, envFile);
      assertMemBytes(cfg.services.postgres.mem_limit, 512, `${r.name} postgres`);
      assertMemBytes(cfg.services.redis.mem_limit, 192, `${r.name} redis`);
      assertMemBytes(cfg.services.clickhouse.mem_limit, 512, `${r.name} clickhouse`);
      assertMemBytes(cfg.services.minio.mem_limit, 384, `${r.name} minio`);
      assertMemBytes(cfg.services["minio-init"].mem_limit, 512, `${r.name} minio-init`);
      assertMemBytes(cfg.services.init.mem_limit, 512, `${r.name} init`);
      assertMemBytes(cfg.services["core-api"].mem_limit, 512, `${r.name} core-api`);
      assertMemBytes(cfg.services["edge-router"].mem_limit, 256, `${r.name} edge-router`);
      assertMemBytes(cfg.services.worker.mem_limit, 256, `${r.name} worker`);
      assertMemBytes(cfg.services["analytics-worker"].mem_limit, 256, `${r.name} analytics-worker`);
      assertMemBytes(cfg.services.gateway.mem_limit, 256, `${r.name} gateway`);
      assert.equal(cfg.services.gateway.environment.GOMEMLIMIT, "192MiB", `${r.name} gateway GOMEMLIMIT`);
      assert.equal(cfg.services.gateway.env_file, undefined, `${r.name} gateway 不得有 env_file`);
      assert.equal("POSTGRES_PASSWORD" in (cfg.services.gateway.environment || {}), false, `${r.name} gateway 零密钥`);

      if (r.name === "bt" || r.name === "1panel") {
        for (const [svcName, svcDef] of Object.entries(cfg.services)) {
          assert.equal(svcDef.profiles, undefined, `${r.name} ${svcName} 不应含 profiles`);
        }
      }
      if (r.name === "1panel") {
        for (const [svcName, svcDef] of Object.entries(cfg.services)) {
          const nets = Object.keys(svcDef.networks || {});
          if (svcName === "gateway") {
            assert.ok(nets.includes("1panel-network") && nets.includes("linketic-internal"));
          } else {
            assert.equal(nets.includes("1panel-network"), false, `1panel ${svcName} 严禁入 1panel-network`);
          }
        }
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
    if (backupOutDir && fs.existsSync(backupOutDir)) {
      fs.renameSync(backupOutDir, outDir);
    }
  }
});

test("Caddyfile.internal.tmpl 与 Caddyfile.tls.tmpl: 缓存头、缺失分片 404、安全拦截与真实 caddy validate + HTTP 实测", (t) => {
  const internalRaw = fs.readFileSync(CADDY_INTERNAL, "utf8");
  const tlsRaw = fs.readFileSync(CADDY_TLS, "utf8");

  for (const [name, raw] of [
    ["Caddyfile.internal.tmpl", internalRaw],
    ["Caddyfile.tls.tmpl", tlsRaw],
  ]) {
    const appStart = raw.indexOf("__APP_HOST__");
    const adminStart = raw.indexOf("__ADMIN_HOST__");
    const shortStart = raw.indexOf("__SHORT_HOST__");
    assert.ok(appStart > 0 && adminStart > appStart && shortStart > adminStart, `${name} 站点块顺序异常`);

    const appBlock = raw.slice(appStart, adminStart);
    const adminBlock = raw.slice(adminStart, shortStart);

    // 安全拦截保持不变
    assert.match(appBlock, /\/api\/v1\/staff/);
    assert.match(appBlock, /\/_mailpit/);
    assert.match(appBlock, /\/runtime-config\.js/);
    assert.match(appBlock, /Cache-Control "no-store, no-cache, must-revalidate"/);
    assert.match(adminBlock, /\/_mailpit/);
    assert.match(adminBlock, /\/api\/v1\/staff/);
    assert.match(adminBlock, /@blocked_customer_api path \/api\/\* \/callbacks\/\*/);
    assert.match(adminBlock, /Cache-Control "no-store, no-cache, must-revalidate"/);

    // SPA /assets/* 与 index.html 缓存策略
    for (const [blkName, blk] of [
      [`${name}:app`, appBlock],
      [`${name}:admin`, adminBlock],
    ]) {
      assert.match(blk, /@spa_assets path \/assets\/\*/, `${blkName} 缺少 @spa_assets`);
      assert.match(blk, /Cache-Control "public, max-age=31536000, immutable"/, `${blkName} 缺少 immutable 长缓存`);
      assert.match(blk, /respond "Not Found" 404/, `${blkName} 缺少缺失分片 404`);
      assert.match(blk, /try_files \{path\} \/index\.html[\s\S]*?Cache-Control "no-cache, must-revalidate"/, `${blkName} 缺少 SPA fallback no-cache`);
    }
  }

  const caddyInfo = pickCaddyImage();
  if (!caddyInfo) return t.skip("当前环境未找到 caddy 镜像");

  // 1. 校验两套模板 caddy validate 通过
  for (const [name, raw] of [
    ["internal", internalRaw],
    ["tls", tlsRaw],
  ]) {
    const rendered = renderTemplate(raw);
    const val = spawnSync(
      "docker",
      ["run", "--rm", "-i", "--entrypoint", caddyInfo.bin, caddyInfo.img, "validate", "--config", "-", "--adapter", "caddyfile"],
      { input: rendered, encoding: "utf8" },
    );
    assert.equal(val.status, 0, `${name} caddy validate 失败:\n${val.stderr}\n${val.stdout}`);
  }

  // 2. 在隔离临时容器中真实启动 internal Caddy 并核验响应码、Cache-Control 与响应体（不映射宿主端口，测完即毁）
  const renderedInternal = renderTemplate(internalRaw, "/srv/linketic/static");
  const cfgB64 = Buffer.from(renderedInternal, "utf8").toString("base64");
  const probeScript = [
    "set -eu",
    "mkdir -p /srv/linketic/static/dashboard/assets /srv/linketic/static/admin/assets /srv/linketic/static/web /tmp/lkc",
    "echo 'DASH_INDEX_HTML_V164' > /srv/linketic/static/dashboard/index.html",
    "echo 'window.__LINKETIC_CONFIG__={app:1};' > /srv/linketic/static/dashboard/runtime-config.js",
    "echo 'console.log(\"dash-chunk\");' > /srv/linketic/static/dashboard/assets/app-abc123.js",
    "echo 'ADMIN_INDEX_HTML_V164' > /srv/linketic/static/admin/index.html",
    "echo 'window.__LINKETIC_CONFIG__={admin:1};' > /srv/linketic/static/admin/runtime-config.js",
    "echo 'console.log(\"admin-chunk\");' > /srv/linketic/static/admin/assets/admin-xyz789.js",
    `echo '${cfgB64}' | base64 -d > /tmp/lkc/Caddyfile`,
    `${caddyInfo.bin} run --config /tmp/lkc/Caddyfile --adapter caddyfile >/tmp/lkc/caddy.log 2>&1 &`,
    "CPID=$!",
    "trap 'kill $CPID 2>/dev/null || true; wait $CPID 2>/dev/null || true' EXIT",
    "i=0; until wget -q -O - http://127.0.0.1:8080/_gw/healthz >/dev/null 2>&1; do i=$((i+1)); [ $i -lt 50 ] || { cat /tmp/lkc/caddy.log >&2; exit 1; }; sleep 0.1; done",
    "req() {",
    "  host=\"$1\"; path=\"$2\"; tag=\"$3\"",
    "  out=$(wget -S -O /tmp/lkc/body --header=\"Host: $host\" \"http://127.0.0.1:8080$path\" 2>&1 || true)",
    "  code=$(printf '%s\\n' \"$out\" | awk '/^  HTTP\\//{c=$2} END{print c}')",
    "  cc=$(printf '%s\\n' \"$out\" | awk 'tolower($0) ~ /^  cache-control:/ {sub(/^[^:]*:[[:space:]]*/, \"\"); gsub(/\\r/, \"\"); print}' | tail -n1)",
    "  body=$(cat /tmp/lkc/body 2>/dev/null || true)",
    "  printf '%s|CODE=%s|CC=%s|BODY=%s\\n' \"$tag\" \"$code\" \"$cc\" \"$(printf '%s' \"$body\" | tr '\\n' ' ')\"",
    "}",
    "req app.acme.example /assets/app-abc123.js DASH_ASSET_OK",
    "req app.acme.example /assets/stale-old.js DASH_ASSET_MISS",
    "req app.acme.example /assets/ DASH_ASSET_DIR",
    "req app.acme.example /settings/profile DASH_SPA",
    "req app.acme.example /runtime-config.js DASH_RC",
    "req app.acme.example /api/v1/staff/me DASH_BLOCK_STAFF",
    "req app.acme.example /_mailpit/ DASH_BLOCK_MAILPIT",
    "req admin.acme.example /assets/admin-xyz789.js ADMIN_ASSET_OK",
    "req admin.acme.example /assets/stale-admin.js ADMIN_ASSET_MISS",
    "req admin.acme.example /assets/ ADMIN_ASSET_DIR",
    "req admin.acme.example /users ADMIN_SPA",
    "req admin.acme.example /runtime-config.js ADMIN_RC",
    "req admin.acme.example /api/v1/links ADMIN_BLOCK_CUST_API",
    "req admin.acme.example /_mailpit/ ADMIN_BLOCK_MAILPIT",
  ].join("\n");

  const httpRes = spawnSync("docker", ["run", "--rm", "--entrypoint", "/bin/sh", caddyInfo.img, "-c", probeScript], {
    encoding: "utf8",
  });
  assert.equal(httpRes.status, 0, `Caddy 隔离 HTTP 实测失败:\n${httpRes.stderr}\n${httpRes.stdout}`);
  const out = httpRes.stdout;

  assert.match(out, /DASH_ASSET_OK\|CODE=200\|CC=public, max-age=31536000, immutable\|BODY=console\.log\("dash-chunk"\);/);
  assert.match(out, /DASH_ASSET_MISS\|CODE=404\|/);
  assert.doesNotMatch(out, /DASH_ASSET_MISS\|.*DASH_INDEX_HTML_V164/);
  assert.match(out, /DASH_ASSET_DIR\|CODE=404\|/);
  assert.doesNotMatch(out, /DASH_ASSET_DIR\|.*DASH_INDEX_HTML_V164/);
  assert.match(out, /DASH_SPA\|CODE=200\|CC=no-cache, must-revalidate\|BODY=DASH_INDEX_HTML_V164/);
  assert.match(out, /DASH_RC\|CODE=200\|CC=no-store, no-cache, must-revalidate\|/);
  assert.match(out, /DASH_BLOCK_STAFF\|CODE=404\|/);
  assert.match(out, /DASH_BLOCK_MAILPIT\|CODE=404\|/);

  assert.match(out, /ADMIN_ASSET_OK\|CODE=200\|CC=public, max-age=31536000, immutable\|BODY=console\.log\("admin-chunk"\);/);
  assert.match(out, /ADMIN_ASSET_MISS\|CODE=404\|/);
  assert.doesNotMatch(out, /ADMIN_ASSET_MISS\|.*ADMIN_INDEX_HTML_V164/);
  assert.match(out, /ADMIN_ASSET_DIR\|CODE=404\|/);
  assert.doesNotMatch(out, /ADMIN_ASSET_DIR\|.*ADMIN_INDEX_HTML_V164/);
  assert.match(out, /ADMIN_SPA\|CODE=200\|CC=no-cache, must-revalidate\|BODY=ADMIN_INDEX_HTML_V164/);
  assert.match(out, /ADMIN_RC\|CODE=200\|CC=no-store, no-cache, must-revalidate\|/);
  assert.match(out, /ADMIN_BLOCK_CUST_API\|CODE=404\|/);
  assert.match(out, /ADMIN_BLOCK_MAILPIT\|CODE=404\|/);
});

test("ClickHouse 24.12 真实 --memory=512m 隔离容器验证：linketic-lowmem.xml 启动、/ping、读写查询与参数校验", (t) => {
  const chImage = "clickhouse/clickhouse-server:24.12-alpine";
  if (!hasDockerCompose() || !hasDockerImage(chImage)) {
    return t.skip("当前环境缺少 docker compose 或 clickhouse/clickhouse-server:24.12-alpine 镜像");
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lk-v164-ch-"));
  const cidName = `lk-v164-ch-probe-${process.pid}`;
  try {
    const composePath = path.join(tmp, "docker-compose.yml");
    fs.writeFileSync(composePath, fs.readFileSync(BASE_COMPOSE, "utf8").replaceAll("__VERSION__", "1.6.4"), "utf8");
    const envFile = path.join(tmp, ".env");
    fs.writeFileSync(envFile, legacyEnvText(), "utf8");

    const cfg = parseComposeJson(composePath, envFile);
    const chSvc = cfg.services.clickhouse;
    // docker compose config --format json 为 round-trip 幂等保留 $$，创建容器时才反转义为单个 $
    const epShell = chSvc.entrypoint[2].replaceAll("$$", "$");
    const epTrail = chSvc.entrypoint.slice(3);

    // 1. 非法非数字参数应快速拦截
    const badRes = spawnSync(
      "docker",
      [
        "run",
        "--rm",
        "-e",
        "CLICKHOUSE_MAX_SERVER_MEMORY_USAGE=320mb",
        "--entrypoint",
        "/bin/sh",
        chImage,
        "-ec",
        epShell,
        ...epTrail,
        "--version",
      ],
      { encoding: "utf8" },
    );
    assert.notEqual(badRes.status, 0, "非法 ClickHouse 内存参数应退出非 0");
    assert.match(badRes.stderr, /无效的 ClickHouse 内存参数/);

    // 2. 透传参数不丢 $1（传 clickhouse-server --version 走 /entrypoint.sh 的 exec "$@" 分支并立即退出）
    const verRes = spawnSync(
      "docker",
      [
        "run",
        "--rm",
        "-e",
        "CLICKHOUSE_DB=linketic_analytics",
        "-e",
        "CLICKHOUSE_USER=linketic",
        "-e",
        "CLICKHOUSE_PASSWORD=test_ch_pw_v164",
        "--entrypoint",
        "/bin/sh",
        chImage,
        "-ec",
        epShell,
        ...epTrail,
        "clickhouse-server",
        "--version",
      ],
      { encoding: "utf8", timeout: 30000 },
    );
    assert.equal(verRes.status, 0, `透传 clickhouse-server --version 失败: ${verRes.stderr}`);
    assert.match(verRes.stdout + verRes.stderr, /ClickHouse server version 24\.12/i);

    // 3. 在 512m 限制下真实启动并执行 /ping、配置核对、建表、写入、聚合查询
    spawnSync("docker", ["rm", "-f", cidName], { encoding: "utf8" });
    const runRes = spawnSync(
      "docker",
      [
        "run",
        "-d",
        "--rm",
        "--name",
        cidName,
        "--memory=512m",
        "-e",
        "CLICKHOUSE_DB=linketic_analytics",
        "-e",
        "CLICKHOUSE_USER=linketic",
        "-e",
        "CLICKHOUSE_PASSWORD=test_ch_pw_v164",
        "-e",
        `CLICKHOUSE_MAX_SERVER_MEMORY_USAGE=${chSvc.environment.CLICKHOUSE_MAX_SERVER_MEMORY_USAGE}`,
        "-e",
        `CLICKHOUSE_MARK_CACHE_SIZE=${chSvc.environment.CLICKHOUSE_MARK_CACHE_SIZE}`,
        "-e",
        `CLICKHOUSE_UNCOMPRESSED_CACHE_SIZE=${chSvc.environment.CLICKHOUSE_UNCOMPRESSED_CACHE_SIZE}`,
        "-e",
        `CLICKHOUSE_MAX_CONCURRENT_QUERIES=${chSvc.environment.CLICKHOUSE_MAX_CONCURRENT_QUERIES}`,
        "-e",
        `CLICKHOUSE_BACKGROUND_POOL_SIZE=${chSvc.environment.CLICKHOUSE_BACKGROUND_POOL_SIZE}`,
        "--entrypoint",
        "/bin/sh",
        chImage,
        "-ec",
        epShell,
        ...epTrail,
      ],
      { encoding: "utf8" },
    );
    assert.equal(runRes.status, 0, `启动 ClickHouse 临时容器失败: ${runRes.stderr}`);

    const chCheckScript = [
      "set -eu",
      // /entrypoint.sh 初始化建库时先起临时子进程再 exec 正式 clickhouse-server（替换 PID 1），故需等 PID 1 变为 clickhouse-server 且 /ping 与目标库均就绪
      "i=0; until (tr '\\0' ' ' < /proc/1/cmdline 2>/dev/null | grep -q 'clickhouse-server') && (wget -q -O - http://127.0.0.1:8123/ping 2>/dev/null | grep -q '^Ok\\.$') && (clickhouse-client -u linketic --password test_ch_pw_v164 -d linketic_analytics -q 'SELECT 1' >/dev/null 2>&1); do i=$((i+1)); [ $i -lt 80 ] || { echo 'CLICKHOUSE_PING_TIMEOUT' >&2; exit 1; }; sleep 0.5; done",
      "echo 'PING_OK'",
      "echo '---XML---'",
      "cat /etc/clickhouse-server/config.d/linketic-lowmem.xml",
      "echo '---CFG_CHECK---'",
      "for k in max_server_memory_usage max_server_memory_usage_to_ram_ratio mark_cache_size uncompressed_cache_size max_concurrent_queries background_pool_size; do",
      "  printf '%s=%s\\n' \"$k\" \"$(clickhouse extract-from-config --config-file /etc/clickhouse-server/config.xml --key=$k)\"",
      "done",
      "echo '---MT_SETTINGS---'",
      "clickhouse-client -u linketic --password test_ch_pw_v164 -q \"SELECT name, value FROM system.merge_tree_settings WHERE name IN ('number_of_free_entries_in_pool_to_lower_max_size_of_merge','number_of_free_entries_in_pool_to_execute_mutation','number_of_free_entries_in_pool_to_execute_optimize_entire_partition') ORDER BY name\"",
      "echo '---SYS_LOGS---'",
      "clickhouse-client -u linketic --password test_ch_pw_v164 -q \"SELECT name FROM system.tables WHERE database = 'system' AND name IN ('trace_log','asynchronous_metric_log','metric_log','opentelemetry_span_log','part_log','processors_profile_log')\"",
      "echo '---RW_TEST---'",
      "clickhouse-client -u linketic --password test_ch_pw_v164 -q \"CREATE TABLE linketic_analytics.v164_probe (id UInt64, v String) ENGINE = MergeTree ORDER BY id\"",
      "clickhouse-client -u linketic --password test_ch_pw_v164 -q \"INSERT INTO linketic_analytics.v164_probe VALUES (1, 'a'), (2, 'b')\"",
      "clickhouse-client -u linketic --password test_ch_pw_v164 -q \"SELECT count() FROM linketic_analytics.v164_probe\"",
    ].join("\n");

    const execRes = spawnSync("docker", ["exec", cidName, "/bin/sh", "-c", chCheckScript], {
      encoding: "utf8",
      timeout: 60000,
    });
    if (execRes.status !== 0) {
      const logs = spawnSync("docker", ["logs", "--tail=80", cidName], { encoding: "utf8" });
      assert.fail(`ClickHouse 隔离验证失败:\nstdout=${execRes.stdout}\nstderr=${execRes.stderr}\nlogs=${logs.stdout}\n${logs.stderr}`);
    }
    const out = execRes.stdout;
    assert.match(out, /PING_OK/);
    assert.match(out, /max_server_memory_usage=335544320/);
    assert.match(out, /max_server_memory_usage_to_ram_ratio=0\.8/);
    assert.match(out, /mark_cache_size=67108864/);
    assert.match(out, /uncompressed_cache_size=33554432/);
    assert.match(out, /max_concurrent_queries=24/);
    assert.match(out, /background_pool_size=4/);
    assert.match(out, /number_of_free_entries_in_pool_to_execute_mutation\t4/);
    assert.match(out, /number_of_free_entries_in_pool_to_execute_optimize_entire_partition\t4/);
    assert.match(out, /number_of_free_entries_in_pool_to_lower_max_size_of_merge\t4/);
    const sysLogsSection = out.slice(out.indexOf("---SYS_LOGS---") + 14, out.indexOf("---RW_TEST---")).trim();
    assert.equal(sysLogsSection, "", `高内存诊断表应已关闭，实际仍存在: ${sysLogsSection}`);
    const rwSection = out.slice(out.indexOf("---RW_TEST---") + 13).trim();
    assert.equal(rwSection, "2", `ClickHouse 读写聚合预期 2，实际: ${rwSection}`);
  } finally {
    spawnSync("docker", ["rm", "-f", cidName], { encoding: "utf8" });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
