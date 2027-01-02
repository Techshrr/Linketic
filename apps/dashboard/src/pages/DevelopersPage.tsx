import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";
import {
  Alert,
  Button,
  CodeBlock,
  ConfirmDialog,
  CopyField,
  EmptyState,
  Field,
  ListSkeleton,
  Select,
  StatusBadge,
  TextInput,
  useFeedback,
} from "@linketic/ui";
import { DashboardShell } from "../components/DashboardShell";
import { StepUpDialog } from "../components/StepUpDialog";
import { ApiError, formatApiError } from "../lib/api";
import {
  issueApiKey,
  issueHook,
  listApiKeys,
  listHooks,
  revokeApiKey,
  revokeHook,
  type ApiKeyItem,
  type HookItem,
} from "../lib/apiM6";
import { useAuth } from "../lib/auth";
import { buildScopePrefix, useScope } from "../lib/scope";
import { formatDateTime } from "../lib/resourceStatus";
import {
  flattenPagesById,
  formatHookDeliverySummary,
  formatLoadedCountLabel,
  getGlobalDeliveryBannerMeta,
  getGlobalDeliveryEnabled,
  getHookEndpointStatusMeta,
} from "../lib/utmAndHooks";

const SCOPE_OPTIONS = [
  { key: "resources.read", name: "读取资源", desc: "查看短链、文件与文本资源列表及详情" },
  { key: "resources.write", name: "管理资源", desc: "创建、编辑、暂停或删除分发资源" },
  { key: "files.read", name: "读取文件", desc: "查询已上传文件对象及安全扫描状态" },
  { key: "files.write", name: "上传文件", desc: "初始化并完成分片文件上传任务" },
  { key: "domains.read", name: "查看域名", desc: "查看已绑定域名与证书验证状态" },
  { key: "analytics.read", name: "查看统计", desc: "读取工作空间访问统计摘要数据" },
  { key: "jobs.read", name: "查询异步任务", desc: "查询批量操作与报表导出任务进度" },
];

const SCOPE_NAME_MAP: Record<string, string> = Object.fromEntries(
  SCOPE_OPTIONS.map((opt) => [opt.key, opt.name]),
);

const WEBHOOK_EVENT_OPTIONS = [
  { key: "resource.created", name: "资源创建", desc: "新建短链、文件、文本或个人主页时触发" },
  { key: "resource.updated", name: "资源更新", desc: "修改目标网址、访问策略或发布新版本时触发" },
  { key: "resource.deleted", name: "资源删除", desc: "资源移入回收站或清理时触发" },
  { key: "domain.verified", name: "域名验证通过", desc: "自定义域名 DNS 所有权校验通过时触发" },
  { key: "domain.active", name: "域名生效", desc: "自定义域名证书签发完成并启用分发时触发" },
  { key: "file.scanned", name: "文件扫描通过", desc: "上传文件安全扫描洁净可分享时触发" },
  { key: "file.rejected", name: "文件扫描拦截", desc: "上传文件命中安全策略被拒绝时触发" },
];

const WEBHOOK_EVENT_NAME_MAP: Record<string, string> = Object.fromEntries(
  WEBHOOK_EVENT_OPTIONS.map((opt) => [opt.key, opt.name]),
);

function formatScopeName(key: string): string {
  return SCOPE_NAME_MAP[key] ?? key;
}

