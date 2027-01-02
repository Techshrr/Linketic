import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import {
  Alert,
  Button,
  ConfirmDialog,
  CopyField,
  DetailPanelSkeleton,
  EmptyState,
  Field,
  Icon,
  ListSkeleton,
  PasswordInput,
  Select,
  StatusBadge,
  TextInput,
  useFeedback,
} from "@linketic/ui";
import { DashboardShell } from "../components/DashboardShell";
import { AnalyticsInsightBoard } from "../components/AnalyticsInsightBoard";
import { QrCodeModal } from "../components/QrCodeModal";
import {
  ApiError,
  fetchResourceDetail,
  fetchWorkspaceDomains,
  formatApiError,
  patchResource,
} from "../lib/api";
import {
  changeResourceAddress,
  deleteResource,
  listResourceVersions,
  previewResource,
  restoreResourceVersion,
} from "../lib/apiM3";
import { useAuth } from "../lib/auth";
import { buildScopePrefix, useScope } from "../lib/scope";
import { formatDateTime, getResourceStatusMeta } from "../lib/resourceStatus";
import { formatReviewZh, getEdgeTestUrl } from "../lib/meta";
import { mergeRoutingRulesUtm, utmFormFromFields } from "../lib/utmAndHooks";
import {
  buildSmartRoutingPatch,
  createEmptySmartRoutingForm,
  fetchRoutingCapabilities,
  hasArchivedSmartRules,
  moveGeoRule,
  parsePassthroughKeys,
  previewResourceRoute,
  smartRoutingFormFromRules,
  sumAbWeights,
  validateAbVariants,
  type RoutingPreviewResult,
  type SmartRoutingFormState,
} from "../lib/apiRouting";

function toLocalDatetimeInputValue(iso: string | null | undefined): string {
  if (!iso) return "";
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}T${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
}

function formatPreviewOutcomeZh(outcome: string): string {
  switch ((outcome || "").toLowerCase()) {
    case "redirect":
      return "正常跳转";
    case "paused":
      return "已暂停访问";
    case "expired":
      return "已过有效期";
    case "scheduled":
      return "尚未到达生效时间";
    case "password_required":
      return "需输入访问密码";
    case "blocked":
      return "安全策略拦截";
    case "not_found":
      return "地址未命中";
    case "limit_reached":
    case "click_limit_reached":
      return "已达最大访问次数";
    case "render":
    case "serve":
      return "正常展示内容";
    default:
      return outcome;
  }
}

