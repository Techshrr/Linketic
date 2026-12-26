import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";
import {
  Alert,
  Button,
  ConfirmDialog,
  CopyField,
  EmptyState,
  Field,
  Select,
  Skeleton,
  StatusBadge,
  TableSkeleton,
  TextInput,
} from "@linketic/ui";
import { DashboardShell } from "../components/DashboardShell";
import { StepUpDialog } from "../components/StepUpDialog";
import { ApiError, formatApiError } from "../lib/api";
import {
  issueApiKey,
  listApiKeys,
  revokeApiKey,
  type ApiKeyItem,
} from "../lib/apiM6";
import { useAuth } from "../lib/auth";
import { buildScopePrefix, useScope } from "../lib/scope";
import { formatDateTime } from "../lib/resourceStatus";

const SCOPE_OPTIONS = [
  { key: "resources.read", label: "读取短链、文件与文本资源" },
  { key: "resources.write", label: "创建、编辑与暂停资源" },
  { key: "files.read", label: "查询文件与扫描状态" },
  { key: "files.write", label: "初始化与完成文件上传" },
  { key: "domains.read", label: "查询域名与验证状态" },
  { key: "analytics.read", label: "读取统计摘要数据" },
  { key: "jobs.read", label: "查询异步任务进度" },
];

