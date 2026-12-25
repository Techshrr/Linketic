import { useMemo, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Alert,
  Button,
  EmptyState,
  Field,
  Select,
  StatusBadge,
  TextArea,
  TextInput,
} from "@linketic/ui";
import { AdminShell } from "../components/AdminShell";
import { useStaffAuth } from "../lib/staffAuth";
import { StaffApiError, staffFetch } from "../lib/staffClient";

export interface StaffRow {
  id: string;
  label: string;
  state: string;
  updated_at: string;
  facts: Record<string, string>;
  key?: string;
}

export interface StaffActionOption {
  value: string;
  label: string;
  tone?: "primary" | "danger";
}

const STATE_LABEL_MAP: Record<string, { label: string; tone: "ok" | "warn" | "danger" | "neutral" | "brand" }> = {
  active: { label: "正常", tone: "ok" },
  paid: { label: "已支付", tone: "ok" },
  succeeded: { label: "已完成", tone: "ok" },
  enabled: { label: "已启用", tone: "ok" },
  approved: { label: "已通过", tone: "ok" },
  clean: { label: "扫描通过", tone: "ok" },
  restored: { label: "已恢复", tone: "ok" },
  completed: { label: "已办结", tone: "ok" },
  sent: { label: "已发送", tone: "ok" },
  delivered: { label: "已送达", tone: "ok" },
  verified: { label: "已验证", tone: "ok" },
  pending: { label: "待处理", tone: "warn" },
  queued: { label: "排队中", tone: "warn" },
  running: { label: "执行中", tone: "brand" },
  received: { label: "待分派", tone: "warn" },
  triaged: { label: "已分派", tone: "brand" },
  investigating: { label: "核查中", tone: "brand" },
  needs_info: { label: "待补材料", tone: "warn" },
  appealed: { label: "申诉中", tone: "warn" },
  open: { label: "待处理", tone: "warn" },
  issuing: { label: "签发中", tone: "brand" },
  detaching: { label: "解绑中", tone: "warn" },
  closing: { label: "注销冷静期", tone: "warn" },
  partially_refunded: { label: "部分退款", tone: "warn" },
  refunded: { label: "已退款", tone: "warn" },
  cancelling: { label: "期末取消", tone: "warn" },
  suspended: { label: "已暂停", tone: "danger" },
  restricted: { label: "已限制", tone: "danger" },
  upheld: { label: "维持限制", tone: "danger" },
  failed: { label: "失败", tone: "danger" },
  blocked: { label: "已拦截", tone: "danger" },
  rejected: { label: "已拒绝", tone: "danger" },
  suppressed: { label: "已抑制", tone: "danger" },
  dismissed: { label: "已驳回", tone: "neutral" },
  disabled: { label: "已禁用", tone: "neutral" },
  paused: { label: "已暂停", tone: "neutral" },
  closed: { label: "已关闭", tone: "neutral" },
  canceled: { label: "已取消", tone: "neutral" },
  cancelled: { label: "已取消", tone: "neutral" },
  released: { label: "已释放", tone: "neutral" },
  recorded: { label: "已记录", tone: "brand" },
  staff: { label: "员工操作", tone: "brand" },
  user: { label: "用户操作", tone: "neutral" },
  system: { label: "系统操作", tone: "neutral" },
};

const FACT_LABEL_MAP: Record<string, string> = {
  email_masked: "掩码邮箱",
  auth_epoch: "会话版本",
  mfa: "两步验证",
  role: "角色",
  tier: "套餐",
  kind: "类型",
  region: "区域",
  owner_id: "所有者 ID",
  workspace: "所属空间",
  workspace_id: "空间 ID",
  hostname: "域名",
  purpose: "用途",
  review: "审核状态",
  status: "状态",
  amount_minor: "应付金额（分/美分）",
  refunded_minor: "累计已退（分/美分）",
  currency: "币种",
  recipient_masked: "收件人（掩码）",
  template: "模板",
  attempts: "重试次数",
  error_code: "错误码",
  progress: "进度",
  version: "版本",
  key: "开关键名",
  category: "分类",
  subject_id: "关联对象",
  actor: "操作者",
  actor_kind: "来源",
  object_kind: "对象类型",
  object_id: "对象 ID",
  request_id: "请求编号",
  created_at: "创建时间",
};

