/**
 * 运营后台系统升级页纯函数与受控命令构造工具。
 * 保持零外部依赖，兼容 Vite、tsc（strict + verbatimModuleSyntax）与 Node strip-types。
 */

export type UpgradeSourceMode =
  | "github_public"
  | "github_private"
  | "custom_feed"
  | "offline";

export type DockerUpgradeMode = "online_public" | "custom_feed" | "offline_local";

export type DockerCommandTab = "bt" | "onepanel" | "linux";

export interface DockerUpgradeCommands {
  bt: string;
  onepanel: string;
  linux: string;
}

export type TargetVersionValidationStatus =
  | "ok"
  | "empty"
  | "invalid"
  | "same"
  | "downgrade";

export interface TargetVersionValidationResult {
  ok: boolean;
  normalized: string;
  status: TargetVersionValidationStatus;
  reason: string;
}

export interface ResolveDockerCommandsInput {
  sourceMode: UpgradeSourceMode;
  currentVersion?: string | null;
  offlineTargetVersion?: string | null;
  checkResult?: {
    has_update: boolean;
    check_skipped?: boolean;
    source?: string;
    latest?: { version?: string | null } | null;
    docker_upgrade_mode?: string | null;
    docker_upgrade_commands?: DockerUpgradeCommands | null;
    docker_commands_ready?: boolean;
    docker_upgrade_target_version?: string | null;
    docker_commands_blocked_reason?: string | null;
  } | null;
}

export interface ResolvedDockerCommandsView {
  ready: boolean;
  mode: DockerUpgradeMode;
  commands: DockerUpgradeCommands | null;
  targetVersion: string;
  sourceLabel: string;
  blockedReason: string;
}

export interface LiveUpgradeGateInput {
  helperConfigured: boolean;
  upgradeAllowLiveExec?: boolean;
  liveExecReady?: boolean;
  liveExecBlockedReason?: string;
  isDockerMode?: boolean;
  hasUpdate: boolean;
  hasTargetManifest: boolean;
  downloadReady?: boolean;
  sha256?: string;
}

export interface LiveUploadUpgradeGateInput {
  helperConfigured: boolean;
  upgradeAllowLiveExec?: boolean;
  liveExecReady?: boolean;
  liveExecBlockedReason?: string;
  isDockerMode?: boolean;
  hasUploadedPackage: boolean;
  sha256?: string;
}

export interface LiveRollbackGateInput {
  isDockerMode?: boolean;
  helperConfigured: boolean;
  upgradeAllowLiveExec?: boolean;
  liveExecReady?: boolean;
  liveExecBlockedReason?: string;
}

export interface LiveUpgradeGateResult {
  allowed: boolean;
  missingReasons: string[];
}

export const DEFAULT_GITHUB_REPO = "Techshrr/Linketic";
export const DOCKER_BASE_DIR = "/opt/linketic-docker";
export const SAFE_VERSION_PLACEHOLDER = "REPLACE_WITH_VERSION";

export const DOCKER_DEPLOY_DIRS: Record<DockerCommandTab, string> = {
  bt: `${DOCKER_BASE_DIR}/bt`,
  onepanel: `${DOCKER_BASE_DIR}/1panel`,
  linux: `${DOCKER_BASE_DIR}/linux`,
};

const DOCKER_FLAVOR_DIRS: Record<DockerCommandTab, string> = {
  bt: "bt",
  onepanel: "1panel",
  linux: "linux",
};

export const SOURCE_MODE_OPTIONS: ReadonlyArray<{
  value: UpgradeSourceMode;
  label: string;
  shortLabel: string;
}> = [
  {
    value: "github_public",
    label: "公开 GitHub Releases",
    shortLabel: "公开 GitHub Releases",
  },
  {
    value: "github_private",
    label: "私有 GitHub Releases（仅服务端只读令牌）",
    shortLabel: "私有 GitHub Releases",
  },
  {
    value: "custom_feed",
    label: "自定义 HTTPS 发布源",
    shortLabel: "自定义 HTTPS 发布源",
  },
  {
    value: "offline",
    label: "仅离线升级（不联网）",
    shortLabel: "仅离线升级",
  },
];

