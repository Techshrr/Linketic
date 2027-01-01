import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import {
  Alert,
  Button,
  ConfirmDialog,
  DetailPanelSkeleton,
  EmptyState,
  Field,
  FormSkeleton,
  ListSkeleton,
  Select,
  Skeleton,
  StatusBadge,
  TableSkeleton,
  TextArea,
  TextInput,
  useFeedback,
} from "@linketic/ui";
import { AdminShell } from "../components/AdminShell";
import { MetaNote } from "../components/MetaNote";
import { formatObjectKind, formatStaffRole } from "../lib/auditLabels";
import { useStaffAuth } from "../lib/staffAuth";
import { StaffApiError, staffFetch } from "../lib/staffClient";

export interface StaffTicketItem {
  id: string;
  ticket_no: string;
  category: string;
  priority: string;
  status: string;
  title: string;
  description: string;
  created_by_kind: "user" | "staff";
  created_by_id: string;
  created_ip: string;
  version: number;
  created_at: string;
  updated_at: string;
  workspace_id?: string;
  workspace_name?: string;
  user_id?: string;
  user_label?: string;
  related_kind?: string;
  related_id?: string;
  assigned_staff_id?: string;
  assigned_staff_label?: string;
  submitted_by_staff_id?: string;
  submitted_by_label?: string;
  approved_by_staff_id?: string;
  approved_by_label?: string;
  decision_note?: string;
  closed_at?: string;
}

export interface StaffTicketComment {
  id: string;
  author_kind: "user" | "staff" | "system";
  author_id?: string;
  author_label: string;
  event_type: "comment" | "internal_note" | "status_change" | "assign" | "approval";
  internal: boolean;
  body: string;
  meta?: Record<string, unknown>;
  created_at: string;
}

export interface StaffOption {
  id: string;
  role: string;
  label: string;
}

interface TicketCounts {
  open: number;
  in_progress: number;
  pending_approval: number;
  approved: number;
  rejected: number;
  resolved: number;
  closed: number;
  total: number;
}

const CATEGORY_ZH: Record<string, string> = {
  support: "技术支持",
  approval: "内部审批",
  abuse: "风控与举报",
  billing: "账单与退款",
  domain: "域名与证书",
  ops: "运维协同",
};

const PRIORITY_META: Record<string, { label: string; tone: "neutral" | "brand" | "warn" | "danger" }> = {
  low: { label: "低", tone: "neutral" },
  normal: { label: "普通", tone: "brand" },
  high: { label: "高", tone: "warn" },
  urgent: { label: "紧急", tone: "danger" },
};

const STATUS_META: Record<string, { label: string; tone: "neutral" | "brand" | "ok" | "warn" | "danger" }> = {
  open: { label: "待受理", tone: "warn" },
  in_progress: { label: "处理中", tone: "brand" },
  pending_approval: { label: "待审批", tone: "warn" },
  approved: { label: "已批准", tone: "ok" },
  rejected: { label: "已驳回", tone: "danger" },
  resolved: { label: "已解决", tone: "ok" },
  closed: { label: "已关闭", tone: "neutral" },
};

