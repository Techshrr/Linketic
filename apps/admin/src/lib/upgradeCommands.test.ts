import test from "node:test";
import assert from "node:assert/strict";
import type * as UpgradeCommandsModule from "./upgradeCommands";

const mod = (await import(
  new URL("./upgradeCommands.ts", import.meta.url).href
)) as typeof UpgradeCommandsModule;

const {
  SAFE_VERSION_PLACEHOLDER,
  buildFallbackDockerCommands,
  canStartLiveOnlineUpgrade,
  canStartLiveUploadUpgrade,
  formatSchemaBadge,
  isValidSha256Hex,
  normalizeDockerUpgradeMode,
  normalizeSourceMode,
  sanitizeVersionForCommand,
} = mod;

const VALID_SHA = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

test("buildFallbackDockerCommands 使用真实目录且严禁 pull / ignore-missing / 令牌 / 旧目录", () => {
  const modes = ["offline_local", "online_public", "custom_feed"] as const;
  for (const mode of modes) {
    const cmds = buildFallbackDockerCommands("v1.5.5", mode);
    assert.ok(cmds.bt.includes('cd "/opt/linketic-docker/bt"'));
    assert.ok(cmds.onepanel.includes('cd "/opt/linketic-docker/1panel"'));
    assert.ok(cmds.linux.includes('cd "/opt/linketic-docker/linux"'));

    for (const script of [cmds.bt, cmds.onepanel, cmds.linux]) {
      assert.ok(script.includes('VER="1.5.5"'));
      assert.ok(script.includes("linketic-v${VER}-docker-bundle.tar.gz"));
      assert.ok(script.includes("linketic-v${VER}-docker-images-amd64.tar.gz"));
      assert.ok(script.includes("SHA256SUMS"));
      assert.ok(script.includes('if [ "${count}" -ne 1 ]; then'));
      assert.ok(
        script.includes('bash ./docker-ctl.sh upgrade-local --version "${VER}" --dir "${ASSET_DIR}"'),
      );

      // 严禁旧危险命令、错误目录、不兼容 mawk 的 awk {n} 量词与任何令牌字样
      assert.equal(/docker\s+compose\s+pull/i.test(script), false);
      assert.equal(script.includes("--ignore-missing"), false);
      assert.equal(/\{64\}/.test(script), false);
      assert.equal(script.includes("/www/wwwroot/linketic"), false);
      assert.equal(script.includes("/opt/1panel/apps/linketic"), false);
      assert.equal(script.includes('cd "/opt/linketic"'), false);
      assert.equal(/ghp_|github_pat_|Authorization:|Bearer\s|github_token|feed_token/i.test(script), false);
      assert.equal(/\bcurl\b/i.test(script), false);
    }
  }
});

test("sanitizeVersionForCommand 防范命令注入与路径穿越", () => {
  assert.equal(sanitizeVersionForCommand("v1.5.5"), "1.5.5");
  assert.equal(sanitizeVersionForCommand("  V1.5.5-rc.1  "), "1.5.5-rc.1");
  assert.equal(sanitizeVersionForCommand(""), SAFE_VERSION_PLACEHOLDER);
  assert.equal(sanitizeVersionForCommand("dev"), SAFE_VERSION_PLACEHOLDER);
  assert.equal(sanitizeVersionForCommand("local"), SAFE_VERSION_PLACEHOLDER);
  assert.equal(sanitizeVersionForCommand("../1.5.5"), SAFE_VERSION_PLACEHOLDER);
  assert.equal(sanitizeVersionForCommand("1.5.5..2"), SAFE_VERSION_PLACEHOLDER);

  const payloads = [
    "1.5.5; rm -rf /",
    "1.5.5$(whoami)",
    "1.5.5`id`",
    "1.5.5 && curl https://evil.example",
    "1.5.5 | cat /etc/passwd",
    "1.5.5\necho pwned",
    "1.5.5 with space",
    "-flag",
  ];
  for (const payload of payloads) {
    assert.equal(sanitizeVersionForCommand(payload), SAFE_VERSION_PLACEHOLDER);
    const cmds = buildFallbackDockerCommands(payload);
    assert.ok(cmds.linux.includes(`VER="${SAFE_VERSION_PLACEHOLDER}"`));
    assert.equal(cmds.linux.includes("rm -rf"), false);
    assert.equal(cmds.linux.includes("whoami"), false);
    assert.equal(cmds.linux.includes("evil.example"), false);
    assert.equal(cmds.linux.includes("pwned"), false);
  }
});

test("formatSchemaBadge 对未知或 0 返回 待验包确认，正整数返回 vN", () => {
  assert.deepEqual(formatSchemaBadge(undefined, undefined), {
    label: "待验包确认",
    verified: false,
  });
  assert.deepEqual(formatSchemaBadge(null, "pending_verify"), {
    label: "待验包确认",
    verified: false,
  });
  assert.deepEqual(formatSchemaBadge(0, "pending_verify"), {
    label: "待验包确认",
    verified: false,
  });
  assert.deepEqual(formatSchemaBadge(-3, "verified"), {
    label: "待验包确认",
    verified: false,
  });
  assert.deepEqual(formatSchemaBadge(1.5, "verified"), {
    label: "待验包确认",
    verified: false,
  });
  assert.deepEqual(formatSchemaBadge(Number.NaN, "verified"), {
    label: "待验包确认",
    verified: false,
  });
  assert.deepEqual(formatSchemaBadge(15, "pending_verify"), {
    label: "v15",
    verified: false,
  });
  assert.deepEqual(formatSchemaBadge(15, "verified"), {
    label: "v15",
    verified: true,
  });
  assert.deepEqual(formatSchemaBadge(16, undefined), {
    label: "v16",
    verified: false,
  });
});

