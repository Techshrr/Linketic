import { useMemo, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Alert,
  Button,
  ConfirmDialog,
  EmptyState,
  Field,
  PasswordInput,
  PasswordStrengthMeter,
  Select,
  StatusBadge,
  TableSkeleton,
  TextArea,
  TextInput,
  evaluatePasswordStrength,
  useFeedback,
  writeClipboard,
} from "@linketic/ui";
import { AdminShell } from "../components/AdminShell";
import { MetaNote } from "../components/MetaNote";
import { useStaffAuth, type StaffRole } from "../lib/staffAuth";
import { StaffApiError, staffFetch } from "../lib/staffClient";
import type { StaffRow } from "./StaffModulePage";

const ROLE_LABELS: Record<string, string> = {
  super_admin: "超级管理员",
  security: "安全岗",
  review: "审核岗",
  support: "客服岗",
  finance: "财务岗",
  ops: "运维岗",
};

const ROLE_OPTIONS: StaffRole[] = [
  "support",
  "review",
  "finance",
  "ops",
  "security",
  "super_admin",
];

type StaffActionType = "disable" | "enable" | "set_role" | "reset_password" | "delete";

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

export function StaffManagementPage() {
  const { staff: me, role } = useStaffAuth();
  const isSuperAdmin = role === "super_admin";

  const [selected, setSelected] = useState<StaffRow | null>(null);
  const [keyword, setKeyword] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [showCreateForm, setShowCreateForm] = useState(false);

  // 新建员工表单
  const [newEmail, setNewEmail] = useState("");
  const [newDisplayName, setNewDisplayName] = useState("");
  const [newRole, setNewRole] = useState<StaffRole>("support");
  const [newPassword, setNewPassword] = useState("");
  const [creating, setCreating] = useState(false);

  // 管理动作表单
  const [action, setAction] = useState<StaffActionType>("disable");
  const [targetRole, setTargetRole] = useState<StaffRole>("support");
  const [resetPassword, setResetPassword] = useState("");
  const [reason, setReason] = useState("");
  const [acting, setActing] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);

  const [feedback, setFeedback] = useFeedback<{
    tone: "ok" | "warn" | "danger";
    text: string;
  }>();

  const listQuery = useQuery({
    queryKey: ["staff", role ?? "anon", "staff-list"],
    queryFn: () =>
      staffFetch<{ items: StaffRow[]; next_cursor: string | null }>(
        "/api/v1/staff/staff",
      ),
    enabled: Boolean(me),
  });

  const generalPolicyQuery = useQuery({
    queryKey: ["staff", role ?? "anon", "settings-general-policy"],
    queryFn: () =>
      staffFetch<{ min_password_length?: number }>("/api/v1/staff/settings/general"),
    enabled: Boolean(me) && (isSuperAdmin || role === "security"),
    staleTime: 60_000,
    retry: false,
  });

  const minPasswordLength =
    typeof generalPolicyQuery.data?.min_password_length === "number" &&
    generalPolicyQuery.data.min_password_length >= 8
      ? generalPolicyQuery.data.min_password_length
      : 8;

  const items = listQuery.data?.items ?? [];
  const filteredItems = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (row) =>
        row.id.toLowerCase().includes(q) ||
        row.label.toLowerCase().includes(q) ||
        Object.values(row.facts ?? {}).some((v) => String(v).toLowerCase().includes(q)),
    );
  }, [items, keyword]);

  const handleCopyId = (id: string) => {
    void writeClipboard(id).then((ok) => {
      if (!ok) {
        setFeedback({ tone: "warn", text: "复制失败，请手动选中复制编号。" });
        return;
      }
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1500);
    });
  };

  const handleSelect = (row: StaffRow) => {
    setSelected(row);
    setFeedback(null);
    const curRole = row.facts?.role as StaffRole | undefined;
    if (curRole && ROLE_OPTIONS.includes(curRole)) {
      setTargetRole(curRole);
    }
    setAction(row.state === "active" ? "disable" : "enable");
    setResetPassword("");
    setReason("");
  };

  const handleCreate = async (event: FormEvent) => {
    event.preventDefault();
    if (!newEmail.trim() || !newDisplayName.trim() || !newPassword) {
      setFeedback({ tone: "warn", text: "请完整填写员工邮箱、显示名称与初始密码。" });
      return;
    }
    const pwEval = evaluatePasswordStrength(newPassword, minPasswordLength, newEmail);
    if (!pwEval.valid) {
      setFeedback({ tone: "warn", text: pwEval.reason || "初始密码强度未达标。" });
      return;
    }
    setCreating(true);
    setFeedback(null);
    try {
      const created = await staffFetch<StaffRow>("/api/v1/staff/staff", {
        method: "POST",
        body: JSON.stringify({
          email: newEmail.trim(),
          display_name: newDisplayName.trim(),
          role: newRole,
          password: newPassword,
        }),
      });
      setNewEmail("");
      setNewDisplayName("");
      setNewPassword("");
      setShowCreateForm(false);
      await listQuery.refetch();
      setSelected(created);
      setFeedback({
        tone: "ok",
        text: `已创建员工账号「${created.label}」（${ROLE_LABELS[newRole] ?? newRole}）。`,
      });
    } catch (err) {
      setFeedback({
        tone: "danger",
        text: err instanceof Error ? err.message : "创建员工账号失败。",
      });
    } finally {
      setCreating(false);
    }
  };

  const executeAction = async () => {
    if (!selected) return;
    setActing(true);
    setFeedback(null);
    try {
      const payload: Record<string, unknown> = {
        action,
        reason: reason.trim(),
      };
      if (action === "set_role") {
        payload.role = targetRole;
      } else if (action === "reset_password") {
        payload.password = resetPassword;
      }
      await staffFetch(`/api/v1/staff/staff/${encodeURIComponent(selected.id)}/actions`, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      setReason("");
      setResetPassword("");
      setConfirmDeleteOpen(false);
      await listQuery.refetch();
      if (action === "delete") {
        setSelected(null);
        setFeedback({ tone: "ok", text: "员工账号已删除，历史审计记录已保留。" });
      } else {
        const fresh = await staffFetch<StaffRow>(
          `/api/v1/staff/staff/${encodeURIComponent(selected.id)}`,
        ).catch(() => null);
        if (fresh) setSelected(fresh);
        setFeedback({ tone: "ok", text: "员工账号已更新并记录审计。" });
      }
    } catch (err) {
      setConfirmDeleteOpen(false);
      setFeedback({
        tone: "danger",
        text: err instanceof Error ? err.message : "操作失败，请稍后重试。",
      });
    } finally {
      setActing(false);
    }
  };

  const handleAction = async (event: FormEvent) => {
    event.preventDefault();
    if (!selected) return;
    if (!reason.trim()) {
      setFeedback({ tone: "warn", text: "请填写操作事由。" });
      return;
    }
    if (action === "reset_password") {
      const pwEval = evaluatePasswordStrength(
        resetPassword,
        minPasswordLength,
        selected.facts?.email ?? selected.facts?.email_masked,
      );
      if (!pwEval.valid) {
        setFeedback({ tone: "warn", text: pwEval.reason || "新密码强度未达标。" });
        return;
      }
    }
    if (action === "delete") {
      setConfirmDeleteOpen(true);
      return;
    }
    await executeAction();
  };

  const isSelf = Boolean(selected && me && selected.id === me.id);

  return (
    <AdminShell
      title="员工管理"
      subtitle="管理员工账号与角色权限"
    >
      <div className="space-y-5">
        <MetaNote>
          禁止禁用、降权本人账号或停用最后一名启用中的超级管理员。
        </MetaNote>
        {feedback ? <Alert tone={feedback.tone}>{feedback.text}</Alert> : null}

        <div className="adm-toolbar">
          <div className="adm-filter-bar">
            <div className="adm-filter-group">
              <div className="w-full max-w-[280px]">
                <TextInput
                  type="search"
                  aria-label="筛选员工"
                  placeholder="按姓名、掩码邮箱或角色搜索…"
                  value={keyword}
                  onChange={(e) => setKeyword(e.target.value)}
                />
              </div>
            </div>
            <div className="adm-filter-actions">
              <Button size="sm" variant="secondary" onClick={() => void listQuery.refetch()}>
                刷新
              </Button>
              {isSuperAdmin ? (
                <Button
                  size="sm"
                  variant={showCreateForm ? "secondary" : "primary"}
                  onClick={() => {
                    setShowCreateForm((v) => !v);
                    setFeedback(null);
                  }}
                >
                  {showCreateForm ? "收起新建" : "新建员工账号"}
                </Button>
              ) : null}
            </div>
          </div>
        </div>

        {/* 超级管理员：新建员工账号 */}
        {isSuperAdmin && showCreateForm ? (
          <section className="adm-split-section border-b border-[var(--line)]" aria-label="新建员工账号">
            <div className="adm-split-aside">
              <h2 className="adm-split-title">新建员工账号</h2>
              <p className="adm-split-desc">
                创建后员工可使用邮箱与初始密码登录平台运营后台，操作全量记入审计日志。
              </p>
            </div>
            <form className="adm-split-body grid gap-4 sm:grid-cols-2" onSubmit={handleCreate} noValidate>
              <Field label="员工邮箱" required>
                {(props) => (
                  <TextInput
                    {...props}
                    type="email"
                    autoComplete="off"
                    placeholder="name@example.com"
                    value={newEmail}
                    onChange={(e) => setNewEmail(e.target.value)}
                  />
                )}
              </Field>
              <Field label="显示名称" required>
                {(props) => (
                  <TextInput
                    {...props}
                    placeholder="例如：林审核"
                    value={newDisplayName}
                    onChange={(e) => setNewDisplayName(e.target.value)}
                  />
                )}
              </Field>
              <Field label="分配角色" required>
                {(props) => (
                  <Select
                    {...props}
                    value={newRole}
                    onChange={(e) => setNewRole(e.target.value as StaffRole)}
                  >
                    {ROLE_OPTIONS.map((r) => (
                      <option key={r} value={r}>
                        {ROLE_LABELS[r]}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
              <div className="space-y-2">
                <Field label="初始密码" required>
                  {(props) => (
                    <PasswordInput
                      {...props}
                      autoComplete="new-password"
                      placeholder={`请输入 ${minPasswordLength} 位以上强密码`}
                      value={newPassword}
                      onChange={(e) => setNewPassword(e.target.value)}
                    />
                  )}
                </Field>
                <PasswordStrengthMeter
                  password={newPassword}
                  minLength={minPasswordLength}
                  emailHint={newEmail}
                />
              </div>
              <div className="flex items-center justify-end gap-2 sm:col-span-2">
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => setShowCreateForm(false)}
                >
                  取消
                </Button>
                <Button
                  size="sm"
                  type="submit"
                  variant="primary"
                  pending={creating}
                  loadingLabel="创建中…"
                >
                  确认创建
                </Button>
              </div>
            </form>
          </section>
        ) : null}

        <div
          className={
            !listQuery.isError && filteredItems.length > 0
              ? "grid items-start gap-6 xl:grid-cols-[minmax(0,1.7fr)_minmax(320px,1fr)]"
              : ""
          }
        >
          <section className="adm-ledger self-start">
            <div className="flex items-center justify-between border-b border-[var(--line)] px-4 py-3">
              <h2 className="text-sm font-semibold text-[var(--fg)]">
                员工列表{filteredItems.length > 0 ? `（共 ${filteredItems.length} 人）` : ""}
              </h2>
            </div>

            {listQuery.isError ? (
              <div className="p-8">
                <EmptyState
                  kind={
                    listQuery.error instanceof StaffApiError && listQuery.error.status === 403
                      ? "forbidden"
                      : "error"
                  }
                  title={
                    listQuery.error instanceof StaffApiError && listQuery.error.status === 403
                      ? "当前员工角色无权访问此模块"
                      : "加载员工列表失败"
                  }
                  description={
                    listQuery.error instanceof Error ? listQuery.error.message : "请重试。"
                  }
                />
              </div>
            ) : listQuery.isLoading ? (
              <div className="p-4" role="status" aria-label="正在加载员工列表">
                <span className="sr-only">正在加载…</span>
                <TableSkeleton rows={5} cols={4} />
              </div>
            ) : filteredItems.length === 0 ? (
              <div className="p-8">
                <EmptyState
                  kind={keyword ? "no-match" : "empty"}
                  title={keyword ? "未找到匹配员工" : "当前无员工记录"}
                  description={keyword ? "请尝试调整搜索关键词。" : "超级管理员可在右上方新建员工账号。"}
                />
              </div>
            ) : (
              <div className="adm-table-wrap">
                <table className="lk-table adm-table w-full border-collapse text-sm">
                  <thead>
                    <tr className="text-left text-xs text-[var(--muted)]">
                      <th className="whitespace-nowrap px-3.5 py-2.5 font-semibold">名称 / ID</th>
                      <th className="whitespace-nowrap px-3 py-2.5 font-semibold">状态</th>
                      <th className="whitespace-nowrap px-3 py-2.5 font-semibold">角色 / 邮箱</th>
                      <th className="whitespace-nowrap px-3.5 py-2.5 font-semibold">更新时间</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--line)]">
                    {filteredItems.map((row) => {
                      const active = selected?.id === row.id;
                      const isRowSelf = Boolean(me && row.id === me.id);
                      const rowRole = row.facts?.role ?? "";
                      return (
                        <tr
                          key={row.id}
                          onClick={() => handleSelect(row)}
                          aria-selected={active}
                          data-selected={active ? "true" : undefined}
                          className={`cursor-pointer ${active ? "adm-row-selected" : "adm-row-hover"}`}
                        >
                          <td className="max-w-[190px] px-3.5 py-3">
                            <div className="truncate font-medium text-[var(--fg)]">
                              {row.label}
                              {isRowSelf ? (
                                <span className="ml-1.5 text-xs font-normal text-[var(--muted)]">
                                  （当前）
                                </span>
                              ) : null}
                            </div>
                            <div className="mt-0.5 flex items-center gap-1.5">
                              <span
                                className="lk-mono max-w-[112px] truncate text-xs text-[var(--muted)]"
                                title={row.id}
                              >
                                {row.id}
                              </span>
                              <button
                                type="button"
                                className="shrink-0 whitespace-nowrap rounded px-1 py-0.5 text-xs text-[var(--muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--fg)]"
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
                          <td className="whitespace-nowrap px-3 py-3">
                            <StatusBadge
                              tone={row.state === "active" ? "ok" : "neutral"}
                              label={row.state === "active" ? "正常" : "已禁用"}
                            />
                          </td>
                          <td className="max-w-[180px] truncate px-3 py-3 text-xs text-[var(--muted)]">
                            {ROLE_LABELS[rowRole] ?? rowRole}
                            {row.facts?.email_masked ? ` · ${row.facts.email_masked}` : ""}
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
            )}
          </section>

          {!listQuery.isError && filteredItems.length > 0 ? (
            <aside className="adm-detail-pane adm-detail-sticky self-start">
              <div className="border-b border-[var(--line)] pb-3">
                <h2 className="truncate text-sm font-semibold text-[var(--fg)]">
                  {selected ? `账号操作：${selected.label}` : "账号详情与受控操作"}
                </h2>
              </div>

              {!selected ? (
                <p className="py-2 text-xs leading-relaxed text-[var(--muted)]">
                  点击左侧任意员工行可查看摘要并执行启停
                  {isSuperAdmin ? "、调整角色或重置密码。" : "操作。"}
                </p>
              ) : (
                <div className="space-y-5">
                  <dl className="adm-kv-list text-xs">
                    <div className="adm-kv-row text-xs">
                      <dt className="text-[var(--muted)]">当前角色</dt>
                      <dd className="font-medium text-[var(--fg)]">
                        {ROLE_LABELS[selected.facts?.role ?? ""] ?? selected.facts?.role ?? "—"}
                      </dd>
                    </div>
                    <div className="adm-kv-row text-xs">
                      <dt className="text-[var(--muted)]">掩码邮箱</dt>
                      <dd className="lk-mono text-[var(--fg)]">
                        {selected.facts?.email_masked ?? "—"}
                      </dd>
                    </div>
                    <div className="adm-kv-row text-xs">
                      <dt className="text-[var(--muted)]">状态</dt>
                      <dd className="font-medium text-[var(--fg)]">
                        {selected.state === "active" ? "正常" : "已禁用"}
                      </dd>
                    </div>
                  </dl>

                  {isSelf ? (
                    <Alert tone="warn">
                      当前选中为您的本人账号。出于安全约束，不允许停用或修改自己的权限。
                    </Alert>
                  ) : (
                    <form className="space-y-3" onSubmit={handleAction}>
                      <Field label="执行动作" required>
                        {(props) => (
                          <Select
                            {...props}
                            value={action}
                            onChange={(e) => setAction(e.target.value as StaffActionType)}
                          >
                            <option value="disable">禁用账号</option>
                            <option value="enable">启用账号</option>
                            {isSuperAdmin ? (
                              <>
                                <option value="set_role">调整角色</option>
                                <option value="reset_password">重置密码</option>
                                <option value="delete">删除员工账号</option>
                              </>
                            ) : null}
                          </Select>
                        )}
                      </Field>

                      {action === "set_role" && isSuperAdmin ? (
                        <Field label="目标角色" required>
                          {(props) => (
                            <Select
                              {...props}
                              value={targetRole}
                              onChange={(e) => setTargetRole(e.target.value as StaffRole)}
                            >
                              {ROLE_OPTIONS.map((r) => (
                                <option key={r} value={r}>
                                  {ROLE_LABELS[r]}
                                </option>
                              ))}
                            </Select>
                          )}
                        </Field>
                      ) : null}

                      {action === "reset_password" && isSuperAdmin ? (
                        <div className="space-y-2">
                          <Field label="新密码" help="重置后将立即吊销该员工已有会话" required>
                            {(props) => (
                              <PasswordInput
                                {...props}
                                autoComplete="new-password"
                                value={resetPassword}
                                onChange={(e) => setResetPassword(e.target.value)}
                                placeholder={`请输入 ${minPasswordLength} 位以上强密码`}
                              />
                            )}
                          </Field>
                          <PasswordStrengthMeter
                            password={resetPassword}
                            minLength={minPasswordLength}
                            emailHint={selected.facts?.email ?? selected.facts?.email_masked}
                          />
                        </div>
                      ) : null}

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

                      <Button
                        type="submit"
                        variant={action === "disable" || action === "delete" ? "danger" : "primary"}
                        fullWidth
                        pending={acting}
                        loadingLabel="提交中…"
                      >
                        {action === "delete" ? "删除员工账号" : "提交受控操作"}
                      </Button>
                    </form>
                  )}
                </div>
              )}
            </aside>
          ) : null}
        </div>
      </div>

      <ConfirmDialog
        open={confirmDeleteOpen}
        onOpenChange={(open) => {
          if (!open && !acting) setConfirmDeleteOpen(false);
        }}
        title="确认删除员工账号"
        targetName={selected?.label}
        description="将删除该员工账号，其历史审计记录仍会保留；禁止删除本人或最后一名启用中的超级管理员。"
        reversible={false}
        confirmLabel="确认删除"
        tone="danger"
        pending={acting}
        onConfirm={() => void executeAction()}
      />
    </AdminShell>
  );
}