const EVENT_LABEL_ZH: Record<string, string> = {
  comment: "公开回复（客户可见）",
  internal_note: "内部备注（仅员工可见）",
  status_change: "状态流转",
  assign: "认领 / 转派",
  approval: "审批记录",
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

export function TicketsQueuePage() {
  const { staff, role } = useStaffAuth();
  const isSuperAdmin = role === "super_admin";

  const [statusFilter, setStatusFilter] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("");
  const [priorityFilter, setPriorityFilter] = useState("");
  const [keyword, setKeyword] = useState("");
  const [mineOnly, setMineOnly] = useState(false);
  const [pendingApprovalOnly, setPendingApprovalOnly] = useState(false);
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [cursorStack, setCursorStack] = useState<string[]>([]);

  const resetPaging = () => {
    setCursor(undefined);
    setCursorStack([]);
  };

  // 新建内部工单
  const [showCreate, setShowCreate] = useState(false);
  const [newCategory, setNewCategory] = useState("approval");
  const [newPriority, setNewPriority] = useState("normal");
  const [newTitle, setNewTitle] = useState("");
  const [newDesc, setNewDesc] = useState("");
  const [newRelatedKind, setNewRelatedKind] = useState("");
  const [newRelatedId, setNewRelatedId] = useState("");
  const [newSubmitApproval, setNewSubmitApproval] = useState(true);
  const [creating, setCreating] = useState(false);
  const [feedback, setFeedback] = useFeedback<{ tone: "ok" | "warn" | "danger"; text: string }>();

  const listQuery = useQuery({
    queryKey: [
      "staff",
      role ?? "anon",
      "tickets",
      statusFilter,
      categoryFilter,
      priorityFilter,
      mineOnly,
      pendingApprovalOnly,
      keyword.trim(),
      cursor ?? "",
    ],
    queryFn: () => {
      const qs = new URLSearchParams();
      if (statusFilter) qs.set("status", statusFilter);
      if (categoryFilter) qs.set("category", categoryFilter);
      if (priorityFilter) qs.set("priority", priorityFilter);
      if (mineOnly) qs.set("mine", "true");
      if (pendingApprovalOnly) qs.set("pending_approval", "true");
      if (keyword.trim()) qs.set("q", keyword.trim());
      if (cursor) qs.set("cursor", cursor);
      qs.set("limit", "50");
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      return staffFetch<{
        items: StaffTicketItem[];
        counts: TicketCounts;
        next_cursor: string | null;
      }>(`/api/v1/staff/tickets${suffix}`);
    },
    enabled: Boolean(staff),
  });

  const handleCreate = async (event: FormEvent) => {
    event.preventDefault();
    if (newTitle.trim().length < 2) {
      setFeedback({ tone: "warn", text: "请填写 2–120 个字符的工单标题。" });
      return;
    }
    if (newDesc.trim().length < 5) {
      setFeedback({ tone: "warn", text: "请填写 5–4000 个字符的工单说明。" });
      return;
    }
    setCreating(true);
    setFeedback(null);
    try {
      const payload: Record<string, unknown> = {
        category: newCategory,
        priority: newPriority,
        title: newTitle.trim(),
        description: newDesc.trim(),
        submit_approval: newSubmitApproval,
      };
      if (newRelatedKind.trim()) payload.related_kind = newRelatedKind.trim();
      if (newRelatedId.trim()) payload.related_id = newRelatedId.trim();

      const created = await staffFetch<StaffTicketItem>("/api/v1/staff/tickets", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      setNewTitle("");
      setNewDesc("");
      setNewRelatedKind("");
      setNewRelatedId("");
      setShowCreate(false);
      await listQuery.refetch();
      setFeedback({
        tone: "ok",
        text: `已发起内部工单「${created.ticket_no}」（${created.title}）。`,
      });
    } catch (err) {
      setFeedback({
        tone: "danger",
        text: err instanceof Error ? err.message : "发起内部工单失败。",
      });
    } finally {
      setCreating(false);
    }
  };

  const counts = listQuery.data?.counts ?? {
    open: 0,
    in_progress: 0,
    pending_approval: 0,
    approved: 0,
    rejected: 0,
    resolved: 0,
    closed: 0,
    total: 0,
  };
  const items = listQuery.data?.items ?? [];
  const nextCursor = listQuery.data?.next_cursor ?? null;

  const summaryTabs = [
    { key: "", label: "全部", count: counts.total },
    { key: "open", label: "待受理", count: counts.open },
    { key: "in_progress", label: "处理中", count: counts.in_progress },
    { key: "pending_approval", label: "待审批", count: counts.pending_approval },
    { key: "resolved", label: "已解决", count: counts.resolved },
    { key: "closed", label: "已关闭", count: counts.closed },
  ];

  return (
    <AdminShell
      title="工单流转"
      subtitle="处理客户支持与内部审批工单"
    >
      <div className="space-y-5">
        <MetaNote>
          {isSuperAdmin
            ? "超级管理员可审批、编辑与删除工单，所有变更均记入安全审计。"
            : "内部审批单需由其他有权员工或管理员审批；公开回复与结单将自动邮件通知客户。"}
        </MetaNote>

        {feedback ? <Alert tone={feedback.tone}>{feedback.text}</Alert> : null}

        {/* 状态概览条（复用连体 lk-kpi-strip 风格） */}
        {listQuery.isLoading ? (
          <div className="lk-kpi-strip" data-cols="6" aria-hidden="true">
            {[0, 1, 2, 3, 4, 5].map((i) => (
              <div key={i} className="lk-kpi-cell space-y-2">
                <Skeleton width="46%" height={12} radius={5} />
                <Skeleton width="32%" height={22} radius={6} />
              </div>
            ))}
          </div>
        ) : (
          <div className="lk-kpi-strip" data-cols="6">
            {summaryTabs.map((tab) => {
              const active = statusFilter === tab.key && !pendingApprovalOnly;
              return (
                <button
                  key={tab.key || "all"}
                  type="button"
                  onClick={() => {
                    setStatusFilter(tab.key);
                    setPendingApprovalOnly(false);
                    resetPaging();
                  }}
                  className={`lk-kpi-cell text-left transition-colors ${
                    active
                      ? "bg-[var(--tone-blue-bg)]"
                      : "hover:bg-[var(--surface-subtle)]"
                  }`}
                >
                  <span className="text-xs text-[var(--muted)]">{tab.label}</span>
                  <span className="lk-tabular text-lg font-semibold text-[var(--fg)]">
                    {tab.count}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {/* 工具与筛选栏 */}
        <div className="adm-toolbar">
          <div className="adm-filter-bar">
            <div className="adm-filter-group">
              <div className="w-full max-w-[230px]">
                <TextInput
                  type="search"
                  aria-label="搜索工单"
                  placeholder="搜索工单号、标题或描述…"
                  value={keyword}
                  onChange={(e) => {
                    setKeyword(e.target.value);
                    resetPaging();
                  }}
                />
              </div>
              <div className="w-full max-w-[144px]">
                <Select
                  aria-label="按分类筛选"
                  value={categoryFilter}
                  onChange={(e) => {
                    setCategoryFilter(e.target.value);
                    resetPaging();
                  }}
                >
                  <option value="">全部分类</option>
                  {Object.entries(CATEGORY_ZH).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </Select>
              </div>
              <div className="w-full max-w-[132px]">
                <Select
                  aria-label="按优先级筛选"
                  value={priorityFilter}
                  onChange={(e) => {
                    setPriorityFilter(e.target.value);
                    resetPaging();
                  }}
                >
                  <option value="">全部优先级</option>
                  <option value="urgent">紧急</option>
                  <option value="high">高</option>
                  <option value="normal">普通</option>
                  <option value="low">低</option>
                </Select>
              </div>
              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  variant={mineOnly ? "primary" : "secondary"}
                  onClick={() => {
                    setMineOnly((v) => !v);
                    resetPaging();
                  }}
                >
                  指派给我
                </Button>
                <Button
                  size="sm"
                  variant={pendingApprovalOnly ? "primary" : "secondary"}
                  onClick={() => {
                    setPendingApprovalOnly((v) => {
                      const next = !v;
                      if (next) setStatusFilter("");
                      return next;
                    });
                    resetPaging();
                  }}
                >
                  待审批
                </Button>
              </div>
            </div>

            <div className="adm-filter-actions">
              <Button size="sm" variant="secondary" onClick={() => void listQuery.refetch()}>
                刷新
              </Button>
              <Button
                size="sm"
                variant={showCreate ? "secondary" : "primary"}
                onClick={() => {
                  setShowCreate((v) => !v);
                  setFeedback(null);
                }}
              >
                {showCreate ? "收起表单" : "发起内部工单"}
              </Button>
            </div>
          </div>
        </div>

        {/* 发起内部工单折叠表单 */}
        {showCreate ? (
          <section className="adm-split-section border-b border-[var(--line)]" aria-label="发起内部工单">
            <div className="adm-split-aside">
              <h2 className="adm-split-title">发起内部协同 / 审批工单</h2>
              <p className="adm-split-desc">
                创建时将自动记录您的操作来源 IP 并写入审计日志；勾选直接提交审批后将进入待审批队列。
              </p>
            </div>
            <form className="adm-split-body grid gap-4 sm:grid-cols-2" onSubmit={handleCreate} noValidate>
              <Field label="工单分类" required>
                {(props) => (
                  <Select
                    {...props}
                    value={newCategory}
                    onChange={(e) => setNewCategory(e.target.value)}
                  >
                    {Object.entries(CATEGORY_ZH).map(([k, v]) => (
                      <option key={k} value={k}>
                        {v}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
              <Field label="优先级" required>
                {(props) => (
                  <Select
                    {...props}
                    value={newPriority}
                    onChange={(e) => setNewPriority(e.target.value)}
                  >
                    <option value="low">低</option>
                    <option value="normal">普通</option>
                    <option value="high">高</option>
                    <option value="urgent">紧急</option>
                  </Select>
                )}
              </Field>
              <div className="sm:col-span-2">
                <Field label="工单标题（2–120 字）" required>
                  {(props) => (
                    <TextInput
                      {...props}
                      value={newTitle}
                      maxLength={120}
                      placeholder="简洁概括需要协同或审批的事项…"
                      onChange={(e) => setNewTitle(e.target.value)}
                    />
                  )}
                </Field>
              </div>
              <div className="sm:col-span-2">
                <Field label="详细说明（5–4000 字）" required>
                  {(props) => (
                    <TextArea
                      {...props}
                      rows={3}
                      maxLength={4000}
                      value={newDesc}
                      placeholder="写明背景事实、期望变更、风险评估或关联工单信息…"
                      onChange={(e) => setNewDesc(e.target.value)}
                    />
                  )}
                </Field>
              </div>
              <Field label="关联对象类型" optional>
                {(props) => (
                  <Select
                    {...props}
                    value={newRelatedKind}
                    onChange={(e) => setNewRelatedKind(e.target.value)}
                  >
                    <option value="">不关联</option>
                    <option value="user">客户账号</option>
                    <option value="workspace">工作空间</option>
                    <option value="resource">内容资源</option>
                    <option value="domain">域名</option>
                    <option value="invoice">账单发票</option>
                    <option value="report">举报工单</option>
                  </Select>
                )}
              </Field>
              <Field label="关联对象 ID（UUID）" optional>
                {(props) => (
                  <TextInput
                    {...props}
                    value={newRelatedId}
                    placeholder="可选 UUID"
                    onChange={(e) => setNewRelatedId(e.target.value)}
                  />
                )}
              </Field>
              <div className="flex flex-wrap items-center justify-between gap-3 sm:col-span-2">
                <label className="flex cursor-pointer items-center gap-2 text-sm text-[var(--fg)]">
                  <input
                    type="checkbox"
                    checked={newSubmitApproval}
                    onChange={(e) => setNewSubmitApproval(e.target.checked)}
                    className="h-4 w-4 accent-[var(--brand)]"
                  />
                  <span>创建后直接提交审批（进入「待审批」状态）</span>
                </label>
                <div className="flex items-center gap-2">
                  <Button size="sm" variant="secondary" onClick={() => setShowCreate(false)}>
                    取消
                  </Button>
                  <Button
                    size="sm"
                    type="submit"
                    variant="primary"
                    pending={creating}
                    loadingLabel="提交中…"
                  >
                    创建内部工单
                  </Button>
                </div>
              </div>
            </form>
          </section>
        ) : null}

        {/* 工单列表 */}
        <section className="adm-ledger">
          {listQuery.isError ? (
            <div className="p-8">
              <EmptyState
                kind={
                  listQuery.error instanceof StaffApiError && listQuery.error.status === 403
                    ? "forbidden"
                    : "error"
                }
                title="加载工单列表失败"
                description={
                  listQuery.error instanceof Error ? listQuery.error.message : "请重试。"
                }
              />
            </div>
          ) : listQuery.isLoading ? (
            <div className="p-4" role="status" aria-label="正在加载工单列表">
              <span className="sr-only">正在加载…</span>
              <TableSkeleton rows={6} cols={8} />
            </div>
          ) : items.length === 0 ? (
            <div className="p-8">
              <EmptyState
                kind={
                  statusFilter || categoryFilter || priorityFilter || keyword || mineOnly || pendingApprovalOnly
                    ? "no-match"
                    : "empty"
                }
                title={
                  statusFilter || categoryFilter || priorityFilter || keyword || mineOnly || pendingApprovalOnly
                    ? "未找到匹配的工单"
                    : "暂无工单记录"
                }
                description="客户提交的支持工单或员工发起的内部审批工单将汇总在此。"
              />
            </div>
          ) : (
            <>
              <div className="adm-table-wrap">
              <table className="lk-table adm-table w-full border-collapse text-sm">
                <thead>
                  <tr className="text-left text-xs text-[var(--muted)]">
                    <th className="whitespace-nowrap px-3.5 py-2.5 font-semibold">工单号 / 标题</th>
                    <th className="whitespace-nowrap px-3 py-2.5 font-semibold">来源</th>
                    <th className="whitespace-nowrap px-3 py-2.5 font-semibold">提交 IP</th>
                    <th className="whitespace-nowrap px-3 py-2.5 font-semibold">分类</th>
                    <th className="whitespace-nowrap px-3 py-2.5 font-semibold">优先级</th>
                    <th className="whitespace-nowrap px-3 py-2.5 font-semibold">状态</th>
                    <th className="whitespace-nowrap px-3 py-2.5 font-semibold">指派人</th>
                    <th className="whitespace-nowrap px-3.5 py-2.5 font-semibold">更新时间</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--line)]">
                  {items.map((row) => {
                    const pm = PRIORITY_META[row.priority] ?? { label: row.priority, tone: "neutral" as const };
                    const sm = STATUS_META[row.status] ?? { label: row.status, tone: "neutral" as const };
                    return (
                      <tr key={row.id} className="adm-row-hover">
                        <td className="max-w-[260px] px-3.5 py-3">
                          <Link
                            to="/tickets/$id"
                            params={{ id: row.id }}
                            className="block truncate font-medium text-[var(--fg)] no-underline hover:text-[var(--brand)]"
                          >
                            {row.title}
                          </Link>
                          <span className="lk-mono text-xs text-[var(--muted)]">
                            {row.ticket_no}
                          </span>
                        </td>
                        <td className="whitespace-nowrap px-3 py-3 text-xs text-[var(--fg)]">
                          {row.created_by_kind === "user"
                            ? row.user_label
                              ? `客户 · ${row.user_label}`
                              : "客户"
                            : "内部员工"}
                        </td>
                        <td className="lk-mono whitespace-nowrap px-3 py-3 text-xs text-[var(--muted)]">
                          {row.created_ip || "—"}
                        </td>
                        <td className="whitespace-nowrap px-3 py-3 text-xs text-[var(--muted)]">
                          {CATEGORY_ZH[row.category] ?? row.category}
                        </td>
                        <td className="whitespace-nowrap px-3 py-3">
                          <StatusBadge tone={pm.tone} label={pm.label} dot={false} />
                        </td>
                        <td className="whitespace-nowrap px-3 py-3">
                          <StatusBadge tone={sm.tone} label={sm.label} />
                        </td>
                        <td className="max-w-[120px] truncate px-3 py-3 text-xs text-[var(--muted)]">
                          {row.assigned_staff_label || "未指派"}
                        </td>
                        <td className="lk-tabular whitespace-nowrap px-3.5 py-3 text-xs text-[var(--muted)]">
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
      </div>
    </AdminShell>
  );
}

export function TicketDetailPage() {
  const { id } = useParams({ from: "/tickets/$id" });
  const navigate = useNavigate();
  const { staff, role } = useStaffAuth();
  const isSuperAdmin = role === "super_admin";

  const [replyTab, setReplyTab] = useState<"public" | "internal">("public");
  const [replyBody, setReplyBody] = useState("");
  const [replyBusy, setReplyBusy] = useState(false);

  const [assigneeId, setAssigneeId] = useState("");
  const [assignNote, setAssignNote] = useState("");
  const [transitionNote, setTransitionNote] = useState("");
  const [actionBusy, setActionBusy] = useState(false);

  // 超管直接编辑 / 删除
  const [showEdit, setShowEdit] = useState(false);
  const [editTitle, setEditTitle] = useState("");
  const [editDesc, setEditDesc] = useState("");
  const [editCategory, setEditCategory] = useState("support");
  const [editPriority, setEditPriority] = useState("normal");
  const [editStatus, setEditStatus] = useState("open");
  const [editBusy, setEditBusy] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);

  const [feedback, setFeedback] = useFeedback<{ tone: "ok" | "warn" | "danger"; text: string }>();

  const detailQuery = useQuery({
    queryKey: ["staff", role ?? "anon", "ticket", id],
    queryFn: () =>
      staffFetch<
        StaffTicketItem & {
          comments: StaffTicketComment[];
          staff_options: StaffOption[];
        }
      >(`/api/v1/staff/tickets/${encodeURIComponent(id)}`),
    enabled: Boolean(staff && id),
  });

  const ticket = detailQuery.data;
  const comments = ticket?.comments ?? [];
  const staffOptions = ticket?.staff_options ?? [];

  const isSelfSubmitted = Boolean(
    ticket &&
      staff &&
      (ticket.submitted_by_staff_id === staff.id ||
        (ticket.created_by_kind === "staff" && ticket.created_by_id === staff.id)),
  );

  const handleReplySubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!replyBody.trim()) {
      setFeedback({ tone: "warn", text: "请输入回复或备注内容。" });
      return;
    }
    setReplyBusy(true);
    setFeedback(null);
    try {
      await staffFetch(`/api/v1/staff/tickets/${encodeURIComponent(id)}/comments`, {
        method: "POST",
        body: JSON.stringify({
          body: replyBody.trim(),
          internal: replyTab === "internal",
        }),
      });
      setReplyBody("");
      await detailQuery.refetch();
      setFeedback({
        tone: "ok",
        text:
          replyTab === "internal"
            ? "内部备注已保存。"
            : ticket?.user_id
              ? "公开回复已发送，并已通知客户。"
              : "公开回复已保存。",
      });
    } catch (err) {
      setFeedback({
        tone: "danger",
        text: err instanceof Error ? err.message : "提交回复失败，请稍后重试。",
      });
    } finally {
      setReplyBusy(false);
    }
  };

  const handleAssign = async (targetStaffId?: string) => {
    setActionBusy(true);
    setFeedback(null);
    try {
      await staffFetch(`/api/v1/staff/tickets/${encodeURIComponent(id)}/assign`, {
        method: "POST",
        body: JSON.stringify({
          ...(targetStaffId ? { staff_id: targetStaffId } : {}),
          ...(assignNote.trim() ? { note: assignNote.trim() } : {}),
        }),
      });
      setAssignNote("");
      await detailQuery.refetch();
      setFeedback({ tone: "ok", text: "工单指派已更新。" });
    } catch (err) {
      setFeedback({
        tone: "danger",
        text: err instanceof Error ? err.message : "指派工单失败，请稍后重试。",
      });
    } finally {
      setActionBusy(false);
    }
  };

  const handleTransition = async (
    action: "start" | "submit_approval" | "approve" | "reject" | "resolve" | "close" | "reopen",
  ) => {
    setActionBusy(true);
    setFeedback(null);
    try {
      await staffFetch(`/api/v1/staff/tickets/${encodeURIComponent(id)}/transition`, {
        method: "POST",
        body: JSON.stringify({
          action,
          ...(transitionNote.trim() ? { note: transitionNote.trim() } : {}),
        }),
      });
      setTransitionNote("");
      await detailQuery.refetch();
      setFeedback({
        tone: "ok",
        text:
          (action === "resolve" || action === "close") && ticket?.user_id
            ? "工单状态已更新，并已发送结单通知。"
            : "工单状态已更新。",
      });
    } catch (err) {
      setFeedback({
        tone: "danger",
        text: err instanceof Error ? err.message : "更新工单状态失败，请稍后重试。",
      });
    } finally {
      setActionBusy(false);
    }
  };

  const openEditPanel = () => {
    if (!ticket) return;
    setEditTitle(ticket.title);
    setEditDesc(ticket.description);
    setEditCategory(ticket.category);
    setEditPriority(ticket.priority);
    setEditStatus(ticket.status);
    setShowEdit(true);
  };

  const handleEditSave = async (event: FormEvent) => {
    event.preventDefault();
    const trimmedTitle = editTitle.trim();
    const trimmedDesc = editDesc.trim();
    if (trimmedTitle.length < 2 || trimmedTitle.length > 120) {
      setFeedback({ tone: "warn", text: "工单标题长度须在 2–120 个字符之间。" });
      return;
    }
    if (trimmedDesc.length < 5 || trimmedDesc.length > 4000) {
      setFeedback({ tone: "warn", text: "工单描述长度须在 5–4000 个字符之间。" });
      return;
    }
    setEditBusy(true);
    setFeedback(null);
    try {
      await staffFetch(`/api/v1/staff/tickets/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: JSON.stringify({
          title: trimmedTitle,
          description: trimmedDesc,
          category: editCategory,
          priority: editPriority,
          status: editStatus,
        }),
      });
      setShowEdit(false);
      await detailQuery.refetch();
      setFeedback({ tone: "ok", text: "工单内容已更新。" });
    } catch (err) {
      setFeedback({
        tone: "danger",
        text: err instanceof Error ? err.message : "更新工单失败。",
      });
    } finally {
      setEditBusy(false);
    }
  };

  const handleDelete = async () => {
    setDeleteBusy(true);
    try {
      await staffFetch(`/api/v1/staff/tickets/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      setFeedback({ tone: "ok", text: "工单已删除。" });
      await navigate({ to: "/tickets" });
    } catch (err) {
      setDeleteOpen(false);
      setFeedback({
        tone: "danger",
        text: err instanceof Error ? err.message : "删除工单失败，请稍后重试。",
      });
    } finally {
      setDeleteBusy(false);
    }
  };

  const sm = ticket ? (STATUS_META[ticket.status] ?? { label: ticket.status, tone: "neutral" as const }) : null;
  const pm = ticket ? (PRIORITY_META[ticket.priority] ?? { label: ticket.priority, tone: "neutral" as const }) : null;

  return (
    <AdminShell
      title={ticket ? `工单 ${ticket.ticket_no}` : "工单详情"}
      subtitle={ticket ? ticket.title : "工单流转与沟通记录"}
    >
      <div className="space-y-5">
        <div className="adm-toolbar flex flex-wrap items-center justify-between gap-2">
          <Link to="/tickets" className="lk-btn lk-btn-ghost lk-btn-sm whitespace-nowrap no-underline">
            返回工单列表
          </Link>
          <div className="flex items-center gap-2">
            <Button size="sm" variant="secondary" onClick={() => void detailQuery.refetch()}>
              刷新
            </Button>
            {isSuperAdmin && ticket ? (
              <>
                <Button size="sm" variant="secondary" onClick={openEditPanel}>
                  编辑工单
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-[var(--tone-red-fg)] hover:text-[var(--tone-red-fg)]"
                  onClick={() => setDeleteOpen(true)}
                >
                  删除工单
                </Button>
              </>
            ) : null}
          </div>
        </div>

        {feedback ? <Alert tone={feedback.tone}>{feedback.text}</Alert> : null}

        {detailQuery.isError ? (
          <div className="adm-ledger p-8">
            <EmptyState
              kind={
                detailQuery.error instanceof StaffApiError && detailQuery.error.status === 404
                  ? "no-match"
                  : "error"
              }
              title="无法加载工单详情"
              description={detailQuery.error instanceof Error ? detailQuery.error.message : "请重试。"}
            />
          </div>
        ) : !ticket ? (
          <div className="grid gap-6 lg:grid-cols-[minmax(0,1.45fr)_minmax(300px,1fr)]" role="status" aria-label="正在加载工单详情">
            <span className="sr-only">正在加载…</span>
            <div className="space-y-6">
              <section className="py-2">
                <DetailPanelSkeleton />
              </section>
              <section className="adm-section-divider">
                <ListSkeleton rows={4} showAvatar={false} />
              </section>
            </div>
            <section className="adm-detail-pane">
              <FormSkeleton fields={4} />
            </section>
          </div>
        ) : (
          <div className="grid gap-6 lg:grid-cols-[minmax(0,1.45fr)_minmax(300px,1fr)]">
            <div className="min-w-0 space-y-6">
              {/* 超管直接编辑面板 */}
              {isSuperAdmin && showEdit ? (
                <section className="border-b border-[var(--line)] pb-6" aria-label="编辑工单">
                  <h2 className="text-sm font-semibold text-[var(--fg)]">超级管理员编辑工单</h2>
                  <form className="mt-4 grid gap-3 sm:grid-cols-2" onSubmit={handleEditSave}>
                    <div className="sm:col-span-2">
                      <Field label="标题（2–120 字）" required>
                        {(props) => (
                          <TextInput
                            {...props}
                            maxLength={120}
                            value={editTitle}
                            onChange={(e) => setEditTitle(e.target.value)}
                          />
                        )}
                      </Field>
                    </div>
                    <Field label="分类">
                      {(props) => (
                        <Select
                          {...props}
                          value={editCategory}
                          onChange={(e) => setEditCategory(e.target.value)}
                        >
                          {Object.entries(CATEGORY_ZH).map(([k, v]) => (
                            <option key={k} value={k}>
                              {v}
                            </option>
                          ))}
                        </Select>
                      )}
                    </Field>
                    <Field label="优先级">
                      {(props) => (
                        <Select
                          {...props}
                          value={editPriority}
                          onChange={(e) => setEditPriority(e.target.value)}
                        >
                          <option value="low">低</option>
                          <option value="normal">普通</option>
                          <option value="high">高</option>
                          <option value="urgent">紧急</option>
                        </Select>
                      )}
                    </Field>
                    <Field label="状态">
                      {(props) => (
                        <Select
                          {...props}
                          value={editStatus}
                          onChange={(e) => setEditStatus(e.target.value)}
                        >
                          {Object.entries(STATUS_META).map(([k, m]) => (
                            <option key={k} value={k}>
                              {m.label}
                            </option>
                          ))}
                        </Select>
                      )}
                    </Field>
                    <div className="sm:col-span-2">
                      <Field label="描述（5–4000 字）" required>
                        {(props) => (
                          <TextArea
                            {...props}
                            rows={3}
                            maxLength={4000}
                            value={editDesc}
                            onChange={(e) => setEditDesc(e.target.value)}
                          />
                        )}
                      </Field>
                    </div>
                    <div className="flex justify-end gap-2 sm:col-span-2">
                      <Button size="sm" variant="secondary" onClick={() => setShowEdit(false)}>
                        取消
                      </Button>
                      <Button size="sm" type="submit" variant="primary" pending={editBusy}>
                        保存修改
                      </Button>
                    </div>
                  </form>
                </section>
              ) : null}

              {/* 基础信息区 */}
              <section className="adm-section">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 space-y-1">
                    <h2 className="text-lg font-semibold text-[var(--fg)]">{ticket.title}</h2>
                    <p className="lk-mono text-xs text-[var(--muted)]">
                      {ticket.ticket_no} · 版本 v{ticket.version}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    {pm ? <StatusBadge tone={pm.tone} label={pm.label} dot={false} /> : null}
                    {sm ? <StatusBadge tone={sm.tone} label={sm.label} /> : null}
                  </div>
                </div>

                <p className="whitespace-pre-wrap text-sm leading-relaxed text-[var(--fg)]">
                  {ticket.description}
                </p>

                <dl className="adm-kv-list text-xs">
                  <div className="adm-kv-row text-xs">
                    <dt className="text-[var(--muted)]">提交 IP</dt>
                    <dd className="lk-mono font-medium text-[var(--fg)]">
                      {ticket.created_ip || "未记录"}
                    </dd>
                  </div>
                  <div className="adm-kv-row text-xs">
                    <dt className="text-[var(--muted)]">工单来源</dt>
                    <dd className="font-medium text-[var(--fg)]">
                      {ticket.created_by_kind === "user"
                        ? `客户${ticket.user_label ? `（${ticket.user_label}）` : ""}`
                        : "内部员工"}
                    </dd>
                  </div>
                  <div className="adm-kv-row text-xs">
                    <dt className="text-[var(--muted)]">分类</dt>
                    <dd className="font-medium text-[var(--fg)]">
                      {CATEGORY_ZH[ticket.category] ?? ticket.category}
                    </dd>
                  </div>
                  <div className="adm-kv-row text-xs">
                    <dt className="text-[var(--muted)]">当前指派</dt>
                    <dd className="font-medium text-[var(--fg)]">
                      {ticket.assigned_staff_label || "未指派"}
                    </dd>
                  </div>
                  {ticket.workspace_name ? (
                    <div className="adm-kv-row text-xs">
                      <dt className="text-[var(--muted)]">关联空间</dt>
                      <dd className="font-medium text-[var(--fg)]">{ticket.workspace_name}</dd>
                    </div>
                  ) : null}
                  {ticket.related_kind || ticket.related_id ? (
                    <div className="adm-kv-row text-xs">
                      <dt className="text-[var(--muted)]">关联对象</dt>
                      <dd className="break-all text-right font-medium text-[var(--fg)]">
                        {formatObjectKind(ticket.related_kind)}：
                        <span className="lk-mono">{ticket.related_id ?? "—"}</span>
                      </dd>
                    </div>
                  ) : null}
                  {ticket.submitted_by_label ? (
                    <div className="adm-kv-row text-xs">
                      <dt className="text-[var(--muted)]">提交审批人</dt>
                      <dd className="font-medium text-[var(--fg)]">{ticket.submitted_by_label}</dd>
                    </div>
                  ) : null}
                  {ticket.approved_by_label ? (
                    <div className="adm-kv-row text-xs">
                      <dt className="text-[var(--muted)]">审批人</dt>
                      <dd className="font-medium text-[var(--fg)]">{ticket.approved_by_label}</dd>
                    </div>
                  ) : null}
                  <div className="adm-kv-row text-xs">
                    <dt className="text-[var(--muted)]">创建时间</dt>
                    <dd className="lk-tabular text-[var(--fg)]">{formatTime(ticket.created_at)}</dd>
                  </div>
                  <div className="adm-kv-row text-xs">
                    <dt className="text-[var(--muted)]">更新时间</dt>
                    <dd className="lk-tabular text-[var(--fg)]">{formatTime(ticket.updated_at)}</dd>
                  </div>
                </dl>

                {ticket.decision_note ? (
                  <div className="border-t border-[var(--line)] pt-3 text-xs">
                    <div className="font-medium text-[var(--muted)]">最新处理 / 审批说明</div>
                    <p className="mt-1 whitespace-pre-wrap leading-relaxed text-[var(--fg)]">
                      {ticket.decision_note}
                    </p>
                  </div>
                ) : null}
              </section>

              {/* 时间线与双标签回复框 */}
              <section className="adm-section-divider space-y-5">
                <h3 className="text-sm font-semibold text-[var(--fg)]">
                  流转时间线与沟通记录（{comments.length}）
                </h3>

                {comments.length === 0 ? (
                  <p className="text-xs text-[var(--muted)]">暂无记录。</p>
                ) : (
                  <ol className="divide-y divide-[var(--line)] border-y border-[var(--line)]">
                    {comments.map((c) => {
                      const isInternal = c.internal || c.event_type === "internal_note";
                      const tagTone = isInternal
                        ? "warn"
                        : c.event_type === "approval"
                          ? "ok"
                          : c.event_type === "comment"
                            ? "brand"
                            : "neutral";
                      return (
                        <li
                          key={c.id}
                          className={`py-3.5 text-sm ${
                            isInternal ? "adm-internal-note px-3.5" : "px-1"
                          }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-semibold text-[var(--fg)]">{c.author_label}</span>
                              <StatusBadge
                                tone={tagTone}
                                dot={false}
                                label={
                                  c.event_type === "comment" && c.author_kind === "user"
                                    ? "客户回复"
                                    : EVENT_LABEL_ZH[c.event_type] ?? c.event_type
                                }
                              />
                            </div>
                            <span className="lk-tabular text-[var(--muted)]">
                              {formatTime(c.created_at)}
                            </span>
                          </div>
                          <p className="mt-2 whitespace-pre-wrap leading-relaxed text-[var(--fg)]">
                            {c.body}
                          </p>
                        </li>
                      );
                    })}
                  </ol>
                )}

                <form className="space-y-3 pt-1" onSubmit={handleReplySubmit}>
                  <div className="lk-segmented lk-segmented-sm" role="tablist" aria-label="回复类型">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={replyTab === "public"}
                      onClick={() => setReplyTab("public")}
                      className="lk-segmented-item"
                    >
                      公开回复（邮件通知客户）
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={replyTab === "internal"}
                      onClick={() => setReplyTab("internal")}
                      className="lk-segmented-item"
                    >
                      内部备注（仅团队可见）
                    </button>
                  </div>

                  <TextArea
                    rows={3}
                    maxLength={4000}
                    aria-label={replyTab === "internal" ? "内部备注内容" : "公开回复内容"}
                    value={replyBody}
                    onChange={(e) => setReplyBody(e.target.value)}
                    placeholder={
                      replyTab === "internal"
                        ? "记录内部排查结论、审批依据或跨岗交接信息（客户绝不可见）…"
                        : "输入给客户的回复内容（提交后将自动通过事务邮件通知客户）…"
                    }
                  />

                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs text-[var(--muted)]">
                      {replyBody.length} / 4000
                    </span>
                    <Button
                      type="submit"
                      variant={replyTab === "internal" ? "secondary" : "primary"}
                      pending={replyBusy}
                      loadingLabel="发送中…"
                    >
                      {replyTab === "internal" ? "保存内部备注" : "发送公开回复"}
                    </Button>
                  </div>
                </form>
              </section>
            </div>

            {/* 右侧粘性流转与指派检查器 */}
            <aside className="adm-detail-pane adm-detail-sticky self-start">
              <div className="space-y-3 border-b border-[var(--line)] pb-5">
                <h3 className="text-sm font-semibold text-[var(--fg)]">认领与转派</h3>
                <Button
                  size="sm"
                  variant="secondary"
                  fullWidth
                  disabled={actionBusy}
                  onClick={() => void handleAssign(undefined)}
                >
                  认领给我
                </Button>
                <div className="space-y-2 pt-1">
                  <Field label="转派至其他员工">
                    {(props) => (
                      <Select
                        {...props}
                        value={assigneeId}
                        onChange={(e) => setAssigneeId(e.target.value)}
                      >
                        <option value="">请选择启用员工…</option>
                        {staffOptions.map((opt) => (
                          <option key={opt.id} value={opt.id}>
                            {opt.label}（{formatStaffRole(opt.role)}）
                          </option>
                        ))}
                      </Select>
                    )}
                  </Field>
                  <TextInput
                    placeholder="转派备注（可选）"
                    value={assignNote}
                    onChange={(e) => setAssignNote(e.target.value)}
                  />
                  <Button
                    size="sm"
                    variant="secondary"
                    fullWidth
                    disabled={actionBusy || !assigneeId}
                    onClick={() => void handleAssign(assigneeId)}
                  >
                    确认转派
                  </Button>
                </div>
              </div>

              <div className="space-y-3">
                <h3 className="text-sm font-semibold text-[var(--fg)]">状态流转与审批</h3>

                {isSelfSubmitted && !isSuperAdmin ? (
                  <Alert tone="warn">
                    本工单由您创建或提交审批，普通员工禁止自提自批，请转交其他有权员工或超级管理员审批。
                  </Alert>
                ) : isSelfSubmitted && isSuperAdmin ? (
                  <MetaNote>
                    超级管理员可直接完成本工单审批，并自动记入审计记录。
                  </MetaNote>
                ) : null}

                <Field label="流转/审批说明（可选）">
                  {(props) => (
                    <TextArea
                      {...props}
                      rows={2}
                      value={transitionNote}
                      onChange={(e) => setTransitionNote(e.target.value)}
                      placeholder="填写处理意见或审批理由…"
                    />
                  )}
                </Field>

                <div className="grid gap-2">
                  <Button
                    size="sm"
                    variant="secondary"
                    fullWidth
                    disabled={actionBusy || ticket.status === "in_progress"}
                    onClick={() => void handleTransition("start")}
                  >
                    开始处理
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    fullWidth
                    disabled={actionBusy || ticket.status === "pending_approval"}
                    onClick={() => void handleTransition("submit_approval")}
                  >
                    提交审批
                  </Button>
                  <div className="grid grid-cols-2 gap-2">
                    <Button
                      size="sm"
                      variant={ticket.status === "pending_approval" ? "primary" : "secondary"}
                      disabled={
                        actionBusy ||
                        ticket.status !== "pending_approval" ||
                        (isSelfSubmitted && !isSuperAdmin)
                      }
                      onClick={() => void handleTransition("approve")}
                    >
                      审批通过
                    </Button>
                    <Button
                      size="sm"
                      variant={ticket.status === "pending_approval" ? "danger" : "ghost"}
                      className={
                        ticket.status !== "pending_approval"
                          ? "text-[var(--tone-red-fg)] hover:text-[var(--tone-red-fg)]"
                          : undefined
                      }
                      disabled={
                        actionBusy ||
                        ticket.status !== "pending_approval" ||
                        (isSelfSubmitted && !isSuperAdmin)
                      }
                      onClick={() => void handleTransition("reject")}
                    >
                      驳回审批
                    </Button>
                  </div>
                  <Button
                    size="sm"
                    variant={ticket.status === "pending_approval" ? "secondary" : "primary"}
                    fullWidth
                    disabled={actionBusy || ticket.status === "resolved"}
                    onClick={() => void handleTransition("resolve")}
                  >
                    标记已解决
                  </Button>
                  <div className="grid grid-cols-2 gap-2">
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={actionBusy || ticket.status === "closed"}
                      onClick={() => void handleTransition("close")}
                    >
                      关闭工单
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={actionBusy || ticket.status === "open"}
                      onClick={() => void handleTransition("reopen")}
                    >
                      重新打开
                    </Button>
                  </div>
                </div>
              </div>
            </aside>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title="确认删除工单"
        targetName={ticket?.ticket_no}
        description="将永久删除该工单及其全部公开回复与内部备注；操作将记入安全审计。"
        reversible={false}
        confirmLabel="确认删除"
        tone="danger"
        pending={deleteBusy}
        onConfirm={() => void handleDelete()}
      />
    </AdminShell>
  );
}
