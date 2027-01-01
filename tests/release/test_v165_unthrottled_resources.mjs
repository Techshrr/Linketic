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
const ENTRYPOINT_SH = path.join(ROOT, "ops", "docker", "entrypoint.sh");
const DOCKER_CTL_SH = path.join(ROOT, "ops", "docker", "base", "docker-ctl.sh");

function hasDockerCompose() {
  const res = spawnSync("docker", ["compose", "version"], { encoding: "utf8" });
  return res.status === 0;
}

function hasDockerImage(img) {
  const res = spawnSync("docker", ["image", "inspect", img], { encoding: "utf8" });
  return res.status === 0;
}

function findBash() {
  for (const candidate of ["D:\\Git\\bin\\bash.exe", "bash"]) {
    const res = spawnSync(candidate, ["-c", "echo ok"], { encoding: "utf8" });
    if (res.status === 0) return candidate;
  }
  return null;
}

function writeTmpComposeAndEnv(extraEnvLines = []) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lk-v165-"));
  const version = fs.readFileSync(path.join(ROOT, "VERSION"), "utf8").trim();
  const composePath = path.join(tmp, "docker-compose.yml");
  fs.writeFileSync(composePath, fs.readFileSync(BASE_COMPOSE, "utf8").replaceAll("__VERSION__", version), "utf8");
  const envPath = path.join(tmp, ".env");
  fs.writeFileSync(
    envPath,
    [
      "COMPOSE_PROJECT_NAME=lk_v165_probe",
      "COMPOSE_PROFILES=builtin-postgres,builtin-redis,builtin-clickhouse,builtin-storage",
      "POSTGRES_USER=lk_probe",
      "POSTGRES_DB=lk_probe_db",
      "POSTGRES_PASSWORD=SECRET_PG_PW_DO_NOT_LEAK_9981",
      "REDIS_PASSWORD=SECRET_RD_PW_DO_NOT_LEAK_9982",
      "CLICKHOUSE_PASSWORD=SECRET_CH_PW_DO_NOT_LEAK_9983",
      "MINIO_ROOT_USER=lk_probe_s3",
      "MINIO_ROOT_PASSWORD=SECRET_MN_PW_DO_NOT_LEAK_9984",
      "SESSION_SECRET=SECRET_SESSION_DO_NOT_LEAK_9985_0123456789",
      "FIELD_ENCRYPTION_KEY=abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
      "ANALYTICS_DAILY_KEY=SECRET_ANALYTICS_DO_NOT_LEAK_9986_012345",
      "POSTGRES_DSN=postgres://lk_probe:SECRET_PG_PW_DO_NOT_LEAK_9981@postgres:5432/lk_probe_db?sslmode=disable",
      "WEB_ORIGIN=https://www.acme.example",
      "APP_ORIGIN=https://app.acme.example",
      "STAFF_ORIGIN=https://admin.acme.example",
      "SHORT_HOST=s.acme.example",
      "FILE_HOST=f.acme.example",
      ...extraEnvLines,
    ].join("\n") + "\n",
    "utf8",
  );
  return { tmp, composePath, envPath };
}

