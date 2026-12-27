import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Alert,
  Button,
  EmptyState,
  Field,
  Select,
  Skeleton,
  StatusBadge,
  TableSkeleton,
  TextArea,
  TextInput,
  useFeedback,
} from "@linketic/ui";
import { DashboardShell } from "../components/DashboardShell";
import {
  createCustomerTicket,
  formatApiError,
  getCustomerTicket,
  listCustomerTickets,
  replyCustomerTicket,
  type CustomerTicketCategory,
  type CustomerTicketComment,
  type CustomerTicketItem,
  type TicketPriority,
} from "../lib/api";
import { useAuth } from "../lib/auth";
import { formatDateTime, formatRoleLabel } from "../lib/resourceStatus";

const CATEGORY_OPTIONS: Array<{ value: CustomerTicketCategory; label: string }> = [
  { value: "support", label: "技术支持" },
  { value: "domain", label: "域名与证书" },
  { value: "billing", label: "套餐与账单" },
  { value: "abuse", label: "账号与风控" },
  { value: "ops", label: "运维协助" },
];

const PRIORITY_OPTIONS: Array<{ value: TicketPriority; label: string }> = [
  { value: "low", label: "低" },
  { value: "normal", label: "普通" },
  { value: "high", label: "高" },
  { value: "urgent", label: "紧急" },
];

const CATEGORY_ZH: Record<string, string> = {
  support: "技术支持",
  domain: "域名与证书",
  billing: "套餐与账单",
  abuse: "账号与风控",
  ops: "运维协助",
  approval: "内部审批",
};

const PRIORITY_META: Record<string, { label: string; tone: "neutral" | "brand" | "warn" | "danger" }> = {
  low: { label: "低", tone: "neutral" },
  normal: { label: "普通", tone: "brand" },
  high: { label: "高", tone: "warn" },
  urgent: { label: "紧急", tone: "danger" },
};

const STATUS_META: Record<
  string,
  { label: string; tone: "neutral" | "brand" | "ok" | "warn" | "danger"; icon: "ok" | "warn" | "danger" | "pending" | "paused" | "info" }
> = {
  open: { label: "已受理", tone: "brand", icon: "pending" },
  in_progress: { label: "处理中", tone: "warn", icon: "pending" },
  pending_approval: { label: "处理复核中", tone: "warn", icon: "pending" },
  approved: { label: "已批准", tone: "ok", icon: "ok" },
  rejected: { label: "已驳回", tone: "danger", icon: "danger" },
  resolved: { label: "已解决", tone: "ok", icon: "ok" },
  closed: { label: "已关闭", tone: "neutral", icon: "paused" },
};

const STATUS_FILTER_OPTIONS = [
  { value: "", label: "全部状态" },
  { value: "open", label: "已受理" },
  { value: "in_progress", label: "处理中" },
  { value: "resolved", label: "已解决" },
  { value: "closed", label: "已关闭" },
];

function getStepIndex(status: string): number {
  if (status === "closed") return 3;
  if (status === "resolved" || status === "approved") return 2;
  if (status === "in_progress" || status === "pending_approval") return 1;
  return 0;
}

function commentAuthorLabel(c: CustomerTicketComment): string {
  if (c.author_kind === "system") return "系统通知";
  if (c.author_kind === "staff") return c.author_label || "支持团队";
  return c.author_label || "我";
}

function TicketDetailSkeleton() {
  return (
    <div className="dash-panel space-y-5 p-6" aria-busy="true" aria-label="正在加载工单详情">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--line)] pb-4">
        <div className="space-y-2">
          <Skeleton width={160} height={14} />
          <Skeleton width={280} height={22} />
        </div>
        <Skeleton width={88} height={26} radius={999} />
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        <Skeleton height={44} radius={10} />
        <Skeleton height={44} radius={10} />
        <Skeleton height={44} radius={10} />
      </div>
      <Skeleton lines={4} height={15} />
      <div className="space-y-3 border-t border-[var(--line)] pt-4">
        <Skeleton width={120} height={16} />
        <Skeleton height={68} radius={10} />
        <Skeleton height={68} radius={10} />
      </div>
    </div>
  );
}

