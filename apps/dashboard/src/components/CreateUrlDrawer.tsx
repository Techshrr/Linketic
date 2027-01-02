import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Alert,
  Button,
  CopyField,
  Field,
  Icon,
  Select,
  StatusBadge,
  TextInput,
  X,
} from "@linketic/ui";
import {
  ApiError,
  createIdempotencyKey,
  createUrlResource,
  fetchResourceDetail,
  fetchWorkspaceDomains,
  formatApiError,
  type ResourceDetail,
} from "../lib/api";
import {
  createUtmTemplate,
  deleteUtmTemplate,
  listUtmTemplates,
  type UtmFields,
} from "../lib/apiM3";
import {
  buildUtmFields,
  flattenPagesById,
  formatLoadedCountLabel,
  hasAnyUtmField,
  utmFormFromFields,
} from "../lib/utmAndHooks";
import { buildScopePrefix, useScope } from "../lib/scope";
import { getResourceStatusMeta, normalizeSlugPreview } from "../lib/resourceStatus";
import { useAuth } from "../lib/auth";
import { getEdgeTestUrl } from "../lib/meta";
import { getRuntimeConfig } from "../lib/runtimeConfig";

export interface CreateUrlDrawerProps {
  open: boolean;
  onClose: () => void;
  workspaceId: string;
  workspaceSlug: string;
  workspaceName?: string;
  initialTargetUrl?: string;
  fromHandoff?: boolean;
  onCreated?: (resource: ResourceDetail) => void;
}

