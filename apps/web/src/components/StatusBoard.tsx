import { useCallback, useEffect, useState } from "react";
import { Button, Skeleton, StatusBadge, type StatusTone } from "@linketic/ui";

export interface StatusComponentItem {
  id?: string;
  key?: string;
  name?: string;
  label?: string;
  status?: string;
  latency_ms?: number | null;
  detail?: string;
  message?: string;
}

export interface StatusDomainItem {
  id: string;
  hostname: string;
  purpose: string;
  region: string;
  state: string;
  verified_at?: string | null;
  updated_at?: string | null;
}

export interface PublicStatusResponse {
  checked_at?: string;
  overall?: string;
  version?: string;
  maintenance_mode?: boolean;
  components?: StatusComponentItem[];
  domains?: StatusDomainItem[];
  custom_domains_active?: number;
}

export interface StatusBoardProps {
  isLocalPreview: boolean;
}

const COMPONENT_NAME_ZH: Record<string, string> = {
  api: "控制面 API",
  core_api: "控制面 API",
  "core-api": "控制面 API",
  control_plane: "控制面 API",
  postgres: "PostgreSQL 数据库",
  postgresql: "PostgreSQL 数据库",
  database: "PostgreSQL 数据库",
  db: "PostgreSQL 数据库",
  redis: "Redis 缓存",
  cache: "Redis 缓存",
  storage: "对象存储",
  s3: "对象存储",
  object_storage: "对象存储",
  minio: "对象存储",
  worker: "后台异步队列",
  queue: "后台异步队列",
  async_worker: "后台异步队列",
  edge: "边缘访客网关",
  edge_router: "边缘访客网关",
};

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

function mapOverallStatus(overall: string | undefined, maintenanceMode?: boolean): {
  tone: StatusTone;
  icon: "ok" | "warn" | "danger" | "pending" | "info";
  label: string;
  reason?: string;
} {
  if (maintenanceMode || overall === "maintenance") {
    return {
      tone: "warn",
      icon: "warn",
      label: "系统维护中",
      reason: "平台正在执行计划内维护，部分写操作可能暂时受限",
    };
  }
  switch ((overall || "").toLowerCase()) {
    case "operational":
    case "ok":
    case "healthy":
      return {
        tone: "ok",
        icon: "ok",
        label: "所有核心组件运行正常",
      };
    case "degraded":
    case "partial":
    case "warn":
      return {
        tone: "warn",
        icon: "warn",
        label: "部分组件性能降级或待排查",
      };
    case "outage":
    case "down":
    case "error":
      return {
        tone: "danger",
        icon: "danger",
        label: "核心服务异常",
      };
    default:
      return {
        tone: "neutral",
        icon: "pending",
        label: "状态未知",
      };
  }
}

function mapComponentStatus(status: string | undefined): {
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
      return { tone: "warn", icon: "warn", label: "降级" };
    case "maintenance":
      return { tone: "warn", icon: "paused", label: "维护中" };
    case "down":
    case "error":
    case "unhealthy":
    case "unavailable":
      return { tone: "danger", icon: "danger", label: "异常" };
    case "unconfigured":
    case "disabled":
      return { tone: "neutral", icon: "info", label: "未配置" };
    default:
      return { tone: "neutral", icon: "pending", label: "未知" };
  }
}

function mapDomainPurposeZh(purpose: string): string {
  switch (purpose.toLowerCase()) {
    case "short":
      return "短链域";
    case "file":
      return "文件域";
    case "bio":
      return "主页域";
    default:
      return purpose;
  }
}

function mapRegionZh(region: string): string {
  switch (region.toLowerCase()) {
    case "global":
      return "全球区域";
    case "cn":
      return "中国内地";
    default:
      return region || "默认区域";
  }
}

function mapDomainState(state: string): {
  tone: StatusTone;
  icon: "ok" | "warn" | "danger" | "pending" | "paused";
  label: string;
} {
  switch (state.toLowerCase()) {
    case "active":
      return { tone: "ok", icon: "ok", label: "正常分发" };
    case "pending":
    case "verified":
    case "issuing":
      return { tone: "warn", icon: "pending", label: "待验证" };
    case "suspended":
    case "paused":
    case "failed":
    case "detaching":
    case "released":
      return { tone: "danger", icon: "paused", label: "已停用" };
    default:
      return { tone: "neutral", icon: "pending", label: state };
  }
}

function resolveComponentLabel(item: StatusComponentItem): string {
  const rawName = (item.label || item.name || "").trim();
  const key = (item.key || item.id || rawName).toLowerCase();
  if (COMPONENT_NAME_ZH[key]) {
    // 若后端已返回中文名称则优先保留，否则使用映射表中文
    return /[\u4e00-\u9fa5]/.test(rawName) ? rawName : COMPONENT_NAME_ZH[key];
  }
  return rawName || key || "核心组件";
}

