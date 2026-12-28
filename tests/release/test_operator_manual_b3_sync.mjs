import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..", "..");
const BUILD_SCRIPT = path.join(ROOT, "scripts", "build-operator-manual.mjs");
const DOCS_DIR = path.join(ROOT, "docs", "operator");

function decodeHtml(str) {
  return String(str)
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&amp;", "&");
}

function stripTags(html) {
  return decodeHtml(html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
}

function extractSections(fullHtml) {
  const sections = new Map();
  const re = /<article class="section-card" id="(sec-[^"]+)">([\s\S]*?)<\/article>/g;
  let m;
  while ((m = re.exec(fullHtml)) !== null) {
    sections.set(m[1], m[2]);
  }
  return sections;
}

function extractCodeBlocks(sectionHtml) {
  const blocks = [];
  const re = /<pre><code>([\s\S]*?)<\/code><\/pre>/g;
  let m;
  while ((m = re.exec(sectionHtml)) !== null) {
    blocks.push(decodeHtml(m[1]));
  }
  return blocks;
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runBuilder(args = []) {
  return execFileSync(process.execPath, [BUILD_SCRIPT, ...args], {
    cwd: ROOT,
    stdio: "pipe",
    encoding: "utf8",
  });
}

function assertChapter11ThreeRoutes(ch11Html, label) {
  const text = stripTags(ch11Html);
  const allCode = extractCodeBlocks(ch11Html).join("\n");

  // 严禁复发 B3 严重错误：把目录 <BACKUP_DIR> 传给 docker-ctl.sh restore
  assert.doesNotMatch(
    text,
    /docker-ctl\.sh\s+restore\s+<BACKUP_DIR>/i,
    `[${label}] 第 11 章仍存在把 <BACKUP_DIR> 传给 docker-ctl.sh restore 的严重错误`,
  );
  assert.doesNotMatch(
    allCode,
    /docker-ctl\.sh\s+(?:restore|verify-backup)\s+<BACKUP_DIR>/i,
    `[${label}] 第 11 章代码块中把 <BACKUP_DIR> 传给了 docker-ctl.sh`,
  );

  // 必须清晰分为路线 A / 路线 B / 路线 C
  assert.match(text, /路线\s*A.*Linux\s*原生/, `[${label}] 第 11 章缺少路线 A（Linux 原生）`);
  assert.match(text, /路线\s*B.*Docker\s*内置\s*PostgreSQL/, `[${label}] 第 11 章缺少路线 B（Docker 内置 PostgreSQL）`);
  assert.match(text, /路线\s*C.*Docker\s*外接\s*PostgreSQL/, `[${label}] 第 11 章缺少路线 C（Docker 外接 PostgreSQL）`);

  // 路线 A：linketicctl 备份目录 + backup-manifest.json + verify-backup + restore --confirm
  assert.match(allCode, /sudo\s+(?:\/opt\/linketic\/ops\/)?linketicctl\s+backup/, `[${label}] 路线 A 缺少 linketicctl backup`);
  assert.match(text, /backup-manifest\.json/, `[${label}] 路线 A 缺少 backup-manifest.json 说明`);
  assert.match(allCode, /sudo\s+(?:\/opt\/linketic\/ops\/)?linketicctl\s+verify-backup\s+<BACKUP_DIR>/, `[${label}] 路线 A 缺少 linketicctl verify-backup <BACKUP_DIR>`);
  assert.match(allCode, /sudo\s+(?:\/opt\/linketic\/ops\/)?linketicctl\s+restore\s+<BACKUP_DIR>\s+--confirm/, `[${label}] 路线 A 缺少 linketicctl restore <BACKUP_DIR> --confirm`);

  // 路线 B：Docker 内置 PG (.dump + .meta.json + verify-backup [--sha256] + CONFIRM_RESTORE=YES restore .dump + 告警标红)
  assert.match(text, /\.meta\.json/, `[${label}] 路线 B 缺少 .meta.json 说明`);
  assert.match(allCode, /bash\s+\.\/docker-ctl\.sh\s+backup/, `[${label}] 路线 B 缺少 docker-ctl.sh backup`);
  assert.match(
    allCode,
    /bash\s+\.\/docker-ctl\.sh\s+verify-backup\s+\.\/backups\/linketic-pg-<[^>]+>\.dump/,
    `[${label}] 路线 B 缺少 docker-ctl.sh verify-backup ./backups/linketic-pg-<时间戳>.dump`,
  );
  assert.match(allCode, /--sha256\s+<[^>]+>/, `[${label}] 路线 B 缺少无清单归档 --sha256 核验命令`);
  assert.match(
    allCode,
    /CONFIRM_RESTORE=YES\s+bash\s+\.\/docker-ctl\.sh\s+restore\s+\.\/backups\/linketic-pg-<[^>]+>\.dump/,
    `[${label}] 路线 B 缺少 CONFIRM_RESTORE=YES bash ./docker-ctl.sh restore ./backups/linketic-pg-<时间戳>.dump`,
  );
  assert.match(
    ch11Html,
    /<blockquote class="callout-warn">[\s\S]*?\.dump[\s\S]*?(?:不可传目录|严禁传入(?:备份)?目录|不要传目录)[\s\S]*?<\/blockquote>/,
    `[${label}] 路线 B 缺少标红告警块（明确必须传 .dump 文件路径、不可传目录）`,
  );

  // 路线 C：Docker 外接 PG 人工受控流程
  assert.match(text, /拒绝自动(?:覆盖|恢复)外接/, `[${label}] 路线 C 缺少 docker-ctl.sh restore 拒绝自动覆盖外接库说明`);
  assert.match(allCode, /chmod\s+0?600\s+\S*pgpass/i, `[${label}] 路线 C 缺少 0600 临时 PGPASSFILE 命令`);
  assert.match(allCode, /PGPASSFILE=/, `[${label}] 路线 C 缺少 PGPASSFILE 使用示例`);
  assert.match(allCode, /sha256sum/, `[${label}] 路线 C 缺少 sha256sum 核验步骤`);
  assert.match(allCode, /pg_restore\s+--list/, `[${label}] 路线 C 缺少 pg_restore --list 核验步骤`);
  assert.match(
    allCode,
    /pg_restore[\s\S]*?--clean\s+--if-exists\s+--no-owner\s+--no-privileges/,
    `[${label}] 路线 C 缺少 pg_restore --clean --if-exists --no-owner --no-privileges`,
  );
  assert.match(allCode, /rm\s+-f\s+\S*pgpass/i, `[${label}] 路线 C 缺少恢复后立即 rm -f 临时密码文件命令`);

  // 通用必需安全要素
  assert.match(text, /FIELD_ENCRYPTION_KEY/, `[${label}] 第 11 章缺少 FIELD_ENCRYPTION_KEY 备份提醒`);
  assert.match(text, /MinIO/, `[${label}] 第 11 章缺少 MinIO 卷说明`);
  assert.match(text, /S3\/R2|R2\/S3/, `[${label}] 第 11 章缺少 S3/R2 桶说明`);
  assert.match(text, /暂停写入|停写/, `[${label}] 第 11 章缺少暂停写入要求`);
  assert.match(text, /排空/, `[${label}] 第 11 章缺少排空队列要求`);
  assert.match(allCode, /information_schema\.tables/i, `[${label}] 第 11 章缺少空库核验 SQL`);
  assert.match(text, /ALLOW_REAL_EMAIL/, `[${label}] 第 11 章缺少隔离演练关闭 ALLOW_REAL_EMAIL 说明`);
  assert.match(text, /ALLOW_PAID_CHECKOUT/, `[${label}] 第 11 章缺少隔离演练关闭 ALLOW_PAID_CHECKOUT 说明`);
  assert.match(text, /ALLOW_EXTERNAL_PUBLISH/, `[${label}] 第 11 章缺少隔离演练关闭 ALLOW_EXTERNAL_PUBLISH 说明`);
  assert.match(text, /恢复确认条件|确认条件/, `[${label}] 第 11 章缺少恢复确认条件说明`);

  // R6: 严禁无 -f 的裸 docker compose --env-file .env exec -T postgres，必须首推 check-empty-db 并给出三路线显式 -f/-p 手工命令
  assert.doesNotMatch(
    allCode,
    /docker\s+compose\s+--env-file\s+\.env\s+exec\s+-T\s+postgres/,
    `[${label}] R6 违例：第 11 章仍含未指定 -f 的裸 docker compose --env-file .env exec -T postgres`,
  );
  assert.match(
    allCode,
    /bash\s+\.\/docker-ctl\.sh\s+check-empty-db/,
    `[${label}] R6 违例：第 11 章缺少三路线通用的 bash ./docker-ctl.sh check-empty-db 命令`,
  );
  for (const yml of ["docker-compose.yml", "docker-compose.bt.yml", "docker-compose.1panel.yml"]) {
    const escapedYml = yml.replaceAll(".", "\\.");
    assert.match(
      allCode,
      new RegExp(
        `docker\\s+compose\\s+-f\\s+${escapedYml}\\s+--env-file\\s+\\.env\\s+-p\\s+"\\$\\{COMPOSE_PROJECT_NAME:-linketic\\}"\\s+exec\\s+-T\\s+postgres`,
      ),
      `[${label}] R6 违例：第 11 章缺少显式指定 -f ${yml} --env-file .env -p "\${COMPOSE_PROJECT_NAME:-linketic}" 的手工空库核验命令`,
    );
  }
  assert.match(
    ch11Html,
    /<blockquote class="callout-warn">[\s\S]*?-f[\s\S]*?(?:查询失败|非\s*<code>?0<\/code>?|返回值非\s*<code>?0<\/code>?)[\s\S]*?(?:停止恢复|立即停止)[\s\S]*?<\/blockquote>/,
    `[${label}] R6 违例：第 11 章缺少标红告警块（禁止无 -f 默认查找且查询失败或返回值非 0 必须立即停止恢复）`,
  );
  assert.match(
    text,
    /--require-empty/,
    `[${label}] R6 违例：第 11 章步骤 B3 缺少 restore 可选 --require-empty 说明`,
  );
}

function collectFutureTargetViolations(sections, expectedVersion, disallowedVersions) {
  const violations = [];
  const verRegex = new RegExp(`(?:^|[^0-9.])(${disallowedVersions.map((v) => v.replaceAll(".", "\\.")).join("|")})(?:$|[^0-9.])`);

  for (const [secId, html] of sections.entries()) {
    const blocks = extractCodeBlocks(html);
    for (const block of blocks) {
      for (const rawLine of block.split("\n")) {
        const line = rawLine.trim();
        if (!line) continue;
        if (/rollback\s+linketic\/linketic:\d+\.\d+\.\d+/i.test(line)) continue;
        if (verRegex.test(line)) {
          violations.push(`[${secId} code] 旧版本命令残留: ${line}`);
        }
      }
    }

    const withoutCodeBlocks = html.replace(/<div class="code-box">[\s\S]*?<\/div>/g, "\n");
    const chunks = withoutCodeBlocks
      .split(/<\/?(?:p|li|h[1-4]|tr|blockquote|hr)[^>]*>/)
      .map((c) => stripTags(c))
      .filter(Boolean);

    for (const line of chunks) {
      if (!verRegex.test(line)) continue;
      for (const m of line.match(/linketic-v(\d+\.\d+\.\d+)-(?:linux-amd64|docker-bundle|docker-images-amd64)\.tar\.gz/gi) || []) {
        if (!m.includes(expectedVersion)) violations.push(`[${secId}] 资产包名旧版本残留: ${line}`);
      }
      for (const m of line.match(/Linketic-v(\d+\.\d+\.\d+)-(?:operator-manual|quickstart|cheatsheet|config-worksheet)-zh\.html/gi) || []) {
        if (!m.includes(expectedVersion)) violations.push(`[${secId}] 手册名旧版本残留: ${line}`);
      }
      for (const m of line.match(/releases\/download\/v(\d+\.\d+\.\d+)/gi) || []) {
        if (!m.includes(expectedVersion)) violations.push(`[${secId}] Release URL 旧版本残留: ${line}`);
      }
      for (const m of line.match(/"version"\s*:\s*"(\d+\.\d+\.\d+)"/gi) || []) {
        if (!m.includes(expectedVersion)) violations.push(`[${secId}] /api/v1/meta 旧版本残留: ${line}`);
      }
      for (const im of line.matchAll(/linketic\/linketic:(\d+\.\d+\.\d+)/g)) {
        if (im[1] !== expectedVersion) {
          const isRollbackCtx = /回滚|回退|rollback|上一稳定版本/i.test(line) && /历史回滚示例/.test(line);
          if (!isRollbackCtx) {
            violations.push(`[${secId}] 镜像标签 ${im[0]} 未同步且非历史回滚示例: ${line}`);
          }
        }
      }
      if (/^Linketic v\d+\.\d+\.\d+|^独立教程：[^\n]*Linketic v\d+\.\d+\.\d+/.test(line)) {
        if (!line.includes(`v${expectedVersion}`)) {
          violations.push(`[${secId}] 标题未同步到 v${expectedVersion}: ${line}`);
        }
      }
      if (/适用版本/.test(line)) {
        const targets = [...line.matchAll(/→\s*v?(\d+\.\d+\.\d+)/g)];
        if (targets.length > 0) {
          for (const tm of targets) {
            if (tm[1] !== expectedVersion) {
              violations.push(`[${secId}] 适用版本升级目标未同步: ${line}`);
            }
          }
        } else if (!line.includes(`v${expectedVersion}`) && !/历史起点/.test(line)) {
          violations.push(`[${secId}] 适用版本未同步: ${line}`);
        }
      }
    }
  }
  return violations;
}

test("B3: 解析当前版本离线 HTML 第 11 章不含 docker-ctl.sh restore <BACKUP_DIR> 且完整拆分 A/B/C 三路线", () => {
  const repoVersion = fs.readFileSync(path.join(ROOT, "VERSION"), "utf8").trim();
  const outDir = makeTempDir("lk-b3-current-");
  try {
    runBuilder(["--out-dir", outDir]);
    const manualFile = path.join(outDir, `Linketic-v${repoVersion}-operator-manual-zh.html`);
    const sections = extractSections(fs.readFileSync(manualFile, "utf8"));
    const ch11 = sections.get("sec-ch11");
    assert.ok(ch11, "离线手册缺少第 11 章 sec-ch11");
    assertChapter11ThreeRoutes(ch11, `current-${repoVersion}`);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test("A1–A3 文档同步与 v1.2.3 站长安全升级和回退专节完整落地", () => {
  const repoVersion = fs.readFileSync(path.join(ROOT, "VERSION"), "utf8").trim();
  const outDir = makeTempDir("lk-a123-current-");
  try {
    runBuilder(["--out-dir", outDir]);
    const manualFile = path.join(outDir, `Linketic-v${repoVersion}-operator-manual-zh.html`);
    const sections = extractSections(fs.readFileSync(manualFile, "utf8"));

    const ldText = stripTags(sections.get("sec-deploy-ld"));
    const ch10Text = stripTags(sections.get("sec-ch10"));
    const ch12Text = stripTags(sections.get("sec-ch12"));
    const cheatText = stripTags(sections.get("sec-cheatsheet"));
    const tsText = stripTags(sections.get("sec-troubleshooting"));

    // A1: verify-backup .meta.json / SHA-256 / --sha256
    for (const [name, txt] of [
      ["deploy-linux-docker", ldText],
      ["10-maintenance", ch10Text],
      ["cheatsheet", cheatText],
      ["12-upgrade", ch12Text],
    ]) {
      assert.match(txt, /\.meta\.json/, `[${name}] 缺少 A1 .meta.json 说明`);
      assert.match(txt, /--sha256/, `[${name}] 缺少 A1 --sha256 说明`);
    }
    assert.match(tsText, /\.meta\.json/, "[troubleshooting] 缺少 A1 .meta.json / 校验排障");

    // A2: GATEWAY_MODE=tls 持久化与 ALLOW_GATEWAY_MODE_SWITCH=YES 防误切
    for (const [name, txt] of [
      ["deploy-linux-docker", ldText],
      ["12-upgrade", ch12Text],
      ["cheatsheet", cheatText],
      ["troubleshooting", tsText],
    ]) {
      assert.match(txt, /GATEWAY_MODE=tls/, `[${name}] 缺少 A2 GATEWAY_MODE=tls 持久化说明`);
      assert.match(txt, /ALLOW_GATEWAY_MODE_SWITCH=YES/, `[${name}] 缺少 A2 ALLOW_GATEWAY_MODE_SWITCH=YES 防误切说明`);
    }
    assert.match(ldText, /init-env[^\n]*--gateway\s+tls/, "[deploy-linux-docker] 缺少 init-env --gateway tls 说明");
    assert.match(ch10Text, /GATEWAY_MODE=tls/, "[10-maintenance] 缺少 A2 GATEWAY_MODE=tls 说明");

    // A3 与 v1.2.3 站长安全升级与回退专节
    assert.match(ch12Text, /v1\.2\.3/, "[12-upgrade] 缺少正在运行 v1.2.3 站长升级与回退专节");
    assert.match(ch12Text, /v1\.2\.2/, "[12-upgrade] 缺少安全回退到 v1.2.2 说明");
    assert.match(ch12Text, /不覆盖.*Release|保留.*v1\.2\.3.*Release/, "[12-upgrade] 缺少不覆盖旧 Release v1.2.3 提醒");
    assert.match(ch12Text, /verify-backup/, "[12-upgrade] 缺少升级前 verify-backup 核验步骤");
    assert.match(ch12Text, /勿覆盖\s*\.env|绝不覆盖.*\.env|不要覆盖.*\.env/, "[12-upgrade] 缺少解压新 bundle 勿覆盖 .env 提醒");
    assert.match(ch12Text, /docker load/, "[12-upgrade] 缺少 docker load 新镜像步骤");
    assert.match(ch12Text, /TLS.*兼容|旧版专用严格\s*TLS|runtime-config\.js/, "[12-upgrade] 缺少 A3 TLS 严格兼容校验说明");
    assert.match(ch12Text, /Schema.*兼容|向后兼容窗口|manual_db_restore_required/, "[12-upgrade] 缺少 Schema 兼容性边界说明");
    assert.match(ch12Text, /绝不.*-v|严禁.*-v|切勿加\s*-v/, "[12-upgrade] 缺少绝不加 -v 删卷提醒");
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test("未来版本 1.2.4 / 1.2.5 / 1.2.6 自动同步零遗漏且保留历史起点与回滚示例（不污染工作区 VERSION）", () => {
  const versionBefore = fs.readFileSync(path.join(ROOT, "VERSION"), "utf8");
  const cases = [
    { version: "1.2.4", schema: 10 },
    { version: "1.2.5", schema: 11 },
    { version: "1.2.6", schema: 12 },
  ];

  for (const tc of cases) {
    const outDir = makeTempDir(`lk-future-${tc.version}-`);
    try {
      runBuilder(["--version", tc.version, "--schema", String(tc.schema), "--out-dir", outDir]);
      const manualFile = path.join(outDir, `Linketic-v${tc.version}-operator-manual-zh.html`);
      const quickFile = path.join(outDir, `Linketic-v${tc.version}-quickstart-zh.html`);
      const cheatFile = path.join(outDir, `Linketic-v${tc.version}-cheatsheet-zh.html`);
      const wsFile = path.join(outDir, `Linketic-v${tc.version}-config-worksheet-zh.html`);

      for (const f of [manualFile, quickFile, cheatFile, wsFile]) {
        assert.ok(fs.existsSync(f), `[${tc.version}] 缺少输出文件 ${path.basename(f)}`);
        const raw = fs.readFileSync(f, "utf8");
        assert.equal(raw.includes("\r\n"), false, `[${tc.version}] ${path.basename(f)} 含 CRLF`);
        assert.ok(raw.includes(`Linketic v${tc.version}`), `[${tc.version}] ${path.basename(f)} 标题缺少 v${tc.version}`);
      }

      const fullHtml = fs.readFileSync(manualFile, "utf8");
      const sections = extractSections(fullHtml);
      assert.equal(sections.size, 21, `[${tc.version}] 章节数应为 21`);

      // 零旧版本目标残留
      const violations = collectFutureTargetViolations(sections, tc.version, ["1.2.0", "1.2.2", "1.2.3"]);
      assert.deepEqual(violations, [], `[${tc.version}] 存在旧版本目标残留:\n${violations.join("\n")}`);

      // 第 11 章三种恢复路线命令准确无误
      assertChapter11ThreeRoutes(sections.get("sec-ch11"), `future-${tc.version}`);

      // 第 12 章仍准确保留历史起点与历史回滚示例
      const ch12Text = stripTags(sections.get("sec-ch12"));
      for (const hist of ["v1.1.3", "v1.1.8", "v1.1.9", "v1.2.0", "v1.2.2", "v1.2.3"]) {
        assert.ok(ch12Text.includes(hist), `[${tc.version}] 第 12 章丢失历史起点/回滚参考 ${hist}`);
      }
      assert.match(ch12Text, new RegExp(`Linketic v${tc.version}`), `[${tc.version}] 第 12 章目标版本未同步`);
      assert.match(ch12Text, new RegExp(`Schema\\s*v${tc.schema}\\s*/\\s*v${tc.schema}`), `[${tc.version}] 第 12 章目标 Schema 未同步`);
      assert.match(ch12Text, new RegExp(`linketic/linketic:${tc.version}`), `[${tc.version}] 第 12 章目标镜像标签未同步`);
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }

  // 在隔离临时副本测试 --docs-dir + --sync-docs 幂等写回（绝不修改仓库文件）
  const sandbox = makeTempDir("lk-sync-docs-sandbox-");
  const sandboxDocs = path.join(sandbox, "operator");
  const sandboxOut = path.join(sandbox, "out");
  try {
    fs.cpSync(DOCS_DIR, sandboxDocs, { recursive: true });
    const out1 = runBuilder([
      "--docs-dir", sandboxDocs,
      "--version", "1.2.4",
      "--schema", "11",
      "--sync-docs",
      "--out-dir", sandboxOut,
    ]);
    assert.match(out1, /\[sync-docs\]/, "首次 --sync-docs 应打印同步报告");
    for (const f of fs.readdirSync(sandboxDocs).filter((n) => n.endsWith(".md"))) {
      const content = fs.readFileSync(path.join(sandboxDocs, f), "utf8");
      assert.equal(content.includes("\r\n"), false, `同步后 ${f} 不应包含 CRLF`);
      assert.ok(content.includes("v1.2.4"), `同步后 ${f} 应包含 v1.2.4`);
    }
    const out2 = runBuilder([
      "--docs-dir", sandboxDocs,
      "--version", "1.2.4",
      "--schema", "11",
      "--sync-docs",
      "--out-dir", sandboxOut,
    ]);
    assert.match(out2, /已同步 0\/21 份/, "二次 --sync-docs 必须幂等（0/21 变更）");
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }

  const versionAfter = fs.readFileSync(path.join(ROOT, "VERSION"), "utf8");
  assert.equal(versionAfter, versionBefore, "测试严禁修改仓库根目录 VERSION 文件");
});

test("固化「Linketic 长期分支规则（每批必做）」至 4 份核心文档且 docs/operator/*.md 全为纯 LF", () => {
  const targets = [
    path.join(ROOT, "AGENTS.md"),
    path.join(ROOT, "docs", "02-delivery.md"),
    path.join(ROOT, "docs", "25-release.md"),
    path.join(ROOT, "docs", "operator", "go-live-checklist.md"),
  ];

  const requiredSnippets = [
    "唯一长期分支是 `main`",
    "开发分支仅在当前批次临时使用",
    "清理所有非 `main` 分支",
    "保留历史 Tag、Release 与提交历史",
    "不得以强删丢失成果",
    "不得默认豁免",
    "git fetch origin --prune",
    "git branch --show-current",
    "git for-each-ref --format='%(refname:short)' refs/heads/",
    "git ls-remote --heads origin",
    "refs/heads/main",
    "任何额外分支都算未完成",
  ];

  for (const file of targets) {
    const raw = fs.readFileSync(file, "utf8");
    const rel = path.relative(ROOT, file);
    for (const snippet of requiredSnippets) {
      assert.ok(raw.includes(snippet), `[${rel}] 缺少分支规则必填项: ${snippet}`);
    }
  }

  // 全量检查 docs/operator/*.md 纯 LF
  for (const f of fs.readdirSync(DOCS_DIR).filter((n) => n.endsWith(".md"))) {
    const raw = fs.readFileSync(path.join(DOCS_DIR, f), "utf8");
    assert.equal(raw.includes("\r\n"), false, `docs/operator/${f} 存在 CRLF`);
  }
});

function extractSection53Html(ch12Html) {
  const m = ch12Html.match(/<h3>5\.3[\s\S]*?(?=<h2>6\.|$)/);
  assert.ok(m, "第 12 章未找到第 5.3 节标题");
  return m[0];
}

test("R5: 移除统一回滚正则后，第 5.3 节与各路线在 1.2.4 / 1.2.5 / 1.2.6 / 9.9.9 下精确保留 v1.2.3/v1.2.2 标签且零 1.1.9 错指", () => {
  const cases = [
    { version: "1.2.4", schema: 10 },
    { version: "1.2.5", schema: 11 },
    { version: "1.2.6", schema: 12 },
    { version: "9.9.9", schema: 12 },
  ];

  for (const tc of cases) {
    const outDir = makeTempDir(`lk-r5-${tc.version}-`);
    try {
      runBuilder(["--version", tc.version, "--schema", String(tc.schema), "--out-dir", outDir]);
      const manualFile = path.join(outDir, `Linketic-v${tc.version}-operator-manual-zh.html`);
      const sections = extractSections(fs.readFileSync(manualFile, "utf8"));

      const ch12Html = sections.get("sec-ch12");
      const sec53Html = extractSection53Html(ch12Html);
      const sec53Text = stripTags(sec53Html);
      const sec53Code = extractCodeBlocks(sec53Html).join("\n");

      // 第 5.3 节严禁把 v1.2.3 / v1.2.2 回退错指为 1.1.9
      assert.doesNotMatch(
        sec53Text,
        /linketic\/linketic:1\.1\.9/,
        `[${tc.version}] R5 违例：第 5.3 节仍出现错指 linketic/linketic:1.1.9`,
      );
      assert.doesNotMatch(
        sec53Code,
        /rollback\s+linketic\/linketic:1\.1\.9/,
        `[${tc.version}] R5 违例：第 5.3 节代码块仍出现 rollback linketic/linketic:1.1.9`,
      );

      // 必须优先给出升级前精确镜像占位符，同时完整保留 v1.2.3 与 v1.2.2 的精确可复制回退命令
      assert.match(
        sec53Code,
        /bash\s+\.\/docker-ctl\.sh\s+rollback\s+<升级前记录的历史镜像标签>/,
        `[${tc.version}] R5 违例：第 5.3 节缺少通用回退占位命令 <升级前记录的历史镜像标签>`,
      );
      assert.match(
        sec53Code,
        /bash\s+\.\/docker-ctl\.sh\s+rollback\s+linketic\/linketic:1\.2\.3/,
        `[${tc.version}] R5 违例：第 5.3 节丢失 v1.2.3 精确回退命令`,
      );
      assert.match(
        sec53Code,
        /bash\s+\.\/docker-ctl\.sh\s+rollback\s+linketic\/linketic:1\.2\.2/,
        `[${tc.version}] R5 违例：第 5.3 节丢失 v1.2.2 精确回退命令`,
      );

      // 宝塔与 1Panel 回退说明也必须明确对应 1.2.3 / 1.2.2 标签
      assert.match(
        sec53Text,
        /宝塔[\s\S]*?1Panel[\s\S]*?linketic\/linketic:1\.2\.3[\s\S]*?linketic\/linketic:1\.2\.2/,
        `[${tc.version}] R5 违例：第 5.3 节宝塔/1Panel 回退说明未明确保留 1.2.3 与 1.2.2 标签`,
      );

      // 全审第 12 章、Linux/宝塔/1Panel 部署教程与速查表，严禁出现错指 1.1.9 的回滚镜像命令
      for (const [secId, label] of [
        ["sec-ch12", "12-upgrade-and-rollback"],
        ["sec-deploy-ld", "deploy-linux-docker"],
        ["sec-deploy-bt", "deploy-baota-docker"],
        ["sec-deploy-1p", "deploy-1panel-docker"],
        ["sec-cheatsheet", "cheatsheet"],
      ]) {
        const txt = stripTags(sections.get(secId));
        assert.doesNotMatch(
          txt,
          /linketic\/linketic:1\.1\.9/,
          `[${tc.version}] R5 违例：[${label}] 仍残留错指 linketic/linketic:1.1.9`,
        );
      }
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }
});

test("R4 与 R1/R2/R3 运维说明完整同步至第 11/12 章、Linux Docker 教程、速查表与排障手册", () => {
  const repoVersion = fs.readFileSync(path.join(ROOT, "VERSION"), "utf8").trim();
  const outDir = makeTempDir("lk-r1234-sync-");
  try {
    runBuilder(["--out-dir", outDir]);
    const manualFile = path.join(outDir, `Linketic-v${repoVersion}-operator-manual-zh.html`);
    const sections = extractSections(fs.readFileSync(manualFile, "utf8"));

    const ch11Text = stripTags(sections.get("sec-ch11"));
    const ch12Text = stripTags(sections.get("sec-ch12"));
    const ldText = stripTags(sections.get("sec-deploy-ld"));
    const cheatText = stripTags(sections.get("sec-cheatsheet"));
    const tsText = stripTags(sections.get("sec-troubleshooting"));

    // R4: 第 12 章明确旧版 TLS 配置对齐步骤与窄范围自动对齐保护
    assert.match(ch12Text, /docker\s+inspect|docker\s+ps/, "[R4] 第 12 章缺少先核实运行容器模式步骤");
    assert.match(
      ch12Text,
      /cp\s+-p\s+\.env\s+\.env\.bak-gw\s*&&\s*chmod\s+600\s+\.env\.bak-gw/,
      "[R4] 第 12 章缺少备份 .env 命令（cp -p .env .env.bak-gw && chmod 600 .env.bak-gw）",
    );
    assert.match(ch12Text, /仅当运行态为\s*tls[\s\S]*?USE_GATEWAY=1[\s\S]*?GATEWAY_MODE=internal/, "[R4] 第 12 章缺少窄范围自动对齐保护精确条件说明");

    // R1: --external-backup / 备份来源强校验（mode/database/source_host/source_port + --allow-source + ALLOW_BACKUP_SOURCE_MISMATCH=YES）
    for (const [name, txt] of [
      ["11-backup-restore-migration", ch11Text],
      ["12-upgrade-and-rollback", ch12Text],
      ["deploy-linux-docker", ldText],
      ["cheatsheet", cheatText],
      ["troubleshooting", tsText],
    ]) {
      assert.match(txt, /source_host/, `[R1][${name}] 缺少 source_host 来源校验说明`);
      assert.match(txt, /source_port/, `[R1][${name}] 缺少 source_port 来源校验说明`);
      assert.match(txt, /--allow-source/, `[R1][${name}] 缺少 --allow-source <host:port> 说明`);
      assert.match(txt, /ALLOW_BACKUP_SOURCE_MISMATCH=YES/, `[R1][${name}] 缺少 ALLOW_BACKUP_SOURCE_MISMATCH=YES 说明`);
    }

    // R2: rollback 有方向 Schema 兼容窗口（v10 → v9；低于目标镜像如 v9 → v10 / v0 → v10 拒绝并提示先走 upgrade）
    for (const [name, txt] of [
      ["12-upgrade-and-rollback", ch12Text],
      ["deploy-linux-docker", ldText],
      ["cheatsheet", cheatText],
      ["troubleshooting", tsText],
    ]) {
      assert.match(txt, /v10\s*→\s*v9/, `[R2][${name}] 缺少已验证有方向兼容窗口 v10 → v9 说明`);
      assert.match(txt, /低于目标镜像/, `[R2][${name}] 缺少数据库 Schema 低于目标镜像拒绝说明`);
      assert.match(txt, /upgrade/, `[R2][${name}] 缺少拒绝后提示先走 upgrade 迁移说明`);
    }

    // R3: restart 绝不切换或持久化网关模式；受控切换必须用 ALLOW_GATEWAY_MODE_SWITCH=YES USE_GATEWAY=<0|1> bash ./docker-ctl.sh up 或 apply-domain
    for (const [name, txt] of [
      ["11-backup-restore-migration", ch11Text],
      ["12-upgrade-and-rollback", ch12Text],
      ["deploy-linux-docker", ldText],
      ["cheatsheet", cheatText],
      ["troubleshooting", tsText],
    ]) {
      assert.match(txt, /restart[\s\S]{0,40}绝不(?:切换|修改)[\s\S]{0,20}持久化网关模式|restart[\s\S]{0,30}绝不切换或持久化网关模式/, `[R3][${name}] 缺少 restart 绝不切换或持久化网关模式说明`);
      assert.match(
        txt,
        /ALLOW_GATEWAY_MODE_SWITCH=YES\s+USE_GATEWAY=<0\|1>\s+bash\s+\.\/docker-ctl\.sh\s+up/,
        `[R3][${name}] 缺少受控切换网关命令 ALLOW_GATEWAY_MODE_SWITCH=YES USE_GATEWAY=<0|1> bash ./docker-ctl.sh up`,
      );
    }
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});
