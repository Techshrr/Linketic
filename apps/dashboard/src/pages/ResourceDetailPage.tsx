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
    patch.routing_rules = mergeRoutingRulesUtm(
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
    ) as Parameters<typeof patchResource>[3]["routing_rules"];
    await applyPatch(patch, "访问与路由设置已保存。");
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

                <div>
                  <Button type="submit" variant="primary" disabled={!canEdit} pending={actionPending}>
                    保存访问与路由策略
                  </Button>
                </div>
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
