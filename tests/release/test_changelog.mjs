import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

import {
  DEFAULT_CANDIDATE_PATH,
  DEFAULT_RELEASES_PATH,
  compareSemverDesc,
  findLatestStableVersion,
  listGitVersionTags,
  loadChangelogFiles,
  sortReleasesDesc,
  toBeijingDate,
  validateChangelogData,
  validateChangelogHtml,
} from "../../scripts/changelog-utils.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..", "..");
const VALIDATE_SCRIPT = path.join(ROOT, "scripts", "validate-changelog.mjs");
const SYNC_SCRIPT = path.join(ROOT, "scripts", "sync-changelog-release.mjs");
const VERIFY_ARTIFACTS_SCRIPT = path.join(ROOT, "scripts", "verify-release-artifacts.mjs");
const BUILT_CHANGELOG_HTML = path.join(ROOT, "apps", "web", "dist", "changelog", "index.html");

const RIGHTS_FILES = [
  "LICENSE",
  "COPYRIGHT",
  "NOTICE",
  "THIRD-PARTY-NOTICES.md",
  "TRADEMARK-POLICY.md",
  "COMMERCIAL-LICENSE.md",
];

function escapeHtmlForTest(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderSyntheticChangelogHtml(releasesDoc, { candidate = null, latestOverride = null } = {}) {
  const releases = sortReleasesDesc(releasesDoc.releases);
  const stableCount = releases.filter((r) => r.channel === "正式版" && !r.prerelease).length;
  const preCount = releases.length - stableCount;
  const latestStable = latestOverride ?? findLatestStableVersion(releases);
  const candidateBlock = candidate
    ? `<details class="cl-candidate" id="candidate-${candidate.version}" open><summary><span class="cl-badge cl-badge-candidate">候选预览 · 尚未发布</span><span>${escapeHtmlForTest(candidate.title)}</span></summary></details>`
    : "";
  const articles = releases
    .map((rel) => {
      const isLatest = rel.version === latestStable;
      const items = rel.changes.map((c) => `<li>${escapeHtmlForTest(c.text)}</li>`).join("");
      return `<article id="${rel.version}" class="cl-entry" data-channel="${rel.channel}"${isLatest ? ' data-latest="true"' : ""}>
  <aside class="cl-entry-rail">
    <div class="cl-version-row">
      <a href="#${rel.version}" class="cl-version">${rel.version}</a>
      ${isLatest ? '<span class="cl-badge cl-badge-latest">最新正式版</span>' : ""}
      ${rel.prerelease ? '<span class="cl-badge cl-badge-pre">预发布</span>' : ""}
    </div>
    <time class="cl-date" datetime="${rel.published_at}">${rel.date}</time>
  </aside>
  <div class="cl-entry-body">
    <h2 class="cl-entry-title"><a href="#${rel.version}">${escapeHtmlForTest(rel.title)}</a></h2>
    <ul>${items}</ul>
  </div>
</article>`;
    })
    .join("\n");
  return `<!doctype html>
<html lang="zh-CN">
<body>
  <p class="cl-hero-meta">
    <span><strong>${stableCount}</strong> 个正式版</span>
    <span><strong>${preCount}</strong> 个预发布</span>
  </p>
  ${candidateBlock}
  <output class="cl-count" id="cl-count">${stableCount} 个正式版</output>
  <section class="cl-results" id="cl-results">
    ${articles}
  </section>
</body>
</html>\n`;
}

function sha256FileSync(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function copyRightsInto(destDir) {
  for (const name of RIGHTS_FILES) {
    fs.copyFileSync(path.join(ROOT, name), path.join(destDir, name));
  }
  const compSrc = path.join(ROOT, "compliance");
  const compDst = path.join(destDir, "compliance");
  fs.mkdirSync(compDst, { recursive: true });
  for (const entry of fs.readdirSync(compSrc)) {
    fs.copyFileSync(path.join(compSrc, entry), path.join(compDst, entry));
  }
}

function runNodeScriptWithEnv(scriptPath, args, envExtra = {}) {
  try {
    const stdout = execFileSync(process.execPath, [scriptPath, ...args], {
      cwd: ROOT,
      env: { ...process.env, ...envExtra },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    return {
      status: err.status ?? 1,
      stdout: err.stdout ? String(err.stdout) : "",
      stderr: err.stderr ? String(err.stderr) : "",
    };
  }
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runNodeScript(scriptPath, args) {
  try {
    const stdout = execFileSync(process.execPath, [scriptPath, ...args], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    return {
      status: err.status ?? 1,
      stdout: err.stdout ? String(err.stdout) : "",
      stderr: err.stderr ? String(err.stderr) : "",
    };
  }
}

async function runNodeScriptAsync(scriptPath, args, envExtra = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [scriptPath, ...args], {
      cwd: ROOT,
      env: { ...process.env, ...envExtra },
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    return { status: 0, stdout: String(stdout), stderr: String(stderr) };
  } catch (err) {
    return {
      status: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout ? String(err.stdout) : "",
      stderr: err.stderr ? String(err.stderr) : "",
    };
  }
}

test("基准数据 releases.json 与 candidate.json 通过全量离线校验且与 git tag 对齐", () => {
  const { releasesDoc, candidateDoc } = loadChangelogFiles({
    releasesPath: DEFAULT_RELEASES_PATH,
    candidatePath: DEFAULT_CANDIDATE_PATH,
  });
  const gitTags = listGitVersionTags(ROOT);
  const res = validateChangelogData({
    releasesDoc,
    candidateDoc,
    expectedTags: gitTags,
    requireBaseline: true,
    requireCandidate: false,
  });

  const expectedLatest = findLatestStableVersion(releasesDoc.releases);
  const expectedCandidate = candidateDoc?.status === "candidate" ? candidateDoc.version : null;
  assert.equal(res.ok, true, res.errors.join("\n"));
  assert.equal(res.stats.latestStable, expectedLatest);
  assert.equal(res.stats.candidateVersion, expectedCandidate);
  assert.ok(res.stats.total >= 23, `正式历史总数应 >= 23，实际 ${res.stats.total}`);
  assert.ok(res.stats.stable >= 21, `正式版数量应 >= 21，实际 ${res.stats.stable}`);
  assert.ok(res.stats.prerelease >= 2, `预发布数量应 >= 2，实际 ${res.stats.prerelease}`);
  assert.ok(res.stats.items >= 66, `条目总数应 >= 66，实际 ${res.stats.items}`);
});

test("SemVer 排序、跨日北京时间换算与预发布不抢占最新正式版", () => {
  assert.equal(compareSemverDesc("v1.2.10", "v1.2.9") < 0, true, "v1.2.10 应排在 v1.2.9 之前");
  assert.equal(compareSemverDesc("v1.5.0", "v1.5.0-rc.1") < 0, true, "正式版应高于同号预发布");
  assert.equal(toBeijingDate("2026-12-27T16:18:03Z"), "2026-12-28", "v1.2.1 北京时间应跨日到 12-28");
  assert.equal(toBeijingDate("2026-12-29T20:33:05Z"), "2026-12-30", "v1.5.0 北京时间应为 12-30");

  const sample = sortReleasesDesc([
    { version: "v1.5.1-rc.1", published_at: "2026-12-30T10:00:00Z", channel: "预发布", prerelease: true },
    { version: "v1.2.9", published_at: "2026-12-28T05:00:00Z", channel: "正式版", prerelease: false },
    { version: "v1.2.10", published_at: "2026-12-28T05:00:00Z", channel: "正式版", prerelease: false },
  ]);
  assert.deepEqual(
    sample.map((r) => r.version),
    ["v1.5.1-rc.1", "v1.2.10", "v1.2.9"],
  );
  assert.equal(findLatestStableVersion(sample), "v1.2.10", "预发布不得抢占最新正式版");
});

test("校验器拒绝重复版本、缺一版、非法类别、幽灵版本与公开 GitHub 链接", () => {
  const { releasesDoc, candidateDoc } = loadChangelogFiles();

  // 重复版本
  const dupDoc = cloneJson(releasesDoc);
  dupDoc.releases.splice(1, 0, cloneJson(dupDoc.releases[0]));
  const dupRes = validateChangelogData({ releasesDoc: dupDoc, candidateDoc });
  assert.equal(dupRes.ok, false);
  assert.ok(dupRes.errors.some((e) => e.includes("重复版本")));

  // 缺一版历史
  const missingDoc = cloneJson(releasesDoc);
  missingDoc.releases = missingDoc.releases.filter((r) => r.version !== "v1.2.5");
  const missingRes = validateChangelogData({ releasesDoc: missingDoc, candidateDoc });
  assert.equal(missingRes.ok, false);
  assert.ok(missingRes.errors.some((e) => e.includes("v1.2.5")));

  // 非法分类
  const badCatDoc = cloneJson(releasesDoc);
  badCatDoc.releases[0].changes[0].type = "重大重构";
  const badCatRes = validateChangelogData({ releasesDoc: badCatDoc, candidateDoc });
  assert.equal(badCatRes.ok, false);
  assert.ok(badCatRes.errors.some((e) => e.includes("type 非法")));

  // 幽灵版本 v1.2.8 与 v1.0.0
  for (const ghost of ["v1.2.8", "v1.0.0"]) {
    const ghostDoc = cloneJson(releasesDoc);
    ghostDoc.releases.unshift({
      version: ghost,
      published_at: "2026-12-30T01:00:00Z",
      date: "2026-12-30",
      channel: "正式版",
      prerelease: false,
      title: "幽灵条目测试",
      changes: [{ type: "新增", text: "测试非法历史条目。" }],
      source_ref: `release:${ghost}`,
    });
    const ghostRes = validateChangelogData({ releasesDoc: ghostDoc, candidateDoc });
    assert.equal(ghostRes.ok, false);
    assert.ok(ghostRes.errors.some((e) => e.includes(ghost)));
  }

  // 公开 GitHub 链接泄漏
  const leakDoc = cloneJson(releasesDoc);
  leakDoc.releases[0].changes.push({
    type: "优化",
    text: "详见 https://github.com/Techshrr/Linketic/releases/tag/v1.5.0 说明。",
  });
  const leakRes = validateChangelogData({ releasesDoc: leakDoc, candidateDoc });
  assert.equal(leakRes.ok, false);
  assert.ok(leakRes.errors.some((e) => e.includes("GitHub")));

  // 产品文案提到“GitHub 入口”（非仓库链接）必须放行
  const normalProductWord = cloneJson(releasesDoc);
  assert.ok(
    normalProductWord.releases.some((r) =>
      r.changes.some((c) => c.text.includes("GitHub")),
    ),
  );
  assert.equal(validateChangelogData({ releasesDoc: normalProductWord, candidateDoc }).ok, true);

  // 候选条目不得伪造发布时间或与已发布版本重复
  const badCand = {
    schema_version: 1,
    status: "candidate",
    version: "v1.5.0",
    channel: "正式版",
    prerelease: false,
    published_at: "2026-12-31T00:00:00Z",
    date: null,
    title: "测试候选校验",
    summary: "验证重复版本与伪造发布时间被拒绝。",
    changes: [{ type: "修复", text: "测试非法候选条目拦截。" }],
  };
  const badCandRes = validateChangelogData({ releasesDoc, candidateDoc: badCand });
  assert.equal(badCandRes.ok, false);
  assert.ok(badCandRes.errors.some((e) => e.includes("published_at 必须为 null")));
  assert.ok(badCandRes.errors.some((e) => e.includes("已存在于 releases.json")));
});

test("validate-changelog.mjs 与 sync-changelog-release.mjs CLI 行为（含漂移阻断与归档检查）", () => {
  const dir = makeTempDir("linketic-changelog-test-");
  try {
    // 1. 正常通过
    const { releasesDoc } = loadChangelogFiles();
    const expectedLatest = findLatestStableVersion(releasesDoc.releases);
    const okRun = runNodeScript(VALIDATE_SCRIPT, ["--json"]);
    assert.equal(okRun.status, 0, okRun.stderr || okRun.stdout);
    const parsedOk = JSON.parse(okRun.stdout);
    assert.equal(parsedOk.ok, true);
    assert.equal(parsedOk.stats.latestStable, expectedLatest);

    // 2. sync-changelog-release.mjs --verify-release（历史基线 v1.5.0 匹配通过）
    const goodMetaPath = path.join(dir, "release-good.json");
    fs.writeFileSync(
      goodMetaPath,
      JSON.stringify({
        tag_name: "v1.5.0",
        published_at: "2026-12-29T20:33:05Z",
        prerelease: false,
        draft: false,
      }),
      "utf8",
    );
    const syncOk = runNodeScript(SYNC_SCRIPT, [
      "--tag",
      "v1.5.0",
      "--verify-release",
      "--release-json",
      goodMetaPath,
      "--json",
    ]);
    assert.equal(syncOk.status, 0, syncOk.stderr || syncOk.stdout);

    // 3. sync-changelog-release.mjs --verify-release（时间与渠道漂移必须返回非零）
    const driftMetaPath = path.join(dir, "release-drift.json");
    fs.writeFileSync(
      driftMetaPath,
      JSON.stringify({
        tag_name: "v1.5.0",
        published_at: "2026-12-28T20:33:05Z",
        prerelease: true,
        draft: false,
      }),
      "utf8",
    );
    const syncDrift = runNodeScript(SYNC_SCRIPT, [
      "--tag",
      "v1.5.0",
      "--verify-release",
      "--release-json",
      driftMetaPath,
      "--json",
    ]);
    assert.notEqual(syncDrift.status, 0);
    const driftReport = JSON.parse(syncDrift.stdout);
    assert.ok(driftReport.errors.some((e) => e.includes("published_at")));
    assert.ok(driftReport.errors.some((e) => e.includes("渠道")));

    // 4. HTML 校验拦截幽灵版本与 GitHub URL 泄漏
    const badHtml = `<article id="v1.2.8"></article><a href="https://github.com/Techshrr/Linketic">repo</a>`;
    const htmlCheck = validateChangelogHtml(badHtml, releasesDoc);
    assert.equal(htmlCheck.ok, false);
    assert.ok(htmlCheck.errors.some((e) => e.includes("GitHub")));
    assert.ok(htmlCheck.errors.some((e) => e.includes("v1.2.8")));

    // 5. tar.gz 归档检查（严格正式模式：候选构建必须被拒绝，正式构建必须通过）
    if (fs.existsSync(BUILT_CHANGELOG_HTML)) {
      const { candidateDoc } = loadChangelogFiles();
      const archiveRoot = path.join(dir, "bundle");
      const archivePageDir = path.join(archiveRoot, "static-src", "web", "changelog");
      fs.mkdirSync(archivePageDir, { recursive: true });
      fs.copyFileSync(BUILT_CHANGELOG_HTML, path.join(archivePageDir, "index.html"));
      const tarPath = path.join(dir, "sample-web.tar.gz");
      execFileSync("tar", ["-czf", tarPath, "-C", archiveRoot, "static-src"], { stdio: "pipe" });

      const archiveRes = runNodeScript(SYNC_SCRIPT, [
        "--tag",
        expectedLatest,
        "--check-archive",
        tarPath,
        "--json",
      ]);
      if (candidateDoc?.status === "candidate") {
        assert.notEqual(archiveRes.status, 0, "含候选预览区的构建产物不得通过正式归档检查");
        const report = JSON.parse(archiveRes.stdout);
        assert.ok(report.errors.some((e) => e.includes("候选预览 · 尚未发布")));
      } else {
        assert.equal(archiveRes.status, 0, archiveRes.stderr || archiveRes.stdout);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("sync-changelog-release.mjs --promote 正确转正候选条目并将 candidate.json 置为 idle", () => {
  const dir = makeTempDir("linketic-changelog-promote-");
  try {
    const { releasesDoc } = loadChangelogFiles();
    const targetTag = "v9.9.9";
    const syntheticCandidate = {
      schema_version: 1,
      version: targetTag,
      channel: "正式版",
      prerelease: false,
      status: "candidate",
      date: null,
      published_at: null,
      title: "合成候选转正测试版本",
      summary: "用于持续验证候选条目按真实发布元数据转正为正式记录。",
      changes: [{ type: "修复", text: "验证候选转正与北京时间跨日换算。" }],
    };
    const tmpReleases = path.join(dir, "releases.json");
    const tmpCandidate = path.join(dir, "candidate.json");
    const tmpMeta = path.join(dir, "release-meta.json");

    fs.writeFileSync(tmpReleases, JSON.stringify(releasesDoc, null, 2) + "\n", "utf8");
    fs.writeFileSync(tmpCandidate, JSON.stringify(syntheticCandidate, null, 2) + "\n", "utf8");
    fs.writeFileSync(
      tmpMeta,
      JSON.stringify({
        tag_name: targetTag,
        published_at: "2030-12-30T17:15:00Z",
        prerelease: false,
        draft: false,
        target_commitish: "0123456789abcdef0123456789abcdef01234567",
      }),
      "utf8",
    );

    const promoteRun = runNodeScript(SYNC_SCRIPT, [
      "--tag",
      targetTag,
      "--promote",
      "--releases",
      tmpReleases,
      "--candidate",
      tmpCandidate,
      "--release-json",
      tmpMeta,
      "--json",
    ]);
    assert.equal(promoteRun.status, 0, promoteRun.stderr || promoteRun.stdout);
    const report = JSON.parse(promoteRun.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.promoted.date, "2030-12-31");

    const updatedReleases = JSON.parse(fs.readFileSync(tmpReleases, "utf8"));
    const updatedCandidate = JSON.parse(fs.readFileSync(tmpCandidate, "utf8"));
    assert.equal(updatedReleases.releases[0].version, targetTag);
    assert.equal(updatedCandidate.status, "idle");
    assert.equal(updatedCandidate.version, null);

    const recheck = validateChangelogData({
      releasesDoc: updatedReleases,
      candidateDoc: updatedCandidate,
      requireBaseline: true,
      requireCandidate: false,
    });
    assert.equal(recheck.ok, true, recheck.errors.join("; "));

    const verifyRun = runNodeScript(SYNC_SCRIPT, [
      "--tag",
      targetTag,
      "--verify-release",
      "--releases",
      tmpReleases,
      "--candidate",
      tmpCandidate,
      "--release-json",
      tmpMeta,
      "--json",
    ]);
    assert.equal(verifyRun.status, 0, verifyRun.stderr || verifyRun.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("正式发布模式阻断候选预览、重复锚点、双计、徽标漂移与日期错误", () => {
  const dir = makeTempDir("linketic-changelog-neg-");
  try {
    const { releasesDoc } = loadChangelogFiles();
    const latest = findLatestStableVersion(releasesDoc.releases);
    const prevStable = sortReleasesDesc(
      releasesDoc.releases.filter((r) => !r.prerelease && r.version !== latest),
    )[0].version;

    // 1. validate-changelog.mjs --release-tag 在 candidate.json 仍为 candidate 时必须退出 1
    const tmpReleases = path.join(dir, "releases.json");
    const tmpCandidate = path.join(dir, "candidate.json");
    fs.writeFileSync(tmpReleases, JSON.stringify(releasesDoc, null, 2) + "\n", "utf8");
    fs.writeFileSync(
      tmpCandidate,
      JSON.stringify({
        schema_version: 1,
        status: "candidate",
        version: "v9.9.1",
        channel: "正式版",
        prerelease: false,
        published_at: null,
        date: null,
        title: "尚未发布候选版本",
        summary: "测试正式模式拦截候选态。",
        changes: [{ type: "修复", text: "候选态拦截测试。" }],
      }),
      "utf8",
    );
    const candReject = runNodeScript(VALIDATE_SCRIPT, [
      "--releases",
      tmpReleases,
      "--candidate",
      tmpCandidate,
      "--release-tag",
      latest,
      "--skip-git-tags",
      "--json",
    ]);
    assert.notEqual(candReject.status, 0);
    assert.ok(JSON.parse(candReject.stdout).errors.some((e) => e.includes('status="idle"')));

    // 2. 候选预览 HTML 误打入正式归档包（--check-archive 退出 1）
    const makeArchive = (name, html, manifestObj = null) => {
      const root = path.join(dir, name);
      const pageDir = path.join(root, "static", "web", "changelog");
      fs.mkdirSync(pageDir, { recursive: true });
      fs.writeFileSync(path.join(pageDir, "index.html"), html, "utf8");
      if (manifestObj) {
        fs.writeFileSync(path.join(root, "manifest.json"), JSON.stringify(manifestObj), "utf8");
      }
      const tarPath = path.join(dir, `${name}.tar.gz`);
      execFileSync("tar", ["-czf", tarPath, "-C", root, "."], { stdio: "pipe" });
      return tarPath;
    };

    const candHtml = renderSyntheticChangelogHtml(releasesDoc, {
      candidate: { version: "v9.9.1", title: "候选预览标题" },
    });
    const candTar = makeArchive("cand-in-archive", candHtml);
    const candArchRes = runNodeScript(SYNC_SCRIPT, [
      "--tag",
      latest,
      "--check-archive",
      candTar,
      "--json",
    ]);
    assert.notEqual(candArchRes.status, 0);
    const candArchErrors = JSON.parse(candArchRes.stdout).errors;
    assert.ok(candArchErrors.some((e) => e.includes("候选预览 · 尚未发布")));
    assert.ok(candArchErrors.some((e) => e.includes("cl-candidate")));
    assert.ok(candArchErrors.some((e) => e.includes("id=\"candidate-")));

    // 3. 缺失目标版本锚点（退出 1）
    const missingDoc = cloneJson(releasesDoc);
    missingDoc.releases = missingDoc.releases.filter((r) => r.version !== latest);
    const missingHtml = renderSyntheticChangelogHtml(missingDoc);
    const missingTar = makeArchive("missing-target", missingHtml);
    const missingRes = runNodeScript(SYNC_SCRIPT, [
      "--tag",
      latest,
      "--check-archive",
      missingTar,
      "--json",
    ]);
    assert.notEqual(missingRes.status, 0);
    assert.ok(JSON.parse(missingRes.stdout).errors.some((e) => e.includes(latest)));

    // 4. 正式归档包日期 / 时间戳错误（退出 1）
    const badDateDoc = cloneJson(releasesDoc);
    const targetIdx = badDateDoc.releases.findIndex((r) => r.version === latest);
    badDateDoc.releases[targetIdx].date = "1999-01-01";
    badDateDoc.releases[targetIdx].published_at = "1999-01-01T00:00:00Z";
    const badDateTar = makeArchive("bad-date", renderSyntheticChangelogHtml(badDateDoc));
    const badDateRes = runNodeScript(SYNC_SCRIPT, [
      "--tag",
      latest,
      "--check-archive",
      badDateTar,
      "--json",
    ]);
    assert.notEqual(badDateRes.status, 0);
    assert.ok(JSON.parse(badDateRes.stdout).errors.some((e) => e.includes("datetime=")));

    // 5. 正式归档包仍带着上一版本的「最新正式版」徽标（退出 1）
    const staleBadgeHtml = renderSyntheticChangelogHtml(releasesDoc, { latestOverride: prevStable });
    const staleBadgeTar = makeArchive("stale-badge", staleBadgeHtml);
    const staleBadgeRes = runNodeScript(SYNC_SCRIPT, [
      "--tag",
      latest,
      "--check-archive",
      staleBadgeTar,
      "--json",
    ]);
    assert.notEqual(staleBadgeRes.status, 0);
    assert.ok(
      JSON.parse(staleBadgeRes.stdout).errors.some((e) => e.includes("未归属于") && e.includes(latest)),
    );

    // 6. 重复版本锚点 <article id="v..."> 与 hero/cl-count 计数不一致（防双计）
    const baseFormal = renderSyntheticChangelogHtml(releasesDoc);
    const dupAnchorHtml = baseFormal.replace(
      '<section class="cl-results" id="cl-results">',
      `<section class="cl-results" id="cl-results">\n<article id="${latest}" data-channel="正式版"></article>`,
    );
    const dupRes = validateChangelogHtml(dupAnchorHtml, releasesDoc, {
      expectedTag: latest,
      requireReleaseMode: true,
    });
    assert.equal(dupRes.ok, false);
    assert.ok(dupRes.errors.some((e) => e.includes("重复版本锚点")));

    const wrongCountHtml = baseFormal
      .replace(/<strong>(\d+)<\/strong> 个正式版/, (_, n) => `<strong>${Number(n) + 1}</strong> 个正式版`)
      .replace(/<output class="cl-count" id="cl-count">(\d+) 个正式版<\/output>/, (_, n) => `<output class="cl-count" id="cl-count">${Number(n) + 1} 个正式版</output>`);
    const countRes = validateChangelogHtml(wrongCountHtml, releasesDoc, {
      expectedTag: latest,
      requireReleaseMode: true,
    });
    assert.equal(countRes.ok, false);
    assert.ok(countRes.errors.some((e) => e.includes("hero 正式版计数不一致")));
    assert.ok(countRes.errors.some((e) => e.includes('id="cl-count" 不一致')));

    // 7. 归档包 manifest.json version 不匹配（退出 1）
    const badManifestTar = makeArchive("bad-manifest", baseFormal, { version: "0.0.1" });
    const badManifestRes = runNodeScript(SYNC_SCRIPT, [
      "--tag",
      latest,
      "--check-archive",
      badManifestTar,
      "--json",
    ]);
    assert.notEqual(badManifestRes.status, 0);
    assert.ok(JSON.parse(badManifestRes.stdout).errors.some((e) => e.includes("manifest.json version")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("完整模拟发版流水线：--promote -> 正式 HTML -> tar.gz/manifest -> --check-url -> verify-release-artifacts", async () => {
  const dir = makeTempDir("linketic-release-e2e-");
  let server = null;
  try {
    const { releasesDoc } = loadChangelogFiles();
    const targetTag = "v9.9.9";
    const targetVer = "9.9.9";
    const specialTitle = `正式发版 <验证> & "引用" '实体'`;
    const syntheticCandidate = {
      schema_version: 1,
      version: targetTag,
      channel: "正式版",
      prerelease: false,
      status: "candidate",
      date: null,
      published_at: null,
      title: specialTitle,
      summary: "端到端模拟正式发版与回读门禁。",
      changes: [{ type: "修复", text: "验证正式发布产物与更新日志严格一致。" }],
    };

    const tmpReleases = path.join(dir, "releases.json");
    const tmpCandidate = path.join(dir, "candidate.json");
    const tmpMeta = path.join(dir, "release-meta.json");
    fs.writeFileSync(tmpReleases, JSON.stringify(releasesDoc, null, 2) + "\n", "utf8");
    fs.writeFileSync(tmpCandidate, JSON.stringify(syntheticCandidate, null, 2) + "\n", "utf8");
    fs.writeFileSync(
      tmpMeta,
      JSON.stringify({
        tag_name: targetTag,
        published_at: "2026-12-30T17:15:00Z",
        prerelease: false,
        draft: false,
        target_commitish: "0123456789abcdef0123456789abcdef01234567",
      }),
      "utf8",
    );

    // 1. promote 转正
    const promoteRes = runNodeScript(SYNC_SCRIPT, [
      "--tag",
      targetTag,
      "--promote",
      "--releases",
      tmpReleases,
      "--candidate",
      tmpCandidate,
      "--release-json",
      tmpMeta,
      "--json",
    ]);
    assert.equal(promoteRes.status, 0, promoteRes.stderr || promoteRes.stdout);

    // 2. 渲染合法正式 HTML（含 HTML 实体转义标题）
    const promotedReleases = JSON.parse(fs.readFileSync(tmpReleases, "utf8"));
    const formalHtml = renderSyntheticChangelogHtml(promotedReleases);
    const webDistDir = path.join(dir, "web-dist");
    const webDistClDir = path.join(webDistDir, "changelog");
    fs.mkdirSync(webDistClDir, { recursive: true });
    fs.writeFileSync(path.join(webDistClDir, "index.html"), formalHtml, "utf8");

    const valRes = runNodeScript(VALIDATE_SCRIPT, [
      "--releases",
      tmpReleases,
      "--candidate",
      tmpCandidate,
      "--release-tag",
      targetTag,
      "--check-html",
      webDistDir,
      "--skip-git-tags",
      "--json",
    ]);
    assert.equal(valRes.status, 0, valRes.stderr || valRes.stdout);

    // 3. 打包完整 4 资产与纯 LF SHA256SUMS
    const assetsDir = path.join(dir, "assets");
    fs.mkdirSync(assetsDir, { recursive: true });

    const nativeStage = path.join(dir, "native-stage");
    fs.mkdirSync(path.join(nativeStage, "static", "web", "changelog"), { recursive: true });
    fs.writeFileSync(path.join(nativeStage, "static", "web", "changelog", "index.html"), formalHtml, "utf8");
    fs.mkdirSync(path.join(nativeStage, "bin"), { recursive: true });
    const fakeCliPath = path.join(nativeStage, "bin", "linketic-cli");
    fs.writeFileSync(
      fakeCliPath,
      "#!/bin/sh\nset -eu\nif [ \"${1:-}\" = \"render-site\" ]; then\n  exit 0\nfi\necho '{\"version\":\"" + targetVer + "\"}'\n",
      { encoding: "utf8", mode: 0o755 },
    );
    fs.writeFileSync(path.join(nativeStage, "manifest.json"), JSON.stringify({ version: targetVer }), "utf8");
    copyRightsInto(nativeStage);
    const nativeName = `linketic-v${targetVer}-linux-amd64.tar.gz`;
    const nativeTar = path.join(assetsDir, nativeName);
    execFileSync("tar", ["-czf", nativeTar, "-C", nativeStage, "."], { stdio: "pipe" });

    const dockerBundleStage = path.join(dir, "docker-bundle-stage");
    fs.mkdirSync(dockerBundleStage, { recursive: true });
    copyRightsInto(dockerBundleStage);
    const dockerBundleName = `linketic-v${targetVer}-docker-bundle.tar.gz`;
    const dockerBundleTar = path.join(assetsDir, dockerBundleName);
    execFileSync("tar", ["-czf", dockerBundleTar, "-C", dockerBundleStage, "."], { stdio: "pipe" });

    const dockerImagesName = `linketic-v${targetVer}-docker-images-amd64.tar.gz`;
    fs.writeFileSync(path.join(assetsDir, dockerImagesName), "synthetic-images-archive\n", "utf8");

    const manualName = `Linketic-v${targetVer}-operator-manual-zh.html`;
    fs.writeFileSync(path.join(assetsDir, manualName), "<html><body>手册</body></html>\n", "utf8");

    const assetNames = [nativeName, dockerBundleName, dockerImagesName, manualName];
    const shaLines = assetNames.map((name) => `${sha256FileSync(path.join(assetsDir, name))}  ${name}`);
    fs.writeFileSync(path.join(assetsDir, "SHA256SUMS"), shaLines.join("\n") + "\n", "utf8");

    // 4. 启动临时本机 HTTP 服务验证 --check-url
    let serveCandidate = false;
    server = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        serveCandidate
          ? renderSyntheticChangelogHtml(promotedReleases, {
              candidate: { version: "v10.0.0", title: "不应出现的候选块" },
            })
          : formalHtml,
      );
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const liveUrl = `http://127.0.0.1:${port}/changelog`;

    // 5. 逐项验证 sync-changelog-release.mjs 全部退出 0（使用异步子进程，避免阻塞本进程临时 HTTP 服务）
    for (const args of [
      ["--tag", targetTag, "--releases", tmpReleases, "--candidate", tmpCandidate, "--verify-release", "--release-json", tmpMeta, "--json"],
      ["--tag", targetTag, "--releases", tmpReleases, "--candidate", tmpCandidate, "--check-archive", nativeTar, "--release-json", tmpMeta, "--json"],
      ["--tag", targetTag, "--releases", tmpReleases, "--candidate", tmpCandidate, "--check-url", liveUrl, "--json"],
    ]) {
      const r = await runNodeScriptAsync(SYNC_SCRIPT, args);
      assert.equal(r.status, 0, `${args.join(" ")} 失败: ${r.stdout}\n${r.stderr}`);
    }

    // 线上返回候选 HTML 时 --check-url 必须退出 1
    serveCandidate = true;
    const urlCandFail = await runNodeScriptAsync(SYNC_SCRIPT, [
      "--tag",
      targetTag,
      "--releases",
      tmpReleases,
      "--candidate",
      tmpCandidate,
      "--check-url",
      liveUrl,
      "--json",
    ]);
    assert.notEqual(urlCandFail.status, 0);
    serveCandidate = false;

    // 6. verify-release-artifacts.mjs 完整校验（在 POSIX 下注入 fake docker 覆盖全绿退出 0）
    const evidenceOkPath = path.join(dir, "evidence-ok.json");
    if (process.platform !== "win32") {
      const binDir = path.join(dir, "fake-bin");
      fs.mkdirSync(binDir, { recursive: true });
      const htmlPath = path.join(dir, "formal.html");
      fs.writeFileSync(htmlPath, formalHtml, "utf8");
      const rightsListPath = path.join(dir, "rights-sha256.txt");
      const compDir = path.join(ROOT, "compliance");
      const compFiles = fs
        .readdirSync(compDir)
        .filter((f) => f === "components.tsv" || f === "inventory.json" || /^texts-\d+\.txt$/.test(f));
      const rightsEntries = [
        ...RIGHTS_FILES.map((name) => [name, path.join(ROOT, name)]),
        ...compFiles.map((name) => [`compliance/${name}`, path.join(compDir, name)]),
      ].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      const rightsLines = rightsEntries.map(([rel, fullPath]) => {
        const raw = fs.readFileSync(fullPath);
        const normalized = Buffer.from(raw.filter((b) => b !== 0x0d));
        const digest = crypto.createHash("sha256").update(normalized).digest("hex");
        return `${digest}  ${rel}`;
      });
      fs.writeFileSync(rightsListPath, `${rightsLines.join("\n")}\n`, "utf8");
      const fakeDocker = path.join(binDir, "docker");
      fs.writeFileSync(
        fakeDocker,
        `#!/usr/bin/env bash
cmd="$*"
if [[ "$cmd" == *"/app/rights"* ]]; then
  cat "${rightsListPath}"
  exit 0
fi
if [[ "$cmd" == *"/app/manifest.json"* ]]; then
  echo '{"version":"${targetVer}"}'
  exit 0
fi
if [[ "$cmd" == *"RENDER_SITE_PROD_3ROUNDS_OK"* ]]; then
  echo "RENDER_SITE_PROD_3ROUNDS_OK"
  exit 0
fi
if [[ "$cmd" == *"alpine:3.21"* ]]; then
  echo "RENDER_SITE_PROD_3ROUNDS_OK"
  exit 0
fi
cat "${htmlPath}"
`,
        { encoding: "utf8", mode: 0o755 },
      );
      const fullRes = await runNodeScriptAsync(
        VERIFY_ARTIFACTS_SCRIPT,
        [
          "--tag",
          targetTag,
          "--dir",
          assetsDir,
          "--releases",
          tmpReleases,
          "--candidate",
          tmpCandidate,
          "--release-json",
          tmpMeta,
          "--image",
          `linketic/linketic:${targetVer}`,
          "--live-url",
          liveUrl,
          "--out-evidence",
          evidenceOkPath,
          "--json",
        ],
        { PATH: `${binDir}${path.delimiter}${process.env.PATH}` },
      );
      assert.equal(fullRes.status, 0, fullRes.stdout + "\n" + fullRes.stderr);
      const ev = JSON.parse(fs.readFileSync(evidenceOkPath, "utf8"));
      assert.equal(ev.ok, true);
      assert.equal(ev.tag, targetTag);
      assert.equal(ev.source_tag_commit, "0123456789abcdef0123456789abcdef01234567");
      assert.equal(ev.release_published_at, "2026-12-30T17:15:00Z");
      assert.equal(ev.release_channel, "正式版");
    } else {
      // Windows 环境无 fake .exe docker，验证除容器镜像检查外的所有检查均实测通过并写出 evidence
      const winRes = await runNodeScriptAsync(VERIFY_ARTIFACTS_SCRIPT, [
        "--tag",
        targetTag,
        "--dir",
        assetsDir,
        "--releases",
        tmpReleases,
        "--candidate",
        tmpCandidate,
        "--release-json",
        tmpMeta,
        "--image",
        `linketic/linketic-nonexistent-test:${targetVer}`,
        "--live-url",
        liveUrl,
        "--out-evidence",
        evidenceOkPath,
        "--json",
      ]);
      assert.notEqual(winRes.status, 0);
      const ev = JSON.parse(fs.readFileSync(evidenceOkPath, "utf8"));
      const byName = Object.fromEntries(ev.checks.map((c) => [c.name, c.ok]));
      assert.equal(byName["sha256sums"], true, JSON.stringify(ev.checks));
      assert.equal(byName["verify-release"], true, JSON.stringify(ev.checks));
      assert.equal(byName["check-archive"], true, JSON.stringify(ev.checks));
      assert.equal(byName["check-url"], true, JSON.stringify(ev.checks));
      assert.equal(byName["rights-inventory"], true, JSON.stringify(ev.checks));
      assert.equal(ev.source_tag_commit, "0123456789abcdef0123456789abcdef01234567");
      assert.equal(ev.release_published_at, "2026-12-30T17:15:00Z");
      assert.equal(ev.release_channel, "正式版");
    }

    // 7. verify-release-artifacts.mjs 不短路：同时破坏 SHA256SUMS (CRLF + 错哈希)、live-url 返回候选页、镜像不存在
    fs.writeFileSync(
      path.join(assetsDir, "SHA256SUMS"),
      shaLines.map((l) => l.replace(/^[0-9a-f]{4}/, "0000")).join("\r\n") + "\r\n",
      "utf8",
    );
    serveCandidate = true;
    const evidenceFailPath = path.join(dir, "evidence-fail.json");
    const failRes = await runNodeScriptAsync(VERIFY_ARTIFACTS_SCRIPT, [
      "--tag",
      targetTag,
      "--dir",
      assetsDir,
      "--releases",
      tmpReleases,
      "--candidate",
      tmpCandidate,
      "--release-json",
      tmpMeta,
      "--image",
      `linketic/linketic-nonexistent-test:${targetVer}`,
      "--live-url",
      liveUrl,
      "--skip-rights",
      "--out-evidence",
      evidenceFailPath,
      "--json",
    ]);
    assert.notEqual(failRes.status, 0);
    const failEv = JSON.parse(fs.readFileSync(evidenceFailPath, "utf8"));
    assert.equal(failEv.ok, false);
    assert.ok(failEv.errors.some((e) => e.includes("[sha256sums]") && e.includes("CRLF")));
    assert.ok(failEv.errors.some((e) => e.includes("[sha256sums]") && e.includes("SHA-256 不匹配")));
    assert.ok(failEv.errors.some((e) => e.includes("[check-image]")));
    assert.ok(failEv.errors.some((e) => e.includes("[image-rights-count]")));
    assert.ok(failEv.errors.some((e) => e.includes("[check-url]")));
  } finally {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("构建产物 apps/web/dist/changelog/index.html 存在时必须完整且零泄漏", (t) => {
  if (!fs.existsSync(BUILT_CHANGELOG_HTML)) {
    t.skip("尚未构建 apps/web/dist，请先执行 pnpm --filter @linketic/web build");
    return;
  }
  const { releasesDoc, candidateDoc } = loadChangelogFiles();
  const expectedLatest = findLatestStableVersion(releasesDoc.releases);
  const html = fs.readFileSync(BUILT_CHANGELOG_HTML, "utf8");
  const res = validateChangelogHtml(html, releasesDoc, { expectedTag: expectedLatest });
  assert.equal(res.ok, true, res.errors.join("\n"));
  if (candidateDoc?.status === "candidate" && candidateDoc.version) {
    assert.ok(html.includes(candidateDoc.version), `构建产物应诚实展示候选版本 ${candidateDoc.version}`);
    assert.ok(html.includes("候选预览 · 尚未发布"));
  } else {
    assert.ok(!html.includes("候选预览 · 尚未发布"), "candidate.json 为 idle 时不应渲染候选预览区");
  }
});
