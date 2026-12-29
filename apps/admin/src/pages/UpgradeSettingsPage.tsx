import { useEffect, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Alert,
  Button,
  ConfirmDialog,
  DetailPanelSkeleton,
  EmptyState,
  Field,
  FormSkeleton,
  Icon,
  KpiStripSkeleton,
  PasswordInput,
  Select,
  StatusBadge,
  TextInput,
  toast,
  useFeedback,
} from "@linketic/ui";
import { MetaNote } from "../components/MetaNote";
import { SettingsLayout } from "../components/SettingsNav";
import { getRuntimeConfig } from "../lib/runtimeConfig";
import { useStaffAuth } from "../lib/staffAuth";
import { StaffApiError, staffFetch } from "../lib/staffClient";

interface UpgradeConfigView {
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
  helper_configured: boolean;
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

interface DockerUpgradeCommands {
  bt: string;
  onepanel: string;
  linux: string;
}

interface UpgradeManifest {
  version: string;
  target_schema_version?: number;
  channel?: string;
  published_at?: string;
  notes?: string;
  changelog_md?: string;
  release_url?: string;
  download_url?: string;
  sha256?: string;
  released_at?: string;
  min_version?: string;
  assets?: ReleaseAsset[];
}

interface CheckUpgradeResponse {
  has_update: boolean;
  current_version: string;
  source?: "github_release" | "custom_feed" | string;
  repo?: string;
  release_url?: string;
  latest: UpgradeManifest | null;
  docker_upgrade_commands?: DockerUpgradeCommands;
  checked_at: string;
  message?: string;
}

type DockerCommandTab = "bt" | "onepanel" | "linux";

const DOCKER_TAB_LABELS: Array<{ key: DockerCommandTab; label: string; hint: string }> = [
  { key: "bt", label: "宝塔面板", hint: "在宝塔「终端」或项目目录中执行" },
  { key: "onepanel", label: "1Panel 面板", hint: "在 1Panel「主机 / 终端」中执行" },
  { key: "linux", label: "无面板 Linux Docker", hint: "通过 SSH 登录宿主机后执行" },
];

function sanitizeTagForPreview(raw?: string): string {
  const cleaned = (raw ?? "").trim().replace(/[^0-9A-Za-z._-]/g, "");
  if (!cleaned || cleaned.toLowerCase() === "dev" || cleaned.toLowerCase() === "local") {
    return "latest";
  }
  return cleaned;
}

function buildFallbackDockerCommands(targetVersion?: string): DockerUpgradeCommands {
  const tag = sanitizeTagForPreview(targetVersion);
  const backupLine =
    'docker compose exec -T postgres pg_dump -U "${POSTGRES_USER:-linketic}" "${POSTGRES_DB:-linketic}" > "backup-$(date +%Y%m%d-%H%M%S).sql"';
  return {
    bt: [
      `# 1. 进入宝塔面板中的 Linketic 部署目录（请替换为实际路径）`,
      `cd /www/wwwroot/linketic`,
      `# 2. 备份数据库（保留全部数据卷）`,
      backupLine,
      `# 3. 拉取目标镜像（${tag}）并平滑重建容器`,
      `docker compose pull && docker compose up -d`,
    ].join("\n"),
    onepanel: [
      `# 1. 进入 1Panel 编排目录（请替换为实际路径）`,
      `cd /opt/1panel/apps/linketic`,
      `# 2. 备份数据库（保留全部数据卷）`,
      backupLine,
      `# 3. 拉取目标镜像（${tag}）并平滑重建容器`,
      `docker compose pull && docker compose up -d`,
    ].join("\n"),
    linux: [
      `# 1. 进入 docker-compose.yml 所在目录`,
      `cd /opt/linketic`,
      `# 2. 备份数据库（保留全部数据卷）`,
      backupLine,
      `# 3. 拉取目标镜像（${tag}）并平滑重建容器`,
      `docker compose pull && docker compose up -d`,
    ].join("\n"),
  };
}

function isSafeExternalUrl(raw?: string): boolean {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

interface PreflightCheckItem {
  key: string;
  label: string;
  status: "ok" | "warn" | "fail";
  detail: string;
}

interface PreflightResponse {
  ok: boolean;
  checks: PreflightCheckItem[];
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
  dry_run: "安全演练完成",
  rollback: "执行版本回滚",
  complete: "升级完成",
  completed: "升级完成",
  failed: "执行中断",
};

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

  // 升级源配置
  const [channel, setChannel] = useState<"stable" | "beta">("stable");
  const [feedUrl, setFeedUrl] = useState("");
  const [autoCheck, setAutoCheck] = useState(false);
  const [keepBackups, setKeepBackups] = useState("3");
  const [allowPrerelease, setAllowPrerelease] = useState(false);
  const [feedToken, setFeedToken] = useState("");
  const [clearFeedToken, setClearFeedToken] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);