export function CreateUrlDrawer({
  open,
  onClose,
  workspaceId,
  workspaceSlug,
  workspaceName,
  initialTargetUrl = "",
  fromHandoff = false,
  onCreated,
}: CreateUrlDrawerProps) {
  const { scope } = useScope();
  const { meta } = useAuth();
  const queryClient = useQueryClient();
  const [targetUrl, setTargetUrl] = useState(initialTargetUrl);
  const [slug, setSlug] = useState("");
  const [title, setTitle] = useState("");
  const [domainId, setDomainId] = useState("");
  const [selectedUtmId, setSelectedUtmId] = useState("");
  const [utmSource, setUtmSource] = useState("");
  const [utmMedium, setUtmMedium] = useState("");
  const [utmCampaign, setUtmCampaign] = useState("");
  const [utmTerm, setUtmTerm] = useState("");
  const [utmContent, setUtmContent] = useState("");
  const [newUtmName, setNewUtmName] = useState("");
  const [utmSaving, setUtmSaving] = useState(false);
  const [utmNotice, setUtmNotice] = useState<{ tone: "ok" | "warn" | "danger"; text: string } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [created, setCreated] = useState<ResourceDetail | null>(null);
  const idempotencyKeyRef = useRef<string>(createIdempotencyKey());
  const firstInputId = "create-url-target-input";

  const domainsQuery = useQuery({
    queryKey: [...buildScopePrefix({ ...scope, workspaceId }), "domains"],
    queryFn: ({ signal }) => fetchWorkspaceDomains(workspaceId, signal),
    enabled: open && Boolean(workspaceId),
    staleTime: 60_000,
  });

  const utmTemplatesQuery = useInfiniteQuery({
    queryKey: [...buildScopePrefix({ ...scope, workspaceId }), "utm-templates"],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      listUtmTemplates(workspaceId, { cursor: pageParam, limit: 50 }, signal),
    getNextPageParam: (lastPage) => lastPage.next_cursor ?? undefined,
    enabled: open && Boolean(workspaceId),
    staleTime: 60_000,
  });

  const utmTemplates = useMemo(
    () => flattenPagesById(utmTemplatesQuery.data?.pages),
    [utmTemplatesQuery.data?.pages],
  );
  const utmCountLabel = formatLoadedCountLabel(
    utmTemplates.length,
    "个模板",
    Boolean(utmTemplatesQuery.hasNextPage),
  );

  const shortDomains = (domainsQuery.data ?? []).filter(
    (d) => d.purpose === "short" && d.state === "active",
  );

  // 随工作空间切换重置域名、草稿与 UTM 模板选择
  useEffect(() => {
    setDomainId("");
    setTargetUrl("");
    setSlug("");
    setTitle("");
    setError(null);
    setFieldErrors({});
    setCreated(null);
    setSelectedUtmId("");
    setUtmSource("");
    setUtmMedium("");
    setUtmCampaign("");
    setUtmTerm("");
    setUtmContent("");
    setNewUtmName("");
    setUtmNotice(null);
  }, [workspaceId]);

  // 打开抽屉时重置表单状态与新的幂等键；若来自 handoff 则仅预填，绝不自动提交
  useEffect(() => {
    if (!open) return;
    idempotencyKeyRef.current = createIdempotencyKey();
    setTargetUrl(initialTargetUrl);
    setSlug("");
    setTitle("");
    setSelectedUtmId("");
    setUtmSource("");
    setUtmMedium("");
    setUtmCampaign("");
    setUtmTerm("");
    setUtmContent("");
    setNewUtmName("");
    setUtmNotice(null);
    setError(null);
    setFieldErrors({});
    setCreated(null);
    const focusTimer = window.setTimeout(() => document.getElementById(firstInputId)?.focus(), 60);
    return () => window.clearTimeout(focusTimer);
  }, [open, initialTargetUrl]);

  // 自动选择运行时配置的默认公共短域（否则首个可用短域）
  useEffect(() => {
    if (!open || domainId) return;
    if (shortDomains.length === 0) return;
    const preferredHost = getRuntimeConfig().shortHost?.toLowerCase();
    const preferred =
      (preferredHost ? shortDomains.find((d) => d.hostname.toLowerCase() === preferredHost) : undefined) ??
      shortDomains[0];
    if (preferred) setDomainId(preferred.id);
  }, [open, domainId, shortDomains]);

  // ESC 关闭抽屉
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  // 创建后若处于审核中，自动每 1.5s 轮询详情直到有最终审核结果
  useEffect(() => {
    if (!open || !created || created.review !== "pending") return;
    let cancelled = false;
    const timer = window.setInterval(async () => {
      try {
        const next = await fetchResourceDetail(workspaceId, created.id);
        if (!cancelled) {
          setCreated(next.data);
          if (next.data.review !== "pending") {
            void queryClient.invalidateQueries({
              queryKey: [...buildScopePrefix({ ...scope, workspaceId }), "resources"],
            });
          }
        }
      } catch {
        // 忽略偶发轮询失败，下次重试
      }
    }, 1500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [open, created, workspaceId, queryClient, scope]);

  if (!open) return null;

  const selectedDomain = shortDomains.find((d) => d.id === domainId);
  const slugPreview = normalizeSlugPreview(slug);

  const clearUtmParams = () => {
    setSelectedUtmId("");
    setUtmSource("");
    setUtmMedium("");
    setUtmCampaign("");
    setUtmTerm("");
    setUtmContent("");
    setUtmNotice(null);
    idempotencyKeyRef.current = createIdempotencyKey();
  };

  const resetForAnother = () => {
    idempotencyKeyRef.current = createIdempotencyKey();
    setTargetUrl("");
    setSlug("");
    setTitle("");
    setSelectedUtmId("");
    setUtmSource("");
    setUtmMedium("");
    setUtmCampaign("");
    setUtmTerm("");
    setUtmContent("");
    setNewUtmName("");
    setUtmNotice(null);
    setError(null);
    setFieldErrors({});
    setCreated(null);
    window.setTimeout(() => document.getElementById(firstInputId)?.focus(), 60);
  };

  const buildCurrentUtmFields = (): UtmFields =>
    buildUtmFields({
      source: utmSource,
      medium: utmMedium,
      campaign: utmCampaign,
      term: utmTerm,
      content: utmContent,
    });

  const handleSaveUtmTemplate = async () => {
    const name = newUtmName.trim();
    const fields = buildCurrentUtmFields();
    if (!name) {
      setUtmNotice({ tone: "warn", text: "请先输入模板名称。" });
      return;
    }
    if (!hasAnyUtmField(fields)) {
      setUtmNotice({ tone: "warn", text: "请至少填写一项 UTM 参数后再保存为模板。" });
      return;
    }
    setUtmSaving(true);
    setUtmNotice(null);
    try {
      const createdTpl = await createUtmTemplate(workspaceId, { name, fields });
      setNewUtmName("");
      setSelectedUtmId(createdTpl.id);
      await utmTemplatesQuery.refetch();
      setUtmNotice({ tone: "ok", text: `已保存 UTM 模板「${createdTpl.name}」。` });
    } catch (err) {
      setUtmNotice({ tone: "danger", text: formatApiError(err) });
    } finally {
      setUtmSaving(false);
    }
  };

  const handleDeleteUtmTemplate = async () => {
    if (!selectedUtmId) return;
    setUtmSaving(true);
    setUtmNotice(null);
    try {
      await deleteUtmTemplate(workspaceId, selectedUtmId);
      setSelectedUtmId("");
      await utmTemplatesQuery.refetch();
      setUtmNotice({ tone: "ok", text: "已删除所选 UTM 模板。" });
    } catch (err) {
      setUtmNotice({ tone: "danger", text: formatApiError(err) });
    } finally {
      setUtmSaving(false);
    }
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    setFieldErrors({});

    const trimmedUrl = targetUrl.trim();
    if (!trimmedUrl || !/^https?:\/\//i.test(trimmedUrl)) {
      setFieldErrors({ target_url: "请输入以 http:// 或 https:// 开头的完整目标网址。" });
      return;
    }
    if (!domainId) {
      setFieldErrors({ domain_id: "请选择一个可用的短网址域名。" });
      return;
    }
    if (slug.trim() && (slugPreview.length < 2 || slugPreview.length > 128)) {
      setFieldErrors({ slug: "自定义别名长度需为 2–128 位小写字母、数字、下划线或连字符。" });
      return;
    }

    const utmFields = buildCurrentUtmFields();
    const hasUtm = hasAnyUtmField(utmFields);

    setSubmitting(true);
    try {
      const result = await createUrlResource(
        workspaceId,
        {
          domain_id: domainId,
          target_url: trimmedUrl,
          ...(slugPreview ? { slug: slugPreview } : {}),
          ...(title.trim() ? { title: title.trim() } : {}),
          ...(hasUtm ? { routing_rules: { utm: utmFields } } : {}),
        },
        idempotencyKeyRef.current,
      );
      setCreated(result.data);
      void queryClient.invalidateQueries({
        queryKey: [...buildScopePrefix({ ...scope, workspaceId }), "resources"],
      });
      onCreated?.(result.data);
    } catch (err) {
      setError(formatApiError(err));
      if (err instanceof ApiError && err.fieldErrors) {
        setFieldErrors(err.fieldErrors);
      }
      // 409 冲突允许用户修改别名后以新幂等键重新提交
      if (err instanceof ApiError && (err.status === 409 || err.status === 422)) {
        idempotencyKeyRef.current = createIdempotencyKey();
      }
    } finally {
      setSubmitting(false);
    }
  };

  const statusMeta = created ? getResourceStatusMeta(created) : null;

  return (
    <div
      className="dash-drawer-layer"
      role="dialog"
      aria-modal="true"
      aria-labelledby="create-url-drawer-title"
    >
      <div className="dash-drawer-scrim" onClick={onClose} aria-hidden="true" />
      <div className="dash-drawer-panel">
        <header className="flex items-center justify-between gap-3 border-b border-[var(--line)] px-5 py-4">
          <div className="min-w-0">
            <h2 id="create-url-drawer-title" className="text-lg font-semibold text-[var(--fg)]">
              {created ? "短网址已创建" : "新建短网址"}
            </h2>
            <p className="truncate text-xs text-[var(--muted)]">
              目标空间：<span className="font-medium text-[var(--fg)]">{workspaceName || workspaceSlug}</span> · 提交后需经安全审核才可公开访问
            </p>
          </div>
          <button
            type="button"
            className="lk-icon-btn"
            onClick={onClose}
            aria-label="关闭抽屉"
          >
            <X size={20} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </header>

        <div className="flex-1 overflow-y-auto px-5 py-5">
          {created && statusMeta ? (
            <div className="space-y-5">
              <div className="flex items-center gap-2">
                <StatusBadge
                  tone={statusMeta.tone}
                  icon={statusMeta.icon}
                  label={statusMeta.label}
                  reason={statusMeta.reason}
                />
              </div>

              {created.review === "pending" ? (
                <Alert tone="warn" title="安全审核中，通过前尚不可公开访问">
                  系统正在自动核查目标地址安全性，通常几秒内完成。审核通过前请勿将此地址对外分发；本页正在自动刷新状态。
                </Alert>
              ) : statusMeta.publiclyShareable ? (
                <div className="space-y-4">
                  <Alert tone="ok" title="审核已通过，短链已生效">
                    现在可以复制短地址对外分享，或直接点击下方按钮测试跳转。
                  </Alert>
                  <CopyField
                    label="公开短网址"
                    value={created.short_url}
                    helperText="访客访问后将由边缘网关执行 302 跳转"
                  />
                  <div className="flex flex-wrap gap-2">
                    <a
                      href={created.short_url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="lk-btn lk-btn-secondary no-underline"
                    >
                      <Icon name="external" size="inline" />
                      <span>打开测试</span>
                    </a>
                    {(() => {
                      const edgeUrl = getEdgeTestUrl(created.slug, meta);
                      return edgeUrl ? (
                        <a
                          href={edgeUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="lk-btn lk-btn-ghost no-underline"
                          title="边缘网关跳转测试地址"
                        >
                          <span>网关跳转测试</span>
                        </a>
                      ) : null;
                    })()}
                  </div>
                </div>
              ) : (
                <Alert tone="danger" title={`当前状态：${statusMeta.label}`}>
                  {statusMeta.reason ?? "该资源目前不可公开访问，请进入详情页查看处理说明。"}
                </Alert>
              )}

              <div className="rounded-[var(--radius-control)] border border-[var(--line)] bg-[var(--surface-subtle)] p-3.5 text-sm">
                <div className="flex justify-between gap-3 py-1">
                  <span className="text-[var(--muted)]">短别名</span>
                  <span className="lk-mono font-medium text-[var(--fg)]">{created.slug}</span>
                </div>
                <div className="flex justify-between gap-3 py-1">
                  <span className="text-[var(--muted)]">目标地址</span>
                  <span className="lk-mono max-w-[65%] truncate text-[var(--fg)]">
                    {created.target_url ?? "—"}
                  </span>
                </div>
                <div className="flex justify-between gap-3 py-1">
                  <span className="text-[var(--muted)]">版本</span>
                  <span className="lk-tabular lk-mono text-[var(--fg)]">v{created.version}</span>
                </div>
              </div>

              <div className="flex flex-wrap gap-2 pt-2">
                <Link
                  to="/w/$slug/resources/$id"
                  params={{ slug: workspaceSlug, id: created.id }}
                  onClick={onClose}
                  className="lk-btn lk-btn-primary no-underline"
                >
                  查看详情与控制
                </Link>
                <Button variant="secondary" onClick={resetForAnother}>
                  再建一条
                </Button>
                <Button variant="ghost" onClick={onClose}>
                  返回列表
                </Button>
              </div>
            </div>
          ) : (
            <form id="create-url-form" className="space-y-4" onSubmit={handleSubmit} noValidate>
              {fromHandoff ? (
                <Alert tone="info" title="已恢复来自官网的草稿">
                  请确认目标网址、域名与别名后再点击「创建短网址」。系统不会自动发布草稿。
                </Alert>
              ) : null}

              {error ? (
                <Alert tone="danger" title="创建失败">
                  {error}
                </Alert>
              ) : null}

              <Field
                label="目标网址"
                required
                error={fieldErrors.target_url}
                help="仅支持 http:// 或 https:// 公开网址，禁止包含账号密码段或内网地址"
              >
                {(props) => (
                  <TextInput
                    {...props}
                    id={firstInputId}
                    type="url"
                    inputMode="url"
                    placeholder="https://example.com/your-long-url"
                    value={targetUrl}
                    onChange={(e) => {
                      setTargetUrl(e.target.value);
                      idempotencyKeyRef.current = createIdempotencyKey();
                    }}
                  />
                )}
              </Field>

              <Field
                label="短网址域名"
                required
                error={fieldErrors.domain_id}
                help={domainsQuery.isLoading ? "正在加载可用域名…" : "公共短域由平台维护，仅限已验证账号公开分发"}
              >
                {(props) => (
                  <Select
                    {...props}
                    value={domainId}
                    onChange={(e) => {
                      setDomainId(e.target.value);
                      idempotencyKeyRef.current = createIdempotencyKey();
                    }}
                    disabled={domainsQuery.isLoading || shortDomains.length === 0}
                  >
                    {shortDomains.length === 0 ? (
                      <option value="">暂无可用短域</option>
                    ) : (
                      shortDomains.map((d) => (
                        <option key={d.id} value={d.id}>
                          {d.hostname}
                          {d.shared ? "（公共短域）" : "（私有域名）"}
                        </option>
                      ))
                    )}
                  </Select>
                )}
              </Field>

              <Field
                label="自定义别名（可选）"
                error={fieldErrors.slug}
                help="留空将自动生成 8 位随机短码；仅允许小写字母、数字、下划线和连字符"
              >
                {(props) => (
                  <div className="space-y-1.5">
                    <TextInput
                      {...props}
                      placeholder="例如：launch-2026"
                      value={slug}
                      onChange={(e) => {
                        setSlug(e.target.value);
                        idempotencyKeyRef.current = createIdempotencyKey();
                      }}
                    />
                    {slug.trim() ? (
                      <p className="text-xs text-[var(--muted)]">
                        规范化预览：
                        <span className="lk-mono ml-1 font-medium text-[var(--fg)]">
                          {selectedDomain ? `https://${selectedDomain.hostname}/` : "/"}
                          {slugPreview || "（无效字符已忽略）"}
                        </span>
                      </p>
                    ) : null}
                  </div>
                )}
              </Field>

              <Field label="标题备注（可选）" error={fieldErrors.title}>
                {(props) => (
                  <TextInput
                    {...props}
                    placeholder="用于列表检索，例如：发布会官网"
                    value={title}
                    onChange={(e) => {
                      setTitle(e.target.value);
                      idempotencyKeyRef.current = createIdempotencyKey();
                    }}
                  />
                )}
              </Field>

              <div className="space-y-3 border-t border-[var(--line)] pt-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-semibold text-[var(--fg)]">UTM 追踪参数与模板（可选）</span>
                    {!utmTemplatesQuery.isLoading && !utmTemplatesQuery.isError ? (
                      <span className="lk-tabular text-xs text-[var(--muted)]">{utmCountLabel}</span>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-3">
                    {selectedUtmId || utmSource || utmMedium || utmCampaign || utmTerm || utmContent ? (
                      <button
                        type="button"
                        disabled={utmSaving}
                        onClick={clearUtmParams}
                        className="text-xs text-[var(--muted)] hover:text-[var(--fg)] hover:underline disabled:opacity-50"
                      >
                        清空参数
                      </button>
                    ) : null}
                    {utmTemplates.length > 0 && selectedUtmId ? (
                      <button
                        type="button"
                        disabled={utmSaving}
                        onClick={() => void handleDeleteUtmTemplate()}
                        className="text-xs text-[var(--danger)] hover:underline disabled:opacity-50"
                      >
                        删除所选模板
                      </button>
                    ) : null}
                  </div>
                </div>

                {utmNotice ? <Alert tone={utmNotice.tone}>{utmNotice.text}</Alert> : null}

                {utmTemplatesQuery.isError && utmTemplates.length === 0 ? (
                  <Alert tone="danger">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>加载 UTM 模板失败：{formatApiError(utmTemplatesQuery.error)}</span>
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        onClick={() => void utmTemplatesQuery.refetch()}
                      >
                        重试
                      </Button>
                    </div>
                  </Alert>
                ) : null}

                <div className="space-y-2">
                  <Field label="快捷套用模板">
                    {(props) => (
                      <Select
                        {...props}
                        value={selectedUtmId}
                        disabled={utmTemplatesQuery.isLoading || utmTemplates.length === 0}
                        onChange={(e) => {
                          const nextId = e.target.value;
                          setSelectedUtmId(nextId);
                          idempotencyKeyRef.current = createIdempotencyKey();
                          const hit = utmTemplates.find((tpl) => tpl.id === nextId);
                          if (hit) {
                            const filled = utmFormFromFields(hit.fields);
                            setUtmSource(filled.source);
                            setUtmMedium(filled.medium);
                            setUtmCampaign(filled.campaign);
                            setUtmTerm(filled.term);
                            setUtmContent(filled.content);
                          }
                        }}
                      >
                        <option value="">
                          {utmTemplatesQuery.isLoading
                            ? "正在加载模板…"
                            : utmTemplates.length === 0
                              ? "暂无已保存模板"
                              : "手动填写 / 选择已有模板…"}
                        </option>
                        {utmTemplates.map((tpl) => (
                          <option key={tpl.id} value={tpl.id}>
                            {tpl.name}
                          </option>
                        ))}
                      </Select>
                    )}
                  </Field>

                  {utmTemplatesQuery.isFetchNextPageError && utmTemplates.length > 0 ? (
                    <Alert tone="danger">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span>加载更多模板失败：{formatApiError(utmTemplatesQuery.error)}</span>
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          onClick={() => void utmTemplatesQuery.fetchNextPage()}
                        >
                          重试加载
                        </Button>
                      </div>
                    </Alert>
                  ) : null}

                  {utmTemplatesQuery.hasNextPage ? (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs text-[var(--muted)]">
                        下拉列表仅包含当前已加载分页，如需查找更早模板请继续加载。
                      </span>
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        pending={utmTemplatesQuery.isFetchingNextPage}
                        loadingLabel="加载中…"
                        onClick={() => void utmTemplatesQuery.fetchNextPage()}
                      >
                        加载更多模板
                      </Button>
                    </div>
                  ) : null}
                </div>

                <div className="grid gap-2.5 sm:grid-cols-3">
                  <Field label="Source（来源）">
                    {(props) => (
                      <TextInput
                        {...props}
                        placeholder="wechat"
                        value={utmSource}
                        onChange={(e) => {
                          setUtmSource(e.target.value);
                          idempotencyKeyRef.current = createIdempotencyKey();
                        }}
                      />
                    )}
                  </Field>
                  <Field label="Medium（媒介）">
                    {(props) => (
                      <TextInput
                        {...props}
                        placeholder="social"
                        value={utmMedium}
                        onChange={(e) => {
                          setUtmMedium(e.target.value);
                          idempotencyKeyRef.current = createIdempotencyKey();
                        }}
                      />
                    )}
                  </Field>
                  <Field label="Campaign（活动）">
                    {(props) => (
                      <TextInput
                        {...props}
                        placeholder="launch"
                        value={utmCampaign}
                        onChange={(e) => {
                          setUtmCampaign(e.target.value);
                          idempotencyKeyRef.current = createIdempotencyKey();
                        }}
                      />
                    )}
                  </Field>
                </div>

                <div className="grid gap-2.5 sm:grid-cols-2">
                  <Field label="Term（关键词，选填）">
                    {(props) => (
                      <TextInput
                        {...props}
                        placeholder="short-link"
                        value={utmTerm}
                        onChange={(e) => {
                          setUtmTerm(e.target.value);
                          idempotencyKeyRef.current = createIdempotencyKey();
                        }}
                      />
                    )}
                  </Field>
                  <Field label="Content（内容，选填）">
                    {(props) => (
                      <TextInput
                        {...props}
                        placeholder="banner-a"
                        value={utmContent}
                        onChange={(e) => {
                          setUtmContent(e.target.value);
                          idempotencyKeyRef.current = createIdempotencyKey();
                        }}
                      />
                    )}
                  </Field>
                </div>

                <div className="flex items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <TextInput
                      aria-label="新 UTM 模板名称"
                      placeholder="保存当前参数为模板（填写模板名）"
                      value={newUtmName}
                      onChange={(e) => setNewUtmName(e.target.value)}
                    />
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    pending={utmSaving}
                    loadingLabel="保存中…"
                    onClick={() => void handleSaveUtmTemplate()}
                  >
                    存为模板
                  </Button>
                </div>
              </div>
            </form>
          )}
        </div>

        {!created ? (
          <footer className="flex items-center justify-end gap-2 border-t border-[var(--line)] px-5 py-4">
            <Button variant="secondary" onClick={onClose} disabled={submitting}>
              取消
            </Button>
            <Button
              type="submit"
              form="create-url-form"
              variant="primary"
              pending={submitting}
              loadingLabel="正在创建…"
              disabled={shortDomains.length === 0}
            >
              创建短网址
            </Button>
          </footer>
        ) : null}
      </div>
    </div>
  );
}
