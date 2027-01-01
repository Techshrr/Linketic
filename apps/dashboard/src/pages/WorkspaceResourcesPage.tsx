import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import {
  Alert,
  Button,
  CopyField,
  DataTable,
  EmptyState,
  Icon,
  InlineCopyLink,
  Select,
  StatusBadge,
  TableSkeleton,
  TextInput,
  type DataTableColumn,
  useFeedback,
} from "@linketic/ui";
import { DashboardShell, ResourcesSubtabs } from "../components/DashboardShell";
import { CreateUrlDrawer } from "../components/CreateUrlDrawer";
import { CsvImportModal } from "../components/CsvImportModal";
import { QrCodeModal } from "../components/QrCodeModal";
import {
  ApiError,
  clearPendingHandoffTicket,
  fetchWorkspaceDomains,
  formatApiError,
  readPendingHandoffTicket,
  redeemHandoffTicket,
  type ResourceItem,
} from "../lib/api";
import {
  batchResourcesAction,
  createFolder,
  createTag,
  deleteFolder,
  deleteTag,
  editFolder,
  getWorkspaceJob,
  listFolders,
  listTags,
  queryWorkspaceResources,
} from "../lib/apiM3";
import { useAuth } from "../lib/auth";
import { buildScopePrefix, useScope } from "../lib/scope";
import { formatDateTime, formatRoleLabel, getResourceStatusMeta } from "../lib/resourceStatus";
import { formatJobStateZh, getEdgeTestUrl } from "../lib/meta";

export interface WorkspaceResourcesPageProps {
  mode?: "all" | "links";
}

export function WorkspaceLinksPage() {
  return <WorkspaceResourcesPage mode="links" />;
}

