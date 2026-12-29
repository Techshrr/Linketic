import { useCallback, useEffect, useMemo, useState } from "react";
import { Button, Skeleton, StatusBadge, type StatusTone } from "@linketic/ui";

export interface HeartbeatSample {
  status?: string;
  latency_ms?: number | null;
  checked_at?: string;
  detail?: string;
}

export interface StatusComponentItem {
  id?: string;
  key?: string;
  name?: string;
  label?: string;
  status?: string;
  latency_ms?: number | null;
  avg_latency_ms?: number | null;
  detail?: string;
  message?: string;
  heartbeats?: HeartbeatSample[];
}

export interface StatusDomainItem {
  id?: string;
  key?: string;
  hostname: string;
  purpose?: string;
  region?: string;
  state?: string;
  status?: string;
  latency_ms?: number | null;
  avg_latency_ms?: number | null;
  verified_at?: string | null;
  updated_at?: string | null;
  heartbeats?: HeartbeatSample[];
}

export interface PublicStatusResponse {
  checked_at?: string;
  overall?: string;
  version?: string;
  maintenance_mode?: boolean;
  external_status_url?: string;
  components?: StatusComponentItem[];
  domains?: StatusDomainItem[];
  custom_domains_active?: number;
}

export interface StatusBoardProps {
  isLocalPreview: boolean;
}

type FilterKey = "all" | "ok" | "warn" | "danger" | "unconfigured";

const HEARTBEAT_SLOTS = 48;

const COMPONENT_NAME_ZH: Record<string, string> = {
  "svc:web": "官网与文档",
  web: "官网与文档",
  "svc:app": "用户控制台",
  app: "用户控制台",
  dashboard: "用户控制台",
  "svc:api": "核心接口",
  api: "核心接口",
  core_api: "核心接口",
  "core-api": "核心接口",
  control_plane: "核心接口",
  "svc:edge": "短链边缘",
  edge: "短链边缘",
  edge_router: "短链边缘",
  "svc:files": "文件分发",
  files: "文件分发",
  storage: "文件分发",
  s3: "文件分发",
  object_storage: "文件分发",
  minio: "文件分发",
  "svc:mail": "事务邮件",
  mail: "事务邮件",
  smtp: "事务邮件",
  postgres: "核心数据服务",
  postgresql: "核心数据服务",
  database: "核心数据服务",
  db: "核心数据服务",
  redis: "高速缓存服务",
  cache: "高速缓存服务",
  worker: "异步任务服务",
  queue: "异步任务服务",
  async_worker: "异步任务服务",
};

function sanitizeExternalUrl(raw?: string): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
  } catch {
    return null;
  }
  return null;
}

