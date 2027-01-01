import { useEffect, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import {
  Alert,
  Button,
  DetailPanelSkeleton,
  EmptyState,
  Field,
  FormSkeleton,
  Select,
  StatusBadge,
  TableSkeleton,
  TextArea,
  TextInput,
  useFeedback,
} from "@linketic/ui";
import { AdminShell } from "../components/AdminShell";
import { MetaNote } from "../components/MetaNote";
import { useStaffAuth } from "../lib/staffAuth";
import { StaffApiError, staffFetch } from "../lib/staffClient";

export interface StaffReportActionItem {
  id: string;
  action: string;
  reason: string;
  actor_id?: string | null;
  created_at: string;
}

export interface StaffReportRow {
  id: string;
  category: string;
  state: string;
  summary: string;
  created_at: string;
  subject_id?: string;
  actions?: StaffReportActionItem[];
}

const ACTION_ZH: Record<string, string> = {
  assign: "分派核查",
  request_info: "要求补材料",
  suspend: "限制 / 暂停分发",
  reject: "驳回举报",
  approve: "复核通过",
  restore: "解除限制",
  resolve: "结案办结",
};

const CATEGORY_ZH: Record<string, string> = {
  phishing: "钓鱼欺诈",
  malware: "恶意软件",
  copyright: "侵权内容",
  spam: "垃圾信息",
  privacy: "侵犯隐私",
  other: "其他违规",
};

const STATE_META: Record<string, { label: string; tone: "neutral" | "brand" | "ok" | "warn" | "danger" }> = {
  received: { label: "待分派", tone: "warn" },
  triaged: { label: "已分派", tone: "brand" },
  investigating: { label: "核查中", tone: "brand" },
  needs_info: { label: "待补材料", tone: "warn" },
  approved: { label: "已核准", tone: "ok" },
  restricted: { label: "已限制", tone: "danger" },
  dismissed: { label: "已驳回", tone: "neutral" },
  appealed: { label: "申诉中", tone: "warn" },
  upheld: { label: "维持限制", tone: "danger" },
  restored: { label: "已恢复", tone: "ok" },
  closed: { label: "已结案", tone: "neutral" },
};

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

export function ReportsQueuePage() {
  const { staff, role } = useStaffAuth();
  const [stateFilter, setStateFilter] = useState("");
  const [keyword, setKeyword] = useState("");
  const [debouncedKeyword, setDebouncedKeyword] = useState("");
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [cursorStack, setCursorStack] = useState<string[]>([]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const next = keyword.trim();
      setDebouncedKeyword((prev) => {
        if (prev !== next) {
          setCursor(undefined);
          setCursorStack([]);
        }
        return next;
      });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [keyword]);

  const query = useQuery({
    queryKey: ["staff", role ?? "anon", "reports", stateFilter, debouncedKeyword, cursor ?? ""],
    queryFn: () => {
      const qs = new URLSearchParams();
      if (stateFilter) qs.set("state", stateFilter);
      if (debouncedKeyword) qs.set("q", debouncedKeyword);
      if (cursor) qs.set("cursor", cursor);
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      return staffFetch<{ items: StaffReportRow[]; next_cursor: string | null }>(
        `/api/v1/staff/reports${suffix}`,
      );
    },
    enabled: Boolean(staff),
  });

  if (!staff) {
    return (
      <AdminShell title="资源与举报">
        <div className="adm-ledger p-8">
          <EmptyState
            kind="forbidden"
            title="请先完成员工身份认证"
            action={
              <Link to="/login" className="lk-btn lk-btn-primary no-underline">
                前往员工登录
              </Link>
            }
          />
        </div>
      </AdminShell>
    );
  }

  const rawItems = query.data?.items ?? [];
  const nextCursor = query.data?.next_cursor ?? null;
  const items = rawItems.filter((r) => {
    const q = keyword.trim().toLowerCase();
    if (!q) return true;
    return (
      r.id.toLowerCase().includes(q) ||
      (r.summary ?? "").toLowerCase().includes(q) ||
      (r.subject_id ?? "").toLowerCase().includes(q)
    );
  });

  return (
    <AdminShell
      title="举报队列"
      subtitle="处理用户提交的违规举报"
    >
      <div className="space-y-4">
        <div className="adm-toolbar">
          <div className="adm-filter-bar">
            <div className="adm-filter-group">
              <div className="w-full max-w-[260px]">
                <TextInput
                  type="search"
                  aria-label="搜索举报工单"
                  placeholder="搜索摘要、工单 ID 或关联对象…"
                  value={keyword}
                  onChange={(e) => setKeyword(e.target.value)}
                />
              </div>
              <div className="w-full max-w-[220px]">
                <Select
                  aria-label="按举报状态筛选"
                  value={stateFilter}
                  onChange={(e) => {
                    setStateFilter(e.target.value);
                    setCursor(undefined);
                    setCursorStack([]);
                  }}
                >
                  <option value="">全部状态</option>
                  <option value="received">待分派</option>
                  <option value="triaged">已分派</option>
                  <option value="investigating">核查中</option>
                  <option value="needs_info">待补材料</option>
                  <option value="approved">已核准</option>
                  <option value="restricted">已限制</option>
                  <option value="dismissed">已驳回</option>
                  <option value="restored">已恢复</option>
                  <option value="closed">已结案</option>
                </Select>
              </div>
            </div>
            <div className="adm-filter-actions">
              <Button variant="secondary" size="sm" onClick={() => void query.refetch()}>
                刷新队列
              </Button>
            </div>
          </div>
        </div>

        <div className="adm-ledger">
          {query.isError ? (
            <div className="p-8">
              <EmptyState
                kind={
                  query.error instanceof StaffApiError && query.error.status === 403
                    ? "forbidden"
                    : "error"
                }
                title={
                  query.error instanceof StaffApiError && query.error.status === 403
                    ? "当前员工角色无权查看举报队列"
                    : "加载举报队列失败"
                }
                description={query.error instanceof Error ? query.error.message : "请稍后重试。"}
              />
            </div>
          ) : query.isLoading ? (
            <div className="p-4" role="status" aria-label="正在加载举报队列">
              <span className="sr-only">正在加载举报队列…</span>
              <TableSkeleton rows={5} cols={6} />
            </div>
          ) : items.length === 0 ? (
            <div className="p-8">
              <EmptyState kind="empty" title="当前队列无举报工单" description="免登录举报提交后将按时间排序进入此队列。" />
            </div>
          ) : (
            <>
              <div className="adm-table-wrap">
              <table className="lk-table adm-table w-full border-collapse text-sm">
                <thead>
                  <tr className="text-left text-xs text-[var(--muted)]">
                    <th className="whitespace-nowrap px-4 py-3 font-semibold">摘要 / 工单 ID</th>
                    <th className="whitespace-nowrap px-3.5 py-3 font-semibold">类别</th>
                    <th className="whitespace-nowrap px-3.5 py-3 font-semibold">关联对象</th>
                    <th className="whitespace-nowrap px-3.5 py-3 font-semibold">状态</th>
                    <th className="whitespace-nowrap px-3.5 py-3 font-semibold">提交时间</th>
                    <th className="whitespace-nowrap px-4 py-3 text-right font-semibold">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--line)]">
                  {items.map((row) => {
                    const meta = STATE_META[row.state] ?? { label: "未知状态", tone: "neutral" as const };
                    return (
                      <tr key={row.id} className="adm-row-hover">
                        <td className="max-w-[260px] px-4 py-3">
                          <Link
                            to="/reports/$id"
                            params={{ id: row.id }}
                            className="block truncate font-medium text-[var(--fg)] no-underline hover:text-[var(--accent-ink)]"
                          >
                            {row.summary || row.id}
                          </Link>
                          <div className="lk-mono max-w-[200px] truncate text-xs text-[var(--muted)]" title={row.id}>{row.id}</div>
                        </td>
                        <td className="whitespace-nowrap px-3.5 py-3 text-xs text-[var(--fg)]">
                          {CATEGORY_ZH[row.category] ?? row.category}
                        </td>
                        <td className="lk-mono max-w-[160px] truncate px-3.5 py-3 text-xs text-[var(--muted)]" title={row.subject_id ?? ""}>
                          {row.subject_id ?? "—"}
                        </td>
                        <td className="whitespace-nowrap px-3.5 py-3">
                          <StatusBadge tone={meta.tone} label={meta.label} />
                        </td>
                        <td className="lk-tabular whitespace-nowrap px-3.5 py-3 text-xs text-[var(--muted)]">
                          {formatTime(row.created_at)}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 text-right">
                          <Link
                            to="/reports/$id"
                            params={{ id: row.id }}
                            className="lk-btn lk-btn-secondary lk-btn-sm shrink-0 whitespace-nowrap no-underline"
                          >
                            处理详情
                          </Link>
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
        </div>
      </div>
    </AdminShell>
  );
}

export function ReportDetailPage() {
  const { id } = useParams({ from: "/reports/$id" });
  const { staff, role } = useStaffAuth();
  const isSuperAdmin = role === "super_admin";

  const [action, setAction] = useState<
    "assign" | "suspend" | "reject" | "restore" | "approve" | "request_info" | "resolve"
  >("assign");
  const [reason, setReason] = useState("");
  const [reviewOf, setReviewOf] = useState("");
  const [note, setNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useFeedback<{ tone: "ok" | "warn" | "danger"; text: string }>();

  const detailQuery = useQuery({
    queryKey: ["staff", role ?? "anon", "report", id],
    queryFn: () => staffFetch<StaffReportRow>(`/api/v1/staff/reports/${encodeURIComponent(id)}`),
    enabled: Boolean(staff && id),
  });

  if (!staff) {
    return (
      <AdminShell title="举报详情">
        <div className="adm-ledger p-8">
          <EmptyState kind="forbidden" title="请先登录授权员工账号" />
        </div>
      </AdminShell>
    );
  }

  const row = detailQuery.data;
  const meta = row ? (STATE_META[row.state] ?? { label: "未知状态", tone: "neutral" as const }) : null;

  const handleDecision = async (event: FormEvent) => {
    event.preventDefault();
    if (!reason.trim()) {
      setFeedback({ tone: "warn", text: "请填写处置事由。" });
      return;
    }
    setSubmitting(true);
    setFeedback(null);
    try {
      await staffFetch(`/api/v1/staff/reports/${encodeURIComponent(id)}/decisions`, {
        method: "POST",
        body: JSON.stringify({
          action,
          reason: reason.trim(),
          ...(!isSuperAdmin && reviewOf.trim() ? { review_of: reviewOf.trim() } : {}),
          ...(note.trim() ? { note: note.trim() } : {}),
        }),
      });
      setReason("");
      setNote("");
      await detailQuery.refetch();
      setFeedback({
        tone: "ok",
        text: "处置决策已提交并记录审计。若涉及误封恢复，资源原有的暂停、过期与访问密码会保持不变。",
      });
    } catch (err) {
      setFeedback({
        tone: "danger",
        text: err instanceof Error ? err.message : "提交处置失败，请稍后重试。",
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AdminShell
      title="举报详情与处置"
      subtitle={`工单 ${id}`}
    >
      <div className="space-y-5">
        <div className="adm-toolbar flex flex-wrap items-center justify-between gap-2">
          <Link to="/reports" className="lk-btn lk-btn-ghost lk-btn-sm whitespace-nowrap no-underline">
            返回举报队列
          </Link>
          <Button variant="secondary" size="sm" onClick={() => void detailQuery.refetch()}>
            刷新工单
          </Button>
        </div>

        {feedback ? <Alert tone={feedback.tone}>{feedback.text}</Alert> : null}

        {detailQuery.isError ? (
          <div className="adm-ledger p-8">
            <EmptyState
              kind={detailQuery.error instanceof StaffApiError && detailQuery.error.status === 403 ? "forbidden" : "error"}
              title="无法加载举报详情"
              description={detailQuery.error instanceof Error ? detailQuery.error.message : "请重试。"}
            />
          </div>
        ) : !row ? (
          <div className="grid gap-6 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]" role="status" aria-label="正在加载举报工单">
            <span className="sr-only">正在加载工单…</span>
            <section className="py-2">
              <DetailPanelSkeleton />
            </section>
            <section className="adm-detail-pane">
              <FormSkeleton fields={4} />
            </section>
          </div>
        ) : (
          <div className="grid gap-6 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
            <div className="adm-section">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <h2 className="text-lg font-semibold text-[var(--fg)]">
                    {row.summary || "举报工单"}
                  </h2>
                  <p className="lk-mono mt-0.5 text-xs text-[var(--muted)]">{row.id}</p>
                </div>
                {meta ? <StatusBadge tone={meta.tone} label={meta.label} /> : null}
              </div>

              <MetaNote badge="隐私隔离">
                举报人联系信息已与被举报方隔离；审核时请查阅快照与扫描摘要，勿直接访问不可信外链。
              </MetaNote>

              <dl className="adm-kv-list">
                <div className="adm-kv-row">
                  <dt className="text-xs text-[var(--muted)]">举报类别</dt>
                  <dd className="text-sm font-medium text-[var(--fg)]">
                    {CATEGORY_ZH[row.category] ?? row.category}
                  </dd>
                </div>
                <div className="adm-kv-row">
                  <dt className="text-xs text-[var(--muted)]">关联对象 ID</dt>
                  <dd className="lk-mono break-all text-right text-xs font-medium text-[var(--fg)]">
                    {row.subject_id ?? "未关联内部资源"}
                  </dd>
                </div>
                <div className="adm-kv-row">
                  <dt className="text-xs text-[var(--muted)]">当前状态</dt>
                  <dd className="text-sm font-medium text-[var(--fg)]">
                    {meta?.label ?? row.state}
                  </dd>
                </div>
                <div className="adm-kv-row">
                  <dt className="text-xs text-[var(--muted)]">提交时间</dt>
                  <dd className="lk-tabular text-sm font-medium text-[var(--fg)]">
                    {formatTime(row.created_at)}
                  </dd>
                </div>
              </dl>

              <section className="space-y-2.5 border-t border-[var(--line)] pt-4" aria-label="历史处置记录">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-[var(--fg)]">
                    历史处置记录（{row.actions?.length ?? 0}）
                  </h3>
                  {!isSuperAdmin ? (
                    <span className="text-xs text-[var(--muted)]">
                      点选记录可填入双人复核原决策编号
                    </span>
                  ) : null}
                </div>
                {!row.actions || row.actions.length === 0 ? (
                  <p className="text-xs text-[var(--muted)]">暂无历史处置动作记录。</p>
                ) : (
                  <ol className="divide-y divide-[var(--line)] border-y border-[var(--line)]">
                    {row.actions.map((act) => {
                      const selectedForReview = !isSuperAdmin && reviewOf === act.id;
                      const canPickForReview =
                        !isSuperAdmin && (act.action === "suspend" || act.action === "reject");
                      return (
                        <li
                          key={act.id}
                          className={`space-y-1 py-3 text-xs ${selectedForReview ? "adm-row-selected px-2" : ""}`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <StatusBadge
                                tone={
                                  act.action === "suspend" || act.action === "reject"
                                    ? "danger"
                                    : act.action === "restore" || act.action === "approve"
                                      ? "ok"
                                      : "neutral"
                                }
                                label={ACTION_ZH[act.action] ?? act.action}
                                dot={false}
                              />
                              <span className="lk-tabular text-[var(--muted)]">
                                {formatTime(act.created_at)}
                              </span>
                            </div>
                            {canPickForReview ? (
                              <Button
                                type="button"
                                size="sm"
                                variant={selectedForReview ? "primary" : "secondary"}
                                onClick={() => setReviewOf(act.id)}
                              >
                                {selectedForReview ? "已选为原决策" : "选为复核依据"}
                              </Button>
                            ) : null}
                          </div>
                          <p className="text-[var(--fg)]">{act.reason || "—"}</p>
                          <p className="lk-mono text-[11px] text-[var(--muted)]">
                            ID：{act.id}
                            {act.actor_id ? ` · 操作人：${act.actor_id}` : ""}
                          </p>
                        </li>
                      );
                    })}
                  </ol>
                )}
              </section>
            </div>

            <aside className="adm-detail-pane">
              <div>
                <h2 className="text-base font-semibold text-[var(--fg)]">
                  {isSuperAdmin ? "管理员处置" : "处置与双人复核"}
                </h2>
                <p className="mt-1 text-xs leading-relaxed text-[var(--muted)]">
                  {isSuperAdmin
                    ? "管理员可直接裁决与恢复，变更将记入安全审计；恢复仅解除平台限制，保留原有的暂停、过期与访问密码。"
                    : "高影响处置需由另一位有权员工填写原决策编号复核通过；恢复仅解除本次平台限制，保留原有的暂停、过期与访问密码。"}
                </p>
              </div>

              <form className="space-y-4" onSubmit={handleDecision} noValidate>
                <Field label="处置动作" required>
                  {(props) => (
                    <Select
                      {...props}
                      value={action}
                      onChange={(e) =>
                        setAction(
                          e.target.value as
                            | "assign"
                            | "suspend"
                            | "reject"
                            | "restore"
                            | "approve"
                            | "request_info"
                            | "resolve",
                        )
                      }
                    >
                      <option value="assign">分派核查</option>
                      <option value="request_info">要求补充证据</option>
                      <option value="suspend">局部限制 / 暂停分发</option>
                      <option value="reject">驳回举报</option>
                      <option value="approve">
                        {isSuperAdmin ? "审核通过" : "复核通过（需填原决策编号）"}
                      </option>
                      <option value="restore">解除限制（保留原暂停 / 密码态）</option>
                      <option value="resolve">结案办结</option>
                    </Select>
                  )}
                </Field>

                <Field label="处置事由（必填，记入审计）" required>
                  {(props) => (
                    <TextArea
                      {...props}
                      rows={3}
                      placeholder="请说明判断依据与核查事实…"
                      value={reason}
                      onChange={(e) => setReason(e.target.value)}
                    />
                  )}
                </Field>

                {!isSuperAdmin ? (
                  <Field
                    label="原决策编号（双人复核时填写）"
                    help="服务端强制校验复核人与原处置人不能为同一员工"
                  >
                    {(props) => (
                      <TextInput
                        {...props}
                        placeholder="请输入原处置记录编号（UUID）"
                        value={reviewOf}
                        onChange={(e) => setReviewOf(e.target.value)}
                      />
                    )}
                  </Field>
                ) : null}

                <Field label="内部备注（可选，不对用户展示）">
                  {(props) => (
                    <TextInput
                      {...props}
                      placeholder="内部协作说明"
                      value={note}
                      onChange={(e) => setNote(e.target.value)}
                    />
                  )}
                </Field>

                <Button
                  type="submit"
                  variant={action === "suspend" ? "danger" : "primary"}
                  fullWidth
                  pending={submitting}
                  loadingLabel="提交中…"
                >
                  提交处置决策
                </Button>
              </form>
            </aside>
          </div>
        )}
      </div>
    </AdminShell>
  );
}
