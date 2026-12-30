import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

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
const BUILT_CHANGELOG_HTML = path.join(ROOT, "apps", "web", "dist", "changelog", "index.html");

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

    // 5. tar.gz 归档检查
    if (fs.existsSync(BUILT_CHANGELOG_HTML)) {
      const archiveRoot = path.join(dir, "bundle");
      const archivePageDir = path.join(archiveRoot, "static-src", "web", "changelog");
      fs.mkdirSync(archivePageDir, { recursive: true });
      fs.copyFileSync(BUILT_CHANGELOG_HTML, path.join(archivePageDir, "index.html"));
      const tarPath = path.join(dir, "sample-web.tar.gz");
      execFileSync("tar", ["-czf", tarPath, "-C", archiveRoot, "static-src"], { stdio: "pipe" });

      const archiveOk = runNodeScript(SYNC_SCRIPT, [
        "--tag",
        expectedLatest,
        "--check-archive",
        tarPath,
        "--json",
      ]);
      assert.equal(archiveOk.status, 0, archiveOk.stderr || archiveOk.stdout);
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
        published_at: "2026-12-30T17:15:00Z",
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
    assert.equal(report.promoted.date, "2026-12-31");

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