export function DevelopersPage() {
  const { slug } = useParams({ from: "/w/$slug/developers" });
  const { user, workspaces, loading } = useAuth();
  const { scope, setWorkspaceScope } = useScope();
  const currentWs = useMemo(() => workspaces.find((w) => w.slug === slug) ?? null, [workspaces, slug]);
  const wid = currentWs?.id;
  const basePrefix = buildScopePrefix({ ...scope, workspaceId: wid ?? null });

  const [label, setLabel] = useState("");
  const [selectedScopes, setSelectedScopes] = useState<string[]>(["resources.read"]);
  const [ttlDays, setTtlDays] = useState("90");
  const [submitting, setSubmitting] = useState(false);
  const [issuedSecret, setIssuedSecret] = useState<string | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<ApiKeyItem | null>(null);
  const [msg, setMsg] = useState<{ tone: "ok" | "warn" | "danger"; text: string } | null>(null);
  const [stepUpOpen, setStepUpOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<(() => Promise<void>) | null>(null);

  useEffect(() => {
    setWorkspaceScope({ workspaceId: wid ?? null, workspaceSlug: slug });
  }, [wid, slug, setWorkspaceScope]);

  const isOwner = currentWs?.role === "owner";

  const keysQuery = useQuery({
    queryKey: [...basePrefix, "api-keys"],
    queryFn: ({ signal }) => listApiKeys(wid as string, signal),
    enabled: Boolean(user && wid && isOwner),
  });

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
      <DashboardShell title="开发者 API">
        <div className="dash-panel space-y-3 p-6">
          <Skeleton width="30%" height={20} />
          <Skeleton lines={4} height={16} />
        </div>
      </DashboardShell>
    );
  }
  if (!user || !currentWs || !wid) {
    return (
      <DashboardShell title="开发者 API">
        <div className="dash-panel p-8">
          <EmptyState kind="forbidden" title="无权访问开发者设置" />
        </div>
      </DashboardShell>
    );
  }

  const toggleScope = (key: string) => {
    setSelectedScopes((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key],
    );
  };

  const handleIssue = async (e: FormEvent) => {
    e.preventDefault();
    if (!label.trim()) {
      setMsg({ tone: "warn", text: "请填写密钥名称以便识别用途。" });
      return;
    }
    if (selectedScopes.length === 0) {
      setMsg({ tone: "warn", text: "请至少勾选一个权限范围（默认仅只读）。" });
      return;
    }
    setSubmitting(true);
    await runWithStepUp(async () => {
      const expiresAt = new Date(Date.now() + Number(ttlDays) * 86400 * 1000).toISOString();
      const issued = await issueApiKey(wid, {
        label: label.trim(),
        scopes: selectedScopes,
        expires_at: expiresAt,
      });
      setIssuedSecret(issued.secret);
      setLabel("");
      setSelectedScopes(["resources.read"]);
      await keysQuery.refetch();
      setMsg({ tone: "ok", text: "API 密钥已生成，请立即复制保存（关闭后将不再显示明文）。" });
    });
    setSubmitting(false);
  };

  const keys = keysQuery.data ?? [];

  return (
    <DashboardShell
      title="开发者 API 与密钥"
      subtitle={`${currentWs.name} · 密钥仅用于显式 scope 接口，禁止混用浏览器会话或管理后台`}
    >
      <div className="space-y-6">
        {msg ? <Alert tone={msg.tone}>{msg.text}</Alert> : null}

        {issuedSecret ? (
          <Alert tone="warn" title="请立即复制您的 API 密钥（仅本次显示）">
            <div className="mt-2 space-y-3">
              <CopyField
                label="新生成的密钥明文"
                value={issuedSecret}
                copyLabel="复制密钥"
              />
              <p className="text-xs">
                服务端仅保存 SHA-256 摘要，关闭此提醒后将无法再次查看明文；如遗失请撤销并重新签发。
              </p>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setIssuedSecret(null)}
              >
                我已安全保存，清除明文显示
              </Button>
            </div>
          </Alert>
        ) : null}

        {!isOwner ? (
          <Alert tone="info" title="仅空间所有者可管理 API 密钥">
            当前角色不具备查看、签发或撤销 API 密钥的权限。如需调用开放 API，请联系空间所有者。
          </Alert>
        ) : (
          <>
            <section className="dash-panel max-w-4xl space-y-4 p-6">
              <h2 className="text-base font-semibold text-[var(--fg)]">生成新 API 密钥</h2>
              <form className="space-y-4" onSubmit={handleIssue}>
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="密钥名称" required>
                    {(props) => (
                      <TextInput
                        {...props}
                        placeholder="例如：CI 自动发布"
                        value={label}
                        onChange={(e) => setLabel(e.target.value)}
                      />
                    )}
                  </Field>
                  <Field label="有效期">
                    {(props) => (
                      <Select
                        {...props}
                        value={ttlDays}
                        onChange={(e) => setTtlDays(e.target.value)}
                      >
                        <option value="30">30 天</option>
                        <option value="90">90 天（推荐）</option>
                        <option value="180">180 天</option>
                        <option value="365">365 天</option>
                      </Select>
                    )}
                  </Field>
                </div>

                <fieldset className="space-y-2">
                  <legend className="text-xs font-medium text-[var(--fg)]">
                    最小权限范围（默认仅勾选只读）
                  </legend>
                  <div className="grid gap-2 sm:grid-cols-2">
                    {SCOPE_OPTIONS.map((opt) => (
                      <label
                        key={opt.key}
                        className="flex cursor-pointer items-start gap-2 rounded-[var(--radius-control)] border border-[var(--line)] p-2.5 text-xs"
                      >
                        <input
                          type="checkbox"
                          className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]"
                          checked={selectedScopes.includes(opt.key)}
                          onChange={() => toggleScope(opt.key)}
                        />
                        <span className="min-w-0 leading-snug">
                          <code className="block font-semibold text-[var(--fg)]">{opt.key}</code>
                          <span className="text-[var(--muted)]">{opt.label}</span>
                        </span>
                      </label>
                    ))}
                  </div>
                </fieldset>

                <Button type="submit" variant="primary" pending={submitting} loadingLabel="签发中…">
                  生成 API 密钥
                </Button>
              </form>
            </section>

            <section className="dash-panel overflow-hidden">
              <div className="border-b border-[var(--line)] px-5 py-3.5">
                <h2 className="text-base font-semibold text-[var(--fg)]">已签发密钥</h2>
              </div>
              {keysQuery.isError ? (
                <div className="p-8">
                  <EmptyState
                    kind="error"
                    title="加载 API 密钥失败"
                    description={formatApiError(keysQuery.error)}
                    action={
                      <Button variant="secondary" onClick={() => void keysQuery.refetch()}>
                        重试
                      </Button>
                    }
                  />
                </div>
              ) : keysQuery.isLoading ? (
                <div className="p-4">
                  <TableSkeleton rows={3} cols={4} />
                </div>
              ) : keys.length === 0 ? (
                <div className="p-8">
                  <EmptyState
                    kind="empty"
                    title="还没有签发 API 密钥"
                    description="签发密钥后，可通过开放 API 自动化管理资源与读取统计数据。"
                  />
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="dash-table">
                    <thead>
                      <tr>
                        <th>名称 / 前缀</th>
                        <th>权限范围</th>
                        <th>最近使用</th>
                        <th>过期时间</th>
                        <th className="text-right">操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {keys.map((k) => (
                        <tr key={k.id}>
                          <td>
                            <div className="font-medium text-[var(--fg)]">{k.label}</div>
                            <div className="lk-mono text-xs text-[var(--muted)]">{k.prefix}…</div>
                          </td>
                          <td>
                            <div className="flex flex-wrap gap-1">
                              {k.scopes.map((sc) => (
                                <StatusBadge key={sc} tone="neutral" icon="info" label={sc} />
                              ))}
                            </div>
                          </td>
                          <td className="lk-tabular text-xs text-[var(--muted)]">
                            {k.last_used_at ? formatDateTime(k.last_used_at) : "尚未使用"}
                          </td>
                          <td className="lk-tabular text-xs text-[var(--muted)]">
                            {formatDateTime(k.expires_at)}
                          </td>
                          <td className="text-right">
                            <Button
                              variant="danger"
                              size="sm"
                              onClick={() => setRevokeTarget(k)}
                            >
                              撤销
                            </Button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </>
        )}

        <section className="dash-panel space-y-3 p-6">
          <h2 className="text-base font-semibold text-[var(--fg)]">快速调用示例（占位凭证）</h2>
          <pre className="lk-mono overflow-x-auto rounded-[var(--radius-control)] bg-[var(--surface-subtle)] p-4 text-xs leading-relaxed text-[var(--fg)]">
{`curl -sS "https://<API_ORIGIN>/api/v1/workspaces/${wid}/resources?limit=20" \\
  -H "Authorization: Bearer <YOUR_API_KEY>" \\
  -H "Accept: application/json"`}
          </pre>
          <p className="text-xs text-[var(--muted)]">
            请勿将真实密钥提交至代码仓库或前端构建产物；触发空间共享每分钟限流时将返回 <code>429 rate_limited</code> 与 <code>Retry-After</code> 响应头。
          </p>
        </section>
      </div>

      <ConfirmDialog
        open={revokeTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRevokeTarget(null);
        }}
        title="确认撤销 API 密钥？"
        targetName={revokeTarget ? `${revokeTarget.label} (${revokeTarget.prefix}…)` : undefined}
        description="撤销后使用该密钥的请求将立即被服务端拒绝。"
        tone="danger"
        reversible={false}
        confirmLabel="确认撤销"
        onConfirm={async () => {
          const target = revokeTarget;
          setRevokeTarget(null);
          if (!target) return;
          await runWithStepUp(async () => {
            await revokeApiKey(wid, target.id);
            await keysQuery.refetch();
            setMsg({ tone: "ok", text: `已立即撤销密钥「${target.label}」。` });
          });
        }}
      />

      <StepUpDialog
        open={stepUpOpen}
        reason="签发或撤销 API 密钥属于高敏感操作，需近期身份验证。"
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
