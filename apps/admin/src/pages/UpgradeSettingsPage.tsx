import { useEffect, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Alert,
  Button,
  ConfirmDialog,
  EmptyState,
  Field,
  Icon,
  KpiStripSkeleton,
  PasswordInput,
  Select,
  Skeleton,
  StatusBadge,
  TextInput,
  toast,
  useFeedback,
  writeClipboard,
} from "@linketic/ui";
import { MetaNote } from "../components/MetaNote";
import { SettingsLayout } from "../components/SettingsNav";
import { getRuntimeConfig } from "../lib/runtimeConfig";
import { useStaffAuth } from "../lib/staffAuth";
import { StaffApiError, staffFetch } from "../lib/staffClient";
import {
  DEFAULT_GITHUB_REPO,
  DOCKER_DEPLOY_DIRS,
  DOCKER_UPGRADE_MODE_META,
  SOURCE_MODE_OPTIONS,
  canStartLiveOnlineUpgrade,
  canStartLiveRollback,
  canStartLiveUploadUpgrade,
  formatSchemaBadge,
  isSafeExternalUrl,
  isValidSha256Hex,
  normalizeSourceMode,
  resolveDockerUpgradeCommandsView,
  validateTargetUpgradeVersion,
  type DockerCommandTab,
  type DockerUpgradeCommands,
  type UpgradeSourceMode,
} from "../lib/upgradeCommands";

interface UpgradeConfigView {
  source_mode?: UpgradeSourceMode;
  github_repo?: string;
  has_github_token?: boolean;
  channel: "stable" | "beta";
  feed_url: string;
  auto_check: boolean;
  keep_backups: number;
  allow_prerelease: boolean;
  has_feed_token: boolean;
}

interface UpgradeStepLog {
  step: string;
  status: "ok" | "running" | "warn" | "error";
  detail: string;
  at: string;
}

interface UpgradeRun {
  id: string;
  from_version: string;
  to_version: string;
  from_schema: number;
  to_schema: number;
  channel: string;
  source: "online" | "upload" | "rollback";
  package_url?: string;
  package_sha256: string;
  backup_path: string;
  state:
    | "pending"
    | "preflight"
    | "backing_up"
    | "migrating"
    | "swapping"
    | "verifying"
    | "succeeded"
    | "rolled_back"
    | "failed";
  step_logs: UpgradeStepLog[];
  error_message: string;
  started_at: string;
  finished_at?: string;
}

interface UpgradeBackup {
  run_id: string;
  from_version: string;
  to_version: string;
  backup_path: string;
  created_at: string;
}

interface UpgradeOverviewResponse {
  version: string;
  stage?: string;
  deploy_mode?: "docker" | "native" | string;
  commit: string;
  build_time: string;
  os: string;
  arch: string;
  db_schema_applied: number;
  db_schema_expected: number;
  disk_free_bytes: number;
  disk_free_status?: "ok" | "unknown" | string;
  helper_configured: boolean;
  upgrade_allow_live_exec?: boolean;
  live_exec_ready?: boolean;
  live_exec_mode?: string;
  live_exec_blocked_code?: string;
  live_exec_blocked_reason?: string;
  default_github_repo?: string;
  upgrade_config: UpgradeConfigView;
  active_run: UpgradeRun | null;
  recent_runs: UpgradeRun[];
  available_backups: UpgradeBackup[];
}

interface ReleaseAsset {
  name: string;
  browser_download_url: string;
  size: number;
}

interface UpgradeManifest {
  version: string;
  target_schema_version?: number;
  schema_status?: "pending_verify" | "verified" | string;
  channel?: string;
  published_at?: string;
  notes?: string;
  changelog_md?: string;
  release_url?: string;
  download_url?: string;
  asset_name?: string;
  asset_id?: number;
  arch?: string;
  sha256?: string;
  sha256_verified_from?: string;
  download_ready?: boolean;
  download_blocked_reason?: string;
  released_at?: string;
  min_version?: string;
  assets?: ReleaseAsset[];
}

interface CheckUpgradeResponse {
  has_update: boolean;
  check_skipped?: boolean;
  current_version: string;
  source?: "github_release" | "github_public" | "github_private" | "custom_feed" | "offline" | string;
  repo?: string;
  release_url?: string;
  latest: UpgradeManifest | null;
  docker_upgrade_mode?: "online_public" | "custom_feed" | "offline_local" | string;
  docker_upgrade_commands?: DockerUpgradeCommands;
  docker_commands_ready?: boolean;
  docker_upgrade_target_version?: string;
  docker_commands_blocked_reason?: string;
  checked_at: string;
  message?: string;
}

const DOCKER_TAB_LABELS: Array<{ key: DockerCommandTab; label: string; hint: string }> = [
  { key: "bt", label: "宝塔面板", hint: "在宝塔「终端」中执行" },
  { key: "onepanel", label: "1Panel 面板", hint: "在 1Panel「主机 / 终端」中执行" },
  { key: "linux", label: "无面板 Linux Docker", hint: "通过 SSH 登录宿主机后执行" },
];

interface PreflightCheckItem {
  key: string;
  label: string;
  status: "ok" | "warn" | "fail";
  detail: string;
}

interface PreflightVerifyStep {
  step: string;
  status: "ok" | "warn" | "fail" | "error" | "skipped" | string;
  detail: string;
}

interface PreflightResponse {
  ok: boolean;
  mode?: "env" | "verify_package" | string;
  checks?: PreflightCheckItem[];
  target_version?: string;
  verified_version?: string;
  verified_arch?: string;
  verified_schema_version?: number;
  asset_name?: string;
  sha256?: string;
  steps?: PreflightVerifyStep[];
  error_code?: string;
  error?: string;
}

interface UploadedPackage {
  package_id: string;
  version: string;
  target_schema_version: number;
  sha256: string;
  changelog_md: string;
  size_bytes: number;
}

const ACTIVE_STATES = new Set([
  "pending",
  "preflight",
  "backing_up",
  "migrating",
  "swapping",
  "verifying",
]);

const RUN_STATE_META: Record<
  UpgradeRun["state"],
  { label: string; tone: "neutral" | "brand" | "ok" | "warn" | "danger" }
> = {
  pending: { label: "排队中", tone: "neutral" },
  preflight: { label: "预检中", tone: "brand" },
  backing_up: { label: "备份中", tone: "brand" },
  migrating: { label: "迁移中", tone: "brand" },
  swapping: { label: "替换重启中", tone: "brand" },
  verifying: { label: "健康校验中", tone: "brand" },
  succeeded: { label: "已完成", tone: "ok" },
  rolled_back: { label: "已回滚", tone: "warn" },
  failed: { label: "失败", tone: "danger" },
};

const SOURCE_ZH: Record<UpgradeRun["source"], string> = {
  online: "在线升级",
  upload: "离线包",
  rollback: "回滚",
};

const UPGRADE_STEP_ZH: Record<string, string> = {
  preflight: "升级前体检",
  discover: "发现并定位目标版本",
  fetch_checksums: "拉取并解析 SHA256SUMS",
  download_package: "下载原生升级包",
  verify_sha256: "校验 SHA-256 摘要",
  inspect_manifest: "解包安全检查与校验 manifest.json",
  download: "下载与哈希校验",
  verify_package: "校验升级包完整性",
  backup: "备份数据库与运行文件",
  backing_up: "备份数据库与运行文件",
  migrate: "执行数据库迁移",
  migrating: "执行数据库迁移",
  swap: "原子替换并重启服务",
  swapping: "原子替换并重启服务",
  verify: "服务健康检查",
  verifying: "服务健康检查",
  dry_run: "流程模拟完成",
  rollback: "执行版本回滚",
  complete: "升级完成",
  completed: "升级完成",
  failed: "执行中断",
};

function formatApiErrorText(err: unknown, fallback: string): string {
  if (err instanceof StaffApiError) {
    const code = err.problem?.code?.trim();
    return code ? `[${code}] ${err.message}` : err.message;
  }
  return err instanceof Error ? err.message : fallback;
}

function verifyStepBadgeMeta(status: string): {
  tone: "ok" | "warn" | "danger" | "neutral";
  label: string;
} {
  const s = status.trim().toLowerCase();
  if (s === "ok" || s === "passed" || s === "succeeded") return { tone: "ok", label: "通过" };
  if (s === "warn" || s === "warning") return { tone: "warn", label: "注意" };
  if (s === "skipped") return { tone: "neutral", label: "跳过" };
  return { tone: "danger", label: "失败" };
}

function formatCheckSourceLabel(res: CheckUpgradeResponse): string {
  switch (res.source) {
    case "offline":
      return "仅离线模式（未联网）";
    case "custom_feed":
      return "自定义 HTTPS 发布源";
    case "github_private":
      return `私有 GitHub Releases${res.repo ? ` · ${res.repo}` : ""}`;
    case "github_public":
      return `公开 GitHub Releases${res.repo ? ` · ${res.repo}` : ""}`;
    default:
      return `GitHub Releases${res.repo ? ` · ${res.repo}` : ""}`;
  }
}

function formatUpgradeStep(step: string): string {
  const key = step.trim().toLowerCase();
  return UPGRADE_STEP_ZH[key] ?? step;
}