function formatDateTimeZh(iso: string | null | undefined): string {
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

function formatShortTimeZh(iso: string | null | undefined): string {
  if (!iso) return "最新采样";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(d);
}

function normalizeStatusCategory(status?: string): Exclude<FilterKey, "all"> {
  switch ((status || "").toLowerCase()) {
    case "operational":
    case "ok":
    case "healthy":
    case "active":
    case "configured":
      return "ok";
    case "degraded":
    case "slow":
    case "backlog":
    case "warn":
    case "warning":
    case "maintenance":
    case "pending":
    case "verified":
    case "issuing":
      return "warn";
    case "down":
    case "error":
    case "unhealthy":
    case "unavailable":
    case "suspended":
    case "paused":
    case "failed":
    case "detaching":
    case "released":
      return "danger";
    case "unconfigured":
    case "disabled":
    default:
      return "unconfigured";
  }
}

function mapOverallStatus(overall: string | undefined, maintenanceMode?: boolean): {
  tone: StatusTone;
  label: string;
  reason?: string;
} {
  if (maintenanceMode || overall === "maintenance") {
    return {
      tone: "warn",
      label: "平台维护中",
      reason: "正在执行计划内升级或维护，部分写操作可能暂时受限",
    };
  }
  switch ((overall || "").toLowerCase()) {
    case "operational":
    case "ok":
    case "healthy":
      return {
        tone: "ok",
        label: "全部核心服务运行正常",
      };
    case "degraded":
    case "partial":
    case "warn":
      return {
        tone: "warn",
        label: "部分服务出现波动",
      };
    case "outage":
    case "down":
    case "error":
      return {
        tone: "danger",
        label: "部分核心服务异常",
      };
    default:
      return {
        tone: "neutral",
        label: "状态未知",
      };
  }
}

function mapItemStatusBadge(status?: string): {
  tone: StatusTone;
  icon: "ok" | "warn" | "danger" | "pending" | "paused" | "info";
  label: string;
} {
  switch ((status || "").toLowerCase()) {
    case "operational":
    case "ok":
    case "healthy":
    case "active":
    case "configured":
      return { tone: "ok", icon: "ok", label: "正常" };
    case "degraded":
    case "slow":
    case "backlog":
    case "warn":
    case "warning":
      return { tone: "warn", icon: "warn", label: "波动" };
    case "maintenance":
      return { tone: "warn", icon: "paused", label: "维护中" };
    case "pending":
    case "verified":
    case "issuing":
      return { tone: "warn", icon: "pending", label: "配置中" };
    case "down":
    case "error":
    case "unhealthy":
    case "unavailable":
    case "suspended":
    case "paused":
    case "failed":
    case "detaching":
    case "released":
      return { tone: "danger", icon: "danger", label: "异常" };
    case "unconfigured":
    case "disabled":
      return { tone: "neutral", icon: "info", label: "未配置" };
    default:
      return { tone: "neutral", icon: "pending", label: "未知" };
  }
}

function mapDomainPurposeZh(purpose?: string): string {
  switch ((purpose || "").toLowerCase()) {
    case "short":
      return "短链分发";
    case "file":
      return "文件分发";
    case "bio":
      return "个人主页";
    default:
      return purpose || "平台域名";
  }
}

function mapRegionZh(region?: string): string {
  switch ((region || "").toLowerCase()) {
    case "global":
      return "全球节点";
    case "cn":
      return "中国内地";
    default:
      return region || "默认区域";
  }
}

function resolveComponentLabel(item: StatusComponentItem): string {
  const rawName = (item.label || item.name || "").trim();
  const key = (item.key || item.id || rawName).toLowerCase();
  if (rawName && /[\u4e00-\u9fa5]/.test(rawName)) {
    return rawName;
  }
  if (COMPONENT_NAME_ZH[key]) {
    return COMPONENT_NAME_ZH[key];
  }
  return rawName || key || "核心服务";
}

function isUnconfiguredStatus(status?: string): boolean {
  return (status || "").trim().toLowerCase() === "unconfigured";
}

function isValidLatency(value: unknown, status?: string): value is number {
  if (isUnconfiguredStatus(status)) return false;
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function formatLatencyMs(value: unknown, status?: string): string {
  if (!isValidLatency(value, status)) return "—";
  const rounded = Math.round(value);
  return rounded > 0 ? `${rounded} ms` : "—";
}

function computeAvgLatency(
  explicit: number | null | undefined,
  fallback: number | null | undefined,
  heartbeats: HeartbeatSample[],
  status?: string,
): number | null {
  if (isUnconfiguredStatus(status)) return null;
  if (isValidLatency(explicit, status)) {
    const rounded = Math.round(explicit);
    return rounded > 0 ? rounded : null;
  }
  if (isValidLatency(fallback, status)) {
    const rounded = Math.round(fallback);
    return rounded > 0 ? rounded : null;
  }
  const nums = heartbeats
    .filter((h) => isValidLatency(h.latency_ms, h.status ?? status))
    .map((h) => h.latency_ms as number);
  if (nums.length === 0) return null;
  const avg = Math.round(nums.reduce((a, b) => a + b, 0) / nums.length);
  return avg > 0 ? avg : null;
}

function normalizeHeartbeats(
  rawHeartbeats: HeartbeatSample[] | undefined,
  fallbackStatus: string | undefined,
  fallbackLatency: number | null | undefined,
  fallbackCheckedAt: string | null | undefined,
  fallbackDetail?: string,
): HeartbeatSample[] {
  if (Array.isArray(rawHeartbeats) && rawHeartbeats.length > 0) {
    return rawHeartbeats.slice(-HEARTBEAT_SLOTS);
  }
  // 严禁伪造历史绿柱：无历史采样时仅保留当前 1 条真实状态，其余历史槽位如实置空
  return [
    {
      status: fallbackStatus || "unknown",
      latency_ms: isValidLatency(fallbackLatency, fallbackStatus) ? fallbackLatency : null,
      checked_at: fallbackCheckedAt || undefined,
      detail: fallbackDetail,
    },
  ];
}

/**
 * 通栏 48 柱高密度心跳状态条：
 * 右对齐真实采样（最右为最新采样），尚未积累的早期时段以中性空槽如实占位，悬停/聚焦实时回显时间与延迟。
 */
function HeartbeatStrip({ samples }: { samples: HeartbeatSample[] }) {
  const [hoveredSlot, setHoveredSlot] = useState<number | null>(null);
  const emptyCount = Math.max(0, HEARTBEAT_SLOTS - samples.length);
  const slots: Array<HeartbeatSample | null> = useMemo(
    () => [
      ...Array.from<null>({ length: emptyCount }).fill(null),
      ...samples.slice(-HEARTBEAT_SLOTS),
    ],
    [emptyCount, samples],
  );

  const activeSample = hoveredSlot !== null ? slots[hoveredSlot] : null;
  const isAccumulating = samples.length < 5;

  return (
    <div className="status-hb-block">
      <div
        className="status-hb-track"
        role="list"
        aria-label={`近 ${HEARTBEAT_SLOTS} 个采样槽位，含 ${samples.length} 次真实采样记录`}
      >
        {slots.map((sample, idx) => {
          if (!sample) {
            return (
              <span
                key={`empty-${idx}`}
                role="listitem"
                className="status-hb-bar is-empty"
                title="暂无该时段历史采样"
                aria-label="暂无该时段历史采样"
              />
            );
          }
          const cat = normalizeStatusCategory(sample.status);
          const statusLabel = mapItemStatusBadge(sample.status).label;
          const latency = formatLatencyMs(sample.latency_ms, sample.status);
          const tip = `${formatShortTimeZh(sample.checked_at)} · ${statusLabel} · ${latency}`;
          return (
            <button
              key={`${sample.checked_at || idx}-${idx}`}
              type="button"
              role="listitem"
              className={`status-hb-bar is-${cat}`}
              aria-label={tip}
              title={tip}
              onMouseEnter={() => setHoveredSlot(idx)}
              onMouseLeave={() => setHoveredSlot(null)}
              onFocus={() => setHoveredSlot(idx)}
              onBlur={() => setHoveredSlot(null)}
            />
          );
        })}
      </div>
      <div className="status-hb-meta">
        <span>
          {activeSample ? (
            <strong className="lk-tabular">
              {formatShortTimeZh(activeSample.checked_at)} ·{" "}
              {mapItemStatusBadge(activeSample.status).label} ·{" "}
              {formatLatencyMs(activeSample.latency_ms, activeSample.status)}
            </strong>
          ) : isAccumulating ? (
            `采样积累中（当前 ${samples.length} / ${HEARTBEAT_SLOTS} 条真实记录）`
          ) : (
            `最近 ${samples.length} 次真实采样`
          )}
        </span>
        <span className="lk-tabular">{samples.length > 1 ? "较早至最新" : "最新"}</span>
      </div>
    </div>
  );
}

function StatusLedgerRowSkeleton({ count }: { count: number }) {
  return (
    <div className="status-ledger-list" aria-hidden="true">
      {Array.from({ length: count }, (_, idx) => (
        <div key={idx} className="gatus-card">
          <div className="status-row-top">
            <div className="status-row-identity">
              <Skeleton width={idx % 2 === 0 ? 112 : 138} height={18} radius={5} />
              <Skeleton width={idx % 2 === 0 ? 164 : 132} height={13} radius={5} />
            </div>
            <div className="status-row-right">
              <Skeleton width={52} height={14} radius={5} />
              <Skeleton width={54} height={22} radius={6} />
            </div>
          </div>
          <div className="status-hb-block">
            <Skeleton width="100%" height={28} radius={4} />
            <div className="status-hb-meta">
              <Skeleton width={136} height={12} radius={4} />
              <Skeleton width={48} height={12} radius={4} />
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

export function StatusBoard({ isLocalPreview }: StatusBoardProps) {
  const [runtimeLocalPreview, setRuntimeLocalPreview] = useState<boolean>(isLocalPreview);
  const [data, setData] = useState<PublicStatusResponse | null>(null);
  const [phase, setPhase] = useState<"loading" | "ready" | "unavailable">("loading");
  const [refreshing, setRefreshing] = useState(false);
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<FilterKey>("all");

  useEffect(() => {
    const isLocalHost = (host: string): boolean => {
      const h = host.trim().toLowerCase();
      return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
    };

    const currentHost = typeof window !== "undefined" ? window.location.hostname : "";
    if (currentHost) {
      setRuntimeLocalPreview(isLocalHost(currentHost));
      return;
    }

    const rcWebOrigin = (
      window as Window & { __LINKETIC_CONFIG__?: { webOrigin?: string } }
    ).__LINKETIC_CONFIG__?.webOrigin;
    if (typeof rcWebOrigin === "string" && rcWebOrigin.trim()) {
      try {
        setRuntimeLocalPreview(isLocalHost(new URL(rcWebOrigin.trim()).hostname));
      } catch {
        // 忽略非法 URL
      }
    }
  }, []);

  const loadStatus = useCallback(async (isManual = false) => {
    if (isManual) setRefreshing(true);
    try {
      const res = await fetch("/api/v1/status", {
        method: "GET",
        cache: "no-store",
        headers: { Accept: "application/json" },
      });
      if (!res.ok) {
        setData(null);
        setPhase("unavailable");
        return;
      }
      const json = (await res.json()) as PublicStatusResponse;
      if (
        !json ||
        !Array.isArray(json.components) ||
        json.components.length === 0 ||
        json.components.some((c) => !c || typeof c.status !== "string")
      ) {
        setData(null);
        setPhase("unavailable");
        return;
      }
      setData(json);
      setPhase("ready");
    } catch {
      setData(null);
      setPhase("unavailable");
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadStatus(false);
  }, [loadStatus]);

  const rawComponents = Array.isArray(data?.components) ? data.components : [];
  const rawDomains = Array.isArray(data?.domains) ? data.domains : [];
  const externalStatusUrl = sanitizeExternalUrl(data?.external_status_url);
  const activeCustomCount =
    typeof data?.custom_domains_active === "number" ? data.custom_domains_active : null;

  const trimmedQuery = query.trim().toLowerCase();

  const filteredComponents = useMemo(() => {
    return rawComponents.filter((comp) => {
      const cat = normalizeStatusCategory(comp.status);
      if (statusFilter !== "all" && cat !== statusFilter) return false;
      if (!trimmedQuery) return true;
      const hay = `${resolveComponentLabel(comp)} ${comp.key || ""} ${comp.detail || ""} ${comp.message || ""}`.toLowerCase();
      return hay.includes(trimmedQuery);
    });
  }, [rawComponents, statusFilter, trimmedQuery]);

  const filteredDomains = useMemo(() => {
    return rawDomains.filter((dom) => {
      const latestSampleStatus =
        Array.isArray(dom.heartbeats) && dom.heartbeats.length > 0
          ? dom.heartbeats[dom.heartbeats.length - 1]?.status
          : undefined;
      const cat = normalizeStatusCategory(dom.status || latestSampleStatus || dom.state);
      if (statusFilter !== "all" && cat !== statusFilter) return false;
      if (!trimmedQuery) return true;
      const hay = `${dom.hostname} ${mapDomainPurposeZh(dom.purpose)} ${mapRegionZh(dom.region)}`.toLowerCase();
      return hay.includes(trimmedQuery);
    });
  }, [rawDomains, statusFilter, trimmedQuery]);

  const activeComponents = rawComponents.filter((c) => !isUnconfiguredStatus(c.status));
  const healthyCount = activeComponents.filter((c) => normalizeStatusCategory(c.status) === "ok").length;
  const avgLatency = (() => {
    const nums = activeComponents
      .map((c) => computeAvgLatency(c.avg_latency_ms, c.latency_ms, c.heartbeats ?? [], c.status))
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0);
    if (nums.length === 0) return null;
    return Math.round(nums.reduce((a, b) => a + b, 0) / nums.length);
  })();

  const overallMeta = (() => {
    if (phase !== "ready" || !data) {
      return {
        tone: "neutral" as StatusTone,
        label: phase === "loading" ? "正在同步服务运行状态…" : "状态暂不可用",
        reason:
          phase === "loading"
            ? undefined
            : runtimeLocalPreview
              ? "当前环境暂未连接状态探测接口，请稍后刷新重试"
              : "实时状态数据源暂时不可达，请稍后刷新重试",
      };
    }
    const base = mapOverallStatus(data.overall, data.maintenance_mode);
    if (
      !data.maintenance_mode &&
      activeComponents.length > 0 &&
      healthyCount < activeComponents.length &&
      base.tone === "ok"
    ) {
      return {
        tone: "warn" as StatusTone,
        label: "部分服务出现波动",
        reason: undefined,
      };
    }
    return base;
  })();

  return (
    <div className="status-ledger-board">
      {/* 顶部开放式实时状态主视觉区（无盒状边框，1px 通栏架构线收束） */}
      <section className="status-editorial-hero" aria-live="polite">
        <div className="status-hero-primary">
          <div className="status-hero-status-row">
            <span
              className="status-pulse-beacon"
              data-tone={overallMeta.tone}
              aria-hidden="true"
            >
              <span className="status-pulse-ring" />
              <span className="status-pulse-core" />
            </span>
            <h2 className="status-hero-headline">{overallMeta.label}</h2>
          </div>

          {overallMeta.reason ? (
            <p className="status-hero-reason">{overallMeta.reason}</p>
          ) : null}

          <div className="status-metrics-inline">
            <span className="status-metric-item">
              <span>最近采样</span>
              <strong className="lk-tabular">
                {phase === "ready" && data?.checked_at ? formatDateTimeZh(data.checked_at) : "—"}
              </strong>
            </span>
            {phase === "ready" && activeComponents.length > 0 ? (
              <span className="status-metric-item">
                <span>核心服务正常</span>
                <strong className="lk-tabular">
                  {healthyCount} / {activeComponents.length}
                </strong>
              </span>
            ) : null}
            {avgLatency !== null ? (
              <span className="status-metric-item">
                <span>平均延迟</span>
                <strong className="lk-tabular">{avgLatency} ms</strong>
              </span>
            ) : null}
          </div>
        </div>

        {/* 右侧紧凑搜索、状态筛选与刷新控制 */}
        <div className="status-hero-controls">
          <div className="status-search-wrap">
            <svg
              className="status-search-icon"
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              focusable="false"
            >
              <circle cx="11" cy="11" r="8" />
              <path d="m21 21-4.3-4.3" />
            </svg>
            <input
              type="search"
              className="lk-input status-compact-search"
              placeholder="搜索服务或域名…"
              aria-label="搜索服务或域名"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>

          <select
            className="lk-select status-compact-filter"
            aria-label="按运行状态筛选"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as FilterKey)}
          >
            <option value="all">全部状态</option>
            <option value="ok">正常</option>
            <option value="warn">波动 / 维护中</option>
            <option value="danger">异常</option>
            <option value="unconfigured">未配置</option>
          </select>

          {externalStatusUrl ? (
            <a
              href={externalStatusUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="lk-btn lk-btn-secondary lk-btn-sm"
            >
              <span className="lk-btn-label">独立探针面板</span>
            </a>
          ) : null}

          <Button
            variant="secondary"
            size="sm"
            pending={refreshing || phase === "loading"}
            loadingLabel="刷新中…"
            onClick={() => void loadStatus(true)}
          >
            刷新状态
          </Button>
        </div>
      </section>

      {/* 核心服务：单层无框通栏台账列表 */}
      <section className="status-ledger-section" aria-labelledby="status-components-heading">
        <div className="status-ledger-head">
          <div>
            <h2 id="status-components-heading" className="status-ledger-heading">
              核心服务
            </h2>
            <p className="status-ledger-desc">
              面向访客与客户的核心在线能力，基于真实心跳采样记录呈现。
            </p>
          </div>
        </div>

        {phase === "loading" ? (
          <StatusLedgerRowSkeleton count={5} />
        ) : phase === "unavailable" ? (
          <div className="status-ledger-empty">
            实时状态接口暂时不可达，请稍后点击「刷新状态」重试。
          </div>
        ) : filteredComponents.length === 0 ? (
          <div className="status-ledger-empty">没有符合当前搜索或筛选条件的核心服务。</div>
        ) : (
          <div className="status-ledger-list">
            {filteredComponents.map((comp, idx) => {
              const sm = mapItemStatusBadge(comp.status);
              const samples = normalizeHeartbeats(
                comp.heartbeats,
                comp.status,
                comp.latency_ms,
                data?.checked_at,
                comp.detail || comp.message,
              );
              const latency = computeAvgLatency(
                comp.avg_latency_ms,
                comp.latency_ms,
                samples,
                comp.status,
              );
              const desc = (comp.detail || comp.message || "").trim();
              return (
                <article
                  key={comp.key || comp.id || comp.name || idx}
                  className="gatus-card"
                >
                  <div className="status-row-top">
                    <div className="status-row-identity">
                      <h3 className="status-row-name">{resolveComponentLabel(comp)}</h3>
                      {desc ? <span className="status-row-sub">{desc}</span> : null}
                    </div>
                    <div className="status-row-right">
                      <span className="status-row-latency lk-tabular">
                        {latency !== null ? `${latency} ms` : "—"}
                      </span>
                      <StatusBadge tone={sm.tone} icon={sm.icon} label={sm.label} />
                    </div>
                  </div>
                  <HeartbeatStrip samples={samples} />
                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* 官方分发域名：单层无框通栏台账列表 */}
      <section className="status-ledger-section" aria-labelledby="status-domains-heading">
        <div className="status-ledger-head">
          <div>
            <h2 id="status-domains-heading" className="status-ledger-heading">
              官方分发域名
            </h2>
            <p className="status-ledger-desc">
              平台托管的公共短链、文件与主页分发域名可用性监控；租户自定义域名仅展示已激活总数。
            </p>
          </div>
          {activeCustomCount !== null ? (
            <div className="status-custom-stat">
              <span>已激活自定义域名</span>
              <strong className="lk-tabular">{activeCustomCount.toLocaleString("zh-CN")}</strong>
            </div>
          ) : null}
        </div>

        {phase === "loading" ? (
          <StatusLedgerRowSkeleton count={3} />
        ) : phase === "unavailable" ? (
          <div className="status-ledger-empty">
            暂无法获取官方分发域名状态，恢复连接后请点击「刷新状态」同步。
          </div>
        ) : rawDomains.length === 0 ? (
          <div className="status-ledger-empty">当前尚未配置公开展示的官方分发域名。</div>
        ) : filteredDomains.length === 0 ? (
          <div className="status-ledger-empty">没有符合当前搜索或筛选条件的分发域名。</div>
        ) : (
          <div className="status-ledger-list">
            {filteredDomains.map((dom, idx) => {
              const latestSampleStatus =
                Array.isArray(dom.heartbeats) && dom.heartbeats.length > 0
                  ? dom.heartbeats[dom.heartbeats.length - 1]?.status
                  : undefined;
              const rawStatus = dom.status || latestSampleStatus || dom.state;
              const ds = mapItemStatusBadge(rawStatus);
              const samples = normalizeHeartbeats(
                dom.heartbeats,
                rawStatus,
                dom.latency_ms,
                dom.updated_at || dom.verified_at || data?.checked_at,
              );
              const latency = computeAvgLatency(
                dom.avg_latency_ms,
                dom.latency_ms,
                samples,
                rawStatus,
              );
              return (
                <article
                  key={dom.id || dom.key || dom.hostname || idx}
                  className="gatus-card"
                >
                  <div className="status-row-top">
                    <div className="status-row-identity">
                      <h3 className="status-row-name lk-mono">{dom.hostname}</h3>
                      <span className="status-row-sub">
                        {mapDomainPurposeZh(dom.purpose)} · {mapRegionZh(dom.region)}
                      </span>
                    </div>
                    <div className="status-row-right">
                      <span className="status-row-latency lk-tabular">
                        {latency !== null ? `${latency} ms` : "—"}
                      </span>
                      <StatusBadge tone={ds.tone} icon={ds.icon} label={ds.label} />
                    </div>
                  </div>
                  <HeartbeatStrip samples={samples} />
                </article>
              );
            })}
          </div>
        )}
      </section>

      <p className="status-ledger-footnote">
        探测数据由平台节点定时采集，客观反映近期服务可用性与响应延迟。如您遇到异常链接，请前往{" "}
        <a href="/abuse">举报入口</a> 提交核查。
      </p>
    </div>
  );
}
