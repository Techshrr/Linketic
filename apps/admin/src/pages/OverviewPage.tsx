import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  CardGridSkeleton,
  Icon,
  Skeleton,
  StatusBadge,
  type IconName,
} from "@linketic/ui";
import { AdminShell } from "../components/AdminShell";
import { useStaffAuth } from "../lib/staffAuth";
import { staffFetch } from "../lib/staffClient";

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
  builtin: "内置图形验证码",
  turnstile: "Turnstile",
  recaptcha: "reCAPTCHA",
  hcaptcha: "hCaptcha",
  geetest: "极验 v4",
  none: "未启用",
};

const MAIL_MODE_ZH: Record<string, string> = {
  smtp: "SMTP",
  ses: "AWS SES",
  mailpit: "本地 Mailpit",
  disabled: "已停用",
};

const BILLING_MODE_ZH: Record<string, string> = {
  stripe: "Stripe",
  sandbox: "沙箱",
  fixture: "本地模拟",
  disabled: "已停用",
};

const DOMAIN_MODE_ZH: Record<string, string> = {
  caddy: "Caddy",
  cloudflare: "Cloudflare",
  fixture: "模拟",
};

const THREAT_MODE_ZH: Record<string, string> = {
  webrisk: "Web Risk",
  fixture: "模拟",
  disabled: "已停用",
};

const TICKET_STATUS_META: Record<string, { label: string; tone: "neutral" | "brand" | "ok" | "warn" | "danger" }> = {
  open: { label: "待受理", tone: "warn" },
  in_progress: { label: "处理中", tone: "brand" },
  pending_approval: { label: "待审批", tone: "warn" },
  approved: { label: "已批准", tone: "ok" },
  rejected: { label: "已驳回", tone: "danger" },
  resolved: { label: "已解决", tone: "ok" },
  closed: { label: "已关闭", tone: "neutral" },
};

const ACTOR_ZH: Record<string, string> = {
  staff: "员工",
  user: "客户",
  system: "系统",
};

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

