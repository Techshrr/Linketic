import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..", "..");
const UPGRADE_SCRIPT = path.join(ROOT, "ops", "upgrade", "linketic-upgrade.sh");
const LINKETICCTL_SCRIPT = path.join(ROOT, "ops", "linketicctl");
const DOCKER_CTL_SCRIPT = path.join(ROOT, "ops", "docker", "base", "docker-ctl.sh");

function findBash() {
  const candidates =
    process.platform === "win32"
      ? [
          "D:\\Git\\usr\\bin\\bash.exe",
          "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
          "C:\\Program Files (x86)\\Git\\usr\\bin\\bash.exe",
          "D:\\Git\\bin\\bash.exe",
          "C:\\Program Files\\Git\\bin\\bash.exe",
          "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
        ]
      : ["/bin/bash", "/usr/bin/bash", "bash"];
  for (const c of candidates) {
    if (c === "bash" || fs.existsSync(c)) {
      try {
        execFileSync(c, ["--noprofile", "--norc", "-c", "echo ok"], { stdio: "pipe" });
        return c;
      } catch {
        // 跳过不可用 bash
      }
    }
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

function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function writeOctal(buf, offset, length, value) {
  const oct = value.toString(8).padStart(length - 1, "0");
  buf.write(oct, offset, length - 1, "ascii");
  buf[offset + length - 1] = 0;
}

// 纯 Node 生成标准 POSIX ustar tar.gz，可精确构造普通文件、目录、软链、硬链、绝对路径与 .. 路径穿越条目
function buildTarGz(outPath, entries) {
  const chunks = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512, 0);
    const name = entry.name;
    const type = entry.type || "file"; // file | dir | symlink | hardlink
    const dataBuf =
      type === "file"
        ? Buffer.isBuffer(entry.content)
          ? entry.content
          : Buffer.from(entry.content ?? "", "utf8")
        : Buffer.alloc(0);

    const nameBytes = Buffer.from(name, "utf8");
    assert.ok(nameBytes.length <= 100, `tar entry name too long: ${name}`);
    nameBytes.copy(header, 0);

    const mode = entry.mode ?? (type === "dir" ? 0o755 : type === "symlink" ? 0o777 : 0o644);
    writeOctal(header, 100, 8, mode);
    writeOctal(header, 108, 8, 0);
    writeOctal(header, 116, 8, 0);
    writeOctal(header, 124, 12, type === "file" ? dataBuf.length : 0);
    writeOctal(header, 136, 12, 1700000000);

    // checksum 占位 8 个空格
    header.fill(0x20, 148, 156);

    const typeFlag = type === "dir" ? "5" : type === "symlink" ? "2" : type === "hardlink" ? "1" : "0";
    header.write(typeFlag, 156, 1, "ascii");

    if (entry.linkname) {
      const linkBytes = Buffer.from(entry.linkname, "utf8");
      assert.ok(linkBytes.length <= 100, `tar linkname too long: ${entry.linkname}`);
      linkBytes.copy(header, 157);
    }

    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    header.write("root", 265, 4, "ascii");
    header.write("root", 297, 4, "ascii");

    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i];
    const chk = sum.toString(8).padStart(6, "0");
    header.write(chk, 148, 6, "ascii");
    header[154] = 0;
    header[155] = 0x20;

    chunks.push(header);
    if (type === "file" && dataBuf.length > 0) {
      chunks.push(dataBuf);
      const rem = dataBuf.length % 512;
      if (rem !== 0) chunks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  fs.writeFileSync(outPath, zlib.gzipSync(Buffer.concat(chunks)));
}

function writeExe(dir, name, content) {
  const full = path.join(dir, name);
  const shebang = process.platform === "win32" ? "#!/usr/bin/bash" : "#!/usr/bin/env bash";
  const normalized = content.replace(/\r\n/g, "\n").replace(/^#!\/usr\/bin\/env bash\n/, `${shebang}\n`);
  fs.writeFileSync(full, normalized, { encoding: "utf8", mode: 0o755 });
  return full;
}

function runBash(bashBin, args, opts = {}) {
  const { timeout = 90000, encoding = "utf8", ...rest } = opts;
  return new Promise((resolve) => {
    const child = spawn(bashBin, args, { ...rest, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeout);
    child.stdout.setEncoding(encoding);
    child.stderr.setEncoding(encoding);
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ status: null, stdout, stderr, error: err });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({
        status: timedOut ? null : code,
        signal,
        stdout,
        stderr,
        error: timedOut ? new Error(`ETIMEDOUT after ${timeout}ms`) : undefined,
      });
    });
  });
}

function makeRouteCtlContent(composeFileName) {
  return fs
    .readFileSync(DOCKER_CTL_SCRIPT, "utf8")
    .replace(
      'COMPOSE_FILE="${COMPOSE_FILE:-${SCRIPT_DIR}/docker-compose.yml}"',
      `COMPOSE_FILE="\${COMPOSE_FILE:-\${SCRIPT_DIR}/${composeFileName}}"`,
    );
}

function makeValidBundleEntries(ver = "1.5.5") {
  return [
    { name: "linux/", type: "dir" },
    { name: "linux/docker-compose.yml", content: `# linux v${ver}\nservices: {}\n` },
    { name: "linux/docker-compose.gateway.yml", content: `# gw v${ver}\nservices: {}\n` },
    { name: "linux/.env.example", content: `LINKETIC_IMAGE=linketic/linketic:${ver}\n` },
    { name: "linux/docker-ctl.sh", content: makeRouteCtlContent("docker-compose.yml"), mode: 0o755 },
    { name: "bt/", type: "dir" },
    { name: "bt/docker-compose.bt.yml", content: `# bt v${ver}\nservices: {}\n` },
    { name: "bt/.env.example", content: `LINKETIC_IMAGE=linketic/linketic:${ver}\n` },
    { name: "bt/docker-ctl.sh", content: makeRouteCtlContent("docker-compose.bt.yml"), mode: 0o755 },
    { name: "bt/nginx/", type: "dir" },
    { name: "bt/nginx/site.conf", content: `# nginx v${ver}\n` },
    { name: "1panel/", type: "dir" },
    { name: "1panel/docker-compose.1panel.yml", content: `# 1panel v${ver}\nservices: {}\n` },
    { name: "1panel/.env.example", content: `LINKETIC_IMAGE=linketic/linketic:${ver}\n` },
    { name: "1panel/docker-ctl.sh", content: makeRouteCtlContent("docker-compose.1panel.yml"), mode: 0o755 },
    { name: "1panel/openresty/", type: "dir" },
    { name: "1panel/openresty/site.conf", content: `# openresty v${ver}\n` },
  ];
}

function createReleaseArtifacts(dir, ver = "1.5.5", extraBundleEntries = [], imagesContent = "fake-image-tar-payload\n") {
  fs.mkdirSync(dir, { recursive: true });
  const bundleName = `linketic-v${ver}-docker-bundle.tar.gz`;
  const imagesName = `linketic-v${ver}-docker-images-amd64.tar.gz`;
  const bundlePath = path.join(dir, bundleName);
  const imagesPath = path.join(dir, imagesName);
  const checksumsPath = path.join(dir, "SHA256SUMS");

  buildTarGz(bundlePath, [...makeValidBundleEntries(ver), ...extraBundleEntries]);
  fs.writeFileSync(imagesPath, imagesContent, "utf8");
  const bundleSha = sha256File(bundlePath);
  const imagesSha = sha256File(imagesPath);
  fs.writeFileSync(checksumsPath, `${bundleSha}  ${bundleName}\n${imagesSha}  ${imagesName}\n`, "utf8");
  return { bundleName, imagesName, bundlePath, imagesPath, checksumsPath, bundleSha, imagesSha };
}