export function WorkspaceResourcesPage({ mode = "all" }: WorkspaceResourcesPageProps = {}) {
  const isLinksMode = mode === "links";
  const pageTitle = isLinksMode ? "短链接" : "全部资源";
  const pageLabel = isLinksMode ? "短链接" : "全部资源";
  const { slug = "" } = useParams({ strict: false }) as { slug?: string };
  const searchParams = useSearch({ strict: false }) as { handoff?: string };
  const navigate = useNavigate();
  const { user, workspaces, loading: authLoading, meta: publicMeta } = useAuth();
  const { scope, setWorkspaceScope } = useScope();

  const [rawKeyword, setRawKeyword] = useState("");
  const [debouncedKeyword, setDebouncedKeyword] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [kindFilter, setKindFilter] = useState<"" | "url" | "file" | "text" | "bio">(
    isLinksMode ? "url" : "",
  );
  const effectiveKindFilter: "" | "url" | "file" | "text" | "bio" = isLinksMode
    ? "url"
    : kindFilter;
  const [domainFilter, setDomainFilter] = useState("");
  const [tagFilter, setTagFilter] = useState("");
  const [folderFilter, setFolderFilter] = useState("");
  const [cursorStack, setCursorStack] = useState<string[]>([]);
  const [currentCursor, setCurrentCursor] = useState<string | undefined>(undefined);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [batchPending, setBatchPending] = useState(false);
  const [batchNotice, setBatchNotice] = useFeedback<{ tone: "ok" | "warn" | "danger"; text: string }>();

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [handoffTargetUrl, setHandoffTargetUrl] = useState("");
  const [handoffNotice, setHandoffNotice] = useState<string | null>(null);
  const [handoffError, setHandoffError] = useState<string | null>(null);
  const redeemedRef = useRef<string | null>(null);

  const [qrTarget, setQrTarget] = useState<ResourceItem | null>(null);
  const [csvOpen, setCsvOpen] = useState(false);
  const [taxonomyOpen, setTaxonomyOpen] = useState(false);
  const [newTagName, setNewTagName] = useState("");
  const [newFolderName, setNewFolderName] = useState("");
  const [editingFolderId, setEditingFolderId] = useState<string | null>(null);
  const [editingFolderName, setEditingFolderName] = useState("");
  const batchPollTimerRef = useRef<number | null>(null);
  const batchPollGenRef = useRef(0);

  const clearBatchPollTimer = () => {
    batchPollGenRef.current += 1;
    if (batchPollTimerRef.current !== null) {
      window.clearTimeout(batchPollTimerRef.current);
      batchPollTimerRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      clearBatchPollTimer();
    };
  }, []);

  const currentWorkspace = useMemo(
    () => workspaces.find((ws) => ws.slug === slug) ?? null,
    [workspaces, slug],
  );

  useEffect(() => {
    clearBatchPollTimer();
    setWorkspaceScope({
      workspaceId: currentWorkspace?.id ?? null,
      workspaceSlug: slug,
    });
    setRawKeyword("");
    setDebouncedKeyword("");
    setStatusFilter("");
    if (!isLinksMode) setKindFilter("");
    setDomainFilter("");
    setTagFilter("");
    setFolderFilter("");
    setCursorStack([]);
    setCurrentCursor(undefined);
    setSelectedIds(new Set());
    setBatchNotice(null);
    setDrawerOpen(false);
    setHandoffTargetUrl("");
    setHandoffNotice(null);
    setHandoffError(null);
    redeemedRef.current = null;
    setQrTarget(null);
    setCsvOpen(false);
    setTaxonomyOpen(false);
    setNewTagName("");
    setNewFolderName("");
    setEditingFolderId(null);
    setEditingFolderName("");
  }, [currentWorkspace?.id, slug, isLinksMode, setWorkspaceScope, setBatchNotice]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedKeyword(rawKeyword.trim());
      setCursorStack([]);
      setCurrentCursor(undefined);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [rawKeyword]);

  const wid = currentWorkspace?.id;
  const basePrefix = buildScopePrefix({ ...scope, workspaceId: wid ?? null });

  const domainsQuery = useQuery({
    queryKey: [...basePrefix, "domains"],
    queryFn: ({ signal }) => fetchWorkspaceDomains(wid as string, signal),
    enabled: Boolean(user && wid),
  });

  const tagsQuery = useQuery({
    queryKey: [...basePrefix, "tags"],
    queryFn: ({ signal }) => listTags(wid as string, signal),
    enabled: Boolean(user && wid),
  });

  const foldersQuery = useQuery({
    queryKey: [...basePrefix, "folders"],
    queryFn: ({ signal }) => listFolders(wid as string, signal),
    enabled: Boolean(user && wid),
  });

  const resourcesQuery = useQuery({
    queryKey: [
      ...basePrefix,
      "resources",
      {
        q: debouncedKeyword,
        kind: effectiveKindFilter,
        status: statusFilter,
        domain_id: domainFilter,
        tag: tagFilter,
        folder_id: folderFilter,
        cursor: currentCursor ?? "",
      },
    ],
    queryFn: ({ signal }) =>
      queryWorkspaceResources(
        wid as string,
        {
          q: debouncedKeyword || undefined,
          resource_type: effectiveKindFilter || undefined,
          status: statusFilter || undefined,
          domain_id: domainFilter || undefined,
          tag_id: tagFilter || undefined,
          folder_id: folderFilter || undefined,
          cursor: currentCursor,
          limit: 20,
        },
        signal,
      ),
    enabled: Boolean(user && wid),
    refetchInterval: (query) => {
      const items = query.state.data?.items ?? [];
      return items.some((item) => item.review === "pending") ? 2000 : false;
    },
  });

  // 登录后自动兑换待处理的官网 handoff 票据（仅预填新建抽屉，绝不自动提交发布）
  useEffect(() => {
    if (!user || !wid) return;
    const ticket =
      (typeof searchParams.handoff === "string" && searchParams.handoff.trim() !== "1"
        ? searchParams.handoff.trim()
        : null) ?? readPendingHandoffTicket();
    if (!ticket || redeemedRef.current === ticket) return;
    redeemedRef.current = ticket;

    let cancelled = false;
    void (async () => {
      setHandoffError(null);
      try {
        const redeemed = await redeemHandoffTicket(ticket);
        clearPendingHandoffTicket();
        if (window.location.search.includes("handoff=")) {
          window.history.replaceState({}, document.title, window.location.pathname);
        }
        if (!cancelled) {
          setHandoffTargetUrl(redeemed.target_url);
          setHandoffNotice("已从官网恢复待确认草稿，确认后点击「创建短网址」才会提交审核。");
          setDrawerOpen(true);
        }
      } catch (err) {
        clearPendingHandoffTicket();
        if (window.location.search.includes("handoff=")) {
          window.history.replaceState({}, document.title, window.location.pathname);
        }
        if (!cancelled) {
          setHandoffError(`草稿票据无法兑换：${formatApiError(err)}`);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [user, wid, searchParams.handoff]);

  if (authLoading) {
    return (
      <DashboardShell title={pageTitle} subtitle={`工作空间：${slug}`}>
        <TableSkeleton rows={6} cols={5} />
      </DashboardShell>
    );
  }

  if (!user) {
    return (
      <DashboardShell title={pageTitle} subtitle={`工作空间：${slug}`}>
        <div className="py-10 sm:py-14">
          <EmptyState
            kind="forbidden"
            title={`请先登录以访问${pageLabel}`}
            description="所有工作空间与资源列表均需经服务端会话校验后加载。"
            action={
              <Button variant="primary" onClick={() => void navigate({ to: "/login" })}>
                前往登录
              </Button>
            }
          />
        </div>
      </DashboardShell>
    );
  }

  if (!currentWorkspace || !wid) {
    return (
      <DashboardShell title={pageTitle} subtitle={`工作空间：${slug}`}>
        <div className="py-10 sm:py-14">
          <EmptyState
            kind="forbidden"
            title="未找到该工作空间或无权访问"
            description={`当前账号没有访问工作空间「${slug}」的成员权限。所有越权请求均由服务端拒绝。`}
            action={
              workspaces[0] ? (
                <Link
                  to={isLinksMode ? "/w/$slug/links" : "/w/$slug/resources"}
                  params={{ slug: workspaces[0].slug }}
                  className="lk-btn lk-btn-primary no-underline"
                >
                  前往 {workspaces[0].name}
                </Link>
              ) : (
                <Link to="/" className="lk-btn lk-btn-secondary no-underline">
                  返回控制台概览
                </Link>
              )
            }
          />
        </div>
      </DashboardShell>
    );
  }

  const items = resourcesQuery.data?.items ?? [];
  const nextCursor = resourcesQuery.data?.next_cursor ?? null;
  const hasFilters = Boolean(
    debouncedKeyword ||
      (!isLinksMode && kindFilter) ||
      statusFilter ||
      domainFilter ||
      tagFilter ||
      folderFilter,
  );
  const canWrite = currentWorkspace.role !== "viewer";

  const runBatch = async (action: "pause" | "resume" | "delete", ids: string[], clear: () => void) => {
    setBatchPending(true);
    setBatchNotice(null);
    try {
      const job = await batchResourcesAction(wid, ids, action);
      const label = action === "pause" ? "暂停" : action === "resume" ? "恢复" : "移入回收站";
      setBatchNotice({
        tone: "ok",
        text: `已提交批量${label}（共 ${ids.length} 项）。`,
      });
      clear();
      // 受控有限次轮询作业完成态并刷新列表（切空间或卸载时立即清理）
      clearBatchPollTimer();
      const pollGen = batchPollGenRef.current;
      let attempts = 0;
      const maxAttempts = 10;
      const pollBatch = () => {
        if (batchPollGenRef.current !== pollGen) return;
        attempts += 1;
        void getWorkspaceJob(wid, job.id)
          .then((latest) => {
            if (batchPollGenRef.current !== pollGen) return;
            if (
              latest.state === "succeeded" ||
              latest.state === "failed" ||
              latest.state === "cancelled"
            ) {
              setBatchNotice({
                tone: latest.state === "succeeded" ? "ok" : "warn",
                text:
                  latest.state === "succeeded"
                    ? `批量${label}已完成。`
                    : `批量${label}未全部完成（${formatJobStateZh(latest.state)}）。`,
              });
              void resourcesQuery.refetch();
              return;
            }
            if (attempts >= maxAttempts) {
              setBatchNotice({
                tone: "warn",
                text: `批量${label}仍在后台处理中（${formatJobStateZh(latest.state)}），请稍后刷新查看最新状态。`,
              });
              void resourcesQuery.refetch();
              return;
            }
            batchPollTimerRef.current = window.setTimeout(pollBatch, 1000);
          })
          .catch(() => {
            if (batchPollGenRef.current !== pollGen) return;
            setBatchNotice({
              tone: "warn",
              text: `批量${label}已提交，但暂时无法同步任务进度，请稍后刷新列表查看最新状态。`,
            });
            void resourcesQuery.refetch();
          });
      };
      batchPollTimerRef.current = window.setTimeout(pollBatch, 900);
    } catch (err) {
      setBatchNotice({ tone: "danger", text: formatApiError(err) });
    } finally {
      setBatchPending(false);
    }
  };

  const renderCopyAction = (item: ResourceItem) => {
    const meta = getResourceStatusMeta(item);
    if (!meta.publiclyShareable) {
      return (
        <span className="text-xs text-[var(--muted)]">
          {item.review === "pending"
            ? "审核中暂不可复制"
            : item.status === "paused"
              ? "已暂停"
              : "不可公开访问"}
        </span>
      );
    }
    return (
      <InlineCopyLink
        value={item.short_url}
        href={getEdgeTestUrl(item.slug, publicMeta) ?? item.short_url}
        ariaLabel={`复制 ${item.slug} 短网址`}
      />
    );
  };

  const columns: DataTableColumn<ResourceItem>[] = [
    {
      key: "title",
      header: "标题 / 别名",
      render: (item) => (
        <div className="min-w-[160px] max-w-[220px]">
          <Link
            to="/w/$slug/resources/$id"
            params={{ slug: currentWorkspace.slug, id: item.id }}
            className="block truncate font-medium text-[var(--fg)] no-underline hover:text-[var(--brand)]"
          >
            {item.title || item.slug}
          </Link>
          <div className="lk-mono truncate text-xs text-[var(--muted)]">/{item.slug}</div>
        </div>
      ),
    },
    {
      key: "short_url",
      header: "短网址",
      render: (item) => <div className="min-w-[180px] max-w-[280px]">{renderCopyAction(item)}</div>,
    },
    {
      key: "status",
      header: "状态",
      render: (item) => {
        const meta = getResourceStatusMeta(item);
        return (
          <StatusBadge
            tone={meta.tone}
            icon={meta.icon}
            label={meta.label}
            reason={meta.reason}
          />
        );
      },
    },
    {
      key: "updated_at",
      header: "更新时间",
      hideable: true,
      numeric: true,
      render: (item) => (
        <span className="lk-tabular whitespace-nowrap text-xs text-[var(--muted)]">
          {formatDateTime(item.updated_at)}
        </span>
      ),
    },
    {
      key: "actions",
      header: "操作",
      align: "right",
      render: (item) => {
        const meta = getResourceStatusMeta(item);
        return (
          <div className="inline-flex items-center gap-1 whitespace-nowrap">
            {meta.publiclyShareable ? (
              <>
                <button
                  type="button"
                  className="lk-btn lk-btn-ghost lk-btn-sm"
                  title="生成本地二维码"
                  aria-label={`为 ${item.slug} 生成二维码`}
                  onClick={() => setQrTarget(item)}
                >
                  <Icon name="qr" size="inline" />
                </button>
                {(() => {
                  const edgeUrl = getEdgeTestUrl(item.slug, publicMeta);
                  return edgeUrl ? (
                    <a
                      href={edgeUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="lk-btn lk-btn-ghost lk-btn-sm no-underline"
                      title="通过边缘网关测试跳转"
                    >
                      <Icon name="external" size="inline" />
                    </a>
                  ) : null;
                })()}
              </>
            ) : null}
            <Link
              to="/w/$slug/resources/$id"
              params={{ slug: currentWorkspace.slug, id: item.id }}
              className="lk-btn lk-btn-secondary lk-btn-sm no-underline"
            >
              详情
            </Link>
          </div>
        );
      },
    },
  ];

  const handleAddTag = async (e: FormEvent) => {
    e.preventDefault();
    if (!newTagName.trim()) return;
    try {
      await createTag(wid, newTagName.trim());
      setNewTagName("");
      await tagsQuery.refetch();
    } catch (err) {
      setBatchNotice({ tone: "danger", text: formatApiError(err) });
    }
  };

  const handleAddFolder = async (e: FormEvent) => {
    e.preventDefault();
    if (!newFolderName.trim()) return;
    try {
      await createFolder(wid, newFolderName.trim());
      setNewFolderName("");
      await foldersQuery.refetch();
    } catch (err) {
      setBatchNotice({ tone: "danger", text: formatApiError(err) });
    }
  };

  return (
    <DashboardShell
      title={pageTitle}
      subtitle={`${currentWorkspace.name}（${formatRoleLabel(currentWorkspace.role)}）`}
      actions={
        <div className="flex w-full flex-col gap-3">
          {!isLinksMode ? <ResourcesSubtabs slug={currentWorkspace.slug} /> : null}
          {/* 顶部操作与开放式多维筛选工具栏：直接落于主画布，仅以底边 1px 细线收束 */}
          <div className="dash-toolbar w-full flex-col items-stretch gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex min-w-0 items-center gap-2 text-xs text-[var(--muted)]">
                <span className="font-medium text-[var(--fg)]">{isLinksMode ? "短链列表" : "资源列表"}</span>
                {hasFilters ? (
                  <button
                    type="button"
                    className="text-xs font-medium text-[var(--brand)] hover:underline"
                    onClick={() => {
                      setRawKeyword("");
                      setDebouncedKeyword("");
                      if (!isLinksMode) setKindFilter("");
                      setStatusFilter("");
                      setDomainFilter("");
                      setTagFilter("");
                      setFolderFilter("");
                    }}
                  >
                    清空筛选
                  </button>
                ) : null}
              </div>

              <div className="flex w-full shrink-0 items-center gap-2 sm:w-auto">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!canWrite}
                  onClick={() => setCsvOpen(true)}
                >
                  CSV 导入
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setTaxonomyOpen((v) => !v)}
                >
                  标签/文件夹
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  leadingIcon="create"
                  className="flex-1 sm:flex-none"
                  disabled={!canWrite}
                  onClick={() => {
                    setHandoffTargetUrl("");
                    setHandoffNotice(null);
                    setDrawerOpen(true);
                  }}
                >
                  {isLinksMode ? "新建短链接" : "新建短网址"}
                </Button>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="w-full min-w-[200px] sm:flex-1 sm:max-w-xs">
                <TextInput
                  type="search"
                  aria-label={isLinksMode ? "搜索短链接" : "搜索资源"}
                  placeholder={isLinksMode ? "搜索短链标题、网址或别名…" : "搜索标题、短网址或别名…"}
                  value={rawKeyword}
                  onChange={(e) => setRawKeyword(e.target.value)}
                />
              </div>

              {!isLinksMode ? (
                <div className="w-[calc(50%-4px)] sm:w-28">
                  <Select
                    aria-label="按类型筛选"
                    value={kindFilter}
                    onChange={(e) => {
                      setKindFilter(e.target.value as "" | "url" | "file" | "text" | "bio");
                      setCursorStack([]);
                      setCurrentCursor(undefined);
                    }}
                  >
                    <option value="">全部类型</option>
                    <option value="url">短网址</option>
                    <option value="file">文件</option>
                    <option value="text">文本</option>
                    <option value="bio">个人主页</option>
                  </Select>
                </div>
              ) : null}

              <div className="w-[calc(50%-4px)] sm:w-32">
                <Select
                  aria-label="按状态筛选"
                  value={statusFilter}
                  onChange={(e) => {
                    setStatusFilter(e.target.value);
                    setCursorStack([]);
                    setCurrentCursor(undefined);
                  }}
                >
                  <option value="">全部状态</option>
                  <option value="active">可公开访问</option>
                  <option value="paused">已暂停</option>
                  <option value="draft">草稿/审核中</option>
                </Select>
              </div>

              <div className="w-[calc(50%-4px)] sm:w-40">
                <Select
                  aria-label="按域名筛选"
                  value={domainFilter}
                  onChange={(e) => {
                    setDomainFilter(e.target.value);
                    setCursorStack([]);
                    setCurrentCursor(undefined);
                  }}
                >
                  <option value="">全部域名</option>
                  {(domainsQuery.data ?? []).map((d) => (
                    <option key={d.id} value={d.id}>{d.hostname}</option>
                  ))}
                </Select>
              </div>

              <div className="w-[calc(50%-4px)] sm:w-32">
                <Select
                  aria-label="按标签筛选"
                  value={tagFilter}
                  onChange={(e) => {
                    setTagFilter(e.target.value);
                    setCursorStack([]);
                    setCurrentCursor(undefined);
                  }}
                >
                  <option value="">全部标签</option>
                  {(tagsQuery.data ?? []).map((t) => (
                    <option key={t.id} value={t.id}>{t.name}</option>
                  ))}
                </Select>
              </div>

              <div className="w-[calc(50%-4px)] sm:w-36">
                <Select
                  aria-label="按文件夹筛选"
                  value={folderFilter}
                  onChange={(e) => {
                    setFolderFilter(e.target.value);
                    setCursorStack([]);
                    setCurrentCursor(undefined);
                  }}
                >
                  <option value="">全部文件夹</option>
                  {(foldersQuery.data ?? []).map((f) => (
                    <option key={f.id} value={f.id}>{f.name}</option>
                  ))}
                </Select>
              </div>
            </div>
          </div>
        </div>
      }
    >
      <div className="space-y-4">
        {taxonomyOpen ? (
          <section className="grid gap-6 border-b border-[var(--line)] pb-6 md:grid-cols-2">
            <div className="space-y-3">
              <h2 className="text-sm font-semibold text-[var(--fg)]">管理标签</h2>
              <form className="flex gap-2" onSubmit={handleAddTag}>
                <TextInput
                  aria-label="新标签名称"
                  placeholder="输入新标签名称"
                  value={newTagName}
                  onChange={(e) => setNewTagName(e.target.value)}
                />
                <Button type="submit" variant="secondary" size="sm" disabled={!canWrite}>
                  添加
                </Button>
              </form>
              <div className="flex flex-wrap gap-1.5">
                {(tagsQuery.data ?? []).length === 0 ? (
                  <span className="text-xs text-[var(--muted)]">暂无标签</span>
                ) : (
                  (tagsQuery.data ?? []).map((t) => (
                    <span
                      key={t.id}
                      className="inline-flex items-center gap-1 rounded-[6px] border border-[var(--line)] bg-[var(--surface-subtle)] px-2.5 py-0.5 text-xs"
                    >
                      <span>{t.name}</span>
                      {canWrite ? (
                        <button
                          type="button"
                          className="text-[var(--muted)] hover:text-[var(--danger)]"
                          aria-label={`删除标签 ${t.name}`}
                          onClick={() =>
                            void deleteTag(wid, t.id)
                              .then(() => tagsQuery.refetch())
                              .catch((err) => setBatchNotice({ tone: "danger", text: formatApiError(err) }))
                          }
                        >
                          ×
                        </button>
                      ) : null}
                    </span>
                  ))
                )}
              </div>
            </div>

            <div className="space-y-3">
              <h2 className="text-sm font-semibold text-[var(--fg)]">管理文件夹</h2>
              <form className="flex gap-2" onSubmit={handleAddFolder}>
                <TextInput
                  aria-label="新文件夹名称"
                  placeholder="输入新文件夹名称"
                  value={newFolderName}
                  onChange={(e) => setNewFolderName(e.target.value)}
                />
                <Button type="submit" variant="secondary" size="sm" disabled={!canWrite}>
                  新建
                </Button>
              </form>
              <div className="flex flex-wrap gap-1.5">
                {(foldersQuery.data ?? []).length === 0 ? (
                  <span className="text-xs text-[var(--muted)]">暂无文件夹</span>
                ) : (
                  (foldersQuery.data ?? []).map((f) => (
                    <span
                      key={f.id}
                      className="inline-flex items-center gap-1 rounded-[6px] border border-[var(--line)] bg-[var(--surface-subtle)] px-2.5 py-0.5 text-xs"
                    >
                      {editingFolderId === f.id ? (
                        <form
                          className="inline-flex items-center gap-1"
                          onSubmit={(ev) => {
                            ev.preventDefault();
                            const trimmed = editingFolderName.trim();
                            if (!trimmed || trimmed === f.name) {
                              setEditingFolderId(null);
                              return;
                            }
                            void editFolder(wid, f.id, trimmed)
                              .then(() => {
                                setEditingFolderId(null);
                                return foldersQuery.refetch();
                              })
                              .catch((err) => setBatchNotice({ tone: "danger", text: formatApiError(err) }));
                          }}
                        >
                          <input
                            type="text"
                            aria-label="编辑文件夹名称"
                            value={editingFolderName}
                            onChange={(e) => setEditingFolderName(e.target.value)}
                            className="w-24 rounded border border-[var(--line)] bg-[var(--surface)] px-1 py-0.5 text-xs text-[var(--fg)]"
                            autoFocus
                          />
                          <button type="submit" className="text-[var(--brand)]">
                            保存
                          </button>
                          <button
                            type="button"
                            className="text-[var(--muted)]"
                            onClick={() => setEditingFolderId(null)}
                          >
                            取消
                          </button>
                        </form>
                      ) : (
                        <>
                          <span>{f.name}</span>
                          {canWrite ? (
                            <>
                              <button
                                type="button"
                                className="text-[var(--muted)] hover:text-[var(--brand)]"
                                aria-label={`重命名文件夹 ${f.name}`}
                                onClick={() => {
                                  setEditingFolderId(f.id);
                                  setEditingFolderName(f.name);
                                }}
                              >
                                ✎
                              </button>
                              <button
                                type="button"
                                className="text-[var(--muted)] hover:text-[var(--danger)]"
                                aria-label={`删除文件夹 ${f.name}`}
                                onClick={() =>
                                  void deleteFolder(wid, f.id)
                                    .then(() => foldersQuery.refetch())
                                    .catch((err) => setBatchNotice({ tone: "danger", text: formatApiError(err) }))
                                }
                              >
                                ×
                              </button>
                            </>
                          ) : null}
                        </>
                      )}
                    </span>
                  ))
                )}
              </div>
            </div>
          </section>
        ) : null}

        {batchNotice ? <Alert tone={batchNotice.tone}>{batchNotice.text}</Alert> : null}
        {handoffError ? <Alert tone="warn" title="草稿交接提示">{handoffError}</Alert> : null}
        {handoffNotice ? <Alert tone="info" title="官网草稿已就绪">{handoffNotice}</Alert> : null}

        {/* 桌面表格（使用 @linketic/ui DataTable，批量勾选严格限定当前页） */}
        <div className="hidden md:block">
          <DataTable
            caption={isLinksMode ? "工作空间短链接列表" : "工作空间资源列表"}
            rows={items}
            columns={columns}
            loading={resourcesQuery.isLoading}
            error={resourcesQuery.isError}
            emptyKind={
              resourcesQuery.isError &&
              resourcesQuery.error instanceof ApiError &&
              resourcesQuery.error.status === 403
                ? "forbidden"
                : hasFilters
                  ? "no-match"
                  : "empty"
            }
            onRetry={() => void resourcesQuery.refetch()}
            emptyAction={
              hasFilters ? (
                <Button
                  variant="secondary"
                  onClick={() => {
                    setRawKeyword("");
                    setDebouncedKeyword("");
                    if (!isLinksMode) setKindFilter("");
                    setStatusFilter("");
                    setDomainFilter("");
                    setTagFilter("");
                    setFolderFilter("");
                  }}
                >
                  清空筛选条件
                </Button>
              ) : undefined
            }
            selectable={canWrite}
            selectedIds={selectedIds}
            onSelectedIdsChange={setSelectedIds}
            getRowLabel={(row) => row.title || row.slug}
            renderBulkActions={(ids, clear) => (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={batchPending}
                  onClick={() => void runBatch("pause", ids, clear)}
                >
                  批量暂停
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={batchPending}
                  onClick={() => void runBatch("resume", ids, clear)}
                >
                  批量恢复
                </Button>
                <Button
                  size="sm"
                  variant="danger"
                  disabled={batchPending}
                  onClick={() => void runBatch("delete", ids, clear)}
                >
                  移入回收站
                </Button>
              </div>
            )}
            hasPrevPage={cursorStack.length > 0}
            hasNextPage={Boolean(nextCursor)}
            onPrevPage={() => {
              const prev = cursorStack[cursorStack.length - 1];
              setCursorStack((s) => s.slice(0, -1));
              setCurrentCursor(prev);
              setSelectedIds(new Set());
            }}
            onNextPage={() => {
              if (!nextCursor) return;
              setCursorStack((s) => [...s, currentCursor ?? ""]);
              setCurrentCursor(nextCursor);
              setSelectedIds(new Set());
            }}
            pageSummary={`本页 ${items.length} 条`}
          />
        </div>

        {/* 移动端开放式紧凑台账列表 */}
        <div className="md:hidden">
          {resourcesQuery.isError ? (
            <div className="py-8">
              <EmptyState
                kind={
                  resourcesQuery.error instanceof ApiError && resourcesQuery.error.status === 403
                    ? "forbidden"
                    : "error"
                }
                title="加载资源列表失败"
                description={formatApiError(resourcesQuery.error)}
                action={
                  <Button variant="secondary" onClick={() => void resourcesQuery.refetch()}>
                    重试
                  </Button>
                }
              />
            </div>
          ) : resourcesQuery.isLoading ? (
            <div className="py-4">
              <TableSkeleton rows={5} cols={3} />
            </div>
          ) : items.length === 0 ? (
            <div className="py-8">
              <EmptyState
                kind={hasFilters ? "no-match" : "empty"}
                description={
                  hasFilters
                    ? isLinksMode
                      ? "未找到符合当前筛选条件的短链接。"
                      : "未找到符合当前筛选条件的资源。"
                    : isLinksMode
                      ? "点击右上角「新建短链接」创建第一条短链。"
                      : "点击右上角「新建短网址」创建第一条链接。"
                }
              />
            </div>
          ) : (
            <>
              <ul className="dash-ledger divide-y divide-[var(--line)]">
                {items.map((item) => {
                  const meta = getResourceStatusMeta(item);
                  return (
                    <li key={item.id} className="dash-list-row space-y-2.5 px-1 py-4">
                      <div className="flex items-start justify-between gap-2">
                        <Link
                          to="/w/$slug/resources/$id"
                          params={{ slug: currentWorkspace.slug, id: item.id }}
                          className="min-w-0 truncate font-medium text-[var(--fg)] no-underline"
                        >
                          {item.title || item.slug}
                        </Link>
                        <StatusBadge tone={meta.tone} icon={meta.icon} label={meta.label} />
                      </div>
                      <div className="flex flex-col gap-2">
                        {renderCopyAction(item)}
                        <div className="flex justify-end gap-2">
                          {meta.publiclyShareable ? (
                            <Button size="sm" variant="ghost" onClick={() => setQrTarget(item)}>
                              二维码
                            </Button>
                          ) : null}
                          <Link
                            to="/w/$slug/resources/$id"
                            params={{ slug: currentWorkspace.slug, id: item.id }}
                            className="lk-btn lk-btn-secondary lk-btn-sm no-underline"
                          >
                            管理
                          </Link>
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
              {cursorStack.length > 0 || nextCursor ? (
                <div className="flex items-center justify-end gap-2 pt-3">
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={cursorStack.length === 0}
                    onClick={() => {
                      const prev = cursorStack[cursorStack.length - 1];
                      setCursorStack((s) => s.slice(0, -1));
                      setCurrentCursor(prev || undefined);
                      setSelectedIds(new Set());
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
                      setCursorStack((s) => [...s, currentCursor ?? ""]);
                      setCurrentCursor(nextCursor);
                      setSelectedIds(new Set());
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

      <CreateUrlDrawer
        open={drawerOpen}
        onClose={() => {
          setDrawerOpen(false);
          setHandoffTargetUrl("");
          setHandoffNotice(null);
        }}
        workspaceId={wid}
        workspaceSlug={currentWorkspace.slug}
        workspaceName={currentWorkspace.name}
        initialTargetUrl={handoffTargetUrl}
        fromHandoff={Boolean(handoffTargetUrl)}
        onCreated={() => void resourcesQuery.refetch()}
      />

      {qrTarget ? (
        <QrCodeModal
          open={true}
          onClose={() => setQrTarget(null)}
          shortUrl={qrTarget.short_url}
          slug={qrTarget.slug}
        />
      ) : null}

      <CsvImportModal
        open={csvOpen}
        onClose={() => setCsvOpen(false)}
        workspaceId={wid}
        onImported={() => void resourcesQuery.refetch()}
      />
    </DashboardShell>
  );
}
