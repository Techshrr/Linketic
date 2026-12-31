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
  canStartLiveRollback,
  canStartLiveUploadUpgrade,
  compareSemver,
  formatSchemaBadge,
  isValidSha256Hex,
  normalizeDockerUpgradeMode,
  normalizeSourceMode,
  resolveDockerUpgradeCommandsView,
  sanitizeVersionForCommand,
  validateTargetUpgradeVersion,
} = mod;

const VALID_SHA = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

test("compareSemver 与 validateTargetUpgradeVersion 对齐 SemVer 2.0 规则", () => {
  assert.equal(compareSemver("1.5.5", "1.5.6"), -1);
  assert.equal(compareSemver("v1.5.6", "1.5.6"), 0);
  assert.equal(compareSemver("V1.5.10", "1.5.9"), 1);
  assert.equal(compareSemver("1.5.6-rc.1", "1.5.6"), -1);
  assert.equal(compareSemver("1.5.6-rc.2", "1.5.6-rc.10"), -1);
  assert.equal(compareSemver("1.5.6-alpha", "1.5.6-1"), 1);
  assert.equal(compareSemver("1.5.6+build.1", "1.5.6"), 0);

  assert.deepEqual(validateTargetUpgradeVersion("v1.5.6", "1.5.5"), {
    ok: true,
    normalized: "1.5.6",
    status: "ok",
    reason: "",
  });
  assert.equal(validateTargetUpgradeVersion("1.5.6-rc.1", "1.5.5").ok, true);
  assert.equal(validateTargetUpgradeVersion("1.5.6", "1.5.6-rc.1").ok, true);

  for (const emptyVal of ["", "   ", undefined, null]) {
    const res = validateTargetUpgradeVersion(emptyVal, "1.5.5");
    assert.equal(res.ok, false);
    assert.equal(res.status, "empty");
  }

  for (const invalidVal of [
    "dev",
    "local",
    "../1.5.6",
    "1.5.6..7",
    "1.5",
    "vv1.5.6",
    "1.5.6; id",
    "1.5.6-",
    "1.5.6-.rc",
    SAFE_VERSION_PLACEHOLDER,
  ]) {
    const res = validateTargetUpgradeVersion(invalidVal, "1.5.5");
    assert.equal(res.ok, false, `应拒绝非法目标版本: ${invalidVal}`);
    assert.equal(res.status, "invalid", `非法目标版本状态应为 invalid: ${invalidVal}`);
  }

  const sameRes = validateTargetUpgradeVersion("1.5.5", "1.5.5");
  assert.equal(sameRes.ok, false);
  assert.equal(sameRes.status, "same");

  const downRes = validateTargetUpgradeVersion("1.5.4", "1.5.5");
  assert.equal(downRes.ok, false);
  assert.equal(downRes.status, "downgrade");
  assert.ok(downRes.reason.includes("回滚"));
  assert.ok(downRes.reason.includes("rollback"));
});

test("buildFallbackDockerCommands 使用真实目录、备份提取新版脚本且严禁回退或危险命令", () => {
  const modes = ["offline_local", "online_public", "custom_feed"] as const;
  for (const mode of modes) {
    const cmds = buildFallbackDockerCommands("1.5.6", mode, "1.5.5");
    assert.ok(cmds, `mode=${mode} 应生成合法升级命令`);
    assert.ok(cmds.bt.includes('DEPLOY_DIR="/opt/linketic-docker/bt"'));
    assert.ok(cmds.bt.includes('"bt/docker-ctl.sh"'));
    assert.ok(cmds.onepanel.includes('DEPLOY_DIR="/opt/linketic-docker/1panel"'));
    assert.ok(cmds.onepanel.includes('"1panel/docker-ctl.sh"'));
    assert.ok(cmds.linux.includes('DEPLOY_DIR="/opt/linketic-docker/linux"'));
    assert.ok(cmds.linux.includes('"linux/docker-ctl.sh"'));

    for (const script of [cmds.bt, cmds.onepanel, cmds.linux]) {
      assert.ok(script.includes('VER="1.5.6"'));
      assert.ok(script.includes("linketic-v${VER}-docker-bundle.tar.gz"));
      assert.ok(script.includes("linketic-v${VER}-docker-images-amd64.tar.gz"));
      assert.ok(script.includes("SHA256SUMS"));
      assert.ok(script.includes('if [ "${count}" -ne 1 ]; then'));
      assert.ok(script.includes('verify_one_sha "linketic-v${VER}-docker-bundle.tar.gz"'));
      assert.ok(script.includes('verify_one_sha "linketic-v${VER}-docker-images-amd64.tar.gz"'));
      assert.ok(script.includes("mktemp -d"));
      assert.ok(script.includes('cp -p "${DEPLOY_DIR}/docker-ctl.sh" "${DEPLOY_DIR}/docker-ctl.sh.bak.${VER}"'));
      assert.ok(script.includes('install -m 0755'));
      assert.ok(
        script.includes('bash ./docker-ctl.sh upgrade-local --version "${VER}" --dir "${ASSET_DIR}"'),
      );
      assert.ok(script.includes("bash ./docker-ctl.sh version"));
      assert.ok(script.includes("bash ./docker-ctl.sh status"));
      assert.ok(script.includes("bash ./docker-ctl.sh release-gate --mode installable --json"));

      // 严禁旧危险命令、占位符、错误目录、不兼容 mawk 的 awk {n} 量词与任何令牌字样
      assert.equal(script.includes(SAFE_VERSION_PLACEHOLDER), false);
      assert.equal(/docker\s+compose\s+pull/i.test(script), false);
      assert.equal(script.includes("--ignore-missing"), false);
      assert.equal(/\{64\}/.test(script), false);
      assert.equal(script.includes("/www/wwwroot/linketic"), false);
      assert.equal(script.includes("/opt/1panel/apps/linketic"), false);
      assert.equal(script.includes('cd "/opt/linketic"'), false);
      assert.equal(
        /ghp_|github_pat_|Authorization:|Bearer\s|github_token|feed_token/i.test(script),
        false,
      );
      assert.equal(/\bcurl\b/i.test(script), false);
    }
  }

  // 非法、空值、dev、local、路径穿越、同版、降级一律返回 null
  for (const bad of ["", "   ", "dev", "local", "../1.5.6", "1.5.5", "1.5.4", "1.5.6; rm -rf /"]) {
    assert.equal(buildFallbackDockerCommands(bad, "offline_local", "1.5.5"), null);
  }
});

