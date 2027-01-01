import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import {
  Alert,
  Button,
  ConfirmDialog,
  EmptyState,
  Field,
  ListSkeleton,
  Select,
  SplitSectionSkeleton,
  StatusBadge,
  SubtabsSkeleton,
  TableSkeleton,
  TextInput,
  useFeedback,
} from "@linketic/ui";
import { DashboardShell, SettingsSubtabs } from "../components/DashboardShell";
import { StepUpDialog } from "../components/StepUpDialog";
import { ApiError, formatApiError } from "../lib/api";
import { getWorkspaceBill } from "../lib/apiM7";
import {
  acceptOwnershipTransfer,
  acceptWorkspaceInvitation,
  closeWorkspace,
  convertWorkspaceToTeam,
  createInvitation,
  createWorkspace,
  editWorkspace,
  listInvitations,
  listMembers,
  listWorkspaceAudit,
  removeWorkspaceMember,
  resendInvitation,
  revokeInvitation,
  transferOwnership,
  updateMemberRole,
  type MemberItem,
} from "../lib/apiM2";
import { useAuth } from "../lib/auth";
import { buildScopePrefix, useScope } from "../lib/scope";
import { formatDateTime, formatRoleLabel } from "../lib/resourceStatus";
import { formatJobStateZh, formatRegionZh, isValidEmail } from "../lib/meta";
import { formatAuditActorLabel, formatAuditEventLabel } from "../lib/auditLabels";