test("三个运维脚本均保持纯 LF，且 docker-ctl.sh 绝不含 --ignore-missing", () => {
  for (const file of [UPGRADE_SCRIPT, LINKETICCTL_SCRIPT, DOCKER_CTL_SCRIPT]) {
    const content = fs.readFileSync(file, "utf8");
    assert.ok(!content.includes("\r"), `${path.basename(file)} 不得包含 CRLF`);
  }
  const dockerCtl = fs.readFileSync(DOCKER_CTL_SCRIPT, "utf8");
  assert.ok(!dockerCtl.includes("--ignore-missing"), "docker-ctl.sh 严禁使用 --ignore-missing");
  assert.match(dockerCtl, /strict_verify_checksum_pair/);
  assert.match(dockerCtl, /verify-release-files\)/);
  assert.match(dockerCtl, /upgrade-local\)/);
});

test("复现 sha256sum -c --ignore-missing 漏检风险，并验证 verify-release-files 严格拦截", (t) => {
  const bashBin = findBash();
  if (!bashBin) return t.skip("未检测到可用 POSIX bash");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lk-v155-verify-"));
  try {
    const rel = createReleaseArtifacts(path.join(tmp, "release"), "1.5.5");
    const env = { ...process.env, PATH: gitBashPath(bashBin), BASH_ENV: "" };

    // 1. 先复现旧风险：SHA256SUMS 只列 bundle（缺少 images），sha256sum -c --ignore-missing 仍返回 0！
    const onlyBundleSums = path.join(tmp, "only-bundle.sums");
    fs.writeFileSync(onlyBundleSums, `${rel.bundleSha}  ${rel.bundleName}\n`, "utf8");
    const vulnRes = spawnSync(
      bashBin,
      ["--noprofile", "--norc", "-c", `cd "${toPosix(path.dirname(rel.bundlePath))}" && sha256sum -c --ignore-missing "${toPosix(onlyBundleSums)}"`],
      { env, encoding: "utf8" },
    );
    assert.equal(vulnRes.status, 0, "预期复现 sha256sum -c --ignore-missing 在缺失 images 条目时仍退出 0");

    // 2. verify-release-files 正例：支持 --dir，以及显式参数 + CRLF + '*' + './' + 额外清单项
    const okDir = spawnSync(
      bashBin,
      ["--noprofile", "--norc", toPosix(DOCKER_CTL_SCRIPT), "verify-release-files", "--version", "1.5.5", "--dir", toPosix(path.dirname(rel.bundlePath))],
      { env, encoding: "utf8" },
    );
    assert.equal(okDir.status, 0, `正例 --dir 应通过：stderr=${okDir.stderr}`);

    const fancySums = path.join(tmp, "fancy.sums");
    fs.writeFileSync(
      fancySums,
      `${rel.bundleSha.toUpperCase()} *./${rel.bundleName}\r\n${"a".repeat(64)}  images-manifest.json\r\n${rel.imagesSha}  ./${rel.imagesName}\r\n`,
      "utf8",
    );
    const okFancy = spawnSync(
      bashBin,
      [
        "--noprofile",
        "--norc",
        toPosix(DOCKER_CTL_SCRIPT),
        "verify-release-files",
        "--version",
        "v1.5.5",
        "--bundle",
        toPosix(rel.bundlePath),
        "--images",
        toPosix(rel.imagesPath),
        "--checksums",
        toPosix(fancySums),
      ],
      { env, encoding: "utf8" },
    );
    assert.equal(okFancy.status, 0, `正例显式参数应通过：stderr=${okFancy.stderr}`);

    // 3. 反例集合：缺 images / 缺 bundle / 重复 / 冲突 / 畸形行 / 篡改 bundle / 篡改 images
    const cases = [
      {
        name: "缺 images 条目",
        sums: `${rel.bundleSha}  ${rel.bundleName}\n`,
        expect: /缺失必需条目|严格校验失败/,
      },
      {
        name: "缺 bundle 条目",
        sums: `${rel.imagesSha}  ${rel.imagesName}\n`,
        expect: /缺失必需条目|严格校验失败/,
      },
      {
        name: "重复 bundle 条目（同摘要）",
        sums: `${rel.bundleSha}  ${rel.bundleName}\n${rel.bundleSha}  ./${rel.bundleName}\n${rel.imagesSha}  ${rel.imagesName}\n`,
        expect: /重复\/冲突条目|严格校验失败/,
      },
      {
        name: "冲突 images 条目（异摘要）",
        sums: `${rel.bundleSha}  ${rel.bundleName}\n${rel.imagesSha}  ${rel.imagesName}\n${"0".repeat(64)}  ${rel.imagesName}\n`,
        expect: /重复\/冲突条目|严格校验失败/,
      },
      {
        name: "畸形非空行",
        sums: `not-a-valid-line\n${rel.bundleSha}  ${rel.bundleName}\n${rel.imagesSha}  ${rel.imagesName}\n`,
        expect: /格式畸形|严格校验失败/,
      },
      {
        name: "bundle 摘要不匹配",
        sums: `${"1".repeat(64)}  ${rel.bundleName}\n${rel.imagesSha}  ${rel.imagesName}\n`,
        expect: /bundle SHA-256 校验失败/,
      },
      {
        name: "images 摘要不匹配",
        sums: `${rel.bundleSha}  ${rel.bundleName}\n${"2".repeat(64)}  ${rel.imagesName}\n`,
        expect: /images SHA-256 校验失败/,
      },
    ];

    for (const [idx, c] of cases.entries()) {
      const cf = path.join(tmp, `bad-${idx}.sums`);
      fs.writeFileSync(cf, c.sums, "utf8");
      const res = spawnSync(
        bashBin,
        [
          "--noprofile",
          "--norc",
          toPosix(DOCKER_CTL_SCRIPT),
          "verify-release-files",
          "--version",
          "1.5.5",
          "--bundle",
          toPosix(rel.bundlePath),
          "--images",
          toPosix(rel.imagesPath),
          "--checksums",
          toPosix(cf),
        ],
        { env, encoding: "utf8" },
      );
      assert.notEqual(res.status, 0, `${c.name} 必须被拦截`);
      assert.match(res.stderr, c.expect, `${c.name} stderr=${res.stderr}`);
    }

    // 4. bundle 内含 .env / 路径穿越 / 越界软链 均被拦截
    const badBundles = [
      {
        name: "bundle 含 .env",
        entries: [{ name: "linux/.env", content: "SECRET=1\n" }],
        expect: /\.env|安全校验失败/,
      },
      {
        name: "bundle 含 .. 路径穿越",
        entries: [{ name: "../escape.txt", content: "evil" }],
        expect: /路径穿越|安全校验失败/,
      },
      {
        name: "bundle 含越界软链",
        entries: [{ name: "linux/evil-link", type: "symlink", linkname: "/etc/passwd" }],
        expect: /越界软链|链接安全校验失败/,
      },
      {
        name: "bundle 含越界硬链",
        entries: [{ name: "linux/evil-hardlink", type: "hardlink", linkname: "../outside" }],
        expect: /越界硬链|链接安全校验失败/,
      },
    ];

    for (const [idx, bb] of badBundles.entries()) {
      const bRel = createReleaseArtifacts(path.join(tmp, `bad-bundle-${idx}`), "1.5.5", bb.entries);
      const res = spawnSync(
        bashBin,
        ["--noprofile", "--norc", toPosix(DOCKER_CTL_SCRIPT), "verify-release-files", "--version", "1.5.5", "--dir", toPosix(path.dirname(bRel.bundlePath))],
        { env, encoding: "utf8" },
      );
      assert.notEqual(res.status, 0, `${bb.name} 必须被拦截`);
      assert.match(res.stderr, bb.expect, `${bb.name} stderr=${res.stderr}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

async function runUpgradeLocalRouteCase(t, routeCfg) {
  const bashBin = findBash();
  if (!bashBin) return t.skip("未检测到可用 POSIX bash");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `lk-v155-local-${routeCfg.route}-`));
  try {
    const rel = createReleaseArtifacts(path.join(tmp, "rel-ok"), "1.5.5");
    const r = routeCfg;
    const parentDir = path.join(tmp, `deploy-${r.route}`);
    const appDir = path.join(parentDir, r.route);
    const mockBin = path.join(tmp, `mock-${r.route}`);
    const dockerLog = path.join(tmp, `docker-${r.route}.log`);
    fs.mkdirSync(path.join(appDir, "backups"), { recursive: true });
    fs.mkdirSync(mockBin, { recursive: true });

    const ctlPath = path.join(appDir, "docker-ctl.sh");
    fs.writeFileSync(ctlPath, makeRouteCtlContent(r.compose), { encoding: "utf8", mode: 0o755 });
    fs.writeFileSync(path.join(appDir, r.compose), "# old compose\nservices: {}\n", "utf8");
    fs.writeFileSync(path.join(appDir, "backups", "keep.txt"), "keep-backup-data", "utf8");
    const envContent = [
      "GATEWAY_MODE=internal",
      "APP_ORIGIN=https://app.example.com",
      "SHORT_HOST=s.example.com",
      "LINKETIC_IMAGE=linketic/linketic:1.5.4",
      "POSTGRES_DB=linketic_prod",
      "POSTGRES_USER=linketic",
      "POSTGRES_DSN=postgres://linketic:pw@postgres:5432/linketic_prod?sslmode=disable",
      "FIELD_ENCRYPTION_KEY=KEEP_MY_SECRET_KEY_123456",
      "",
    ].join("\n");
    fs.writeFileSync(path.join(appDir, ".env"), envContent, "utf8");

    writeExe(
      mockBin,
      "docker",
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${toPosix(dockerLog)}"
if [[ "$1" == "compose" ]]; then
  if [[ "$*" == *"ps --status running --services"* ]]; then
    echo "postgres"
    exit 0
  fi
  if [[ "$*" == *"exec -T postgres pg_dump"* ]]; then
    echo "MOCK_PG_DUMP_BYTES"
    exit 0
  fi
  if [[ "$*" == *"exec -T postgres pg_restore --list"* ]]; then
    echo "1; TABLE public users"
    exit 0
  fi
  if [[ "$*" == *"exec -T postgres psql"* && "$*" == *"MAX(version_id)"* ]]; then
    echo "\${MOCK_DB_SCHEMA:-10}"
    exit 0
  fi
  if [[ "$*" == *"config -q"* ]]; then
    exit 0
  fi
  if [[ "$*" == *"up -d init"* ]]; then
    exit 0
  fi
  if [[ "$*" == *"wait init"* ]]; then
    exit 0
  fi
  if [[ "$*" == *"ps -a -q"* ]]; then
    echo "cid-mock-1"
    exit 0
  fi
  if [[ "$*" == *"up -d --no-deps"* ]]; then
    exit 0
  fi
  if [[ "$*" == *"port gateway 8080"* ]]; then
    echo "127.0.0.1:18088"
    exit 0
  fi
  exit 0
fi
if [[ "$1" == "load" ]]; then
  exit 0
fi
if [[ "$1" == "run" && "$*" == *"cli version"* ]]; then
  echo "Linketic v\${MOCK_CLI_VER:-1.5.5} (commit=abc, Schema: v10)"
  exit 0
fi
if [[ "$1" == "inspect" ]]; then
  if [[ "$*" == *"ExitCode"* ]]; then
    echo "exited|0"
  elif [[ "$*" == *"State.Health"* ]]; then
    echo "running|healthy"
  else
    echo "running|GATEWAY_MODE=internal||8080/tcp->127.0.0.1:18088;"
  fi
  exit 0
fi
exit 0
`,
    );
    writeExe(
      mockBin,
      "curl",
      `#!/usr/bin/env bash
url="\${@: -1}"
case "$url" in
  */_gw/healthz) printf 'ok\\n200' ;;
  */api/v1/meta) printf '{"version":"%s"}\\n200' "\${MOCK_META_VER:-1.5.5}" ;;
  *) exit 22 ;;
esac
exit 0
`,
    );

    const env = {
      ...process.env,
      PATH: gitBashPath(bashBin, [mockBin]),
      BASH_ENV: "",
      DOCKER_HEALTH_TIMEOUT_SEC: "3",
      DOCKER_INIT_TIMEOUT_SEC: "3",
    };

    // A) 缺少 images 条目 -> 在任何修改前阻断，mock docker 调用数 = 0
    const badSums = path.join(tmp, `bad-local-${r.route}.sums`);
    fs.writeFileSync(badSums, `${rel.bundleSha}  ${rel.bundleName}\n`, "utf8");
    const blockRes = await runBash(
      bashBin,
      [
        "--noprofile",
        "--norc",
        toPosix(ctlPath),
        "upgrade-local",
        "--version",
        "1.5.5",
        "--bundle",
        toPosix(rel.bundlePath),
        "--images",
        toPosix(rel.imagesPath),
        "--checksums",
        toPosix(badSums),
      ],
      { cwd: appDir, env, encoding: "utf8" },
    );
    assert.notEqual(blockRes.status, 0);
    assert.equal(fs.readFileSync(path.join(appDir, ".env"), "utf8"), envContent, `${r.route} .env 不得被改动`);
    assert.equal(fs.readFileSync(path.join(appDir, r.compose), "utf8"), "# old compose\nservices: {}\n");
    assert.ok(!fs.existsSync(dockerLog), `${r.route} 校验失败前不得调用 docker`);

    // B) 完整成功升级
    const okRes = await runBash(
      bashBin,
      ["--noprofile", "--norc", toPosix(ctlPath), "upgrade-local", "--version", "1.5.5", "--dir", toPosix(path.dirname(rel.bundlePath))],
      { cwd: appDir, env, encoding: "utf8" },
    );
    assert.equal(okRes.status, 0, `${r.route} upgrade-local 失败: stderr=${okRes.stderr}\nstdout=${okRes.stdout}`);

    const newEnv = fs.readFileSync(path.join(appDir, ".env"), "utf8");
    assert.match(newEnv, /^LINKETIC_IMAGE=linketic\/linketic:1\.5\.5$/m);
    assert.match(newEnv, /^FIELD_ENCRYPTION_KEY=KEEP_MY_SECRET_KEY_123456$/m);
    assert.equal(fs.readFileSync(path.join(appDir, "backups", "keep.txt"), "utf8"), "keep-backup-data");
    assert.match(fs.readFileSync(path.join(appDir, r.compose), "utf8"), new RegExp(`# ${r.route} v1\\.5\\.5`));
    if (r.proxyDir) {
      assert.match(fs.readFileSync(path.join(appDir, r.proxyDir, "site.conf"), "utf8"), /v1\.5\.5/);
    }
    const parentEntries = fs.readdirSync(parentDir);
    assert.ok(parentEntries.some((n) => /^\.env\.pre-upgrade-1\.5\.5-.*\.bak$/.test(n)), `${r.route} 上级目录应生成 .env 备份`);
    const dockerCalls = fs.readFileSync(dockerLog, "utf8").split(/\r?\n/);
    assert.equal(dockerCalls.filter((l) => l.includes("exec -T postgres pg_dump")).length, 1, `${r.route} 只能执行一次 DB 备份`);
    assert.equal(dockerCalls.filter((l) => l.startsWith("load -i")).length, 1, `${r.route} 必须执行 docker load -i`);

    // C) 仅针对 linux 路线追加测试：镜像版本不符 & wait_stack_ready 失败时自动还原 .env 并提示精确 prev_image 与备份路径
    if (r.route === "linux") {
      const beforeFailEnv = fs.readFileSync(path.join(appDir, ".env"), "utf8");
      const verFailRes = await runBash(
        bashBin,
        ["--noprofile", "--norc", toPosix(ctlPath), "upgrade-local", "--version", "1.5.5", "--dir", toPosix(path.dirname(rel.bundlePath))],
        { cwd: appDir, env: { ...env, MOCK_CLI_VER: "1.5.4" }, encoding: "utf8" },
      );
      assert.notEqual(verFailRes.status, 0);
      assert.equal(fs.readFileSync(path.join(appDir, ".env"), "utf8"), beforeFailEnv);
      assert.match(verFailRes.stderr, /版本核验失败/);
      assert.match(verFailRes.stderr, /linketic\/linketic:1\.5\.5/);
      assert.match(verFailRes.stderr, /rollback linketic\/linketic:1\.5\.5/);
      assert.match(verFailRes.stderr, /\.env\.pre-upgrade-1\.5\.5-/);

      const readyFailRes = await runBash(
        bashBin,
        ["--noprofile", "--norc", toPosix(ctlPath), "upgrade-local", "--version", "1.5.5", "--dir", toPosix(path.dirname(rel.bundlePath))],
        { cwd: appDir, env: { ...env, DOCKER_HEALTH_TIMEOUT_SEC: "1", MOCK_META_VER: "9.9.9" }, encoding: "utf8" },
      );
      assert.notEqual(readyFailRes.status, 0);
      assert.equal(fs.readFileSync(path.join(appDir, ".env"), "utf8"), beforeFailEnv, "ready 失败必须自动还原 .env");
      assert.match(readyFailRes.stderr, /rollback linketic\/linketic:1\.5\.5/);
      assert.match(readyFailRes.stderr, /\.env\.pre-upgrade-1\.5\.5-/);
      assert.match(readyFailRes.stderr, /linketic-pg-.*\.dump/);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test("docker-ctl.sh upgrade-local（bt 路线）不覆盖 .env、预检阻断与单次备份", { concurrency: true }, (t) =>
  runUpgradeLocalRouteCase(t, { route: "bt", compose: "docker-compose.bt.yml", proxyDir: "nginx" }),
);
test("docker-ctl.sh upgrade-local（1panel 路线）不覆盖 .env、预检阻断与单次备份", { concurrency: true }, (t) =>
  runUpgradeLocalRouteCase(t, { route: "1panel", compose: "docker-compose.1panel.yml", proxyDir: "openresty" }),
);
test("docker-ctl.sh upgrade-local（linux 路线）完整路径及失败自动还原", { concurrency: true }, (t) =>
  runUpgradeLocalRouteCase(t, { route: "linux", compose: "docker-compose.yml", proxyDir: null }),
);

function makeUpgradeScriptFixture(tmp) {
  const setupEnv = (name, extraPathDirs = [], extraEnv = {}) => {
    const sDir = path.join(tmp, name);
    const installRoot = path.join(sDir, "opt");
    const backupRoot = path.join(sDir, "backups");
    const stateDir = path.join(sDir, "states");
    const mockBin = path.join(sDir, "mockbin");
    const envFile = path.join(sDir, "test.env");
    const sqlLog = path.join(sDir, "sql.log");
    const svcLog = path.join(sDir, "svc.log");
    fs.mkdirSync(path.join(installRoot, "bin"), { recursive: true });
    fs.mkdirSync(path.join(installRoot, "product"), { recursive: true });
    fs.mkdirSync(backupRoot, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(mockBin, { recursive: true });
    fs.writeFileSync(path.join(installRoot, "bin", "core-api"), "old-v154", "utf8");
    fs.writeFileSync(envFile, "POSTGRES_DSN=postgres://u:PW_CANARY@127.0.0.1:54321/lk?sslmode=disable\n", "utf8");
    writeExe(
      mockBin,
      "psql",
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${toPosix(sqlLog)}"
if [[ "$*" == *"RETURNING id"* ]]; then
  printf '%s' "$*" | sed -nE "s/.*WHERE id='([0-9a-fA-F-]+)'.*/\\1/p"
fi
exit 0
`,
    );
    writeExe(mockBin, "pg_dump", "#!/usr/bin/env bash\necho DUMP\nexit 0\n");
    writeExe(mockBin, "pg_restore", "#!/usr/bin/env bash\nexit 0\n");
    writeExe(mockBin, "systemctl", `#!/usr/bin/env bash\necho "$*" >> "${toPosix(svcLog)}"\nexit 0\n`);
    writeExe(
      mockBin,
      "curl",
      `#!/usr/bin/env bash
url="\${@: -1}"
case "$url" in
  */api/v1/meta) echo '{"version":"1.5.5"}' ;;
  */livez|*/readyz|*/api/v1/plans) echo '{"ok":true}' ;;
  *) exit 22 ;;
esac
exit 0
`,
    );
    const bashBin = findBash();
    const env = {
      PATH: gitBashPath(bashBin, [...extraPathDirs, mockBin]),
      BASH_ENV: "",
      TEMP: os.tmpdir(),
      TMP: os.tmpdir(),
      HOME: sDir,
      LINKETIC_ROOT: toPosix(installRoot),
      LINKETIC_BACKUP_ROOT: toPosix(backupRoot),
      LINKETIC_ENV_FILE: toPosix(envFile),
      LINKETIC_RUN_STATE_DIR: toPosix(stateDir),
      LINKETIC_CURRENT_VERSION: "1.5.4",
      LINKETIC_HEALTH_TIMEOUT_SEC: "3",
      ...extraEnv,
    };
    const run = (runId, args) =>
      runBash(bashBin, ["--noprofile", "--norc", toPosix(UPGRADE_SCRIPT), "--run-id", runId, ...args], {
        env,
        encoding: "utf8",
      });
    const assertUntouched = () => {
      assert.equal(fs.readFileSync(path.join(installRoot, "bin", "core-api"), "utf8"), "old-v154");
      assert.ok(!fs.existsSync(svcLog), "失败场景不得重启 systemctl 服务");
      const sql = fs.existsSync(sqlLog) ? fs.readFileSync(sqlLog, "utf8") : "";
      assert.ok(!sql.includes("backup_path="), "预检失败不得进入 backing_up 或写入 backup_path");
    };
    return { sDir, stateDir, sqlLog, run, assertUntouched };
  };

  const makePkg = (filePath, manifestObj, extraEntries = []) => {
    buildTarGz(filePath, [
      { name: "manifest.json", content: typeof manifestObj === "string" ? manifestObj : JSON.stringify(manifestObj) },
      { name: "bin/", type: "dir" },
      { name: "bin/core-api", content: "new-v155", mode: 0o755 },
      { name: "product/", type: "dir" },
      ...extraEntries,
    ]);
    return sha256File(filePath);
  };
  return { setupEnv, makePkg };
}

test("linketic-upgrade.sh 在线源 URL 与 SHA-256 强制校验", { concurrency: true }, async (t) => {
  if (!findBash()) return t.skip("未检测到可用 POSIX bash");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lk-v155-up-online-"));
  try {
    const { setupEnv, makePkg } = makeUpgradeScriptFixture(tmp);
    const s = setupEnv("online-guards");
    const r1 = await s.run("00000000-0000-4000-8000-000000000101", ["--source", "online"]);
    assert.notEqual(r1.status, 0);
    assert.match(r1.stderr, /缺少 --url/);
    s.assertUntouched();

    const r2 = await s.run("00000000-0000-4000-8000-000000000102", ["--source", "online", "--url", "http://example.com/a.tar.gz", "--sha256", "a".repeat(64)]);
    assert.notEqual(r2.status, 0);
    assert.match(r2.stderr, /HTTPS/);
    s.assertUntouched();

    const r3 = await s.run("00000000-0000-4000-8000-000000000103", ["--source", "online", "--url", "https://example.com/a.tar.gz"]);
    assert.notEqual(r3.status, 0);
    assert.match(r3.stderr, /64 位十六进制 --sha256/);
    s.assertUntouched();

    const r4 = await s.run("00000000-0000-4000-8000-000000000104", ["--source", "online", "--url", "https://example.com/a.tar.gz", "--sha256", "xyz"]);
    assert.notEqual(r4.status, 0);
    assert.match(r4.stderr, /非法的 --sha256/);
    s.assertUntouched();

    const pkg = path.join(s.sDir, "ok.tar.gz");
    makePkg(pkg, { version: "1.5.5", arch: "linux/amd64", target_schema_version: 10 });
    const r5 = await s.run("00000000-0000-4000-8000-000000000105", ["--source", "upload", "--package", toPosix(pkg), "--require-sha256"]);
    assert.notEqual(r5.status, 0);
    assert.match(r5.stderr, /--require-sha256/);
    s.assertUntouched();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("linketic-upgrade.sh 包级预检（错摘要/版本/schema/架构/穿越/软硬链/坏 JSON）", { concurrency: true }, async (t) => {
  if (!findBash()) return t.skip("未检测到可用 POSIX bash");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lk-v155-up-bad-"));
  try {
    const { setupEnv, makePkg } = makeUpgradeScriptFixture(tmp);
    const badCases = [
      {
        name: "错误摘要",
        manifest: { version: "1.5.5", arch: "linux/amd64", target_schema_version: 10 },
        args: () => ["--sha256", "0".repeat(64)],
        expect: /SHA-256 校验失败/,
      },
      {
        name: "版本不匹配",
        manifest: { version: "1.5.4", arch: "linux/amd64", target_schema_version: 10 },
        args: () => ["--expected-version", "v1.5.5"],
        expect: /版本不匹配/,
      },
      {
        name: "target_schema_version 为 0",
        manifest: { version: "1.5.5", arch: "linux/amd64", target_schema_version: 0 },
        args: () => ["--expected-version", "1.5.5"],
        expect: /target_schema_version 无效/,
      },
      {
        name: "架构不匹配（显式）",
        manifest: { version: "1.5.5", arch: "linux/amd64", target_schema_version: 10 },
        args: () => ["--expected-arch", "linux/arm64"],
        expect: /架构不匹配/,
      },
      {
        name: "架构不匹配（对比主机）",
        manifest: { version: "1.5.5", arch: "linux/arm64", target_schema_version: 10 },
        args: () => [],
        expect: /架构与当前主机不匹配/,
      },
      {
        name: "路径穿越(..)",
        manifest: { version: "1.5.5", arch: "linux/amd64", target_schema_version: 10 },
        extra: [{ name: "../evil", content: "x" }],
        args: () => [],
        expect: /路径安全预检失败/,
      },
      {
        name: "越界软链(/)",
        manifest: { version: "1.5.5", arch: "linux/amd64", target_schema_version: 10 },
        extra: [{ name: "bin/link", type: "symlink", linkname: "/etc/passwd" }],
        args: () => [],
        expect: /链接安全预检失败/,
      },
      {
        name: "越界硬链(..)",
        manifest: { version: "1.5.5", arch: "linux/amd64", target_schema_version: 10 },
        extra: [{ name: "bin/hlink", type: "hardlink", linkname: "../outside" }],
        args: () => [],
        expect: /链接安全预检失败/,
      },
      {
        name: "畸形 manifest.json",
        manifest: '{"version":"1.5.5",',
        args: () => [],
        expect: /manifest\.json 格式无效/,
      },
    ];

    for (const [idx, c] of badCases.entries()) {
      const s = setupEnv(`bad-case-${idx}`);
      const pkg = path.join(s.sDir, `pkg-${idx}.tar.gz`);
      makePkg(pkg, c.manifest, c.extra || []);
      const res = await s.run(`00000000-0000-4000-8000-00000000020${idx}`, ["--source", "upload", "--package", toPosix(pkg), ...c.args()]);
      assert.notEqual(res.status, 0, `${c.name} 必须失败`);
      assert.match(res.stderr, c.expect, `${c.name} stderr=${res.stderr}`);
      s.assertUntouched();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("linketic-upgrade.sh 令牌脱敏与严格正例升级", { concurrency: true }, async (t) => {
  if (!findBash()) return t.skip("未检测到可用 POSIX bash");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lk-v155-up-pos-"));
  try {
    const { setupEnv, makePkg } = makeUpgradeScriptFixture(tmp);

    // 脱敏检测：Authorization: Bearer / ghp_ / github_pat_ / glpat-
    {
      const s = setupEnv("redact-tokens");
      const canaries = [
        "eyJ_BEARER_CANARY_999",
        "ghp_CANARY_TOKEN_1234567890",
        "github_pat_CANARY_TOKEN_abcdef123456",
        "glpat-CANARY_TOKEN_xyz789",
      ];
      const r1 = await s.run("00000000-0000-4000-8000-000000000301", [
        "--source",
        "online",
        "--url",
        `http://example.com/${canaries[1]}/${canaries[2]}/${canaries[3]}`,
        "--sha256",
        "a".repeat(64),
      ]);
      const r2 = await s.run("00000000-0000-4000-8000-000000000302", [
        "--source",
        "upload",
        "--package",
        `Authorization: Bearer ${canaries[0]}`,
      ]);
      assert.notEqual(r1.status, 0);
      assert.notEqual(r2.status, 0);
      const state1 = fs.readFileSync(path.join(s.stateDir, "00000000-0000-4000-8000-000000000301.status"), "utf8");
      const state2 = fs.readFileSync(path.join(s.stateDir, "00000000-0000-4000-8000-000000000302.status"), "utf8");
      const sql = fs.readFileSync(s.sqlLog, "utf8");
      const allOut = [r1.stdout, r1.stderr, r2.stdout, r2.stderr, state1, state2, sql].join("\n");
      for (const tok of canaries) {
        assert.ok(!allOut.includes(tok), `脱敏失败，输出仍包含敏感令牌：${tok}`);
      }
      assert.ok(allOut.includes("ghp_***") && allOut.includes("github_pat_***") && allOut.includes("glpat-***"));
      assert.match(allOut, /Authorization:\s*Bearer\s*\*\*\*/);
    }

    // 正例：upload + --require-sha256 + --expected-version v1.5.5 + --expected-arch x86_64
    {
      const s = setupEnv("positive-strict");
      const pkg = path.join(s.sDir, "linketic-v1.5.5.tar.gz");
      const sha = makePkg(pkg, { version: "1.5.5", arch: "linux/amd64", target_schema_version: 10 });
      const res = await s.run("00000000-0000-4000-8000-000000000401", [
        "--source",
        "upload",
        "--package",
        toPosix(pkg),
        "--require-sha256",
        "--sha256",
        sha.toUpperCase(),
        "--expected-version",
        "v1.5.5",
        "--expected-arch",
        "x86_64",
      ]);
      assert.equal(res.status, 0, `正例应成功：stderr=${res.stderr}\nstdout=${res.stdout}`);
      const st = fs.readFileSync(path.join(s.stateDir, "00000000-0000-4000-8000-000000000401.status"), "utf8");
      assert.match(st, /"state":"succeeded"/);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("linketicctl upgrade --checksum-file 严格单条匹配、冲突/缺项拦截与参数透传", (t) => {
  const bashBin = findBash();
  if (!bashBin) return t.skip("未检测到可用 POSIX bash");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lk-v155-ctl-"));
  try {
    const installRoot = path.join(tmp, "opt");
    const upgradeDir = path.join(installRoot, "ops", "upgrade");
    const argsLog = path.join(tmp, "upgrade-args.log");
    fs.mkdirSync(upgradeDir, { recursive: true });
    fs.writeFileSync(path.join(installRoot, ".env"), "", "utf8");
    // 桩升级脚本仅记录收到的完整参数
    fs.writeFileSync(
      path.join(upgradeDir, "linketic-upgrade.sh"),
      `#!/usr/bin/env bash\nprintf '%s\\n' "$*" > "${toPosix(argsLog)}"\nexit 0\n`,
      { encoding: "utf8", mode: 0o755 },
    );

    const pkgPath = path.join(tmp, "linketic-v1.5.5-linux-amd64.tar.gz");
    fs.writeFileSync(pkgPath, "dummy-pkg-content", "utf8");
    const pkgSha = sha256File(pkgPath);
    const pkgName = path.basename(pkgPath);
    const binDir = path.join(tmp, "mockbin");
    const psqlCountLog = path.join(tmp, "psql-count.log");
    fs.mkdirSync(binDir, { recursive: true });
    writeExe(
      binDir,
      "psql",
      `#!/usr/bin/env bash
printf 'called\\n' >> "${toPosix(psqlCountLog)}"
exit 0
`,
    );
    const env = {
      ...process.env,
      POSTGRES_DSN: "postgres://lk_fake:lk_fake@127.0.0.1:54399/lk_fake?sslmode=disable",
      POSTGRES_MIGRATE_DSN: "postgres://lk_fake:lk_fake@127.0.0.1:54399/lk_fake?sslmode=disable",
      PATH: gitBashPath(bashBin, [binDir]),
      BASH_ENV: "",
      LINKETIC_ROOT: toPosix(installRoot),
      LINKETIC_ENV_FILE: toPosix(path.join(installRoot, ".env")),
    };
    // 这里只验证命令行参数，禁止 linketicctl 连接父进程配置的数据库。
    delete env.POSTGRES_DSN;
    delete env.POSTGRES_MIGRATE_DSN;
    const runCtl = (args) =>
      spawnSync(bashBin, ["--noprofile", "--norc", toPosix(LINKETICCTL_SCRIPT), "upgrade", ...args], {
        env,
        encoding: "utf8",
      });

    // 1. 正例：CRLF + '*' + './' + 其他文件条目，并透传 --expected-version / --expected-arch
    const okSums = path.join(tmp, "ok.sums");
    fs.writeFileSync(okSums, `${"f".repeat(64)}  other.tar.gz\r\n${pkgSha.toUpperCase()} *./${pkgName}\r\n`, "utf8");
    const ok = runCtl([
      "--package",
      toPosix(pkgPath),
      "--checksum-file",
      toPosix(okSums),
      "--expected-version",
      "1.5.5",
      "--expected-arch",
      "linux/amd64",
      "--run-id",
      "00000000-0000-4000-8000-000000000501",
    ]);
    assert.equal(ok.status, 0, `stderr=${ok.stderr}`);
    const captured = fs.readFileSync(argsLog, "utf8").trim();
    assert.ok(captured.includes(`--sha256 ${pkgSha}`), captured);
    assert.ok(captured.includes("--expected-version 1.5.5"), captured);
    assert.ok(captured.includes("--expected-arch linux/amd64"), captured);

    // 2. 反例集合：缺项 / 重复 / 冲突 / 畸形行 / 与 --sha256 不一致
    const badCases = [
      { name: "缺目标条目", sums: `${"f".repeat(64)}  other.tar.gz\n`, extra: [], expect: /缺失目标文件/ },
      { name: "重复条目", sums: `${pkgSha}  ${pkgName}\n${pkgSha}  ./${pkgName}\n`, extra: [], expect: /重复\/冲突/ },
      { name: "冲突条目", sums: `${pkgSha}  ${pkgName}\n${"0".repeat(64)}  ${pkgName}\n`, extra: [], expect: /重复\/冲突/ },
      { name: "畸形行", sums: `bad line\n${pkgSha}  ${pkgName}\n`, extra: [], expect: /格式非法/ },
      { name: "与 --sha256 不一致", sums: `${pkgSha}  ${pkgName}\n`, extra: ["--sha256", "1".repeat(64)], expect: /不一致/ },
    ];
    for (const [idx, c] of badCases.entries()) {
      if (fs.existsSync(argsLog)) fs.rmSync(argsLog);
      const cf = path.join(tmp, `ctl-bad-${idx}.sums`);
      fs.writeFileSync(cf, c.sums, "utf8");
      const res = runCtl([
        "--package",
        toPosix(pkgPath),
        "--checksum-file",
        toPosix(cf),
        "--run-id",
        `00000000-0000-4000-8000-00000000060${idx}`,
        ...c.extra,
      ]);
      assert.notEqual(res.status, 0, `${c.name} 必须失败`);
      assert.match(res.stderr, c.expect, `${c.name} stderr=${res.stderr}`);
      assert.ok(!fs.existsSync(argsLog), `${c.name} 不得调用升级脚本`);
    }

    // 3. 既有 --package / --sha256 / --run-id 完全兼容
    const compat = runCtl([
      "--package",
      toPosix(pkgPath),
      "--sha256",
      pkgSha,
      "--run-id",
      "00000000-0000-4000-8000-000000000701",
    ]);
    assert.equal(compat.status, 0, `stderr=${compat.stderr}`);
    assert.match(fs.readFileSync(argsLog, "utf8"), new RegExp(`--run-id 00000000-0000-4000-8000-000000000701 --source upload --package .* --sha256 ${pkgSha}`));
    const psqlCalls = fs.existsSync(psqlCountLog)
      ? fs.readFileSync(psqlCountLog, "utf8").split(/\r?\n/).filter(Boolean).length
      : 0;
    assert.equal(psqlCalls, 0, `参数校验用例不得调用 psql，实际调用次数=${psqlCalls}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("docker-ctl.sh 与 linketic-upgrade.sh 放行合法 UTF-8 中文文件名并阻断真实反斜杠与非法 Unicode 转义", () => {
  const bashBin = findBash();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lk-v155-utf8-"));
  try {
    const pkgRoot = path.join(tmp, "pkg");
    fs.mkdirSync(path.join(pkgRoot, "ops", "native"), { recursive: true });
    fs.writeFileSync(
      path.join(pkgRoot, "manifest.json"),
      JSON.stringify({ version: "1.5.5", arch: "amd64", target_schema_version: 15 }) + "\n",
      "utf8",
    );
    fs.writeFileSync(path.join(pkgRoot, "README-站长必读.txt"), "中文说明\n", "utf8");
    fs.writeFileSync(path.join(pkgRoot, "README-Docker三种部署入口.md"), "Docker 中文说明\n", "utf8");
    fs.writeFileSync(path.join(pkgRoot, "ops", "native", "README-站长必读.txt"), "ok\n", "utf8");

    const ver = "1.5.5";
    const relDir = path.join(tmp, "rel");
    fs.mkdirSync(relDir, { recursive: true });
    const bundleName = `linketic-v${ver}-docker-bundle.tar.gz`;
    const imagesName = `linketic-v${ver}-docker-images-amd64.tar.gz`;
    const bundlePath = path.join(relDir, bundleName);
    const imagesPath = path.join(relDir, imagesName);

    const tarBundle = spawnSync(
      bashBin,
      ["--noprofile", "--norc", "-c", `tar -czf "${toPosix(bundlePath)}" -C "${toPosix(pkgRoot)}" README-Docker三种部署入口.md ops/native/README-站长必读.txt`],
      { env: { PATH: gitBashPath(bashBin), LC_ALL: "C", LANG: "C" }, encoding: "utf8" },
    );
    assert.equal(tarBundle.status, 0, tarBundle.stderr);
    fs.writeFileSync(imagesPath, "dummy-images", "utf8");
    fs.writeFileSync(
      path.join(relDir, "SHA256SUMS"),
      `${sha256File(bundlePath)}  ${bundleName}\n${sha256File(imagesPath)}  ${imagesName}\n`,
      "utf8",
    );

    const okVerify = spawnSync(
      bashBin,
      ["--noprofile", "--norc", toPosix(DOCKER_CTL_SCRIPT), "verify-release-files", "--version", ver, "--dir", toPosix(relDir)],
      { env: { PATH: gitBashPath(bashBin), LC_ALL: "C", LANG: "C" }, encoding: "utf8" },
    );
    assert.equal(okVerify.status, 0, `中文文件名 bundle 不得被误杀: stdout=${okVerify.stdout} stderr=${okVerify.stderr}`);

    // 验证包含 \u4e2d\u6587 转义的 manifest.json 可通过 parse_manifest_json 且非法 \u4e2z 被拦截
    const okManifest = path.join(tmp, "ok-manifest.json");
    const badManifest = path.join(tmp, "bad-manifest.json");
    fs.writeFileSync(okManifest, '{"version":"1.5.5","arch":"amd64","target_schema_version":15,"note":"\\u4e2d\\u6587"}\n', "utf8");
    fs.writeFileSync(badManifest, '{"version":"1.5.5","arch":"amd64","target_schema_version":15,"note":"\\u4e2z"}\n', "utf8");
    const awkCheck = spawnSync(
      bashBin,
      [
        "--noprofile",
        "--norc",
        "-c",
        `eval "$(sed -n '/^parse_manifest_json()/,/^}/p' "${toPosix(UPGRADE_SCRIPT)}")"; parse_manifest_json "${toPosix(okManifest)}"`,
      ],
      { env: { PATH: gitBashPath(bashBin), LC_ALL: "C", LANG: "C" }, encoding: "utf8" },
    );
    assert.equal(awkCheck.status, 0, awkCheck.stderr);
    assert.match(awkCheck.stdout, /^VERSION=1\.5\.5$/m);
    const awkBad = spawnSync(
      bashBin,
      [
        "--noprofile",
        "--norc",
        "-c",
        `eval "$(sed -n '/^parse_manifest_json()/,/^}/p' "${toPosix(UPGRADE_SCRIPT)}")"; parse_manifest_json "${toPosix(badManifest)}"`,
      ],
      { env: { PATH: gitBashPath(bashBin), LC_ALL: "C", LANG: "C" }, encoding: "utf8" },
    );
    assert.notEqual(awkBad.status, 0, "非法 \\u4e2z 转义必须被拒绝");

    // 静态断言脚本内 awk 不含 {64}/{4} 量词（兼容 Debian/Ubuntu 默认 mawk 1.3.4）
    for (const file of [DOCKER_CTL_SCRIPT, LINKETICCTL_SCRIPT, UPGRADE_SCRIPT]) {
      const text = fs.readFileSync(file, "utf8");
      assert.equal(/!~\s*\/\^\[0-9a-fA-F\]\{(?:64|4)\}/.test(text), false, `${file} 不得包含 mawk 不兼容的 {n} 正则量词`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function detectSplitTarLocales(bashBin, t) {
  const baseEnv = { PATH: gitBashPath(bashBin), BASH_ENV: "" };
  const locales = ["C"];
  const locRes = spawnSync(bashBin, ["--noprofile", "--norc", "-c", "locale -a 2>/dev/null || true"], {
    env: baseEnv,
    encoding: "utf8",
  });
  const availableRaw = (locRes.stdout || "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const availableNorm = new Set(availableRaw.map(norm));

  const tryLocale = (cand) => {
    const chk = spawnSync(bashBin, ["--noprofile", "--norc", "-c", "true"], {
      env: { ...baseEnv, LC_ALL: cand, LANG: cand },
      encoding: "utf8",
    });
    return chk.status === 0 && !/setlocale|cannot change locale/i.test(chk.stderr || "");
  };

  let utf8Locale = null;
  for (const cand of ["C.UTF-8", "C.utf8", "en_US.UTF-8", "en_US.utf8"]) {
    if ((availableNorm.size === 0 || availableNorm.has(norm(cand))) && tryLocale(cand)) {
      utf8Locale = cand;
      break;
    }
  }
  if (!utf8Locale) {
    for (const cand of availableRaw) {
      if (/utf-?8/i.test(cand) && tryLocale(cand)) {
        utf8Locale = cand;
        break;
      }
    }
  }
  if (utf8Locale) {
    locales.push(utf8Locale);
  } else {
    t.diagnostic("当前环境未检测到可用 UTF-8 locale（C.UTF-8 / en_US.UTF-8 / *.utf8），仅运行 LC_ALL=C。");
  }
  return locales;
}

test("分段输出 tar --help（pipefail 场景）下 docker-ctl.sh 与 linketic-upgrade.sh 仍放行中文文件名并拦截负例", async (t) => {
  const bashBin = findBash();
  if (!bashBin) return t.skip("未检测到可用 POSIX bash");

  const baseEnv = { PATH: gitBashPath(bashBin), BASH_ENV: "", LC_ALL: "C", LANG: "C" };
  const whichTar = spawnSync(bashBin, ["--noprofile", "--norc", "-c", "command -v tar"], {
    env: baseEnv,
    encoding: "utf8",
  });
  assert.equal(whichTar.status, 0, `未找到真实 tar: ${whichTar.stderr}`);
  const realTar = whichTar.stdout.trim();
  assert.ok(realTar, "command -v tar 返回为空");

  const realHelpRes = spawnSync(bashBin, ["--noprofile", "--norc", "-c", `"${realTar}" --help 2>&1`], {
    env: baseEnv,
    maxBuffer: 1024 * 1024,
  });
  assert.equal(realHelpRes.status, 0, `读取真实 tar --help 失败: status=${realHelpRes.status}`);
  const realHelpBuf = realHelpRes.stdout;
  const qsBuf = Buffer.from("--quoting-style", "ascii");
  const anBuf = Buffer.from("--absolute-names", "ascii");
  const qsIdx = realHelpBuf.indexOf(qsBuf);
  const anIdx = realHelpBuf.indexOf(anBuf);
  if (qsIdx === -1 || anIdx === -1) {
    t.diagnostic("当前真实 tar --help 不包含 --quoting-style 或 --absolute-names（例如 BusyBox tar），跳过分段替身测试。");
    return t.skip("真实 tar 不支持 --quoting-style/--absolute-names");
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lk-v156-tar-split-"));
  try {
    // 切分点位于两个选项均已出现之后，确保第一段含 --quoting-style 与 --absolute-names，且第二段非空
    const afterOpts = Math.max(qsIdx + qsBuf.length, anIdx + anBuf.length);
    const nextNl = realHelpBuf.indexOf(0x0a, afterOpts);
    const splitAt = nextNl !== -1 && nextNl + 1 < realHelpBuf.length ? nextNl + 1 : Math.min(afterOpts, realHelpBuf.length - 1);
    const part1 = realHelpBuf.subarray(0, splitAt);
    const part2 = realHelpBuf.subarray(splitAt);
    assert.ok(part1.length > 0 && part2.length > 0, "分段 tar --help 的两段均必须非空");
    assert.ok(part1.includes(qsBuf) && part1.includes(anBuf), "第一段必须包含 --quoting-style 与 --absolute-names");
    assert.equal(Buffer.compare(Buffer.concat([part1, part2]), realHelpBuf), 0, "两段拼接必须与真实 tar --help 100% 字节一致");

    const part1Path = path.join(tmp, "tar-help-part1.bin");
    const part2Path = path.join(tmp, "tar-help-part2.bin");
    const helpLog = path.join(tmp, "tar-help-calls.log");
    const binDir = path.join(tmp, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(part1Path, part1);
    fs.writeFileSync(part2Path, part2);
    writeExe(
      binDir,
      "tar",
      `#!/usr/bin/env bash
for arg in "$@"; do
  if [[ "$arg" == "--help" ]]; then
    printf 'help\\n' >> "${toPosix(helpLog)}"
    cat "${toPosix(part1Path)}"
    sleep 0.15
    cat "${toPosix(part2Path)}"
    exit 0
  fi
done
exec "${realTar}" "$@"
`,
    );

    // 校验替身自身 --help 输出与真实 tar --help 100% 字节一致
    const stubHelpCheck = spawnSync(bashBin, ["--noprofile", "--norc", "-c", "tar --help 2>&1"], {
      env: { PATH: gitBashPath(bashBin, [binDir]), BASH_ENV: "", LC_ALL: "C", LANG: "C" },
      maxBuffer: 1024 * 1024,
    });
    assert.equal(stubHelpCheck.status, 0, "tar 替身 --help 必须正常退出 0");
    assert.equal(Buffer.compare(stubHelpCheck.stdout, realHelpBuf), 0, "tar 替身拼接输出必须与真实 tar --help 100% 字节一致");

    const locales = detectSplitTarLocales(bashBin, t);
    t.diagnostic(`分段 tar --help 回归覆盖 locale: ${locales.join(", ")}`);

    for (const loc of locales) {
      const locTag = loc.replace(/[^a-zA-Z0-9]/g, "_");
      const locTmp = path.join(tmp, `loc-${locTag}`);
      fs.mkdirSync(locTmp, { recursive: true });
      const locEnv = {
        PATH: gitBashPath(bashBin, [binDir]),
        BASH_ENV: "",
        LC_ALL: loc,
        LANG: loc,
      };
      const helpCount = () =>
        fs.existsSync(helpLog) ? fs.readFileSync(helpLog, "utf8").split(/\r?\n/).filter(Boolean).length : 0;

      // 1) docker-ctl.sh verify-release-files 正例与负例
      const beforeDockerHelp = helpCount();
      const okRel = createReleaseArtifacts(path.join(locTmp, "docker-ok"), "1.5.5", [
        { name: "README-Docker三种部署入口.md", content: "Docker 中文入口说明\n" },
        { name: "ops/", type: "dir" },
        { name: "ops/native/", type: "dir" },
        { name: "ops/native/README-站长必读.txt", content: "原生中文说明\n" },
      ]);
      const okDocker = await runBash(
        bashBin,
        ["--noprofile", "--norc", toPosix(DOCKER_CTL_SCRIPT), "verify-release-files", "--version", "1.5.5", "--dir", toPosix(path.dirname(okRel.bundlePath))],
        { env: locEnv, encoding: "utf8" },
      );
      assert.equal(okDocker.status, 0, `[${loc}] docker-ctl.sh 中文 bundle 应通过: stdout=${okDocker.stdout} stderr=${okDocker.stderr}`);
      assert.ok(helpCount() > beforeDockerHelp, `[${loc}] docker-ctl.sh 必须触发分段 tar --help 替身`);

      const dockerBadCases = [
        { name: "真实反斜杠", entries: [{ name: "dir\\evil.txt", content: "evil" }], expect: /反斜杠|安全校验失败/ },
        { name: "绝对路径", entries: [{ name: "/etc/evil.txt", content: "evil" }], expect: /绝对路径|安全校验失败/ },
        { name: "路径穿越(..)", entries: [{ name: "../escape.txt", content: "evil" }], expect: /路径穿越|安全校验失败/ },
        { name: "越界软链", entries: [{ name: "linux/evil-link", type: "symlink", linkname: "/etc/passwd" }], expect: /越界软链|链接安全校验失败/ },
        { name: ".env 文件", entries: [{ name: "linux/.env", content: "SECRET=1\n" }], expect: /\.env|安全校验失败/ },
      ];
      for (const [idx, bc] of dockerBadCases.entries()) {
        const badRel = createReleaseArtifacts(path.join(locTmp, `docker-bad-${idx}`), "1.5.5", bc.entries);
        const badRes = await runBash(
          bashBin,
          ["--noprofile", "--norc", toPosix(DOCKER_CTL_SCRIPT), "verify-release-files", "--version", "1.5.5", "--dir", toPosix(path.dirname(badRel.bundlePath))],
          { env: locEnv, encoding: "utf8" },
        );
        assert.notEqual(badRes.status, 0, `[${loc}] docker-ctl.sh ${bc.name} 必须被拦截`);
        assert.match(badRes.stderr, bc.expect, `[${loc}] docker-ctl.sh ${bc.name} stderr=${badRes.stderr}`);
      }

      // 2) linketic-upgrade.sh 预检正例与负例
      const { setupEnv, makePkg } = makeUpgradeScriptFixture(path.join(locTmp, "native"));
      const beforeNativeHelp = helpCount();
      const sOk = setupEnv("ok", [binDir], { LC_ALL: loc, LANG: loc });
      const okPkg = path.join(sOk.sDir, "native-ok.tar.gz");
      const okSha = makePkg(okPkg, { version: "1.5.5", arch: "linux/amd64", target_schema_version: 10 }, [
        { name: "README-站长必读.txt", content: "站长中文说明\n" },
        { name: "ops/", type: "dir" },
        { name: "ops/native/", type: "dir" },
        { name: "ops/native/README-站长必读.txt", content: "原生中文说明\n" },
      ]);
      const okNative = await sOk.run(`00000000-0000-4000-8000-0000000008${loc === "C" ? "01" : "02"}`, [
        "--source",
        "upload",
        "--package",
        toPosix(okPkg),
        "--require-sha256",
        "--sha256",
        okSha,
        "--expected-version",
        "1.5.5",
        "--expected-arch",
        "linux/amd64",
      ]);
      assert.equal(okNative.status, 0, `[${loc}] linketic-upgrade.sh 中文原生包应通过: stdout=${okNative.stdout} stderr=${okNative.stderr}`);
      assert.ok(helpCount() > beforeNativeHelp, `[${loc}] linketic-upgrade.sh 必须触发分段 tar --help 替身`);

      const nativeBadCases = [
        { name: "真实反斜杠", extra: [{ name: "dir\\evil.txt", content: "evil" }], expect: /路径安全预检失败/ },
        { name: "绝对路径", extra: [{ name: "/etc/evil.txt", content: "evil" }], expect: /路径安全预检失败/ },
        { name: "路径穿越(..)", extra: [{ name: "../escape.txt", content: "evil" }], expect: /路径安全预检失败/ },
        { name: "越界软链(/)", extra: [{ name: "bin/evil-link", type: "symlink", linkname: "/etc/passwd" }], expect: /链接安全预检失败/ },
        { name: "越界软链(..)", extra: [{ name: "bin/evil-rel-link", type: "symlink", linkname: "../../outside" }], expect: /链接安全预检失败/ },
      ];
      for (const [idx, bc] of nativeBadCases.entries()) {
        const sBad = setupEnv(`bad-${idx}`, [binDir], { LC_ALL: loc, LANG: loc });
        const badPkg = path.join(sBad.sDir, `native-bad-${idx}.tar.gz`);
        const badSha = makePkg(badPkg, { version: "1.5.5", arch: "linux/amd64", target_schema_version: 10 }, bc.extra);
        const badRes = await sBad.run(`00000000-0000-4000-8000-0000000009${loc === "C" ? "0" : "1"}${idx}`, [
          "--source",
          "upload",
          "--package",
          toPosix(badPkg),
          "--require-sha256",
          "--sha256",
          badSha,
          "--expected-version",
          "1.5.5",
          "--expected-arch",
          "linux/amd64",
        ]);
        assert.notEqual(badRes.status, 0, `[${loc}] linketic-upgrade.sh ${bc.name} 必须被拦截`);
        assert.match(badRes.stderr, bc.expect, `[${loc}] linketic-upgrade.sh ${bc.name} stderr=${badRes.stderr}`);
        sBad.assertUntouched();
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