test("resolveDockerUpgradeCommandsView 覆盖离线、私有查新成功与未查新/失败阻断", () => {
  // 纯离线：无效 / 空 / 同版 / 降级均 blocked
  for (const bad of ["", "dev", "local", "../1.5.6", "1.5.5", "1.5.4"]) {
    const view = resolveDockerUpgradeCommandsView({
      sourceMode: "offline",
      currentVersion: "1.5.5",
      offlineTargetVersion: bad,
    });
    assert.equal(view.ready, false);
    assert.equal(view.mode, "offline_local");
    assert.equal(view.commands, null);
    assert.equal(view.sourceLabel, "未就绪");
    assert.ok(view.blockedReason.length > 0);
    if (bad === "1.5.4") {
      assert.ok(view.blockedReason.includes("回滚"));
    }
  }

  // 纯离线：选定 1.5.6 高于 1.5.5 → 本地安全命令 ready
  const offlineOk = resolveDockerUpgradeCommandsView({
    sourceMode: "offline",
    currentVersion: "1.5.5",
    offlineTargetVersion: "1.5.6",
  });
  assert.equal(offlineOk.ready, true);
  assert.equal(offlineOk.mode, "offline_local");
  assert.equal(offlineOk.targetVersion, "1.5.6");
  assert.ok(offlineOk.commands?.bt.includes('VER="1.5.6"'));
  assert.ok(offlineOk.commands?.onepanel.includes('VER="1.5.6"'));
  assert.ok(offlineOk.commands?.linux.includes('VER="1.5.6"'));

  // 纯离线：仅当服务端针对同一目标版本返回时才复用服务端命令
  const serverCmds = { bt: "bt-156", onepanel: "1p-156", linux: "linux-156" };
  const offlineServerMatch = resolveDockerUpgradeCommandsView({
    sourceMode: "offline",
    currentVersion: "1.5.5",
    offlineTargetVersion: "1.5.6",
    checkResult: {
      has_update: false,
      check_skipped: true,
      source: "offline",
      docker_upgrade_mode: "offline_local",
      docker_commands_ready: true,
      docker_upgrade_target_version: "1.5.6",
      docker_upgrade_commands: serverCmds,
    },
  });
  assert.equal(offlineServerMatch.ready, true);
  assert.equal(offlineServerMatch.sourceLabel, "服务端生成");
  assert.deepEqual(offlineServerMatch.commands, serverCmds);

  const offlineServerMismatch = resolveDockerUpgradeCommandsView({
    sourceMode: "offline",
    currentVersion: "1.5.5",
    offlineTargetVersion: "1.5.7",
    checkResult: {
      has_update: false,
      check_skipped: true,
      source: "offline",
      docker_upgrade_mode: "offline_local",
      docker_commands_ready: true,
      docker_upgrade_target_version: "1.5.6",
      docker_upgrade_commands: serverCmds,
    },
  });
  assert.equal(offlineServerMismatch.ready, true);
  assert.equal(offlineServerMismatch.sourceLabel, "本地离线安全命令");
  assert.ok(offlineServerMismatch.commands?.linux.includes('VER="1.5.7"'));

  // github_private 查新成功（1.5.6）→ 保留 offline_local + VER="1.5.6" 路径
  const privCmds = buildFallbackDockerCommands("1.5.6", "offline_local", "1.5.5");
  assert.ok(privCmds);
  const privOk = resolveDockerUpgradeCommandsView({
    sourceMode: "github_private",
    currentVersion: "1.5.5",
    checkResult: {
      has_update: true,
      source: "github_private",
      latest: { version: "1.5.6" },
      docker_upgrade_mode: "offline_local",
      docker_commands_ready: true,
      docker_upgrade_target_version: "1.5.6",
      docker_upgrade_commands: privCmds,
    },
  });
  assert.equal(privOk.ready, true);
  assert.equal(privOk.mode, "offline_local");
  assert.equal(privOk.targetVersion, "1.5.6");
  assert.ok(privOk.commands?.linux.includes('VER="1.5.6"'));

  // github_private 未查新 / 失败 / 无更新 → 全部 ready: false, commands: null
  const privUnchecked = resolveDockerUpgradeCommandsView({
    sourceMode: "github_private",
    currentVersion: "1.5.5",
    checkResult: null,
  });
  assert.equal(privUnchecked.ready, false);
  assert.equal(privUnchecked.commands, null);

  const privNoUpdate = resolveDockerUpgradeCommandsView({
    sourceMode: "github_private",
    currentVersion: "1.5.5",
    checkResult: {
      has_update: false,
      source: "github_private",
      latest: { version: "1.5.5" },
      docker_upgrade_mode: "offline_local",
      docker_commands_ready: false,
    },
  });
  assert.equal(privNoUpdate.ready, false);
  assert.equal(privNoUpdate.commands, null);

  const privFailed = resolveDockerUpgradeCommandsView({
    sourceMode: "github_private",
    currentVersion: "1.5.5",
    checkResult: {
      has_update: true,
      source: "github_private",
      latest: { version: "1.5.6" },
      docker_upgrade_mode: "offline_local",
      docker_commands_ready: false,
      docker_commands_blocked_reason: "令牌权限不足",
    },
  });
  assert.equal(privFailed.ready, false);
  assert.equal(privFailed.commands, null);
  assert.equal(privFailed.blockedReason, "令牌权限不足");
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
    assert.equal(buildFallbackDockerCommands(payload, "offline_local", "1.5.5"), null);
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

test("canStartLiveOnlineUpgrade 覆盖全部安全门禁与 liveExecReady 阻断", () => {
  const base = {
    helperConfigured: true,
    upgradeAllowLiveExec: true,
    liveExecReady: true,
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

  // 兼容未返回 upgrade_allow_live_exec / live_exec_ready 的旧后端
  assert.equal(
    canStartLiveOnlineUpgrade({
      ...base,
      upgradeAllowLiveExec: undefined,
      liveExecReady: undefined,
    }).allowed,
    true,
  );

  const blocked = canStartLiveOnlineUpgrade({
    ...base,
    liveExecReady: false,
    liveExecBlockedReason: "非特权 systemd 服务受 ProtectSystem=strict 保护，请在 SSH 命令行执行升级",
  });
  assert.equal(blocked.allowed, false);
  assert.equal(
    blocked.missingReasons[0],
    "非特权 systemd 服务受 ProtectSystem=strict 保护，请在 SSH 命令行执行升级",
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

test("canStartLiveUploadUpgrade、canStartLiveRollback 与辅助归一化函数", () => {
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
    liveExecReady: true,
    isDockerMode: false,
    hasUploadedPackage: true,
    sha256: VALID_SHA,
  };
  assert.equal(canStartLiveUploadUpgrade(uploadBase).allowed, true);
  const uploadBlocked = canStartLiveUploadUpgrade({
    ...uploadBase,
    liveExecReady: false,
    liveExecBlockedReason: "请通过 SSH 执行 linketicctl upgrade",
  });
  assert.equal(uploadBlocked.allowed, false);
  assert.equal(uploadBlocked.missingReasons[0], "请通过 SSH 执行 linketicctl upgrade");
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

  const rollbackBase = {
    isDockerMode: false,
    helperConfigured: true,
    upgradeAllowLiveExec: true,
    liveExecReady: true,
  };
  assert.equal(canStartLiveRollback(rollbackBase).allowed, true);
  const rollbackBlocked = canStartLiveRollback({
    ...rollbackBase,
    liveExecReady: false,
    liveExecBlockedReason: "请通过 SSH 执行 sudo /opt/linketic/ops/linketicctl rollback <BACKUP_DIR>",
  });
  assert.equal(rollbackBlocked.allowed, false);
  assert.equal(
    rollbackBlocked.missingReasons[0],
    "请通过 SSH 执行 sudo /opt/linketic/ops/linketicctl rollback <BACKUP_DIR>",
  );
  assert.equal(canStartLiveRollback({ ...rollbackBase, isDockerMode: true }).allowed, false);
  assert.equal(canStartLiveRollback({ ...rollbackBase, helperConfigured: false }).allowed, false);
  assert.equal(
    canStartLiveRollback({ ...rollbackBase, upgradeAllowLiveExec: false }).allowed,
    false,
  );
});