export const DOCKER_UPGRADE_MODE_META: Record<
  DockerUpgradeMode,
  {
    label: string;
    tone: "ok" | "brand" | "warn";
    description: string;
  }
> = {
  online_public: {
    label: "公开在线下载命令",
    tone: "ok",
    description: "从公开固定发布地址下载资产，先严格校验双文件 SHA-256，再备份并切换。",
  },
  custom_feed: {
    label: "自定义 HTTPS 源命令",
    tone: "brand",
    description: "从自定义 HTTPS 发布源下载资产，先严格校验双文件 SHA-256，再备份并切换。",
  },
  offline_local: {
    label: "本地离线升级命令（私库 / 离线 / 认证源）",
    tone: "warn",
    description:
      "绝不含匿名下载或任何令牌。请先手动下载并上传固定版本资产至 /opt/linketic-docker，再执行离线校验、隔离提取新版脚本与升级。",
  },
};

const VALID_SOURCE_MODES = new Set<string>([
  "github_public",
  "github_private",
  "custom_feed",
  "offline",
]);

const VALID_DOCKER_MODES = new Set<string>([
  "online_public",
  "custom_feed",
  "offline_local",
]);

const SAFE_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/;
const STRICT_SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const NUMERIC_ID_RE = /^\d+$/;
const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;

