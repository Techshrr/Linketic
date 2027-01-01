import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Alert,
  Button,
  DetailPanelSkeleton,
  EmptyState,
  Field,
  ListSkeleton,
  Select,
  Skeleton,
  StatusBadge,
  TextArea,
  TextInput,
  useFeedback,
} from "@linketic/ui";
import { DashboardShell, SupportSubtabs } from "../components/DashboardShell";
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
    <div className="py-2" aria-busy="true" aria-label="正在加载工单详情">
      <DetailPanelSkeleton />
    </div>
  );
}

export function TicketsPage() {
  const { user, workspaces } = useAuth();
  const queryClient = useQueryClient();

  const [statusFilter, setStatusFilter] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("");
  const [keyword, setKeyword] = useState("");
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [cursorStack, setCursorStack] = useState<string[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);

  const [category, setCategory] = useState<CustomerTicketCategory>("support");
  const [priority, setPriority] = useState<TicketPriority>("normal");
  const [workspaceId, setWorkspaceId] = useState("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [formErrors, setFormErrors] = useState<{ title?: string; description?: string }>({});
  const [submitting, setSubmitting] = useState(false);

  const [replyBody, setReplyBody] = useState("");
  const [replying, setReplying] = useState(false);
  const [msg, setMsg] = useFeedback<{ tone: "ok" | "warn" | "danger" | "info"; text: string }>();

  const listKey = [
    "account",
    user?.id ?? "anon",
    "tickets",
    statusFilter,
    categoryFilter,
    cursor ?? "",
  ] as const;

  const ticketsQuery = useQuery({
    queryKey: listKey,
    queryFn: ({ signal }) =>
      listCustomerTickets(
        {
          status: statusFilter || undefined,
          category: categoryFilter || undefined,
          cursor,
          limit: 20,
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
  const nextCursor = ticketsQuery.data?.next_cursor ?? null;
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
    if (ticketsQuery.isLoading) return;
    const stillVisible = selectedId ? filteredItems.some((item) => item.id === selectedId) : false;
    if (!stillVisible) {
      setSelectedId(filteredItems[0]?.id ?? null);
    }
  }, [filteredItems, selectedId, ticketsQuery.isLoading]);

  if (!user) {
    return (
      <DashboardShell title="工单支持">
        <div className="py-12">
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
    const nextErrs: { title?: string; description?: string } = {};
    if (trimmedTitle.length < 2 || trimmedTitle.length > 120) {
      nextErrs.title = "工单标题长度需在 2–120 个字符之间。";
    }
    if (trimmedDesc.length < 5 || trimmedDesc.length > 4000) {
      nextErrs.description = "问题描述长度需在 5–4000 个字符之间。";
    }
    if (Object.keys(nextErrs).length > 0) {
      setFormErrors(nextErrs);
      return;
    }
    setFormErrors({});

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
        text: `工单 ${created.ticket_no} 已提交，确认邮件已发送。`,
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
        text: res.status === "open" ? "回复已发送，工单已重新打开。" : "回复已发送。",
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

  const hasFilters = Boolean(statusFilter || categoryFilter || keyword.trim());
  const selectedTicket = detailQuery.data ?? allItems.find((i) => i.id === selectedId) ?? null;
  const stepIndex = selectedTicket ? getStepIndex(selectedTicket.status) : 0;

  return (
    <DashboardShell
      title="工单支持"
      subtitle="提交技术、域名、账单或账号问题"
      actions={
        <div className="flex w-full flex-col gap-3">
          <SupportSubtabs />
          <div className="flex w-full flex-wrap items-center justify-between gap-3">
            <p className="text-xs text-[var(--muted)]">
              处理进度将同步通过邮件通知；如为资源误判复核，可切换上方「申诉记录」。
            </p>
            <Button
              variant={createOpen ? "secondary" : "primary"}
              size="sm"
              onClick={() => setCreateOpen((v) => !v)}
            >
              {createOpen ? "收起新建表单" : "新建工单"}
            </Button>
          </div>
        </div>
      }
    >
      <div className="space-y-6">
        {msg ? <Alert tone={msg.tone}>{msg.text}</Alert> : null}

        {/* 新建工单：开放式左右分栏（无嵌套卡片外框） */}
        {createOpen ? (
          <div className="dash-split-stack border-b border-[var(--line)] pb-6">
            <section className="dash-split-section">
              <div className="dash-split-aside">
                <h2 className="dash-split-title">新建支持工单</h2>
                <p className="dash-split-desc">
                  工单内容仅您本人与平台授权支持团队可见，请勿填写账号密码、恢复码或 API 密钥等敏感凭证。
                </p>
              </div>
              <div className="dash-split-body">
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
                    error={formErrors.title}
                    help={`简明概括问题，2–120 字（当前 ${[...title.trim()].length}/120）`}
                  >
                    {(props) => (
                      <TextInput
                        {...props}
                        maxLength={120}
                        placeholder="例如：自定义域名 go.example.com DNS 校验未通过"
                        value={title}
                        onChange={(e) => {
                          setTitle(e.target.value);
                          if (formErrors.title) setFormErrors((p) => ({ ...p, title: undefined }));
                        }}
                      />
                    )}
                  </Field>

                  <Field
                    label="问题描述"
                    required
                    error={formErrors.description}
                    help={`请描述复现步骤、相关资源/域名及报错信息，5–4000 字（当前 ${[...description.trim()].length}/4000）`}
                  >
                    {(props) => (
                      <TextArea
                        {...props}
                        rows={5}
                        maxLength={4000}
                        placeholder="请详细说明遇到的问题、发生时间、期望结果以及相关请求编号（如有）…"
                        value={description}
                        onChange={(e) => {
                          setDescription(e.target.value);
                          if (formErrors.description) setFormErrors((p) => ({ ...p, description: undefined }));
                        }}
                      />
                    )}
                  </Field>

                  <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--line)] pt-4">
                    <Button type="submit" variant="primary" pending={submitting} loadingLabel="提交中…">
                      提交工单
                    </Button>
                    <p
                      className="text-xs text-[var(--muted)]"
                      data-testid="ticket-client-ip"
                    >
                      {ticketsQuery.isLoading ? (
                        <Skeleton width={160} height={13} label="正在获取提交环境" />
                      ) : (
                        <>
                          提交时将记录来源 IP
                          {clientIp ? <code className="lk-mono ml-1 text-[11px]">{clientIp}</code> : null}
                          ，仅用于安全排查。
                        </>
                      )}
                    </p>
                  </div>
                </form>
              </div>
            </section>
          </div>
        ) : null}

        {/* 开放式筛选工具栏 */}
        <div className="dash-toolbar">
          <div className="flex flex-1 flex-wrap items-center gap-2.5 min-w-0">
            <div className="w-full sm:w-56">
              <TextInput
                aria-label="搜索工单"
                placeholder="搜索工单号或标题…"
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
              />
            </div>
            <div className="w-[calc(50%-5px)] sm:w-32">
              <Select
                compact
                aria-label="按状态筛选"
                value={statusFilter}
                onChange={(e) => {
                  setStatusFilter(e.target.value);
                  setCursor(undefined);
                  setCursorStack([]);
                }}
              >
                {STATUS_FILTER_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </Select>
            </div>
            <div className="w-[calc(50%-5px)] sm:w-32">
              <Select
                compact
                aria-label="按分类筛选"
                value={categoryFilter}
                onChange={(e) => {
                  setCategoryFilter(e.target.value);
                  setCursor(undefined);
                  setCursorStack([]);
                }}
              >
                <option value="">全部分类</option>
                {CATEGORY_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </Select>
            </div>
            {ticketsQuery.data ? (
              <span className="lk-tabular text-xs text-[var(--muted)]">
                共 {filteredItems.length} 条工单
              </span>
            ) : null}
            {hasFilters ? (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setStatusFilter("");
                  setCategoryFilter("");
                  setKeyword("");
                  setCursor(undefined);
                  setCursorStack([]);
                }}
              >
                清空筛选
              </Button>
            ) : null}
          </div>
          <Button
            variant="ghost"
            size="sm"
            disabled={ticketsQuery.isFetching}
            onClick={() => void ticketsQuery.refetch()}
          >
            刷新
          </Button>
        </div>

        {/* 工单列表与详情双栏（开放主画布，单细线分隔） */}
        <section className="grid gap-8 xl:grid-cols-[minmax(0,320px)_minmax(0,1fr)]">
          {/* 左栏：开放式 divide-y 工单列表 */}
          <div className="min-w-0 border-b border-[var(--line)] pb-6 xl:self-start xl:border-b-0 xl:border-r xl:pb-0 xl:pr-6">
            <h2 className="mb-3 text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">
              我的工单
            </h2>

            {ticketsQuery.isError ? (
              <div className="py-6">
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
              <ListSkeleton rows={5} showAvatar={false} />
            ) : filteredItems.length === 0 ? (
              <div className="py-6">
                <EmptyState
                  kind={hasFilters ? "no-match" : "empty"}
                  title={hasFilters ? "未找到匹配工单" : "暂无历史工单"}
                  description={
                    hasFilters
                      ? "请尝试调整筛选条件或清空关键词。"
                      : "遇到使用问题时，可在上方提交新工单，支持团队将尽快跟进。"
                  }
                />
              </div>
            ) : (
              <div className="space-y-3">
                <ul className="dash-ledger divide-y divide-[var(--line)]">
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
                          className={`dash-list-row relative w-full space-y-1.5 py-3.5 pl-3 pr-2 text-left ${
                            isActive
                              ? "bg-[color-mix(in_srgb,var(--brand)_6%,transparent)]"
                              : ""
                          }`}
                        >
                          {isActive ? (
                            <span
                              className="absolute bottom-2 left-0 top-2 w-[2px] rounded-full bg-[var(--brand)]"
                              aria-hidden="true"
                            />
                          ) : null}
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
                {cursorStack.length > 0 || nextCursor ? (
                  <div className="flex items-center justify-between gap-2 pt-1">
                    <span className="lk-tabular text-xs text-[var(--muted)]">第 {cursorStack.length + 1} 页</span>
                    <div className="flex gap-2">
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
                  </div>
                ) : null}
              </div>
            )}
          </div>

          {/* 右栏：开放式工单详情、kv 元信息与 divide-y 对话时间线 */}
          <div className="min-w-0">
            {selectedId && detailQuery.isLoading ? (
              <TicketDetailSkeleton />
            ) : selectedId && detailQuery.isError ? (
              <div className="py-10">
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
              <div className="py-12">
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
              <article className="space-y-6">
                <header className="flex flex-wrap items-start justify-between gap-3">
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

                {/* 顶部元信息：开放式 .dash-kv-list */}
                <dl className="dash-kv-list">
                  <div className="dash-kv-row">
                    <dt className="text-[var(--muted)]">来源 IP</dt>
                    <dd className="lk-mono break-all font-medium text-[var(--fg)]">
                      {selectedTicket.created_ip || "未记录"}
                    </dd>
                  </div>
                  <div className="dash-kv-row">
                    <dt className="text-[var(--muted)]">创建时间</dt>
                    <dd className="lk-tabular font-medium text-[var(--fg)]">
                      {formatDateTime(selectedTicket.created_at)}
                    </dd>
                  </div>
                  <div className="dash-kv-row">
                    <dt className="text-[var(--muted)]">最近更新</dt>
                    <dd className="lk-tabular font-medium text-[var(--fg)]">
                      {formatDateTime(selectedTicket.updated_at)}
                    </dd>
                  </div>
                </dl>

                {/* 原始描述 */}
                <section className="space-y-2">
                  <h3 className="text-sm font-semibold text-[var(--fg)]">问题描述</h3>
                  <div className="whitespace-pre-wrap break-words text-sm leading-relaxed text-[var(--fg)]">
                    {selectedTicket.description}
                  </div>
                </section>

                {/* 公开沟通时间线：开放式 divide-y 流，左竖线区分官方回复 */}
                <section className="space-y-3 border-t border-[var(--line)] pt-5">
                  <h3 className="text-sm font-semibold text-[var(--fg)]">沟通与处理记录</h3>
                  {(selectedTicket.comments ?? []).length === 0 ? (
                    <p className="text-xs text-[var(--muted)]">暂无回复记录，支持团队处理后将在此与邮件通知您。</p>
                  ) : (
                    <ul className="dash-ledger divide-y divide-[var(--line)]">
                      {(selectedTicket.comments ?? []).map((c) => {
                        const isStaff = c.author_kind === "staff";
                        const isSystem = c.author_kind === "system";
                        return (
                          <li
                            key={c.id}
                            className={`space-y-1.5 py-4 text-sm ${
                              isStaff
                                ? "border-l-2 border-l-[var(--brand)] bg-[color-mix(in_srgb,var(--brand)_4%,transparent)] pl-4 pr-2"
                                : isSystem
                                  ? "pl-1 text-[var(--muted)]"
                                  : "pl-1"
                            }`}
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                              <span className="inline-flex items-center gap-2 font-semibold text-[var(--fg)]">
                                <span>{commentAuthorLabel(c)}</span>
                                {isStaff ? (
                                  <StatusBadge tone="brand" dot={false} label="官方回复" />
                                ) : isSystem ? (
                                  <StatusBadge tone="neutral" dot={false} label="系统记录" />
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
                <section className="space-y-3 pt-1">
                  {selectedTicket.status === "closed" ? (
                    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--line)] pt-4 text-xs text-[var(--muted)]">
                      <span>工单已关闭，如需继续跟进可发起关联工单。</span>
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => openRelatedFollowUp(selectedTicket)}
                      >
                        新建关联工单
                      </Button>
                    </div>
                  ) : (
                    <form className="space-y-3" onSubmit={handleReply}>
                      {selectedTicket.status === "resolved" ? (
                        <p className="text-xs text-[var(--muted)]">
                          当前工单已标记为「已解决」，发送回复将自动重新打开工单。
                        </p>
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