test("canStartLiveOnlineUpgrade 覆盖全部安全门禁组合", () => {
  const base = {
    helperConfigured: true,
    upgradeAllowLiveExec: true,
    isDockerMode: false,
    hasUpdate: true,
    hasTargetManifest: true,
    downloadReady: true,
    sha256: VALID_SHA,
  };

  assert.deepEqual(canStartLiveOnlineUpgrade(base), {
    allowed: true,
    missingReasons: [],
  });

  // 兼容未返回 upgrade_allow_live_exec 的旧后端（undefined 视作不阻断，仅 false 阻断）
  assert.equal(
    canStartLiveOnlineUpgrade({ ...base, upgradeAllowLiveExec: undefined }).allowed,
    true,
  );

  assert.equal(canStartLiveOnlineUpgrade({ ...base, isDockerMode: true }).allowed, false);
  assert.equal(canStartLiveOnlineUpgrade({ ...base, helperConfigured: false }).allowed, false);
  assert.equal(
    canStartLiveOnlineUpgrade({ ...base, upgradeAllowLiveExec: false }).allowed,
    false,
  );
  assert.equal(canStartLiveOnlineUpgrade({ ...base, hasUpdate: false }).allowed, false);
  assert.equal(canStartLiveOnlineUpgrade({ ...base, hasTargetManifest: false }).allowed, false);
  assert.equal(canStartLiveOnlineUpgrade({ ...base, downloadReady: false }).allowed, false);
  assert.equal(canStartLiveOnlineUpgrade({ ...base, downloadReady: undefined }).allowed, false);
  assert.equal(canStartLiveOnlineUpgrade({ ...base, sha256: "" }).allowed, false);
  assert.equal(canStartLiveOnlineUpgrade({ ...base, sha256: "deadbeef" }).allowed, false);

  const multiFail = canStartLiveOnlineUpgrade({
    helperConfigured: false,
    upgradeAllowLiveExec: false,
    isDockerMode: false,
    hasUpdate: true,
    hasTargetManifest: true,
    downloadReady: false,
    sha256: "",
  });
  assert.equal(multiFail.allowed, false);
  assert.equal(multiFail.missingReasons.length, 4);
  assert.ok(multiFail.missingReasons.some((r) => r.includes("UPGRADE_HELPER_CMD")));
  assert.ok(multiFail.missingReasons.some((r) => r.includes("UPGRADE_ALLOW_LIVE_EXEC")));
  assert.ok(multiFail.missingReasons.some((r) => r.includes("可下载并校验")));
  assert.ok(multiFail.missingReasons.some((r) => r.includes("SHA-256")));
});

test("canStartLiveUploadUpgrade 与辅助归一化函数", () => {
  assert.equal(isValidSha256Hex(VALID_SHA), true);
  assert.equal(isValidSha256Hex(VALID_SHA.toUpperCase()), true);
  assert.equal(isValidSha256Hex("abc"), false);

  assert.equal(normalizeSourceMode("github_private", ""), "github_private");
  assert.equal(normalizeSourceMode("", "https://updates.example.com/feed.json"), "custom_feed");
  assert.equal(normalizeSourceMode("", ""), "github_public");
  assert.equal(normalizeSourceMode("unknown", "https://updates.example.com"), "custom_feed");

  assert.equal(normalizeDockerUpgradeMode("online_public"), "online_public");
  assert.equal(normalizeDockerUpgradeMode("custom_feed"), "custom_feed");
  assert.equal(normalizeDockerUpgradeMode("offline_local"), "offline_local");
  assert.equal(normalizeDockerUpgradeMode(undefined), "offline_local");
  assert.equal(normalizeDockerUpgradeMode("weird_mode"), "offline_local");

  const uploadBase = {
    helperConfigured: true,
    upgradeAllowLiveExec: true,
    isDockerMode: false,
    hasUploadedPackage: true,
    sha256: VALID_SHA,
  };
  assert.equal(canStartLiveUploadUpgrade(uploadBase).allowed, true);
  assert.equal(
    canStartLiveUploadUpgrade({ ...uploadBase, upgradeAllowLiveExec: false }).allowed,
    false,
  );
  assert.equal(
    canStartLiveUploadUpgrade({ ...uploadBase, helperConfigured: false }).allowed,
    false,
  );
  assert.equal(
    canStartLiveUploadUpgrade({ ...uploadBase, isDockerMode: true }).allowed,
    false,
  );
  assert.equal(
    canStartLiveUploadUpgrade({ ...uploadBase, sha256: "invalid" }).allowed,
    false,
  );
});