interface ParsedSemver {
  normalized: string;
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

function parseStrictSemver(raw?: string | null, allowBuildMeta = false): ParsedSemver | null {
  let stripped = (raw ?? "").trim().replace(/^[vV]/, "");
  if (!stripped) return null;
  if (allowBuildMeta) {
    const plusIdx = stripped.indexOf("+");
    if (plusIdx >= 0) stripped = stripped.slice(0, plusIdx);
  }
  const lower = stripped.toLowerCase();
  if (lower === "dev" || lower === "local") return null;
  if (stripped === SAFE_VERSION_PLACEHOLDER) return null;
  if (stripped.includes("..")) return null;
  const match = stripped.match(STRICT_SEMVER_RE);
  if (!match) return null;
  const [, majorStr, minorStr, patchStr, preRaw] = match;
  if (majorStr === undefined || minorStr === undefined || patchStr === undefined) {
    return null;
  }
  const prerelease = preRaw ? preRaw.split(".") : [];
  if (preRaw !== undefined && prerelease.some((part) => !part)) return null;
  return {
    normalized: stripped,
    major: Number.parseInt(majorStr, 10),
    minor: Number.parseInt(minorStr, 10),
    patch: Number.parseInt(patchStr, 10),
    prerelease,
  };
}

/**
 * 按 SemVer 2.0 规则比较两个版本号，支持可选前导 v/V 与预发布标识符。
 * 返回 -1（a < b）、0（a === b）、1（a > b）。
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseStrictSemver(a, true);
  const pb = parseStrictSemver(b, true);
  if (pa && pb) {
    if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
    if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
    if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;

    const aPre = pa.prerelease;
    const bPre = pb.prerelease;
    if (aPre.length === 0 && bPre.length === 0) return 0;
    if (aPre.length === 0) return 1;
    if (bPre.length === 0) return -1;

    const maxLen = Math.max(aPre.length, bPre.length);
    for (let i = 0; i < maxLen; i += 1) {
      const ai = aPre[i];
      const bi = bPre[i];
      if (ai === undefined) return -1;
      if (bi === undefined) return 1;
      if (ai === bi) continue;
      const aNum = NUMERIC_ID_RE.test(ai);
      const bNum = NUMERIC_ID_RE.test(bi);
      if (aNum && bNum) {
        const an = Number.parseInt(ai, 10);
        const bn = Number.parseInt(bi, 10);
        if (an !== bn) return an < bn ? -1 : 1;
        if (ai.length !== bi.length) return ai.length < bi.length ? -1 : 1;
        continue;
      }
      if (aNum !== bNum) return aNum ? -1 : 1;
      return ai < bi ? -1 : 1;
    }
    return 0;
  }

  const sa = (a ?? "").trim().replace(/^[vV]/, "").split("+", 1)[0] ?? "";
  const sb = (b ?? "").trim().replace(/^[vV]/, "").split("+", 1)[0] ?? "";
  if (sa === sb) return 0;
  return sa < sb ? -1 : 1;
}

/**
 * 严格校验目标升级版本号：
 * - 仅接受 ^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$（允许单个可选前导 v/V），拒绝空值、占位符、dev/local 与路径字符
 * - 当传入 currentVersion 时，要求目标版本严格高于 currentVersion
 * - 若目标版本低于 currentVersion，明确提示降级须走独立回滚流程
 */
export function validateTargetUpgradeVersion(
  rawTarget?: string | null,
  currentVersion?: string | null,
): TargetVersionValidationResult {
  const raw = (rawTarget ?? "").trim();
  if (!raw) {
    return {
      ok: false,
      normalized: "",
      status: "empty",
      reason: "请输入目标升级版本号（如 1.5.6），纯离线模式严禁默认回退到当前运行版本。",
    };
  }

  const parsedTarget = parseStrictSemver(raw, false);
  if (!parsedTarget) {
    return {
      ok: false,
      normalized: "",
      status: "invalid",
      reason:
        "目标版本号格式无效，仅接受严格 SemVer（如 1.5.6 或 1.5.6-rc.1），禁止占位符、dev/local 或路径特殊字符。",
    };
  }

  const rawCurrent = (currentVersion ?? "").trim();
  if (rawCurrent !== "") {
    const parsedCurrent = parseStrictSemver(rawCurrent, true);
    if (!parsedCurrent) {
      return {
        ok: false,
        normalized: "",
        status: "invalid",
        reason: "当前运行版本不是有效 SemVer 版本号，无法确认目标版本高于当前版本。",
      };
    }
    const cmp = compareSemver(parsedTarget.normalized, parsedCurrent.normalized);
    if (cmp === 0) {
      return {
        ok: false,
        normalized: parsedTarget.normalized,
        status: "same",
        reason: `目标版本 ${parsedTarget.normalized} 与当前运行版本 ${parsedCurrent.normalized} 相同，无需重复升级。`,
      };
    }
    if (cmp < 0) {
      return {
        ok: false,
        normalized: parsedTarget.normalized,
        status: "downgrade",
        reason: `目标版本 ${parsedTarget.normalized} 低于当前运行版本 ${parsedCurrent.normalized}；降级严禁走升级命令，请走独立回滚流程（bash ./docker-ctl.sh rollback <旧镜像标签> 或原生 linketicctl rollback <BACKUP_DIR>）。`,
      };
    }
  }

  return {
    ok: true,
    normalized: parsedTarget.normalized,
    status: "ok",
    reason: "",
  };
}

/**
 * 归一化发布源模式；兼容未返回 source_mode 的旧后端配置。
 */
export function normalizeSourceMode(
  raw?: string | null,
  feedUrl?: string | null,
): UpgradeSourceMode {
  const cleaned = (raw ?? "").trim().toLowerCase();
  if (VALID_SOURCE_MODES.has(cleaned)) {
    return cleaned as UpgradeSourceMode;
  }
  if ((feedUrl ?? "").trim() !== "") {
    return "custom_feed";
  }
  return "github_public";
}

/**
 * 归一化 Docker 升级命令模式；缺失或未知时一律回退到最安全的 offline_local。
 */
export function normalizeDockerUpgradeMode(raw?: string | null): DockerUpgradeMode {
  const cleaned = (raw ?? "").trim().toLowerCase();
  if (VALID_DOCKER_MODES.has(cleaned)) {
    return cleaned as DockerUpgradeMode;
  }
  return "offline_local";
}

/**
 * 严格清洗并校验待嵌入 Shell 命令的版本号，防范命令注入与路径穿越。
 * 任意含非法字符、连续点号（..）、空白或开发占位值的输入统一回退为安全占位符。
 */
export function sanitizeVersionForCommand(raw?: string | null): string {
  const stripped = (raw ?? "").trim().replace(/^[vV]/, "");
  if (!stripped) return SAFE_VERSION_PLACEHOLDER;
  const lower = stripped.toLowerCase();
  if (lower === "dev" || lower === "local") return SAFE_VERSION_PLACEHOLDER;
  if (stripped.includes("..")) return SAFE_VERSION_PLACEHOLDER;
  if (!SAFE_VERSION_RE.test(stripped)) return SAFE_VERSION_PLACEHOLDER;
  return stripped;
}

export function isValidSha256Hex(raw?: string | null): boolean {
  return SHA256_HEX_RE.test((raw ?? "").trim());
}

export function isSafeExternalUrl(raw?: string | null): boolean {
  const value = (raw ?? "").trim();
  if (!value) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

/**
 * 格式化目标 Schema 显示徽标：仅正整数才显示 vN，未知或 0 统一显示「待验包确认」。
 */
export function formatSchemaBadge(
  targetSchemaVersion?: number | null,
  schemaStatus?: string | null,
): { label: string; verified: boolean } {
  if (
    typeof targetSchemaVersion === "number" &&
    Number.isInteger(targetSchemaVersion) &&
    targetSchemaVersion > 0
  ) {
    return {
      label: `v${targetSchemaVersion}`,
      verified: (schemaStatus ?? "").trim().toLowerCase() === "verified",
    };
  }
  return {
    label: "待验包确认",
    verified: false,
  };
}

/**
 * 计算在线真实升级按钮是否放行，并列出全部未满足的安全条件。
 */
export function canStartLiveOnlineUpgrade(
  input: LiveUpgradeGateInput,
): LiveUpgradeGateResult {
  const missingReasons: string[] = [];

  if (input.isDockerMode) {
    missingReasons.push("容器部署模式已禁用宿主机原地升级");
  }
  if (input.liveExecReady === false) {
    missingReasons.push(
      input.liveExecBlockedReason?.trim() ||
        "当前进程不具备宿主机真实升级条件，请在站长 SSH 命令行执行升级",
    );
  }
  if (!input.helperConfigured) {
    missingReasons.push("未配置原子升级助手（UPGRADE_HELPER_CMD）");
  }
  if (input.upgradeAllowLiveExec === false) {
    missingReasons.push("服务端未开启真实升级开关（UPGRADE_ALLOW_LIVE_EXEC）");
  }
  if (!input.hasUpdate) {
    missingReasons.push("当前未检测到可升级的新版本");
  }
  if (!input.hasTargetManifest) {
    missingReasons.push("缺少目标版本清单信息");
  }
  if (!input.downloadReady) {
    missingReasons.push("尚未确认目标升级包可下载并校验");
  }
  if (!isValidSha256Hex(input.sha256)) {
    missingReasons.push("尚未取得可信的 64 位 SHA-256 摘要");
  }

  return {
    allowed: missingReasons.length === 0,
    missingReasons,
  };
}

/**
 * 计算离线上传真实升级按钮是否放行，并列出全部未满足的安全条件。
 */
export function canStartLiveUploadUpgrade(
  input: LiveUploadUpgradeGateInput,
): LiveUpgradeGateResult {
  const missingReasons: string[] = [];

  if (input.isDockerMode) {
    missingReasons.push("容器部署模式已禁用宿主机原地升级");
  }
  if (input.liveExecReady === false) {
    missingReasons.push(
      input.liveExecBlockedReason?.trim() ||
        "当前进程不具备宿主机真实升级条件，请在站长 SSH 命令行执行升级",
    );
  }
  if (!input.helperConfigured) {
    missingReasons.push("未配置原子升级助手（UPGRADE_HELPER_CMD）");
  }
  if (input.upgradeAllowLiveExec === false) {
    missingReasons.push("服务端未开启真实升级开关（UPGRADE_ALLOW_LIVE_EXEC）");
  }
  if (!input.hasUploadedPackage) {
    missingReasons.push("请先上传并通过校验离线升级包");
  }
  if (!isValidSha256Hex(input.sha256)) {
    missingReasons.push("升级包缺少合法的 64 位 SHA-256 摘要");
  }

  return {
    allowed: missingReasons.length === 0,
    missingReasons,
  };
}

/**
 * 计算原地回滚按钮是否放行，并列出全部未满足的安全条件。
 */
export function canStartLiveRollback(
  input: LiveRollbackGateInput,
): LiveUpgradeGateResult {
  const missingReasons: string[] = [];

  if (input.isDockerMode) {
    missingReasons.push("容器部署模式请通过宝塔 / 1Panel / Docker Compose 回滚旧镜像标签");
  }
  if (input.liveExecReady === false) {
    missingReasons.push(
      input.liveExecBlockedReason?.trim() ||
        "当前进程不具备宿主机真实回滚条件，请在站长 SSH 命令行执行 sudo /opt/linketic/ops/linketicctl rollback <BACKUP_DIR>",
    );
  }
  if (!input.helperConfigured) {
    missingReasons.push("未配置原子升级助手（UPGRADE_HELPER_CMD）");
  }
  if (input.upgradeAllowLiveExec === false) {
    missingReasons.push("服务端未开启真实升级开关（UPGRADE_ALLOW_LIVE_EXEC）");
  }

  return {
    allowed: missingReasons.length === 0,
    missingReasons,
  };
}

/**
 * 构造安全的本地离线 Docker 升级命令。
 * 严格要求 targetVersion 为合法 SemVer（且提供 currentVersion 时必须高于 currentVersion），
 * 不合法时一律返回 null，绝不输出占位符或回退当前运行版本。
 */
export function buildFallbackDockerCommands(
  targetVersion?: string | null,
  mode: DockerUpgradeMode = "offline_local",
  currentVersion?: string | null,
): DockerUpgradeCommands | null {
  const check = validateTargetUpgradeVersion(targetVersion, currentVersion);
  if (!check.ok) {
    return null;
  }
  const ver = check.normalized;
  const modeNote =
    mode === "offline_local"
      ? "# 离线 / 私库 / 认证源：请先手动上传固定正式版本资产至 /opt/linketic-docker"
      : "# 离线安全命令：请先手动上传固定正式版本资产至 /opt/linketic-docker，再执行校验与升级";

  const buildForTab = (tab: DockerCommandTab): string => {
    const deployDir = DOCKER_DEPLOY_DIRS[tab];
    const flavor = DOCKER_FLAVOR_DIRS[tab];
    return [
      "(",
      "  set -euo pipefail",
      `  ${modeNote}`,
      `  VER="${ver}"`,
      `  ASSET_DIR="${DOCKER_BASE_DIR}"`,
      `  DEPLOY_DIR="${deployDir}"`,
      `  # 确认已将以下 3 个文件上传至 \${ASSET_DIR}（以下默认 amd64，arm64 主机请将文件名替换为 arm64）：`,
      `  #   linketic-v\${VER}-docker-bundle.tar.gz`,
      `  #   linketic-v\${VER}-docker-images-amd64.tar.gz`,
      `  #   SHA256SUMS`,
      `  cd "\${ASSET_DIR}"`,
      "  verify_one_sha() {",
      '    local fname="$1"',
      "    local matches count expected actual",
      "    matches=\"$(awk -v f=\"${fname}\" '{sub(/\\r$/, \"\"); if (NF < 2) next; h=$1; p=$2; sub(/^\\*/, \"\", p); sub(/^\\.\\//, \"\", p); if (p == f) { if (length(h) != 64 || h ~ /[^0-9a-fA-F]/) exit 2; print tolower(h) }}' SHA256SUMS)\"",
      "    count=\"$(printf '%s\\n' \"${matches}\" | awk 'NF{c++} END{print c+0}')\"",
      '    if [ "${count}" -ne 1 ]; then',
      '      echo "错误：SHA256SUMS 中 ${fname} 必须恰好匹配 1 条合法摘要（当前 ${count} 条）" >&2',
      "      exit 1",
      "    fi",
      '    expected="${matches}"',
      "    actual=\"$(sha256sum \"${fname}\" | awk '{print tolower($1)}')\"",
      '    if [ "${actual}" != "${expected}" ]; then',
      '      echo "错误：${fname} SHA-256 校验不匹配" >&2',
      "      exit 1",
      "    fi",
      "  }",
      '  verify_one_sha "linketic-v${VER}-docker-bundle.tar.gz"',
      '  verify_one_sha "linketic-v${VER}-docker-images-amd64.tar.gz"',
      '  # 隔离暂存提取已校验的新版运维脚本（避免要求旧脚本先校验新版包）',
      '  STAGE_DIR="$(mktemp -d "${ASSET_DIR}/.stage-ctl-XXXXXX")"',
      "  trap 'rm -rf \"${STAGE_DIR}\"' EXIT",
      `  tar -xzf "linketic-v\${VER}-docker-bundle.tar.gz" --no-same-owner -C "\${STAGE_DIR}" "${flavor}/docker-ctl.sh"`,
      '  if [ -f "${DEPLOY_DIR}/docker-ctl.sh" ]; then',
      '    cp -p "${DEPLOY_DIR}/docker-ctl.sh" "${DEPLOY_DIR}/docker-ctl.sh.bak.${VER}"',
      "  fi",
      `  install -m 0755 "\${STAGE_DIR}/${flavor}/docker-ctl.sh" "\${DEPLOY_DIR}/docker-ctl.sh"`,
      '  cd "${DEPLOY_DIR}"',
      '  bash ./docker-ctl.sh upgrade-local --version "${VER}" --dir "${ASSET_DIR}"',
      "  bash ./docker-ctl.sh version",
      "  bash ./docker-ctl.sh status",
      "  bash ./docker-ctl.sh release-gate --mode installable --json",
      "  # 失败回滚：bash ./docker-ctl.sh rollback <旧镜像标签>",
      ")",
    ].join("\n");
  };

  return {
    bt: buildForTab("bt"),
    onepanel: buildForTab("onepanel"),
    linux: buildForTab("linux"),
  };
}

/**
 * 统一计算当前页面应展示的 Docker 升级命令视图状态。
 * - offline：仅当用户输入的目标版本严格高于 currentVersion 时就绪；优先复用服务端对同一目标版本返回的命令。
 * - github_public / github_private / custom_feed：仅当已查新且存在高于 currentVersion 的新版本且服务端返回命令时就绪。
 */
export function resolveDockerUpgradeCommandsView(
  input: ResolveDockerCommandsInput,
): ResolvedDockerCommandsView {
  const { sourceMode, currentVersion, offlineTargetVersion, checkResult } = input;

  if (sourceMode === "offline") {
    const check = validateTargetUpgradeVersion(offlineTargetVersion, currentVersion);
    if (!check.ok) {
      return {
        ready: false,
        mode: "offline_local",
        commands: null,
        targetVersion: "",
        sourceLabel: "未就绪",
        blockedReason: check.reason,
      };
    }

    const serverTargetNorm = (checkResult?.docker_upgrade_target_version ?? "")
      .trim()
      .replace(/^[vV]/, "");
    if (
      checkResult &&
      checkResult.source === "offline" &&
      checkResult.docker_commands_ready !== false &&
      checkResult.docker_upgrade_commands &&
      serverTargetNorm === check.normalized
    ) {
      return {
        ready: true,
        mode: "offline_local",
        commands: checkResult.docker_upgrade_commands,
        targetVersion: check.normalized,
        sourceLabel: "服务端生成",
        blockedReason: "",
      };
    }

    const fallback = buildFallbackDockerCommands(
      check.normalized,
      "offline_local",
      currentVersion,
    );
    if (!fallback) {
      return {
        ready: false,
        mode: "offline_local",
        commands: null,
        targetVersion: "",
        sourceLabel: "未就绪",
        blockedReason: "无法为当前目标版本生成离线升级命令，请检查目标版本号。",
      };
    }

    return {
      ready: true,
      mode: "offline_local",
      commands: fallback,
      targetVersion: check.normalized,
      sourceLabel: "本地离线安全命令",
      blockedReason: "",
    };
  }

  if (!checkResult) {
    return {
      ready: false,
      mode: "offline_local",
      commands: null,
      targetVersion: "",
      sourceLabel: "未就绪",
      blockedReason:
        "尚未执行检查更新。请先点击「立即检查更新」确认最新可用版本与受控升级命令（未查新前不会回退当前版本或展示匿名下载命令）。",
    };
  }

  if (checkResult.check_skipped || checkResult.source === "offline") {
    return {
      ready: false,
      mode: "offline_local",
      commands: null,
      targetVersion: "",
      sourceLabel: "未就绪",
      blockedReason: "当前检查结果来自离线模式，请重新点击「立即检查更新」以同步当前发布源。",
    };
  }

  const mode = normalizeDockerUpgradeMode(checkResult.docker_upgrade_mode);

  if (checkResult.docker_commands_ready === false) {
    return {
      ready: false,
      mode,
      commands: null,
      targetVersion: "",
      sourceLabel: "未就绪",
      blockedReason:
        checkResult.docker_commands_blocked_reason?.trim() ||
        "当前暂无可执行的 Docker 升级命令，请重新检查更新或改用仅离线升级模式并填写目标版本号。",
    };
  }

  if (!checkResult.has_update) {
    return {
      ready: false,
      mode,
      commands: null,
      targetVersion: "",
      sourceLabel: "未就绪",
      blockedReason: "当前未检测到高于运行版本的新版本，不生成升级命令。",
    };
  }

  const latestCheck = validateTargetUpgradeVersion(
    checkResult.latest?.version,
    currentVersion,
  );
  if (!latestCheck.ok) {
    return {
      ready: false,
      mode,
      commands: null,
      targetVersion: "",
      sourceLabel: "未就绪",
      blockedReason: latestCheck.reason,
    };
  }

  const serverTargetNorm = (checkResult.docker_upgrade_target_version ?? "")
    .trim()
    .replace(/^[vV]/, "");
  if (serverTargetNorm && serverTargetNorm !== latestCheck.normalized) {
    return {
      ready: false,
      mode,
      commands: null,
      targetVersion: "",
      sourceLabel: "未就绪",
      blockedReason: "检查结果中的目标版本与命令版本不一致，请重新点击「立即检查更新」。",
    };
  }

  if (!checkResult.docker_upgrade_commands) {
    return {
      ready: false,
      mode,
      commands: null,
      targetVersion: "",
      sourceLabel: "未就绪",
      blockedReason:
        checkResult.docker_commands_blocked_reason?.trim() ||
        "服务端未返回目标版本的 Docker 升级命令，请重试检查更新或切换为仅离线升级模式并填写目标版本号。",
    };
  }

  return {
    ready: true,
    mode,
    commands: checkResult.docker_upgrade_commands,
    targetVersion: latestCheck.normalized,
    sourceLabel: "服务端生成",
    blockedReason: "",
  };
}