export function ResourceDetailPage() {
  const { slug, id } = useParams({ from: "/w/$slug/resources/$id" });
  const navigate = useNavigate();
  const { user, workspaces, loading: authLoading, meta: publicMeta } = useAuth();
  const { scope, setWorkspaceScope } = useScope();
  const queryClient = useQueryClient();

  const currentWorkspace = useMemo(
    () => workspaces.find((ws) => ws.slug === slug) ?? null,
    [workspaces, slug],
  );
  const wid = currentWorkspace?.id;
  const basePrefix = buildScopePrefix({ ...scope, workspaceId: wid ?? null });

  useEffect(() => {
    setWorkspaceScope({ workspaceId: wid ?? null, workspaceSlug: slug });
  }, [wid, slug, setWorkspaceScope]);

  const detailQuery = useQuery({
    queryKey: [...basePrefix, "resource", id],
    queryFn: ({ signal }) => fetchResourceDetail(wid as string, id, signal),
    enabled: Boolean(user && wid && id),
    refetchInterval: (query) => (query.state.data?.data.review === "pending" ? 1500 : false),
  });

  const versionsQuery = useQuery({
    queryKey: [...basePrefix, "resource", id, "versions"],
    queryFn: ({ signal }) => listResourceVersions(wid as string, id, signal),
    enabled: Boolean(user && wid && id),
  });

  const domainsQuery = useQuery({
    queryKey: [...basePrefix, "domains"],
    queryFn: ({ signal }) => fetchWorkspaceDomains(wid as string, signal),
    enabled: Boolean(user && wid),
  });

  const routingCapsQuery = useQuery({
    queryKey: [...basePrefix, "routing-capabilities"],
    queryFn: ({ signal }) => fetchRoutingCapabilities(wid as string, signal),
    enabled: Boolean(user && wid),
    staleTime: 30_000,
  });

  const resource = detailQuery.data?.data;
  const etag = detailQuery.data?.etag ?? "";

  const [tab, setTab] = useState<"overview" | "access" | "versions" | "analytics">("overview");
  const [targetUrlInput, setTargetUrlInput] = useState("");
  const [titleInput, setTitleInput] = useState("");
  const [passwordInput, setPasswordInput] = useState("");
  const [clearPassword, setClearPassword] = useState(false);
  const [activeFrom, setActiveFrom] = useState("");
  const [expiresAt, setExpiresAt] = useState("");
  const [maxClicks, setMaxClicks] = useState("");
  const [httpStatus, setHttpStatus] = useState<"302" | "307">("302");
  const [fallbackUrl, setFallbackUrl] = useState("");
  const [utmSource, setUtmSource] = useState("");
  const [utmMedium, setUtmMedium] = useState("");
  const [utmCampaign, setUtmCampaign] = useState("");
  const [utmTerm, setUtmTerm] = useState("");
  const [utmContent, setUtmContent] = useState("");
  const [smartOpen, setSmartOpen] = useState(false);
  const [smartForm, setSmartForm] = useState<SmartRoutingFormState>(() => createEmptySmartRoutingForm());

  const [simDevice, setSimDevice] = useState("");
  const [simCountry, setSimCountry] = useState("JP");
  const [simRegion, setSimRegion] = useState("");
  const [simBucket, setSimBucket] = useState("10");
  const [simLoading, setSimLoading] = useState(false);
  const [simResult, setSimResult] = useState<RoutingPreviewResult | null>(null);
  const [simError, setSimError] = useState<string | null>(null);

  const [addrDomainId, setAddrDomainId] = useState("");
  const [addrSlug, setAddrSlug] = useState("");
  const [keepOld, setKeepOld] = useState(true);

  const [actionPending, setActionPending] = useState(false);
  const [feedback, setFeedback] = useFeedback<{ tone: "ok" | "warn" | "danger"; text: string }>();
  const [conflict, setConflict] = useState<{ message: string; localTarget: string } | null>(null);
  const [confirmAction, setConfirmAction] = useState<"pause" | "resume" | "delete" | null>(null);
  const [qrOpen, setQrOpen] = useState(false);
  const [previewInfo, setPreviewInfo] = useState<string | null>(null);

  useEffect(() => {
    setFeedback(null);
    setConflict(null);
    setPreviewInfo(null);
    setPasswordInput("");
    setClearPassword(false);
    setConfirmAction(null);
    setAddrSlug("");
  }, [id, setFeedback]);

  useEffect(() => {
    if (!resource) return;
    setTargetUrlInput(resource.target_url ?? "");
    setTitleInput(resource.title ?? "");
    setActiveFrom(toLocalDatetimeInputValue(resource.active_from));
    setExpiresAt(toLocalDatetimeInputValue(resource.expires_at));
    setMaxClicks(resource.max_clicks != null ? String(resource.max_clicks) : "");
    setHttpStatus(resource.routing_rules?.http_status === 307 ? "307" : "302");
    setFallbackUrl(resource.routing_rules?.expiration_fallback_url ?? "");
    const utmForm = utmFormFromFields(resource.routing_rules?.utm);
    setUtmSource(utmForm.source);
    setUtmMedium(utmForm.medium);
    setUtmCampaign(utmForm.campaign);
    setUtmTerm(utmForm.term);
    setUtmContent(utmForm.content);
    const rulesObj = resource.routing_rules as Record<string, unknown> | undefined;
    setSmartForm(smartRoutingFormFromRules(rulesObj));
    if (hasArchivedSmartRules(rulesObj)) {
      setSmartOpen(true);
    }
    setAddrDomainId(resource.domain_id);
  }, [resource?.id, resource?.version]);

  if (authLoading || detailQuery.isLoading) {
    return (
      <DashboardShell title="资源详情" subtitle={currentWorkspace?.name ?? "工作空间"}>
        <div className="py-4" aria-busy="true" aria-label="正在加载资源详情">
          <DetailPanelSkeleton />
        </div>
      </DashboardShell>
    );
  }

  if (!user || !currentWorkspace || !wid) {
    return (
      <DashboardShell title="资源详情">
        <div className="py-10 sm:py-14">
          <EmptyState
            kind="forbidden"
            title="无权访问该资源"
            description="请先登录并确认您是该工作空间的成员。"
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

  if (detailQuery.isError || !resource) {
    const isNotFound =
      detailQuery.error instanceof ApiError && detailQuery.error.status === 404;
    return (
      <DashboardShell title="资源详情" subtitle={currentWorkspace.name}>
        <div className="py-10 sm:py-14">
          <EmptyState
            kind={isNotFound ? "forbidden" : "error"}
            title={isNotFound ? "资源不存在或无权访问" : "加载资源详情失败"}
            description={
              isNotFound
                ? "跨空间或不存在的资源统一返回 404，不泄露其他租户数据。"
                : formatApiError(detailQuery.error)
            }
            action={
              <Link
                to="/w/$slug/resources"
                params={{ slug: currentWorkspace.slug }}
                className="lk-btn lk-btn-primary no-underline"
              >
                返回全部资源
              </Link>
            }
          />
        </div>
      </DashboardShell>
    );
  }

  const meta = getResourceStatusMeta(resource);
  const canEdit = currentWorkspace.role !== "viewer";
  const canEnableDraftOrPaused =
    canEdit &&
    ((resource.status === "draft" && resource.review === "approved") ||
      resource.status === "paused");
  const isActivatingDraft = resource.status === "draft" && resource.review === "approved";
  const isUrlResource = resource.resource_type === "url";
  const shortDomains = (domainsQuery.data ?? []).filter((d) => {
    if (d.state !== "active") return false;
    if (resource.resource_type === "file") {
      return d.purpose === "file" || d.purpose === "short";
    }
    if (resource.resource_type === "bio") {
      return d.purpose === "bio" || d.purpose === "short";
    }
    return d.purpose === "short";
  });

  const applyPatch = async (
    patch: Parameters<typeof patchResource>[3],
    successMessage: string,
  ) => {
    setActionPending(true);
    setFeedback(null);
    setConflict(null);
    try {
      const updated = await patchResource(wid, resource.id, etag, patch);
      queryClient.setQueryData([...basePrefix, "resource", id], updated);
      void queryClient.invalidateQueries({ queryKey: [...basePrefix, "resources"] });
      void versionsQuery.refetch();
      setPasswordInput("");
      setClearPassword(false);
      setFeedback({ tone: "ok", text: successMessage });
    } catch (err) {
      if (err instanceof ApiError && (err.status === 412 || err.status === 428)) {
        setConflict({ message: formatApiError(err), localTarget: targetUrlInput });
      } else {
        setFeedback({ tone: "danger", text: formatApiError(err) });
      }
    } finally {
      setActionPending(false);
    }
  };

  const handleSaveOverview = async (event: FormEvent) => {
    event.preventDefault();
    const patch: Parameters<typeof patchResource>[3] = {};
    if (isUrlResource) {
      const trimmed = targetUrlInput.trim();
      if (!trimmed || !/^https?:\/\//i.test(trimmed)) {
        setFeedback({ tone: "warn", text: "请输入以 http:// 或 https:// 开头的有效目标网址。" });
        return;
      }
      if (trimmed !== (resource.target_url ?? "")) patch.target_url = trimmed;
    }
    if (titleInput.trim() !== (resource.title ?? "")) patch.title = titleInput.trim();
    if (Object.keys(patch).length === 0) {
      setFeedback({ tone: "warn", text: "未检测到变更内容。" });
      return;
    }
    await applyPatch(
      patch,
      patch.target_url
        ? "目标网址已更新，正在重新审核。"
        : "标题已保存。",
    );
  };

  const handleSaveAccess = async (event: FormEvent) => {
    event.preventDefault();
    const patch: Parameters<typeof patchResource>[3] = {};
    if (clearPassword) {
      patch.password = null;
    } else if (passwordInput.trim()) {
      patch.password = passwordInput.trim();
    }
    patch.active_from = activeFrom ? new Date(activeFrom).toISOString() : null;
    patch.expires_at = expiresAt ? new Date(expiresAt).toISOString() : null;
    patch.max_clicks = maxClicks.trim() ? Number(maxClicks.trim()) : null;
    const mergedBase = mergeRoutingRulesUtm(
      resource.routing_rules as Record<string, unknown> | undefined,
      {
        source: utmSource,
        medium: utmMedium,
        campaign: utmCampaign,
        term: utmTerm,
        content: utmContent,
      },
      {
        httpStatus: httpStatus === "307" ? 307 : 302,
        fallbackUrl,
      },
    );
    // 清理旧的高级分流键后再按当前表单写入，保留 social_og 等未编辑字段
    delete mergedBase.smart_enabled;
    delete mergedBase.mobile_deep_links;
    delete mergedBase.geo_targets;
    delete mergedBase.ab_testing;
    delete mergedBase.passthrough_keys;
    delete mergedBase.attribution_window_days;
    const smartBuilt = buildSmartRoutingPatch(smartForm);
    if (smartBuilt.error) {
      setSmartOpen(true);
      setFeedback({ tone: "danger", text: smartBuilt.error });
      return;
    }
    Object.assign(mergedBase, smartBuilt.patch);
    patch.routing_rules = mergedBase as Parameters<typeof patchResource>[3]["routing_rules"];
    await applyPatch(
      patch,
      smartForm.smartEnabled
        ? "访问与智能分流策略已保存（若修改了分流规则，将重新审核后生效）。"
        : "访问与路由设置已保存。",
    );
  };

  const handleChangeAddress = async (event: FormEvent) => {
    event.preventDefault();
    if (!addrDomainId) return;
    setActionPending(true);
    setFeedback(null);
    try {
      const updated = await changeResourceAddress(wid, resource.id, etag, {
        domain_id: addrDomainId,
        ...(addrSlug.trim() ? { slug: addrSlug.trim().toLowerCase() } : {}),
        keep_old: keepOld,
      });
      queryClient.setQueryData([...basePrefix, "resource", id], updated);
      setAddrSlug("");
      setFeedback({
        tone: "ok",
        text: keepOld
          ? "短地址已更新，原地址保留为别名跳转。"
          : "短地址已更新，原地址已停用。",
      });
    } catch (err) {
      if (err instanceof ApiError && (err.status === 412 || err.status === 428)) {
        setConflict({ message: formatApiError(err), localTarget: targetUrlInput });
      } else {
        setFeedback({ tone: "danger", text: formatApiError(err) });
      }
    } finally {
      setActionPending(false);
    }
  };

  return (
    <DashboardShell
      title={resource.title || resource.slug}
      subtitle={`${currentWorkspace.name} · /${resource.slug}`}
      actions={
        <div className="dash-toolbar w-full">
          <div className="flex min-w-0 flex-wrap items-center gap-2.5">
            <Link
              to="/w/$slug/resources"
              params={{ slug: currentWorkspace.slug }}
              className="lk-btn lk-btn-ghost lk-btn-sm no-underline"
            >
              返回全部资源
            </Link>
            <span className="h-4 w-px bg-[var(--line)]" aria-hidden="true" />
            <StatusBadge tone={meta.tone} icon={meta.icon} label={meta.label} reason={meta.reason} />
            <span className="lk-mono truncate text-xs text-[var(--muted)]">
              {resource.short_url || `/${resource.slug}`}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {meta.publiclyShareable ? (
              <Button variant="secondary" size="sm" leadingIcon="qr" onClick={() => setQrOpen(true)}>
                二维码
              </Button>
            ) : null}

            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                setConflict(null);
                void detailQuery.refetch();
              }}
            >
              刷新
            </Button>

            {canEdit && resource.status === "active" ? (
              <Button variant="danger-ghost" size="sm" leadingIcon="pause" onClick={() => setConfirmAction("pause")}>
                暂停访问
              </Button>
            ) : null}

            {canEnableDraftOrPaused ? (
              <Button
                variant="primary"
                size="sm"
                leadingIcon="resume"
                disabled={resource.review === "blocked"}
                onClick={() => setConfirmAction("resume")}
              >
                {isActivatingDraft ? "启用上线" : "恢复访问"}
              </Button>
            ) : null}

            {canEdit ? (
              <Button variant="ghost" size="sm" leadingIcon="trash" onClick={() => setConfirmAction("delete")}>
                移入回收站
              </Button>
            ) : null}
          </div>
        </div>
      }
    >
      <div className="space-y-6">
        {conflict ? (
          <Alert tone="warn" title="检测到数据版本冲突">
            <div className="space-y-2">
              <p>{conflict.message}</p>
              <div className="space-y-1 border-l-2 border-[var(--warn)] pl-3 text-xs">
                <div>本地待保存副本：<span className="lk-mono">{conflict.localTarget}</span></div>
                <div>当前已加载目标：<span className="lk-mono">{resource.target_url ?? "—"}</span></div>
              </div>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  setConflict(null);
                  void detailQuery.refetch();
                }}
              >
                重新加载最新版本
              </Button>
            </div>
          </Alert>
        ) : null}

        {feedback ? (
          <Alert tone={feedback.tone}>{feedback.text}</Alert>
        ) : null}

        {/* 子标签切换 */}
        <div className="lk-segmented" role="tablist" aria-label="资源详情视图">
          {(
            [
              ["overview", "概览与地址"],
              ["access", "访问策略与路由"],
              ["versions", "历史版本"],
              ["analytics", "访问统计"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={tab === key}
              data-active={tab === key ? "true" : undefined}
              onClick={() => setTab(key)}
              className="lk-segmented-item"
            >
              {label}
            </button>
          ))}
        </div>

        {tab === "overview" ? (
          <div className="dash-split-stack">
            <section className="dash-section pb-6">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h2 className="text-base font-semibold text-[var(--fg)]">当前分发状态</h2>
                <StatusBadge tone={meta.tone} icon={meta.icon} label={meta.label} reason={meta.reason} />
              </div>

              {meta.publiclyShareable ? (
                <div className="max-w-3xl space-y-3">
                  <CopyField label="公开短网址" value={resource.short_url} helperText="状态已通过安全审核且处于启用中" />
                  <div className="flex flex-wrap gap-2">
                    <a
                      href={resource.short_url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="lk-btn lk-btn-secondary lk-btn-sm no-underline"
                    >
                      <Icon name="external" size="inline" />
                      <span>打开测试</span>
                    </a>
                    {(() => {
                      const edgeUrl = getEdgeTestUrl(resource.slug, publicMeta);
                      return edgeUrl ? (
                        <a
                          href={edgeUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="lk-btn lk-btn-ghost lk-btn-sm no-underline"
                        >
                          网关跳转测试
                        </a>
                      ) : null;
                    })()}
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setPreviewInfo(null);
                        void previewResource(wid, resource.id)
                          .then((pv) => {
                            const statusText = pv.url
                              ? `命中目标：${pv.url}${pv.rule ? `（规则：${pv.rule}）` : ""}`
                              : `当前路由结果：${formatPreviewOutcomeZh(pv.outcome)}${pv.rule ? `（规则：${pv.rule}）` : ""}`;
                            setPreviewInfo(statusText);
                          })
                          .catch((err) => setFeedback({ tone: "danger", text: formatApiError(err) }));
                      }}
                    >
                      路由预览
                    </Button>
                  </div>
                  {previewInfo ? (
                    <Alert tone="info" title="路由预览结果">
                      <span className="lk-mono break-all text-xs">{previewInfo}</span>
                    </Alert>
                  ) : null}
                </div>
              ) : (
                <Alert tone={resource.review === "blocked" ? "danger" : isActivatingDraft ? "info" : "warn"} title={isActivatingDraft ? "已通过安全审核，待启用上线" : meta.label}>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <span>
                      {isActivatingDraft
                        ? "该资源已通过审核，当前仍处于草稿状态；点击右侧按钮即可立即启用对外访问。"
                        : meta.reason ?? "当前不可对外分发，已禁用复制公开短链。"}
                    </span>
                    {canEnableDraftOrPaused && resource.review !== "blocked" ? (
                      <Button
                        variant="primary"
                        size="sm"
                        leadingIcon="resume"
                        onClick={() => setConfirmAction("resume")}
                      >
                        {isActivatingDraft ? "立即启用上线" : "立即恢复访问"}
                      </Button>
                    ) : null}
                  </div>
                </Alert>
              )}

              <dl className="dash-kv-list max-w-3xl">
                <div className="dash-kv-row">
                  <dt className="text-[var(--muted)]">访问密码保护</dt>
                  <dd className="font-medium text-[var(--fg)]">{resource.has_password ? "已设置" : "未设置"}</dd>
                </div>
                <div className="dash-kv-row">
                  <dt className="text-[var(--muted)]">已访问 / 上限</dt>
                  <dd className="lk-tabular font-medium text-[var(--fg)]">
                    {resource.used_count} / {resource.max_clicks ?? "不限"}
                  </dd>
                </div>
                <div className="dash-kv-row">
                  <dt className="text-[var(--muted)]">创建时间</dt>
                  <dd className="lk-tabular text-[var(--fg)]">{formatDateTime(resource.created_at)}</dd>
                </div>
                <div className="dash-kv-row">
                  <dt className="text-[var(--muted)]">最后更新</dt>
                  <dd className="lk-tabular text-[var(--fg)]">{formatDateTime(resource.updated_at)}</dd>
                </div>
              </dl>
            </section>

            <section className="dash-section-divider dash-split-section">
              <div className="dash-split-aside">
                <h2 className="dash-split-title">{isUrlResource ? "编辑目标网址与备注" : "编辑标题备注"}</h2>
                <p className="dash-split-desc">
                  {isUrlResource
                    ? "变更目标网址将立即停发并重新触发安全审核，仅修改标题备注不影响分发。"
                    : "修改标题备注不影响当前线上访问与审核状态。"}
                </p>
              </div>
              <form className="dash-split-body max-w-2xl" onSubmit={handleSaveOverview} noValidate>
                <Field label="标题备注">
                  {(props) => (
                    <TextInput {...props} value={titleInput} disabled={!canEdit || actionPending} onChange={(e) => setTitleInput(e.target.value)} />
                  )}
                </Field>
                {isUrlResource ? (
                  <Field label="目标网址" required help="变更目标网址将立即停发并重新触发安全审核">
                    {(props) => (
                      <TextInput {...props} type="url" value={targetUrlInput} disabled={!canEdit || actionPending} onChange={(e) => setTargetUrlInput(e.target.value)} />
                    )}
                  </Field>
                ) : null}
                <div>
                  <Button type="submit" variant="primary" disabled={!canEdit} pending={actionPending}>
                    保存变更
                  </Button>
                </div>
              </form>
            </section>

            {canEdit ? (
              <section className="dash-section-divider dash-split-section">
                <div className="dash-split-aside">
                  <h2 className="dash-split-title">更换短链地址</h2>
                  <p className="dash-split-desc">可切换至当前工作空间内其他已启用的短链域名或更新短别名。</p>
                </div>
                <form className="dash-split-body max-w-2xl" onSubmit={handleChangeAddress}>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label="目标域名">
                      {(props) => (
                        <Select {...props} value={addrDomainId} onChange={(e) => setAddrDomainId(e.target.value)}>
                          {shortDomains.map((d) => (
                            <option key={d.id} value={d.id}>{d.hostname}</option>
                          ))}
                        </Select>
                      )}
                    </Field>
                    <Field label="新短别名（留空随机生成）">
                      {(props) => (
                        <TextInput {...props} value={addrSlug} onChange={(e) => setAddrSlug(e.target.value)} placeholder="new-alias" />
                      )}
                    </Field>
                  </div>
                  <label className="flex cursor-pointer items-center gap-2 text-sm text-[var(--fg)]">
                    <input
                      type="checkbox"
                      className="h-4 w-4 accent-[var(--brand)]"
                      checked={keepOld}
                      onChange={(e) => setKeepOld(e.target.checked)}
                    />
                    <span>保留旧地址作为跳转别名（取消勾选将停用旧地址并永久保留占位，防止被他人抢注）</span>
                  </label>
                  <div>
                    <Button type="submit" variant="secondary" pending={actionPending}>
                      更换地址
                    </Button>
                  </div>
                </form>
              </section>
            ) : null}
          </div>
        ) : null}

        {tab === "access" ? (
          <form className="dash-split-stack" onSubmit={handleSaveAccess}>
            <section className="dash-split-section">
              <div className="dash-split-aside">
                <h2 className="dash-split-title">访问保护与有效期</h2>
                <p className="dash-split-desc">控制访问密码、生效窗口与最大点击上限，策略在边缘网关实时生效。</p>
              </div>
              <div className="dash-split-body max-w-2xl">
                <Field
                  label={resource.has_password ? "重设访问密码（留空保持不变）" : "设置访问密码（可选）"}
                  help="修改或清除密码后，所有旧访客解锁授权将立即失效"
                >
                  {(props) => (
                    <PasswordInput
                      {...props}
                      value={passwordInput}
                      disabled={!canEdit || clearPassword}
                      onChange={(e) => setPasswordInput(e.target.value)}
                      placeholder="访客访问前需输入此密码"
                    />
                  )}
                </Field>
                {resource.has_password ? (
                  <label className="flex cursor-pointer items-center gap-2 text-sm text-[var(--fg)]">
                    <input
                      type="checkbox"
                      className="h-4 w-4 accent-[var(--brand)]"
                      checked={clearPassword}
                      onChange={(e) => setClearPassword(e.target.checked)}
                    />
                    <span>清除访问密码保护</span>
                  </label>
                ) : null}

                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="生效开始时间（可选）">
                    {(props) => (
                      <TextInput {...props} type="datetime-local" value={activeFrom} disabled={!canEdit} onChange={(e) => setActiveFrom(e.target.value)} />
                    )}
                  </Field>
                  <Field label="到期时间（可选）">
                    {(props) => (
                      <TextInput {...props} type="datetime-local" value={expiresAt} disabled={!canEdit} onChange={(e) => setExpiresAt(e.target.value)} />
                    )}
                  </Field>
                </div>

                <Field label="最大访问次数（留空不限）">
                  {(props) => (
                    <TextInput {...props} type="number" min="1" value={maxClicks} disabled={!canEdit} onChange={(e) => setMaxClicks(e.target.value)} />
                  )}
                </Field>
              </div>
            </section>

            <section className="dash-split-section">
              <div className="dash-split-aside">
                <h2 className="dash-split-title">访问策略与路由设置</h2>
                <p className="dash-split-desc">配置跳转状态码、到期兜底网址以及自动附加的 UTM 渠道追踪参数。</p>
              </div>
              <div className="dash-split-body max-w-2xl">
                <Field label="重定向状态码">
                  {(props) => (
                    <Select {...props} value={httpStatus} disabled={!canEdit} onChange={(e) => setHttpStatus(e.target.value as "302" | "307")}>
                      <option value="302">302 临时跳转</option>
                      <option value="307">307 保留方法临时跳转</option>
                    </Select>
                  )}
                </Field>

                <Field label="到期备用网址（可选）" help="链接到期后访客将安全跳转至此地址">
                  {(props) => (
                    <TextInput {...props} type="url" value={fallbackUrl} disabled={!canEdit} onChange={(e) => setFallbackUrl(e.target.value)} placeholder="https://example.com/expired" />
                  )}
                </Field>

                <div className="grid gap-3 sm:grid-cols-3">
                  <Field label="UTM 来源（Source）">
                    {(props) => <TextInput {...props} value={utmSource} disabled={!canEdit} onChange={(e) => setUtmSource(e.target.value)} />}
                  </Field>
                  <Field label="UTM 媒介（Medium）">
                    {(props) => <TextInput {...props} value={utmMedium} disabled={!canEdit} onChange={(e) => setUtmMedium(e.target.value)} />}
                  </Field>
                  <Field label="UTM 活动（Campaign）">
                    {(props) => <TextInput {...props} value={utmCampaign} disabled={!canEdit} onChange={(e) => setUtmCampaign(e.target.value)} />}
                  </Field>
                </div>

                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="UTM 关键词（Term，选填）">
                    {(props) => <TextInput {...props} value={utmTerm} disabled={!canEdit} onChange={(e) => setUtmTerm(e.target.value)} />}
                  </Field>
                  <Field label="UTM 内容（Content，选填）">
                    {(props) => <TextInput {...props} value={utmContent} disabled={!canEdit} onChange={(e) => setUtmContent(e.target.value)} />}
                  </Field>
                </div>

                {hasArchivedSmartRules(resource.routing_rules as Record<string, unknown> | undefined) ? (
                  <Alert tone="warn" title="检测到历史存档分流规则（未自动生效）">
                    该资源存在旧版本保存的设备/地域/A/B 或透传规则，但尚未显式启用。为保护存量流量，系统当前不会按旧规则改投；请先核对规则并模拟预览，确认后勾选下方「显式启用智能分流」保存（需重新审核）。
                  </Alert>
                ) : null}

                <div className="space-y-3 border-t border-[var(--line)] pt-4">
                  <button
                    type="button"
                    aria-expanded={smartOpen}
                    onClick={() => setSmartOpen((prev) => !prev)}
                    className="flex w-full items-center justify-between gap-2 text-left text-sm font-semibold text-[var(--fg)]"
                  >
                    <span>高级智能分流（设备 / 地域 / A/B / 参数透传）</span>
                    <span className="text-xs font-normal text-[var(--muted)]">{smartOpen ? "收起" : "展开"}</span>
                  </button>

                  {smartOpen ? (
                    <div className="space-y-4 rounded-[var(--radius-control)] border border-[var(--line)] bg-[var(--surface-subtle)] p-4">
                      {routingCapsQuery.data && !routingCapsQuery.data.smart_routing_enabled ? (
                        <Alert tone="warn" title="当前不可启用智能分流">
                          {routingCapsQuery.data.reason || "当前平台未开启智能分流或工作空间套餐不含此权益。"}
                        </Alert>
                      ) : null}

                      <label className="flex cursor-pointer items-start gap-2 text-sm text-[var(--fg)]">
                        <input
                          type="checkbox"
                          className="mt-1 h-4 w-4 accent-[var(--brand)]"
                          disabled={!canEdit}
                          checked={smartForm.smartEnabled}
                          onChange={(e) => setSmartForm((prev) => ({ ...prev, smartEnabled: e.target.checked }))}
                        />
                        <span>显式启用智能分流规则（设备优先，再地域首条，再 A/B 权重，最后默认地址）</span>
                      </label>

                      <div className="space-y-2">
                        <div className="text-xs font-medium text-[var(--fg)]">设备分流（仅 HTTPS，未知设备如平板将继续匹配地域）</div>
                        <div className="grid gap-2.5 sm:grid-cols-3">
                          <Field label="iOS">
                            {(props) => <TextInput {...props} type="url" disabled={!canEdit} placeholder="https://ios.example.com" value={smartForm.iosUrl} onChange={(e) => setSmartForm((prev) => ({ ...prev, iosUrl: e.target.value }))} />}
                          </Field>
                          <Field label="Android">
                            {(props) => <TextInput {...props} type="url" disabled={!canEdit} placeholder="https://android.example.com" value={smartForm.androidUrl} onChange={(e) => setSmartForm((prev) => ({ ...prev, androidUrl: e.target.value }))} />}
                          </Field>
                          <Field label="桌面端">
                            {(props) => <TextInput {...props} type="url" disabled={!canEdit} placeholder="https://desktop.example.com" value={smartForm.desktopUrl} onChange={(e) => setSmartForm((prev) => ({ ...prev, desktopUrl: e.target.value }))} />}
                          </Field>
                        </div>
                      </div>

                      <div className="space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-medium text-[var(--fg)]">地域分流（严格按顺序只取首条匹配）</span>
                          {canEdit ? (
                            <Button type="button" size="sm" variant="secondary" onClick={() => setSmartForm((prev) => ({ ...prev, geoRules: [...prev.geoRules, { countriesText: "", regionsText: "", url: "" }] }))}>
                              添加地域规则
                            </Button>
                          ) : null}
                        </div>
                        {smartForm.geoRules.map((row, idx) => (
                          <div key={idx} className="space-y-2 rounded-[var(--radius-control)] border border-[var(--line)] bg-[var(--surface)] p-3">
                            <div className="flex items-center justify-between gap-2 text-xs text-[var(--muted)]">
                              <span className="lk-tabular">规则 #{idx + 1}</span>
                              {canEdit ? (
                                <div className="flex items-center gap-1">
                                  <Button type="button" size="sm" variant="ghost" disabled={idx === 0} onClick={() => setSmartForm((prev) => ({ ...prev, geoRules: moveGeoRule(prev.geoRules, idx, -1) }))}>上移</Button>
                                  <Button type="button" size="sm" variant="ghost" disabled={idx === smartForm.geoRules.length - 1} onClick={() => setSmartForm((prev) => ({ ...prev, geoRules: moveGeoRule(prev.geoRules, idx, 1) }))}>下移</Button>
                                  <Button type="button" size="sm" variant="ghost" onClick={() => setSmartForm((prev) => ({ ...prev, geoRules: prev.geoRules.filter((_, i) => i !== idx) }))}>删除</Button>
                                </div>
                              ) : null}
                            </div>
                            <div className="grid gap-2 sm:grid-cols-2">
                              <TextInput disabled={!canEdit} placeholder="国家代码，如 CN, JP" value={row.countriesText} onChange={(e) => setSmartForm((prev) => ({ ...prev, geoRules: prev.geoRules.map((g, i) => (i === idx ? { ...g, countriesText: e.target.value } : g)) }))} />
                              <TextInput disabled={!canEdit} placeholder="可选地区，如 上海, 13" value={row.regionsText} onChange={(e) => setSmartForm((prev) => ({ ...prev, geoRules: prev.geoRules.map((g, i) => (i === idx ? { ...g, regionsText: e.target.value } : g)) }))} />
                            </div>
                            <TextInput disabled={!canEdit} type="url" placeholder="https://geo.example.com" value={row.url} onChange={(e) => setSmartForm((prev) => ({ ...prev, geoRules: prev.geoRules.map((g, i) => (i === idx ? { ...g, url: e.target.value } : g)) }))} />
                          </div>
                        ))}
                      </div>

                      <div className="space-y-2">
                        <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-[var(--fg)]">
                          <input type="checkbox" className="h-4 w-4 accent-[var(--brand)]" disabled={!canEdit} checked={smartForm.abEnabled} onChange={(e) => setSmartForm((prev) => ({ ...prev, abEnabled: e.target.checked }))} />
                          <span>开启 A/B 权重分流（2–5 个分支，权重总和必须为 100%）</span>
                        </label>
                        {smartForm.abEnabled ? (() => {
                          const abCheck = validateAbVariants(smartForm.abVariants);
                          const weightSum = sumAbWeights(smartForm.abVariants);
                          return (
                            <div className="space-y-2">
                              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                                <span className={weightSum === 100 ? "lk-tabular text-[var(--ok)]" : "lk-tabular text-[var(--danger)]"}>
                                  权重汇总：{weightSum}%{abCheck.error ? ` · ${abCheck.error}` : " · 校验通过"}
                                </span>
                                {canEdit && smartForm.abVariants.length < 5 ? (
                                  <Button type="button" size="sm" variant="secondary" onClick={() => setSmartForm((prev) => ({ ...prev, abVariants: [...prev.abVariants, { key: `v${prev.abVariants.length + 1}`, weight: "10", url: "" }] }))}>
                                    新增分支
                                  </Button>
                                ) : null}
                              </div>
                              {smartForm.abVariants.map((v, idx) => (
                                <div key={idx} className="grid gap-2 sm:grid-cols-[88px_76px_1fr_auto]">
                                  <TextInput disabled={!canEdit} placeholder="键名" value={v.key} onChange={(e) => setSmartForm((prev) => ({ ...prev, abVariants: prev.abVariants.map((it, i) => (i === idx ? { ...it, key: e.target.value } : it)) }))} />
                                  <TextInput disabled={!canEdit} type="number" min="1" max="100" placeholder="权重" value={v.weight} onChange={(e) => setSmartForm((prev) => ({ ...prev, abVariants: prev.abVariants.map((it, i) => (i === idx ? { ...it, weight: e.target.value } : it)) }))} />
                                  <TextInput disabled={!canEdit} type="url" placeholder="https://variant.example.com" value={v.url} onChange={(e) => setSmartForm((prev) => ({ ...prev, abVariants: prev.abVariants.map((it, i) => (i === idx ? { ...it, url: e.target.value } : it)) }))} />
                                  {canEdit ? (
                                    <Button type="button" size="sm" variant="ghost" disabled={smartForm.abVariants.length <= 2} onClick={() => setSmartForm((prev) => ({ ...prev, abVariants: prev.abVariants.filter((_, i) => i !== idx) }))}>删</Button>
                                  ) : null}
                                </div>
                              ))}
                              <label className="flex cursor-pointer items-start gap-2 text-xs text-[var(--muted)]">
                                <input type="checkbox" className="mt-0.5 h-3.5 w-3.5 accent-[var(--brand)]" disabled={!canEdit} checked={smartForm.abStickyCookie} onChange={(e) => setSmartForm((prev) => ({ ...prev, abStickyCookie: e.target.checked }))} />
                                <span>仅在访客授予偏好同意时写入 host-only 黏性 Cookie（撤回偏好或变更策略版本后立即失效）</span>
                              </label>
                            </div>
                          );
                        })() : null}
                      </div>

                      {(() => {
                        const ptCheck = parsePassthroughKeys(smartForm.passthroughKeysText);
                        return (
                          <Field
                            label="参数透传白名单 passthrough_keys（默认不透传）"
                            error={ptCheck.error ?? undefined}
                            help="显式 UTM 模板始终优先，自动拦截 token/password/secret/session/cookie/key/code/auth/sig 等敏感键"
                          >
                            {(props) => (
                              <TextInput {...props} disabled={!canEdit} placeholder="例如：channel, ref_id" value={smartForm.passthroughKeysText} onChange={(e) => setSmartForm((prev) => ({ ...prev, passthroughKeysText: e.target.value }))} />
                            )}
                          </Field>
                        );
                      })()}

                      <Field label="转化归因窗口（天，1–365）">
                        {(props) => (
                          <TextInput {...props} disabled={!canEdit} type="number" min="1" max="365" value={smartForm.attributionWindowDays} onChange={(e) => setSmartForm((prev) => ({ ...prev, attributionWindowDays: e.target.value }))} />
                        )}
                      </Field>
                    </div>
                  ) : null}
                </div>

                <div>
                  <Button type="submit" variant="primary" disabled={!canEdit} pending={actionPending}>
                    保存访问与路由策略
                  </Button>
                </div>

                {/* 路由模拟预览（不扣配额、不记录流量） */}
                {isUrlResource ? (
                  <div className="space-y-3 border-t border-[var(--line)] pt-5">
                    <div>
                      <h3 className="text-sm font-semibold text-[var(--fg)]">路由模拟预览</h3>
                      <p className="text-xs text-[var(--muted)]">使用当前已保存且通过审核的策略模拟命中结果，不会消耗访问次数或写入统计事件。</p>
                    </div>
                    <div className="grid gap-2.5 sm:grid-cols-4">
                      <Field label="模拟设备">
                        {(props) => (
                          <Select {...props} value={simDevice} onChange={(e) => setSimDevice(e.target.value)}>
                            <option value="">未知 / 不指定</option>
                            <option value="ios">iOS</option>
                            <option value="android">Android</option>
                            <option value="desktop">桌面端</option>
                            <option value="tablet">平板（未知）</option>
                          </Select>
                        )}
                      </Field>
                      <Field label="模拟国家代码">
                        {(props) => <TextInput {...props} placeholder="JP" value={simCountry} onChange={(e) => setSimCountry(e.target.value.toUpperCase())} />}
                      </Field>
                      <Field label="模拟地区代码">
                        {(props) => <TextInput {...props} placeholder="13 / 上海" value={simRegion} onChange={(e) => setSimRegion(e.target.value)} />}
                      </Field>
                      <Field label="模拟桶号（0–99）">
                        {(props) => <TextInput {...props} type="number" min="0" max="99" value={simBucket} onChange={(e) => setSimBucket(e.target.value)} />}
                      </Field>
                    </div>
                    <div>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        pending={simLoading}
                        onClick={() => {
                          setSimError(null);
                          setSimResult(null);
                          const bucketTrim = simBucket.trim();
                          let bucketVal: number | undefined;
                          if (bucketTrim) {
                            const n = Number(bucketTrim);
                            if (!Number.isInteger(n) || n < 0 || n >= 100) {
                              setSimError("模拟桶号须为 0–99 的整数。");
                              return;
                            }
                            bucketVal = n;
                          }
                          setSimLoading(true);
                          void previewResourceRoute(wid, resource.id, {
                            ...(simDevice ? { device: simDevice } : {}),
                            ...(simCountry.trim() ? { country: simCountry.trim() } : {}),
                            ...(simRegion.trim() ? { region: simRegion.trim() } : {}),
                            ...(bucketVal !== undefined ? { bucket: bucketVal } : {}),
                          })
                            .then((res) => setSimResult(res))
                            .catch((err) => setSimError(formatApiError(err)))
                            .finally(() => setSimLoading(false));
                        }}
                      >
                        模拟命中结果
                      </Button>
                    </div>
                    {simError ? <Alert tone="danger">{simError}</Alert> : null}
                    {simResult ? (
                      <Alert tone="info" title="模拟命中解释">
                        <div className="space-y-1 text-xs">
                          <div>命中类型：<span className="lk-mono font-medium">{simResult.kind ?? "default"}</span> · 规则：<span className="lk-mono">{simResult.rule ?? "default"}</span>{typeof simResult.geo_index === "number" && simResult.geo_index >= 0 ? ` · 地域索引 #${simResult.geo_index + 1}` : ""}{simResult.variant ? ` · 分支：${simResult.variant}` : ""}</div>
                          {simResult.reason ? <div>原因：{simResult.reason}</div> : null}
                          {simResult.target_url || simResult.url ? (
                            <div className="lk-mono break-all">目标：{simResult.target_url ?? simResult.url}</div>
                          ) : null}
                        </div>
                      </Alert>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </section>
          </form>
        ) : null}

        {tab === "versions" ? (
          <section className="dash-section">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="text-base font-semibold text-[var(--fg)]">历史版本</h2>
              <span className="text-xs text-[var(--muted)]">历史快照不保存明文访问密码</span>
            </div>
            {versionsQuery.isError ? (
              <div className="py-8">
                <EmptyState
                  kind="error"
                  title="加载历史版本失败"
                  description={formatApiError(versionsQuery.error)}
                  action={
                    <Button variant="secondary" onClick={() => void versionsQuery.refetch()}>
                      重试
                    </Button>
                  }
                />
              </div>
            ) : versionsQuery.isLoading ? (
              <div className="py-4" aria-busy="true" aria-label="正在加载历史版本">
                <ListSkeleton rows={3} showAvatar={false} />
              </div>
            ) : (versionsQuery.data ?? []).length === 0 ? (
              <div className="py-8">
                <EmptyState kind="empty" title="暂无历史版本记录" />
              </div>
            ) : (
              <div className="dash-table-frame">
                <table className="dash-table">
                  <thead>
                    <tr>
                      <th>版本号</th>
                      <th>审核状态</th>
                      <th>保存时间</th>
                      <th className="text-right">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(versionsQuery.data ?? []).map((v) => (
                      <tr key={v.id}>
                        <td className="lk-mono font-medium">v{v.version}</td>
                        <td>{formatReviewZh(v.review)}</td>
                        <td className="lk-tabular text-xs text-[var(--muted)]">{formatDateTime(v.created_at)}</td>
                        <td className="text-right">
                          {canEdit && v.version !== resource.version ? (
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={actionPending}
                              onClick={() => {
                                setActionPending(true);
                                void restoreResourceVersion(wid, resource.id, etag, v.version)
                                  .then((updated) => {
                                    queryClient.setQueryData([...basePrefix, "resource", id], updated);
                                    void versionsQuery.refetch();
                                    setFeedback({ tone: "ok", text: `已回退至 v${v.version} 并重新送审。` });
                                  })
                                  .catch((err) => setFeedback({ tone: "danger", text: formatApiError(err) }))
                                  .finally(() => setActionPending(false));
                              }}
                            >
                              回退到此版本
                            </Button>
                          ) : (
                            <span className="text-xs text-[var(--muted)]">当前版本</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        ) : null}

        {tab === "analytics" ? (
          <section className="dash-section">
            <AnalyticsInsightBoard
              workspaceId={wid}
              workspaceSlug={currentWorkspace.slug}
              resourceId={resource.id}
              canExport={false}
            />
          </section>
        ) : null}
      </div>

      <ConfirmDialog
        open={confirmAction !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmAction(null);
        }}
        title={
          confirmAction === "pause"
            ? "确认暂停对外访问？"
            : confirmAction === "resume"
              ? isActivatingDraft
                ? "确认启用并上线资源？"
                : "确认恢复对外访问？"
              : "确认移入回收站？"
        }
        targetName={`${resource.title || resource.slug} (/${resource.slug})`}
        description={
          confirmAction === "pause"
            ? "暂停后，边缘网关将立即停止跳转并向访客展示暂停提示页。"
            : confirmAction === "resume"
              ? "启用后，若该资源已通过安全审核且仍在有效期内，将立即允许访客公开访问。"
              : "移入回收站后将保留 30 天并立即停止对外分发；可随时从回收站恢复至暂停态。"
        }
        reversible={true}
        tone={confirmAction === "resume" ? "default" : "danger"}
        confirmLabel={
          confirmAction === "pause"
            ? "确认暂停"
            : confirmAction === "resume"
              ? isActivatingDraft
                ? "确认启用"
                : "确认恢复"
              : "确认移入回收站"
        }
        pending={actionPending}
        onConfirm={async () => {
          const act = confirmAction;
          setConfirmAction(null);
          if (act === "pause") {
            await applyPatch({ status: "paused" }, "已暂停对外访问。");
          } else if (act === "resume") {
            await applyPatch(
              { status: "active" },
              isActivatingDraft ? "资源已启用上线。" : "已恢复对外访问。",
            );
          } else if (act === "delete") {
            setActionPending(true);
            try {
              await deleteResource(wid, resource.id, etag);
              await navigate({ to: "/w/$slug/trash", params: { slug: currentWorkspace.slug } });
            } catch (err) {
              setFeedback({ tone: "danger", text: formatApiError(err) });
            } finally {
              setActionPending(false);
            }
          }
        }}
      />

      {qrOpen ? (
        <QrCodeModal
          open={true}
          onClose={() => setQrOpen(false)}
          shortUrl={resource.short_url}
          slug={resource.slug}
        />
      ) : null}
    </DashboardShell>
  );
}
