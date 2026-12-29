import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import {
  Alert,
  Button,
  ConfirmDialog,
  EmptyState,
  Field,
  FormSkeleton,
  ListSkeleton,
  Select,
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
import { formatJobStateZh } from "../lib/meta";
import { formatAuditActorLabel, formatAuditEventLabel } from "../lib/auditLabels";

export function MembersPage() {
  const { slug } = useParams({ from: "/w/$slug/members" });
  const { user, workspaces, loading } = useAuth();
  const { scope, setWorkspaceScope } = useScope();
  const currentWs = useMemo(() => workspaces.find((w) => w.slug === slug) ?? null, [workspaces, slug]);
  const wid = currentWs?.id;

  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<"admin" | "member" | "viewer">("member");
  const [msg, setMsg] = useFeedback<{ tone: "ok" | "danger"; text: string }>();
  const [removeTarget, setRemoveTarget] = useState<MemberItem | null>(null);

  useEffect(() => {
    setWorkspaceScope({ workspaceId: wid ?? null, workspaceSlug: slug });
  }, [wid, slug, setWorkspaceScope]);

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
        <div className="dash-panel p-5">
          <ListSkeleton rows={4} showAvatar />
        </div>
      </DashboardShell>
    );
  }

  if (!user || !currentWs || !wid) {
    return (
      <DashboardShell title="成员与权限">
        <div className="dash-panel p-8">
          <EmptyState kind="forbidden" title="无权访问成员管理" />
        </div>
      </DashboardShell>
    );
  }

  const canManage = currentWs.role === "owner" || currentWs.role === "admin";

  const handleInvite = async (event: FormEvent) => {
    event.preventDefault();
    if (!inviteEmail.trim()) return;
    setMsg(null);
    try {
      await createInvitation(wid, inviteEmail.trim(), inviteRole);
      setInviteEmail("");
      await invitesQuery.refetch();
      setMsg({ tone: "ok", text: "已发送成员邀请（7 天有效）。" });
    } catch (err) {
      setMsg({ tone: "danger", text: formatApiError(err) });
    }
  };

  return (
    <DashboardShell title="成员与权限" subtitle={`${currentWs.name} · ${formatRoleLabel(currentWs.role)}`}>
      <div className="space-y-6">
        {msg ? <Alert tone={msg.tone}>{msg.text}</Alert> : null}

        {canManage ? (
          <section className="dash-panel space-y-4 p-6">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-base font-semibold text-[var(--fg)]">邀请新成员</h2>
              {isSeatsFull ? (
                <StatusBadge tone="warn" label="席位已满" reason={`当前套餐已达 ${seatUsage?.limit ?? 1} 人上限`} />
              ) : null}
            </div>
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
              <div className="w-40">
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
              <Button type="submit" variant="primary" disabled={isSeatsFull}>
                {isSeatsFull ? "席位已满" : "发送邀请"}
              </Button>
            </form>
          </section>
        ) : null}

        <section className="dash-panel overflow-hidden">
          <div className="border-b border-[var(--line)] px-5 py-3.5">
            <h2 className="text-base font-semibold text-[var(--fg)]">空间成员</h2>
          </div>
          {membersQuery.isError ? (
            <div className="p-6">
              <EmptyState kind="error" title="加载成员列表失败" description={formatApiError(membersQuery.error)} />
            </div>
          ) : membersQuery.isLoading ? (
            <div className="p-4"><TableSkeleton rows={4} cols={4} /></div>
          ) : (
            <div className="overflow-x-auto">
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
                {(membersQuery.data ?? []).map((m) => (
                  <tr key={m.user_id}>
                    <td className="font-medium text-[var(--fg)]">{m.name || m.user_id}</td>
                    <td>
                      <StatusBadge tone={m.role === "owner" ? "brand" : "neutral"} dot={false} label={formatRoleLabel(m.role)} />
                    </td>
                    <td className="lk-tabular text-xs text-[var(--muted)]">{formatDateTime(m.joined_at)}</td>
                    <td className="whitespace-nowrap text-right">
                      {canManage && m.role !== "owner" ? (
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
                          {m.role === "owner" ? "所有者不可直接移除" : "—"}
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

        <section className="dash-panel overflow-hidden">
          <div className="border-b border-[var(--line)] px-5 py-3.5">
            <h2 className="text-base font-semibold text-[var(--fg)]">待接受邀请（7 天有效）</h2>
          </div>
          {invitesQuery.isError ? (
            <div className="p-6">
              <EmptyState kind="error" title="加载邀请列表失败" description={formatApiError(invitesQuery.error)} />
            </div>
          ) : invitesQuery.isLoading ? (
            <div className="p-4"><TableSkeleton rows={2} cols={3} /></div>
          ) : (invitesQuery.data ?? []).length === 0 ? (
            <p className="p-5 text-sm text-[var(--muted)]">当前没有待接受的邀请。</p>
          ) : (
            <ul className="divide-y divide-[var(--line)]">
              {(invitesQuery.data ?? []).map((inv) => (
                <li key={inv.id} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 text-sm">
                  <div>
                    <div className="font-medium text-[var(--fg)]">
                      {inv.email} · {formatRoleLabel(inv.role)}
                    </div>
                    <div className="lk-tabular text-xs text-[var(--muted)]">
                      过期时间：{formatDateTime(inv.expires_at)}
                    </div>
                  </div>
                  {canManage ? (
                    <div className="flex gap-2">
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
  const { refreshAuth } = useAuth();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (token && window.location.search.includes("token=")) {
      window.history.replaceState({}, document.title, window.location.pathname);
    }
  }, [token]);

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

  return (
    <DashboardShell title="接受团队邀请" subtitle="请确认受邀邮箱与当前登录账号一致">
      <div className="dash-panel max-w-lg space-y-4 p-6">
        {error ? <Alert tone="danger">{error}</Alert> : null}
        <p className="text-sm leading-relaxed text-[var(--muted)]">
          请确认当前登录邮箱与受邀邮箱一致，点击下方按钮即可加入该团队空间。
        </p>
        <Button variant="primary" disabled={!token} pending={pending} loadingLabel="加入中…" onClick={() => void handleAccept()}>
          确认加入团队空间
        </Button>
      </div>
    </DashboardShell>
  );
}

export function AuditPage() {
  const { slug } = useParams({ from: "/w/$slug/audit" });
  const { user, workspaces } = useAuth();
  const { scope, setWorkspaceScope } = useScope();
  const currentWs = useMemo(() => workspaces.find((w) => w.slug === slug) ?? null, [workspaces, slug]);
  const wid = currentWs?.id;
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [stack, setStack] = useState<string[]>([]);

  useEffect(() => {
    setWorkspaceScope({ workspaceId: wid ?? null, workspaceSlug: slug });
  }, [wid, slug, setWorkspaceScope]);

  const auditQuery = useQuery({
    queryKey: [...buildScopePrefix({ ...scope, workspaceId: wid ?? null }), "audit", cursor ?? ""],
    queryFn: ({ signal }) => listWorkspaceAudit(wid as string, cursor, signal),
    enabled: Boolean(user && wid),
  });

  if (!user || !currentWs) {
    return (
      <DashboardShell title="操作审计">
        <div className="dash-panel p-8">
          <EmptyState kind="forbidden" title="无权查看操作审计" />
        </div>
      </DashboardShell>
    );
  }

  const items = auditQuery.data?.items ?? [];

  return (
    <DashboardShell title="操作审计" subtitle={`${currentWs.name} · 成员与资源操作记录`}>
      <SettingsSubtabs slug={currentWs.slug} />
      <div className="dash-panel overflow-hidden">
        {auditQuery.isError ? (
          <div className="p-8">
            <EmptyState kind="forbidden" title="无法读取审计日志" description={formatApiError(auditQuery.error)} />
          </div>
        ) : auditQuery.isLoading ? (
          <div className="p-4">
            <TableSkeleton rows={6} cols={4} />
          </div>
        ) : items.length === 0 ? (
          <div className="p-8">
            <EmptyState kind="empty" title="暂无审计记录" description="工作空间内的成员变更、资源操作与安全设置调整将自动记录于此。" />
          </div>
        ) : (
          <>
            <div className="overflow-x-auto">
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
                  {items.map((a) => (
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
            <div className="flex justify-end gap-2 border-t border-[var(--line)] px-4 py-3">
              <Button
                variant="secondary"
                size="sm"
                disabled={stack.length === 0}
                onClick={() => {
                  const prev = stack[stack.length - 1];
                  setStack((s) => s.slice(0, -1));
                  setCursor(prev);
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
                }}
              >
                下一页
              </Button>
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

  const membersQuery = useQuery({
    queryKey: ["account", user?.id ?? "anon", "settings-members", wid ?? ""],
    queryFn: ({ signal }) => listMembers(wid as string, signal),
    enabled: Boolean(user && wid && currentWs?.role === "owner"),
  });

  useEffect(() => {
    if (!currentWs) return;
    setWsNameEdit(currentWs.name);
  }, [currentWs?.id, currentWs?.name]);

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
        <div className="dash-panel max-w-4xl p-6">
          <FormSkeleton fields={3} />
        </div>
      </DashboardShell>
    );
  }

  if (!user || !currentWs || !wid) {
    return (
      <DashboardShell title="空间设置">
        <div className="dash-panel p-8">
          <EmptyState kind="forbidden" title="无权访问空间设置" />
        </div>
      </DashboardShell>
    );
  }

  return (
    <DashboardShell title="空间设置" subtitle={currentWs.name}>
      <SettingsSubtabs slug={currentWs.slug} />
      <div className="space-y-6">
        {msg ? <Alert tone={msg.tone}>{msg.text}</Alert> : null}

        {currentWs.role === "owner" || currentWs.role === "admin" ? (
          <section className="dash-panel space-y-3 p-6">
            <h2 className="text-base font-semibold text-[var(--fg)]">基本信息</h2>
            <Field label="空间名称" help={`当前路径标识：${currentWs.slug}（仅创建时指定）`}>
              {(props) => (
                <TextInput {...props} value={wsNameEdit} onChange={(e) => setWsNameEdit(e.target.value)} />
              )}
            </Field>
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
          </section>
        ) : null}

        <section className="dash-panel space-y-3 p-6">
          <h2 className="text-base font-semibold text-[var(--fg)]">新建团队空间</h2>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="团队名称">
              {(props) => (
                <TextInput {...props} value={newTeamName} onChange={(e) => setNewTeamName(e.target.value)} placeholder="例如：市场增长团队" />
              )}
            </Field>
            <Field label="空间路径标识">
              {(props) => (
                <TextInput {...props} value={newTeamSlug} onChange={(e) => setNewTeamSlug(e.target.value)} placeholder="例如：growth-team" />
              )}
            </Field>
          </div>
          <Button
            variant="secondary"
            size="sm"
            onClick={() =>
              void runWithStepUp(async () => {
                const ws = await createWorkspace(newTeamName.trim(), newTeamSlug.trim());
                await refreshAuth();
                await navigate({ to: "/w/$slug/resources", params: { slug: ws.slug } });
              })
            }
          >
            创建团队空间
          </Button>
        </section>

        {currentWs.role === "owner" ? (
          <>
            {(membersQuery.data ?? []).length <= 1 ? (
              <section className="dash-panel space-y-3 p-6">
                <h2 className="text-base font-semibold text-[var(--fg)]">个人空间转为团队</h2>
                <p className="text-xs text-[var(--muted)]">保留原空间 ID 与全部资源，并为您另建空个人空间。</p>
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
              </section>
            ) : null}

            {(membersQuery.data ?? []).filter((m) => m.role !== "owner").length > 0 ? (
            <section className="dash-panel space-y-3 p-6">
              <h2 className="text-base font-semibold text-[var(--fg)]">双步移交所有权</h2>
              <p className="text-xs text-[var(--muted)]">
                移交需经对方接受确认后生效；移交完成后旧所有者签发的 API 密钥将自动撤销。
              </p>
              <Field label="接收方成员">
                {(props) => {
                  const candidates = (membersQuery.data ?? []).filter((m) => m.role !== "owner");
                  return (
                    <Select
                      {...props}
                      value={transferUserId}
                      onChange={(e) => setTransferUserId(e.target.value)}
                    >
                      <option value="">请选择空间成员…</option>
                      {candidates.map((m) => (
                        <option key={m.user_id} value={m.user_id}>
                          {m.name || m.user_id}（{formatRoleLabel(m.role)}）
                        </option>
                      ))}
                    </Select>
                  );
                }}
              </Field>
              <Button
                variant="secondary"
                size="sm"
                onClick={() =>
                  void runWithStepUp(async () => {
                    await transferOwnership(wid, transferUserId.trim());
                    setTransferUserId("");
                    setMsg({ tone: "ok", text: "已发送所有权移交确认邮件。" });
                  })
                }
              >
                发起移交
              </Button>
            </section>
            ) : null}
          </>
        ) : null}

        <details className="dash-panel p-6">
          <summary className="cursor-pointer select-none text-sm font-semibold text-[var(--fg)]">
            接受所有权移交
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

        {currentWs.role === "owner" && (currentWs.tier !== "free" || (membersQuery.data ?? []).length > 1) ? (
          <section className="dash-panel space-y-3 border-[var(--tone-red-border)] p-6">
            <h2 className="text-base font-semibold text-[var(--tone-red-fg)]">危险操作：关闭团队空间</h2>
            <p className="text-xs text-[var(--muted)]">
              关闭前请先确认关联域名、计费订阅与文件影响。请输入空间标识 <code>{currentWs.slug}</code> 以确认。
            </p>
            <TextInput
              aria-label="确认关闭空间标识"
              placeholder={currentWs.slug}
              value={confirmText}
              onChange={(e) => setConfirmText(e.target.value)}
            />
            <Button
              variant="danger-ghost"
              size="sm"
              disabled={confirmText.trim() !== currentWs.slug}
              onClick={() => setCloseOpen(true)}
            >
              关闭此空间
            </Button>
          </section>
        ) : null}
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