function getStateMeta(raw: string | undefined) {
  if (!raw) return { label: "已记录", tone: "neutral" as const };
  const key = raw.toLowerCase();
  return STATE_LABEL_MAP[key] ?? { label: raw, tone: "neutral" as const };
}

function formatFactLabel(key: string): string {
  return FACT_LABEL_MAP[key] ?? key;
}

function formatFactValue(key: string, val: string): string {
  if (!val) return "—";
  if (key === "mfa") return val === "true" ? "已启用" : val === "false" ? "未启用" : val;
  if (key === "actor_kind") return getStateMeta(val).label;
  if (key === "review" || key === "status") return getStateMeta(val).label;
  return val;
}

function formatMinorMoney(minor: number, currency: string): string {
  const cur = (currency || "CNY").trim().toUpperCase();
  const sym = cur === "CNY" ? "¥" : cur === "USD" ? "$" : `${cur} `;
  return `${sym}${(minor / 100).toFixed(2)}`;
}

function createIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `rf-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

/**
 * 兼容后端 StaffRow、AuditPage 与申诉 Case 三种行格式，
 * 避免审计页或申诉页丢失摘要、分类、关联对象或时间列。
 */
function normalizeRow(raw: Record<string, unknown>): StaffRow {
  if (typeof raw.label === "string" && typeof raw.state === "string" && typeof raw.updated_at === "string") {
    return {
      id: String(raw.id ?? ""),
      label: raw.label,
      state: raw.state,
      updated_at: raw.updated_at,
      facts: (raw.facts && typeof raw.facts === "object" ? raw.facts : {}) as Record<string, string>,
      ...(typeof raw.key === "string" ? { key: raw.key } : {}),
    };
  }
  // 申诉队列 Case 格式：{ id, category, state, summary, subject_id, created_at }
  if (typeof raw.summary === "string" && typeof raw.created_at === "string") {
    const facts: Record<string, string> = {};
    if (typeof raw.category === "string" && raw.category) facts.category = raw.category;
    if (typeof raw.subject_id === "string" && raw.subject_id) facts.subject_id = raw.subject_id;
    facts.created_at = formatTime(raw.created_at);
    return {
      id: String(raw.id ?? ""),
      label: raw.summary || String(raw.id ?? ""),
      state: typeof raw.state === "string" ? raw.state : "pending",
      updated_at: raw.created_at,
      facts,
    };
  }
  // 审计列表 AuditPage 格式
  const event = typeof raw.event === "string" ? raw.event : typeof raw.label === "string" ? raw.label : String(raw.id ?? "");
  const actorKind = typeof raw.actor_kind === "string" ? raw.actor_kind : typeof raw.actor === "string" ? raw.actor : "recorded";
  const createdAt = typeof raw.created_at === "string" ? raw.created_at : typeof raw.updated_at === "string" ? raw.updated_at : "";
  const facts: Record<string, string> = {};
  if (typeof raw.actor === "string" && raw.actor) facts.actor = raw.actor;
  if (typeof raw.actor_kind === "string" && raw.actor_kind) facts.actor_kind = raw.actor_kind;
  if (typeof raw.object_kind === "string" && raw.object_kind) facts.object_kind = raw.object_kind;
  if (typeof raw.object_id === "string" && raw.object_id) facts.object_id = raw.object_id;
  if (typeof raw.request_id === "string" && raw.request_id) facts.request_id = raw.request_id;
  return {
    id: String(raw.id ?? ""),
    label: event,
    state: actorKind || "recorded",
    updated_at: createdAt,
    facts,
  };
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
    hour12: false,
  }).format(d);
}

/**
 * 通用员工管理模块页（严格对接 StaffRow、Case 与 AuditPage 脱敏字段）。
 * 权限放行永远以后端 18082 RBAC 为准，前端仅展示岗位提示与受控白名单动作。
 */
export function StaffModulePage({
  title,
  subtitle,
  endpoint,
  requiredRoles,
  actions,
  notice,
  extraRefundMode = false,
  actionSuffix = "/actions",
  supportsDetail = true,
}: {
  title: string;
  subtitle: string;
  endpoint: string;
  requiredRoles: string[];
  actions: StaffActionOption[];
  notice?: string;
  extraRefundMode?: boolean;
  actionSuffix?: "/actions" | "/decisions";
  supportsDetail?: boolean;
}) {
  const { staff, role } = useStaffAuth();
  const [selected, setSelected] = useState<StaffRow | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [action, setAction] = useState(actions[0]?.value ?? "");
  const [reason, setReason] = useState("");
  const [reviewOf, setReviewOf] = useState("");
  const [expectedVersion, setExpectedVersion] = useState("");
  const [refundAmount, setRefundAmount] = useState("");
  const [refundRequestId, setRefundRequestId] = useState<string>(() => createIdempotencyKey());
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [keyword, setKeyword] = useState("");
  const [stateFilter, setStateFilter] = useState("");
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [cursorStack, setCursorStack] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: "ok" | "warn" | "danger"; text: string } | null>(null);

  const listQuery = useQuery({
    queryKey: ["staff", role ?? "anon", endpoint, cursor ?? "", stateFilter],
    queryFn: async () => {
      const qs = new URLSearchParams();
      if (cursor) qs.set("cursor", cursor);
      if (stateFilter) qs.set("state", stateFilter);
      const url = qs.toString() ? `${endpoint}?${qs.toString()}` : endpoint;
      const res = await staffFetch<{ items: Record<string, unknown>[]; next_cursor: string | null }>(url);
      return {
        items: (res.items ?? []).map(normalizeRow),
        next_cursor: res.next_cursor ?? null,
      };
    },
    enabled: Boolean(staff),
  });

  const allItems = listQuery.data?.items ?? [];
  const nextCursor = listQuery.data?.next_cursor ?? null;

  const filteredItems = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    return allItems.filter((row) => {
      if (stateFilter && row.state.toLowerCase() !== stateFilter.toLowerCase()) return false;
      if (!q) return true;
      if (row.id.toLowerCase().includes(q) || row.label.toLowerCase().includes(q)) return true;
      return Object.values(row.facts ?? {}).some((v) => String(v).toLowerCase().includes(q));
    });
  }, [allItems, keyword, stateFilter]);

  const availableStates = useMemo(() => {
    const set = new Set<string>();
    for (const row of allItems) {
      if (row.state) set.add(row.state);
    }
    return Array.from(set);
  }, [allItems]);

  if (!staff) {
    return (
      <AdminShell title={title}>
        <div className="adm-panel p-8">
          <EmptyState
            kind="forbidden"
            title="请先完成员工身份认证"
            action={
              <Link to="/login" className="lk-btn lk-btn-primary lk-btn-md no-underline">
                前往员工登录
              </Link>
            }
          />
        </div>
      </AdminShell>
    );
  }

  const handleSelectRow = (row: StaffRow) => {
    setSelected(row);
    setExpectedVersion(row.facts?.version ?? "");
    setFeedback(null);
    if (extraRefundMode) {
      // 切换发票时重置幂等请求 ID，重试提交同一笔退款时保持不变
      setRefundRequestId(createIdempotencyKey());
      setRefundAmount("");
    }
    if (supportsDetail) {
      setDetailLoading(true);
      void staffFetch<Record<string, unknown>>(`${endpoint}/${encodeURIComponent(row.id)}`)
        .then((fresh) => {
          const normalized = normalizeRow(fresh);
          setSelected((prev) => (prev?.id === row.id ? normalized : prev));
          if (normalized.facts?.version) setExpectedVersion(normalized.facts.version);
        })
        .catch(() => {
          // 保留列表行脱敏快照，避免网络抖动遮挡已有视图
        })
        .finally(() => setDetailLoading(false));
    }
  };

  const handleCopyId = (id: string) => {
    if (!navigator.clipboard) return;
    void navigator.clipboard.writeText(id).then(() => {
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1500);
    });
  };

  const invoiceCurrency = selected?.facts?.currency ?? "CNY";
  const invoiceAmountMinor = Number(selected?.facts?.amount_minor ?? 0);
  const invoiceRefundedMinor = Number(selected?.facts?.refunded_minor ?? 0);
  const invoiceRemainingMinor = Math.max(0, invoiceAmountMinor - invoiceRefundedMinor);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!selected) return;
    if (!reason.trim()) {
      setFeedback({ tone: "warn", text: "请填写操作事由（记入审计日志）。" });
      return;
    }
    setBusy(true);
    setFeedback(null);
    try {
      if (extraRefundMode) {
        const amount = Number(refundAmount);
        if (!Number.isFinite(amount) || amount <= 0 || !Number.isInteger(amount)) {
          setFeedback({ tone: "warn", text: "请输入大于 0 的整数退款金额（最小货币单位，如分/美分）。" });
          setBusy(false);
          return;
        }
        if (invoiceAmountMinor > 0 && amount > invoiceRemainingMinor) {
          setFeedback({
            tone: "warn",
            text: `退款金额超出剩余可退上限（${formatMinorMoney(invoiceRemainingMinor, invoiceCurrency)} / ${invoiceRemainingMinor} 最小单位）。`,
          });
          setBusy(false);
          return;
        }
        await staffFetch(`/api/v1/staff/invoices/${encodeURIComponent(selected.id)}/refund`, {
          method: "POST",
          body: JSON.stringify({
            amount_minor: amount,
            request_id: refundRequestId,
            reason: reason.trim(),
            ...(reviewOf.trim() ? { review_of: reviewOf.trim() } : {}),
          }),
        });
        setRefundAmount("");
        setRefundRequestId(createIdempotencyKey());
      } else {
        await staffFetch(`${endpoint}/${encodeURIComponent(selected.id)}${actionSuffix}`, {
          method: "POST",
          body: JSON.stringify({
            action,
            reason: reason.trim(),
            ...(reviewOf.trim() ? { review_of: reviewOf.trim() } : {}),
            ...(expectedVersion.trim() ? { expected_version: Number(expectedVersion) } : {}),
          }),
        });
      }
      setReason("");
      setReviewOf("");
      await listQuery.refetch();
      if (supportsDetail) {
        const fresh = await staffFetch<Record<string, unknown>>(`${endpoint}/${encodeURIComponent(selected.id)}`).catch(() => null);
        if (fresh) setSelected(normalizeRow(fresh));
      }
      setFeedback({ tone: "ok", text: "操作已提交并记录审计日志。" });
    } catch (err) {
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "操作失败。" });
    } finally {
      setBusy(false);
    }
  };

  const showDetailColumn = !listQuery.isError && filteredItems.length > 0;

  return (
    <AdminShell
      title={title}
      subtitle={`${subtitle} · 允许角色：${requiredRoles.join(" / ")} · 当前：${role ?? "—"}`}
    >
      <div className="space-y-4">
        {notice ? <Alert tone="info">{notice}</Alert> : null}
        {feedback ? <Alert tone={feedback.tone}>{feedback.text}</Alert> : null}

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-1 flex-wrap items-center gap-2">
            <div className="w-full max-w-[260px]">
              <TextInput
                type="search"
                aria-label="筛选记录"
                placeholder="按名称、ID 或摘要搜索…"
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
              />
            </div>
            {availableStates.length > 1 || stateFilter ? (
              <div className="w-full max-w-[200px]">
                <Select
                  aria-label="按状态筛选"
                  value={stateFilter}
                  onChange={(e) => {
                    setStateFilter(e.target.value);
                    setCursor(undefined);
                    setCursorStack([]);
                  }}
                >
                  <option value="">全部状态</option>
                  {availableStates.map((st) => (
                    <option key={st} value={st}>
                      {getStateMeta(st).label}
                    </option>
                  ))}
                </Select>
              </div>
            ) : null}
          </div>
          <Button size="sm" variant="secondary" onClick={() => void listQuery.refetch()}>
            刷新
          </Button>
        </div>

        <div className={showDetailColumn ? "grid gap-5 lg:grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)]" : ""}>
          <section className="adm-panel overflow-hidden">
            <div className="flex items-center justify-between border-b border-[var(--line)] px-4 py-3">
              <h2 className="text-sm font-semibold text-[var(--fg)]">
                记录列表{filteredItems.length > 0 ? `（本页 ${filteredItems.length} 条）` : ""}
              </h2>
            </div>
            {listQuery.isError ? (
              <div className="p-8">
                <EmptyState
                  kind={listQuery.error instanceof StaffApiError && listQuery.error.status === 403 ? "forbidden" : "error"}
                  title={listQuery.error instanceof StaffApiError && listQuery.error.status === 403 ? "当前员工角色无权访问此模块" : "加载失败"}
                  description={listQuery.error instanceof Error ? listQuery.error.message : "请重试。"}
                />
              </div>
            ) : listQuery.isLoading ? (
              <p className="p-8 text-center text-sm text-[var(--muted)]">正在加载…</p>
            ) : filteredItems.length === 0 ? (
              <div className="p-8">
                <EmptyState
                  kind={keyword || stateFilter ? "no-match" : "empty"}
                  title={keyword || stateFilter ? "未找到匹配记录" : "当前无记录"}
                  description={keyword || stateFilter ? "请尝试调整搜索关键词或状态筛选条件。" : "当前筛选条件下暂无记录，有新记录时将自动展示。"}
                />
              </div>
            ) : (
              <>
                <div className="overflow-x-auto">
                  <table className="w-full border-collapse text-sm">
                    <thead>
                      <tr className="border-b border-[var(--line)] text-left text-xs text-[var(--muted)]">
                        <th className="px-4 py-2.5 font-semibold">名称 / ID</th>
                        <th className="whitespace-nowrap px-4 py-2.5 font-semibold">状态</th>
                        <th className="px-4 py-2.5 font-semibold">摘要</th>
                        <th className="whitespace-nowrap px-4 py-2.5 font-semibold">更新时间</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--line)]">
                      {filteredItems.map((row) => {
                        const active = selected?.id === row.id;
                        const sm = getStateMeta(row.state);
                        const summaryText = Object.entries(row.facts ?? {})
                          .filter(([k]) => k !== "created_at")
                          .slice(0, 2)
                          .map(([k, v]) => `${formatFactLabel(k)}：${formatFactValue(k, v)}`)
                          .join(" · ");
                        return (
                          <tr
                            key={row.id}
                            onClick={() => handleSelectRow(row)}
                            className={`cursor-pointer ${active ? "bg-[var(--brand-soft)]" : "adm-row-hover"}`}
                          >
                            <td className="max-w-[220px] px-4 py-2.5">
                              <div className="truncate font-medium text-[var(--fg)]">{row.label}</div>
                              <div className="mt-0.5 flex items-center gap-1.5">
                                <span className="lk-mono max-w-[148px] truncate text-xs text-[var(--muted)]" title={row.id}>
                                  {row.id}
                                </span>
                                <button
                                  type="button"
                                  className="shrink-0 rounded px-1 text-xs text-[var(--brand)] hover:bg-[var(--brand-soft)]"
                                  aria-label={`复制 ID ${row.id}`}
                                  onClick={(ev) => {
                                    ev.stopPropagation();
                                    handleCopyId(row.id);
                                  }}
                                >
                                  {copiedId === row.id ? "已复制" : "复制"}
                                </button>
                              </div>
                            </td>
                            <td className="whitespace-nowrap px-4 py-2.5">
                              <StatusBadge tone={sm.tone} icon="info" label={sm.label} />
                            </td>
                            <td className="max-w-[260px] truncate px-4 py-2.5 text-xs text-[var(--muted)]" title={summaryText}>
                              {summaryText || "—"}
                            </td>
                            <td className="lk-tabular whitespace-nowrap px-4 py-2.5 text-xs text-[var(--muted)]">
                              {formatTime(row.updated_at)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {cursorStack.length > 0 || nextCursor ? (
                  <div className="flex items-center justify-end gap-2 border-t border-[var(--line)] px-4 py-3">
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={cursorStack.length === 0}
                      onClick={() => {
                        const prev = cursorStack[cursorStack.length - 1];
                        setCursorStack((s) => s.slice(0, -1));
                        setCursor(prev || undefined);
                      }}
                    >
                      上一页
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={!nextCursor}
                      onClick={() => {
                        if (!nextCursor) return;
                        setCursorStack((s) => [...s, cursor ?? ""]);
                        setCursor(nextCursor);
                      }}
                    >
                      下一页
                    </Button>
                  </div>
                ) : null}
              </>
            )}
          </section>

          {showDetailColumn ? (
            <section className="adm-panel self-start space-y-4 p-5 lg:sticky lg:top-6">
              <div className="flex items-center justify-between gap-2">
                <h2 className="truncate text-sm font-semibold text-[var(--fg)]">
                  {selected ? `详情与操作：${selected.label}` : "请选择左侧记录"}
                </h2>
                {detailLoading ? (
                  <span className="shrink-0 text-xs text-[var(--muted)]">同步详情…</span>
                ) : null}
              </div>

              {!selected ? (
                <p className="text-xs text-[var(--muted)]">点击左侧任意行可查看白名单脱敏摘要并执行受控操作。</p>
              ) : (
                <div className="space-y-4">
                  <dl className="grid gap-2 text-xs">
                    {Object.entries(selected.facts ?? {}).map(([k, v]) => (
                      <div key={k} className="flex justify-between gap-3 rounded bg-[var(--surface-subtle)] px-3 py-2">
                        <dt className="shrink-0 text-[var(--muted)]">{formatFactLabel(k)}</dt>
                        <dd className="lk-mono break-all text-right font-medium text-[var(--fg)]">
                          {formatFactValue(k, v)}
                        </dd>
                      </div>
                    ))}
                  </dl>

                  {actions.length > 0 || extraRefundMode ? (
                    <form className="space-y-3 border-t border-[var(--line)] pt-4" onSubmit={handleSubmit}>
                      {extraRefundMode ? (
                        <div className="space-y-2">
                          <div className="rounded bg-[var(--surface-subtle)] px-3 py-2 text-xs text-[var(--muted)]">
                            币种：<strong className="text-[var(--fg)]">{invoiceCurrency}</strong>
                            {" · "}实付：<strong className="lk-tabular text-[var(--fg)]">{formatMinorMoney(invoiceAmountMinor, invoiceCurrency)}</strong>
                            {" · "}剩余可退：<strong className="lk-tabular text-[var(--fg)]">{formatMinorMoney(invoiceRemainingMinor, invoiceCurrency)}</strong>（{invoiceRemainingMinor} 最小单位）
                          </div>
                          <Field
                            label={`退款金额（${invoiceCurrency} 最小单位，如分/美分）`}
                            help="本次弹窗已固定幂等请求号，重复提交不会产生重复退款"
                            required
                          >
                            {(props) => (
                              <TextInput
                                {...props}
                                type="number"
                                min="1"
                                max={invoiceRemainingMinor > 0 ? invoiceRemainingMinor : undefined}
                                step="1"
                                value={refundAmount}
                                onChange={(e) => setRefundAmount(e.target.value)}
                              />
                            )}
                          </Field>
                        </div>
                      ) : (
                        <Field label="执行动作" required>
                          {(props) => (
                            <Select {...props} value={action} onChange={(e) => setAction(e.target.value)}>
                              {actions.map((opt) => (
                                <option key={opt.value} value={opt.value}>{opt.label}</option>
                              ))}
                            </Select>
                          )}
                        </Field>
                      )}

                      <Field label="操作事由（必填，记入审计）" required>
                        {(props) => (
                          <TextArea
                            {...props}
                            rows={2}
                            value={reason}
                            onChange={(e) => setReason(e.target.value)}
                            placeholder="说明操作原因…"
                          />
                        )}
                      </Field>

                      {!extraRefundMode && endpoint.endsWith("/flags") ? (
                        <Field label="期望版本（防止并发覆盖）">
                          {(props) => (
                            <TextInput
                              {...props}
                              type="number"
                              value={expectedVersion}
                              onChange={(e) => setExpectedVersion(e.target.value)}
                            />
                          )}
                        </Field>
                      ) : null}

                      <Field label="原决策 ID（双人复核时填写）">
                        {(props) => (
                          <TextInput
                            {...props}
                            placeholder="可选 UUID"
                            value={reviewOf}
                            onChange={(e) => setReviewOf(e.target.value)}
                          />
                        )}
                      </Field>

                      <Button type="submit" variant={extraRefundMode ? "danger" : "primary"} fullWidth pending={busy}>
                        {extraRefundMode ? "执行原路退款" : "提交受控操作"}
                      </Button>
                    </form>
                  ) : (
                    <p className="text-xs text-[var(--muted)]">本模块当前为只读视图。</p>
                  )}
                </div>
              )}
            </section>
          ) : null}
        </div>
      </div>
    </AdminShell>
  );
}