export function StatusBoard({ isLocalPreview }: StatusBoardProps) {
  const [runtimeLocalPreview, setRuntimeLocalPreview] = useState<boolean>(isLocalPreview);
  const [data, setData] = useState<PublicStatusResponse | null>(null);
  const [phase, setPhase] = useState<"loading" | "ready" | "unavailable">("loading");
  const [refreshing, setRefreshing] = useState(false);

  // 客户端优先按运行时 window.location.hostname 与 runtime-config 判断，避免构建期未传 PUBLIC_SITE_ORIGIN 误标本地预览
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
        return;
      } catch {
        // 忽略非法 URL，保留初始值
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
      if (!json || typeof json !== "object") {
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

  const overallMeta =
    phase === "ready" && data
      ? mapOverallStatus(data.overall, data.maintenance_mode)
      : {
          tone: "neutral" as StatusTone,
          icon: "pending" as const,
          label: phase === "loading" ? "正在探测实时状态…" : "状态未知",
          reason:
            phase === "loading"
              ? undefined
              : runtimeLocalPreview
                ? "当前环境暂未连接控制面状态接口，不展示模拟可用率"
                : "实时探测数据源暂时不可达，按透明原则仅显示未知，不展示虚假可用率或 SLA",
        };

  const components = Array.isArray(data?.components) ? data.components : [];
  const domains = Array.isArray(data?.domains) ? data.domains : [];
  const activeCustomCount =
    typeof data?.custom_domains_active === "number" ? data.custom_domains_active : null;
  const healthyCount = components.filter((c) => {
    const s = (c.status || "").toLowerCase();
    return s === "operational" || s === "ok" || s === "healthy" || s === "active" || s === "configured";
  }).length;
  const avgLatency = (() => {
    const nums = components
      .map((c) => c.latency_ms)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0);
    if (nums.length === 0) return null;
    return Math.round(nums.reduce((a, b) => a + b, 0) / nums.length);
  })();

  return (
    <div className="status-board">
      {/* 顶部大厂级实时状态汇总卡片 */}
      <section className="status-hero-card" data-tone={overallMeta.tone} aria-live="polite">
        <div className="status-summary-head">
          <div className="status-summary-meta">
            <StatusBadge
              tone={overallMeta.tone}
              icon={overallMeta.icon}
              label={overallMeta.label}
              reason={overallMeta.reason}
            />
            <div className="status-meta-line">
              <span>
                最近检查：
                <strong className="lk-tabular">
                  {phase === "ready" && data?.checked_at ? formatDateTimeZh(data.checked_at) : "—"}
                </strong>
              </span>
              {phase === "ready" && data?.version ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span>
                    当前版本：<code className="lk-mono">v{data.version.replace(/^v/i, "")}</code>
                  </span>
                </>
              ) : null}
            </div>
          </div>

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

        {/* 关键指标概览 strip（加载时渲染真实骨架） */}
        <div className="status-kpi-strip">
          <div className="status-kpi-item">
            <span className="status-kpi-label">正常组件</span>
            <strong className="status-kpi-val lk-tabular">
              {phase === "loading" ? (
                <Skeleton width={64} height={22} />
              ) : phase === "ready" && components.length > 0 ? (
                `${healthyCount} / ${components.length}`
              ) : (
                "—"
              )}
            </strong>
          </div>
          <div className="status-kpi-item">
            <span className="status-kpi-label">平均探测延迟</span>
            <strong className="status-kpi-val lk-tabular">
              {phase === "loading" ? (
                <Skeleton width={60} height={22} />
              ) : avgLatency !== null ? (
                `${avgLatency} ms`
              ) : (
                "—"
              )}
            </strong>
          </div>
          <div className="status-kpi-item">
            <span className="status-kpi-label">公开分发域名</span>
            <strong className="status-kpi-val lk-tabular">
              {phase === "loading" ? (
                <Skeleton width={48} height={22} />
              ) : phase === "ready" ? (
                `${domains.length} 个`
              ) : (
                "—"
              )}
            </strong>
          </div>
          <div className="status-kpi-item">
            <span className="status-kpi-label">已激活私域</span>
            <strong className="status-kpi-val lk-tabular">
              {phase === "loading" ? (
                <Skeleton width={48} height={22} />
              ) : activeCustomCount !== null ? (
                activeCustomCount.toLocaleString("zh-CN")
              ) : (
                "—"
              )}
            </strong>
          </div>
        </div>
      </section>

      {/* 核心组件状态表 */}
      <section className="doc-card" aria-labelledby="status-components-heading">
        <div>
          <h2 id="status-components-heading" className="status-section-title">核心服务组件</h2>
          <div className="table-scroll">
            <table className="data-grid">
              <thead>
                <tr>
                  <th scope="col">组件</th>
                  <th scope="col">实时状态</th>
                  <th scope="col">响应延迟</th>
                  <th scope="col">状态说明</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>官网静态站</td>
                  <td>
                    <StatusBadge
                      tone="ok"
                      icon="ok"
                      label={runtimeLocalPreview ? "本地可访问" : "正常运行"}
                    />
                  </td>
                  <td className="num">—</td>
                  <td>
                    健康检查端点：<a href="/health">/health</a>
                  </td>
                </tr>

                {phase === "loading" ? (
                  <>
                    {[0, 1, 2, 3].map((idx) => (
                      <tr key={idx}>
                        <td><Skeleton width={120} height={15} /></td>
                        <td><Skeleton width={72} height={22} radius={999} /></td>
                        <td><Skeleton width={56} height={15} /></td>
                        <td><Skeleton width="80%" height={15} /></td>
                      </tr>
                    ))}
                  </>
                ) : phase === "ready" && components.length > 0 ? (
                  components.map((comp, idx) => {
                    const sm = mapComponentStatus(comp.status);
                    const latencyText =
                      typeof comp.latency_ms === "number" && Number.isFinite(comp.latency_ms)
                        ? `${Math.max(0, Math.round(comp.latency_ms))} ms`
                        : "—";
                    const desc = (comp.detail || comp.message || "").trim() || "由服务端实时探测返回";
                    return (
                      <tr key={comp.key || comp.id || comp.name || idx}>
                        <td>{resolveComponentLabel(comp)}</td>
                        <td>
                          <StatusBadge tone={sm.tone} icon={sm.icon} label={sm.label} />
                        </td>
                        <td className="num">{latencyText}</td>
                        <td>{desc}</td>
                      </tr>
                    );
                  })
                ) : (
                  <>
                    <tr>
                      <td>控制面 API / PostgreSQL / Redis</td>
                      <td>
                        <StatusBadge tone="neutral" icon="pending" label="未知" />
                      </td>
                      <td className="num">—</td>
                      <td>实时状态接口暂不可达，不展示模拟可用率</td>
                    </tr>
                    <tr>
                      <td>对象存储 / 后台异步队列</td>
                      <td>
                        <StatusBadge tone="neutral" icon="pending" label="未知" />
                      </td>
                      <td className="num">—</td>
                      <td>实时状态接口暂不可达，不展示虚假 SLA</td>
                    </tr>
                  </>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {/* 平台分发域名状态区块 */}
      <section className="doc-card" aria-labelledby="status-domains-heading">
        <div className="status-domains-head">
          <div>
            <h2 id="status-domains-heading" className="status-section-title" style={{ marginBottom: 4 }}>
              平台分发域名状态
            </h2>
            <p className="status-section-desc">
              实时同步运营后台托管的平台共享短链域、文件域与个人主页域；自定义租户私域仅统计已激活总数，不公开具体主机名。
            </p>
          </div>
          {activeCustomCount !== null ? (
            <div className="status-custom-pill">
              <span>已激活自定义域名</span>
              <strong className="lk-tabular">{activeCustomCount.toLocaleString("zh-CN")}</strong>
            </div>
          ) : null}
        </div>

        <div className="table-scroll">
          <table className="data-grid">
            <thead>
              <tr>
                <th scope="col">平台域名</th>
                <th scope="col">用途</th>
                <th scope="col">服务区域</th>
                <th scope="col">实时状态</th>
                <th scope="col">最近更新</th>
              </tr>
            </thead>
            <tbody>
              {phase === "loading" ? (
                <>
                  {[0, 1, 2].map((idx) => (
                    <tr key={idx}>
                      <td><Skeleton width={160} height={15} /></td>
                      <td><Skeleton width={64} height={15} /></td>
                      <td><Skeleton width={72} height={15} /></td>
                      <td><Skeleton width={76} height={22} radius={999} /></td>
                      <td><Skeleton width={120} height={15} /></td>
                    </tr>
                  ))}
                </>
              ) : phase === "unavailable" ? (
                <tr>
                  <td colSpan={5} style={{ color: "var(--muted)" }}>
                    暂无法获取实时域名列表（状态接口不可达）。恢复连接后点击「刷新状态」即可同步最新域名状态。
                  </td>
                </tr>
              ) : domains.length === 0 ? (
                <tr>
                  <td colSpan={5} style={{ color: "var(--muted)" }}>
                    当前尚未配置公开展示的平台共享分发域名。
                  </td>
                </tr>
              ) : (
                domains.map((dom) => {
                  const ds = mapDomainState(dom.state);
                  return (
                    <tr key={dom.id || dom.hostname}>
                      <td>
                        <code className="lk-mono" style={{ fontWeight: 600 }}>
                          {dom.hostname}
                        </code>
                      </td>
                      <td>{mapDomainPurposeZh(dom.purpose)}</td>
                      <td>{mapRegionZh(dom.region)}</td>
                      <td>
                        <StatusBadge tone={ds.tone} icon={ds.icon} label={ds.label} />
                      </td>
                      <td className="num" style={{ color: "var(--muted)", fontSize: 13 }}>
                        {formatDateTimeZh(dom.updated_at || dom.verified_at)}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        <p style={{ margin: 0, fontSize: 13, color: "var(--muted)" }}>
          依据透明原则，所有状态均来自实时探测结果；当探测源不可用时仅显示「状态未知」，绝不虚构可用率或 SLA。若遇到异常链接或疑似滥用，请前往{" "}
          <a href="/abuse">举报入口</a>。
        </p>
      </section>
    </div>
  );
}