function formatTime(iso: string | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(d);
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export function UpgradeSettingsPage() {
  const { staff, role } = useStaffAuth();
  const canEdit = role === "super_admin";

  const [tab, setTab] = useState<"online" | "upload">("online");
  const [pendingUpgradePayload, setPendingUpgradePayload] = useState<{
    source: "online" | "upload";
    to_version: string;
    package_id?: string;
    package_sha256?: string;
    to_schema?: number;
    dry_run: false;
  } | null>(null);

  // 升级源配置
  const [sourceMode, setSourceMode] = useState<UpgradeSourceMode>("github_public");
  const [githubRepo, setGithubRepo] = useState(DEFAULT_GITHUB_REPO);
  const [githubToken, setGithubToken] = useState("");
  const [clearGithubToken, setClearGithubToken] = useState(false);
  const [channel, setChannel] = useState<"stable" | "beta">("stable");
  const [feedUrl, setFeedUrl] = useState("");
  const [autoCheck, setAutoCheck] = useState(false);
  const [keepBackups, setKeepBackups] = useState("3");
  const [allowPrerelease, setAllowPrerelease] = useState(false);
  const [feedToken, setFeedToken] = useState("");
  const [clearFeedToken, setClearFeedToken] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);

  // 在线检查更新与纯离线目标版本
  const [checking, setChecking] = useState(false);
  const [checkResult, setCheckResult] = useState<CheckUpgradeResponse | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [offlineTargetVersion, setOfflineTargetVersion] = useState("");
  const [dockerTab, setDockerTab] = useState<DockerCommandTab>("bt");
  const [copiedDockerTab, setCopiedDockerTab] = useState<DockerCommandTab | null>(null);

  // 离线上传
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [expectedSha, setExpectedSha] = useState("");
  const [uploading, setUploading] = useState(false);
  const [uploadedPkg, setUploadedPkg] = useState<UploadedPackage | null>(null);

  // 体检与无切换验包预检（两者状态分离，避免互相覆盖）
  const [preflighting, setPreflighting] = useState(false);
  const [preflightResult, setPreflightResult] = useState<PreflightResponse | null>(null);
  const [verifyingPackage, setVerifyingPackage] = useState(false);
  const [verifyPackageResult, setVerifyPackageResult] = useState<PreflightResponse | null>(null);

  // 正在跟踪的升级任务与执行状态
  const [trackedRunId, setTrackedRunId] = useState<string | null>(null);
  const [executing, setExecuting] = useState(false);
  const [rollbackTarget, setRollbackTarget] = useState<UpgradeBackup | null>(null);
  const [rollingBack, setRollingBack] = useState(false);

  const [feedback, setFeedback] = useFeedback<{ tone: "ok" | "warn" | "danger" | "info"; text: string }>();

  const overviewQuery = useQuery({
    queryKey: ["staff", role ?? "anon", "system-upgrade"],
    queryFn: () => staffFetch<UpgradeOverviewResponse>("/api/v1/staff/system/upgrade"),
    enabled: Boolean(staff),
  });

  useEffect(() => {
    const d = overviewQuery.data;
    if (!d) return;
    const cfg = d.upgrade_config;
    setSourceMode(normalizeSourceMode(cfg.source_mode, cfg.feed_url));
    setGithubRepo(cfg.github_repo?.trim() || d.default_github_repo?.trim() || DEFAULT_GITHUB_REPO);
    setChannel(cfg.channel === "beta" ? "beta" : "stable");
    setFeedUrl(cfg.feed_url ?? "");
    setAutoCheck(Boolean(cfg.auto_check));
    setKeepBackups(String(cfg.keep_backups || 3));
    setAllowPrerelease(Boolean(cfg.allow_prerelease));
    setGithubToken("");
    setClearGithubToken(false);
    setFeedToken("");
    setClearFeedToken(false);
    if (!trackedRunId && d.active_run?.id) {
      setTrackedRunId(d.active_run.id);
    }
  }, [overviewQuery.data]); // eslint-disable-line react-hooks/exhaustive-deps

  const runQuery = useQuery({
    queryKey: ["staff", role ?? "anon", "system-upgrade-run", trackedRunId],
    queryFn: () => staffFetch<UpgradeRun>(`/api/v1/staff/system/upgrade/runs/${encodeURIComponent(trackedRunId ?? "")}`),
    enabled: Boolean(staff && trackedRunId),
    refetchInterval: (q) => {
      const st = q.state.data?.state;
      if (!st || ACTIVE_STATES.has(st)) return 1000;
      return false;
    },
  });

  useEffect(() => {
    const st = runQuery.data?.state;
    if (st && !ACTIVE_STATES.has(st)) {
      void overviewQuery.refetch();
    }
  }, [runQuery.data?.state]); // eslint-disable-line react-hooks/exhaustive-deps

  const clearTransientCheckState = () => {
    setCheckResult(null);
    setCheckError(null);
    setVerifyPackageResult(null);
    setCopiedDockerTab(null);
  };

  const handleSaveConfig = async (e: FormEvent) => {
    e.preventDefault();
    if (!canEdit) return;
    const parsedKeepBackups = Number(keepBackups);
    if (!Number.isInteger(parsedKeepBackups) || parsedKeepBackups < 1 || parsedKeepBackups > 20) {
      setFeedback({ tone: "danger", text: "保留备份份数须为 1–20 之间的整数。" });
      return;
    }
    if (sourceMode === "github_public" || sourceMode === "github_private") {
      const cleanedRepo = (githubRepo.trim() || defaultGithubRepo).trim();
      if (
        !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cleanedRepo) ||
        cleanedRepo.includes("..")
      ) {
        setFeedback({
          tone: "danger",
          text: "GitHub 仓库地址格式无效，请填写 owner/repo（例如 org/repo）。",
        });
        return;
      }
    }
    if (sourceMode === "custom_feed") {
      const cleanedFeed = feedUrl.trim();
      try {
        const parsedUrl = new URL(cleanedFeed);
        if (parsedUrl.protocol !== "https:") {
          setFeedback({ tone: "danger", text: "自定义升级源 Feed URL 必须使用 https:// 协议。" });
          return;
        }
      } catch {
        setFeedback({ tone: "danger", text: "请输入合法的自定义升级源 Feed URL（需以 https:// 开头）。" });
        return;
      }
    }
    setSavingConfig(true);
    setFeedback(null);
    try {
      const payload: Record<string, unknown> = {
        source_mode: sourceMode,
        channel,
        auto_check: sourceMode === "offline" ? false : autoCheck,
        keep_backups: parsedKeepBackups,
        allow_prerelease: allowPrerelease,
      };
      if (sourceMode === "github_public" || sourceMode === "github_private") {
        payload.github_repo = githubRepo.trim() || defaultGithubRepo;
        if (clearGithubToken) payload.clear_github_token = true;
        else if (githubToken.trim()) payload.github_token = githubToken.trim();
      } else if (sourceMode === "custom_feed") {
        payload.feed_url = feedUrl.trim();
        if (clearFeedToken) payload.clear_feed_token = true;
        else if (feedToken.trim()) payload.feed_token = feedToken.trim();
      }

      await staffFetch<UpgradeOverviewResponse>("/api/v1/staff/system/upgrade/config", {
        method: "PUT",
        body: JSON.stringify(payload),
      });
      setGithubToken("");
      setClearGithubToken(false);
      setFeedToken("");
      setClearFeedToken(false);
      clearTransientCheckState();
      await overviewQuery.refetch();
      setFeedback({ tone: "ok", text: "升级源配置已保存，请重新检查更新以应用新源。" });
    } catch (err) {
      setFeedback({ tone: "danger", text: formatApiErrorText(err, "保存升级配置失败，请稍后重试。") });
    } finally {
      setSavingConfig(false);
    }
  };

  const handleCheckUpdate = async () => {
    if (!canEdit) return;
    setChecking(true);
    setFeedback(null);
    setCheckError(null);
    setVerifyPackageResult(null);
    setCopiedDockerTab(null);
    try {
      const requestBody =
        sourceMode === "offline"
          ? { target_version: offlineTargetVersion.trim() }
          : {};
      const res = await staffFetch<CheckUpgradeResponse>("/api/v1/staff/system/upgrade/check", {
        method: "POST",
        body: JSON.stringify(requestBody),
      });
      setCheckResult(res);
      if (res.check_skipped || res.source === "offline") {
        if (res.docker_commands_ready === true && res.docker_upgrade_target_version) {
          setFeedback({
            tone: "ok",
            text: `已为目标版本 ${res.docker_upgrade_target_version} 生成离线安全升级命令（未联网检查更新）。`,
          });
        } else {
          setFeedback({
            tone: res.docker_commands_blocked_reason ? "warn" : "info",
            text:
              res.docker_commands_blocked_reason ||
              res.message ||
              "当前为仅离线升级模式，未联网检查更新，也不代表当前已是最新版本。",
          });
        }
      } else if (res.has_update && res.latest) {
        if (res.latest.download_ready === false) {
          setFeedback({
            tone: "warn",
            text: `发现新版本 ${res.latest.version}，但当前暂无法取得或校验下载资产，请查看阻断原因或改用离线升级。`,
          });
        } else {
          setFeedback({
            tone: "ok",
            text: `发现新版本 ${res.latest.version}，建议先运行「下载并验包预检（不切换）」确认包完整性。`,
          });
        }
      } else if (res.message) {
        setFeedback({ tone: "info", text: res.message });
      } else {
        setFeedback({ tone: "ok", text: `当前版本 ${res.current_version} 已是最新。` });
      }
    } catch (err) {
      const msg = formatApiErrorText(err, "检查更新失败。");
      setCheckResult(null);
      setCheckError(msg);
      setFeedback({ tone: "danger", text: msg });
    } finally {
      setChecking(false);
    }
  };

  const handlePreflight = async () => {
    if (!canEdit) return;
    setPreflighting(true);
    setFeedback(null);
    try {
      const res = await staffFetch<PreflightResponse>("/api/v1/staff/system/upgrade/preflight", {
        method: "POST",
        body: JSON.stringify({ mode: "env" }),
      });
      setPreflightResult(res);
      setFeedback({
        tone: res.ok ? "ok" : "warn",
        text: res.ok ? "升级前体检全部通过。" : "部分体检项未通过，请先排查异常项后再执行升级。",
      });
    } catch (err) {
      setFeedback({ tone: "danger", text: formatApiErrorText(err, "执行体检失败，请稍后重试。") });
    } finally {
      setPreflighting(false);
    }
  };

  const handleVerifyPackagePreflight = async () => {
    const targetVersion = checkResult?.latest?.version?.trim();
    if (!canEdit || !targetVersion) return;
    setVerifyingPackage(true);
    setFeedback(null);
    try {
      const res = await staffFetch<PreflightResponse>("/api/v1/staff/system/upgrade/preflight", {
        method: "POST",
        body: JSON.stringify({
          mode: "verify_package",
          target_version: targetVersion,
        }),
      });
      setVerifyPackageResult(res);
      if (res.ok) {
        setFeedback({
          tone: "ok",
          text: `目标版本 ${res.verified_version || targetVersion} 已完成下载并验包预检（未切换线上程序）。`,
        });
      } else {
        const detail = res.error_code
          ? `[${res.error_code}] ${res.error || "验包预检未通过"}`
          : res.error || "验包预检未通过，请查看分步校验详情。";
        setFeedback({ tone: "danger", text: detail });
      }
    } catch (err) {
      setVerifyPackageResult(null);
      setFeedback({ tone: "danger", text: formatApiErrorText(err, "下载并验包预检失败，请稍后重试。") });
    } finally {
      setVerifyingPackage(false);
    }
  };

  const handleUploadPackage = async (e: FormEvent) => {
    e.preventDefault();
    if (!canEdit) return;
    if (!selectedFile) {
      setFeedback({ tone: "warn", text: "请先选择 .tar.gz 离线升级包文件。" });
      return;
    }
    setUploading(true);
    setFeedback(null);
    try {
      const fd = new FormData();
      fd.append("file", selectedFile);
      if (expectedSha.trim()) fd.append("sha256", expectedSha.trim());

      const res = await staffFetch<UploadedPackage>("/api/v1/staff/system/upgrade/upload", {
        method: "POST",
        body: fd,
      });
      setUploadedPkg(res);
      setFeedback({ tone: "ok", text: `升级包 ${res.version} 校验通过，可进行流程模拟或真实升级。` });
    } catch (err) {
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "上传校验升级包失败。" });
    } finally {
      setUploading(false);
    }
  };

  const handleExecute = async (payload: {
    source: "online" | "upload";
    package_id?: string;
    package_sha256?: string;
    to_version?: string;
    to_schema?: number;
    dry_run: boolean;
  }) => {
    if (!canEdit) return;
    setExecuting(true);
    setFeedback(null);
    try {
      const res = await staffFetch<{ run_id: string; dry_run: boolean }>("/api/v1/staff/system/upgrade/execute", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      setTrackedRunId(res.run_id);
      setPendingUpgradePayload(null);
      setFeedback({
        tone: "info",
        text: res.dry_run
          ? "已启动流程模拟（未验证下载和验包，不会替换程序），可在右侧查看进度。"
          : "已启动真实升级任务（服务端将重新下载并校验升级包），可在右侧查看实时进度。",
      });
      await overviewQuery.refetch();
    } catch (err) {
      setPendingUpgradePayload(null);
      setFeedback({ tone: "danger", text: formatApiErrorText(err, "启动升级任务失败。") });
    } finally {
      setExecuting(false);
    }
  };

  const handleConfirmRollback = async () => {
    if (!rollbackTarget || !canEdit || !liveRollbackGate.allowed) return;
    setRollingBack(true);
    setFeedback(null);
    try {
      const res = await staffFetch<{ run_id: string }>("/api/v1/staff/system/upgrade/rollback", {
        method: "POST",
        body: JSON.stringify({ run_id: rollbackTarget.run_id }),
      });
      setTrackedRunId(res.run_id);
      setRollbackTarget(null);
      setFeedback({ tone: "warn", text: `已发起回滚至 ${rollbackTarget.from_version}，请在右侧查看进度。` });
      await overviewQuery.refetch();
    } catch (err) {
      setRollbackTarget(null);
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "发起回滚失败。" });
    } finally {
      setRollingBack(false);
    }
  };

  const data = overviewQuery.data;
  const deployMode = (data?.deploy_mode || getRuntimeConfig().deployMode || "native").toLowerCase();
  const isDockerMode = deployMode === "docker";
  const defaultGithubRepo = data?.default_github_repo?.trim() || DEFAULT_GITHUB_REPO;
  const schemaMatched = data ? data.db_schema_applied >= data.db_schema_expected : true;
  const activeRunView = runQuery.data ?? data?.active_run ?? data?.recent_runs?.[0] ?? null;
  const activeIsRunning = activeRunView ? ACTIVE_STATES.has(activeRunView.state) : false;

  const dockerCommandsView = resolveDockerUpgradeCommandsView({
    sourceMode,
    currentVersion: data?.version,
    offlineTargetVersion,
    checkResult,
  });
  const dockerModeMeta = DOCKER_UPGRADE_MODE_META[dockerCommandsView.mode];
  const currentDockerCmd =
    dockerCommandsView.ready && dockerCommandsView.commands
      ? dockerCommandsView.commands[dockerTab]
      : "";
  const offlineTargetCheck =
    sourceMode === "offline"
      ? validateTargetUpgradeVersion(offlineTargetVersion, data?.version)
      : null;
  const isNativeSshOnly = !isDockerMode && data?.live_exec_ready === false;
  const latestNotes = (checkResult?.latest?.notes || checkResult?.latest?.changelog_md || "").trim();
  const latestReleaseUrl = checkResult?.latest?.release_url || checkResult?.release_url || "";
  const hasSafeReleaseUrl = isSafeExternalUrl(latestReleaseUrl);
  const latestSchemaBadge = formatSchemaBadge(
    checkResult?.latest?.target_schema_version,
    checkResult?.latest?.schema_status,
  );
  const latestShaValid = isValidSha256Hex(checkResult?.latest?.sha256);
  const checkSkipped = Boolean(checkResult?.check_skipped || checkResult?.source === "offline");
  const liveOnlineGate = canStartLiveOnlineUpgrade({
    helperConfigured: Boolean(data?.helper_configured),
    upgradeAllowLiveExec: data?.upgrade_allow_live_exec,
    liveExecReady: data?.live_exec_ready,
    liveExecBlockedReason: data?.live_exec_blocked_reason,
    isDockerMode,
    hasUpdate: Boolean(checkResult?.has_update),
    hasTargetManifest: Boolean(checkResult?.latest),
    downloadReady: checkResult?.latest?.download_ready,
    sha256: checkResult?.latest?.sha256,
  });
  const liveUploadGate = canStartLiveUploadUpgrade({
    helperConfigured: Boolean(data?.helper_configured),
    upgradeAllowLiveExec: data?.upgrade_allow_live_exec,
    liveExecReady: data?.live_exec_ready,
    liveExecBlockedReason: data?.live_exec_blocked_reason,
    isDockerMode,
    hasUploadedPackage: Boolean(uploadedPkg),
    sha256: uploadedPkg?.sha256,
  });
  const liveRollbackGate = canStartLiveRollback({
    isDockerMode,
    helperConfigured: Boolean(data?.helper_configured),
    upgradeAllowLiveExec: data?.upgrade_allow_live_exec,
    liveExecReady: data?.live_exec_ready,
    liveExecBlockedReason: data?.live_exec_blocked_reason,
  });
  const nativeSshTargetHint =
    checkResult?.latest?.version?.trim() ||
    uploadedPkg?.version?.trim() ||
    offlineTargetCheck?.normalized ||
    "<目标版本>";
  const uploadedSchemaBadge = formatSchemaBadge(uploadedPkg?.target_schema_version, "verified");
  const savedSourceMode = normalizeSourceMode(
    data?.upgrade_config.source_mode,
    data?.upgrade_config.feed_url,
  );
  const savedSourceLabel =
    SOURCE_MODE_OPTIONS.find((item) => item.value === savedSourceMode)?.shortLabel ?? savedSourceMode;

  const handleCopyDockerCommand = async () => {
    if (!dockerCommandsView.ready || !currentDockerCmd) return;
    const ok = await writeClipboard(currentDockerCmd);
    if (!ok) {
      toast.show({
        tone: "danger",
        title: "复制失败",
        message: "请手动选中命令文本复制。",
      });
      return;
    }
    setCopiedDockerTab(dockerTab);
    toast.show({
      tone: "ok",
      title: "升级命令已复制",
      message: "请在对应终端中核对部署路径后执行。",
    });
    window.setTimeout(() => setCopiedDockerTab((prev) => (prev === dockerTab ? null : prev)), 2000);
  };

  return (
    <SettingsLayout
      title="系统升级"
      subtitle="检查版本更新、运行体检与管理回滚"
    >
      {isDockerMode ? (
        <Alert tone="warn" title="当前为容器部署模式（Docker）">
          容器环境已禁用宿主机升级执行与原地回滚。请按下方受控命令完成版本校验、备份与升级（私有或离线源请先上传固定版本资产至 /opt/linketic-docker）；本页仍可查看版本、检查更新与运行体检。
        </Alert>
      ) : null}
      {!canEdit ? (
        <MetaNote badge="只读模式">当前角色仅可查看，检查更新、体检、上传升级包与执行升级需超级管理员权限。</MetaNote>
      ) : null}
      {feedback ? <Alert tone={feedback.tone}>{feedback.text}</Alert> : null}

      {overviewQuery.isError ? (
        <div className="py-10">
          <EmptyState
            kind={overviewQuery.error instanceof StaffApiError && overviewQuery.error.status === 403 ? "forbidden" : "error"}
            title={overviewQuery.error instanceof StaffApiError && overviewQuery.error.status === 403 ? "当前角色无权查看系统升级信息" : "加载升级信息失败"}
            description={overviewQuery.error instanceof Error ? overviewQuery.error.message : "请重试。"}
          />
        </div>
      ) : overviewQuery.isLoading || !data ? (
        <div className="space-y-5" role="status" aria-label="正在加载系统升级信息">
          <span className="sr-only">正在加载…</span>
          <KpiStripSkeleton cols={5} />
          <div className="adm-split-7-5 adm-section-divider" aria-hidden="true">
            <section className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Skeleton width={196} height={32} radius={8} />
                <Skeleton width={88} height={32} radius={8} />
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                {[0, 1, 2, 3].map((idx) => (
                  <div key={idx} className="lk-form-skeleton-field">
                    <Skeleton width={idx % 2 === 0 ? 88 : 108} height={12} radius={4} />
                    <Skeleton width="100%" height={40} radius={8} />
                  </div>
                ))}
              </div>
              <div className="lk-form-skeleton-field">
                <Skeleton width={116} height={12} radius={4} />
                <Skeleton width="100%" height={40} radius={8} />
              </div>
              <div className="flex items-center gap-2.5 border-t border-[var(--line)] pt-4">
                <Skeleton width={112} height={36} radius={8} />
                <Skeleton width={92} height={36} radius={8} />
              </div>
            </section>
            <aside className="adm-detail-pane space-y-5">
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <Skeleton width={104} height={14} radius={5} />
                  <Skeleton width={56} height={20} radius={999} />
                </div>
                {[0, 1, 2].map((idx) => (
                  <div key={idx} className="lk-ps-history-row">
                    <div className="lk-skeleton-stack" style={{ gap: 6 }}>
                      <Skeleton width={idx % 2 === 0 ? "72%" : "60%"} height={13} radius={4} />
                      <Skeleton width="48%" height={11} radius={4} />
                    </div>
                    <Skeleton width={52} height={20} radius={999} />
                  </div>
                ))}
              </div>
              <div className="border-t border-[var(--line)] pt-4 space-y-3">
                <Skeleton width={124} height={14} radius={5} />
                {[0, 1].map((idx) => (
                  <div key={idx} className="lk-ps-history-row">
                    <div className="lk-skeleton-stack" style={{ gap: 6 }}>
                      <Skeleton width="66%" height={13} radius={4} />
                      <Skeleton width="44%" height={11} radius={4} />
                    </div>
                    <Skeleton width={68} height={26} radius={6} />
                  </div>
                ))}
              </div>
            </aside>
          </div>
        </div>
      ) : (
        <div className="space-y-5">
          {/* 顶部版本健康栏（与 KpiStripSkeleton cols={5} 1:1 对齐） */}
          <section className="lk-kpi-strip" data-cols="5" aria-label="系统版本与健康摘要">
            <div className="lk-kpi-cell space-y-1">
              <div className="text-xs text-[var(--muted)]">当前运行版本</div>
              <div className="lk-mono text-base font-semibold text-[var(--fg)]">{data.version}</div>
              <div className="lk-mono truncate text-xs text-[var(--muted)]">
                Commit {data.commit || "local"}{data.build_time ? ` · ${data.build_time}` : ""}
              </div>
            </div>
            <div className="lk-kpi-cell space-y-1">
              <div className="text-xs text-[var(--muted)]">运行平台</div>
              <div className="lk-mono text-sm font-semibold text-[var(--fg)]">{data.os} / {data.arch}</div>
              <div className="text-xs text-[var(--muted)]">通道：{data.upgrade_config.channel === "beta" ? "测试版" : "稳定版"}</div>
            </div>
            <div className="lk-kpi-cell space-y-1">
              <div className="text-xs text-[var(--muted)]">数据库 Schema</div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="lk-tabular lk-mono text-sm font-semibold text-[var(--fg)]">
                  v{data.db_schema_applied} / v{data.db_schema_expected}
                </span>
                <StatusBadge
                  tone={schemaMatched ? "ok" : "warn"}
                  label={schemaMatched ? "已同步" : "待迁移"}
                />
              </div>
              <div className="text-xs text-[var(--muted)]">增量迁移版本核对</div>
            </div>
            <div className="lk-kpi-cell space-y-1">
              <div className="text-xs text-[var(--muted)]">升级目录剩余空间</div>
              {data.disk_free_bytes < 0 || data.disk_free_status === "unknown" ? (
                <div className="flex flex-wrap items-center gap-2">
                  <StatusBadge tone="neutral" label="未知（待预检）" />
                </div>
              ) : (
                <div className="lk-tabular text-sm font-semibold text-[var(--fg)]">
                  {data.disk_free_bytes > 0 ? formatBytes(data.disk_free_bytes) : "跨平台跳过"}
                </div>
              )}
              <div className="text-xs text-[var(--muted)]">要求至少保留 512 MB</div>
            </div>
            <div className="lk-kpi-cell space-y-1">
              <div className="text-xs text-[var(--muted)]">原子升级助手</div>
              <StatusBadge
                tone={
                  isDockerMode
                    ? "warn"
                    : data.live_exec_ready === false
                      ? "warn"
                      : data.helper_configured && data.upgrade_allow_live_exec !== false
                        ? "ok"
                        : "warn"
                }
                label={
                  isDockerMode
                    ? "容器部署（已禁用）"
                    : data.live_exec_ready === false
                      ? "仅站长 SSH 命令行"
                      : !data.helper_configured
                        ? "未配置（仅模拟）"
                        : data.upgrade_allow_live_exec === false
                          ? "已就绪（实升已关）"
                          : "已就绪"
                }
              />
              <div className="text-xs text-[var(--muted)]">
                {isDockerMode
                  ? "请改用宝塔 / 1Panel / Docker Compose"
                  : data.live_exec_ready === false
                    ? "请通过 SSH 执行 linketicctl 升级/回滚"
                    : !data.helper_configured
                      ? "仅支持体检、验包与流程模拟"
                      : data.upgrade_allow_live_exec === false
                        ? "需开启 UPGRADE_ALLOW_LIVE_EXEC"
                        : "支持验包、真实替换与回滚"}
              </div>
            </div>
          </section>

          <div className="adm-split-7-5 adm-section-divider">
            {/* 左栏：在线检查更新 & 手动上传离线包（开放式水平分节，拆除冗余外盒） */}
            <section className="min-w-0">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--line)] pb-4">
                <div className="lk-segmented lk-segmented-sm" role="tablist" aria-label="升级方式">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "online"}
                    className="lk-segmented-item"
                    onClick={() => setTab("online")}
                  >
                    在线检查更新
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "upload"}
                    className="lk-segmented-item"
                    onClick={() => setTab("upload")}
                  >
                    手动上传升级包
                  </button>
                </div>
                {!isDockerMode && !data.helper_configured ? (
                  <StatusBadge tone="warn" label="仅模拟与验包可用" dot={false} />
                ) : null}
              </div>

              {tab === "online" ? (
                <div className="divide-y divide-[var(--line)]">
                  <form className="space-y-4 py-5" onSubmit={handleSaveConfig} noValidate>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h2 className="text-sm font-semibold text-[var(--fg)]">发布源配置</h2>
                      <StatusBadge tone="neutral" label={`当前已保存：${savedSourceLabel}`} dot={false} />
                    </div>
                    <Field label="升级源模式">
                      {(props) => (
                        <Select
                          {...props}
                          disabled={!canEdit}
                          value={sourceMode}
                          onChange={(e) => {
                            const next = normalizeSourceMode(e.target.value, "");
                            setSourceMode(next);
                            clearTransientCheckState();
                          }}
                        >
                          {SOURCE_MODE_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </Select>
                      )}
                    </Field>
                    <div className="grid gap-4 sm:grid-cols-2">
                      <Field label="升级通道">
                        {(props) => (
                          <Select
                            {...props}
                            disabled={!canEdit}
                            value={channel}
                            onChange={(e) => setChannel(e.target.value === "beta" ? "beta" : "stable")}
                          >
                            <option value="stable">稳定版（推荐生产使用）</option>
                            <option value="beta">测试版（尝鲜验证）</option>
                          </Select>
                        )}
                      </Field>
                      <Field label="保留备份份数（1–20）">
                        {(props) => (
                          <TextInput
                            {...props}
                            type="number"
                            min="1"
                            max="20"
                            disabled={!canEdit}
                            value={keepBackups}
                            onChange={(e) => setKeepBackups(e.target.value)}
                          />
                        )}
                      </Field>
                    </div>

                    {sourceMode === "github_public" || sourceMode === "github_private" ? (
                      <div className="space-y-4 border-t border-[var(--line)] pt-4">
                        <Field
                          label="GitHub 仓库（owner/repo）"
                          help={`默认官方仓库 ${defaultGithubRepo}。服务端仅通过受控 HTTPS API 查询发行版与资产。`}
                        >
                          {(props) => (
                            <TextInput
                              {...props}
                              disabled={!canEdit}
                              value={githubRepo}
                              onChange={(e) => {
                                setGithubRepo(e.target.value);
                                clearTransientCheckState();
                              }}
                              placeholder={defaultGithubRepo}
                            />
                          )}
                        </Field>
                        <Field
                          label="GitHub 只读令牌（Contents: Read）"
                          help={
                            data.upgrade_config.has_github_token
                              ? "已加密保存（仅限服务端查询与下载，绝不会下发到浏览器响应、可复制命令或日志），留空保留原值。"
                              : sourceMode === "github_private"
                                ? "私有仓库必填：请使用仅授权 Contents: Read 的细粒度只读令牌。仅限服务端查询与下载，绝不会下发到浏览器响应、可复制命令或日志。"
                                : "公开仓库可选（用于提高 API 限流额度）。仅限服务端查询与下载，绝不会下发到浏览器响应、可复制命令或日志。"
                          }
                        >
                          {(props) => (
                            <PasswordInput
                              {...props}
                              disabled={!canEdit || clearGithubToken}
                              autoComplete="new-password"
                              value={githubToken}
                              onChange={(e) => setGithubToken(e.target.value)}
                              placeholder={
                                data.upgrade_config.has_github_token
                                  ? "已配置，留空保留原值"
                                  : sourceMode === "github_private"
                                    ? "请输入只读令牌（不回显）"
                                    : "留空表示匿名访问公开源"
                              }
                            />
                          )}
                        </Field>
                        {canEdit && data.upgrade_config.has_github_token ? (
                          <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--muted)]">
                            <input
                              type="checkbox"
                              checked={clearGithubToken}
                              onChange={(e) => {
                                setClearGithubToken(e.target.checked);
                                if (e.target.checked) setGithubToken("");
                              }}
                              className="h-3.5 w-3.5 accent-[var(--danger)]"
                            />
                            <span>清除已保存的 GitHub 只读令牌</span>
                          </label>
                        ) : null}
                      </div>
                    ) : null}

                    {sourceMode === "custom_feed" ? (
                      <div className="space-y-4 border-t border-[var(--line)] pt-4">
                        <Field
                          label="HTTPS 发布源地址（Feed URL）"
                          help="仅允许公网 HTTPS 清单地址。服务端严格拦截 HTTP 与内网/环回/元数据地址（防 SSRF）。"
                        >
                          {(props) => (
                            <TextInput
                              {...props}
                              disabled={!canEdit}
                              value={feedUrl}
                              onChange={(e) => {
                                setFeedUrl(e.target.value);
                                clearTransientCheckState();
                              }}
                              placeholder="https://updates.example.com/linketic/feed.json"
                            />
                          )}
                        </Field>
                        <Field
                          label="自定义发布源访问令牌（Bearer Token）"
                          help={
                            data.upgrade_config.has_feed_token
                              ? "已加密保存（与 GitHub 令牌彻底分离，绝不会下发到浏览器响应、可复制命令或日志），留空保留原值。"
                              : "私有自定义源可选配置（与 GitHub 令牌彻底分离）。仅限服务端请求同主机时附加。"
                          }
                        >
                          {(props) => (
                            <PasswordInput
                              {...props}
                              disabled={!canEdit || clearFeedToken}
                              autoComplete="new-password"
                              value={feedToken}
                              onChange={(e) => setFeedToken(e.target.value)}
                              placeholder={
                                data.upgrade_config.has_feed_token ? "已配置，留空保留原值" : "留空表示公开自定义源"
                              }
                            />
                          )}
                        </Field>
                        {canEdit && data.upgrade_config.has_feed_token ? (
                          <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--muted)]">
                            <input
                              type="checkbox"
                              checked={clearFeedToken}
                              onChange={(e) => {
                                setClearFeedToken(e.target.checked);
                                if (e.target.checked) setFeedToken("");
                              }}
                              className="h-3.5 w-3.5 accent-[var(--danger)]"
                            />
                            <span>清除已保存的自定义发布源访问令牌</span>
                          </label>
                        ) : null}
                      </div>
                    ) : null}

                    {sourceMode === "offline" ? (
                      <div className="space-y-3 border-t border-[var(--line)] pt-4">
                        <Alert tone="info" title="仅离线升级模式（不联网）">
                          系统不会联网检查或下载更新，也不代表当前已是最新版本。
                          {isDockerMode
                            ? "请手动下载固定正式版本资产（docker-bundle、docker-images-amd64、SHA256SUMS）上传至 /opt/linketic-docker 后，先明确填写下方目标升级版本号。"
                            : "请切换至「手动上传升级包」标签页上传离线 .tar.gz 升级包与预期 SHA-256，或填写目标版本号后按站长 SSH 命令执行升级。"}
                        </Alert>
                        <Field
                          label="目标升级版本号（如 1.5.6）"
                          help={`须为严格 SemVer 且高于当前运行版本（当前 ${data.version}）；严禁回退当前版本，降级请走独立回滚流程（docker-ctl.sh rollback <旧镜像标签> 或原生 linketicctl rollback <BACKUP_DIR>）。`}
                        >
                          {(props) => (
                            <TextInput
                              {...props}
                              disabled={!canEdit}
                              value={offlineTargetVersion}
                              onChange={(e) => {
                                setOfflineTargetVersion(e.target.value);
                                setCopiedDockerTab(null);
                              }}
                              placeholder="例如 1.5.6"
                            />
                          )}
                        </Field>
                        {offlineTargetVersion.trim() !== "" &&
                        offlineTargetCheck &&
                        !offlineTargetCheck.ok ? (
                          <Alert tone="warn">{offlineTargetCheck.reason}</Alert>
                        ) : null}
                      </div>
                    ) : null}

                    <div className="divide-y divide-[var(--line)] border-t border-[var(--line)] pt-2">
                      <label className="adm-toggle-row cursor-pointer">
                        <div>
                          <div className="text-sm font-medium text-[var(--fg)]">自动检查新版本</div>
                          <div className="text-xs text-[var(--muted)]">
                            {sourceMode === "offline"
                              ? "离线模式下已禁用自动联网检查。"
                              : "仅检查并提示，不自动重启服务。"}
                          </div>
                        </div>
                        <input
                          type="checkbox"
                          disabled={!canEdit || sourceMode === "offline"}
                          checked={sourceMode === "offline" ? false : autoCheck}
                          onChange={(e) => setAutoCheck(e.target.checked)}
                          className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]"
                        />
                      </label>
                      <label className="adm-toggle-row cursor-pointer">
                        <div>
                          <div className="text-sm font-medium text-[var(--fg)]">包含预发布版本</div>
                          <div className="text-xs text-[var(--muted)]">允许检测 rc/beta 标签的发布清单。</div>
                        </div>
                        <input
                          type="checkbox"
                          disabled={!canEdit}
                          checked={allowPrerelease}
                          onChange={(e) => setAllowPrerelease(e.target.checked)}
                          className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]"
                        />
                      </label>
                    </div>

                    <div className="flex flex-wrap items-center gap-3 pt-1">
                      {canEdit ? (
                        <>
                          <Button type="submit" variant="primary" pending={savingConfig} loadingLabel="保存中…">
                            保存升级配置
                          </Button>
                          <Button
                            type="button"
                            variant="secondary"
                            pending={checking}
                            loadingLabel="检查中…"
                            onClick={() => void handleCheckUpdate()}
                          >
                            立即检查更新
                          </Button>
                        </>
                      ) : null}
                    </div>
                  </form>

                  <div className="space-y-4 py-5">
                    <div className="flex items-center justify-between gap-2">
                      <h2 className="text-sm font-semibold text-[var(--fg)]">版本检测与验包执行</h2>
                      {checkResult ? (
                        <span className="lk-tabular text-xs text-[var(--muted)]">
                          检测于 {formatTime(checkResult.checked_at)}
                        </span>
                      ) : null}
                    </div>

                    {checkError ? (
                      <Alert tone="danger" title="检查更新失败（不代表当前已是最新）">
                        {checkError}
                      </Alert>
                    ) : checkResult && checkSkipped ? (
                      <Alert tone="info" title="未联网检查更新（不代表当前已是最新）">
                        {checkResult.message ||
                          "当前为离线升级模式，未联网检查更新，也不代表当前已是最新版本；请登录 GitHub 下载固定正式版本资产后按离线步骤校验并升级。"}
                      </Alert>
                    ) : checkResult?.latest ? (
                      <div className="space-y-3 border-t border-[var(--line)] pt-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="lk-mono text-sm font-semibold text-[var(--fg)]">
                              最新版本：{checkResult.latest.version}
                            </span>
                            <StatusBadge
                              tone={checkResult.has_update ? "brand" : "ok"}
                              label={checkResult.has_update ? "发现新版本" : "已是最新"}
                              dot={false}
                            />
                            <StatusBadge
                              tone="neutral"
                              label={formatCheckSourceLabel(checkResult)}
                              dot={false}
                            />
                          </div>
                          {hasSafeReleaseUrl ? (
                            <a
                              href={latestReleaseUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 text-xs font-medium text-[var(--brand)] no-underline hover:underline"
                            >
                              <Icon name="external" size={12} />
                              <span>查看发行说明</span>
                            </a>
                          ) : null}
                        </div>

                        <dl className="grid gap-x-6 gap-y-2 border-y border-[var(--line)] py-3 text-xs sm:grid-cols-2">
                          <div className="flex items-center justify-between gap-2">
                            <dt className="text-[var(--muted)]">发现版本（当前 / 最新）</dt>
                            <dd className="lk-mono font-medium text-[var(--fg)]">
                              {checkResult.current_version || data.version} → {checkResult.latest.version}
                            </dd>
                          </div>
                          <div className="flex items-center justify-between gap-2">
                            <dt className="text-[var(--muted)]">目标 Schema</dt>
                            <dd className="flex items-center gap-1.5">
                              <StatusBadge
                                tone={latestSchemaBadge.verified ? "ok" : "warn"}
                                label={latestSchemaBadge.label}
                                dot={false}
                              />
                            </dd>
                          </div>
                          <div className="flex items-center justify-between gap-2">
                            <dt className="text-[var(--muted)]">资产文件与平台</dt>
                            <dd className="lk-mono truncate text-right text-[var(--fg)]" title={checkResult.latest.asset_name || undefined}>
                              {checkResult.latest.asset_name || "待定位资产"}
                              {checkResult.latest.arch ? ` · ${checkResult.latest.arch}` : ""}
                            </dd>
                          </div>
                          <div className="flex items-center justify-between gap-2">
                            <dt className="text-[var(--muted)]">可下载与校验状态</dt>
                            <dd>
                              <StatusBadge
                                tone={
                                  checkResult.latest.download_ready === true
                                    ? "ok"
                                    : checkResult.latest.download_ready === false
                                      ? "danger"
                                      : "warn"
                                }
                                label={
                                  checkResult.latest.download_ready === true
                                    ? "可取得并校验"
                                    : checkResult.latest.download_ready === false
                                      ? "暂不可下载"
                                      : "待校验"
                                }
                                dot={false}
                              />
                            </dd>
                          </div>
                          <div className="flex items-center justify-between gap-2 sm:col-span-2">
                            <dt className="shrink-0 text-[var(--muted)]">SHA-256 摘要</dt>
                            <dd className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
                              {latestShaValid && checkResult.latest.sha256 ? (
                                <>
                                  <span
                                    className="lk-mono font-medium text-[var(--fg)]"
                                    title={checkResult.latest.sha256}
                                  >
                                    {checkResult.latest.sha256.slice(0, 16)}…
                                  </span>
                                  <StatusBadge
                                    tone="ok"
                                    label={`来源：${checkResult.latest.sha256_verified_from || "SHA256SUMS"}`}
                                    dot={false}
                                  />
                                </>
                              ) : (
                                <span className="font-medium text-[var(--warn)]">尚未取得可信摘要</span>
                              )}
                            </dd>
                          </div>
                          {checkResult.latest.published_at || checkResult.latest.released_at ? (
                            <div className="flex items-center justify-between gap-2 sm:col-span-2">
                              <dt className="text-[var(--muted)]">发布时间</dt>
                              <dd className="lk-tabular text-[var(--fg)]">
                                {formatTime(checkResult.latest.published_at || checkResult.latest.released_at)}
                              </dd>
                            </div>
                          ) : null}
                        </dl>

                        {checkResult.latest.download_ready === false ? (
                          <Alert tone="warn" title="已发现版本，但当前暂无法取得或校验升级包">
                            {checkResult.latest.download_blocked_reason ||
                              "未能取得可信资产或 SHA256SUMS 校验摘要。请检查源配置与只读令牌，或改用手动上传离线包 / Docker 离线升级。"}
                          </Alert>
                        ) : null}

                        {latestNotes ? (
                          <div className="max-h-48 overflow-y-auto rounded-[8px] border border-[var(--line)] bg-[var(--surface-subtle)] p-3.5 text-xs leading-relaxed whitespace-pre-wrap text-[var(--fg)]">
                            {latestNotes}
                          </div>
                        ) : (
                          <p className="text-xs text-[var(--muted)]">该版本未附带更新摘要，可点击右上角查看完整发行说明。</p>
                        )}
                      </div>
                    ) : checkResult ? (
                      <div className="space-y-2 border-t border-[var(--line)] pt-3">
                        <div className="flex flex-wrap items-center gap-2">
                          <StatusBadge tone="ok" label="已是最新" dot={false} />
                          <StatusBadge tone="neutral" label={formatCheckSourceLabel(checkResult)} dot={false} />
                        </div>
                        <p className="text-xs text-[var(--muted)]">
                          {checkResult.message || `当前版本 ${checkResult.current_version || data.version} 已是最新。`}
                        </p>
                      </div>
                    ) : (
                      <p className="text-xs leading-relaxed text-[var(--muted)]">
                        点击「立即检查更新」后，系统会分别展示「发现版本」「资产与可信 SHA-256」和「目标 Schema（未验包时显示待验包确认）」。
                      </p>
                    )}

                    {isDockerMode ? (
                      <div className="space-y-3 border-t border-[var(--line)] pt-4">
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="space-y-0.5">
                            <h3 className="text-sm font-semibold text-[var(--fg)]">
                              Docker 保留数据升级命令
                            </h3>
                            <p className="text-xs leading-relaxed text-[var(--muted)]">
                              {dockerModeMeta.description}
                            </p>
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <StatusBadge tone={dockerModeMeta.tone} label={dockerModeMeta.label} dot={false} />
                            <StatusBadge
                              tone={dockerCommandsView.ready ? "ok" : "warn"}
                              label={dockerCommandsView.sourceLabel}
                              dot={false}
                            />
                            {dockerCommandsView.ready && dockerCommandsView.targetVersion ? (
                              <StatusBadge
                                tone="neutral"
                                label={`目标 v${dockerCommandsView.targetVersion}`}
                                dot={false}
                              />
                            ) : null}
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="lk-segmented lk-segmented-sm" role="tablist" aria-label="Docker 部署方式">
                            {DOCKER_TAB_LABELS.map((item) => (
                              <button
                                key={item.key}
                                type="button"
                                role="tab"
                                aria-selected={dockerTab === item.key}
                                className="lk-segmented-item"
                                onClick={() => setDockerTab(item.key)}
                              >
                                {item.label}
                              </button>
                            ))}
                          </div>
                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            disabled={!dockerCommandsView.ready || !currentDockerCmd}
                            onClick={() => void handleCopyDockerCommand()}
                          >
                            {copiedDockerTab === dockerTab ? "已复制命令" : "一键复制命令"}
                          </Button>
                        </div>

                        {dockerCommandsView.ready && currentDockerCmd ? (
                          <>
                            <div className="adm-code-scroll-wrap">
                              <pre className="lk-mono max-h-64 overflow-x-auto overflow-y-auto rounded-[8px] border border-[var(--line)] bg-[var(--surface-subtle)] p-3.5 pr-8 text-xs leading-relaxed text-[var(--fg)]">
                                {currentDockerCmd}
                              </pre>
                            </div>
                            <p className="text-[11.5px] text-[var(--muted)]">
                              {DOCKER_TAB_LABELS.find((t) => t.key === dockerTab)?.hint}。默认部署目录：
                              <code className="lk-mono">{DOCKER_DEPLOY_DIRS[dockerTab]}</code>
                              （命令先验证双包摘要，再隔离备份提取新版 docker-ctl.sh，绝不含令牌或忽略缺失校验项）。
                            </p>
                          </>
                        ) : (
                          <Alert tone="warn" title="尚未生成可复制的 Docker 升级命令">
                            {dockerCommandsView.blockedReason}
                          </Alert>
                        )}
                      </div>
                    ) : canEdit ? (
                      <div className="space-y-3 border-t border-[var(--line)] pt-4">
                        <div className="flex flex-wrap items-center gap-3">
                          <Button
                            type="button"
                            variant="secondary"
                            pending={verifyingPackage}
                            disabled={activeIsRunning || !checkResult?.latest?.version || checkSkipped}
                            loadingLabel="验包中…"
                            onClick={() => void handleVerifyPackagePreflight()}
                          >
                            下载并验包预检（不切换）
                          </Button>
                          <Button
                            type="button"
                            variant="secondary"
                            pending={executing}
                            disabled={activeIsRunning}
                            loadingLabel="启动中…"
                            onClick={() =>
                              void handleExecute({
                                source: "online",
                                to_version: checkResult?.latest?.version || `${data.version}-dryrun`,
                                dry_run: true,
                              })
                            }
                          >
                            流程模拟（Dry-run）
                          </Button>
                          <Button
                            type="button"
                            variant="primary"
                            pending={executing}
                            disabled={activeIsRunning || !liveOnlineGate.allowed}
                            loadingLabel="启动中…"
                            onClick={() => {
                              if (!checkResult?.latest?.version || !liveOnlineGate.allowed) return;
                              setPendingUpgradePayload({
                                source: "online",
                                to_version: checkResult.latest.version,
                                dry_run: false,
                              });
                            }}
                          >
                            开始真实升级
                          </Button>
                        </div>

                        <p className="text-xs leading-relaxed text-[var(--muted)]">
                          「流程模拟（Dry-run）」<strong>仅模拟流程，未验证下载和验包，不会替换程序</strong>。
                          「开始真实升级」仅提交目标版本号，由服务端重新解析、下载并校验资产后原子切换。
                        </p>

                        {!liveOnlineGate.allowed ? (
                          <div className="space-y-2 rounded-[8px] border border-[var(--line)] bg-[var(--surface-subtle)] p-3 text-xs text-[var(--muted)]">
                            <div className="font-medium text-[var(--fg)]">「开始真实升级」当前已禁用，尚缺少以下条件：</div>
                            <ul className="list-disc space-y-0.5 pl-4">
                              {liveOnlineGate.missingReasons.map((reason) => (
                                <li key={reason}>{reason}</li>
                              ))}
                            </ul>
                            {isNativeSshOnly ? (
                              <div className="border-t border-[var(--line)] pt-2 text-[var(--fg)]">
                                <div className="font-medium">站长 SSH 命令行升级提示（默认 linux/amd64，arm64 主机请替换为 arm64）：</div>
                                <code className="lk-mono mt-1 block break-all rounded bg-[var(--surface)] px-2.5 py-1.5 text-[11.5px]">
                                  {`sudo /opt/linketic/ops/linketicctl upgrade --package /opt/linketic-pkg/linketic-v${nativeSshTargetHint}-linux-amd64.tar.gz --checksum-file /opt/linketic-pkg/SHA256SUMS --expected-version ${nativeSshTargetHint} --expected-arch linux/amd64`}
                                </code>
                              </div>
                            ) : null}
                          </div>
                        ) : null}

                        {verifyPackageResult ? (
                          <div className="space-y-3 rounded-[8px] border border-[var(--line)] bg-[var(--surface-subtle)] p-3.5 text-xs">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="font-semibold text-[var(--fg)]">
                                下载并验包预检结果（未切换线上程序）
                              </span>
                              <StatusBadge
                                tone={verifyPackageResult.ok ? "ok" : "danger"}
                                label={verifyPackageResult.ok ? "验包通过" : "验包失败"}
                              />
                            </div>
                            <dl className="grid gap-x-5 gap-y-1.5 sm:grid-cols-2">
                              <div className="flex justify-between gap-2">
                                <dt className="text-[var(--muted)]">目标 / 实测版本</dt>
                                <dd className="lk-mono text-[var(--fg)]">
                                  {verifyPackageResult.target_version || "—"} / {verifyPackageResult.verified_version || "—"}
                                </dd>
                              </div>
                              <div className="flex justify-between gap-2">
                                <dt className="text-[var(--muted)]">实测架构</dt>
                                <dd className="lk-mono text-[var(--fg)]">{verifyPackageResult.verified_arch || "—"}</dd>
                              </div>
                              <div className="flex justify-between gap-2">
                                <dt className="text-[var(--muted)]">实测 Schema</dt>
                                <dd className="lk-mono text-[var(--fg)]">
                                  {verifyPackageResult.verified_schema_version &&
                                  verifyPackageResult.verified_schema_version > 0
                                    ? `v${verifyPackageResult.verified_schema_version}`
                                    : "未确认"}
                                </dd>
                              </div>
                              <div className="flex justify-between gap-2">
                                <dt className="text-[var(--muted)]">资产文件</dt>
                                <dd className="lk-mono truncate text-right text-[var(--fg)]" title={verifyPackageResult.asset_name || undefined}>
                                  {verifyPackageResult.asset_name || "—"}
                                </dd>
                              </div>
                              {verifyPackageResult.sha256 ? (
                                <div className="flex justify-between gap-2 sm:col-span-2">
                                  <dt className="shrink-0 text-[var(--muted)]">实测 SHA-256</dt>
                                  <dd className="lk-mono break-all text-right text-[var(--fg)]">
                                    {verifyPackageResult.sha256}
                                  </dd>
                                </div>
                              ) : null}
                            </dl>
                            {verifyPackageResult.steps && verifyPackageResult.steps.length > 0 ? (
                              <ol className="divide-y divide-[var(--line)] border-t border-[var(--line)]">
                                {verifyPackageResult.steps.map((st, idx) => {
                                  const badge = verifyStepBadgeMeta(st.status);
                                  return (
                                    <li
                                      key={`${st.step}-${idx}`}
                                      className="flex items-start justify-between gap-3 py-2"
                                    >
                                      <div className="min-w-0 space-y-0.5">
                                        <div className="font-medium text-[var(--fg)]">{formatUpgradeStep(st.step)}</div>
                                        <div className="leading-relaxed text-[var(--muted)]">{st.detail}</div>
                                      </div>
                                      <StatusBadge tone={badge.tone} label={badge.label} />
                                    </li>
                                  );
                                })}
                              </ol>
                            ) : null}
                            {!verifyPackageResult.ok && (verifyPackageResult.error || verifyPackageResult.error_code) ? (
                              <Alert tone="danger">
                                {verifyPackageResult.error_code ? `[${verifyPackageResult.error_code}] ` : ""}
                                {verifyPackageResult.error || "验包预检失败。"}
                              </Alert>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </div>
              ) : (
                <div className="divide-y divide-[var(--line)]">
                  <form className="space-y-4 py-5" onSubmit={handleUploadPackage} noValidate>
                    <h2 className="text-sm font-semibold text-[var(--fg)]">上传离线升级包（.tar.gz）</h2>
                    <p className="text-xs leading-relaxed text-[var(--muted)]">
                      服务端限制最大 300 MB，自动拦截路径穿越（..）与越界符号链接，并强制校验根目录 manifest.json 与可选 SHA-256 摘要。
                    </p>
                    <Field label="选择升级包文件（.tar.gz）" required>
                      {(props) => (
                        <input
                          {...props}
                          type="file"
                          accept=".tar.gz,.tgz,application/gzip"
                          disabled={!canEdit}
                          onChange={(e) => setSelectedFile(e.target.files?.[0] ?? null)}
                          className="lk-input py-2"
                        />
                      )}
                    </Field>
                    <Field label="预期 SHA-256 校验值" optional help="留空则仅计算并展示实际哈希；填写后不匹配将立即拒绝并清理。">
                      {(props) => (
                        <TextInput
                          {...props}
                          disabled={!canEdit}
                          value={expectedSha}
                          onChange={(e) => setExpectedSha(e.target.value)}
                          placeholder="例如 e3b0c44298fc1c149afbf4c8996fb924..."
                        />
                      )}
                    </Field>
                    {canEdit ? (
                      <Button type="submit" variant="primary" pending={uploading} loadingLabel="上传校验中…">
                        上传并安全校验
                      </Button>
                    ) : null}
                  </form>

                  {uploadedPkg ? (
                    <div className="space-y-4 py-5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h3 className="text-sm font-semibold text-[var(--fg)]">已校验升级包摘要</h3>
                        <StatusBadge tone="ok" label="校验通过" />
                      </div>
                      <dl className="divide-y divide-[var(--line)] text-xs">
                        <div className="flex justify-between gap-3 py-2">
                          <dt className="text-[var(--muted)]">目标版本</dt>
                          <dd className="lk-mono font-semibold text-[var(--fg)]">{uploadedPkg.version}</dd>
                        </div>
                        <div className="flex justify-between gap-3 py-2">
                          <dt className="text-[var(--muted)]">目标 Schema</dt>
                          <dd>
                            <StatusBadge
                              tone={uploadedSchemaBadge.verified ? "ok" : "warn"}
                              label={uploadedSchemaBadge.label}
                              dot={false}
                            />
                          </dd>
                        </div>
                        <div className="flex justify-between gap-3 py-2">
                          <dt className="text-[var(--muted)]">文件大小</dt>
                          <dd className="lk-tabular text-[var(--fg)]">{formatBytes(uploadedPkg.size_bytes)}</dd>
                        </div>
                        <div className="flex justify-between gap-3 py-2">
                          <dt className="shrink-0 text-[var(--muted)]">SHA-256</dt>
                          <dd className="lk-mono break-all text-right text-[var(--fg)]">{uploadedPkg.sha256}</dd>
                        </div>
                      </dl>
                      {uploadedPkg.changelog_md ? (
                        <pre className="max-h-40 overflow-y-auto rounded-[8px] border border-[var(--line)] bg-[var(--surface-subtle)] p-3 font-sans text-xs whitespace-pre-wrap text-[var(--fg)]">
                          {uploadedPkg.changelog_md}
                        </pre>
                      ) : null}
                      {canEdit ? (
                        <div className="space-y-3">
                          <div className="flex flex-wrap items-center gap-3">
                            <Button
                              type="button"
                              variant="secondary"
                              pending={executing}
                              disabled={activeIsRunning}
                              loadingLabel="启动中…"
                              onClick={() =>
                                void handleExecute({
                                  source: "upload",
                                  package_id: uploadedPkg.package_id,
                                  package_sha256: uploadedPkg.sha256,
                                  to_version: uploadedPkg.version,
                                  to_schema: uploadedPkg.target_schema_version,
                                  dry_run: true,
                                })
                              }
                            >
                              流程模拟（Dry-run）
                            </Button>
                            <Button
                              type="button"
                              variant="primary"
                              pending={executing}
                              disabled={activeIsRunning || !liveUploadGate.allowed}
                              loadingLabel="启动中…"
                              onClick={() => {
                                if (!liveUploadGate.allowed) return;
                                setPendingUpgradePayload({
                                  source: "upload",
                                  package_id: uploadedPkg.package_id,
                                  package_sha256: uploadedPkg.sha256,
                                  to_version: uploadedPkg.version,
                                  to_schema: uploadedPkg.target_schema_version,
                                  dry_run: false,
                                });
                              }}
                            >
                              {isDockerMode ? "执行真实升级（容器模式已禁用）" : "执行真实升级"}
                            </Button>
                          </div>
                          {!liveUploadGate.allowed ? (
                            <div className="space-y-2 rounded-[8px] border border-[var(--line)] bg-[var(--surface-subtle)] p-3 text-xs text-[var(--muted)]">
                              <div>真实升级暂不可执行：{liveUploadGate.missingReasons.join("；")}。</div>
                              {isNativeSshOnly ? (
                                <div className="space-y-1">
                                  <div className="text-[11px] text-[var(--muted)]">
                                    以下命令默认 linux/amd64，若服务器为 arm64 请将文件名与 --expected-arch 替换为 arm64。
                                  </div>
                                  <code className="lk-mono block break-all rounded bg-[var(--surface)] px-2.5 py-1.5 text-[11.5px] text-[var(--fg)]">
                                    {`sudo /opt/linketic/ops/linketicctl upgrade --package /opt/linketic-pkg/linketic-v${uploadedPkg.version}-linux-amd64.tar.gz --checksum-file /opt/linketic-pkg/SHA256SUMS --expected-version ${uploadedPkg.version} --expected-arch linux/amd64`}
                                  </code>
                                </div>
                              ) : null}
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              )}
            </section>

            {/* 右栏：拍平的 6 项体检、实时日志与一键回滚检查器 */}
            <aside className="adm-detail-pane divide-y divide-[var(--line)]">
              <section className="space-y-3.5 pb-5">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-[var(--fg)]">升级前体检（6 项）</h2>
                  {canEdit ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      pending={preflighting}
                      loadingLabel="检测中…"
                      onClick={() => void handlePreflight()}
                    >
                      一键体检
                    </Button>
                  ) : null}
                </div>
                {preflightResult?.checks && preflightResult.checks.length > 0 ? (
                  <div className="divide-y divide-[var(--line)] border-t border-[var(--line)]">
                    {preflightResult.checks.map((ck) => (
                      <div
                        key={ck.key}
                        className="flex items-start justify-between gap-3 py-2.5 text-xs"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="font-medium text-[var(--fg)]">{ck.label}</div>
                          <div className="leading-relaxed text-[var(--muted)]">{ck.detail}</div>
                        </div>
                        <StatusBadge
                          tone={ck.status === "ok" ? "ok" : ck.status === "warn" ? "warn" : "danger"}
                          label={ck.status === "ok" ? "通过" : ck.status === "warn" ? "注意" : "阻断"}
                        />
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-[var(--muted)]">
                    升级前建议运行体检，核查 PostgreSQL Schema、Redis、磁盘空间、并发锁、升级助手与目录可写权限。
                  </p>
                )}
              </section>

              <section className="space-y-3 py-5">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-[var(--fg)]">实时步骤日志</h2>
                  {activeRunView ? (
                    <StatusBadge
                      tone={RUN_STATE_META[activeRunView.state]?.tone ?? "neutral"}
                      label={RUN_STATE_META[activeRunView.state]?.label ?? activeRunView.state}
                    />
                  ) : null}
                </div>
                {activeRunView ? (
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--muted)]">
                      <span className="lk-mono">
                        {activeRunView.from_version} 至 {activeRunView.to_version}（{SOURCE_ZH[activeRunView.source]}）
                      </span>
                      <span className="lk-tabular">{formatTime(activeRunView.started_at)}</span>
                    </div>
                    <ol className="max-h-96 space-y-2.5 overflow-y-auto rounded-[8px] border border-[var(--line)] bg-[var(--surface-subtle)] p-3.5 pb-5 text-xs">
                      {(activeRunView.step_logs ?? []).map((log, i) => (
                        <li key={`${log.step}-${i}`} className="flex items-start justify-between gap-3">
                          <div className="min-w-0 space-y-0.5">
                            <span className="font-medium text-[var(--fg)]">{formatUpgradeStep(log.step)}</span>
                            <p className="leading-relaxed text-[var(--muted)]">{log.detail}</p>
                          </div>
                          <span className="lk-tabular shrink-0 text-[var(--muted)]">
                            {formatTime(log.at).split(" ")[1] || log.at}
                          </span>
                        </li>
                      ))}
                    </ol>
                    {activeRunView.error_message ? (
                      <Alert tone="danger">{activeRunView.error_message}</Alert>
                    ) : null}
                  </div>
                ) : (
                  <p className="text-xs text-[var(--muted)]">暂无升级运行记录。</p>
                )}
              </section>

              <section className="space-y-3 pt-5">
                <h2 className="text-sm font-semibold text-[var(--fg)]">历史记录与一键回滚</h2>
                {isNativeSshOnly ? (
                  <Alert tone="warn" title="当前原生环境仅支持站长 SSH 命令行回滚">
                    {data.live_exec_blocked_reason ||
                      "非特权 systemd 服务不允许直接在后台执行宿主机回滚。"}
                    <code className="lk-mono mt-1.5 block break-all text-[11.5px]">
                      sudo /opt/linketic/ops/linketicctl rollback &lt;BACKUP_DIR&gt;
                    </code>
                  </Alert>
                ) : null}
                {data.recent_runs.length === 0 ? (
                  <p className="text-xs text-[var(--muted)]">尚未产生升级或流程模拟历史记录。</p>
                ) : (
                  <div className="divide-y divide-[var(--line)]">
                    {data.recent_runs.slice(0, 8).map((run) => {
                      const meta = RUN_STATE_META[run.state] ?? { label: "未知状态", tone: "neutral" as const };
                      const backup = data.available_backups.find((b) => b.run_id === run.id);
                      return (
                        <div key={run.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-xs">
                          <button
                            type="button"
                            onClick={() => setTrackedRunId(run.id)}
                            className="min-w-0 flex-1 text-left"
                          >
                            <div className="flex items-center gap-2">
                              <span className="lk-mono truncate font-medium text-[var(--fg)]">
                                {run.from_version} 至 {run.to_version}
                              </span>
                              <StatusBadge tone={meta.tone} label={meta.label} />
                            </div>
                            <div className="lk-tabular mt-0.5 text-[var(--muted)]">
                              {SOURCE_ZH[run.source]} · {formatTime(run.started_at)}
                            </div>
                          </button>
                          {backup && canEdit ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="secondary"
                              disabled={!liveRollbackGate.allowed}
                              title={
                                !liveRollbackGate.allowed
                                  ? liveRollbackGate.missingReasons.join("；")
                                  : undefined
                              }
                              onClick={() => {
                                if (!liveRollbackGate.allowed) return;
                                setRollbackTarget(backup);
                              }}
                            >
                              <Icon name="history" size="inline" />
                              回滚
                            </Button>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            </aside>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={Boolean(pendingUpgradePayload)}
        onOpenChange={(open) => {
          if (!open && !executing) setPendingUpgradePayload(null);
        }}
        title="确认执行真实系统升级"
        targetName={pendingUpgradePayload ? `${data?.version ?? "当前版本"} → ${pendingUpgradePayload.to_version}` : undefined}
        description={
          pendingUpgradePayload?.source === "upload"
            ? `即将使用已校验的离线升级包原子切换线上程序与数据库迁移（SHA-256：${pendingUpgradePayload.package_sha256 || "未提供"}；目标 Schema：${pendingUpgradePayload.to_schema ?? "未提供"}）。切换期间会有短暂重启窗口，请确认已完成备份并通知相关人员。`
            : "即将由升级助手下载/校验目标版本包并原子切换线上程序与数据库迁移，切换期间会有短暂重启窗口。请确认已完成备份并通知相关人员。"
        }
        reversible={true}
        confirmLabel="确认开始真实升级"
        tone="danger"
        pending={executing}
        onConfirm={() => {
          if (!pendingUpgradePayload) return;
          void handleExecute(pendingUpgradePayload);
        }}
      />

      <ConfirmDialog
        open={Boolean(rollbackTarget)}
        onOpenChange={(open) => {
          if (!open && !rollingBack) setRollbackTarget(null);
        }}
        title="确认回滚系统版本"
        targetName={rollbackTarget ? `${rollbackTarget.to_version} 回退至 ${rollbackTarget.from_version}` : undefined}
        description="回滚将调用外部升级助手恢复数据库与旧二进制快照，并重启核心服务。期间请勿刷新或发起其他升级。"
        reversible={true}
        confirmLabel="确认发起回滚"
        pending={rollingBack}
        onConfirm={() => void handleConfirmRollback()}
      />
    </SettingsLayout>
  );
}
