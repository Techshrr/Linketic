import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Alert,
  Icon,
  KpiStripSkeleton,
  ListSkeleton,
  Skeleton,
  StatusBadge,
  type IconName,
} from "@linketic/ui";
import { AdminShell } from "../components/AdminShell";
import { formatActorKind, formatAuditEvent, formatObjectKind } from "../lib/auditLabels";
import { useStaffAuth, type StaffRole } from "../lib/staffAuth";
import { staffFetch } from "../lib/staffClient";
import { canAccessRoles } from "../lib/staffRbac";

interface OverviewResponse {
  kpis: {
    users_total: number;
    users_active: number;
    workspaces_total: number;
    resources_total: number;
    resources_active: number;
    domains_custom: number;
    domains_active: number;
    tickets_open: number;
    tickets_pending_approval: number;
    reports_pending: number;
    appeals_pending: number;
    invoices_paid_count: number;
    invoices_paid_minor: number;
    invoices_paid_cny_minor?: number;
    invoices_paid_usd_minor?: number;
    mail_sent_24h: number;
    mail_failed_24h: number;
    flags_enabled: number;
  };
  settings_summary: {
    brand_name: string;
    allow_registration: boolean;
    captcha_provider: string;
    mail_mode: string;
    billing_mode: string;
    legal_published_count: number;
    allow_indexing?: boolean;
    seo_title?: string;
    domain_mode?: string;
    threat_mode?: string;
    tickets_enabled?: boolean;
    maintenance_mode?: boolean;
  };
  recent_audit: Array<{
    id: string;
    actor_kind: string;
    event: string;
    object_kind: string;
    created_at: string;
  }>;
  recent_tickets: Array<{
    id: string;
    ticket_no: string;
    title: string;
    category: string;
    priority: string;
    status: string;
    updated_at: string;
  }>;
}

const CAPTCHA_ZH: Record<string, string> = {
  builtin: "内置验证码",
  turnstile: "Turnstile",
  recaptcha: "reCAPTCHA",
  hcaptcha: "hCaptcha",
  geetest: "极验 v4",
  live: "在线校验",
  fixture: "模拟",
  mock: "模拟",
  fake: "模拟",
  disabled: "已停用",
  none: "未启用",
};

const MAIL_MODE_ZH: Record<string, string> = {
  smtp: "SMTP",
  ses: "AWS SES",
  mailpit: "Mailpit",
  live: "在线发送",
  fixture: "模拟",
  mock: "模拟",
  fake: "模拟",
  disabled: "已停用",
  off: "已停用",
};

const BILLING_MODE_ZH: Record<string, string> = {
  stripe: "Stripe",
  sandbox: "沙箱",
  live: "正式计费",
  fixture: "本地模拟",
  mock: "本地模拟",
  fake: "本地模拟",
  disabled: "已停用",
  off: "已停用",
};

const DOMAIN_MODE_ZH: Record<string, string> = {
  caddy: "Caddy",
  cloudflare: "Cloudflare",
  live: "在线解析",
  fixture: "模拟",
  mock: "模拟",
  fake: "模拟",
  disabled: "已停用",
  off: "已停用",
};

const THREAT_MODE_ZH: Record<string, string> = {
  webrisk: "Web Risk",
  safe_browsing: "安全浏览",
  safebrowsing: "安全浏览",
  live: "实时检测",
  online: "在线扫描",
  fixture: "模拟",
  mock: "模拟",
  fake: "模拟",
  disabled: "已停用",
  off: "已停用",
  none: "未启用",
};

function formatModeLabel(
  map: Record<string, string>,
  raw: string | undefined,
  fallback = "已配置",
): string {
  if (!raw) return "—";
  const key = raw.trim().toLowerCase();
  if (!key) return "—";
  return map[key] ?? fallback;
}

const TICKET_STATUS_META: Record<
  string,
  { label: string; tone: "neutral" | "brand" | "ok" | "warn" | "danger" }
