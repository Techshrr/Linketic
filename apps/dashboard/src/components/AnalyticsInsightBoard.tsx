import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import {
  Alert,
  AnalyticsStageSkeleton,
  Button,
  EmptyState,
  Icon,
  KpiStripSkeleton,
  Select,
  Skeleton,
  StatusBadge,
  type IconName,
} from "@linketic/ui";
import { ApiError, fetchWorkspaceResources, formatApiError } from "../lib/api";
import { getWorkspaceJob } from "../lib/apiM3";
import { formatBytes } from "../lib/apiM4";
import {
  clampSharePct,
  exportAnalyticsCsv,
  formatSharePct,
  queryAnalyticsInsights,
  type AnalyticsInsightsInput,
  type InsightsShareBucket,
  type StatsQueryInput,
} from "../lib/apiM6";
import {
  fetchConversionSummary,
  fetchRouteBreakdownSummary,
  formatMinorCurrency,
} from "../lib/apiRouting";
import { formatDateTime } from "../lib/resourceStatus";
import { formatJobStateZh } from "../lib/meta";
import { buildScopePrefix, useScope } from "../lib/scope";
import { GlobeTrafficMap } from "./GlobeTrafficMap";
import { RegionGeoMap } from "./RegionGeoMap";
import { useGeoTheme } from "./geoBasemap";

type RangePreset = "24h" | "7d" | "30d";
type IntervalMode = "hour" | "day" | "month";

const OUTCOME_STYLE: Record<string, { label: string; color: string; tone: "ok" | "warn" | "danger" | "neutral" | "brand" }> = {
  ok: { label: "正常访问", color: "#16a34a", tone: "ok" },
  ok_redirect: { label: "正常跳转", color: "#16a34a", tone: "ok" },
  ok_view: { label: "正常浏览", color: "#0d9488", tone: "ok" },
  ok_download: { label: "正常下载", color: "#0284c7", tone: "ok" },
  redirect: { label: "正常跳转", color: "#16a34a", tone: "ok" },
  served: { label: "正常响应", color: "#0d9488", tone: "ok" },
  password_required: { label: "密码验证", color: "#2563eb", tone: "brand" },
  confirm_required: { label: "待确认", color: "#0284c7", tone: "brand" },
  pending: { label: "审核/待确认", color: "#d97706", tone: "warn" },
  paused: { label: "已暂停", color: "#64748b", tone: "neutral" },
  expired: { label: "已过期", color: "#ca8a04", tone: "warn" },
  scheduled: { label: "暂未生效", color: "#7c3aed", tone: "brand" },
  exhausted: { label: "已耗尽/销毁", color: "#ea580c", tone: "warn" },
  burned: { label: "阅后即焚已销毁", color: "#ea580c", tone: "warn" },
  blocked: { label: "风控拦截", color: "#dc2626", tone: "danger" },
  denied: { label: "拒绝访问", color: "#dc2626", tone: "danger" },
  rate_limited: { label: "限流拦截", color: "#b91c1c", tone: "danger" },
  not_found: { label: "未命中", color: "#94a3b8", tone: "neutral" },
  bot: { label: "机器人过滤", color: "#6366f1", tone: "neutral" },
};

const DEVICE_LABEL_MAP: Record<string, string> = {
  desktop: "桌面端",
  mobile: "移动端",
  tablet: "平板设备",
  bot: "爬虫 / 机器人",
  unknown: "未知设备",
};

const OS_LABEL_MAP: Record<string, string> = {
  windows: "Windows",
  macos: "macOS",
  "mac os": "macOS",
  ios: "iOS",
  android: "Android",
  linux: "Linux",
  chromeos: "ChromeOS",
  harmonyos: "HarmonyOS",
  unknown: "未知系统",
};

const BROWSER_LABEL_MAP: Record<string, string> = {
  chrome: "Chrome",
  edge: "Edge",
  safari: "Safari",
  firefox: "Firefox",
  opera: "Opera",
  brave: "Brave",
  wechat: "微信内置浏览器",
  micromessenger: "微信内置浏览器",
  qq: "QQ 浏览器",
  samsung: "Samsung Internet",
  curl: "cURL / 命令行",
  unknown: "未知浏览器",
};

function formatDimLabel(raw: string | undefined, kind: "device" | "os" | "browser" | "generic"): string {
  const s = (raw ?? "").trim();
  if (!s) return "未知";
  const key = s.toLowerCase();
  if (kind === "device") return DEVICE_LABEL_MAP[key] ?? s;
  if (kind === "os") return OS_LABEL_MAP[key] ?? s;
  if (kind === "browser") return BROWSER_LABEL_MAP[key] ?? s;
  return s;
}

function getOutcomeMeta(key: string, fallbackLabel?: string) {
  const norm = (key || "").toLowerCase();
  const matched = OUTCOME_STYLE[norm];
  // 优先使用前端区分清晰的中文语义标签，防止后端返回两个重复的「正常跳转」
  if (matched) return { ...matched, label: matched.label || fallbackLabel || key };
  return { label: fallbackLabel || key || "其他", color: "#64748b", tone: "neutral" as const };
}

function formatEventTypeZh(type: string): string {
  switch ((type || "").toLowerCase()) {
    case "click":
      return "短链点击";
    case "view":
      return "页面浏览";
    case "download":
      return "文件下载";
    case "status":
      return "状态拦截";
    default:
      return type || "访问";
  }
}

function formatKindMeta(kind: string): { label: string; icon: IconName; chip: string } {
  switch ((kind || "").toLowerCase()) {
    case "file":
      return { label: "文件", icon: "file", chip: "lk-icon-chip lk-icon-chip-sm lk-icon-chip-green" };
    case "text":
      return { label: "文本", icon: "text", chip: "lk-icon-chip lk-icon-chip-sm lk-icon-chip-amber" };
    case "bio":
      return { label: "主页", icon: "bio", chip: "lk-icon-chip lk-icon-chip-sm lk-icon-chip-purple" };
    default:
      return { label: "短链", icon: "url", chip: "lk-icon-chip lk-icon-chip-sm lk-icon-chip-blue" };
  }
}