function parseComposeJson(composePath, envPath) {
  const res = spawnSync(
    "docker",
    ["compose", "-f", composePath, "--env-file", envPath, "config", "--format", "json"],
    { encoding: "utf8", env: { ...process.env, ENV_FILE: envPath } },
  );
  assert.equal(res.status, 0, `docker compose config 失败: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

function runPgAndReadSettings({ name, extraDockerArgs = [], env = [], epShell, epTrail }) {
  spawnSync("docker", ["rm", "-f", name], { encoding: "utf8" });
  const args = [
    "run",
    "-d",
    "--rm",
    "--name",
    name,
    "--shm-size=256m",
    ...extraDockerArgs,
    "-e",
    "POSTGRES_USER=lk_probe",
    "-e",
    "POSTGRES_PASSWORD=probe_pw",
    "-e",
    "POSTGRES_DB=lk_probe_db",
    ...env.flatMap(([k, v]) => ["-e", `${k}=${v}`]),
    "--entrypoint",
    "/bin/sh",
    "postgres:16-alpine",
    "-ec",
    epShell,
    ...epTrail,
  ];
  const run = spawnSync("docker", args, { encoding: "utf8" });
  assert.equal(run.status, 0, `启动 PG ${name} 失败: ${run.stderr}`);

  const queryScript = [
    "set -eu",
    "i=0; until pg_isready -h 127.0.0.1 -U lk_probe -d lk_probe_db >/dev/null 2>&1; do i=$((i+1)); [ $i -lt 60 ] || { echo PG_TIMEOUT >&2; exit 1; }; sleep 0.5; done",
    "PGPASSWORD=probe_pw psql -h 127.0.0.1 -U lk_probe -d lk_probe_db -Atc \"SELECT name || '=' || setting || COALESCE(' ' || unit, '') FROM pg_settings WHERE name IN ('shared_buffers','work_mem','maintenance_work_mem','effective_cache_size','max_connections','max_worker_processes','max_parallel_workers','max_parallel_workers_per_gather') ORDER BY name\"",
    "PGPASSWORD=probe_pw psql -h 127.0.0.1 -U lk_probe -d lk_probe_db -Atc \"CREATE TABLE t_probe(id int primary key, val text); INSERT INTO t_probe VALUES (1,'ok'); SELECT val FROM t_probe WHERE id=1;\"",
  ].join("\n");
  const exec = spawnSync("docker", ["exec", name, "/bin/sh", "-c", queryScript], {
    encoding: "utf8",
    timeout: 60000,
  });
  if (exec.status !== 0) {
    const logs = spawnSync("docker", ["logs", "--tail=60", name], { encoding: "utf8" });
    assert.fail(`PG ${name} 验证失败:\nstdout=${exec.stdout}\nstderr=${exec.stderr}\nlogs=${logs.stdout}\n${logs.stderr}`);
  }
  const kv = {};
  for (const line of exec.stdout.trim().split(/\r?\n/)) {
    const idx = line.indexOf("=");
    if (idx > 0) kv[line.slice(0, idx)] = line.slice(idx + 1).trim();
  }
  assert.ok(exec.stdout.trim().endsWith("\nok"), `PG ${name} 读写未返回 ok:\n${exec.stdout}`);
  return kv;
}

function parsePgBytesMB(pgSettingStr) {
  const m = String(pgSettingStr).match(/^(\d+)\s+(8kB|kB|MB|GB|B)?$/);
  assert.ok(m, `无法解析 PG 大小字符串: ${pgSettingStr}`);
  const n = Number(m[1]);
  const unit = m[2] || "B";
  if (unit === "8kB") return (n * 8) / 1024;
  if (unit === "kB") return n / 1024;
  if (unit === "MB") return n;
  if (unit === "GB") return n * 1024;
  return n / (1024 * 1024);
}

test("ops/docker/entrypoint.sh: 支持角色专属 *_GOMEMLIMIT、空值自动 unset 且零 CRLF", () => {
  const raw = fs.readFileSync(ENTRYPOINT_SH, "utf8");
  assert.equal(raw.includes("\r"), false, "entrypoint.sh 必须保持纯 LF");
  assert.equal((raw.match(/^case "\$\{ROLE\}" in$/gm) || []).length, 1, "顶部不得重复出现 case \"${ROLE}\" in 以免干扰函数截取");
  assert.match(raw, /core-api\) role_mem="\$\{CORE_API_GOMEMLIMIT:-\}" ;;/);
  assert.match(raw, /elif \[\[ -z "\$\{GOMEMLIMIT:-\}" \]\]; then\n    unset GOMEMLIMIT\n  fi/);
  const bash = findBash();
  if (bash) {
    const res = spawnSync(bash, ["-n", ENTRYPOINT_SH], { encoding: "utf8" });
    assert.equal(res.status, 0, `entrypoint.sh 语法检查失败: ${res.stderr}`);
    const ctlRes = spawnSync(bash, ["-n", DOCKER_CTL_SH], { encoding: "utf8" });
    assert.equal(ctlRes.status, 0, `docker-ctl.sh 语法检查失败: ${ctlRes.stderr}`);
  }
});

test("PostgreSQL 真实容器开机自适配：无硬限默认 / 512m 极端小机 / 2C2G / 非对称算式 / 覆写与注入拦截", (t) => {
  if (!hasDockerCompose() || !hasDockerImage("postgres:16-alpine")) {
    return t.skip("当前环境缺少 docker compose 或 postgres:16-alpine 镜像");
  }
  const { tmp, composePath, envPath } = writeTmpComposeAndEnv();
  const names = [
    `lk-v165-pg-def-${process.pid}`,
    `lk-v165-pg-512m-${process.pid}`,
    `lk-v165-pg-2c2g-${process.pid}`,
    `lk-v165-pg-ov-${process.pid}`,
  ];
  try {
    const cfg = parseComposeJson(composePath, envPath);
    const pgSvc = cfg.services.postgres;
    const epShell = pgSvc.entrypoint[2].replaceAll("$$", "$");
    const epTrail = pgSvc.entrypoint.slice(3);

    // 1. 注入与非法参数拦截 + 冲突参数拦截（不传 --version，避免命中版本短路；不传 POSTGRES_PASSWORD，即使误放行也会立刻退出不挂起）
    for (const [envKey, envVal, pattern] of [
      ["POSTGRES_SHARED_BUFFERS", "128MB; rm -rf /", /无效的 PostgreSQL 内存参数/],
      ["POSTGRES_SHARED_BUFFERS", "128MB\nfoo", /无效的 PostgreSQL 内存参数/],
      ["POSTGRES_SHARED_BUFFERS", "512m", /无效的 PostgreSQL 内存参数/],
      ["POSTGRES_SHARED_BUFFERS", "0MB", /无效的 PostgreSQL 内存参数/],
      ["POSTGRES_MAX_CONNECTIONS", "08", /无效的 PostgreSQL 整数参数/],
      ["POSTGRES_MAX_CONNECTIONS", "abc", /无效的 PostgreSQL 整数参数/],
      ["POSTGRES_MAX_CONNECTIONS", "5", /必须 >= 10/],
    ]) {
      const bad = spawnSync(
        "docker",
        [
          "run", "--rm", "-e", `${envKey}=${envVal}`,
          "--entrypoint", "/bin/sh", "postgres:16-alpine", "-ec", epShell, ...epTrail,
        ],
        { encoding: "utf8" },
      );
      assert.notEqual(bad.status, 0, `${envKey}=${envVal} 应拒绝启动`);
      assert.match(bad.stderr, pattern);
    }

    const conflict = spawnSync(
      "docker",
      [
        "run", "--rm",
        "-e", "POSTGRES_MAX_WORKER_PROCESSES=4",
        "-e", "POSTGRES_MAX_PARALLEL_WORKERS=6",
        "--entrypoint", "/bin/sh", "postgres:16-alpine", "-ec", epShell, ...epTrail,
      ],
      { encoding: "utf8" },
    );
    assert.notEqual(conflict.status, 0, "显式 mpw > mwp 应拒绝启动");
    assert.match(conflict.stderr, /不能大于 POSTGRES_MAX_WORKER_PROCESSES/);

    // 透传非 postgres 命令不丢失参数
    const ver = spawnSync(
      "docker",
      [
        "run", "--rm", "--entrypoint", "/bin/sh", "postgres:16-alpine",
        "-ec", epShell, ...epTrail, "postgres", "--version",
      ],
      { encoding: "utf8" },
    );
    assert.equal(ver.status, 0, `透传 postgres --version 失败: ${ver.stderr}`);
    assert.match(ver.stdout, /postgres \(PostgreSQL\) 16/i);

    // 2. 无 64G 封顶公式多规格校验（提取真实脚本末尾启动行并在容器内替身执行，不改动生产 YAML）
    const replaced = epShell.replace(
      /exec docker-entrypoint\.sh postgres \\\s*\n[\s\S]*$/,
      'printf "RESULT|%s|%s|%s|%s|%s|%s|%s|%s\\n" "$sb" "$wm" "$mwm" "$ecs" "$mc" "$mwp" "$mpw" "$mpwg"\n',
    );
    assert.ok(replaced.includes("RESULT|"), "未能定位 postgres 入口最终 exec 行");
    const formulaCases = [
      { label: "2C2G", mem: 2048, cpu: 2, want: "512MB|8MB|128MB|1536MB|200|8|2|2" },
      { label: "2C4G", mem: 4096, cpu: 2, want: "1024MB|16MB|256MB|3072MB|200|8|2|2" },
      { label: "2C8G", mem: 8192, cpu: 2, want: "2048MB|32MB|512MB|6144MB|200|8|2|2" },
      { label: "4C12G", mem: 12288, cpu: 4, want: "3072MB|48MB|768MB|9216MB|400|8|4|2" },
      { label: "8C16G", mem: 16384, cpu: 8, want: "4096MB|64MB|1024MB|12288MB|800|8|8|4" },
      { label: "96C128G", mem: 131072, cpu: 96, want: "32768MB|128MB|4096MB|98304MB|2000|64|32|8" },
    ];
    for (const fc of formulaCases) {
      const simScript = replaced
        .replace(
          'host_kb="$(awk \'/^MemTotal:/ {print $2; exit}\' /proc/meminfo 2>/dev/null || true)"',
          `host_kb=${fc.mem * 1024}`,
        )
        .replace('if [ -r /sys/fs/cgroup/memory.max ]; then', 'if false; then')
        .replace('elif [ -r /sys/fs/cgroup/memory/memory.limit_in_bytes ]; then', 'elif false; then')
        .replace('cpus="$(nproc 2>/dev/null || echo 1)"', `cpus=${fc.cpu}`)
        .replace('if [ -r /sys/fs/cgroup/cpu.max ]; then', 'if false; then')
        .replace('elif [ -r /sys/fs/cgroup/cpu/cpu.cfs_quota_us ] && [ -r /sys/fs/cgroup/cpu/cpu.cfs_period_us ]; then', 'elif false; then');
      const sim = spawnSync(
        "docker",
        ["run", "--rm", "--entrypoint", "/bin/sh", "postgres:16-alpine", "-ec", simScript, ...epTrail],
        { encoding: "utf8" },
      );
      assert.equal(sim.status, 0, `${fc.label} 算式验证失败: ${sim.stderr}`);
      assert.equal(sim.stdout.trim(), `RESULT|${fc.want}`, `${fc.label} 算式输出不符`);
    }

    // 3. 默认无硬限真实容器启动
    const hostInfo = spawnSync("docker", ["info", "--format", "{{.NCPU}}|{{.MemTotal}}"], { encoding: "utf8" });
    assert.equal(hostInfo.status, 0);
    const [hostCpusStr, hostMemBytesStr] = hostInfo.stdout.trim().split("|");
    const hostCpus = Number(hostCpusStr);
    const hostAvailMb = Math.floor(Number(hostMemBytesStr) / 1048576);
    const defKv = runPgAndReadSettings({ name: names[0], epShell, epTrail });
    const expectedSbMb = Math.max(128, Math.floor(hostAvailMb / 4));
    assert.ok(
      Math.abs(parsePgBytesMB(defKv.shared_buffers) - expectedSbMb) <= 2,
      `默认 shared_buffers 期望 ≈${expectedSbMb}MB，实际 ${defKv.shared_buffers}`,
    );
    assert.equal(Number(defKv.max_connections), Math.min(2000, Math.max(200, hostCpus * 100)));
    assert.ok(Number(defKv.max_parallel_workers) >= 2);

    // 4. --memory=512m --cpus=2 极端小内存 cgroup 实测
    const smallKv = runPgAndReadSettings({
      name: names[1],
      extraDockerArgs: ["--memory=512m", "--cpus=2"],
      epShell,
      epTrail,
    });
    assert.equal(parsePgBytesMB(smallKv.shared_buffers), 128, "512m cgroup 应收敛为 128MB");
    assert.equal(parsePgBytesMB(smallKv.effective_cache_size), 384, "512m cgroup effective_cache_size 应为 384MB");
    assert.equal(parsePgBytesMB(smallKv.work_mem), 4, "512m cgroup work_mem 应为 4MB");
    assert.equal(parsePgBytesMB(smallKv.maintenance_work_mem), 32, "512m cgroup maintenance_work_mem 应为 32MB");
    assert.equal(Number(smallKv.max_connections), 200);
    assert.equal(Number(smallKv.max_parallel_workers), 2);

    // 5. --memory=2g --cpus=2 模拟 2C2G 实测
    const c2g2Kv = runPgAndReadSettings({
      name: names[2],
      extraDockerArgs: ["--memory=2g", "--cpus=2"],
      epShell,
      epTrail,
    });
    assert.equal(parsePgBytesMB(c2g2Kv.shared_buffers), 512, "2C2G shared_buffers 应为 512MB");
    assert.equal(parsePgBytesMB(c2g2Kv.effective_cache_size), 1536, "2C2G effective_cache_size 应为 1536MB");
    assert.equal(parsePgBytesMB(c2g2Kv.work_mem), 8, "2C2G work_mem 应为 8MB");
    assert.equal(parsePgBytesMB(c2g2Kv.maintenance_work_mem), 128, "2C2G maintenance_work_mem 应为 128MB");
    assert.equal(Number(c2g2Kv.max_connections), 200);
    assert.equal(Number(c2g2Kv.max_parallel_workers_per_gather), 2);

    // 6. 显式覆写实测（并测试显式调大 mpw 自动抬升未显式指定的 mwp）
    const ovKv = runPgAndReadSettings({
      name: names[3],
      extraDockerArgs: ["--memory=2g", "--cpus=2"],
      env: [
        ["POSTGRES_SHARED_BUFFERS", "384MB"],
        ["POSTGRES_MAX_CONNECTIONS", "333"],
        ["POSTGRES_MAX_PARALLEL_WORKERS", "10"],
      ],
      epShell,
      epTrail,
    });
    assert.equal(parsePgBytesMB(ovKv.shared_buffers), 384);
    assert.equal(Number(ovKv.max_connections), 333);
    assert.equal(Number(ovKv.max_parallel_workers), 10);
    assert.equal(Number(ovKv.max_worker_processes), 10);
  } finally {
    spawnSync("docker", ["rm", "-f", ...names], { encoding: "utf8" });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Redis 7 真实容器：默认不设 maxmemory 上限 + 保留 noeviction/AOF + 显式覆写与密码生效", (t) => {
  if (!hasDockerCompose() || !hasDockerImage("redis:7-alpine")) {
    return t.skip("当前环境缺少 docker compose 或 redis:7-alpine 镜像");
  }
  const { tmp, composePath, envPath } = writeTmpComposeAndEnv();
  const cDef = `lk-v165-rd-def-${process.pid}`;
  const cOv = `lk-v165-rd-ov-${process.pid}`;
  try {
    const cfg = parseComposeJson(composePath, envPath);
    const rdCmd = cfg.services.redis.command.map((s) => s.replaceAll("$$", "$"));

    // 默认无锁
    spawnSync("docker", ["rm", "-f", cDef], { encoding: "utf8" });
    const r1 = spawnSync(
      "docker",
      ["run", "-d", "--rm", "--name", cDef, "redis:7-alpine", ...rdCmd],
      { encoding: "utf8" },
    );
    assert.equal(r1.status, 0, r1.stderr);
    const q1 = spawnSync(
      "docker",
      [
        "exec", cDef, "sh", "-c",
        "i=0; until redis-cli ping 2>/dev/null | grep -q PONG; do i=$((i+1)); [ $i -lt 30 ] || exit 1; sleep 0.2; done; redis-cli CONFIG GET maxmemory maxmemory-policy appendonly",
      ],
      { encoding: "utf8" },
    );
    assert.equal(q1.status, 0, `${q1.stderr}\n${q1.stdout}`);
    assert.match(q1.stdout, /^maxmemory\n0$/m);
    assert.match(q1.stdout, /^maxmemory-policy\nnoeviction$/m);
    assert.match(q1.stdout, /^appendonly\nyes$/m);

    // 显式覆写 0 + 含空格密码（验证 set -- 安全透传）
    spawnSync("docker", ["rm", "-f", cOv], { encoding: "utf8" });
    const r2 = spawnSync(
      "docker",
      [
        "run", "-d", "--rm", "--name", cOv,
        "-e", "REDIS_MAXMEMORY=0",
        "-e", "REDIS_PASSWORD=probe redis pw space",
        "redis:7-alpine", ...rdCmd,
      ],
      { encoding: "utf8" },
    );
    assert.equal(r2.status, 0, r2.stderr);
    const q2 = spawnSync(
      "docker",
      [
        "exec", cOv, "sh", "-c",
        "i=0; until redis-cli -a 'probe redis pw space' --no-auth-warning ping 2>/dev/null | grep -q PONG; do i=$((i+1)); [ $i -lt 30 ] || exit 1; sleep 0.2; done; redis-cli -a 'probe redis pw space' --no-auth-warning CONFIG GET maxmemory maxmemory-policy",
      ],
      { encoding: "utf8" },
    );
    assert.equal(q2.status, 0, `${q2.stderr}\n${q2.stdout}`);
    assert.match(q2.stdout, /^maxmemory\n0$/m);
    assert.match(q2.stdout, /^maxmemory-policy\nnoeviction$/m);

    // 显式数值 maxmemory 覆写生效
    spawnSync("docker", ["rm", "-f", cOv], { encoding: "utf8" });
    const r3 = spawnSync(
      "docker",
      [
        "run", "-d", "--rm", "--name", cOv,
        "-e", "REDIS_MAXMEMORY=256mb",
        "-e", "REDIS_PASSWORD=probe_redis_pw",
        "redis:7-alpine", ...rdCmd,
      ],
      { encoding: "utf8" },
    );
    assert.equal(r3.status, 0, r3.stderr);
    const q3 = spawnSync(
      "docker",
      [
        "exec", cOv, "sh", "-c",
        "i=0; until redis-cli -a probe_redis_pw --no-auth-warning ping 2>/dev/null | grep -q PONG; do i=$((i+1)); [ $i -lt 30 ] || exit 1; sleep 0.2; done; redis-cli -a probe_redis_pw --no-auth-warning CONFIG GET maxmemory maxmemory-policy",
      ],
      { encoding: "utf8" },
    );
    assert.equal(q3.status, 0, `${q3.stderr}\n${q3.stdout}`);
    assert.match(q3.stdout, /^maxmemory\n268435456$/m);
    assert.match(q3.stdout, /^maxmemory-policy\nnoeviction$/m);
  } finally {
    spawnSync("docker", ["rm", "-f", cDef, cOv], { encoding: "utf8" });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("MinIO 真实容器：默认空 GOMEMLIMIT 与空 MINIO_API_REQUESTS_MAX 正常启动并 ready", (t) => {
  const minioImg = "cgr.dev/chainguard/minio@sha256:c993248207127cc1e7d551822093bfc1c23b11b23fa27dea9b97544de95571b7";
  if (!hasDockerImage(minioImg)) return t.skip("当前环境未找到内置 MinIO 镜像");
  const cid = `lk-v165-minio-${process.pid}`;
  try {
    spawnSync("docker", ["rm", "-f", cid], { encoding: "utf8" });
    const run = spawnSync(
      "docker",
      [
        "run", "-d", "--rm", "--name", cid,
        "-e", "MINIO_ROOT_USER=probe_mn_user",
        "-e", "MINIO_ROOT_PASSWORD=probe_mn_pass_12345",
        "-e", "GOMEMLIMIT=",
        "-e", "MINIO_API_REQUESTS_MAX=",
        minioImg, "server", "/tmp/data", "--console-address", ":9001",
      ],
      { encoding: "utf8" },
    );
    assert.equal(run.status, 0, run.stderr);
    const ready = spawnSync(
      "docker",
      [
        "exec", cid, "sh", "-c",
        "i=0; until mc ready local >/dev/null 2>&1; do i=$((i+1)); [ $i -lt 40 ] || exit 1; sleep 0.25; done; echo MINIO_READY",
      ],
      { encoding: "utf8", timeout: 30000 },
    );
    assert.equal(ready.status, 0, `${ready.stderr}\n${ready.stdout}`);
    assert.match(ready.stdout, /MINIO_READY/);
  } finally {
    spawnSync("docker", ["rm", "-f", cid], { encoding: "utf8" });
  }
});

test("docker-ctl.sh resources: 默认无锁提示、显式覆写回显与严格密钥脱敏红线", (t) => {
  const bash = findBash();
  if (!bash || !hasDockerCompose()) return t.skip("当前环境缺少 bash 或 docker compose");
  const { tmp, composePath, envPath } = writeTmpComposeAndEnv();
  try {
    const res1 = spawnSync(
      bash,
      [DOCKER_CTL_SH, "resources"],
      {
        encoding: "utf8",
        env: { ...process.env, COMPOSE_FILE: composePath, ENV_FILE: envPath },
      },
    );
    assert.equal(res1.status, 0, `resources 默认模式失败: ${res1.stderr}\n${res1.stdout}`);
    assert.match(res1.stdout, /宿主机 Docker 真实硬件规格/);
    assert.match(res1.stdout, /默认无锁满血自适应模式/);
    assert.doesNotMatch(res1.stdout, /openforum/i, "不得泄露宿主机其他无关项目容器");
    for (const secret of [
      "SECRET_PG_PW_DO_NOT_LEAK_9981",
      "SECRET_RD_PW_DO_NOT_LEAK_9982",
      "SECRET_CH_PW_DO_NOT_LEAK_9983",
      "SECRET_MN_PW_DO_NOT_LEAK_9984",
      "SECRET_SESSION_DO_NOT_LEAK_9985",
      "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
      "SECRET_ANALYTICS_DO_NOT_LEAK_9986",
    ]) {
      assert.equal(res1.stdout.includes(secret), false, `resources 输出严禁泄露秘密: ${secret}`);
      assert.equal(res1.stderr.includes(secret), false, `resources stderr 严禁泄露秘密: ${secret}`);
    }

    // 追加显式覆写后，应精确回显白名单覆写项且仍零泄露
    fs.appendFileSync(envPath, "POSTGRES_SHARED_BUFFERS=2048MB\nREDIS_MAXMEMORY=512mb\n", "utf8");
    const res2 = spawnSync(
      bash,
      [DOCKER_CTL_SH, "resources"],
      {
        encoding: "utf8",
        env: { ...process.env, COMPOSE_FILE: composePath, ENV_FILE: envPath },
      },
    );
    assert.equal(res2.status, 0, `resources 覆写模式失败: ${res2.stderr}\n${res2.stdout}`);
    assert.match(res2.stdout, /POSTGRES_SHARED_BUFFERS=2048MB/);
    assert.match(res2.stdout, /REDIS_MAXMEMORY=512mb/);
    assert.equal(res2.stdout.includes("SECRET_PG_PW_DO_NOT_LEAK_9981"), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
