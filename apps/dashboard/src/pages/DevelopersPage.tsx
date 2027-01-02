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
  X,
  useFeedback,
} from "@linketic/ui";
import { DashboardShell } from "../components/DashboardShell";
import { StepUpDialog } from "../components/StepUpDialog";
import { ApiError, createIdempotencyKey, formatApiError } from "../lib/api";
import {
  HOOK_DELIVERY_FILTER_OPTIONS,
  HOOK_ROTATE_GRACE_OPTIONS,
  formatHookErrorCode,
  formatReplayBlockedReason,
  getHookDeliveryStatusMeta,
  issueApiKey,
  issueHook,
  listApiKeys,
  listHookDeliveries,
  listHooks,
  replayHookDelivery,
  revokeApiKey,
  revokeHook,
  revokePreviousHookSecret,
  rotateHookSecret,
  type ApiKeyItem,
  type HookDeliveryDetailItem,
  type HookDeliveryFilterStatus,
  type HookDeliverySummary,
  type HookItem,
  type RotateHookSecretResult,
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

function renderLastDeliveryMeta(delivery: HookDeliverySummary | null | undefined) {
  if (delivery?.status === "dead_letter") {
    const timeIso = delivery.finished_at ?? delivery.created_at;
    const parts = [
      formatWebhookEventName(delivery.event),
      typeof delivery.http_status === "number" ? `HTTP ${delivery.http_status}` : null,
      `尝试 ${delivery.attempts} 次`,
      delivery.last_error_code ? formatHookErrorCode(delivery.last_error_code) : null,
      timeIso ? `进入死信于 ${formatDateTime(timeIso)}` : null,
    ].filter(Boolean);
    return {
      tone: "danger" as const,
      headline: "已进入死信（重试耗尽）",
      detail: parts.join(" · "),
    };
  }
  return formatHookDeliverySummary(
    delivery as Parameters<typeof formatHookDeliverySummary>[0],
    formatWebhookEventName,
    formatDateTime,
  );
}

function dedupeDeliveries(items: HookDeliveryDetailItem[]): HookDeliveryDetailItem[] {
  const seen = new Set<string>();
  const out: HookDeliveryDetailItem[] = [];
  for (const item of items) {
    if (seen.has(item.event_id)) continue;
    seen.add(item.event_id);
    out.push(item);
  }
  return out;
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
  const [rotatedHookSecret, setRotatedHookSecret] = useState<{
    url: string;
    result: RotateHookSecretResult;
  } | null>(null);
  const [revokeHookTarget, setRevokeHookTarget] = useState<HookItem | null>(null);
  const [rotateHookTarget, setRotateHookTarget] = useState<HookItem | null>(null);
  const [rotateGraceHours, setRotateGraceHours] = useState<number>(24);
  const [rotatingHook, setRotatingHook] = useState(false);
  const [revokePrevTarget, setRevokePrevTarget] = useState<HookItem | null>(null);
  const [deliveriesHook, setDeliveriesHook] = useState<HookItem | null>(null);
  const [deliveryFilter, setDeliveryFilter] = useState<HookDeliveryFilterStatus>("all");
  const [expandedEventId, setExpandedEventId] = useState<string | null>(null);
  const [replayTarget, setReplayTarget] = useState<HookDeliveryDetailItem | null>(null);
  const [replayReason, setReplayReason] = useState("");
  const [replayIdempotencyKey, setReplayIdempotencyKey] = useState<string>("");
  const [replaySubmitting, setReplaySubmitting] = useState(false);
  const [dialogMsg, setDialogMsg] = useState<{ tone: "ok" | "warn" | "danger"; text: string } | null>(null);
  const [msg, setMsg] = useFeedback<{ tone: "ok" | "warn" | "danger"; text: string }>();
  const [stepUpOpen, setStepUpOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<(() => Promise<void>) | null>(null);

  useEffect(() => {
    setWorkspaceScope({ workspaceId: wid ?? null, workspaceSlug: slug });
  }, [wid, slug, setWorkspaceScope]);

  // 切空间立即清空明文密钥、待撤目标、弹层与核验状态，杜绝跨空间泄漏
  useEffect(() => {
    setLabel("");
    setSelectedScopes(["resources.read"]);
    setTtlDays("90");
    setIssuedSecret(null);
    setRevokeTarget(null);
    setHookUrl("");
    setHookEvents(["resource.created"]);
    setIssuedHookSecret(null);
    setRotatedHookSecret(null);
    setRevokeHookTarget(null);
    setRotateHookTarget(null);
    setRotateGraceHours(24);
    setRotatingHook(false);
    setRevokePrevTarget(null);
    setDeliveriesHook(null);
    setDeliveryFilter("all");
    setExpandedEventId(null);
    setReplayTarget(null);
    setReplayReason("");
    setReplayIdempotencyKey("");
    setReplaySubmitting(false);
    setDialogMsg(null);
    setStepUpOpen(false);
    setPendingAction(null);
    setMsg(null);
  }, [wid, setMsg]);

  // Esc 关闭投递记录或密钥轮换弹窗
  useEffect(() => {
    if (!deliveriesHook && !rotateHookTarget) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (stepUpOpen || replaySubmitting || rotatingHook) return;
      if (rotateHookTarget) {
        setRotateHookTarget(null);
        return;
      }
      if (deliveriesHook) {
        setDeliveriesHook(null);
        setReplayTarget(null);
        setDialogMsg(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [deliveriesHook, rotateHookTarget, stepUpOpen, replaySubmitting, rotatingHook]);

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

  const deliveriesQuery = useInfiniteQuery({
    queryKey: [...basePrefix, "hook-deliveries", deliveriesHook?.id ?? "", deliveryFilter],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      listHookDeliveries(
        wid as string,
        deliveriesHook?.id as string,
        { status: deliveryFilter, cursor: pageParam, limit: 20 },
        signal,
      ),
    getNextPageParam: (lastPage) => lastPage.next_cursor ?? undefined,
    enabled: Boolean(user && wid && isOwner && deliveriesHook?.id),
  });

  const keys = keysQuery.data ?? [];
  const hooks = useMemo(
    () => flattenPagesById(hooksQuery.data?.pages),
    [hooksQuery.data?.pages],
  );
  const deliveryItems = useMemo(() => {
    const merged: HookDeliveryDetailItem[] = [];
    for (const page of deliveriesQuery.data?.pages ?? []) {
      if (Array.isArray(page?.items)) merged.push(...page.items);
    }
    return dedupeDeliveries(merged);
  }, [deliveriesQuery.data?.pages]);

  const latestDeliveryMeta = deliveriesQuery.data?.pages?.[0];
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

  const runWithStepUp = async (fn: () => Promise<void>, inDeliveriesDialog = false) => {
    if (inDeliveriesDialog) {
      setDialogMsg(null);
    } else {
      setMsg(null);
    }
    try {
      await fn();
    } catch (err) {
      if (err instanceof ApiError && err.status === 403 && err.code === "step_up_required") {
        setPendingAction(() => fn);
        setStepUpOpen(true);
        return;
      }
      const text = formatApiError(err);
      if (inDeliveriesDialog) {
        setDialogMsg({ tone: "danger", text });
      } else {
        setMsg({ tone: "danger", text });
      }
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
        setRotatedHookSecret(null);
        setHookUrl("");
        setHookEvents(["resource.created"]);
        await hooksQuery.refetch();
        setMsg({ tone: "ok", text: "出站通知回调已创建，请立即复制签名密钥。" });
      } finally {
        setHookSubmitting(false);
      }
    });
  };

  const handleConfirmRotateHook = async () => {
    const target = rotateHookTarget;
    if (!target) return;
    const grace = rotateGraceHours;
    await runWithStepUp(async () => {
      setRotatingHook(true);
      try {
        const result = await rotateHookSecret(wid, target.id, grace);
        setRotatedHookSecret({ url: target.url, result });
        setIssuedHookSecret(null);
        setRotateHookTarget(null);
        await hooksQuery.refetch();
        setMsg({
          tone: "ok",
          text:
            result.prev_secret_expires_at
              ? `已轮换为密钥 v${result.key_version}，双签过渡期至 ${formatDateTime(result.prev_secret_expires_at)}。`
              : `已轮换为密钥 v${result.key_version}，旧密钥已立即失效。`,
        });
      } finally {
        setRotatingHook(false);
      }
    });
  };

  const handleOpenReplay = (item: HookDeliveryDetailItem) => {
    setReplayTarget(item);
    setReplayReason("");
    setReplayIdempotencyKey(createIdempotencyKey());
    setDialogMsg(null);
  };

  const handleSubmitReplay = async (e: FormEvent) => {
    e.preventDefault();
    if (!deliveriesHook || !replayTarget || replaySubmitting) return;
    const target = replayTarget;
    const reason = replayReason.trim();
    const idemKey = replayIdempotencyKey || createIdempotencyKey();
    if (!replayIdempotencyKey) setReplayIdempotencyKey(idemKey);

    await runWithStepUp(async () => {
      setReplaySubmitting(true);
      try {
        const res = await replayHookDelivery(wid, deliveriesHook.id, target.event_id, reason, idemKey);
        setReplayTarget(null);
        setReplayReason("");
        setReplayIdempotencyKey("");
        await Promise.all([deliveriesQuery.refetch(), hooksQuery.refetch()]);
        setDialogMsg({
          tone: "ok",
          text: `已加入重放队列（新尝试 ID：${res.attempt_id}）。原事件 ID 保持不变以便接收端幂等去重。`,
        });
      } finally {
        setReplaySubmitting(false);
      }
    }, true);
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
                服务端仅加密保存该签名密钥，关闭此提醒后无法再次查看明文；如遗失请通过「轮换密钥」生成新密钥。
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

        {rotatedHookSecret ? (
          <Alert
            tone="warn"
            title={`请立即复制轮换后的新签名密钥（密钥 v${rotatedHookSecret.result.key_version}，仅本次显示）`}
          >
            <div className="mt-2 space-y-3">
              <p className="text-xs">
                目标端点：<code className="lk-mono break-all">{rotatedHookSecret.url}</code>
              </p>
              <CopyField
                label="新 HMAC 签名密钥"
                value={rotatedHookSecret.result.secret}
                copyLabel="复制新密钥"
              />
              <p className="text-xs">
                {rotatedHookSecret.result.prev_secret_expires_at
                  ? `过渡期内平台将同时附带新旧双签（t=<unix>,v1=<new>,v1=<old>），旧密钥将于 ${formatDateTime(rotatedHookSecret.result.prev_secret_expires_at)} 到期；全部接收实例切换完毕后可提前废止旧密钥。`
                  : "本次轮换未保留过渡期，旧密钥已立即失效，平台仅使用新密钥签名。"}
              </p>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setRotatedHookSecret(null)}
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
                    仅支持公网 HTTPS 地址（禁止私网、回环与元数据地址）；支持死信追溯、受控显式重放与双签平滑轮换。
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
                            const lastDeliveryMeta = renderLastDeliveryMeta(h.last_delivery);
                            const keyVersion = h.key_version && h.key_version >= 1 ? h.key_version : 1;
                            const hasPrev = Boolean(h.has_previous_secret && h.prev_secret_expires_at);
                            return (
                              <li
                                key={h.id}
                                className="dash-list-row flex flex-col gap-3 px-1 py-4"
                              >
                                <div className="flex flex-wrap items-start justify-between gap-3">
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
                                      <StatusBadge
                                        tone="neutral"
                                        dot={false}
                                        label={`密钥 v${keyVersion}`}
                                      />
                                      {hasPrev ? (
                                        <StatusBadge
                                          tone="warn"
                                          label="双签过渡中"
                                          reason={`旧密钥至 ${formatDateTime(h.prev_secret_expires_at as string)}`}
                                        />
                                      ) : null}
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
                                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                                    <Button
                                      variant="secondary"
                                      size="sm"
                                      onClick={() => {
                                        setDeliveriesHook(h);
                                        setDeliveryFilter("all");
                                        setExpandedEventId(null);
                                        setReplayTarget(null);
                                        setDialogMsg(null);
                                      }}
                                    >
                                      投递记录 / 死信
                                    </Button>
                                    {h.active ? (
                                      <>
                                        <Button
                                          variant="secondary"
                                          size="sm"
                                          onClick={() => {
                                            setRotateHookTarget(h);
                                            setRotateGraceHours(24);
                                          }}
                                        >
                                          轮换密钥
                                        </Button>
                                        {hasPrev ? (
                                          <Button
                                            variant="danger-ghost"
                                            size="sm"
                                            onClick={() => setRevokePrevTarget(h)}
                                          >
                                            立即废止旧密钥
                                          </Button>
                                        ) : null}
                                        <Button
                                          variant="danger-ghost"
                                          size="sm"
                                          onClick={() => setRevokeHookTarget(h)}
                                        >
                                          停用
                                        </Button>
                                      </>
                                    ) : (
                                      <span className="text-xs text-[var(--muted)]">已停用</span>
                                    )}
                                  </div>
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

      {/* 投递记录 / 死信与显式重放弹层 */}
      {deliveriesHook ? (
        <div
          className="lk-dialog-backdrop"
          role="presentation"
          onClick={() => {
            if (replaySubmitting) return;
            setDeliveriesHook(null);
            setReplayTarget(null);
            setDialogMsg(null);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="hook-deliveries-title"
            className="lk-dialog max-w-3xl max-h-[88vh] overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <h2 id="hook-deliveries-title" className="lk-dialog-title">
                  投递记录与死信
                </h2>
                <p className="mt-1 break-all text-xs text-[var(--muted)]">
                  <code className="lk-mono">{deliveriesHook.url}</code>
                </p>
              </div>
              <button
                type="button"
                className="lk-icon-btn shrink-0"
                disabled={replaySubmitting}
                aria-label="关闭投递记录弹窗"
                onClick={() => {
                  setDeliveriesHook(null);
                  setReplayTarget(null);
                  setDialogMsg(null);
                }}
              >
                <X size={20} strokeWidth={1.8} aria-hidden="true" />
              </button>
            </div>

            <div className="mt-4 space-y-4">
              {dialogMsg ? <Alert tone={dialogMsg.tone}>{dialogMsg.text}</Alert> : null}

              {latestDeliveryMeta && !latestDeliveryMeta.delivery_enabled ? (
                <Alert tone="warn" title="系统投递已关闭">
                  当前环境未启用出站 Webhook 投递，人工显式重放已禁用；重新开启后不会自动复活历史抑制记录。
                </Alert>
              ) : null}

              {latestDeliveryMeta && !latestDeliveryMeta.endpoint_active ? (
                <Alert tone="warn" title="端点已停用">
                  当前回调端点已停用，仅可追溯历史记录，无法执行显式重放。
                </Alert>
              ) : null}

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="按投递状态筛选">
                  {HOOK_DELIVERY_FILTER_OPTIONS.map((opt) => {
                    const active = deliveryFilter === opt.value;
                    return (
                      <Button
                        key={opt.value}
                        type="button"
                        size="sm"
                        variant={active ? "primary" : "secondary"}
                        role="tab"
                        aria-selected={active}
                        onClick={() => {
                          setDeliveryFilter(opt.value);
                          setReplayTarget(null);
                          setExpandedEventId(null);
                        }}
                      >
                        {opt.label}
                      </Button>
                    );
                  })}
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => void deliveriesQuery.refetch()}
                >
                  刷新
                </Button>
              </div>

              <p className="text-xs text-[var(--muted)]">
                仅保留最近 {latestDeliveryMeta?.retention_days ?? 7} 天内事件支持人工显式重放；重放将保留原事件 ID（X-Linketic-Delivery）并签发全新尝试 ID（X-Linketic-Attempt）。
              </p>

              {deliveriesQuery.isError ? (
                <EmptyState
                  kind="error"
                  title="加载投递记录失败"
                  description={formatApiError(deliveriesQuery.error)}
                  action={
                    <Button size="sm" variant="secondary" onClick={() => void deliveriesQuery.refetch()}>
                      重试
                    </Button>
                  }
                />
              ) : deliveriesQuery.isLoading ? (
                <ListSkeleton rows={3} showAvatar={false} />
              ) : deliveryItems.length === 0 ? (
                <div className="dash-ledger py-6 text-center text-sm text-[var(--muted)]">
                  当前筛选条件下暂无投递记录。
                </div>
              ) : (
                <ul className="dash-ledger divide-y divide-[var(--line)]">
                  {deliveryItems.map((item) => {
                    const stMeta = getHookDeliveryStatusMeta(item.status);
                    const isExpanded = expandedEventId === item.event_id;
                    const isReplayingThis = replayTarget?.event_id === item.event_id;
                    const errCode = item.suppressed_reason ?? item.last_error_code;
                    return (
                      <li key={item.event_id} className="space-y-2.5 py-4">
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <div className="min-w-0 flex-1 space-y-1.5">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-sm font-medium text-[var(--fg)]">
                                {formatWebhookEventName(item.event)}
                              </span>
                              <code className="lk-mono text-xs text-[var(--muted)]">{item.event}</code>
                              <StatusBadge tone={stMeta.tone} label={stMeta.label} />
                              {item.is_replay ? (
                                <StatusBadge tone="neutral" dot={false} label="人工重放" />
                              ) : null}
                            </div>

                            <p className="lk-tabular text-xs text-[var(--muted)]">
                              尝试 {item.attempts} 次
                              {typeof item.http_status === "number" ? ` · HTTP ${item.http_status}` : ""}
                              {` · 创建于 ${formatDateTime(item.created_at)}`}
                              {item.next_at ? ` · 下次重试 ${formatDateTime(item.next_at)}` : ""}
                              {item.dead_letter_at ? ` · 死信于 ${formatDateTime(item.dead_letter_at)}` : ""}
                              {!item.dead_letter_at && item.finished_at
                                ? ` · 结束于 ${formatDateTime(item.finished_at)}`
                                : ""}
                            </p>

                            {errCode ? (
                              <p className="text-xs text-[var(--muted)]">
                                脱敏原因：{formatHookErrorCode(errCode)}
                                <code className="lk-mono ml-1.5 text-[11px]">{errCode}</code>
                              </p>
                            ) : null}

                            <div className="grid gap-1 text-xs text-[var(--muted)] sm:grid-cols-2">
                              <span className="lk-mono break-all">
                                原事件 ID：{item.original_event_id}
                              </span>
                              <span className="lk-mono break-all">
                                最新尝试 ID：{item.last_attempt_id ?? "—"}
                              </span>
                            </div>
                          </div>

                          <div className="flex shrink-0 flex-col items-end gap-1.5">
                            <div className="flex flex-wrap items-center gap-2">
                              {item.attempt_history.length > 0 ? (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  onClick={() =>
                                    setExpandedEventId(isExpanded ? null : item.event_id)
                                  }
                                >
                                  {isExpanded
                                    ? "收起尝试明细"
                                    : `尝试明细（${item.attempt_history.length}）`}
                                </Button>
                              ) : null}
                              <Button
                                type="button"
                                size="sm"
                                variant="secondary"
                                disabled={!item.can_replay || replaySubmitting}
                                onClick={() => handleOpenReplay(item)}
                              >
                                显式重放
                              </Button>
                            </div>
                            {!item.can_replay && item.replay_blocked_reason ? (
                              <span className="max-w-[220px] text-right text-[11px] text-[var(--muted)]">
                                {formatReplayBlockedReason(item.replay_blocked_reason)}
                              </span>
                            ) : null}
                          </div>
                        </div>

                        {isReplayingThis ? (
                          <form
                            onSubmit={(e) => void handleSubmitReplay(e)}
                            className="space-y-3 rounded-lg border border-[var(--line)] bg-[var(--surface-subtle)] p-3"
                          >
                            <p className="text-xs font-medium text-[var(--fg)]">
                              确认显式重放事件 <code className="lk-mono">{item.original_event_id}</code>
                            </p>
                            <Field label="重放原因（可选，将记入审计日志）" help="最多 240 个字符，请勿填写敏感密钥或隐私内容。">
                              {(props) => (
                                <TextInput
                                  {...props}
                                  maxLength={240}
                                  placeholder="例如：接收端故障恢复后补发"
                                  value={replayReason}
                                  onChange={(e) => setReplayReason(e.target.value)}
                                />
                              )}
                            </Field>
                            <div className="flex flex-wrap justify-end gap-2">
                              <Button
                                type="button"
                                size="sm"
                                variant="secondary"
                                disabled={replaySubmitting}
                                onClick={() => {
                                  setReplayTarget(null);
                                  setReplayReason("");
                                  setReplayIdempotencyKey("");
                                }}
                              >
                                取消
                              </Button>
                              <Button
                                type="submit"
                                size="sm"
                                variant="primary"
                                pending={replaySubmitting}
                                loadingLabel="提交中…"
                              >
                                确认重放
                              </Button>
                            </div>
                          </form>
                        ) : null}

                        {isExpanded && item.attempt_history.length > 0 ? (
                          <div className="rounded-lg border border-[var(--line)] bg-[var(--surface-subtle)] p-3">
                            <ul className="divide-y divide-[var(--line)] text-xs">
                              {item.attempt_history.map((att) => (
                                <li
                                  key={att.attempt_id}
                                  className="flex flex-wrap items-center justify-between gap-2 py-2 first:pt-0 last:pb-0"
                                >
                                  <div className="min-w-0 space-y-0.5">
                                    <div className="flex flex-wrap items-center gap-2">
                                      <span className="lk-tabular font-medium text-[var(--fg)]">
                                        第 {att.attempt_no} 次
                                      </span>
                                      {att.is_replay ? (
                                        <StatusBadge tone="neutral" dot={false} label="人工重放" />
                                      ) : null}
                                      <span className="lk-tabular text-[var(--muted)]">
                                        {typeof att.http_status === "number"
                                          ? `HTTP ${att.http_status}`
                                          : "无 HTTP 响应"}
                                      </span>
                                      {att.error_code ? (
                                        <span className="text-[var(--muted)]">
                                          {formatHookErrorCode(att.error_code)}
                                        </span>
                                      ) : null}
                                    </div>
                                    <div className="lk-mono break-all text-[11px] text-[var(--muted)]">
                                      尝试 ID：{att.attempt_id}
                                    </div>
                                    {att.replay_reason ? (
                                      <div className="text-[11px] text-[var(--muted)]">
                                        重放原因：{att.replay_reason}
                                      </div>
                                    ) : null}
                                  </div>
                                  <span className="lk-tabular shrink-0 text-[var(--muted)]">
                                    {formatDateTime(att.attempted_at)}
                                  </span>
                                </li>
                              ))}
                            </ul>
                          </div>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              )}

              {deliveriesQuery.hasNextPage ? (
                <div className="flex justify-center border-t border-[var(--line)] pt-3">
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    pending={deliveriesQuery.isFetchingNextPage}
                    loadingLabel="加载中…"
                    onClick={() => void deliveriesQuery.fetchNextPage()}
                  >
                    加载更多记录
                  </Button>
                </div>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}

      {/* 密钥轮换过渡期设置弹层 */}
      {rotateHookTarget ? (
        <div
          className="lk-dialog-backdrop"
          role="presentation"
          onClick={() => {
            if (!rotatingHook) setRotateHookTarget(null);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="hook-rotate-title"
            className="lk-dialog max-w-md"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h2 id="hook-rotate-title" className="lk-dialog-title">
                  轮换 Webhook 签名密钥
                </h2>
                <p className="mt-1 break-all text-xs text-[var(--muted)]">
                  <code className="lk-mono">{rotateHookTarget.url}</code>
                </p>
              </div>
              <button
                type="button"
                className="lk-icon-btn shrink-0"
                disabled={rotatingHook}
                aria-label="关闭密钥轮换弹窗"
                onClick={() => setRotateHookTarget(null)}
              >
                <X size={20} strokeWidth={1.8} aria-hidden="true" />
              </button>
            </div>

            <div className="mt-4 space-y-4">
              <p className="text-sm leading-relaxed text-[var(--muted)]">
                轮换将生成全新签名密钥（仅展示一次）。选择大于 0 小时的过渡期后，平台会在此期间同时输出新旧双签，便于接收端无停机切换。
              </p>

              <Field label="双签过渡期" help="选 0 小时将立即切换且旧密钥即刻失效。">
                {(props) => (
                  <Select
                    {...props}
                    value={String(rotateGraceHours)}
                    onChange={(e) => setRotateGraceHours(Number(e.target.value))}
                  >
                    {HOOK_ROTATE_GRACE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={String(opt.value)}>
                        {opt.label}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>

              <div className="flex justify-end gap-2 pt-1">
                <Button
                  type="button"
                  variant="secondary"
                  disabled={rotatingHook}
                  onClick={() => setRotateHookTarget(null)}
                >
                  取消
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  pending={rotatingHook}
                  loadingLabel="轮换中…"
                  onClick={() => void handleConfirmRotateHook()}
                >
                  确认轮换
                </Button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      <ConfirmDialog
        open={revokePrevTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRevokePrevTarget(null);
        }}
        title="确认立即废止旧签名密钥？"
        targetName={revokePrevTarget?.url}
        description="废止后将立即退出双签过渡期，平台仅输出当前新密钥签名；仍在使用旧密钥验签的接收实例会验签失败。"
        tone="danger"
        reversible={false}
        confirmLabel="确认废止"
        onConfirm={async () => {
          const target = revokePrevTarget;
          setRevokePrevTarget(null);
          if (!target) return;
          await runWithStepUp(async () => {
            await revokePreviousHookSecret(wid, target.id);
            await hooksQuery.refetch();
            setMsg({ tone: "ok", text: "已立即废止旧签名密钥，当前仅输出新签名。" });
          });
        }}
      />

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
        reason="签发/撤销 API 密钥、管理 Webhook 回调、轮换密钥或显式重放属于高敏感操作，请先确认本人身份。"
        onClose={() => {
          setStepUpOpen(false);
          setPendingAction(null);
        }}
        onSuccess={() => {
          setStepUpOpen(false);
          const act = pendingAction;
          setPendingAction(null);
          if (act) void runWithStepUp(act, Boolean(deliveriesHook && replayTarget));
        }}
      />
    </DashboardShell>
  );
}