> = {
  open: { label: "待受理", tone: "warn" },
  in_progress: { label: "处理中", tone: "brand" },
  pending_approval: { label: "待审批", tone: "warn" },
  approved: { label: "已批准", tone: "ok" },
  rejected: { label: "已驳回", tone: "danger" },
  resolved: { label: "已解决", tone: "ok" },
  closed: { label: "已关闭", tone: "neutral" },
};

type ChipTone = "blue" | "green" | "amber" | "red" | "purple";

interface KpiCellDef {
  label: string;
  value: string;
  sub: string;
  to:
    | "/users"
    | "/workspaces"
    | "/resources"
    | "/domains"
    | "/tickets"
    | "/reports"
    | "/invoices"
    | "/mail";
  allowedRoles?: readonly StaffRole[];
  icon: IconName;
  tone: ChipTone;
}

function formatMoney(minor: number | null | undefined, currency: "CNY" | "USD" = "CNY"): string {
  const sym = currency === "USD" ? "$" : "¥";
  return `${sym}${(numVal(minor) / 100).toLocaleString("zh-CN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatPaidRevenueSub(kpis: OverviewResponse["kpis"]): string {
  const hasCny = typeof kpis.invoices_paid_cny_minor === "number";
  const hasUsd = typeof kpis.invoices_paid_usd_minor === "number";
  if (hasCny || hasUsd) {
    const cny = numVal(kpis.invoices_paid_cny_minor);
    const usd = numVal(kpis.invoices_paid_usd_minor);
    const parts: string[] = [];
    if (cny !== 0 || usd === 0) parts.push(formatMoney(cny, "CNY"));
    if (usd !== 0) parts.push(formatMoney(usd, "USD"));
    return `净实付 ${parts.join(" · ")}`;
  }
  return `累计 ${formatMoney(kpis.invoices_paid_minor, "CNY")}`;
}

function formatTime(iso: string | undefined): string {
  if (!iso) return "—";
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

function numVal(v: number | null | undefined): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function fmtInt(v: number | null | undefined): string {
  return numVal(v).toLocaleString("zh-CN");
}

interface SystemHealthResponse {
  postgres?: { status?: string; ok?: boolean; latency_ms?: number; detail?: string };
  redis?: { status?: string; ok?: boolean; latency_ms?: number; detail?: string };
  minio?: { status?: string; ok?: boolean; configured?: boolean; detail?: string };
  storage?: { status?: string; ok?: boolean; configured?: boolean; detail?: string };
  outbox?: {
    pending?: number;
    due_pending?: number;
    stale_pending?: number;
    retrying?: number;
    failed?: number;
    backlog?: number;
  };
  worker?: { status?: string; probes_total?: number; probes_healthy?: number; probes_degraded?: number; last_checked_at?: string };
  probes?: {
    total?: number;
    total_samples?: number;
    target_count?: number;
    targets_total?: number;
    targets_healthy?: number;
    healthy?: number;
    degraded?: number;
    down?: number;
    last_checked_at?: string;
  };
}

function resolveHealthTone(
  ok: boolean | undefined,
  status: string | undefined,
): { label: string; tone: "ok" | "warn" | "danger" | "neutral" } {
  const s = (status ?? "").toLowerCase();
  if (s === "operational" || s === "healthy" || s === "ok" || s === "configured" || ok === true) {
    return { label: "正常", tone: "ok" };
  }
  if (s === "unconfigured" || s === "disabled") {
    return { label: "未配置", tone: "neutral" };
  }
  if (s === "degraded" || s === "warning") {
    return { label: "降级", tone: "warn" };
  }
  if (s === "down" || s === "error" || s === "failed" || ok === false) {
    return { label: "异常", tone: "danger" };
  }
  return { label: "未知状态", tone: "neutral" };
}

export function OverviewPage() {
  const { staff, role } = useStaffAuth();
  const canViewHealth = canAccessRoles(role, ["ops", "security"]);
  const canViewAudit = canAccessRoles(role, ["security"]);
  const canViewGeneralSettings = canAccessRoles(role, ["security"]);
  const canViewSeoSettings = canAccessRoles(role, ["ops", "security"]);
  const displayName = staff
    ? staff.label || staff.display_name || staff.email || "授权员工"
    : "授权员工";

  const overviewQuery = useQuery({
    queryKey: ["staff", role ?? "anon", "overview"],
    queryFn: () => staffFetch<OverviewResponse>("/api/v1/staff/overview"),
    enabled: Boolean(staff),
    staleTime: 30_000,
  });

  const healthQuery = useQuery({
    queryKey: ["staff", role ?? "anon", "system-health"],
    queryFn: () => staffFetch<SystemHealthResponse>("/api/v1/staff/system/health"),
    enabled: Boolean(staff) && canViewHealth,
    staleTime: 30_000,
  });

  const kpis = overviewQuery.data?.kpis;
  const summary = overviewQuery.data?.settings_summary;
  const recentTickets = overviewQuery.data?.recent_tickets ?? [];
  const recentAudit = (overviewQuery.data?.recent_audit ?? []).slice(0, 5);
  const allAuditCount = overviewQuery.data?.recent_audit?.length ?? 0;

  const ticketsPending = kpis
    ? numVal(kpis.tickets_open) + numVal(kpis.tickets_pending_approval)
    : 0;

  const primaryKpis: KpiCellDef[] = kpis
    ? [
        {
          label: "注册用户",
          value: fmtInt(kpis.users_total),
          sub: `活跃 ${fmtInt(kpis.users_active)}`,
          to: "/users",
          allowedRoles: ["support", "security"],
          icon: "team",
          tone: "blue",
        },
        {
          label: "工作空间",
          value: fmtInt(kpis.workspaces_total),
          sub: `启用功能开关 ${fmtInt(kpis.flags_enabled)} 项`,
          to: "/workspaces",
          allowedRoles: ["support", "security", "finance"],
          icon: "bio",
          tone: "purple",
        },
        {
          label: "有效资源",
          value: fmtInt(kpis.resources_total),
          sub: `正常分发 ${fmtInt(kpis.resources_active)}`,
          to: "/resources",
          allowedRoles: ["review", "security"],
          icon: "url",
          tone: "green",
        },
        {
          label: "自定义域名",
          value: fmtInt(kpis.domains_custom),
          sub: `已激活 ${fmtInt(kpis.domains_active)}`,
          to: "/domains",
          allowedRoles: ["ops"],
          icon: "domain",
          tone: "blue",
        },
      ]
    : [];

  const opsKpis: KpiCellDef[] = kpis
    ? [
        {
          label: "待办工单",
          value: fmtInt(ticketsPending),
          sub: `待处理 ${fmtInt(kpis.tickets_open)} · 待审批 ${fmtInt(kpis.tickets_pending_approval)}`,
          to: "/tickets",
          icon: "report",
          tone: ticketsPending > 0 ? "amber" : "green",
        },
        {
          label: "待核风控",
          value: fmtInt(kpis.reports_pending),
          sub: `待审申诉 ${fmtInt(kpis.appeals_pending)}`,
          to: "/reports",
          allowedRoles: ["review", "security"],
          icon: "review",
          tone: numVal(kpis.reports_pending) > 0 ? "red" : "green",
        },
        {
          label: "已付账单",
          value: fmtInt(kpis.invoices_paid_count),
          sub: formatPaidRevenueSub(kpis),
          to: "/invoices",
          allowedRoles: ["finance"],
          icon: "billing",
          tone: "purple",
        },
        {
          label: "24h 邮件",
          value: fmtInt(kpis.mail_sent_24h),
          sub: `失败 ${fmtInt(kpis.mail_failed_24h)}`,
          to: "/mail",
          allowedRoles: ["support"],
          icon: "notification",
          tone: numVal(kpis.mail_failed_24h) > 0 ? "amber" : "blue",
        },
      ]
    : [];

  const statusItems: Array<{
    label: string;
    value: string;
    dotTone: "ok" | "warn" | "danger" | "brand" | "purple";
    allowedRoles?: readonly StaffRole[];
    to:
      | "/settings/general"
      | "/settings/seo"
      | "/settings/domains"
      | "/settings/security"
      | "/settings/captcha"
      | "/settings/mail"
      | "/settings/payments"
      | "/settings/operations"
      | "/settings/legal";
  }> = summary
    ? [
        {
          label: "注册",
          value: summary.allow_registration ? "开放" : "暂停",
          dotTone: summary.allow_registration ? "ok" : "warn",
          allowedRoles: ["security"],
          to: "/settings/general",
        },
        {
          label: "收录",
          value: summary.allow_indexing === false ? "禁止" : "允许",
          dotTone: summary.allow_indexing === false ? "warn" : "ok",
          allowedRoles: ["ops", "security"],
          to: "/settings/seo",
        },
        {
          label: "域名",
          value: formatModeLabel(DOMAIN_MODE_ZH, summary.domain_mode),
          dotTone: summary.domain_mode === "fixture" ? "warn" : "brand",
          allowedRoles: ["ops"],
          to: "/settings/domains",
        },
        {
          label: "扫描",
          value: formatModeLabel(THREAT_MODE_ZH, summary.threat_mode),
          dotTone:
            summary.threat_mode === "disabled" || summary.threat_mode === "off" || summary.threat_mode === "none"
              ? "warn"
              : "ok",
          allowedRoles: ["security"],
          to: "/settings/security",
        },
        {
          label: "校验",
          value: formatModeLabel(CAPTCHA_ZH, summary.captcha_provider),
          dotTone: summary.captcha_provider === "none" ? "warn" : "ok",
          allowedRoles: ["security"],
          to: "/settings/captcha",
        },
        {
          label: "邮件",
          value: formatModeLabel(MAIL_MODE_ZH, summary.mail_mode),
          dotTone: summary.mail_mode === "disabled" ? "warn" : "brand",
          allowedRoles: ["ops"],
          to: "/settings/mail",
        },
        {
          label: "计费",
          value: formatModeLabel(BILLING_MODE_ZH, summary.billing_mode),
          dotTone: summary.billing_mode === "disabled" ? "purple" : "brand",
          allowedRoles: ["finance"],
          to: "/settings/payments",
        },
        {
          label: "法律",
          value: `${fmtInt(summary.legal_published_count)}/9`,
          dotTone: numVal(summary.legal_published_count) >= 9 ? "ok" : "warn",
          allowedRoles: ["security"],
          to: "/settings/legal",
        },
      ]
    : [];

  const renderKpiRow = (cells: KpiCellDef[], label: string) => (
    <div className="lk-kpi-strip" aria-label={label}>
      {cells.map((cell) => {
        const inner = (
          <>
            <div className="lk-kpi-head">
              <span className="text-xs font-medium text-[var(--muted)]">{cell.label}</span>
              <span className="text-[var(--muted)]" aria-hidden="true">
                <Icon name={cell.icon} size="inline" />
              </span>
            </div>
            <div className="lk-tabular text-[26px] font-semibold leading-tight tracking-tight text-[var(--fg)]">
              {cell.value}
            </div>
            <div className="lk-tabular text-xs text-[var(--muted)]">{cell.sub}</div>
          </>
        );
        return canAccessRoles(role, cell.allowedRoles) ? (
          <Link key={cell.label} to={cell.to} className="lk-kpi-cell no-underline">
            {inner}
          </Link>
        ) : (
          <div key={cell.label} className="lk-kpi-cell">
            {inner}
          </div>
        );
      })}
    </div>
  );

  return (
    <AdminShell title="运营工作台" subtitle="平台运行概览">
      <div className="space-y-6">
        {/* 欢迎区 + 超管 Root 标识 + 精简状态摘要 */}
        <section className="space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2.5">
                <h2 className="lk-h2 truncate">欢迎回来，{displayName}</h2>
                {summary?.maintenance_mode ? (
                  canViewGeneralSettings ? (
                    <Link to="/settings/general" className="no-underline">
                      <StatusBadge tone="danger" label="站点维护模式已开启" />
                    </Link>
                  ) : (
                    <StatusBadge tone="danger" label="站点维护模式已开启" />
                  )
                ) : null}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {canViewGeneralSettings ? (
                <Link
                  to="/settings/general"
                  className="lk-btn lk-btn-secondary lk-btn-sm no-underline"
                >
                  <Icon name="settings" size="inline" />
                  <span>品牌设置</span>
                </Link>
              ) : null}
              {canViewSeoSettings ? (
                <Link
                  to="/settings/seo"
                  className="lk-btn lk-btn-secondary lk-btn-sm no-underline"
                >
                  <Icon name="stats" size="inline" />
                  <span>SEO 与 GEO</span>
                </Link>
              ) : null}
              <Link
                to="/tickets"
                className="lk-btn lk-btn-primary lk-btn-sm no-underline"
              >
                <Icon name="report" size="inline" />
                <span>查看待办工单</span>
              </Link>
            </div>
          </div>

          {overviewQuery.isLoading ? (
            <div className="lk-runtime-bar" aria-hidden="true">
              {[0, 1, 2, 3, 4, 5, 6, 7].map((idx) => (
                <div key={idx} className="lk-runtime-item">
                  <Skeleton width={72} height={14} radius={5} />
                </div>
              ))}
            </div>
          ) : statusItems.length > 0 ? (
            <div className="lk-runtime-bar" aria-label="系统运行状态摘要">
              {statusItems.map((item) => {
                const content = (
                  <>
                    <span
                      className="lk-runtime-dot"
                      data-tone={item.dotTone}
                      aria-hidden="true"
                    />
                    <span className="lk-runtime-label">{item.label}</span>
                    <span className="lk-runtime-value">{item.value}</span>
                  </>
                );
                return canAccessRoles(role, item.allowedRoles) ? (
                  <Link
                    key={item.label}
                    to={item.to}
                    className="lk-runtime-item adm-row-hover no-underline"
                  >
                    {content}
                  </Link>
                ) : (
                  <div key={item.label} className="lk-runtime-item">
                    {content}
                  </div>
                );
              })}
            </div>
          ) : null}
        </section>

        {overviewQuery.isError ? (
          <Alert tone="danger" title="加载运营总览数据失败">
            <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
              <span>{overviewQuery.error instanceof Error ? overviewQuery.error.message : "请检查网络或稍后重试。"}</span>
              <button
                type="button"
                className="lk-btn lk-btn-secondary lk-btn-sm"
                onClick={() => void overviewQuery.refetch()}
                disabled={overviewQuery.isFetching}
              >
                {overviewQuery.isFetching ? "重试中…" : "重新加载"}
              </button>
            </div>
          </Alert>
        ) : null}

        {/* 连体 KPI 指标条（2 组 × 4 列） */}
        {overviewQuery.isLoading ? (
          <section className="space-y-4" aria-label="核心运营指标">
            <KpiStripSkeleton cols={4} />
            <KpiStripSkeleton cols={4} />
          </section>
        ) : !overviewQuery.isError && summary ? (
          <section className="space-y-4" aria-label="核心运营指标">
            {renderKpiRow(primaryKpis, "规模与资产指标")}
            {renderKpiRow(opsKpis, "工单、风控与交易指标")}
          </section>
        ) : null}

        {/* 左右等高均衡：待办工单 + 最新安全审计动态（开放式双栏，零冗余套盒） */}
        <section className="adm-section-divider grid grid-cols-1 items-start gap-8 lg:grid-cols-2 lg:gap-10">
          <div className="flex h-full min-w-0 flex-col">
            <div className="flex items-center justify-between border-b border-[var(--line)] pb-3">
              <div className="flex items-center gap-2">
                <span className="text-[var(--muted)]" aria-hidden="true">
                  <Icon name="report" size="inline" />
                </span>
                <h3 className="text-sm font-semibold text-[var(--fg)]">待办工单</h3>
              </div>
              <Link
                to="/tickets"
                className="text-xs font-medium text-[var(--brand)] no-underline hover:underline"
              >
                查看全部
              </Link>
            </div>
            <div className="flex flex-1 flex-col">
              {overviewQuery.isLoading ? (
                <div className="py-4">
                  <ListSkeleton rows={4} showAvatar={false} />
                </div>
              ) : overviewQuery.isError ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-1.5 border-b border-[var(--line)] px-4 py-12 text-center">
                  <p className="text-sm font-medium text-[var(--fg)]">工单摘要暂不可用</p>
                  <p className="text-xs text-[var(--muted)]">总览数据加载失败，请点击上方「重新加载」重试。</p>
                </div>
              ) : recentTickets.length === 0 ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-1.5 border-b border-[var(--line)] px-4 py-12 text-center">
                  <p className="text-sm font-medium text-[var(--fg)]">暂无待处理工单</p>
                  <p className="text-xs text-[var(--muted)]">当前没有待受理或待审批工单。</p>
                </div>
              ) : (
                <div className="divide-y divide-[var(--line)] border-b border-[var(--line)]">
                  {recentTickets.slice(0, 5).map((t) => {
                    const st = TICKET_STATUS_META[t.status] ?? {
                      label: "未知状态",
                      tone: "neutral" as const,
                    };
                    return (
                      <Link
                        key={t.id}
                        to="/tickets/$id"
                        params={{ id: t.id }}
                        className="adm-row-hover -mx-2 flex items-center justify-between gap-4 rounded-[6px] px-2 py-3 text-sm no-underline"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="truncate font-medium text-[var(--fg)]">{t.title}</div>
                          <div className="lk-mono text-xs text-[var(--muted)]">{t.ticket_no}</div>
                        </div>
                        <div className="adm-ticket-meta flex shrink-0 items-center gap-4">
                          <StatusBadge tone={st.tone} label={st.label} />
                          <span className="lk-tabular hidden min-w-[84px] text-right text-xs text-[var(--muted)] sm:inline">
                            {formatTime(t.updated_at)}
                          </span>
                        </div>
                      </Link>
                    );
                  })}
                </div>
              )}
            </div>
            <div className="mt-auto flex items-center justify-between pt-2.5 text-xs text-[var(--muted)]">
              <span className="lk-tabular">
                {overviewQuery.isError
                  ? "总览暂未加载"
                  : `当前待办 ${fmtInt(ticketsPending)} 项`}
              </span>
              <Link to="/tickets" className="font-medium text-[var(--fg)] no-underline hover:text-[var(--brand)]">
                进入工单队列
              </Link>
            </div>
          </div>

          <div className="flex h-full min-w-0 flex-col">
            <div className="flex items-center justify-between border-b border-[var(--line)] pb-3">
              <div className="flex items-center gap-2">
                <span className="text-[var(--muted)]" aria-hidden="true">
                  <Icon name="file" size="inline" />
                </span>
                <h3 className="text-sm font-semibold text-[var(--fg)]">最新安全审计动态</h3>
              </div>
              {canViewAudit ? (
                <Link
                  to="/audit"
                  className="text-xs font-medium text-[var(--brand)] no-underline hover:underline"
                >
                  查看流水
                </Link>
              ) : null}
            </div>
            <div className="flex flex-1 flex-col">
              {overviewQuery.isLoading ? (
                <div className="py-4">
                  <ListSkeleton rows={5} showAvatar={false} />
                </div>
              ) : overviewQuery.isError ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-1.5 border-b border-[var(--line)] px-4 py-12 text-center">
                  <p className="text-sm font-medium text-[var(--fg)]">审计摘要暂不可用</p>
                  <p className="text-xs text-[var(--muted)]">总览数据加载失败，请点击上方「重新加载」重试。</p>
                </div>
              ) : recentAudit.length === 0 ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-1.5 border-b border-[var(--line)] px-4 py-12 text-center">
                  <p className="text-sm font-medium text-[var(--fg)]">暂无审计记录</p>
                  <p className="text-xs text-[var(--muted)]">管理与安全事件发生后将在此实时汇总。</p>
                </div>
              ) : (
                <div className="divide-y divide-[var(--line)] border-b border-[var(--line)]">
                  {recentAudit.map((ev) => (
                    <div
                      key={ev.id}
                      className="flex items-center justify-between gap-3 py-3 text-xs"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="truncate font-medium text-[var(--fg)]">
                          {formatAuditEvent(ev.event)}
                        </div>
                        <div className="text-[var(--muted)]">
                          {formatActorKind(ev.actor_kind)} · {formatObjectKind(ev.object_kind)}
                        </div>
                      </div>
                      <span className="lk-tabular shrink-0 text-[var(--muted)]">
                        {formatTime(ev.created_at)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div className="mt-auto flex items-center justify-between pt-2.5 text-xs text-[var(--muted)]">
              <span className="lk-tabular">
                {overviewQuery.isError
                  ? "总览暂未加载"
                  : allAuditCount > 5
                    ? `显示最近 5 条（共返回 ${allAuditCount} 条）`
                    : `显示最近 ${recentAudit.length} 条记录`}
              </span>
              {canViewAudit ? (
                <Link to="/audit" className="font-medium text-[var(--fg)] no-underline hover:text-[var(--brand)]">
                  查看完整流水
                </Link>
              ) : null}
            </div>
          </div>
        </section>

        {/* 内部基础设施健康条（仅 ops / security / super_admin 可见，承接自公开 /status 页剥离的内部指标） */}
        {canViewHealth ? (
          <section className="adm-section-divider space-y-3.5" aria-label="内部基础设施健康">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="text-[var(--muted)]" aria-hidden="true">
                  <Icon name="security" size="inline" />
                </span>
                <div>
                  <h3 className="text-sm font-semibold text-[var(--fg)]">内部基础设施健康</h3>
                  <p className="text-xs text-[var(--muted)]">
                    仅内部运维、安全与超级管理员可见，不向公开状态页暴露细节。
                  </p>
                </div>
              </div>
              <button
                type="button"
                className="lk-btn lk-btn-secondary lk-btn-sm"
                onClick={() => void healthQuery.refetch()}
                disabled={healthQuery.isFetching}
              >
                {healthQuery.isFetching ? "探测中…" : "重新探测"}
              </button>
            </div>

            {healthQuery.isLoading ? (
              <div className="adm-ledger grid grid-cols-2 divide-y divide-[var(--line)] sm:grid-cols-3 sm:divide-y-0 lg:grid-cols-5 lg:divide-x">
                {[0, 1, 2, 3, 4].map((i) => (
                  <div key={i} className="p-4">
                    <Skeleton width="100%" height={56} radius={6} />
                  </div>
                ))}
              </div>
            ) : healthQuery.isError ? (
              <div className="border-t border-[var(--line)] py-4 text-xs text-[var(--muted)]">
                暂无法获取实时基础设施探针（{healthQuery.error instanceof Error ? healthQuery.error.message : "接口尚未就绪"}）。
              </div>
            ) : healthQuery.data ? (
              (() => {
                const h = healthQuery.data;
                const pg = resolveHealthTone(h.postgres?.ok, h.postgres?.status);
                const rd = resolveHealthTone(h.redis?.ok, h.redis?.status);
                const store = h.minio ?? h.storage;
                const st = resolveHealthTone(
                  store?.ok ?? store?.configured,
                  store?.status ?? (store?.configured === false ? "unconfigured" : undefined),
                );
                const outboxPending = numVal(h.outbox?.due_pending ?? h.outbox?.pending);
                const outboxBacklog = numVal(h.outbox?.stale_pending ?? h.outbox?.backlog);
                const outboxFailed = numVal(h.outbox?.failed);
                const probesTotal = numVal(
                  h.probes?.targets_total ??
                    h.probes?.target_count ??
                    h.probes?.total ??
                    h.worker?.probes_total,
                );
                const probesHealthyRaw =
                  h.probes?.targets_healthy ??
                  h.probes?.healthy ??
                  h.worker?.probes_healthy;
                const probesHealthy =
                  typeof probesHealthyRaw === "number" && Number.isFinite(probesHealthyRaw)
                    ? probesHealthyRaw
                    : null;
                const probesDown = numVal(
                  h.probes?.down ??
                    h.probes?.degraded ??
                    h.worker?.probes_degraded ??
                    (probesHealthy !== null ? Math.max(0, probesTotal - probesHealthy) : 0),
                );
                const lastCheck = h.probes?.last_checked_at ?? h.worker?.last_checked_at;

                return (
                  <div className="adm-ledger grid grid-cols-1 divide-y divide-[var(--line)] sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-5 lg:divide-x">
                    <div className="space-y-1.5 p-4">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-medium text-[var(--muted)]">PostgreSQL</span>
                        <StatusBadge tone={pg.tone} label={pg.label} />
                      </div>
                      <div className="lk-tabular text-lg font-semibold text-[var(--fg)]">
                        {typeof h.postgres?.latency_ms === "number"
                          ? `${h.postgres.latency_ms} ms`
                          : "—"}
                      </div>
                      <div className="truncate text-[11px] text-[var(--muted)]">
                        {h.postgres?.detail || "主数据库 Ping"}
                      </div>
                    </div>

                    <div className="space-y-1.5 p-4">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-medium text-[var(--muted)]">Redis</span>
                        <StatusBadge tone={rd.tone} label={rd.label} />
                      </div>
                      <div className="lk-tabular text-lg font-semibold text-[var(--fg)]">
                        {typeof h.redis?.latency_ms === "number"
                          ? `${h.redis.latency_ms} ms`
                          : "—"}
                      </div>
                      <div className="truncate text-[11px] text-[var(--muted)]">
                        {h.redis?.detail || "缓存与限流 Ping"}
                      </div>
                    </div>

                    <div className="space-y-1.5 p-4">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-medium text-[var(--muted)]">MinIO / 存储</span>
                        <StatusBadge tone={st.tone} label={st.label} />
                      </div>
                      <div className="text-lg font-semibold text-[var(--fg)]">
                        {store?.configured === false
                          ? "未接入"
                          : st.tone === "ok"
                            ? "已就绪"
                            : st.label}
                      </div>
                      <div className="truncate text-[11px] text-[var(--muted)]">
                        {store?.detail || "对象存储配置检查"}
                      </div>
                    </div>

                    <div className="space-y-1.5 p-4">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-medium text-[var(--muted)]">Outbox 积压</span>
                        <StatusBadge
                          tone={outboxFailed > 0 ? "danger" : outboxBacklog > 0 || outboxPending > 20 ? "warn" : "ok"}
                          label={
                            outboxFailed > 0
                              ? `失败 ${outboxFailed}`
                              : outboxBacklog > 0
                                ? `积压 ${outboxBacklog}`
                                : "平稳"
                          }
                        />
                      </div>
                      <div className="lk-tabular text-lg font-semibold text-[var(--fg)]">
                        {fmtInt(outboxPending)} 条
                      </div>
                      <div className="lk-tabular truncate text-[11px] text-[var(--muted)]">
                        超时 {fmtInt(outboxBacklog)} · 重试 {fmtInt(h.outbox?.retrying)} · 失败 {fmtInt(outboxFailed)}
                      </div>
                    </div>

                    <div className="space-y-1.5 p-4">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-medium text-[var(--muted)]">Worker 探针</span>
                        <StatusBadge
                          tone={probesDown > 0 ? "warn" : "ok"}
                          label={probesDown > 0 ? `异常 ${probesDown}` : "正常"}
                        />
                      </div>
                      <div className="lk-tabular text-lg font-semibold text-[var(--fg)]">
                        {probesHealthy !== null ? `${probesHealthy} / ${probesTotal}` : `${probesTotal} 个目标`}
                      </div>
                      <div className="lk-tabular truncate text-[11px] text-[var(--muted)]">
                        {lastCheck ? `最近 ${formatTime(lastCheck)}` : "等待周期采样"}
                      </div>
                    </div>
                  </div>
                );
              })()
            ) : null}
          </section>
        ) : null}
      </div>
    </AdminShell>
  );
}