  // 在线检查更新
  const [checking, setChecking] = useState(false);
  const [checkResult, setCheckResult] = useState<CheckUpgradeResponse | null>(null);
  const [dockerTab, setDockerTab] = useState<DockerCommandTab>("bt");
  const [copiedDockerTab, setCopiedDockerTab] = useState<DockerCommandTab | null>(null);

  // 离线上传
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [expectedSha, setExpectedSha] = useState("");
  const [uploading, setUploading] = useState(false);
  const [uploadedPkg, setUploadedPkg] = useState<UploadedPackage | null>(null);

  // 预检
  const [preflighting, setPreflighting] = useState(false);
  const [preflightResult, setPreflightResult] = useState<PreflightResponse | null>(null);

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
    setChannel(d.upgrade_config.channel === "beta" ? "beta" : "stable");
    setFeedUrl(d.upgrade_config.feed_url ?? "");
    setAutoCheck(Boolean(d.upgrade_config.auto_check));
    setKeepBackups(String(d.upgrade_config.keep_backups || 3));
    setAllowPrerelease(Boolean(d.upgrade_config.allow_prerelease));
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

  const handleSaveConfig = async (e: FormEvent) => {
    e.preventDefault();
    if (!canEdit) return;
    setSavingConfig(true);
    setFeedback(null);
    try {
      const payload: Record<string, unknown> = {
        channel,
        feed_url: feedUrl.trim(),
        auto_check: autoCheck,
        keep_backups: Number(keepBackups) || 3,
        allow_prerelease: allowPrerelease,
      };
      if (clearFeedToken) payload.clear_feed_token = true;
      else if (feedToken.trim()) payload.feed_token = feedToken.trim();

      await staffFetch<UpgradeOverviewResponse>("/api/v1/staff/system/upgrade/config", {
        method: "PUT",
        body: JSON.stringify(payload),
      });
      setFeedToken("");
      setClearFeedToken(false);
      await overviewQuery.refetch();
      setFeedback({ tone: "ok", text: "升级源配置已保存。" });
    } catch (err) {
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "保存升级配置失败，请稍后重试。" });
    } finally {
      setSavingConfig(false);
    }
  };

  const handleCheckUpdate = async () => {
    if (!canEdit) return;
    setChecking(true);
    setFeedback(null);
    try {
      const res = await staffFetch<CheckUpgradeResponse>("/api/v1/staff/system/upgrade/check", {
        method: "POST",
        body: JSON.stringify({}),
      });
      setCheckResult(res);
      if (res.message) {
        setFeedback({ tone: "info", text: res.message });
      } else if (res.has_update && res.latest) {
        setFeedback({ tone: "ok", text: `发现新版本 ${res.latest.version}，可审阅更新日志后执行升级或演练。` });
      } else {
        setFeedback({ tone: "ok", text: `当前版本 ${res.current_version} 已是最新。` });
      }
    } catch (err) {
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "检查更新失败。" });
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
        body: JSON.stringify({}),
      });
      setPreflightResult(res);
      setFeedback({
        tone: res.ok ? "ok" : "warn",
        text: res.ok ? "升级前体检全部通过。" : "部分体检项未通过，请先排查异常项后再执行升级。",
      });
    } catch (err) {
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "执行体检失败，请稍后重试。" });
    } finally {
      setPreflighting(false);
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
      setFeedback({ tone: "ok", text: `升级包 ${res.version} 校验通过，可进行演练或升级。` });
    } catch (err) {
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "上传校验升级包失败。" });
    } finally {
      setUploading(false);
    }
  };

  const handleExecute = async (payload: {
    source: "online" | "upload";
    package_id?: string;
    package_url?: string;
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
      setFeedback({
        tone: "info",
        text: res.dry_run
          ? "已启动升级演练，不会替换运行程序，可在右侧查看进度。"
          : "已启动升级任务，可在右侧查看实时进度。",
      });
      await overviewQuery.refetch();
    } catch (err) {
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "启动升级任务失败。" });
    } finally {
      setExecuting(false);
    }
  };

  const handleConfirmRollback = async () => {
    if (!rollbackTarget || !canEdit) return;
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
  const defaultGithubRepo = data?.default_github_repo?.trim() || "Techshrr/Linketic";
  const schemaMatched = data ? data.db_schema_applied >= data.db_schema_expected : true;
  const activeRunView = runQuery.data ?? data?.active_run ?? data?.recent_runs?.[0] ?? null;
  const activeIsRunning = activeRunView ? ACTIVE_STATES.has(activeRunView.state) : false;

  const fallbackDockerCommands = buildFallbackDockerCommands(
    checkResult?.latest?.version || data?.version,
  );
  const effectiveDockerCommands = checkResult?.docker_upgrade_commands ?? fallbackDockerCommands;
  const currentDockerCmd = effectiveDockerCommands[dockerTab] || fallbackDockerCommands[dockerTab];
  const latestNotes = (checkResult?.latest?.notes || checkResult?.latest?.changelog_md || "").trim();
  const latestReleaseUrl = checkResult?.latest?.release_url || checkResult?.release_url || "";
  const hasSafeReleaseUrl = isSafeExternalUrl(latestReleaseUrl);

  const handleCopyDockerCommand = async () => {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(currentDockerCmd);
      } else {
        const ta = document.createElement("textarea");
        ta.value = currentDockerCmd;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
      }
      setCopiedDockerTab(dockerTab);
      toast.show({
        tone: "ok",
        title: "升级命令已复制",
        message: "请在对应终端中核对部署路径后执行。",
      });
      window.setTimeout(() => setCopiedDockerTab((prev) => (prev === dockerTab ? null : prev)), 2000);
    } catch {
      toast.show({
        tone: "danger",
        title: "复制失败",
        message: "请手动选中命令文本复制。",
      });
    }
  };

  return (
    <SettingsLayout
      title="系统升级"
      subtitle="检查版本更新、运行体检与管理回滚"
    >
      {isDockerMode ? (
        <Alert tone="warn" title="当前为容器部署模式（Docker）">
          容器环境已禁用宿主机升级执行与原地回滚。请使用宝塔面板、1Panel 或 Docker Compose 拉取新版镜像完成升级；本页仍可查看版本、检查更新与运行体检。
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
          <div className="adm-split-7-5 adm-section-divider">
            <section><FormSkeleton fields={5} /></section>
            <section className="adm-detail-pane"><DetailPanelSkeleton /></section>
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
              <div className="lk-tabular text-sm font-semibold text-[var(--fg)]">
                {data.disk_free_bytes > 0 ? formatBytes(data.disk_free_bytes) : "跨平台跳过"}
              </div>
              <div className="text-xs text-[var(--muted)]">要求至少保留 512 MB</div>
            </div>
            <div className="lk-kpi-cell space-y-1">
              <div className="text-xs text-[var(--muted)]">原子升级助手</div>
              <StatusBadge
                tone={isDockerMode ? "warn" : data.helper_configured ? "ok" : "warn"}
                label={
                  isDockerMode
                    ? "容器部署（已禁用）"
                    : data.helper_configured
                      ? "已就绪"
                      : "未配置（仅演练）"
                }
              />
              <div className="text-xs text-[var(--muted)]">
                {isDockerMode
                  ? "请改用宝塔 / 1Panel / Docker Compose"
                  : data.helper_configured
                    ? "支持真实替换与自动回滚"
                    : "仅支持预检、校验与 Dry-run"}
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
                  <StatusBadge tone="warn" label="演练模式可用" dot={false} />
                ) : null}
              </div>

              {tab === "online" ? (
                <div className="divide-y divide-[var(--line)]">
                  <form className="space-y-4 py-5" onSubmit={handleSaveConfig} noValidate>
                    <h2 className="text-sm font-semibold text-[var(--fg)]">发布源配置</h2>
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
                    <Field
                      label="HTTPS 发布源地址（Feed URL）"
                      help={`留空默认检测官方 GitHub Releases（${defaultGithubRepo}），可按需填写私有 HTTPS 发布源或只读 Token 防限流。服务端严格拦截 HTTP 与内网/环回/元数据地址（防 SSRF）。`}
                    >
                      {(props) => (
                        <TextInput
                          {...props}
                          disabled={!canEdit}
                          value={feedUrl}
                          onChange={(e) => setFeedUrl(e.target.value)}
                          placeholder={`留空默认检测 ${defaultGithubRepo}（或填写私有 HTTPS JSON 源）`}
                        />
                      )}
                    </Field>
                    <Field
                      label="发布源访问令牌（可选，Bearer Token）"
                      help={data.upgrade_config.has_feed_token ? "已加密保存，留空保留原值。" : "私有源可配置加密令牌。"}
                    >
                      {(props) => (
                        <PasswordInput
                          {...props}
                          disabled={!canEdit || clearFeedToken}
                          autoComplete="new-password"
                          value={feedToken}
                          onChange={(e) => setFeedToken(e.target.value)}
                          placeholder={data.upgrade_config.has_feed_token ? "已配置，留空保留原值" : "留空表示公开源"}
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
                        <span>清除已保存的发布源访问令牌</span>
                      </label>
                    ) : null}

                    <div className="divide-y divide-[var(--line)] border-t border-[var(--line)] pt-2">
                      <label className="adm-toggle-row cursor-pointer">
                        <div>
                          <div className="text-sm font-medium text-[var(--fg)]">自动检查新版本</div>
                          <div className="text-xs text-[var(--muted)]">仅检查并提示，不自动重启服务。</div>
                        </div>
                        <input
                          type="checkbox"
                          disabled={!canEdit}
                          checked={autoCheck}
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
                      <h2 className="text-sm font-semibold text-[var(--fg)]">版本检测与演练执行</h2>
                      {checkResult ? (
                        <span className="lk-tabular text-xs text-[var(--muted)]">
                          检测于 {formatTime(checkResult.checked_at)}
                        </span>
                      ) : null}
                    </div>

                    {checkResult?.latest ? (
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
                              label={
                                checkResult.source === "custom_feed"
                                  ? "自定义发布源"
                                  : `GitHub Releases${checkResult.repo ? ` · ${checkResult.repo}` : ""}`
                              }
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
                              <span>查看 GitHub Release</span>
                            </a>
                          ) : null}
                        </div>
                        <div className="lk-mono flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--muted)]">
                          <span>当前版本：{checkResult.current_version || data.version}</span>
                          {checkResult.latest.target_schema_version ? (
                            <span>目标 Schema v{checkResult.latest.target_schema_version}</span>
                          ) : null}
                          {checkResult.latest.published_at || checkResult.latest.released_at ? (
                            <span>
                              发布于 {formatTime(checkResult.latest.published_at || checkResult.latest.released_at)}
                            </span>
                          ) : null}
                          {checkResult.latest.sha256 ? (
                            <span>SHA-256 {checkResult.latest.sha256.slice(0, 16)}…</span>
                          ) : null}
                        </div>
                        {latestNotes ? (
                          <div className="max-h-48 overflow-y-auto rounded-[8px] border border-[var(--line)] bg-[var(--surface-subtle)] p-3.5 text-xs leading-relaxed whitespace-pre-wrap text-[var(--fg)]">
                            {latestNotes}
                          </div>
                        ) : (
                          <p className="text-xs text-[var(--muted)]">该版本未附带更新摘要，可点击右上角查看完整发行说明。</p>
                        )}
                      </div>
                    ) : (
                      <p className="text-xs leading-relaxed text-[var(--muted)]">
                        留空自定义发布源时，点击「立即检查更新」将默认检测官方 GitHub Releases（
                        <span className="lk-mono font-medium text-[var(--fg)]">{defaultGithubRepo}</span>
                        ）；可按需填写私有 HTTPS 发布源或只读 Token 防限流。
                      </p>
                    )}

                    {isDockerMode ? (
                      <div className="space-y-3 border-t border-[var(--line)] pt-4">
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="space-y-0.5">
                            <h3 className="text-sm font-semibold text-[var(--fg)]">
                              Docker 保留数据一键升级命令
                            </h3>
                            <p className="text-xs leading-relaxed text-[var(--muted)]">
                              容器环境默认不挂载 docker.sock，升级命令会自动备份数据库并保留全部数据卷。
                            </p>
                          </div>
                          <StatusBadge
                            tone={checkResult?.docker_upgrade_commands ? "ok" : "neutral"}
                            label={checkResult?.docker_upgrade_commands ? "已按检测结果生成" : "预览命令"}
                            dot={false}
                          />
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
                            onClick={() => void handleCopyDockerCommand()}
                          >
                            {copiedDockerTab === dockerTab ? "已复制命令" : "一键复制命令"}
                          </Button>
                        </div>

                        <div className="adm-code-scroll-wrap">
                          <pre className="lk-mono max-h-56 overflow-x-auto overflow-y-auto rounded-[8px] border border-[var(--line)] bg-[var(--surface-subtle)] p-3.5 pr-8 text-xs leading-relaxed text-[var(--fg)]">
                            {currentDockerCmd}
                          </pre>
                        </div>
                        <p className="text-[11.5px] text-[var(--muted)]">
                          {DOCKER_TAB_LABELS.find((t) => t.key === dockerTab)?.hint}。执行前请确认当前路径与 <code className="lk-mono">docker-compose.yml</code> 位置一致。
                        </p>
                      </div>
                    ) : canEdit ? (
                      <div className="flex flex-wrap items-center gap-3">
                        <Button
                          type="button"
                          variant="secondary"
                          pending={executing}
                          disabled={activeIsRunning}
                          loadingLabel="启动中…"
                          onClick={() =>
                            void handleExecute({
                              source: "online",
                              package_url: checkResult?.latest?.download_url,
                              package_sha256: checkResult?.latest?.sha256,
                              to_version: checkResult?.latest?.version || `${data.version}-dryrun`,
                              to_schema: checkResult?.latest?.target_schema_version || data.db_schema_expected,
                              dry_run: true,
                            })
                          }
                        >
                          演练升级流程（Dry-run）
                        </Button>
                        {data.helper_configured && checkResult?.has_update && checkResult.latest ? (
                          <Button
                            type="button"
                            variant="primary"
                            pending={executing}
                            disabled={activeIsRunning}
                            loadingLabel="启动中…"
                            onClick={() =>
                              void handleExecute({
                                source: "online",
                                package_url: checkResult.latest?.download_url,
                                package_sha256: checkResult.latest?.sha256,
                                to_version: checkResult.latest?.version,
                                to_schema: checkResult.latest?.target_schema_version,
                                dry_run: false,
                              })
                            }
                          >
                            开始真实升级
                          </Button>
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
                          <dd className="lk-mono text-[var(--fg)]">v{uploadedPkg.target_schema_version}</dd>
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
                            演练离线包（Dry-run）
                          </Button>
                          {isDockerMode ? (
                            <Button
                              type="button"
                              variant="primary"
                              disabled
                              title="容器部署模式已禁用宿主机升级执行，请通过宝塔 / 1Panel / Docker Compose 更新镜像"
                            >
                              执行真实升级（容器模式已禁用）
                            </Button>
                          ) : data.helper_configured ? (
                            <Button
                              type="button"
                              variant="primary"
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
                                  dry_run: false,
                                })
                              }
                            >
                              执行真实升级
                            </Button>
                          ) : (
                            <span className="text-xs text-[var(--muted)]">
                              未配置 UPGRADE_HELPER_CMD，当前仅允许 Dry-run 演练。
                            </span>
                          )}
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
                {preflightResult ? (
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
                {data.recent_runs.length === 0 ? (
                  <p className="text-xs text-[var(--muted)]">尚未产生升级或演练历史记录。</p>
                ) : (
                  <div className="divide-y divide-[var(--line)]">
                    {data.recent_runs.slice(0, 8).map((run) => {
                      const meta = RUN_STATE_META[run.state] ?? { label: run.state, tone: "neutral" as const };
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
                              disabled={isDockerMode}
                              title={
                                isDockerMode
                                  ? "容器部署模式请通过宝塔 / 1Panel / Docker Compose 回滚镜像版本"
                                  : undefined
                              }
                              onClick={() => setRollbackTarget(backup)}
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
        open={Boolean(rollbackTarget)}
        onOpenChange={(open) => {
          if (!open) setRollbackTarget(null);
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
