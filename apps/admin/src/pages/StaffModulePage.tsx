import { useState, type FormEvent } from "react";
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
  pending: { label: "待处理", tone: "warn" },
  queued: { label: "排队中", tone: "warn" },
  running: { label: "执行中", tone: "brand" },
  received: { label: "待分派", tone: "warn" },
  open: { label: "待处理", tone: "warn" },
  partially_refunded: { label: "部分退款", tone: "warn" },
  refunded: { label: "已退款", tone: "warn" },
  cancelling: { label: "期末取消", tone: "warn" },
  suspended: { label: "已暂停", tone: "danger" },
  failed: { label: "失败", tone: "danger" },
  blocked: { label: "已拦截", tone: "danger" },
  rejected: { label: "已拒绝", tone: "danger" },
  suppressed: { label: "已抑制", tone: "danger" },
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

function getStateMeta(raw: string | undefined) {
  if (!raw) return { label: "已记录", tone: "neutral" as const };
  const key = raw.toLowerCase();
  return STATE_LABEL_MAP[key] ?? { label: raw, tone: "neutral" as const };
}

/**
 * 兼容后端 StaffRow 与 /api/v1/staff/audit 的 AuditPage 两种行格式，
 * 避免审计页出现空白状态列或更新时间列。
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
 * 通用员工管理模块页（严格对接 StaffRow 与 AuditPage 脱敏字段）。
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
}: {
  title: string;
  subtitle: string;
  endpoint: string;
  requiredRoles: string[];
  actions: StaffActionOption[];
  notice?: string;
  extraRefundMode?: boolean;
}) {
  const { staff, role } = useStaffAuth();
  const [selected, setSelected] = useState<StaffRow | null>(null);
  const [action, setAction] = useState(actions[0]?.value ?? "");
  const [reason, setReason] = useState("");
  const [reviewOf, setReviewOf] = useState("");
  const [expectedVersion, setExpectedVersion] = useState("");
  const [refundAmount, setRefundAmount] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: "ok" | "warn" | "danger"; text: string } | null>(null);

  const listQuery = useQuery({
    queryKey: ["staff", role ?? "anon", endpoint],
    queryFn: async () => {
      const res = await staffFetch<{ items: Record<string, unknown>[]; next_cursor: string | null }>(endpoint);
      return {
        items: (res.items ?? []).map(normalizeRow),
        next_cursor: res.next_cursor ?? null,
      };
    },
    enabled: Boolean(staff),
  });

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

  const items = listQuery.data?.items ?? [];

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
        if (!Number.isFinite(amount) || amount <= 0) {
          setFeedback({ tone: "warn", text: "请输入大于 0 的退款金额（最小货币单位）。" });
          setBusy(false);
          return;
        }
        await staffFetch(`/api/v1/staff/invoices/${encodeURIComponent(selected.id)}/refund`, {
          method: "POST",
          body: JSON.stringify({
            amount_minor: amount,
            request_id: typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `rf-${Date.now()}`,
            reason: reason.trim(),
            ...(reviewOf.trim() ? { review_of: reviewOf.trim() } : {}),
          }),
        });
        setRefundAmount("");
      } else {
        await staffFetch(`${endpoint}/${encodeURIComponent(selected.id)}/actions`, {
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
      setFeedback({ tone: "ok", text: "操作已提交并记录审计日志。" });
    } catch (err) {
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "操作失败。" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <AdminShell
      title={title}
      subtitle={`${subtitle} · 允许角色：${requiredRoles.join(" / ")} · 当前：${role ?? "—"}`}
    >
      <div className="space-y-4">
        {notice ? <Alert tone="info">{notice}</Alert> : null}
        {feedback ? <Alert tone={feedback.tone}>{feedback.text}</Alert> : null}

        <div className="grid gap-5 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
          <section className="adm-panel overflow-hidden">
            <div className="flex items-center justify-between border-b border-[var(--line)] px-4 py-3">
              <h2 className="text-sm font-semibold text-[var(--fg)]">记录列表</h2>
              <Button size="sm" variant="secondary" onClick={() => void listQuery.refetch()}>
                刷新
              </Button>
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
            ) : items.length === 0 ? (
              <div className="p-8">
                <EmptyState
                  kind="empty"
                  title="当前无记录"
                  description="当前筛选条件下暂无记录，有新记录时将自动展示。"
                />
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-sm">
                  <thead>
                    <tr className="border-b border-[var(--line)] text-left text-xs text-[var(--muted)]">
                      <th className="px-4 py-2.5 font-semibold">名称 / ID</th>
                      <th className="px-4 py-2.5 font-semibold">状态</th>
                      <th className="px-4 py-2.5 font-semibold">摘要</th>
                      <th className="px-4 py-2.5 font-semibold">更新时间</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--line)]">
                    {items.map((row) => {
                      const active = selected?.id === row.id;
                      const sm = getStateMeta(row.state);
                      return (
                        <tr
                          key={row.id}
                          onClick={() => {
                            setSelected(row);
                            setExpectedVersion(row.facts?.version ?? "");
                            setFeedback(null);
                          }}
                          className={`cursor-pointer ${active ? "bg-[var(--brand-soft)]" : "hover:bg-[var(--surface-subtle)]"}`}
                        >
                          <td className="px-4 py-2.5">
                            <div className="font-medium text-[var(--fg)]">{row.label}</div>
                            <div className="lk-mono text-[11px] text-[var(--muted)]">{row.id}</div>
                          </td>
                          <td className="px-4 py-2.5">
                            <StatusBadge tone={sm.tone} icon="info" label={sm.label} />
                          </td>
                          <td className="px-4 py-2.5 text-xs text-[var(--muted)]">
                            {Object.entries(row.facts ?? {})
                              .slice(0, 3)
                              .map(([k, v]) => `${k}=${v}`)
                              .join(" · ") || "—"}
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
            )}
          </section>

          <section className="adm-panel space-y-4 p-5">
            <h2 className="text-sm font-semibold text-[var(--fg)]">
              {selected ? `详情与操作：${selected.label}` : "请选择左侧记录"}
            </h2>
            {!selected ? (
              <p className="text-xs text-[var(--muted)]">点击左侧任意行可查看白名单脱敏摘要并执行受控操作。</p>
            ) : (
              <div className="space-y-4">
                <dl className="grid gap-2 text-xs">
                  {Object.entries(selected.facts ?? {}).map(([k, v]) => (
                    <div key={k} className="flex justify-between gap-2 rounded bg-[var(--surface-subtle)] px-3 py-2">
                      <dt className="lk-mono text-[var(--muted)]">{k}</dt>
                      <dd className="lk-mono break-all font-medium text-[var(--fg)]">{v || "—"}</dd>
                    </div>
                  ))}
                </dl>

                {actions.length > 0 || extraRefundMode ? (
                  <form className="space-y-3 border-t border-[var(--line)] pt-4" onSubmit={handleSubmit}>
                    {extraRefundMode ? (
                      <Field label="退款金额（最小货币单位，如分/美分）" required>
                        {(props) => (
                          <TextInput
                            {...props}
                            type="number"
                            min="1"
                            value={refundAmount}
                            onChange={(e) => setRefundAmount(e.target.value)}
                          />
                        )}
                      </Field>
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
                      <Field label="期望版本（乐观锁）">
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
        </div>
      </div>
    </AdminShell>
  );
}