/** N05：显式按 UTC 格式化状态条时间戳，与界面「UTC 口径」标注严格一致 */
function formatUtcDateTime(raw: string): string {
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return raw;
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "UTC",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(dt);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const hh = get("hour") === "24" ? "00" : get("hour");
  return `${get("year")}/${get("month")}/${get("day")} ${hh}:${get("minute")}`;
}

/** N05：显式按 UTC 格式化横轴刻度，保证不同浏览器时区/夏令时/跨年完全一致 */
function formatChartAxisTick(rawKey: string, interval: IntervalMode): string {
  const s = (rawKey ?? "").trim();
  if (!s) return "";
  const mMonth = s.match(/^(\d{4})-(\d{2})$/);
  if (mMonth) return `${mMonth[1]}/${mMonth[2]}`;
  const dt = new Date(s);
  if (!Number.isNaN(dt.getTime())) {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      hour12: false,
    }).formatToParts(dt);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
    const yyyy = get("year");
    const mm = get("month");
    const dd = get("day");
    const hh = get("hour") === "24" ? "00" : get("hour");
    if (interval === "month") return `${yyyy}/${mm}`;
    if (interval === "hour") return `${mm}/${dd} ${hh}:00`;
    return `${mm}/${dd}`;
  }
  const mDate = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (mDate) return `${mDate[2]}/${mDate[3]}`;
  return s;
}

/** N05：显式按 UTC 格式化 Tooltip 标题 */
function formatChartTooltipLabel(rawKey: string, interval: IntervalMode): string {
  const s = (rawKey ?? "").trim();
  if (!s) return "";
  const mMonth = s.match(/^(\d{4})-(\d{2})$/);
  if (mMonth) return `${mMonth[1]} 年 ${mMonth[2]} 月（UTC）`;
  const dt = new Date(s);
  if (!Number.isNaN(dt.getTime())) {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(dt);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
    const yyyy = get("year");
    const mm = get("month");
    const dd = get("day");
    const hh = get("hour") === "24" ? "00" : get("hour");
    const min = get("minute");
    if (interval === "month") return `${yyyy} 年 ${mm} 月（UTC）`;
    if (interval === "hour") return `${yyyy}年${mm}月${dd}日 ${hh}:${min}（UTC）`;
    return `${yyyy}年${mm}月${dd}日（UTC）`;
  }
  return s;
}