function formatMoney(minor: number): string {
  return `¥${(minor / 100).toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

const QUICK_SETTINGS: Array<{
  title: string;
  desc: string;
  to:
    | "/settings/general"
    | "/settings/seo"
    | "/settings/legal"
    | "/settings/storage"
    | "/settings/domains"
    | "/settings/mail"
    | "/settings/mail-templates"
    | "/settings/plans"
    | "/settings/payments"
    | "/settings/security"
    | "/settings/captcha"
    | "/settings/operations";
  icon: IconName;
}> = [
  { title: "基础与品牌", desc: "品牌、备案、公告维护与 OAuth 登录", to: "/settings/general", icon: "settings" },
  { title: "SEO 与推广", desc: "SERP 预览、GEO 摘要与站长验证", to: "/settings/seo", icon: "stats" },
  { title: "法律与合规", desc: "主体参数与 9 份法律文档发布", to: "/settings/legal", icon: "file" },
  { title: "存储与分发", desc: "对象存储、上传边界与短链策略", to: "/settings/storage", icon: "file" },
  { title: "域名与证书", desc: "Caddy / Cloudflare TLS 与保留根域", to: "/settings/domains", icon: "domain" },
  { title: "邮件服务", desc: "SMTP / SES / Mailpit 与测试发信", to: "/settings/mail", icon: "notification" },
  { title: "邮件模板", desc: "40 套中文事务邮件编辑与预览", to: "/settings/mail-templates", icon: "text" },
  { title: "套餐与定价", desc: "5 档配额、开关与多币种价格", to: "/settings/plans", icon: "billing" },
  { title: "支付渠道", desc: "Stripe / 支付宝 / 微信支付配置", to: "/settings/payments", icon: "key" },
  { title: "安全与风控", desc: "威胁扫描、查毒与黑名单策略", to: "/settings/security", icon: "warning" },
  { title: "安全校验", desc: "全局安全校验引擎与场景策略", to: "/settings/captcha", icon: "security" },
  { title: "工单与数据", desc: "工单入口、限流通知与数据留存", to: "/settings/operations", icon: "report" },
];

export function OverviewPage() {
  const { staff, role } = useStaffAuth();
  const isSuperAdmin = role === "super_admin";
  const displayName = staff
    ? staff.label || staff.display_name || staff.email || "授权员工"
    : "授权员工";

  const overviewQuery = useQuery({
    queryKey: ["staff", role ?? "anon", "overview"],
    queryFn: () => staffFetch<OverviewResponse>("/api/v1/staff/overview"),
    enabled: Boolean(staff),
    staleTime: 30_000,
  });

  const kpis = overviewQuery.data?.kpis;
  const summary = overviewQuery.data?.settings_summary;
  const recentTickets = overviewQuery.data?.recent_tickets ?? [];
  const recentAudit = overviewQuery.data?.recent_audit ?? [];

  const kpiCards: Array<{
    label: string;
    value: string;
    sub: string;
    to: "/users" | "/workspaces" | "/resources" | "/domains" | "/tickets" | "/reports" | "/invoices" | "/mail";
    icon: IconName;
  }> = kpis
    ? [
        {
          label: "注册用户",
          value: kpis.users_total.toLocaleString("zh-CN"),
          sub: `活跃 ${kpis.users_active.toLocaleString("zh-CN")}`,
          to: "/users",
          icon: "team",
        },
        {
          label: "工作空间",
          value: kpis.workspaces_total.toLocaleString("zh-CN"),
          sub: `启用功能开关 ${kpis.flags_enabled}`,
          to: "/workspaces",
          icon: "bio",
        },
        {
          label: "有效资源",
          value: kpis.resources_total.toLocaleString("zh-CN"),
          sub: `正常分发 ${kpis.resources_active.toLocaleString("zh-CN")}`,
          to: "/resources",
          icon: "url",
        },
        {
          label: "自定义域名",
          value: kpis.domains_custom.toLocaleString("zh-CN"),
          sub: `已激活 ${kpis.domains_active.toLocaleString("zh-CN")}`,
          to: "/domains",
          icon: "domain",
        },
        {
          label: "待办工单",
          value: kpis.tickets_open.toLocaleString("zh-CN"),
          sub: `待审批 ${kpis.tickets_pending_approval.toLocaleString("zh-CN")}`,
          to: "/tickets",
          icon: "report",
        },
        {
          label: "待核风控",
          value: kpis.reports_pending.toLocaleString("zh-CN"),
          sub: `待审申诉 ${kpis.appeals_pending.toLocaleString("zh-CN")}`,
          to: "/reports",
          icon: "review",
        },
        {
          label: "已付账单",
          value: kpis.invoices_paid_count.toLocaleString("zh-CN"),
          sub: `累计 ${formatMoney(kpis.invoices_paid_minor)}`,
          to: "/invoices",
          icon: "billing",
        },
        {
          label: "24h 邮件",
          value: kpis.mail_sent_24h.toLocaleString("zh-CN"),
          sub: `失败 ${kpis.mail_failed_24h.toLocaleString("zh-CN")}`,
          to: "/mail",
          icon: "notification",
        },
      ]
    : [];

  return (
    <AdminShell
      title="运营工作台"
      subtitle={
        isSuperAdmin
          ? "实时平台态势与系统治理总览 · 超级管理员 Root 直通"
          : "实时平台态势与受控业务处理入口"
      }
    >
      <div className="space-y-6">
        {/* 顶部欢迎区 + 实时运行状态芯片条 */}
        <section className="flex flex-col gap-4 border-b border-[var(--line)] pb-5 xl:flex-row xl:items-end xl:justify-between">
          <div className="min-w-0 space-y-1">
            <h2 className="lk-h2 truncate">
              欢迎回来，{displayName}
            </h2>
            <p className="lk-caption">
              {isSuperAdmin
                ? "所有系统设置、工单审批与风控处置均已开放最高直通权限，并写入安全审计流水。"
                : "点击任意指标卡片或待办工单即可进入对应模块继续处理。"}
            </p>
          </div>

          {overviewQuery.isLoading ? (
            <div className="flex flex-wrap gap-2" aria-hidden="true">
              {[0, 1, 2, 3, 4, 5].map((idx) => (
                <Skeleton key={idx} width={108} height={28} radius={999} />
              ))}
            </div>
          ) : summary ? (
            <div className="flex flex-wrap items-center gap-2">
              <Link to="/settings/general" className="adm-status-chip">
                <span className="adm-status-chip-dot bg-[var(--brand)]" aria-hidden="true" />
                <span>品牌：{summary.brand_name}</span>
              </Link>
              {summary.maintenance_mode ? (
                <Link to="/settings/general" className="adm-status-chip">
                  <span className="adm-status-chip-dot bg-[var(--danger)]" aria-hidden="true" />
                  <span>维护模式已开启</span>
                </Link>
              ) : null}
              <Link to="/settings/general" className="adm-status-chip">
                <span
                  className="adm-status-chip-dot"
                  style={{ background: summary.allow_registration ? "var(--ok)" : "var(--warn)" }}
                  aria-hidden="true"
                />
                <span>{summary.allow_registration ? "开放注册" : "暂停注册"}</span>
              </Link>
              <Link to="/settings/seo" className="adm-status-chip">
                <span
                  className="adm-status-chip-dot"
                  style={{ background: summary.allow_indexing === false ? "var(--warn)" : "var(--ok)" }}
                  aria-hidden="true"
                />
                <span>{summary.allow_indexing === false ? "禁止收录" : "允许收录"}</span>
              </Link>
              <Link to="/settings/domains" className="adm-status-chip">
                <span
                  className="adm-status-chip-dot"
                  style={{ background: summary.domain_mode === "fixture" ? "var(--warn)" : "var(--accent)" }}
                  aria-hidden="true"
                />
                <span>域名：{DOMAIN_MODE_ZH[summary.domain_mode ?? ""] ?? (summary.domain_mode || "—")}</span>
              </Link>
              <Link to="/settings/security" className="adm-status-chip">
                <span
                  className="adm-status-chip-dot"
                  style={{ background: summary.threat_mode === "disabled" ? "var(--warn)" : "var(--ok)" }}
                  aria-hidden="true"
                />
                <span>风控：{THREAT_MODE_ZH[summary.threat_mode ?? ""] ?? (summary.threat_mode || "—")}</span>
              </Link>
              <Link to="/settings/operations" className="adm-status-chip">
                <span
                  className="adm-status-chip-dot"
                  style={{ background: summary.tickets_enabled === false ? "var(--warn)" : "var(--ok)" }}
                  aria-hidden="true"
                />
                <span>{summary.tickets_enabled === false ? "工单暂停" : "工单开放"}</span>
              </Link>
              <Link to="/settings/captcha" className="adm-status-chip">
                <span
                  className="adm-status-chip-dot"
                  style={{ background: summary.captcha_provider === "none" ? "var(--warn)" : "var(--ok)" }}
                  aria-hidden="true"
                />
                <span>验证：{CAPTCHA_ZH[summary.captcha_provider] ?? summary.captcha_provider}</span>
              </Link>
              <Link to="/settings/mail" className="adm-status-chip">
                <span
                  className="adm-status-chip-dot"
                  style={{ background: summary.mail_mode === "disabled" ? "var(--warn)" : "var(--accent)" }}
                  aria-hidden="true"
                />
                <span>邮件：{MAIL_MODE_ZH[summary.mail_mode] ?? summary.mail_mode}</span>
              </Link>
              <Link to="/settings/payments" className="adm-status-chip">
                <span className="adm-status-chip-dot bg-[var(--indigo,var(--brand))]" aria-hidden="true" />
                <span>计费：{BILLING_MODE_ZH[summary.billing_mode] ?? summary.billing_mode}</span>
              </Link>
              <Link to="/settings/legal" className="adm-status-chip">
                <span className="adm-status-chip-dot bg-[var(--ok)]" aria-hidden="true" />
                <span className="lk-tabular">法律已发 {summary.legal_published_count}/9</span>
              </Link>
            </div>
          ) : null}
        </section>

        {/* 4×2 宽屏 KPI 指标网格 */}
        <section aria-label="核心运营指标">
          {overviewQuery.isLoading ? (
            <div className="space-y-4">
              <CardGridSkeleton count={4} />
              <CardGridSkeleton count={4} />
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
              {kpiCards.map((card) => (
                <Link key={card.label} to={card.to} className="adm-kpi-card">
                  <div className="flex items-center justify-between gap-2 text-xs text-[var(--muted)]">
                    <span className="font-medium">{card.label}</span>
                    <Icon name={card.icon} size="inline" />
                  </div>
                  <div className="lk-tabular text-2xl font-semibold tracking-tight text-[var(--fg)]">
                    {card.value}
                  </div>
                  <div className="lk-tabular text-xs text-[var(--muted)]">{card.sub}</div>
                </Link>
              ))}
            </div>
          )}
        </section>

        {/* 7:5 双栏：最新工单 + 最新安全审计 */}
        <section className="adm-split-7-5">
          <div className="adm-panel overflow-hidden">
            <div className="flex items-center justify-between border-b border-[var(--line)] px-5 py-3.5">
              <h3 className="text-sm font-semibold text-[var(--fg)]">最新工单与待办队列</h3>
              <Link to="/tickets" className="text-xs font-medium text-[var(--brand)] no-underline hover:underline">
                查看全部工单
              </Link>
            </div>
            {overviewQuery.isLoading ? (
              <div className="space-y-3 p-5">
                {[0, 1, 2, 3].map((i) => (
                  <Skeleton key={i} width="100%" height={42} radius={8} />
                ))}
              </div>
            ) : recentTickets.length === 0 ? (
              <p className="px-5 py-10 text-center text-sm text-[var(--muted)]">
                暂无待处理工单，系统运行平稳。
              </p>
            ) : (
              <div className="divide-y divide-[var(--line)]">
                {recentTickets.map((t) => {
                  const st = TICKET_STATUS_META[t.status] ?? { label: t.status, tone: "neutral" as const };
                  return (
                    <Link
                      key={t.id}
                      to="/tickets/$id"
                      params={{ id: t.id }}
                      className="adm-row-hover flex items-center justify-between gap-4 px-5 py-3.5 text-sm no-underline"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="truncate font-medium text-[var(--fg)]">{t.title}</div>
                        <div className="lk-mono text-xs text-[var(--muted)]">{t.ticket_no}</div>
                      </div>
                      <div className="flex shrink-0 items-center gap-3">
                        <StatusBadge tone={st.tone} label={st.label} />
                        <span className="lk-tabular hidden text-xs text-[var(--muted)] sm:inline">
                          {formatTime(t.updated_at)}
                        </span>
                      </div>
                    </Link>
                  );
                })}
              </div>
            )}
          </div>

          <div className="adm-panel overflow-hidden">
            <div className="flex items-center justify-between border-b border-[var(--line)] px-5 py-3.5">
              <h3 className="text-sm font-semibold text-[var(--fg)]">最新安全审计动态</h3>
              <Link to="/audit" className="text-xs font-medium text-[var(--brand)] no-underline hover:underline">
                查看全部流水
              </Link>
            </div>
            {overviewQuery.isLoading ? (
              <div className="space-y-3 p-5">
                {[0, 1, 2, 3, 4].map((i) => (
                  <Skeleton key={i} width="100%" height={34} radius={6} />
                ))}
              </div>
            ) : recentAudit.length === 0 ? (
              <p className="px-5 py-10 text-center text-sm text-[var(--muted)]">暂无审计记录。</p>
            ) : (
              <div className="divide-y divide-[var(--line)]">
                {recentAudit.map((ev) => (
                  <div
                    key={ev.id}
                    className="flex items-center justify-between gap-3 px-5 py-2.5 text-xs"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="lk-mono truncate font-medium text-[var(--fg)]">{ev.event}</div>
                      <div className="text-[var(--muted)]">
                        {ACTOR_ZH[ev.actor_kind] ?? ev.actor_kind} · {ev.object_kind || "system"}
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
        </section>

        {/* 底部 4×2 系统设置快捷入口（8 格满行，无空槽） */}
        <section className="space-y-3" aria-label="系统设置快捷入口">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-[var(--fg)]">系统设置与核心治理</h3>
          </div>
          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
            {QUICK_SETTINGS.map((item) => (
              <Link key={item.to} to={item.to} className="adm-setting-shortcut">
                <div className="flex items-center gap-2.5 text-[var(--fg)]">
                  <Icon name={item.icon} size="inline" />
                  <span className="text-sm font-semibold">{item.title}</span>
                </div>
                <p className="text-xs leading-relaxed text-[var(--muted)]">{item.desc}</p>
              </Link>
            ))}
          </div>
        </section>
      </div>
    </AdminShell>
  );
}
