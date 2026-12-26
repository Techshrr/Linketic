import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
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
} from "@linketic/ui";
import { AdminShell } from "../components/AdminShell";
import { useStaffAuth } from "../lib/staffAuth";
import { StaffApiError, staffFetch } from "../lib/staffClient";

export interface StaffReportRow {
  id: string;
  category: string;
  state: string;
  summary: string;
  created_at: string;
  subject_id?: string;
}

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
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [cursorStack, setCursorStack] = useState<string[]>([]);

  const query = useQuery({
    queryKey: ["staff", role ?? "anon", "reports", stateFilter, cursor ?? ""],
    queryFn: () => {
      const qs = new URLSearchParams();
      if (stateFilter) qs.set("state", stateFilter);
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
      title="资源与举报"
      subtitle={`当前员工角色：${role ?? "—"} · 高危目标 1 小时内分派，一般目标 1 工作日内分派（内部排班目标）`}
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-1 flex-wrap items-center gap-2">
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
                <option value="restricted">已限制</option>
                <option value="dismissed">已驳回</option>
                <option value="restored">已恢复</option>
              </Select>
            </div>
          </div>
          <Button variant="secondary" size="sm" onClick={() => void query.refetch()}>
            刷新队列
          </Button>
        </div>

        <div className="adm-panel overflow-hidden">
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
              <table className="adm-table w-full border-collapse text-sm">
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
                    const meta = STATE_META[row.state] ?? { label: row.state, tone: "neutral" as const };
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
                          <StatusBadge tone={meta.tone} icon="info" label={meta.label} />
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
  >("suspend");
  const [reason, setReason] = useState("");
  const [reviewOf, setReviewOf] = useState("");
  const [note, setNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: "ok" | "warn" | "danger"; text: string } | null>(null);

  const detailQuery = useQuery({
    queryKey: ["staff", role ?? "anon", "report", id],
    queryFn: () => staffFetch<StaffReportRow>(`/api/v1/staff/reports/${encodeURIComponent(id)}`),
    enabled: Boolean(staff && id),
  });

  if (!staff) {
    return (
      <AdminShell title="举报详情">
        <div className="adm-panel p-8">
          <EmptyState kind="forbidden" title="请先登录授权员工账号" />
        </div>
      </AdminShell>
    );
  }

  const row = detailQuery.data;
  const meta = row ? (STATE_META[row.state] ?? { label: row.state, tone: "neutral" as const }) : null;

  const handleDecision = async (event: FormEvent) => {
    event.preventDefault();
    if (!reason.trim()) {
      setFeedback({ tone: "warn", text: "必须填写处置事由（将写入不可篡改审计日志）。" });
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
        text: "处置决策已提交并写入审计记录。若涉及误封恢复，系统已保留资源原有的暂停/过期/密码态。",
      });
    } catch (err) {
      setFeedback({
        tone: "danger",
        text: err instanceof Error ? err.message : "提交处置失败。",
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AdminShell
      title="举报详情与处置"
      subtitle={`工单 ID：${id} · 审核者禁止直接跟随不可信外链`}
    >
      <div className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Link to="/reports" className="lk-btn lk-btn-ghost lk-btn-sm whitespace-nowrap no-underline">
            返回举报队列
          </Link>
          <Button variant="secondary" size="sm" onClick={() => void detailQuery.refetch()}>
            刷新工单
          </Button>
        </div>

        {feedback ? <Alert tone={feedback.tone}>{feedback.text}</Alert> : null}

        {detailQuery.isError ? (
          <div className="adm-panel p-8">
            <EmptyState
              kind={detailQuery.error instanceof StaffApiError && detailQuery.error.status === 403 ? "forbidden" : "error"}
              title="无法加载举报详情"
              description={detailQuery.error instanceof Error ? detailQuery.error.message : "请重试。"}
            />
          </div>
        ) : !row ? (
          <div className="grid gap-5 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]" role="status" aria-label="正在加载举报工单">
            <span className="sr-only">正在加载工单…</span>
            <section className="adm-panel space-y-4 p-6">
              <Skeleton width="66%" height={24} radius={8} />
              <Skeleton width="34%" height={14} radius={6} />
              <Skeleton width="100%" height={64} radius={10} />
              <div className="grid gap-3 sm:grid-cols-2">
                <Skeleton width="100%" height={64} radius={10} />
                <Skeleton width="100%" height={64} radius={10} />
                <Skeleton width="100%" height={64} radius={10} />
                <Skeleton width="100%" height={64} radius={10} />
              </div>
            </section>
            <section className="adm-panel space-y-4 p-6">
              <Skeleton width="48%" height={20} radius={7} />
              <Skeleton width="100%" height={40} radius={10} />
              <Skeleton width="100%" height={96} radius={10} />
              <Skeleton width="100%" height={42} radius={10} />
            </section>
          </div>
        ) : (
          <div className="grid gap-5 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
            <div className="space-y-5">
              <section className="adm-panel space-y-4 p-6">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h2 className="text-lg font-semibold text-[var(--fg)]">
                      {row.summary || "举报工单"}
                    </h2>
                    <p className="lk-mono mt-0.5 text-xs text-[var(--muted)]">{row.id}</p>
                  </div>
                  {meta ? <StatusBadge tone={meta.tone} icon="info" label={meta.label} /> : null}
                </div>

                <Alert tone="info" title="隐私与安全隔离">
                  举报人联系信息已与被举报方严格隔离；审核时请优先查阅安全快照与扫描摘要，勿直接访问不可信外链。
                </Alert>

                <dl className="grid gap-x-6 gap-y-3 border-t border-[var(--line)] pt-4 text-sm sm:grid-cols-2">
                  <div className="border-b border-[var(--line)] pb-2.5">
                    <dt className="text-xs text-[var(--muted)]">举报类别</dt>
                    <dd className="mt-1 text-sm font-medium text-[var(--fg)]">
                      {CATEGORY_ZH[row.category] ?? row.category}
                    </dd>
                  </div>
                  <div className="border-b border-[var(--line)] pb-2.5">
                    <dt className="text-xs text-[var(--muted)]">关联对象 ID</dt>
                    <dd className="lk-mono mt-1 break-all text-xs font-medium text-[var(--fg)]">
                      {row.subject_id ?? "未关联内部资源"}
                    </dd>
                  </div>
                  <div className="border-b border-[var(--line)] pb-2.5 sm:border-b-0 sm:pb-0">
                    <dt className="text-xs text-[var(--muted)]">当前状态</dt>
                    <dd className="mt-1 text-sm font-medium text-[var(--fg)]">
                      {meta?.label ?? row.state}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-[var(--muted)]">提交时间</dt>
                    <dd className="lk-tabular mt-1 text-sm font-medium text-[var(--fg)]">
                      {formatTime(row.created_at)}
                    </dd>
                  </div>
                </dl>
              </section>
            </div>

            <section className="adm-panel space-y-4 p-6">
              <div>
                <h2 className="text-base font-semibold text-[var(--fg)]">
                  {isSuperAdmin ? "超管直通处置" : "处置与双人复核"}
                </h2>
                <p className="mt-0.5 text-xs text-[var(--muted)]">
                  {isSuperAdmin
                    ? "超级管理员可直接裁决与恢复（自动记入 super_admin_override 审计标记）；恢复仅移除平台封禁限制，保留原暂停、过期与访问密码。"
                    : (
                      <>
                        高影响处置须由另一位有权员工填写原决策 ID（<code>review_of</code>）复核通过；恢复仅移除本次平台封禁限制，保留原暂停、过期与访问密码。
                      </>
                    )}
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
                      <option value="assign">分派核查（assign）</option>
                      <option value="request_info">要求补充证据（request_info）</option>
                      <option value="suspend">局部限制/暂停（suspend）</option>
                      <option value="reject">驳回举报（reject）</option>
                      <option value="approve">
                        {isSuperAdmin ? "审核通过（approve）" : "复核通过（approve · 需 review_of）"}
                      </option>
                      <option value="restore">恢复限制（restore · 保留原暂停/密码）</option>
                      <option value="resolve">结案办结（resolve）</option>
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
                    label="原决策 ID（双人复核时填写）"
                    help="服务端强制校验复核人与原处置人不能为同一员工（reviewed_by ≠ agent_id）"
                  >
                    {(props) => (
                      <TextInput
                        {...props}
                        placeholder="UUID 格式原 moderation_actions ID"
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
            </section>
          </div>
        )}
      </div>
    </AdminShell>
  );
}