export function MembersPage() {
  const { slug } = useParams({ from: "/w/$slug/members" });
  const { user, workspaces, loading } = useAuth();
  const { scope, setWorkspaceScope } = useScope();
  const currentWs = useMemo(() => workspaces.find((w) => w.slug === slug) ?? null, [workspaces, slug]);
  const wid = currentWs?.id;

  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<"admin" | "member" | "viewer">("member");
  const [inviting, setInviting] = useState(false);
  const [msg, setMsg] = useFeedback<{ tone: "ok" | "warn" | "danger"; text: string }>();
  const [removeTarget, setRemoveTarget] = useState<MemberItem | null>(null);

  useEffect(() => {
    setWorkspaceScope({ workspaceId: wid ?? null, workspaceSlug: slug });
  }, [wid, slug, setWorkspaceScope]);

  useEffect(() => {
    setInviteEmail("");
    setInviteRole("member");
    setRemoveTarget(null);
    setMsg(null);
  }, [wid, setMsg]);

  const membersQuery = useQuery({
    queryKey: [...buildScopePrefix({ ...scope, workspaceId: wid ?? null }), "members"],
    queryFn: ({ signal }) => listMembers(wid as string, signal),
    enabled: Boolean(user && wid),
  });

  const invitesQuery = useQuery({
    queryKey: [...buildScopePrefix({ ...scope, workspaceId: wid ?? null }), "invitations"],
    queryFn: ({ signal }) => listInvitations(wid as string, signal),
    enabled: Boolean(user && wid),
  });

  const billQuery = useQuery({
    queryKey: [...buildScopePrefix({ ...scope, workspaceId: wid ?? null }), "billing"],
    queryFn: ({ signal }) => getWorkspaceBill(wid as string, signal),
    enabled: Boolean(user && wid),
    staleTime: 60_000,
  });

  const seatUsage = billQuery.data?.usage?.find((u) => u.metric === "seats" || u.metric === "members");
  const isSeatsFull = Boolean(
    seatUsage &&
      typeof seatUsage.limit === "number" &&
      seatUsage.limit > 0 &&
      seatUsage.used + seatUsage.reserved >= seatUsage.limit,
  );

  if (loading) {
    return (
      <DashboardShell title="成员与权限">
        <div className="py-2">
          <ListSkeleton rows={4} showAvatar />
        </div>
      </DashboardShell>
    );
  }

  if (!user || !currentWs || !wid) {
    return (
      <DashboardShell title="成员与权限">
        <div className="py-12">
          <EmptyState kind="forbidden" title="无权访问成员管理" />
        </div>
      </DashboardShell>
    );
  }

  const canManage = currentWs.role === "owner" || currentWs.role === "admin";
  const members = membersQuery.data ?? [];
  const invitations = invitesQuery.data ?? [];

  const handleInvite = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = inviteEmail.trim();
    if (!trimmed) {
      setMsg({ tone: "warn", text: "请输入要邀请的成员电子邮箱。" });
      return;
    }
    if (!isValidEmail(trimmed)) {
      setMsg({ tone: "warn", text: "请输入有效的电子邮箱格式，例如 colleague@example.com。" });
      return;
    }
    if (inviting) return;
    setInviting(true);
    setMsg(null);
    try {
      await createInvitation(wid, trimmed, inviteRole);
      setInviteEmail("");
      await invitesQuery.refetch();
      setMsg({ tone: "ok", text: "已发送成员邀请（7 天有效）。" });
    } catch (err) {
      setMsg({ tone: "danger", text: formatApiError(err) });
    } finally {
      setInviting(false);
    }
  };

  return (
    <DashboardShell title="成员与权限" subtitle={`${currentWs.name} · ${formatRoleLabel(currentWs.role)}`}>
      <div className="space-y-8">
        {msg ? <Alert tone={msg.tone}>{msg.text}</Alert> : null}

        {canManage ? (
          <div className="dash-split-stack">
            <section className="dash-split-section">
              <div className="dash-split-aside">
                <h2 className="dash-split-title">邀请新成员</h2>
                <p className="dash-split-desc">
                  通过邮箱邀请同事加入当前团队空间，邀请链接将在 7 天后自动失效。
                </p>
                {seatUsage ? (
                  <p className="lk-tabular text-xs text-[var(--muted)]">
                    当前席位：{seatUsage.used + seatUsage.reserved} /{" "}
                    {typeof seatUsage.limit === "number" && seatUsage.limit > 0 ? seatUsage.limit : "不限"}
                  </p>
                ) : null}
                {isSeatsFull ? (
                  <div className="pt-1">
                    <StatusBadge
                      tone="warn"
                      label="席位已满"
                      reason={`当前套餐已达 ${seatUsage?.limit ?? 1} 人上限`}
                    />
                  </div>
                ) : null}
              </div>

              <div className="dash-split-body">
                <form className="flex flex-wrap items-end gap-3" onSubmit={handleInvite}>
                  <div className="min-w-[220px] flex-1">
                    <Field label="成员邮箱" required>
                      {(props) => (
                        <TextInput
                          {...props}
                          type="email"
                          disabled={isSeatsFull}
                          placeholder={isSeatsFull ? "请先升级套餐以增加席位" : "colleague@example.com"}
                          value={inviteEmail}
                          onChange={(e) => setInviteEmail(e.target.value)}
                        />
                      )}
                    </Field>
                  </div>
                  <div className="w-full sm:w-40">
                    <Field label="角色">
                      {(props) => (
                        <Select
                          {...props}
                          disabled={isSeatsFull}
                          value={inviteRole}
                          onChange={(e) => setInviteRole(e.target.value as "admin" | "member" | "viewer")}
                        >
                          {currentWs.role === "owner" ? <option value="admin">管理员</option> : null}
                          <option value="member">成员</option>
                          <option value="viewer">只读</option>
                        </Select>
                      )}
                    </Field>
                  </div>
                  <Button
                    type="submit"
                    variant="primary"
                    pending={inviting}
                    loadingLabel="发送中…"
                    disabled={isSeatsFull || inviting}
                  >
                    {isSeatsFull ? "席位已满" : "发送邀请"}
                  </Button>
                </form>
              </div>
            </section>
          </div>
        ) : null}

        <section className={canManage ? "dash-section-divider space-y-4" : "space-y-4"}>
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div>
              <h2 className="dash-split-title">空间成员</h2>
              <p className="mt-1 text-xs text-[var(--muted)]">
                共 <span className="lk-tabular font-medium text-[var(--fg)]">{members.length}</span> 位成员，管理员与所有者可调整成员角色。
              </p>
            </div>
            <Button
              variant="ghost"
              size="sm"
              disabled={membersQuery.isFetching}
              onClick={() => void membersQuery.refetch()}
            >
              刷新
            </Button>
          </div>

          {membersQuery.isError ? (
            <div className="py-8">
              <EmptyState
                kind="error"
                title="加载成员列表失败"
                description={formatApiError(membersQuery.error)}
                action={
                  <Button variant="secondary" onClick={() => void membersQuery.refetch()}>
                    重试
                  </Button>
                }
              />
            </div>
          ) : membersQuery.isLoading ? (
            <TableSkeleton rows={4} cols={4} />
          ) : (
            <div className="dash-table-frame">
              <table className="dash-table">
                <thead>
                  <tr>
                    <th>成员</th>
                    <th>角色</th>
                    <th>加入时间</th>
                    <th className="text-right">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {members.map((m) => (
                    <tr key={m.user_id}>
                      <td className="font-medium text-[var(--fg)]">{m.name || m.user_id}</td>
                      <td>
                        <StatusBadge
                          tone={m.role === "owner" ? "brand" : "neutral"}
                          dot={false}
                          label={formatRoleLabel(m.role)}
                        />
                      </td>
                      <td className="lk-tabular whitespace-nowrap text-xs text-[var(--muted)]">
                        {formatDateTime(m.joined_at)}
                      </td>
                      <td className="whitespace-nowrap text-right">
                        {canManage && m.role !== "owner" && !(currentWs.role === "admin" && m.role === "admin") ? (
                          <div className="inline-flex items-center gap-2">
                            <div className="w-28">
                              <Select
                                compact
                                aria-label={`调整 ${m.name} 的角色`}
                                value={m.role}
                                onChange={(e) => {
                                  const nextRole = e.target.value as "admin" | "member" | "viewer";
                                  void updateMemberRole(wid, m.user_id, nextRole)
                                    .then(() => membersQuery.refetch())
                                    .then(() => setMsg({ tone: "ok", text: "已更新成员角色。" }))
                                    .catch((err) => setMsg({ tone: "danger", text: formatApiError(err) }));
                                }}
                              >
                                {currentWs.role === "owner" ? <option value="admin">管理员</option> : null}
                                <option value="member">成员</option>
                                <option value="viewer">只读</option>
                              </Select>
                            </div>
                            <Button variant="danger-ghost" size="sm" onClick={() => setRemoveTarget(m)}>
                              移除
                            </Button>
                          </div>
                        ) : (
                          <span className="text-xs text-[var(--muted)]">
                            {m.role === "owner"
                              ? "所有者不可直接移除"
                              : currentWs.role === "admin" && m.role === "admin"
                                ? "同级管理员（仅所有者可调整）"
                                : "—"}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="dash-section-divider space-y-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div>
              <h2 className="dash-split-title">待接受邀请（7 天有效）</h2>
              <p className="mt-1 text-xs text-[var(--muted)]">
                已发出且尚未接受的邀请，可重发确认邮件或随时撤销。
              </p>
            </div>
            <span className="lk-tabular text-xs text-[var(--muted)]">{invitations.length} 条记录</span>
          </div>

          {invitesQuery.isError ? (
            <div className="py-6">
              <EmptyState
                kind="error"
                title="加载邀请列表失败"
                description={formatApiError(invitesQuery.error)}
                action={
                  <Button variant="secondary" onClick={() => void invitesQuery.refetch()}>
                    重试
                  </Button>
                }
              />
            </div>
          ) : invitesQuery.isLoading ? (
            <TableSkeleton rows={2} cols={3} />
          ) : invitations.length === 0 ? (
            <div className="dash-ledger py-6 text-sm text-[var(--muted)]">当前没有待接受的邀请。</div>
          ) : (
            <ul className="dash-ledger divide-y divide-[var(--line)]">
              {invitations.map((inv) => (
                <li
                  key={inv.id}
                  className="dash-list-row flex flex-wrap items-center justify-between gap-3 px-1 py-3.5 text-sm"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate font-medium text-[var(--fg)]">{inv.email}</span>
                      <StatusBadge tone="neutral" dot={false} label={formatRoleLabel(inv.role)} />
                    </div>
                    <div className="lk-tabular text-xs text-[var(--muted)]">
                      过期时间：{formatDateTime(inv.expires_at)}
                    </div>
                  </div>
                  {canManage ? (
                    <div className="flex shrink-0 gap-2">
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() =>
                          void resendInvitation(wid, inv.id)
                            .then(() => setMsg({ tone: "ok", text: "已重新发送邀请邮件。" }))
                            .catch((err) => setMsg({ tone: "danger", text: formatApiError(err) }))
                        }
                      >
                        重发
                      </Button>
                      <Button
                        variant="danger-ghost"
                        size="sm"
                        onClick={() =>
                          void revokeInvitation(wid, inv.id)
                            .then(() => invitesQuery.refetch())
                            .then(() => setMsg({ tone: "ok", text: "已撤销该邀请。" }))
                            .catch((err) => setMsg({ tone: "danger", text: formatApiError(err) }))
                        }
                      >
                        撤销
                      </Button>
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <ConfirmDialog
        open={removeTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRemoveTarget(null);
        }}
        title="确认移除成员？"
        targetName={removeTarget?.name ?? removeTarget?.user_id}
        description="移除后该成员将立即失去本空间的访问权限，但不会删除已归属团队的资源。"
        tone="danger"
        confirmLabel="确认移除"
        onConfirm={async () => {
          const t = removeTarget;
          setRemoveTarget(null);
          if (!t) return;
          try {
            await removeWorkspaceMember(wid, t.user_id);
            await membersQuery.refetch();
            setMsg({ tone: "ok", text: "已移除成员。" });
          } catch (err) {
            setMsg({ tone: "danger", text: formatApiError(err) });
          }
        }}
      />
    </DashboardShell>
  );
}

export function AcceptInvitePage() {
  const search = useSearch({ from: "/invitations/accept" }) as { token?: string };
  const [token] = useState(() => search.token?.trim() ?? "");
  const navigate = useNavigate();
  const { user, loading, refreshAuth } = useAuth();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 仅在用户已登录后才清除 URL 中的 token，避免未登录刷新或前往登录后回跳丢失令牌
  useEffect(() => {
    if (!user || loading) return;
    if (token && window.location.search.includes("token=")) {
      window.history.replaceState({}, document.title, window.location.pathname);
    }
  }, [token, user, loading]);

  const handleAccept = async () => {
    if (!token) {
      setError("缺少有效的邀请令牌。");
      return;
    }
    setPending(true);
    setError(null);
    try {
      const ws = await acceptWorkspaceInvitation(token);
      await refreshAuth();
      await navigate({ to: "/w/$slug/resources", params: { slug: ws.slug } });
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setPending(false);
    }
  };

  const loginNext = token
    ? `/invitations/accept?token=${encodeURIComponent(token)}`
    : "/invitations/accept";

  return (
    <DashboardShell title="接受团队邀请" subtitle="请确认受邀邮箱与当前登录账号一致">
      <div className="dash-split-stack max-w-3xl">
        <section className="dash-split-section">
          <div className="dash-split-aside">
            <h2 className="dash-split-title">加入团队空间</h2>
            <p className="dash-split-desc">
              系统将核验当前登录邮箱是否与受邀邮箱一致，加入后即可按分配角色访问空间资源。
            </p>
          </div>
          <div className="dash-split-body">
            {error ? <Alert tone="danger">{error}</Alert> : null}
            {!loading && !user ? (
              <>
                <Alert tone="info" title="请先登录后接受邀请">
                  系统已保留您的邀请链接，完成登录后将自动返回本页继续加入团队空间。
                </Alert>
                <div>
                  <Link
                    to="/login"
                    search={{ next: loginNext } as never}
                    className="lk-btn lk-btn-primary no-underline"
                  >
                    前往登录并继续
                  </Link>
                </div>
              </>
            ) : (
              <>
                <p className="text-sm leading-relaxed text-[var(--muted)]">
                  请确认您当前登录的邮箱与受邀邮箱一致，点击下方按钮即可加入该团队空间。
                </p>
                <div>
                  <Button
                    variant="primary"
                    disabled={loading || !token}
                    pending={pending}
                    loadingLabel="加入中…"
                    onClick={() => void handleAccept()}
                  >
                    确认加入团队空间
                  </Button>
                </div>
              </>
            )}
          </div>
        </section>
      </div>
    </DashboardShell>
  );
}

export function AuditPage() {
  const { slug } = useParams({ from: "/w/$slug/audit" });
  const { user, workspaces, loading: authLoading } = useAuth();
  const { scope, setWorkspaceScope } = useScope();
  const currentWs = useMemo(() => workspaces.find((w) => w.slug === slug) ?? null, [workspaces, slug]);
  const wid = currentWs?.id;
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [stack, setStack] = useState<string[]>([]);
  const [keyword, setKeyword] = useState("");

  useEffect(() => {
    setWorkspaceScope({ workspaceId: wid ?? null, workspaceSlug: slug });
  }, [wid, slug, setWorkspaceScope]);

  // 切空间时重置分页游标与关键词筛选
  useEffect(() => {
    setCursor(undefined);
    setStack([]);
    setKeyword("");
  }, [wid]);

  const auditQuery = useQuery({
    queryKey: [...buildScopePrefix({ ...scope, workspaceId: wid ?? null }), "audit", cursor ?? ""],
    queryFn: ({ signal }) => listWorkspaceAudit(wid as string, cursor, signal),
    enabled: Boolean(user && wid),
  });

  const items = auditQuery.data?.items ?? [];
  const filteredItems = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    if (!q) return items;
    return items.filter((a) => {
      const eventZh = formatAuditEventLabel(a.event).toLowerCase();
      const actorZh = formatAuditActorLabel(a.actor).toLowerCase();
      return (
        eventZh.includes(q) ||
        a.event.toLowerCase().includes(q) ||
        actorZh.includes(q) ||
        (a.request_id ?? "").toLowerCase().includes(q)
      );
    });
  }, [items, keyword]);

  if (authLoading) {
    return (
      <DashboardShell title="操作审计">
        <SubtabsSkeleton count={2} className="mb-5" />
        <TableSkeleton rows={6} cols={4} />
      </DashboardShell>
    );
  }

  if (!user || !currentWs) {
    return (
      <DashboardShell title="操作审计">
        <div className="py-12">
          <EmptyState kind="forbidden" title="无权查看操作审计" />
        </div>
      </DashboardShell>
    );
  }

  return (
    <DashboardShell title="操作审计" subtitle={`${currentWs.name} · 成员与资源操作记录`}>
      <SettingsSubtabs slug={currentWs.slug} />
      <div className="space-y-5">
        <div className="dash-toolbar">
          <div className="flex flex-1 flex-wrap items-center gap-3 min-w-0">
            <div className="w-full sm:w-72">
              <TextInput
                aria-label="筛选当前页审计记录"
                placeholder="筛选本页事项、主体或请求编号…"
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
              />
            </div>
            <span className="lk-tabular text-xs text-[var(--muted)]">
              本页共 {filteredItems.length} / {items.length} 条
            </span>
            {keyword.trim() ? (
              <Button variant="ghost" size="sm" onClick={() => setKeyword("")}>
                清空
              </Button>
            ) : null}
          </div>
          <Button
            variant="secondary"
            size="sm"
            disabled={auditQuery.isFetching}
            onClick={() => void auditQuery.refetch()}
          >
            刷新记录
          </Button>
        </div>

        {auditQuery.isError ? (
          <div className="py-10">
            <EmptyState
              kind={
                auditQuery.error instanceof ApiError && auditQuery.error.status === 403
                  ? "forbidden"
                  : "error"
              }
              title={
                auditQuery.error instanceof ApiError && auditQuery.error.status === 403
                  ? "无权查看审计日志"
                  : "读取审计日志失败"
              }
              description={formatApiError(auditQuery.error)}
              action={
                <Button variant="secondary" onClick={() => void auditQuery.refetch()}>
                  重试
                </Button>
              }
            />
          </div>
        ) : auditQuery.isLoading ? (
          <TableSkeleton rows={6} cols={4} />
        ) : items.length === 0 ? (
          <div className="py-10">
            <EmptyState
              kind="empty"
              title="暂无审计记录"
              description="工作空间内的成员变更、资源操作与安全设置调整将自动记录于此。"
            />
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="py-10">
            <EmptyState
              kind="no-match"
              title="当前页未匹配到审计记录"
              description="请尝试调整筛选关键词，或切换上一页、下一页继续检索。"
              action={
                <Button variant="secondary" size="sm" onClick={() => setKeyword("")}>
                  清空筛选
                </Button>
              }
            />
          </div>
        ) : (
          <>
            <div className="dash-table-frame">
              <table className="dash-table">
                <thead>
                  <tr>
                    <th>操作时间</th>
                    <th>操作事项</th>
                    <th>操作主体</th>
                    <th>请求编号</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredItems.map((a) => (
                    <tr key={a.id}>
                      <td className="lk-tabular whitespace-nowrap text-xs text-[var(--muted)]">
                        {formatDateTime(a.created_at)}
                      </td>
                      <td>
                        <div className="text-sm font-medium text-[var(--fg)]" title={a.event}>
                          {formatAuditEventLabel(a.event)}
                        </div>
                      </td>
                      <td className="whitespace-nowrap text-xs text-[var(--muted)]" title={a.actor}>
                        {formatAuditActorLabel(a.actor)}
                      </td>
                      <td className="lk-mono whitespace-nowrap text-xs text-[var(--muted)]">
                        {a.request_id || "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <span className="lk-tabular text-xs text-[var(--muted)]">第 {stack.length + 1} 页</span>
              <div className="flex gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={stack.length === 0}
                  onClick={() => {
                    const prev = stack[stack.length - 1];
                    setStack((s) => s.slice(0, -1));
                    setCursor(prev);
                    setKeyword("");
                  }}
                >
                  上一页
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!auditQuery.data?.next_cursor}
                  onClick={() => {
                    const next = auditQuery.data?.next_cursor;
                    if (!next) return;
                    setStack((s) => [...s, cursor ?? ""]);
                    setCursor(next);
                    setKeyword("");
                  }}
                >
                  下一页
                </Button>
              </div>
            </div>
          </>
        )}
      </div>
    </DashboardShell>
  );
}

export function WorkspaceSettingsPage() {
  const { slug } = useParams({ from: "/w/$slug/settings" });
  const { user, workspaces, loading, refreshAuth } = useAuth();
  const { setWorkspaceScope } = useScope();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const currentWs = useMemo(() => workspaces.find((w) => w.slug === slug) ?? null, [workspaces, slug]);
  const wid = currentWs?.id;

  const [msg, setMsg] = useFeedback<{ tone: "ok" | "warn" | "danger"; text: string }>();
  const [wsNameEdit, setWsNameEdit] = useState(currentWs?.name ?? "");
  const [newTeamName, setNewTeamName] = useState("");
  const [newTeamSlug, setNewTeamSlug] = useState("");
  const [transferUserId, setTransferUserId] = useState("");
  const [transferToken, setTransferToken] = useState("");
  const [confirmText, setConfirmText] = useState("");
  const [closeOpen, setCloseOpen] = useState(false);
  const [stepUpOpen, setStepUpOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<(() => Promise<void>) | null>(null);

  useEffect(() => {
    setWorkspaceScope({ workspaceId: wid ?? null, workspaceSlug: slug });
  }, [wid, slug, setWorkspaceScope]);

  const membersQuery = useQuery({
    queryKey: ["account", user?.id ?? "anon", "settings-members", wid ?? ""],
    queryFn: ({ signal }) => listMembers(wid as string, signal),
    enabled: Boolean(user && wid && currentWs?.role === "owner"),
  });

  useEffect(() => {
    if (!currentWs) return;
    setWsNameEdit(currentWs.name);
  }, [currentWs?.id, currentWs?.name]);

  // 切空间时彻底重置全部表单草稿与确认状态
  useEffect(() => {
    setNewTeamName("");
    setNewTeamSlug("");
    setTransferUserId("");
    setTransferToken("");
    setConfirmText("");
    setCloseOpen(false);
    setStepUpOpen(false);
    setPendingAction(null);
    setMsg(null);
  }, [wid, setMsg]);

  const runWithStepUp = async (fn: () => Promise<void>) => {
    setMsg(null);
    try {
      await fn();
    } catch (err) {
      if (err instanceof ApiError && err.status === 403 && err.code === "step_up_required") {
        setPendingAction(() => fn);
        setStepUpOpen(true);
        return;
      }
      setMsg({ tone: "danger", text: formatApiError(err) });
    }
  };

  if (loading) {
    return (
      <DashboardShell title="空间设置">
        <SubtabsSkeleton count={2} className="mb-5" />
        <div className="py-2" role="status" aria-label="正在加载空间设置">
          <SplitSectionSkeleton sections={2} fieldsPerSection={3} gridCols={1} />
        </div>
      </DashboardShell>
    );
  }

  if (!user || !currentWs || !wid) {
    return (
      <DashboardShell title="空间设置">
        <div className="py-12">
          <EmptyState kind="forbidden" title="无权访问空间设置" />
        </div>
      </DashboardShell>
    );
  }

  const canEditBasics = currentWs.role === "owner" || currentWs.role === "admin";
  const members = membersQuery.data ?? [];
  const transferCandidates = members.filter((m) => m.role !== "owner");
  const isPersonalWorkspace =
    typeof currentWs.is_personal === "boolean" ? currentWs.is_personal : members.length <= 1;
  const canCloseWorkspace =
    currentWs.role === "owner" &&
    (typeof currentWs.is_personal === "boolean"
      ? !currentWs.is_personal
      : currentWs.tier !== "free" || members.length > 1);

  return (
    <DashboardShell title="空间设置" subtitle={currentWs.name}>
      <SettingsSubtabs slug={currentWs.slug} />
      <div className="space-y-4">
        {msg ? <Alert tone={msg.tone}>{msg.text}</Alert> : null}

        <div className="dash-split-stack">
          {canEditBasics ? (
            <section className="dash-split-section">
              <div className="dash-split-aside">
                <h2 className="dash-split-title">基本信息</h2>
                <p className="dash-split-desc">
                  修改工作空间的显示名称，变更将在导航栏与协作通知中即时生效。
                </p>
              </div>
              <div className="dash-split-body max-w-xl">
                <Field label="空间名称">
                  {(props) => (
                    <TextInput {...props} value={wsNameEdit} onChange={(e) => setWsNameEdit(e.target.value)} />
                  )}
                </Field>
                <div>
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={!wsNameEdit.trim()}
                    onClick={() =>
                      void runWithStepUp(async () => {
                        await editWorkspace(wid, { name: wsNameEdit.trim() });
                        await refreshAuth();
                        setMsg({ tone: "ok", text: "空间名称已保存。" });
                      })
                    }
                  >
                    保存空间名称
                  </Button>
                </div>
              </div>
            </section>
          ) : null}

          <section className="dash-split-section">
            <div className="dash-split-aside">
              <h2 className="dash-split-title">空间标识与区域</h2>
              <p className="dash-split-desc">
                路径标识与数据驻留区域仅在创建时确定，用于路由地址、API 隔离与合规边界。
              </p>
            </div>
            <div className="dash-split-body max-w-xl">
              <dl className="dash-kv-list">
                <div className="dash-kv-row">
                  <dt className="text-[var(--muted)]">空间名称</dt>
                  <dd className="font-medium text-[var(--fg)]">{currentWs.name}</dd>
                </div>
                <div className="dash-kv-row">
                  <dt className="text-[var(--muted)]">路径标识</dt>
                  <dd className="lk-mono text-xs font-medium text-[var(--fg)]">{currentWs.slug}</dd>
                </div>
                <div className="dash-kv-row">
                  <dt className="text-[var(--muted)]">数据区域</dt>
                  <dd className="font-medium text-[var(--fg)]">{formatRegionZh(currentWs.region)}</dd>
                </div>
                <div className="dash-kv-row">
                  <dt className="text-[var(--muted)]">您的角色</dt>
                  <dd>
                    <StatusBadge
                      tone={currentWs.role === "owner" ? "brand" : "neutral"}
                      dot={false}
                      label={formatRoleLabel(currentWs.role)}
                    />
                  </dd>
                </div>
              </dl>
            </div>
          </section>

          <section className="dash-split-section">
            <div className="dash-split-aside">
              <h2 className="dash-split-title">新建团队空间</h2>
              <p className="dash-split-desc">
                为不同业务线或客户项目创建独立协作空间，成员、配额与资源彼此隔离。
              </p>
            </div>
            <div className="dash-split-body max-w-xl">
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="团队名称">
                  {(props) => (
                    <TextInput
                      {...props}
                      value={newTeamName}
                      onChange={(e) => setNewTeamName(e.target.value)}
                      placeholder="例如：市场增长团队"
                    />
                  )}
                </Field>
                <Field label="空间路径标识">
                  {(props) => (
                    <TextInput
                      {...props}
                      value={newTeamSlug}
                      onChange={(e) => setNewTeamSlug(e.target.value)}
                      placeholder="例如：growth-team"
                    />
                  )}
                </Field>
              </div>
              <div>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!newTeamName.trim() || !newTeamSlug.trim()}
                  onClick={() => {
                    if (!newTeamName.trim() || !newTeamSlug.trim()) {
                      setMsg({ tone: "warn", text: "请填写团队名称和空间路径标识。" });
                      return;
                    }
                    void runWithStepUp(async () => {
                      const ws = await createWorkspace(newTeamName.trim(), newTeamSlug.trim());
                      await refreshAuth();
                      await navigate({ to: "/w/$slug/resources", params: { slug: ws.slug } });
                    });
                  }}
                >
                  创建团队空间
                </Button>
              </div>
            </div>
          </section>

          {currentWs.role === "owner" && isPersonalWorkspace ? (
            <section className="dash-split-section">
              <div className="dash-split-aside">
                <h2 className="dash-split-title">个人空间转为团队</h2>
                <p className="dash-split-desc">
                  保留原空间 ID 与全部资源，并为您另建一个空的个人空间。
                </p>
              </div>
              <div className="dash-split-body max-w-xl">
                <p className="text-sm leading-relaxed text-[var(--muted)]">
                  转换完成后，您可邀请同事协作管理当前空间内的短链、文件、主页与域名。
                </p>
                <div>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() =>
                      void runWithStepUp(async () => {
                        const job = await convertWorkspaceToTeam(wid, currentWs.slug);
                        await refreshAuth();
                        setMsg({ tone: "ok", text: `已提交转换申请（${formatJobStateZh(job.state)}）。` });
                      })
                    }
                  >
                    转为团队空间
                  </Button>
                </div>
              </div>
            </section>
          ) : null}

          {currentWs.role === "owner" && transferCandidates.length > 0 ? (
            <section className="dash-split-section">
              <div className="dash-split-aside">
                <h2 className="dash-split-title">双步移交所有权</h2>
                <p className="dash-split-desc">
                  移交需经对方接受确认后生效；移交完成后旧所有者签发的 API 密钥将自动撤销。
                </p>
              </div>
              <div className="dash-split-body max-w-xl">
                <Field label="接收方成员">
                  {(props) => (
                    <Select
                      {...props}
                      value={transferUserId}
                      onChange={(e) => setTransferUserId(e.target.value)}
                    >
                      <option value="">请选择空间成员…</option>
                      {transferCandidates.map((m) => (
                        <option key={m.user_id} value={m.user_id}>
                          {m.name || m.user_id}（{formatRoleLabel(m.role)}）
                        </option>
                      ))}
                    </Select>
                  )}
                </Field>
                <div>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={!transferUserId.trim()}
                    onClick={() => {
                      if (!transferUserId.trim()) {
                        setMsg({ tone: "warn", text: "请先选择要接收所有权的空间成员。" });
                        return;
                      }
                      void runWithStepUp(async () => {
                        await transferOwnership(wid, transferUserId.trim());
                        setTransferUserId("");
                        setMsg({ tone: "ok", text: "已发送所有权移交确认邮件。" });
                      });
                    }}
                  >
                    发起移交
                  </Button>
                </div>
              </div>
            </section>
          ) : null}

          <section className="dash-split-section">
            <div className="dash-split-aside">
              <h2 className="dash-split-title">接受所有权移交</h2>
              <p className="dash-split-desc">
                若您收到其他所有者发起的移交确认邮件，请在此输入邮件中的确认令牌。
              </p>
            </div>
            <div className="dash-split-body max-w-xl">
              <details>
                <summary className="cursor-pointer select-none text-sm font-medium text-[var(--brand)] hover:underline">
                  展开填写移交确认令牌
                </summary>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <div className="min-w-[200px] flex-1">
                    <TextInput
                      aria-label="移交确认令牌"
                      placeholder="输入邮件中的移交确认令牌"
                      value={transferToken}
                      onChange={(e) => setTransferToken(e.target.value)}
                    />
                  </div>
                  <Button
                    variant="secondary"
                    disabled={!transferToken.trim()}
                    onClick={() =>
                      void runWithStepUp(async () => {
                        await acceptOwnershipTransfer(wid, transferToken.trim());
                        setTransferToken("");
                        await refreshAuth();
                        setMsg({ tone: "ok", text: "已接受空间所有权。" });
                      })
                    }
                  >
                    确认接受
                  </Button>
                </div>
              </details>
            </div>
          </section>

          {canCloseWorkspace ? (
            <section className="dash-split-section">
              <div className="dash-split-aside">
                <h2 className="dash-split-title text-[var(--tone-red-fg)]">危险操作：关闭团队空间</h2>
                <p className="dash-split-desc">
                  关闭前请先确认关联域名、计费订阅与文件影响。提交后空间资源将进入停发与关闭流程。
                </p>
              </div>
              <div className="dash-split-body max-w-xl">
                <p className="text-xs leading-relaxed text-[var(--muted)]">
                  请输入空间路径标识 <code className="lk-mono font-semibold text-[var(--fg)]">{currentWs.slug}</code> 以解锁关闭操作。
                </p>
                <TextInput
                  aria-label="确认关闭空间标识"
                  placeholder={currentWs.slug}
                  value={confirmText}
                  onChange={(e) => setConfirmText(e.target.value)}
                />
                <div>
                  <Button
                    variant="danger-ghost"
                    size="sm"
                    disabled={confirmText.trim() !== currentWs.slug}
                    onClick={() => setCloseOpen(true)}
                  >
                    关闭此空间
                  </Button>
                </div>
              </div>
            </section>
          ) : null}
        </div>
      </div>

      <ConfirmDialog
        open={closeOpen}
        onOpenChange={setCloseOpen}
        title="确认关闭团队空间？"
        targetName={`${currentWs.name} (${currentWs.slug})`}
        description="关闭后空间下域名、计费与资源将进入停发与关闭流程。"
        tone="danger"
        reversible={false}
        confirmLabel="确认关闭"
        onConfirm={async () => {
          setCloseOpen(false);
          await runWithStepUp(async () => {
            await closeWorkspace(wid, currentWs.slug);
            queryClient.clear();
            await refreshAuth();
            setMsg({ tone: "warn", text: "已提交关闭空间申请。" });
          });
        }}
      />

      <StepUpDialog
        open={stepUpOpen}
        reason="关闭空间或执行高权限空间变更前，请先确认本人身份。"
        onClose={() => {
          setStepUpOpen(false);
          setPendingAction(null);
        }}
        onSuccess={() => {
          setStepUpOpen(false);
          const act = pendingAction;
          setPendingAction(null);
          if (act) void runWithStepUp(act);
        }}
      />
    </DashboardShell>
  );
}
