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

export interface LiveUpgradeGateInput {
  helperConfigured: boolean;
  upgradeAllowLiveExec?: boolean;
  isDockerMode?: boolean;
  hasUpdate: boolean;
  hasTargetManifest: boolean;
  downloadReady?: boolean;
  sha256?: string;
}

export interface LiveUploadUpgradeGateInput {
  helperConfigured: boolean;
  upgradeAllowLiveExec?: boolean;
  isDockerMode?: boolean;
  hasUploadedPackage: boolean;
  sha256?: string;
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
      "绝不含匿名下载或任何令牌。请先手动下载并上传固定版本资产至 /opt/linketic-docker，再执行离线校验与升级。",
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
const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;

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
  const stripped = (raw ?? "").trim().replace(/^[vV]+/, "");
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
 * 构造安全的本地回退 Docker 升级命令。
 * 无论传入何种 mode，在缺乏服务端受控命令时都严格输出本地已上传资产的离线校验与升级命令：
 * - 统一使用真实目录 /opt/linketic-docker/{bt,1panel,linux}
 * - 严禁包含 docker compose pull、--ignore-missing、旧目录或任何令牌
 * - 先对 docker-bundle 与 docker-images-amd64 在 SHA256SUMS 中做严格单条匹配校验，再调用 upgrade-local
 */
export function buildFallbackDockerCommands(
  targetVersion?: string,
  mode: DockerUpgradeMode = "offline_local",
): DockerUpgradeCommands {
  const ver = sanitizeVersionForCommand(targetVersion);
  const modeNote =
    mode === "offline_local"
      ? "# 离线 / 私库 / 认证源：请先手动上传固定正式版本资产至 /opt/linketic-docker"
      : "# 预览回退命令：请先点击「立即检查更新」获取服务端生成的受控命令，或直接按离线步骤升级";

  const buildForTab = (tab: DockerCommandTab): string => {
    const deployDir = DOCKER_DEPLOY_DIRS[tab];
    return [
      "(",
      "  set -euo pipefail",
      `  ${modeNote}`,
      `  VER="${ver}"`,
      `  ASSET_DIR="${DOCKER_BASE_DIR}"`,
      `  # 确认已将以下 3 个文件上传至 \${ASSET_DIR}：`,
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
      `  cd "${deployDir}"`,
      `  bash ./docker-ctl.sh upgrade-local --version "\${VER}" --dir "\${ASSET_DIR}"`,
      "  bash ./docker-ctl.sh version",
      "  bash ./docker-ctl.sh status",
      "  bash ./docker-ctl.sh release-gate --mode installable --json",
      ")",
    ].join("\n");
  };

  return {
    bt: buildForTab("bt"),
    onepanel: buildForTab("onepanel"),
    linux: buildForTab("linux"),
  };
}