function formatWebhookEventName(key: string): string {
  return WEBHOOK_EVENT_NAME_MAP[key] ?? key;
}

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
  const [hookUrl, setHookUrl] = useState("");
  const [hookEvents, setHookEvents] = useState<string[]>(["resource.created"]);
  const [hookSubmitting, setHookSubmitting] = useState(false);
  const [issuedHookSecret, setIssuedHookSecret] = useState<string | null>(null);
  const [revokeHookTarget, setRevokeHookTarget] = useState<HookItem | null>(null);
  const [msg, setMsg] = useFeedback<{ tone: "ok" | "warn" | "danger"; text: string }>();
  const [stepUpOpen, setStepUpOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<(() => Promise<void>) | null>(null);

  useEffect(() => {
    setWorkspaceScope({ workspaceId: wid ?? null, workspaceSlug: slug });
  }, [wid, slug, setWorkspaceScope]);

  // 切空间立即清空明文密钥、待撤目标与核验状态，杜绝跨空间泄漏
  useEffect(() => {
    setLabel("");
    setSelectedScopes(["resources.read"]);
    setTtlDays("90");
    setIssuedSecret(null);
    setRevokeTarget(null);
    setHookUrl("");
    setHookEvents(["resource.created"]);
    setIssuedHookSecret(null);
    setRevokeHookTarget(null);
    setStepUpOpen(false);
    setPendingAction(null);
    setMsg(null);
  }, [wid, setMsg]);

  const isOwner = currentWs?.role === "owner";

  const keysQuery = useQuery({
    queryKey: [...basePrefix, "api-keys"],
    queryFn: ({ signal }) => listApiKeys(wid as string, signal),
    enabled: Boolean(user && wid && isOwner),
  });

  const hooksQuery = useInfiniteQuery({
    queryKey: [...basePrefix, "hooks"],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      listHooks(wid as string, { cursor: pageParam, limit: 50 }, signal),
    getNextPageParam: (lastPage) => lastPage.next_cursor ?? undefined,
    enabled: Boolean(user && wid && isOwner),
  });

  const keys = keysQuery.data ?? [];
  const hooks = useMemo(
    () => flattenPagesById(hooksQuery.data?.pages),
    [hooksQuery.data?.pages],
  );
  const deliveryEnabled = useMemo(
    () => getGlobalDeliveryEnabled(hooksQuery.data?.pages),
    [hooksQuery.data?.pages],
  );
  const deliveryBanner = getGlobalDeliveryBannerMeta(deliveryEnabled);
  const hooksCountLabel = formatLoadedCountLabel(
    hooks.length,
    "个",
    Boolean(hooksQuery.hasNextPage),
  );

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
        <div className="py-2">
          <ListSkeleton rows={4} showAvatar={false} />
        </div>
      </DashboardShell>
    );
  }
  if (!user || !currentWs || !wid) {
    return (
      <DashboardShell title="开发者 API">
        <div className="py-12">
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

  const toggleHookEvent = (key: string) => {
    setHookEvents((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key],
    );
  };

  const handleIssueHook = async (e: FormEvent) => {
    e.preventDefault();
    const trimmedUrl = hookUrl.trim();
    if (!/^https:\/\/[^\s]+$/i.test(trimmedUrl)) {
      setMsg({ tone: "warn", text: "出站回调地址必须是有效的 HTTPS URL（以 https:// 开头）。" });
      return;
    }
    try {
      const parsed = new URL(trimmedUrl);
      if (parsed.protocol !== "https:" || !parsed.hostname) {
        setMsg({ tone: "warn", text: "请输入合法的 HTTPS 回调地址。" });
        return;
      }
    } catch {
      setMsg({ tone: "warn", text: "请输入合法的 HTTPS 回调地址。" });
      return;
    }
    if (hookEvents.length === 0) {
      setMsg({ tone: "warn", text: "请至少选择一个订阅事件。" });
      return;
    }
    await runWithStepUp(async () => {
      setHookSubmitting(true);
      try {
        const issued = await issueHook(wid, {
          url: trimmedUrl,
          events: hookEvents,
        });
        setIssuedHookSecret(issued.secret);
        setHookUrl("");
        setHookEvents(["resource.created"]);
        await hooksQuery.refetch();
        setMsg({ tone: "ok", text: "出站通知回调已创建，请立即复制签名密钥。" });
      } finally {
        setHookSubmitting(false);
      }
    });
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
    await runWithStepUp(async () => {
      setSubmitting(true);
      try {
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
        setMsg({ tone: "ok", text: "API 密钥已生成，请立即复制保存。" });
      } finally {
        setSubmitting(false);
      }
    });
  };

  const sampleCurl = `curl -sS "https://<您的服务域名>/api/v1/workspaces/${wid}/resources?limit=20" \\\n  -H "Authorization: Bearer <您的 API 密钥>" \\\n  -H "Accept: application/json"`;
  const sampleResponseJson = JSON.stringify(
    {
      items: [
        {
          id: "01960000-0000-7000-8000-000000000001",
          workspace_id: wid,
          resource_type: "url",
          title: "秋季发布会短链",
          domain_id: "01960000-0000-7000-8000-000000000002",
          slug: "launch-2026",
          short_url: "https://go.example.com/launch-2026",
          status: "active",
          review: "approved",
          version: 1,
          has_password: false,
          created_at: "2026-10-01T08:00:00Z",
        },
      ],
      next_cursor: null,
    },
    null,
    2,
  );

  return (
    <DashboardShell
      title="开发者 API 与密钥"
      subtitle={`${currentWs.name} · 管理开放接口访问密钥`}
    >
      <div className="space-y-4">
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

        {issuedHookSecret ? (
          <Alert tone="warn" title="请立即复制您的 Webhook 签名密钥（仅本次显示）">
            <div className="mt-2 space-y-3">
              <CopyField
                label="出站回调 HMAC 签名密钥"
                value={issuedHookSecret}
                copyLabel="复制签名密钥"
              />
              <p className="text-xs">
                服务端仅加密保存该签名密钥，关闭此提醒后无法再次查看明文；如遗失请停用并重新配置回调。
              </p>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setIssuedHookSecret(null)}
              >
                我已安全保存，清除明文显示
              </Button>
            </div>
          </Alert>
        ) : null}

        <div className="dash-split-stack">
          {!isOwner ? (
            <section className="dash-split-section">
              <div className="dash-split-aside">
                <h2 className="dash-split-title">API 访问密钥</h2>
                <p className="dash-split-desc">
                  签发与撤销空间 API 密钥属于高敏感权限操作，仅向空间所有者开放。
                </p>
              </div>
              <div className="dash-split-body">
                <div className="py-4">
                  <EmptyState
                    kind="forbidden"
                    title="仅空间所有者可管理 API 密钥"
                    description="当前角色不具备查看、签发或撤销 API 密钥的权限。如需调用开放 API，请联系空间所有者。"
                  />
                </div>
              </div>
            </section>
          ) : (
            <>
              <section className="dash-split-section">
                <div className="dash-split-aside">
                  <h2 className="dash-split-title">生成新 API 密钥</h2>
                  <p className="dash-split-desc">
                    遵循最小权限原则按需勾选授权范围，签发后明文仅展示一次。
                  </p>
                </div>
                <div className="dash-split-body">
                  <form className="space-y-5" onSubmit={handleIssue}>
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

                    <fieldset className="m-0 space-y-2 border-0 p-0">
                      <legend className="mb-1 block text-xs font-medium text-[var(--fg)]">
                        授权权限范围（已选 {selectedScopes.length} 项）
                      </legend>
                      <div className="dash-ledger divide-y divide-[var(--line)]">
                        {SCOPE_OPTIONS.map((opt) => {
                          const checked = selectedScopes.includes(opt.key);
                          return (
                            <label
                              key={opt.key}
                              className={`dash-list-row flex cursor-pointer items-start gap-3 px-2 py-2.5 transition-[background-color] duration-150 ${
                                checked ? "bg-[color-mix(in_srgb,var(--brand)_6%,transparent)]" : ""
                              }`}
                            >
                              <input
                                type="checkbox"
                                className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]"
                                checked={checked}
                                onChange={() => toggleScope(opt.key)}
                              />
                              <span className="min-w-0 flex-1">
                                <span className="block text-sm font-medium text-[var(--fg)]">{opt.name}</span>
                                <span className="mt-0.5 block text-xs leading-relaxed text-[var(--muted)]">
                                  {opt.desc}
                                </span>
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    </fieldset>

                    <div>
                      <Button type="submit" variant="primary" pending={submitting} loadingLabel="签发中…">
                        生成 API 密钥
                      </Button>
                    </div>
                  </form>
                </div>
              </section>

              <section className="dash-split-section">
                <div className="dash-split-aside">
                  <h2 className="dash-split-title">已签发密钥</h2>
                  <p className="dash-split-desc">
                    服务端仅存储密钥摘要，若怀疑泄露请立即撤销并重新签发。
                  </p>
                  <p className="lk-tabular text-xs text-[var(--muted)]">当前有效：{keys.length} 个</p>
                </div>
                <div className="dash-split-body">
                  {keysQuery.isError ? (
                    <div className="py-6">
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
                    <ListSkeleton rows={3} showAvatar={false} />
                  ) : keys.length === 0 ? (
                    <div className="dash-ledger py-8">
                      <EmptyState
                        kind="empty"
                        title="还没有签发 API 密钥"
                        description="签发密钥后，可通过开放 API 自动化管理资源与读取统计数据。"
                      />
                    </div>
                  ) : (
                    <ul className="dash-ledger divide-y divide-[var(--line)]">
                      {keys.map((k) => (
                        <li
                          key={k.id}
                          className="dash-list-row flex flex-wrap items-start justify-between gap-4 px-1 py-4"
                        >
                          <div className="min-w-0 flex-1 space-y-2">
                            <div className="flex flex-wrap items-baseline gap-2">
                              <span className="font-semibold text-sm text-[var(--fg)]">{k.label}</span>
                              <code className="lk-mono text-xs text-[var(--muted)]">{k.prefix}…</code>
                            </div>
                            <div className="flex flex-wrap gap-1.5">
                              {k.scopes.map((sc) => (
                                <span key={sc} title={sc}>
                                  <StatusBadge tone="neutral" dot={false} label={formatScopeName(sc)} />
                                </span>
                              ))}
                            </div>
                            <p className="lk-tabular text-xs text-[var(--muted)]">
                              最近使用：{k.last_used_at ? formatDateTime(k.last_used_at) : "尚未使用"} · 过期时间：
                              {formatDateTime(k.expires_at)}
                            </p>
                          </div>
                          <div className="shrink-0">
                            <Button
                              variant="danger-ghost"
                              size="sm"
                              onClick={() => setRevokeTarget(k)}
                            >
                              撤销
                            </Button>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </section>
              <section className="dash-split-section">
                <div className="dash-split-aside">
                  <h2 className="dash-split-title">出站通知回调（Webhook）</h2>
                  <p className="dash-split-desc">
                    仅支持公网 HTTPS 地址（禁止私网、回环与元数据地址）；投递请求附带签名密钥生成的校验头，停用后立即停止发送。
                  </p>
                  {!hooksQuery.isLoading && (!hooksQuery.isError || hooks.length > 0) ? (
                    <p className="lk-tabular text-xs text-[var(--muted)]">{hooksCountLabel}</p>
                  ) : null}
                </div>
                <div className="dash-split-body space-y-6">
                  {!hooksQuery.isLoading && (!hooksQuery.isError || hooks.length > 0) ? (
                    <Alert tone={deliveryBanner.tone} title={deliveryBanner.title}>
                      {deliveryBanner.description}
                    </Alert>
                  ) : null}

                  <form className="space-y-4" onSubmit={handleIssueHook} noValidate>
                    <Field label="HTTPS 回调地址" required help="例如：https://hooks.example.com/linketic">
                      {(props) => (
                        <TextInput
                          {...props}
                          type="url"
                          placeholder="https://hooks.example.com/linketic"
                          value={hookUrl}
                          onChange={(e) => setHookUrl(e.target.value)}
                        />
                      )}
                    </Field>

                    <fieldset className="m-0 space-y-2 border-0 p-0">
                      <legend className="mb-1 block text-xs font-medium text-[var(--fg)]">
                        订阅事件（已选 {hookEvents.length} 项）
                      </legend>
                      <div className="dash-ledger divide-y divide-[var(--line)]">
                        {WEBHOOK_EVENT_OPTIONS.map((opt) => {
                          const checked = hookEvents.includes(opt.key);
                          return (
                            <label
                              key={opt.key}
                              className={`dash-list-row flex cursor-pointer items-start gap-3 px-2 py-2.5 transition-[background-color] duration-150 ${
                                checked ? "bg-[color-mix(in_srgb,var(--brand)_6%,transparent)]" : ""
                              }`}
                            >
                              <input
                                type="checkbox"
                                className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]"
                                checked={checked}
                                onChange={() => toggleHookEvent(opt.key)}
                              />
                              <span className="min-w-0 flex-1">
                                <span className="flex flex-wrap items-center gap-2">
                                  <span className="text-sm font-medium text-[var(--fg)]">{opt.name}</span>
                                  <code className="lk-mono text-[11px] text-[var(--muted)]">{opt.key}</code>
                                </span>
                                <span className="mt-0.5 block text-xs leading-relaxed text-[var(--muted)]">
                                  {opt.desc}
                                </span>
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    </fieldset>

                    <div>
                      <Button type="submit" variant="primary" pending={hookSubmitting} loadingLabel="创建中…">
                        添加出站回调
                      </Button>
                    </div>
                  </form>

                  <div className="space-y-3 border-t border-[var(--line)] pt-5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="text-sm font-semibold text-[var(--fg)]">已加载的回调端点</h3>
                      {!hooksQuery.isLoading && (!hooksQuery.isError || hooks.length > 0) ? (
                        <span className="lk-tabular text-xs text-[var(--muted)]">{hooksCountLabel}</span>
                      ) : null}
                    </div>
                    {hooksQuery.isError && hooks.length === 0 ? (
                      <div className="py-4">
                        <EmptyState
                          kind="error"
                          title="加载回调列表失败"
                          description={formatApiError(hooksQuery.error)}
                          action={
                            <Button variant="secondary" size="sm" onClick={() => void hooksQuery.refetch()}>
                              重试
                            </Button>
                          }
                        />
                      </div>
                    ) : hooksQuery.isLoading ? (
                      <ListSkeleton rows={2} showAvatar={false} />
                    ) : hooks.length === 0 ? (
                      <div className="dash-ledger py-6 text-sm text-[var(--muted)]">
                        暂未配置出站通知回调端点。
                      </div>
                    ) : (
                      <div className="space-y-3">
                        <ul className="dash-ledger divide-y divide-[var(--line)]">
                          {hooks.map((h) => {
                            const statusMeta = getHookEndpointStatusMeta(h.active, deliveryEnabled);
                            const lastDeliveryMeta = formatHookDeliverySummary(
                              h.last_delivery,
                              formatWebhookEventName,
                              formatDateTime,
                            );
                            return (
                              <li
                                key={h.id}
                                className="dash-list-row flex flex-wrap items-start justify-between gap-4 px-1 py-4"
                              >
                                <div className="min-w-0 flex-1 space-y-2">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <code className="lk-mono break-all text-sm font-medium text-[var(--fg)]">
                                      {h.url}
                                    </code>
                                    <StatusBadge
                                      tone={statusMeta.tone}
                                      icon={statusMeta.icon}
                                      label={statusMeta.label}
                                    />
                                  </div>
                                  <div className="flex flex-wrap gap-1.5">
                                    {h.events.map((ev) => (
                                      <span key={ev} title={ev}>
                                        <StatusBadge tone="neutral" dot={false} label={formatWebhookEventName(ev)} />
                                      </span>
                                    ))}
                                  </div>
                                  <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--muted)]">
                                    <span>最近结果：</span>
                                    <StatusBadge
                                      tone={lastDeliveryMeta.tone}
                                      dot={Boolean(h.last_delivery)}
                                      label={lastDeliveryMeta.headline}
                                    />
                                    {lastDeliveryMeta.detail ? (
                                      <span className="lk-tabular">{lastDeliveryMeta.detail}</span>
                                    ) : null}
                                  </div>
                                </div>
                                <div className="shrink-0">
                                  {h.active ? (
                                    <Button
                                      variant="danger-ghost"
                                      size="sm"
                                      onClick={() => setRevokeHookTarget(h)}
                                    >
                                      停用
                                    </Button>
                                  ) : (
                                    <span className="text-xs text-[var(--muted)]">已停用</span>
                                  )}
                                </div>
                              </li>
                            );
                          })}
                        </ul>

                        {hooksQuery.isFetchNextPageError ? (
                          <Alert tone="danger">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span>加载更多回调失败：{formatApiError(hooksQuery.error)}</span>
                              <Button
                                type="button"
                                variant="secondary"
                                size="sm"
                                onClick={() => void hooksQuery.fetchNextPage()}
                              >
                                重试加载
                              </Button>
                            </div>
                          </Alert>
                        ) : null}

                        {hooksQuery.hasNextPage ? (
                          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--line)] pt-3">
                            <span className="lk-tabular text-xs text-[var(--muted)]">
                              {hooksCountLabel}，如需查看更早端点请继续加载。
                            </span>
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              pending={hooksQuery.isFetchingNextPage}
                              loadingLabel="加载中…"
                              onClick={() => void hooksQuery.fetchNextPage()}
                            >
                              加载更多回调
                            </Button>
                          </div>
                        ) : null}
                      </div>
                    )}
                  </div>
                </div>
              </section>
            </>
          )}

          <section className="dash-split-section">
            <div className="dash-split-aside">
              <h2 className="dash-split-title">调用示例</h2>
              <p className="dash-split-desc">
                在请求头中使用 Bearer Token 认证；超出当前套餐每分钟调用上限时将返回 429 限流状态与建议重试间隔。
              </p>
            </div>
            <div className="dash-split-body">
              <CodeBlock
                code={sampleCurl}
                language="curl"
                title="查询空间资源列表"
                badge="cURL"
              />
              <CodeBlock
                code={sampleResponseJson}
                language="json"
                title="响应结构示例"
                badge="JSON"
              />
              <p className="text-xs leading-relaxed text-[var(--muted)]">
                请勿将真实密钥提交至代码仓库或前端构建产物，建议通过服务端环境变量注入。
              </p>
            </div>
          </section>
        </div>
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
            setMsg({ tone: "ok", text: `已撤销密钥「${target.label}」。` });
          });
        }}
      />

      <ConfirmDialog
        open={revokeHookTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRevokeHookTarget(null);
        }}
        title="确认停用出站通知回调？"
        targetName={revokeHookTarget?.url}
        description="停用后平台将立即停止向该地址推送事件通知。"
        tone="danger"
        reversible={false}
        confirmLabel="确认停用"
        onConfirm={async () => {
          const target = revokeHookTarget;
          setRevokeHookTarget(null);
          if (!target) return;
          await runWithStepUp(async () => {
            await revokeHook(wid, target.id);
            await hooksQuery.refetch();
            setMsg({ tone: "ok", text: "已停用该出站通知回调。" });
          });
        }}
      />

      <StepUpDialog
        open={stepUpOpen}
        reason="签发/撤销 API 密钥或管理出站通知回调属于高敏感操作，请先确认本人身份。"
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