function BreakdownCard({
  title,
  items,
  emptyText = "暂无数据",
  barColor,
  dimKind = "generic",
  headless = false,
}: {
  title: string;
  items: InsightsShareBucket[];
  emptyText?: string;
  barColor?: string;
  dimKind?: "device" | "os" | "browser" | "generic";
  headless?: boolean;
}) {
  return (
    <div className="flex flex-1 flex-col">
      {!headless ? (
        <div className="border-b border-[var(--line)] pb-2.5">
          <h3 className="text-[13px] font-semibold text-[var(--fg)]">{title}</h3>
        </div>
      ) : null}
      {items.length === 0 ? (
        <div className="flex flex-1 items-center justify-center py-8 text-xs text-[var(--muted)]">
          {emptyText}
        </div>
      ) : (
        <ul className="divide-y divide-[var(--line)]">
          {items.slice(0, 6).map((item) => {
            const clamped = clampSharePct(item.share);
            const pct = clamped > 0 ? Math.max(2, clamped) : 0;
            const displayLabel = formatDimLabel(item.label || item.key, dimKind);
            return (
              <li key={item.key} className="space-y-1.5 py-2.5">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="truncate font-medium text-[var(--fg)]" title={displayLabel}>
                    {displayLabel}
                  </span>
                  <span className="lk-tabular shrink-0 text-[var(--muted)]">
                    {item.count.toLocaleString()} · {formatSharePct(item.share)}
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-subtle)]">
                  <div
                    className="h-full rounded-full transition-[width] duration-200"
                    style={{
                      width: `${pct}%`,
                      backgroundColor: barColor ?? "var(--brand)",
                      opacity: 0.78,
                    }}
                  />
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

export interface AnalyticsInsightBoardProps {
  workspaceId: string;
  workspaceSlug: string;
  /** 传入后进入单资源洞察模式（隐藏资源选择器与热门资源榜） */
  resourceId?: string;
  /** 是否显示 CSV 导出按钮 */
  canExport?: boolean;
}

/**
 * 访问统计洞察画布（同时支持整空间模式与单资源模式）：
 * - 筛选栏（近 24 小时 / 7 天 / 30 天、粒度、资源选择、包含机器人、刷新、CSV 导出）
 * - 5 列连体 KPI 指标条（含正常放行率徽标）
 * - 双舞台：左 3D 交互地球仪，右 全球/中国省级矢量分布图与固定明细栏
 * - 访问状态分布条
 * - Recharts 面积趋势图（点击/浏览/下载/受限）
 * - 多维占比、热门资源榜、近期脱敏访问流水
 */
export function AnalyticsInsightBoard({
  workspaceId,
  workspaceSlug,
  resourceId: fixedResourceId,
  canExport = false,
}: AnalyticsInsightBoardProps) {
  const { scope } = useScope();
  const theme = useGeoTheme();
  const isDark = theme === "dark";
  const basePrefix = buildScopePrefix({ ...scope, workspaceId });

  const [range, setRange] = useState<RangePreset>("7d");
  const [interval, setIntervalMode] = useState<IntervalMode>("day");
  const [selectedResourceId, setSelectedResourceId] = useState<string>("");
  const [includeBots, setIncludeBots] = useState(false);
  const [selectedCountryCode, setSelectedCountryCode] = useState<string | null>(null);
  const [sourceTab, setSourceTab] = useState<"referer" | "utm">("referer");
  const [envTab, setEnvTab] = useState<"device" | "os" | "browser">("device");
  // N04：维护最新查询终点时间戳，点击刷新或切换条件时严格推进 to，避免整日午夜截断导致请求窗口停滞
  const [refreshAtMs, setRefreshAtMs] = useState(() => Date.now());
  const bumpRefresh = () => setRefreshAtMs((prev) => Math.max(Date.now(), prev + 1));
  const [visibleSeries, setVisibleSeries] = useState({
    clicks: true,
    views: true,
    downloads: true,
    blocked: true,
  });

  const [exporting, setExporting] = useState(false);
  const [exportMsg, setExportMsg] = useState<{
    tone: "ok" | "warn" | "danger";
    text: string;
    downloadUrl?: string;
    retryJobId?: string;
  } | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const pollFailCountRef = useRef(0);

  const stopExportPoll = () => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  useEffect(() => {
    stopExportPoll();
    pollFailCountRef.current = 0;
    setExportMsg(null);
    return () => {
      stopExportPoll();
    };
  }, [workspaceId]);

  const effectiveResourceId = fixedResourceId || selectedResourceId || undefined;

  const scopeReady = Boolean(workspaceId && scope.workspaceId === workspaceId);

  const resourcesListQuery = useQuery({
    queryKey: [...basePrefix, "analytics-resource-options"],
    queryFn: ({ signal }) => fetchWorkspaceResources(workspaceId, { limit: 50 }, signal),
    enabled: Boolean(scopeReady && !fixedResourceId),
    staleTime: 60_000,
  });

  const queryBody = useMemo<AnalyticsInsightsInput>(() => {
    const now = new Date(refreshAtMs);
    let from: Date;
    const to = now;
    if (range === "24h") {
      from = new Date(now.getTime() - 24 * 3600 * 1000);
    } else {
      const days = range === "30d" ? 30 : 7;
      // N05：起始边界保持 UTC 自然日零点对齐，终点使用实时 UTC 时间戳以保证刷新时窗口严格前进
      from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (days - 1)));
    }
    return {
      from: from.toISOString(),
      to: to.toISOString(),
      interval,
      ...(effectiveResourceId ? { resource_id: effectiveResourceId } : {}),
      include_bots: includeBots,
      time_zone: "UTC",
    };
  }, [range, interval, effectiveResourceId, includeBots, refreshAtMs]);

  const insightsQuery = useQuery({
    queryKey: [...basePrefix, "analytics-insights", queryBody],
    queryFn: ({ signal }) => queryAnalyticsInsights(workspaceId, queryBody, signal),
    enabled: scopeReady,
    retry: false,
  });

  const routeBreakdownQuery = useQuery({
    queryKey: [...basePrefix, "analytics-route-breakdown", queryBody.from, queryBody.to, effectiveResourceId, includeBots],
    queryFn: ({ signal }) =>
      fetchRouteBreakdownSummary(
        workspaceId,
        {
          from: queryBody.from,
          to: queryBody.to,
          ...(effectiveResourceId ? { resource_id: effectiveResourceId } : {}),
          include_bots: includeBots,
        },
        signal,
      ),
    enabled: scopeReady && insightsQuery.isSuccess,
    retry: false,
  });

  const conversionSummaryQuery = useQuery({
    queryKey: [...basePrefix, "conversions-summary", queryBody.from, queryBody.to, effectiveResourceId],
    queryFn: ({ signal }) =>
      fetchConversionSummary(
        workspaceId,
        {
          from: queryBody.from,
          to: queryBody.to,
          resourceId: effectiveResourceId,
        },
        signal,
      ),
    enabled: scopeReady,
    retry: false,
  });

  const handleRangeChange = (next: RangePreset) => {
    setRange(next);
    if (next === "24h") setIntervalMode("hour");
    else if (interval === "hour") setIntervalMode("day");
    bumpRefresh();
  };

  const startExportPoll = (jobId: string) => {
    stopExportPoll();
    pollFailCountRef.current = 0;
    pollTimerRef.current = window.setInterval(() => {
      void getWorkspaceJob(workspaceId, jobId)
        .then((latest) => {
          pollFailCountRef.current = 0;
          if (latest.state === "succeeded") {
            stopExportPoll();
            setExportMsg({
              tone: "ok",
              text: "统计 CSV 已生成，点击右侧按钮下载。",
              downloadUrl:
                latest.result_url ||
                `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/jobs/${encodeURIComponent(jobId)}/download`,
            });
          } else if (latest.state === "failed" || latest.state === "cancelled") {
            stopExportPoll();
            setExportMsg({
              tone: "danger",
              text: `导出任务未完成（当前状态：${formatJobStateZh(latest.state)}），请稍后重试。`,
            });
          }
        })
        .catch((err) => {
          pollFailCountRef.current += 1;
          if (pollFailCountRef.current >= 3) {
            stopExportPoll();
            setExportMsg({
              tone: "danger",
              text: `查询导出任务状态失败：${formatApiError(err)}，请点击重试查询。`,
              retryJobId: jobId,
            });
          }
        });
    }, 1000);
  };

  const handleExport = async () => {
    setExporting(true);
    setExportMsg(null);
    try {
      const exportBody: StatsQueryInput = {
        from: queryBody.from,
        to: queryBody.to,
        group_by: "timeseries",
        interval: queryBody.interval,
        include_bots: queryBody.include_bots,
        time_zone: queryBody.time_zone,
        ...(queryBody.resource_id ? { resource_id: queryBody.resource_id } : {}),
      };
      const job = await exportAnalyticsCsv(workspaceId, exportBody);
      setExportMsg({ tone: "ok", text: "导出任务已创建，正在生成统计 CSV 文件…" });
      startExportPoll(job.id);
    } catch (err) {
      setExportMsg({ tone: "danger", text: formatApiError(err) });
    } finally {
      setExporting(false);
    }
  };

  const data = insightsQuery.data;
  const isDelayed =
    insightsQuery.isError &&
    insightsQuery.error instanceof ApiError &&
    (insightsQuery.error.status === 503 || insightsQuery.error.code === "analytics_delayed");

  const totalOutcomes = Math.max(
    1,
    (data?.outcomes ?? []).reduce((sum, o) => sum + o.count, 0),
  );

  const successRateDisplay = data ? clampSharePct(data.totals.success_rate) : 100;

  return (
    <div className="space-y-6">
      {/* 开放式筛选控制条（直接落于纯粹主画布） */}
      <div className="dash-toolbar">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="lk-segmented lk-segmented-sm" role="group" aria-label="时间范围选择">
            {(
              [
                ["24h", "近 24 小时"],
                ["7d", "近 7 天"],
                ["30d", "近 30 天"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className="lk-segmented-item"
                aria-pressed={range === key}
                data-active={range === key ? "true" : undefined}
                onClick={() => handleRangeChange(key)}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="w-28">
            <Select
              compact
              aria-label="统计粒度"
              value={interval}
              onChange={(e) => setIntervalMode(e.target.value as IntervalMode)}
            >
              <option value="hour">按小时</option>
              <option value="day">按天</option>
              <option value="month">按月</option>
            </Select>
          </div>

          {!fixedResourceId ? (
            <div className="w-48">
              <Select
                compact
                aria-label="筛选资源"
                value={selectedResourceId}
                onChange={(e) => setSelectedResourceId(e.target.value)}
              >
                <option value="">全部空间资源</option>
                {(resourcesListQuery.data?.items ?? []).map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.title || r.slug}（/{r.slug}）
                  </option>
                ))}
              </Select>
            </div>
          ) : null}

          <label className="flex h-9 cursor-pointer items-center gap-2 rounded-lg border border-transparent px-2 text-xs text-[var(--fg)] transition-colors hover:bg-[var(--surface-subtle)]">
            <input
              type="checkbox"
              className="h-3.5 w-3.5 accent-[var(--brand)]"
              checked={includeBots}
              onChange={(e) => setIncludeBots(e.target.checked)}
            />
            <span>包含机器人</span>
          </label>
        </div>

        <div className="flex items-center gap-2">
          {data?.as_of ? (
            <span className="lk-tabular hidden text-[11.5px] text-[var(--muted)] lg:inline">
              更新于 {formatUtcDateTime(data.as_of)} · UTC 口径
            </span>
          ) : null}
          <Button
            variant="secondary"
            size="sm"
            pending={insightsQuery.isFetching && !insightsQuery.isLoading}
            onClick={bumpRefresh}
          >
            刷新
          </Button>
          {canExport ? (
            <Button
              variant="primary"
              size="sm"
              leadingIcon="download"
              pending={exporting}
              onClick={() => void handleExport()}
            >
              导出 CSV
            </Button>
          ) : null}
        </div>
      </div>

      {exportMsg ? (
        <Alert tone={exportMsg.tone}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>{exportMsg.text}</span>
            <div className="flex flex-wrap items-center gap-2">
              {exportMsg.retryJobId ? (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    const id = exportMsg.retryJobId!;
                    setExportMsg({ tone: "ok", text: "正在重新查询导出任务状态…" });
                    startExportPoll(id);
                  }}
                >
                  重试查询
                </Button>
              ) : null}
              {exportMsg.downloadUrl ? (
                <a href={exportMsg.downloadUrl} className="lk-btn lk-btn-secondary lk-btn-sm no-underline">
                  下载 CSV
                </a>
              ) : null}
            </div>
          </div>
        </Alert>
      ) : null}

      {isDelayed ? (
        <Alert tone="warn" title="统计数据同步延迟">
          分析服务当前暂时不可用或正在同步积压事件。访客短链跳转与访问控制不受影响，请稍后刷新重试。
        </Alert>
      ) : insightsQuery.isError ? (
        <div className="py-10">
          <EmptyState
            kind="error"
            title="加载访问统计失败"
            description={formatApiError(insightsQuery.error)}
            action={
              <Button variant="primary" size="sm" onClick={() => void insightsQuery.refetch()}>
                重试
              </Button>
            }
          />
        </div>
      ) : insightsQuery.isLoading || !data ? (
        <div className="space-y-5" role="status" aria-label="正在加载访问统计">
          <KpiStripSkeleton cols={5} />
          <AnalyticsStageSkeleton showStatusBar />
          <div className="border-t border-[var(--line)] pt-5">
            <Skeleton width="100%" height={260} radius={10} />
          </div>
        </div>
      ) : (
        <>
          {/* 5 项连体 KPI 指标条 */}
          <section className="lk-kpi-strip" data-cols="5" aria-label="核心访问指标">
            <div className="lk-kpi-cell">
              <div className="lk-kpi-head">
                <span className="text-xs font-medium text-[var(--muted)]">有效总访问量</span>
                <span
                  className={`lk-kpi-delta ${
                    successRateDisplay >= 90 ? "lk-kpi-delta-up" : successRateDisplay >= 70 ? "lk-kpi-delta-flat" : "lk-kpi-delta-down"
                  }`}
                >
                  放行 {successRateDisplay.toFixed(1)}%
                </span>
              </div>
              <div className="lk-tabular text-[26px] font-semibold leading-tight tracking-tight text-[var(--fg)]">
                {data.totals.total.toLocaleString()}
              </div>
              <div className="lk-tabular text-[11.5px] text-[var(--muted)]">
                状态事件 {data.totals.status_events.toLocaleString()} · 机器人 {data.totals.bot_events.toLocaleString()}
              </div>
            </div>

            <div className="lk-kpi-cell">
              <div className="lk-kpi-head">
                <span className="text-xs font-medium text-[var(--muted)]">短链点击</span>
                <span className="lk-icon-chip lk-icon-chip-sm lk-icon-chip-blue" aria-hidden="true">
                  <Icon name="url" size="inline" />
                </span>
              </div>
              <div className="lk-tabular text-[26px] font-semibold leading-tight tracking-tight text-[var(--fg)]">
                {data.totals.clicks.toLocaleString()}
              </div>
              <div className="text-[11.5px] text-[var(--muted)]">已过滤常见爬虫</div>
            </div>

            <div className="lk-kpi-cell">
              <div className="lk-kpi-head">
                <span className="text-xs font-medium text-[var(--muted)]">页面浏览</span>
                <span className="lk-icon-chip lk-icon-chip-sm lk-icon-chip-purple" aria-hidden="true">
                  <Icon name="bio" size="inline" />
                </span>
              </div>
              <div className="lk-tabular text-[26px] font-semibold leading-tight tracking-tight text-[var(--fg)]">
                {data.totals.views.toLocaleString()}
              </div>
              <div className="text-[11.5px] text-[var(--muted)]">含文本与个人主页浏览</div>
            </div>

            <div className="lk-kpi-cell">
              <div className="lk-kpi-head">
                <span className="text-xs font-medium text-[var(--muted)]">文件下载</span>
                <span className="lk-icon-chip lk-icon-chip-sm lk-icon-chip-green" aria-hidden="true">
                  <Icon name="download" size="inline" />
                </span>
              </div>
              <div className="lk-tabular text-[26px] font-semibold leading-tight tracking-tight text-[var(--fg)]">
                {data.totals.downloads.toLocaleString()}
              </div>
              <div className="text-[11.5px] text-[var(--muted)]">对象分发成功下载次数</div>
            </div>

            <div className="lk-kpi-cell">
              <div className="lk-kpi-head">
                <span className="text-xs font-medium text-[var(--muted)]">传输流量 / 访客</span>
                <span className="lk-icon-chip lk-icon-chip-sm lk-icon-chip-amber" aria-hidden="true">
                  <Icon name="stats" size="inline" />
                </span>
              </div>
              <div className="lk-tabular text-[24px] font-semibold leading-tight tracking-tight text-[var(--fg)]">
                {formatBytes(data.totals.bytes)}
              </div>
              <div className="lk-tabular text-[11.5px] text-[var(--muted)]">
                日去重访客累计 {data.totals.daily_uv_sum.toLocaleString()}
              </div>
            </div>
          </section>

          {/* 双舞台：左 3D 地球仪，右 全球/中国热力图 + 排行 */}
          <section className="grid gap-5 xl:grid-cols-12">
            <div className="dash-stage-card flex flex-col gap-3 p-4 xl:col-span-5">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-[var(--fg)]">全球访客分布</h3>
                  <p className="text-xs text-[var(--muted)]">
                    拖拽旋转查看各地区访问热点，点击排行可快速定位
                  </p>
                </div>
                <StatusBadge
                  tone="neutral"
                  dot={false}
                  label={`${data.countries.filter((c) => c.location_known !== false && (c.code || "").toUpperCase() !== "UNKNOWN").length} 个地区`}
                />
              </div>
              <GlobeTrafficMap
                countries={data.countries}
                edgeNode={data.edge_node}
                selectedCode={selectedCountryCode}
                onSelectCountry={setSelectedCountryCode}
              />
            </div>

            <div className="dash-stage-card p-4 xl:col-span-7">
              <RegionGeoMap
                countries={data.countries}
                provinces={data.cn_provinces}
                edgeNode={data.edge_node}
                selectedCode={selectedCountryCode}
                onSelectCountry={setSelectedCountryCode}
              />
            </div>
          </section>

          {/* 开放式访问状态分布 */}
          <section className="dash-section-divider space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-[var(--fg)]">访问状态</h3>
                <p className="text-xs text-[var(--muted)]">
                  汇总正常访问、密码验证、暂停失效与拦截占比
                </p>
              </div>
              <StatusBadge
                tone={successRateDisplay >= 90 ? "ok" : successRateDisplay >= 70 ? "warn" : "danger"}
                label={`正常放行率 ${successRateDisplay.toFixed(1)}%`}
              />
            </div>

            {data.outcomes.length === 0 ? (
              <p className="py-4 text-center text-xs text-[var(--muted)]">当前时间窗暂无状态分布记录。</p>
            ) : (
              <>
                <div className="flex h-3 w-full overflow-hidden rounded-full bg-[var(--surface-subtle)]">
                  {data.outcomes.map((o) => {
                    const meta = getOutcomeMeta(o.key, o.label);
                    const widthPct = Math.max(0.8, (o.count / totalOutcomes) * 100);
                    return (
                      <div
                        key={o.key}
                        title={`${meta.label}：${o.count.toLocaleString()}（${formatSharePct(o.share)}）`}
                        style={{ width: `${widthPct}%`, backgroundColor: meta.color }}
                        className="h-full border-r border-[var(--surface)] last:border-r-0 transition-[width] duration-200"
                      />
                    );
                  })}
                </div>

                <div className="grid gap-x-6 gap-y-2.5 sm:grid-cols-2 lg:grid-cols-3">
                  {data.outcomes.map((o) => {
                    const meta = getOutcomeMeta(o.key, o.label);
                    return (
                      <div
                        key={o.key}
                        className="flex items-center justify-between gap-2 border-b border-[var(--line)] py-2 text-xs last:border-b-0 sm:last:border-b"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <span
                            className="h-2 w-2 shrink-0 rounded-full"
                            style={{ backgroundColor: meta.color }}
                            aria-hidden="true"
                          />
                          <span className="truncate font-medium text-[var(--fg)]">{meta.label}</span>
                        </div>
                        <span className="lk-tabular shrink-0 text-[var(--muted)]">
                          {o.count.toLocaleString()}（{formatSharePct(o.share)}）
                        </span>
                      </div>
                    );
                  })}
                </div>
              </>
            )}
          </section>

          {/* 开放式时间趋势面积折线图 */}
          <section className="dash-section-divider space-y-3" aria-label="访问趋势图">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-[var(--fg)]">访问趋势</h3>
                <p className="text-xs text-[var(--muted)]">时间轴统一采用 UTC 标准时间口径；点击右侧图例可独立显隐数据序列</p>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {(
                  [
                    ["clicks", "点击", "#2563eb"],
                    ["views", "浏览", "#16a34a"],
                    ["downloads", "下载", "#d97706"],
                    ["blocked", "拦截/受限", "#dc2626"],
                  ] as const
                ).map(([key, label, color]) => {
                  const active = visibleSeries[key];
                  return (
                    <button
                      key={key}
                      type="button"
                      onClick={() =>
                        setVisibleSeries((prev) => ({ ...prev, [key]: !prev[key] }))
                      }
                      className={`inline-flex items-center gap-1.5 rounded-[6px] border px-2.5 py-1 text-[11.5px] font-medium transition-[opacity,border-color,background-color] duration-150 ${
                        active
                          ? "border-[var(--line-strong)] bg-[var(--surface)] text-[var(--fg)]"
                          : "border-transparent bg-[var(--surface-subtle)] text-[var(--muted)] opacity-55"
                      }`}
                    >
                      <span className="h-2 w-2 rounded-full" style={{ backgroundColor: color }} />
                      <span>{label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {data.timeseries.length === 0 ? (
              <div className="py-10">
                <EmptyState
                  kind="empty"
                  title="当前时间窗暂无访问趋势数据"
                  description="访客访问已通过审核的资源后，统计数据将在数秒内异步入库并实时呈现。"
                />
              </div>
            ) : (
              <div className="h-[296px] w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={data.timeseries} margin={{ top: 10, right: 16, left: -4, bottom: 20 }}>
                    <defs>
                      <linearGradient id="lkGradClicks" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor="#2563eb" stopOpacity={isDark ? 0.24 : 0.16} />
                        <stop offset="95%" stopColor="#2563eb" stopOpacity={0} />
                      </linearGradient>
                      <linearGradient id="lkGradViews" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor="#16a34a" stopOpacity={isDark ? 0.2 : 0.14} />
                        <stop offset="95%" stopColor="#16a34a" stopOpacity={0} />
                      </linearGradient>
                      <linearGradient id="lkGradDownloads" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor="#d97706" stopOpacity={isDark ? 0.2 : 0.14} />
                        <stop offset="95%" stopColor="#d97706" stopOpacity={0} />
                      </linearGradient>
                      <linearGradient id="lkGradBlocked" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor="#dc2626" stopOpacity={isDark ? 0.22 : 0.12} />
                        <stop offset="95%" stopColor="#dc2626" stopOpacity={0} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" stroke={isDark ? "rgba(255,255,255,0.06)" : "rgba(9,9,11,0.06)"} vertical={false} />
                    <XAxis
                      dataKey="key"
                      tickFormatter={(val) => formatChartAxisTick(String(val ?? ""), interval)}
                      tick={{ fontSize: 11.5, fill: "var(--muted)" }}
                      tickMargin={10}
                      height={34}
                      minTickGap={24}
                      axisLine={false}
                      tickLine={false}
                    />
                    <YAxis
                      tick={{ fontSize: 11.5, fill: "var(--muted)" }}
                      axisLine={false}
                      tickLine={false}
                      allowDecimals={false}
                      domain={[0, (dataMax: number) => Math.max(2, Math.ceil(dataMax))]}
                    />
                    <Tooltip
                      labelFormatter={(label) => formatChartTooltipLabel(String(label ?? ""), interval)}
                      contentStyle={{
                        backgroundColor: "var(--surface-elevated)",
                        borderColor: "var(--line-strong)",
                        borderRadius: "10px",
                        color: "var(--fg)",
                        boxShadow: "var(--shadow-md)",
                        fontSize: "12px",
                      }}
                    />
                    {visibleSeries.clicks ? (
                      <Area type="monotone" dataKey="clicks" name="点击" stroke="#2563eb" strokeWidth={2} fill="url(#lkGradClicks)" activeDot={{ r: 4 }} />
                    ) : null}
                    {visibleSeries.views ? (
                      <Area type="monotone" dataKey="views" name="浏览" stroke="#16a34a" strokeWidth={1.85} fill="url(#lkGradViews)" />
                    ) : null}
                    {visibleSeries.downloads ? (
                      <Area type="monotone" dataKey="downloads" name="下载" stroke="#d97706" strokeWidth={1.85} fill="url(#lkGradDownloads)" />
                    ) : null}
                    {visibleSeries.blocked ? (
                      <Area type="monotone" dataKey="blocked_or_denied" name="拦截/受限" stroke="#dc2626" strokeWidth={1.65} strokeDasharray="4 3" fill="url(#lkGradBlocked)" />
                    ) : null}
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            )}
          </section>

          {/* 开放式双栏细线排行：流量来源 / 客户端环境 */}
          <section className="dash-section-divider grid gap-8 lg:grid-cols-2 lg:gap-0 lg:divide-x lg:divide-[var(--line)]">
            <div className="flex min-w-0 flex-col lg:pr-7">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--line)] pb-3">
                <h3 className="text-[14px] font-semibold text-[var(--fg)]">流量来源</h3>
                <div className="lk-segmented lk-segmented-sm" role="tablist" aria-label="流量来源维度">
                  <button
                    type="button"
                    role="tab"
                    className="lk-segmented-item"
                    aria-selected={sourceTab === "referer"}
                    data-active={sourceTab === "referer" ? "true" : undefined}
                    onClick={() => setSourceTab("referer")}
                  >
                    来源域名
                  </button>
                  <button
                    type="button"
                    role="tab"
                    className="lk-segmented-item"
                    aria-selected={sourceTab === "utm"}
                    data-active={sourceTab === "utm" ? "true" : undefined}
                    onClick={() => setSourceTab("utm")}
                  >
                    UTM 来源
                  </button>
                </div>
              </div>
              <BreakdownCard
                title={sourceTab === "referer" ? "来源域名" : "UTM 来源"}
                items={sourceTab === "referer" ? data.referers : data.utm_sources}
                barColor={sourceTab === "referer" ? "#2563eb" : "#4f46e5"}
                headless
              />
            </div>

            <div className="flex min-w-0 flex-col border-t border-[var(--line)] pt-6 lg:border-t-0 lg:pl-7 lg:pt-0">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--line)] pb-3">
                <h3 className="text-[14px] font-semibold text-[var(--fg)]">客户端环境</h3>
                <div className="lk-segmented lk-segmented-sm" role="tablist" aria-label="客户端环境维度">
                  <button
                    type="button"
                    role="tab"
                    className="lk-segmented-item"
                    aria-selected={envTab === "device"}
                    data-active={envTab === "device" ? "true" : undefined}
                    onClick={() => setEnvTab("device")}
                  >
                    设备
                  </button>
                  <button
                    type="button"
                    role="tab"
                    className="lk-segmented-item"
                    aria-selected={envTab === "os"}
                    data-active={envTab === "os" ? "true" : undefined}
                    onClick={() => setEnvTab("os")}
                  >
                    系统
                  </button>
                  <button
                    type="button"
                    role="tab"
                    className="lk-segmented-item"
                    aria-selected={envTab === "browser"}
                    data-active={envTab === "browser" ? "true" : undefined}
                    onClick={() => setEnvTab("browser")}
                  >
                    浏览器
                  </button>
                </div>
              </div>
              <BreakdownCard
                title={envTab === "device" ? "设备类型" : envTab === "os" ? "操作系统" : "浏览器"}
                items={envTab === "device" ? data.devices : envTab === "os" ? data.oses : data.browsers}
                barColor={envTab === "device" ? "#0284c7" : envTab === "os" ? "#16a34a" : "#d97706"}
                dimKind={envTab}
                headless
              />
            </div>
          </section>

          {/* 智能分流分支分布与转化归因（R08 / R09） */}
          <section className="dash-section-divider grid gap-8 lg:grid-cols-2 lg:gap-0 lg:divide-x lg:divide-[var(--line)]">
            <div className="flex min-w-0 flex-col gap-3 lg:pr-7">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--line)] pb-3">
                <div>
                  <h3 className="text-[14px] font-semibold text-[var(--fg)]">分流分支分布</h3>
                  <p className="text-xs text-[var(--muted)]">与 CSV 导出同口径，按 route_kind 与 variant 聚合</p>
                </div>
                {canExport ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={exporting}
                    onClick={() => {
                      setExporting(true);
                      setExportMsg(null);
                      void exportAnalyticsCsv(workspaceId, {
                        from: queryBody.from,
                        to: queryBody.to,
                        group_by: "route_branch" as StatsQueryInput["group_by"],
                        ...(effectiveResourceId ? { resource_id: effectiveResourceId } : {}),
                        include_bots: includeBots,
                      })
                        .then((job) => {
                          if (job.state === "succeeded") {
                            setExportMsg({
                              tone: "ok",
                              text: "分支分布 CSV 已生成，点击右侧按钮下载。",
                              downloadUrl:
                                job.result_url ||
                                `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/jobs/${encodeURIComponent(job.id)}/download`,
                            });
                          } else {
                            setExportMsg({ tone: "ok", text: "正在生成分支分布 CSV 导出任务…" });
                            startExportPoll(job.id);
                          }
                        })
                        .catch((err) => {
                          setExportMsg({ tone: "danger", text: formatApiError(err) });
                        })
                        .finally(() => setExporting(false));
                    }}
                  >
                    导出分支 CSV
                  </Button>
                ) : null}
              </div>
              {routeBreakdownQuery.isLoading ? (
                <div className="space-y-2 py-2">
                  <Skeleton width="100%" height={20} radius={6} />
                  <Skeleton width="80%" height={20} radius={6} />
                </div>
              ) : routeBreakdownQuery.isError ? (
                <Alert tone="danger">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span>加载分支分布失败：{formatApiError(routeBreakdownQuery.error)}</span>
                    <Button type="button" size="sm" variant="secondary" onClick={() => void routeBreakdownQuery.refetch()}>
                      重试
                    </Button>
                  </div>
                </Alert>
              ) : (routeBreakdownQuery.data?.items.length ?? 0) === 0 ? (
                <p className="py-6 text-center text-xs text-[var(--muted)]">暂无数据</p>
              ) : (
                <div className="space-y-2.5">
                  {routeBreakdownQuery.data?.lowSampleMerged ? (
                    <Alert tone="info">部分样本量小于 5 的分支已合并至「其他」以保护访客隐私。</Alert>
                  ) : null}
                  {routeBreakdownQuery.data?.items.map((item) => (
                    <div key={`${item.route_kind}:${item.variant}:${item.label}`} className="space-y-1">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="truncate font-medium text-[var(--fg)]">{item.label}</span>
                        <span className="lk-tabular text-[var(--muted)]">
                          {item.count.toLocaleString()}（{formatSharePct(item.share)}）
                        </span>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-subtle)]">
                        <div
                          className="h-full rounded-full bg-[var(--brand)]"
                          style={{ width: `${clampSharePct(item.share)}%` }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="flex min-w-0 flex-col gap-3 border-t border-[var(--line)] pt-6 lg:border-t-0 lg:pl-7 lg:pt-0">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--line)] pb-3">
                <div>
                  <h3 className="text-[14px] font-semibold text-[var(--fg)]">转化归因</h3>
                  <p className="text-xs text-[var(--muted)]">仅统计受授权回传的真实目标事件，不使用点击估算或伪造</p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => void conversionSummaryQuery.refetch()}
                >
                  刷新
                </Button>
              </div>
              {conversionSummaryQuery.isLoading ? (
                <div className="space-y-2 py-2">
                  <Skeleton width="100%" height={20} radius={6} />
                  <Skeleton width="68%" height={20} radius={6} />
                </div>
              ) : conversionSummaryQuery.isError ? (
                <Alert tone="danger">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span>加载转化汇总失败：{formatApiError(conversionSummaryQuery.error)}</span>
                    <Button type="button" size="sm" variant="secondary" onClick={() => void conversionSummaryQuery.refetch()}>
                      重试
                    </Button>
                  </div>
                </Alert>
              ) : !conversionSummaryQuery.data?.has_data || conversionSummaryQuery.data.total_count === 0 ? (
                <div className="py-6 text-center">
                  <p className="text-sm font-medium text-[var(--fg)]">暂无数据</p>
                  <p className="mt-1 text-xs text-[var(--muted)]">当前时间窗内尚未收到任何受授权的目标事件回传。</p>
                </div>
              ) : (
                <div className="space-y-3 text-xs">
                  <div className="grid grid-cols-2 gap-3 rounded-[var(--radius-control)] border border-[var(--line)] bg-[var(--surface-subtle)] p-3">
                    <div>
                      <div className="text-[var(--muted)]">转化事件总数</div>
                      <div className="lk-tabular mt-0.5 text-lg font-semibold text-[var(--fg)]">
                        {conversionSummaryQuery.data.total_count.toLocaleString()}
                      </div>
                    </div>
                    <div>
                      <div className="text-[var(--muted)]">关联独立点击</div>
                      <div className="lk-tabular mt-0.5 text-lg font-semibold text-[var(--fg)]">
                        {conversionSummaryQuery.data.unique_clicks.toLocaleString()}
                      </div>
                    </div>
                  </div>
                  {conversionSummaryQuery.data.by_currency.length > 0 ? (
                    <div className="space-y-1">
                      <div className="font-medium text-[var(--fg)]">按币种汇总金额</div>
                      {conversionSummaryQuery.data.by_currency.map((c) => (
                        <div key={c.currency} className="flex justify-between gap-2">
                          <span className="text-[var(--muted)]">{c.currency}（{c.count} 笔）</span>
                          <span className="lk-tabular font-medium text-[var(--fg)]">{formatMinorCurrency(c.value_minor, c.currency)}</span>
                        </div>
                      ))}
                    </div>
                  ) : null}
                  {conversionSummaryQuery.data.low_sample_merged ? (
                    <Alert tone="info">部分转化样本量小于 5 的分支已合并至「其他」。</Alert>
                  ) : null}
                  {conversionSummaryQuery.data.by_route.length > 0 ? (
                    <div className="space-y-1">
                      <div className="font-medium text-[var(--fg)]">按分流分支</div>
                      {conversionSummaryQuery.data.by_route.map((r) => (
                        <div key={`${r.route_kind}:${r.variant}:${r.label}`} className="flex justify-between gap-2">
                          <span className="text-[var(--muted)]">{r.label}</span>
                          <span className="lk-tabular text-[var(--fg)]">{r.count}</span>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              )}
            </div>
          </section>

          {/* 热门资源榜（仅整空间模式显示，开放式标题 + 单层细线表） */}
          {!fixedResourceId ? (
            <section className="dash-section-divider space-y-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-[15px] font-semibold tracking-tight text-[var(--fg)]">热门分发资源</h3>
                <Link
                  to="/w/$slug/resources"
                  params={{ slug: workspaceSlug }}
                  className="text-xs font-medium text-[var(--brand)] no-underline hover:underline"
                >
                  管理全部资源
                </Link>
              </div>
              {data.top_resources.length === 0 ? (
                <p className="border-t border-[var(--line)] py-8 text-center text-xs text-[var(--muted)]">当前时间窗暂无热门资源记录。</p>
              ) : (
                <div className="dash-table-frame">
                  <table className="dash-table">
                    <thead>
                      <tr>
                        <th>资源名称</th>
                        <th>点击</th>
                        <th>浏览</th>
                        <th>下载</th>
                        <th>总访问</th>
                        <th>流量</th>
                        <th className="text-right">操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.top_resources.map((r) => {
                        const km = formatKindMeta(r.kind);
                        return (
                          <tr key={r.resource_id}>
                            <td>
                              <div className="flex items-center gap-2.5">
                                <span className={km.chip} aria-hidden="true">
                                  <Icon name={km.icon} size="inline" />
                                </span>
                                <div className="min-w-0">
                                  <div className="truncate font-medium text-[var(--fg)]">
                                    {r.title || r.slug}
                                  </div>
                                  <div className="lk-mono text-xs text-[var(--muted)]">
                                    /{r.slug} · {km.label}
                                  </div>
                                </div>
                              </div>
                            </td>
                            <td className="lk-tabular">{r.clicks.toLocaleString()}</td>
                            <td className="lk-tabular">{r.views.toLocaleString()}</td>
                            <td className="lk-tabular">{r.downloads.toLocaleString()}</td>
                            <td className="lk-tabular font-semibold text-[var(--fg)]">{r.total.toLocaleString()}</td>
                            <td className="lk-tabular text-xs text-[var(--muted)]">{formatBytes(r.bytes)}</td>
                            <td className="text-right">
                              <Link
                                to="/w/$slug/resources/$id"
                                params={{ slug: workspaceSlug, id: r.resource_id }}
                                className="lk-btn lk-btn-secondary lk-btn-sm no-underline"
                              >
                                查看详情
                              </Link>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          ) : null}

          {/* 近期脱敏访问流水（开放式标题 + 单层细线表） */}
          <section className="dash-section-divider space-y-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-[15px] font-semibold tracking-tight text-[var(--fg)]">近期访问流水（已脱敏）</h3>
                <p className="text-xs text-[var(--muted)]">不存储或回显访客完整 IP 地址，仅展示聚合地域与客户端环境</p>
              </div>
              <span className="lk-tabular text-xs text-[var(--muted)]">
                最近 {data.recent_events.length} 条事件
              </span>
            </div>
            {data.recent_events.length === 0 ? (
              <p className="border-t border-[var(--line)] py-8 text-center text-xs text-[var(--muted)]">暂无近期访问流水。</p>
            ) : (
              <div className="dash-table-frame">
                <table className="dash-table">
                  <thead>
                    <tr>
                      <th>时间</th>
                      {!fixedResourceId ? <th>资源</th> : null}
                      <th>类型</th>
                      <th>状态结果</th>
                      <th>地区 / 城市</th>
                      <th>设备 / 浏览器</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.recent_events.map((ev) => {
                      const om = getOutcomeMeta(ev.outcome);
                      const place = [ev.country_zh || ev.country, ev.region, ev.city]
                        .filter(Boolean)
                        .join(" · ");
                      return (
                        <tr key={ev.event_id}>
                          <td className="lk-tabular whitespace-nowrap text-xs text-[var(--muted)]">
                            {formatDateTime(ev.occurred_at)}
                          </td>
                          {!fixedResourceId ? (
                            <td className="max-w-[200px]">
                              <Link
                                to="/w/$slug/resources/$id"
                                params={{ slug: workspaceSlug, id: ev.resource_id }}
                                className="block truncate font-medium text-[var(--fg)] no-underline hover:text-[var(--brand)]"
                              >
                                {ev.title || ev.slug}
                              </Link>
                              <div className="lk-mono truncate text-[11px] text-[var(--muted)]">/{ev.slug}</div>
                            </td>
                          ) : null}
                          <td className="whitespace-nowrap text-xs text-[var(--fg)]">
                            {formatEventTypeZh(ev.event_type)}
                            {ev.is_bot ? (
                              <span className="ml-1.5 rounded-[6px] bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10.5px] text-[var(--muted)]">
                                机器人
                              </span>
                            ) : null}
                          </td>
                          <td className="whitespace-nowrap">
                            <StatusBadge
                              tone={om.tone}
                              label={om.label}
                              reason={ev.http_status > 0 ? `HTTP ${ev.http_status}` : undefined}
                            />
                          </td>
                          <td className="whitespace-nowrap text-xs text-[var(--muted)]">
                            {place || "未知"}
                          </td>
                          <td className="whitespace-nowrap text-xs text-[var(--muted)]">
                            {[
                              ev.device ? formatDimLabel(ev.device, "device") : "",
                              ev.browser ? formatDimLabel(ev.browser, "browser") : "",
                            ]
                              .filter(Boolean)
                              .join(" / ") || "未知"}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
