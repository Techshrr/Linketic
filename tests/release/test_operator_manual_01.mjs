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
const MANIFEST_SCRIPT = path.join(ROOT, "scripts", "release-manifest.mjs");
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
  execFileSync(process.execPath, [BUILD_SCRIPT, ...args], {
    cwd: ROOT,
    stdio: "pipe",
    encoding: "utf8",
  });
}

function createFiveAssetDir(version) {
  const dir = makeTempDir(`linketic-assets-${version}-`);
  const assets = [
    `linketic-v${version}-linux-amd64.tar.gz`,
    `linketic-v${version}-docker-bundle.tar.gz`,
    `linketic-v${version}-docker-images-amd64.tar.gz`,
    `Linketic-v${version}-operator-manual-zh.html`,
  ];
  const sums = [];
  for (const name of assets) {
    fs.writeFileSync(path.join(dir, name), `placeholder:${name}\n`, "utf8");
    sums.push(`${"a".repeat(64)}  ${name}`);
  }
  fs.writeFileSync(path.join(dir, "SHA256SUMS"), sums.join("\n") + "\n", "utf8");
  return { dir, assets: new Set([...assets, "SHA256SUMS"]) };
}

function collectCurrentTargetViolations(sections, expectedVersion, disallowedVersions) {
  const violations = [];
  const verRegex = new RegExp(`(?:^|[^0-9.])(${disallowedVersions.map((v) => v.replaceAll(".", "\\.")).join("|")})(?:$|[^0-9.])`);

  for (const [secId, html] of sections.entries()) {
    const blocks = extractCodeBlocks(html);
    for (const block of blocks) {
      for (const rawLine of block.split("\n")) {
        const line = rawLine.trim();
        if (!line) continue;
        // 明确标注为历史回滚示例的 rollback 命令允许出现历史版本
        const isAnnotatedRollback = /rollback\s+linketic\/linketic:\d+\.\d+\.\d+/i.test(line);
        if (isAnnotatedRollback) continue;
        if (verRegex.test(line)) {
          violations.push(`[${secId} code] 发现旧版本目标命令: ${line}`);
        }
      }
    }

    // 检查非代码块中的文件下载名、镜像标签、Release URL、标题、适用版本目标与 /api/v1/meta
    const withoutCodeBlocks = html.replace(/<div class="code-box">[\s\S]*?<\/div>/g, "\n");
    const chunks = withoutCodeBlocks
      .split(/<\/?(?:p|li|h[1-4]|tr|blockquote|hr)[^>]*>/)
      .map((c) => stripTags(c))
      .filter(Boolean);

    for (const line of chunks) {
      if (!verRegex.test(line)) continue;
      // 严禁把旧版本作为下载包名、离线手册名、镜像标签（非历史回滚）、Release 前缀或预期运行版本
      const badAsset = line.match(/linketic-v(\d+\.\d+\.\d+)-(?:linux-amd64|docker-bundle|docker-images-amd64)\.tar\.gz/gi) || [];
      for (const m of badAsset) {
        if (!m.includes(expectedVersion)) {
          violations.push(`[${secId} text] 下载/导入包名仍指向旧版本: ${line}`);
        }
      }
      const badManual = line.match(/Linketic-v(\d+\.\d+\.\d+)-operator-manual-zh\.html/gi) || [];
      for (const m of badManual) {
        if (!m.includes(expectedVersion)) {
          violations.push(`[${secId} text] 离线手册名仍指向旧版本: ${line}`);
        }
      }
      const badUrl = line.match(/releases\/download\/v(\d+\.\d+\.\d+)/gi) || [];
      for (const m of badUrl) {
        if (!m.includes(expectedVersion)) {
          violations.push(`[${secId} text] Release URL 仍指向旧版本: ${line}`);
        }
      }
      const badMeta = line.match(/"version"\s*:\s*"(\d+\.\d+\.\d+)"/gi) || [];
      for (const m of badMeta) {
        if (!m.includes(expectedVersion)) {
          violations.push(`[${secId} text] /api/v1/meta 预期输出仍指向旧版本: ${line}`);
        }
      }
      if (/适用版本|独立教程|快速安装指南|日常运维速查表|生产环境配置填写表|上线验收三栏清单|常见问题与故障排查/.test(line)) {
        // 12-upgrade-and-rollback 的适用版本允许列出“旧版起点 → 当前目标”
        if (/→\s*v?(\d+\.\d+\.\d+)/.test(line)) {
          const targetMatch = line.match(/→\s*v?(\d+\.\d+\.\d+)/);
          if (targetMatch && targetMatch[1] !== expectedVersion) {
            violations.push(`[${secId} header] 升级目标仍指向旧版本: ${line}`);
          }
        } else if (!/历史起点/.test(line)) {
          violations.push(`[${secId} header] 文档标题或适用版本仍指向旧版本: ${line}`);
        }
      }
      // 非回滚上下文下出现 linketic/linketic:<old> 一律判错
      const imgMatches = [...line.matchAll(/linketic\/linketic:(\d+\.\d+\.\d+)/g)];
      for (const im of imgMatches) {
        if (im[1] !== expectedVersion) {
          const isRollbackCtx = /回滚|rollback|上一稳定版本/i.test(line) && /历史回滚示例/.test(line);
          if (!isRollbackCtx) {
            violations.push(`[${secId} image] 镜像标签 ${im[0]} 既非当前版本 ${expectedVersion} 也未标注为历史回滚示例: ${line}`);
          }
        }
      }
    }
  }
  return violations;
}