export function TicketsPage() {
  const { user, workspaces } = useAuth();
  const queryClient = useQueryClient();

  const [statusFilter, setStatusFilter] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("");
  const [keyword, setKeyword] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(true);

  const [category, setCategory] = useState<CustomerTicketCategory>("support");
  const [priority, setPriority] = useState<TicketPriority>("normal");
  const [workspaceId, setWorkspaceId] = useState("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const [replyBody, setReplyBody] = useState("");
  const [replying, setReplying] = useState(false);
  const [msg, setMsg] = useFeedback<{ tone: "ok" | "warn" | "danger" | "info"; text: string }>();

  const listKey = ["account", user?.id ?? "anon", "tickets", statusFilter, categoryFilter] as const;

  const ticketsQuery = useQuery({
    queryKey: listKey,
    queryFn: ({ signal }) =>
      listCustomerTickets(
        {
          status: statusFilter || undefined,
          category: categoryFilter || undefined,
          limit: 50,
        },
        signal,
      ),
    enabled: Boolean(user),
  });

  const detailQuery = useQuery({
    queryKey: ["account", user?.id ?? "anon", "ticket-detail", selectedId ?? "none"],
    queryFn: ({ signal }) => getCustomerTicket(selectedId as string, signal),
    enabled: Boolean(user && selectedId),
  });

  const allItems = ticketsQuery.data?.items ?? [];
  const clientIp = ticketsQuery.data?.client_ip?.trim() ?? "";

  const filteredItems = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    if (!q) return allItems;
    return allItems.filter(
      (item) =>
        item.ticket_no.toLowerCase().includes(q) ||
        item.title.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q),
    );
  }, [allItems, keyword]);

  useEffect(() => {
    const first = filteredItems[0];
    if (!selectedId && first) {
      setSelectedId(first.id);
    }
  }, [filteredItems, selectedId]);

  if (!user) {
    return (
      <DashboardShell title="工单支持">
        <div className="dash-panel p-8">
          <EmptyState
            kind="forbidden"
            title="请先登录查看工单支持"
            action={
              <Link to="/login" className="lk-btn lk-btn-primary no-underline">
                前往登录
              </Link>
            }
          />
        </div>
      </DashboardShell>
    );
  }

  const handleCreate = async (event: FormEvent) => {
    event.preventDefault();
    setMsg(null);
    const trimmedTitle = title.trim();
    const trimmedDesc = description.trim();
    if (trimmedTitle.length < 2 || trimmedTitle.length > 120) {
      setMsg({ tone: "warn", text: "工单标题长度需在 2–120 个字符之间。" });
      return;
    }
    if (trimmedDesc.length < 5 || trimmedDesc.length > 4000) {
      setMsg({ tone: "warn", text: "问题描述长度需在 5–4000 个字符之间。" });
      return;
    }

    setSubmitting(true);
    try {
      const created = await createCustomerTicket({
        category,
        priority,
        title: trimmedTitle,
        description: trimmedDesc,
        workspace_id: workspaceId || undefined,
      });
      setTitle("");
      setDescription("");
      setSelectedId(created.id);
      setCreateOpen(false);
      await queryClient.invalidateQueries({ queryKey: ["account", user.id, "tickets"] });
      await queryClient.invalidateQueries({ queryKey: ["account", user.id, "ticket-detail", created.id] });
      setMsg({
        tone: "ok",
        text: `工单 ${created.ticket_no} 已受理，我们已向您的主邮箱发送确认邮件。`,
      });
    } catch (err) {
      setMsg({ tone: "danger", text: formatApiError(err) });
    } finally {
      setSubmitting(false);
    }
  };

  const handleReply = async (event: FormEvent) => {
    event.preventDefault();
    if (!selectedId) return;
    const trimmed = replyBody.trim();
    if (!trimmed) {
      setMsg({ tone: "warn", text: "请输入回复内容后再发送。" });
      return;
    }
    setReplying(true);
    setMsg(null);
    try {
      const res = await replyCustomerTicket(selectedId, trimmed);
      setReplyBody("");
      await Promise.all([
        detailQuery.refetch(),
        queryClient.invalidateQueries({ queryKey: ["account", user.id, "tickets"] }),
      ]);
      setMsg({
        tone: "ok",
        text: res.status === "open" ? "回复已发送，工单已重新打开通知支持团队。" : "回复已发送给支持团队。",
      });
    } catch (err) {
      setMsg({ tone: "danger", text: formatApiError(err) });
    } finally {
      setReplying(false);
    }
  };

  const openRelatedFollowUp = (item: CustomerTicketItem) => {
    const nextCategory = CATEGORY_OPTIONS.some((o) => o.value === item.category)
      ? (item.category as CustomerTicketCategory)
      : "support";
    setCategory(nextCategory);
    setWorkspaceId(item.workspace_id ?? "");
    setTitle(`跟进 ${item.ticket_no}：${item.title}`.slice(0, 120));
    setDescription("");
    setCreateOpen(true);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const selectedTicket = detailQuery.data ?? allItems.find((i) => i.id === selectedId) ?? null;
  const stepIndex = selectedTicket ? getStepIndex(selectedTicket.status) : 0;

  return (
    <DashboardShell
      title="工单支持"
      subtitle="提交技术、域名、账单或风控协助请求，处理进度将同步至站内与绑定邮箱"
    >
      <div className="space-y-6">
        {msg ? <Alert tone={msg.tone}>{msg.text}</Alert> : null}

        {/* 工单支持引导条 */}
        <section className="dash-panel grid gap-4 p-5 md:grid-cols-3">
          <div className="space-y-1">
            <h2 className="text-sm font-semibold text-[var(--fg)]">处理流程与邮件通知</h2>
            <p className="text-xs leading-relaxed text-[var(--muted)]">
              已受理 → 处理中 → 已解决 / 已关闭。工单创建、支持回复与结单时，系统会自动向您的主邮箱发送事务通知。
            </p>
          </div>
          <div className="space-y-1">
            <h2 className="text-sm font-semibold text-[var(--fg)]">建议附带排查信息</h2>
            <p className="text-xs leading-relaxed text-[var(--muted)]">
              请注明相关域名或短链编号、发生时间、页面报错文案或请求编号，便于团队快速定位问题。
            </p>
          </div>
          <div className="flex flex-col justify-between gap-2">
            <p className="text-xs leading-relaxed text-[var(--muted)]">
              如为资源误判/封禁复核，请前往「申诉记录」提交正式复审，处理链路更专精。
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant={createOpen ? "secondary" : "primary"}
                size="sm"
                onClick={() => setCreateOpen((v) => !v)}
              >
                {createOpen ? "收起新建表单" : "新建工单"}
              </Button>
              <Link to="/appeals" className="lk-btn lk-btn-ghost lk-btn-sm no-underline">
                前往申诉记录
              </Link>
            </div>
          </div>
        </section>

        {/* 新建工单表单（含下方真实提交 IP 提示） */}
        {createOpen ? (
          <section className="dash-panel space-y-5 p-6">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <h2 className="text-base font-semibold text-[var(--fg)]">新建支持工单</h2>
                <p className="mt-0.5 text-xs text-[var(--muted)]">
                  工单内容仅您本人与平台授权支持团队可见，请勿填写账号密码、恢复码或 API 密钥等敏感凭证。
                </p>
              </div>
            </div>

            <form className="space-y-4" onSubmit={handleCreate} noValidate>
              <div className="grid gap-4 sm:grid-cols-3">
                <Field label="工单分类" required>
                  {(props) => (
                    <Select
                      {...props}
                      value={category}
                      onChange={(e) => setCategory(e.target.value as CustomerTicketCategory)}
                    >
                      {CATEGORY_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </Select>
                  )}
                </Field>

                <Field label="优先级" required>
                  {(props) => (
                    <Select
                      {...props}
                      value={priority}
                      onChange={(e) => setPriority(e.target.value as TicketPriority)}
                    >
                      {PRIORITY_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </Select>
                  )}
                </Field>

                <Field label="关联工作空间" optional>
                  {(props) => (
                    <Select
                      {...props}
                      value={workspaceId}
                      onChange={(e) => setWorkspaceId(e.target.value)}
                    >
                      <option value="">不关联特定空间</option>
                      {workspaces.map((ws) => (
                        <option key={ws.id} value={ws.id}>
                          {ws.name}（{formatRoleLabel(ws.role)}）
                        </option>
                      ))}
                    </Select>
                  )}
                </Field>
              </div>

              <Field
                label="工单标题"
                required
                help={`简明概括问题，2–120 字（当前 ${[...title.trim()].length}/120）`}
              >
                {(props) => (
                  <TextInput
                    {...props}
                    maxLength={120}
                    placeholder="例如：自定义域名 go.example.com DNS 校验未通过"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                  />
                )}
              </Field>

              <Field
                label="问题描述"
                required
                help={`请描述复现步骤、相关资源/域名及报错信息，5–4000 字（当前 ${[...description.trim()].length}/4000）`}
              >
                {(props) => (
                  <TextArea
                    {...props}
                    rows={5}
                    maxLength={4000}
                    placeholder="请详细说明遇到的问题、发生时间、期望结果以及相关请求编号（如有）…"
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                  />
                )}
              </Field>

              {/* 提交按钮 + 表单下方真实提交 IP 展示（骨架屏防高度跳动） */}
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--line)] pt-4">
                <Button type="submit" variant="primary" pending={submitting} loadingLabel="提交中…">
                  提交工单
                </Button>
                <div
                  className="flex min-h-[28px] max-w-full flex-wrap items-center gap-2 rounded-[var(--radius-control)] border border-[var(--line)] bg-[var(--surface-subtle)] px-3 py-1.5 text-xs text-[var(--muted)]"
                  data-testid="ticket-client-ip"
                >
                  {ticketsQuery.isLoading ? (
                    <Skeleton width={260} height={14} label="正在获取当前提交 IP" />
                  ) : (
                    <span className="leading-relaxed">
                      提交环境 · 当前 IP：
                      {clientIp ? (
                        <code className="lk-mono mx-1 font-medium text-[var(--fg)]">{clientIp}</code>
                      ) : (
                        <span className="mx-1 font-medium text-[var(--fg)]">将由服务端在提交时自动记录</span>
                      )}
                      （创建工单时将由服务端自动记录，用于异常排查与安全核验，并同步附于工单确认邮件中）
                    </span>
                  )}
                </div>
              </div>
            </form>
          </section>
        ) : null}

        {/* 工单列表与详情双栏（1280px+ 双栏并排，窄桌面单栏堆叠防元信息挤贴） */}
        <section className="grid gap-6 xl:grid-cols-[minmax(0,340px)_minmax(0,1fr)]">
          {/* 左栏：筛选与工单列表 */}
          <div className="dash-panel flex flex-col overflow-hidden xl:self-start">
            <div className="space-y-3 border-b border-[var(--line)] p-4">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-[var(--fg)]">
                  我的工单
                  {ticketsQuery.data ? (
                    <span className="ml-1.5 font-normal text-[var(--muted)]">（{filteredItems.length}）</span>
                  ) : null}
                </h2>
                <Button variant="ghost" size="sm" onClick={() => void ticketsQuery.refetch()}>
                  刷新
                </Button>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <Select
                  aria-label="按状态筛选"
                  value={statusFilter}
                  onChange={(e) => setStatusFilter(e.target.value)}
                >
                  {STATUS_FILTER_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </Select>
                <Select
                  aria-label="按分类筛选"
                  value={categoryFilter}
                  onChange={(e) => setCategoryFilter(e.target.value)}
                >
                  <option value="">全部分类</option>
                  {CATEGORY_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </Select>
              </div>
              <TextInput
                aria-label="搜索工单"
                placeholder="搜索工单号或标题…"
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
              />
            </div>

            {ticketsQuery.isError ? (
              <div className="p-6">
                <EmptyState
                  kind="error"
                  title="加载工单列表失败"
                  description={formatApiError(ticketsQuery.error)}
                  action={
                    <Button variant="secondary" onClick={() => void ticketsQuery.refetch()}>
                      重试
                    </Button>
                  }
                />
              </div>
            ) : ticketsQuery.isLoading ? (
              <div className="p-4">
                <TableSkeleton rows={5} cols={2} />
              </div>
            ) : filteredItems.length === 0 ? (
              <div className="p-6">
                <EmptyState
                  kind={statusFilter || categoryFilter || keyword ? "no-match" : "empty"}
                  title={statusFilter || categoryFilter || keyword ? "未找到匹配工单" : "暂无历史工单"}
                  description={
                    statusFilter || categoryFilter || keyword
                      ? "请尝试调整筛选条件或清空关键词。"
                      : "遇到使用问题时，可在上方提交新工单，支持团队将尽快跟进。"
                  }
                />
              </div>
            ) : (
              <ul className="divide-y divide-[var(--line)]">
                {filteredItems.map((item) => {
                  const st = STATUS_META[item.status] ?? {
                    label: item.status,
                    tone: "neutral" as const,
                    icon: "info" as const,
                  };
                  const pr = PRIORITY_META[item.priority] ?? { label: item.priority, tone: "neutral" as const };
                  const isActive = selectedId === item.id;
                  return (
                    <li key={item.id}>
                      <button
                        type="button"
                        onClick={() => setSelectedId(item.id)}
                        className={`w-full space-y-2 p-4 text-left transition-colors duration-150 ${
                          isActive
                            ? "bg-[color-mix(in_srgb,var(--brand)_8%,transparent)]"
                            : "hover:bg-[var(--surface-subtle)]"
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="lk-mono text-xs text-[var(--muted)]">{item.ticket_no}</span>
                          <StatusBadge tone={st.tone} icon={st.icon} label={st.label} />
                        </div>
                        <div className="line-clamp-2 text-sm font-medium text-[var(--fg)]">
                          {item.title}
                        </div>
                        <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--muted)]">
                          <span>{CATEGORY_ZH[item.category] ?? item.category}</span>
                          <span aria-hidden="true">·</span>
                          <span className={pr.tone === "danger" ? "font-medium text-[var(--danger)]" : ""}>
                            {pr.label}优先级
                          </span>
                          <span aria-hidden="true">·</span>
                          <span className="lk-tabular">{formatDateTime(item.updated_at)}</span>
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* 右栏：工单详情与公开沟通时间线 */}
          <div className="min-w-0">
            {selectedId && detailQuery.isLoading ? (
              <TicketDetailSkeleton />
            ) : selectedId && detailQuery.isError ? (
              <div className="dash-panel p-8">
                <EmptyState
                  kind="error"
                  title="加载工单详情失败"
                  description={formatApiError(detailQuery.error)}
                  action={
                    <Button variant="secondary" onClick={() => void detailQuery.refetch()}>
                      重试
                    </Button>
                  }
                />
              </div>
            ) : !selectedTicket ? (
              <div className="dash-panel p-10">
                <EmptyState
                  kind="empty"
                  title="请选择或创建一张工单"
                  description="在左侧选择任意工单查看处理进度、提交环境 IP 与公开沟通记录。"
                  action={
                    <Button variant="primary" onClick={() => setCreateOpen(true)}>
                      新建工单
                    </Button>
                  }
                />
              </div>
            ) : (
              <article className="dash-panel space-y-6 p-6">
                <header className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--line)] pb-4">
                  <div className="min-w-0 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--muted)]">
                      <span className="lk-mono font-medium">{selectedTicket.ticket_no}</span>
                      <span aria-hidden="true">·</span>
                      <span>{CATEGORY_ZH[selectedTicket.category] ?? selectedTicket.category}</span>
                      {selectedTicket.workspace_name ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>空间：{selectedTicket.workspace_name}</span>
                        </>
                      ) : null}
                    </div>
                    <h2 className="text-lg font-semibold leading-snug text-[var(--fg)]">
                      {selectedTicket.title}
                    </h2>
                  </div>
                  <StatusBadge
                    tone={(STATUS_META[selectedTicket.status] ?? { tone: "neutral" }).tone}
                    icon={(STATUS_META[selectedTicket.status] ?? { icon: "info" }).icon}
                    label={(STATUS_META[selectedTicket.status] ?? { label: selectedTicket.status }).label}
                  />
                </header>

                {/* 进度步骤条 */}
                <ol className="grid grid-cols-4 gap-2 text-center text-xs" aria-label="工单处理进度">
                  {["已受理", "处理中", "已解决", "已关闭"].map((label, idx) => {
                    const reached = idx <= stepIndex;
                    return (
                      <li key={label} className="space-y-1.5">
                        <div
                          className={`h-1.5 w-full rounded-full ${
                            reached ? "bg-[var(--brand)]" : "bg-[var(--surface-hover)]"
                          }`}
                        />
                        <span className={reached ? "font-medium text-[var(--fg)]" : "text-[var(--muted)]"}>
                          {label}
                        </span>
                      </li>
                    );
                  })}
                </ol>

                {/* 元信息 */}
                <dl className="grid grid-cols-1 gap-x-6 gap-y-3 rounded-[var(--radius-control)] border border-[var(--line)] bg-[var(--surface-subtle)] p-4 text-xs sm:grid-cols-2 xl:grid-cols-3">
                  <div className="min-w-0">
                    <dt className="text-[var(--muted)]">来源 IP</dt>
                    <dd className="lk-mono mt-1 break-all font-medium text-[var(--fg)]">
                      {selectedTicket.created_ip || "未记录"}
                    </dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-[var(--muted)]">创建时间</dt>
                    <dd className="lk-tabular mt-1 whitespace-nowrap font-medium text-[var(--fg)]">
                      {formatDateTime(selectedTicket.created_at)}
                    </dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-[var(--muted)]">最近更新</dt>
                    <dd className="lk-tabular mt-1 whitespace-nowrap font-medium text-[var(--fg)]">
                      {formatDateTime(selectedTicket.updated_at)}
                    </dd>
                  </div>
                </dl>

                {/* 原始描述 */}
                <section className="space-y-2">
                  <h3 className="text-sm font-semibold text-[var(--fg)]">问题描述</h3>
                  <div className="whitespace-pre-wrap break-words rounded-[var(--radius-control)] border border-[var(--line)] bg-[var(--surface)] p-4 text-sm leading-relaxed text-[var(--fg)]">
                    {selectedTicket.description}
                  </div>
                </section>

                {/* 公开沟通时间线 */}
                <section className="space-y-3 border-t border-[var(--line)] pt-5">
                  <h3 className="text-sm font-semibold text-[var(--fg)]">沟通与处理记录</h3>
                  {(selectedTicket.comments ?? []).length === 0 ? (
                    <p className="text-xs text-[var(--muted)]">暂无回复记录，支持团队处理后将第一时间在此与邮件通知您。</p>
                  ) : (
                    <ul className="space-y-3">
                      {(selectedTicket.comments ?? []).map((c) => {
                        const isStaff = c.author_kind === "staff";
                        const isSystem = c.author_kind === "system";
                        return (
                          <li
                            key={c.id}
                            className={`space-y-1.5 rounded-[var(--radius-control)] border p-3.5 text-sm ${
                              isStaff
                                ? "border-[color-mix(in_srgb,var(--brand)_26%,var(--line))] bg-[color-mix(in_srgb,var(--brand)_5%,transparent)]"
                                : isSystem
                                  ? "border-[var(--line)] bg-[var(--surface-subtle)]"
                                  : "border-[var(--line)] bg-[var(--surface)]"
                            }`}
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                              <span className="font-semibold text-[var(--fg)]">
                                {commentAuthorLabel(c)}
                                {isStaff ? (
                                  <span className="ml-1.5 font-normal text-[var(--accent-ink)]">官方回复</span>
                                ) : null}
                              </span>
                              <span className="lk-tabular text-[var(--muted)]">
                                {formatDateTime(c.created_at)}
                              </span>
                            </div>
                            <p className="whitespace-pre-wrap break-words leading-relaxed text-[var(--fg)]">
                              {c.body}
                            </p>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </section>

                {/* 追加回复 / 已关闭引导 */}
                <section className="space-y-3 border-t border-[var(--line)] pt-5">
                  {selectedTicket.status === "closed" ? (
                    <Alert tone="info" title="工单已关闭">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <span>已关闭的工单不可继续回复。若问题再次出现或有后续疑问，可基于此单快速发起关联工单。</span>
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => openRelatedFollowUp(selectedTicket)}
                        >
                          新建关联工单
                        </Button>
                      </div>
                    </Alert>
                  ) : (
                    <form className="space-y-3" onSubmit={handleReply}>
                      {selectedTicket.status === "resolved" ? (
                        <Alert tone="info">
                          当前工单已标记为「已解决」。发送补充回复将自动重新打开工单并通知支持团队。
                        </Alert>
                      ) : null}
                      <Field label="追加回复" help="支持团队将收到您的补充说明">
                        {(props) => (
                          <TextArea
                            {...props}
                            rows={3}
                            maxLength={4000}
                            placeholder="补充更多信息或反馈处理结果…"
                            value={replyBody}
                            onChange={(e) => setReplyBody(e.target.value)}
                          />
                        )}
                      </Field>
                      <div className="flex flex-wrap items-center justify-end gap-2">
                        <Button type="submit" variant="primary" size="sm" pending={replying} loadingLabel="发送中…">
                          发送回复
                        </Button>
                      </div>
                    </form>
                  )}
                </section>
              </article>
            )}
          </div>
        </section>
      </div>
    </DashboardShell>
  );
}