function collectHistoricalRollbackChecks(sections, currentVersion) {
  const issues = [];
  for (const [secId, html] of sections.entries()) {
    const plain = stripTags(html);
    if (!/rollback\s+linketic\/linketic:\d+\.\d+\.\d+/i.test(plain) && !/改回上一稳定版本/.test(plain)) {
      continue;
    }
    const items = html
      .split(/<\/?(?:p|li|tr|td|blockquote)[^>]*>/)
      .map((s) => stripTags(s))
      .filter(Boolean);
    for (const item of items) {
      if (/rollback\s+linketic\/linketic:(\d+\.\d+\.\d+)/i.test(item)) {
        const ver = item.match(/rollback\s+linketic\/linketic:(\d+\.\d+\.\d+)/i)[1];
        if (ver === currentVersion) {
          issues.push(`[${secId}] rollback 示例指向了当前版本 ${currentVersion}: ${item}`);
        }
        if (!/历史回滚示例/.test(item)) {
          issues.push(`[${secId}] rollback 示例缺少“历史回滚示例”明确标注: ${item}`);
        }
      }
    }
  }
  return issues;
}

function simulateInstallPath(pathKey, sectionHtml, expectedVersion, expectedSchema, assetDir) {
  const errors = [];
  const blocks = extractCodeBlocks(sectionHtml);
  const allCode = blocks.join("\n");
  const allText = stripTags(sectionHtml);

  // 1. 解析并检查命令中引用的所有安装包/镜像归档/校验文件是否都在仅有 5 份资产的临时目录中
  const referencedFiles = new Set();
  for (const rawLine of allCode.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    for (const m of line.matchAll(/(?:linketic-v\d+\.\d+\.\d+-[a-z0-9-]+\.tar\.gz|Linketic-v\d+\.\d+\.\d+-[a-z0-9-]+\.html|SHA256SUMS)/g)) {
      referencedFiles.add(m[0]);
    }
  }

  for (const fname of [
    `linketic-v${expectedVersion}-docker-bundle.tar.gz`,
    `linketic-v${expectedVersion}-docker-images-amd64.tar.gz`,
    "SHA256SUMS",
  ]) {
    if (!referencedFiles.has(fname)) {
      errors.push(`[${pathKey}] 实际命令中未引用本版核心资产 ${fname}`);
    }
  }

  for (const fname of referencedFiles) {
    const full = path.join(assetDir, fname);
    if (!fs.existsSync(full)) {
      errors.push(`[${pathKey}] 命令引用了空资产目录中不存在的文件: ${fname}`);
    }
  }

  // 2. 校验 docker load、镜像标签、升级命令与预期输出一致
  const expectedImage = `linketic/linketic:${expectedVersion}`;
  const loadMatch = allCode.match(/docker\s+load\s+-i\s+[^\s]*?(linketic-v\d+\.\d+\.\d+-docker-images-amd64\.tar\.gz)/);
  if (!loadMatch) {
    errors.push(`[${pathKey}] 未找到 docker load 命令`);
  } else if (!fs.existsSync(path.join(assetDir, loadMatch[1]))) {
    errors.push(`[${pathKey}] docker load 归档不存在: ${loadMatch[1]}`);
  }

  if (!allText.includes(expectedImage)) {
    errors.push(`[${pathKey}] 预期导入镜像标签缺少 ${expectedImage}`);
  }

  if (pathKey === "bt") {
    const envMatch = allCode.match(/LINKETIC_IMAGE=(linketic\/linketic:\d+\.\d+\.\d+)/);
    if (!envMatch || envMatch[1] !== expectedImage) {
      errors.push(`[bt] 升级命令 LINKETIC_IMAGE=${envMatch ? envMatch[1] : "<missing>"} 与 ${expectedImage} 不一致`);
    }
    if (!allText.includes(`"version":"${expectedVersion}"`)) {
      errors.push(`[bt] 缺少预期 /api/v1/meta 输出 "version":"${expectedVersion}"`);
    }
  }

  if (pathKey === "1panel") {
    if (!allText.includes(`LINKETIC_IMAGE=${expectedImage}`)) {
      errors.push(`[1panel] 升级步骤未将 LINKETIC_IMAGE 更新为 ${expectedImage}`);
    }
    if (!allText.includes(`\`${expectedVersion}\``) && !allText.includes(`version 为 ${expectedVersion}`) && !allText.includes(`version 为${expectedVersion}`)) {
      // stripTags 去掉了反引号与标签，直接校验文本
      if (!new RegExp(`version\\s*为\\s*${expectedVersion.replaceAll(".", "\\.")}`).test(allText)) {
        errors.push(`[1panel] 验收预期输出未匹配版本 ${expectedVersion}`);
      }
    }
  }

  if (pathKey === "linux") {
    const upgMatch = allText.match(/docker-ctl\.sh upgrade (linketic\/linketic:\d+\.\d+\.\d+)/);
    if (!upgMatch || upgMatch[1] !== expectedImage) {
      errors.push(`[linux] 升级命令镜像标签 ${upgMatch ? upgMatch[1] : "<missing>"} 与 ${expectedImage} 不一致`);
    }
    if (!new RegExp(`返回\\s*${expectedVersion.replaceAll(".", "\\.")}`).test(allText)) {
      errors.push(`[linux] version 预期输出未匹配 ${expectedVersion}`);
    }
  }

  // 3. 如章节包含 Schema 迁移范围描述，确认符合预期 Schema 编号
  const schemaPad = String(expectedSchema).padStart(3, "0");
  if (/001\s*[–-]\s*\d{3}/.test(allText)) {
    const ranges = [...allText.matchAll(/001\s*[–-]\s*(\d{3})/g)].map((m) => m[1]);
    for (const endNum of ranges) {
      if (endNum !== schemaPad) {
        errors.push(`[${pathKey}] Schema 迁移范围终点 ${endNum} 与预期 ${schemaPad} 不一致`);
      }
    }
  }

  return errors;
}

function assertManualForVersion({ version, schemaVersion, disallowedVersions, label }) {
  const outDir = makeTempDir(`linketic-manual-${version}-`);
  const asset = createFiveAssetDir(version);

  try {
    runBuilder(["--version", version, "--schema", String(schemaVersion), "--out-dir", outDir]);

    const manualFile = path.join(outDir, `Linketic-v${version}-operator-manual-zh.html`);
    const quickstartFile = path.join(outDir, `Linketic-v${version}-quickstart-zh.html`);
    const cheatsheetFile = path.join(outDir, `Linketic-v${version}-cheatsheet-zh.html`);
    const worksheetFile = path.join(outDir, `Linketic-v${version}-config-worksheet-zh.html`);

    for (const f of [manualFile, quickstartFile, cheatsheetFile, worksheetFile]) {
      assert.ok(fs.existsSync(f), `[${label}] 缺少输出文件: ${path.basename(f)}`);
      const raw = fs.readFileSync(f, "utf8");
      assert.equal(raw.includes("\r\n"), false, `[${label}] ${path.basename(f)} 存在 CRLF`);
      assert.ok(raw.includes(`Linketic v${version}`), `[${label}] ${path.basename(f)} 标题缺少 v${version}`);
    }

    const fullHtml = fs.readFileSync(manualFile, "utf8");
    const sections = extractSections(fullHtml);
    assert.equal(sections.size, 21, `[${label}] 应包含 21 个手册章节，实际 ${sections.size}`);

    // 1. 不得将旧版本作为当前安装/下载/导入/升级目标
    const violations = collectCurrentTargetViolations(sections, version, disallowedVersions);
    assert.deepEqual(violations, [], `[${label}] 检测到旧版本目标残留:\n${violations.join("\n")}`);

    // 2. 历史回滚示例必须明确标注且非当前版本；第 5.3 节保留精确 v1.2.3/v1.2.2 标签且无 1.1.9 错指（R5）
    const rollbackIssues = collectHistoricalRollbackChecks(sections, version);
    assert.deepEqual(rollbackIssues, [], `[${label}] 历史回滚示例标注异常:\n${rollbackIssues.join("\n")}`);
    const sec53Match = sections.get("sec-ch12").match(/<h3>5\.3[\s\S]*?(?=<h2>6\.|$)/);
    assert.ok(sec53Match, `[${label}] 第 12 章缺少第 5.3 节`);
    const sec53Plain = stripTags(sec53Match[0]);
    const sec53Code = extractCodeBlocks(sec53Match[0]).join("\n");
    assert.doesNotMatch(sec53Plain, /linketic\/linketic:1\.1\.9/, `[${label}] 第 5.3 节不应出现错指 linketic/linketic:1.1.9`);
    assert.match(sec53Code, /bash\s+\.\/docker-ctl\.sh\s+rollback\s+linketic\/linketic:1\.2\.3/, `[${label}] 第 5.3 节应保留 1.2.3 精确回退命令`);
    assert.match(sec53Code, /bash\s+\.\/docker-ctl\.sh\s+rollback\s+linketic\/linketic:1\.2\.2/, `[${label}] 第 5.3 节应保留 1.2.2 精确回退命令`);

    // 3. Schema 编号与当前版本一致
    const schemaPad = String(schemaVersion).padStart(3, "0");
    const ch01Text = stripTags(sections.get("sec-ch01"));
    const ch04Text = stripTags(sections.get("sec-ch04"));
    const ch06Text = stripTags(sections.get("sec-ch06"));
    const ch12Text = stripTags(sections.get("sec-ch12"));
    const lnText = stripTags(sections.get("sec-deploy-ln"));
    const btText = stripTags(sections.get("sec-deploy-bt"));
    const ldText = stripTags(sections.get("sec-deploy-ld"));

    assert.match(ch01Text, new RegExp(`Schema 版本\\s*v${schemaVersion}`), `[${label}] ch01 Schema 版本应为 v${schemaVersion}`);
    assert.match(ch01Text, new RegExp(`001\\s*[–-]\\s*${schemaPad}`), `[${label}] ch01 迁移范围应为 001–${schemaPad}`);
    assert.match(ch04Text, new RegExp(`001\\s*[–-]\\s*${schemaPad}`), `[${label}] ch04 迁移范围应为 001–${schemaPad}`);
    assert.match(ch06Text, new RegExp(`v${schemaVersion}\\s*/\\s*v${schemaVersion}`), `[${label}] ch06 后台指标应为 v${schemaVersion} / v${schemaVersion}`);
    assert.match(ch12Text, new RegExp(`Schema\\s*v${schemaVersion}\\s*/\\s*v${schemaVersion}`), `[${label}] ch12 预期 Schema 应为 v${schemaVersion} / v${schemaVersion}`);
    assert.match(ch12Text, new RegExp(`当前目标版本为 PG Schema v${schemaVersion}`), `[${label}] ch12 当前目标 Schema 应为 v${schemaVersion}`);
    assert.match(ch12Text, new RegExp(`从 v9 升至 v${schemaVersion}`), `[${label}] ch12 Docker 升级目标 Schema 应为 v${schemaVersion}`);
    assert.match(lnText, new RegExp(`001\\s*[–-]\\s*${schemaPad}`), `[${label}] linux-native 迁移范围应为 001–${schemaPad}`);
    assert.match(lnText, new RegExp(`Schema\\s*v${schemaVersion}`), `[${label}] linux-native 预期 Schema 应为 v${schemaVersion}`);
    assert.match(btText, new RegExp(`001\\s*[–-]\\s*${schemaPad}`), `[${label}] bt 迁移范围应为 001–${schemaPad}`);
    assert.match(ldText, new RegExp(`001\\s*[–-]\\s*${schemaPad}`), `[${label}] linux-docker 迁移范围应为 001–${schemaPad}`);

    // 4. 在仅含本版 5 份资产的空临时目录中模拟执行 bt / 1panel / linux 三条安装路径
    const simErrors = [
      ...simulateInstallPath("bt", sections.get("sec-deploy-bt"), version, schemaVersion, asset.dir),
      ...simulateInstallPath("1panel", sections.get("sec-deploy-1p"), version, schemaVersion, asset.dir),
      ...simulateInstallPath("linux", sections.get("sec-deploy-ld"), version, schemaVersion, asset.dir),
    ];
    assert.deepEqual(simErrors, [], `[${label}] 三条安装路径模拟失败:\n${simErrors.join("\n")}`);

    // 5. 检查独立页中的关键版本内容
    const quickText = stripTags(fs.readFileSync(quickstartFile, "utf8"));
    assert.ok(quickText.includes(`linketic-v${version}-*.tar.gz`), `[${label}] quickstart 缺少通配校验名`);
    assert.ok(quickText.includes(`"version":"${version}"`), `[${label}] quickstart 缺少 /api/v1/meta 预期输出`);

    // 6. 零外部静态资源引用（确保离线安全）
    assert.doesNotMatch(fullHtml, /<(?:script|link|img)[^>]+(?:src|href)\s*=\s*["']?https?:\/\//i, `[${label}] 检测到外部静态资源`);
    assert.doesNotMatch(fullHtml, /@import\s+["']?url?\(?["']?https?:\/\//i, `[${label}] 检测到 CSS @import 外链`);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.rmSync(asset.dir, { recursive: true, force: true });
  }
}

test("release-manifest 导出单一版本与资产清单真相源", async () => {
  assert.ok(fs.existsSync(MANIFEST_SCRIPT), "缺少 scripts/release-manifest.mjs");
  const mod = await import(`file://${MANIFEST_SCRIPT.replaceAll("\\", "/")}`);
  const current = mod.buildReleaseManifest();
  const repoVersion = fs.readFileSync(path.join(ROOT, "VERSION"), "utf8").trim();
  assert.equal(current.version, repoVersion);
  assert.equal(current.stage, `V${repoVersion}`);
  const maxMigration = Math.max(
    ...fs
      .readdirSync(path.join(ROOT, "db", "postgres"))
      .map((f) => Number((f.match(/^(\d+)_/) || [])[1] || 0)),
  );
  assert.equal(current.schemaVersion, maxMigration);
  assert.equal(current.nativeTarball, `linketic-v${repoVersion}-linux-amd64.tar.gz`);
  assert.equal(current.dockerBundleTarball, `linketic-v${repoVersion}-docker-bundle.tar.gz`);
  assert.equal(current.dockerImagesTarball, `linketic-v${repoVersion}-docker-images-amd64.tar.gz`);
  assert.equal(current.manualHtml, `Linketic-v${repoVersion}-operator-manual-zh.html`);
  assert.equal(current.quickstartHtml, `Linketic-v${repoVersion}-quickstart-zh.html`);
  assert.equal(current.cheatsheetHtml, `Linketic-v${repoVersion}-cheatsheet-zh.html`);
  assert.equal(current.worksheetHtml, `Linketic-v${repoVersion}-config-worksheet-zh.html`);
  assert.equal(current.dockerImage, `linketic/linketic:${repoVersion}`);
  assert.equal(current.releaseBaseExample, `https://github.com/Techshrr/Linketic/releases/download/v${repoVersion}`);
  assert.ok(current.prevStableExample && current.prevStableExample !== current.version);

  const next = mod.buildReleaseManifest({ version: "9.9.9", schemaVersion: 12 });
  assert.equal(next.stage, "V9.9.9");
  assert.equal(next.schemaVersion, 12);
  assert.equal(next.dockerImage, "linketic/linketic:9.9.9");
});

test("当前 VERSION 离线手册 HTML 不含旧版目标命令且三条安装路径与 5 份资产自洽", () => {
  const repoVersion = fs.readFileSync(path.join(ROOT, "VERSION"), "utf8").trim();
  const maxMigration = Math.max(
    ...fs
      .readdirSync(path.join(ROOT, "db", "postgres"))
      .map((f) => Number((f.match(/^(\d+)_/) || [])[1] || 0)),
  );
  assertManualForVersion({
    version: repoVersion,
    schemaVersion: maxMigration,
    disallowedVersions: ["1.2.0"],
    label: `current-${repoVersion}`,
  });
});

test("不改 markdown 源文件时，--version 9.9.9 --schema 12 生成的离线 HTML 无 1.2.0/1.2.2/1.2.3 残留", () => {
  assertManualForVersion({
    version: "9.9.9",
    schemaVersion: 12,
    disallowedVersions: ["1.2.0", "1.2.2", "1.2.3"],
    label: "next-9.9.9",
  });
});

test("仓库内 21 份 docs/operator/*.md 已同步到当前 VERSION 且无 CRLF", () => {
  const repoVersion = fs.readFileSync(path.join(ROOT, "VERSION"), "utf8").trim();
  const files = fs.readdirSync(DOCS_DIR).filter((f) => f.endsWith(".md")).sort();
  assert.equal(files.length, 21);
  for (const f of files) {
    const raw = fs.readFileSync(path.join(DOCS_DIR, f), "utf8");
    assert.equal(raw.includes("\r\n"), false, `${f} 存在 CRLF`);
    assert.ok(raw.includes(`v${repoVersion}`), `${f} 缺少 v${repoVersion}`);
  }
});
