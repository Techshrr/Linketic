import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import {
  Alert,
  Button,
  CopyField,
  EmptyState,
  Icon,
  Select,
  StatusBadge,
  TextInput,
} from "@linketic/ui";
import { DashboardShell } from "../components/DashboardShell";
import { CreateUrlDrawer } from "../components/CreateUrlDrawer";
import {
  ApiError,
  clearPendingHandoffTicket,
  fetchWorkspaceResources,
  formatApiError,
  readPendingHandoffTicket,
  redeemHandoffTicket,
  type ResourceItem,
} from "../lib/api";
import { useAuth } from "../lib/auth";
import { buildScopePrefix, useScope } from "../lib/scope";
import { formatDateTime, formatRoleLabel, getResourceStatusMeta } from "../lib/resourceStatus";

export function WorkspaceResourcesPage() {
  const { slug } = useParams({ from: "/w/$slug/resources" });
  const searchParams = useSearch({ from: "/w/$slug/resources" }) as { handoff?: string };
  const navigate = useNavigate();
  const { user, workspaces, loading: authLoading } = useAuth();
  const { scope, setWorkspaceScope } = useScope();

  const [rawKeyword, setRawKeyword] = useState("");
  const [debouncedKeyword, setDebouncedKeyword] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [cursorStack, setCursorStack] = useState<string[]>([]);
  const [currentCursor, setCurrentCursor] = useState<string | undefined>(undefined);

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [handoffTargetUrl, setHandoffTargetUrl] = useState("");
  const [handoffNotice, setHandoffNotice] = useState<string | null>(null);
  const [handoffError, setHandoffError] = useState<string | null>(null);
  const redeemedRef = useRef<string | null>(null);

  const currentWorkspace = useMemo(
    () => workspaces.find((ws) => ws.slug === slug) ?? null,
    [workspaces, slug],
  );

  // 将 URL slug 解析出的 wid 写入分区作用域（切换空间自动中止旧请求）
  useEffect(() => {
    setWorkspaceScope({
      workspaceId: currentWorkspace?.id ?? null,
      workspaceSlug: slug,
    });
    setCursorStack([]);
    setCurrentCursor(undefined);
  }, [currentWorkspace?.id, slug, setWorkspaceScope]);

  // 搜索 250ms 防抖
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedKeyword(rawKeyword.trim());
      setCursorStack([]);
      setCurrentCursor(undefined);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [rawKeyword]);

  const wid = currentWorkspace?.id;
  const queryKey = [
    ...buildScopePrefix({ ...scope, workspaceId: wid ?? null }),
    "resources",
    { q: debouncedKeyword, status: statusFilter, cursor: currentCursor ?? "" },
  ] as const;

  const resourcesQuery = useQuery({
    queryKey,
    queryFn: ({ signal }) =>
      fetchWorkspaceResources(
        wid as string,
        {
          ...(debouncedKeyword ? { q: debouncedKeyword } : {}),
          ...(statusFilter ? { status: statusFilter } : {}),
          ...(currentCursor ? { cursor: currentCursor } : {}),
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
        if (!cancelled) {
          setHandoffTargetUrl(redeemed.target_url);
          setHandoffNotice("已从官网恢复待确认草稿，确认后点击「创建短网址」才会提交审核。");
          setDrawerOpen(true);
        }
      } catch (err) {
        clearPendingHandoffTicket();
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
      <DashboardShell title="资源库" subtitle={`工作空间：${slug}`}>
        <div className="dash-panel p-8 text-center text-sm text-[var(--muted)]">
          正在核验会话与工作空间权限…
        </div>
      </DashboardShell>
    );
  }

  if (!user) {
    return (
      <DashboardShell title="资源库" subtitle={`工作空间：${slug}`}>
        <div className="dash-panel p-8 sm:p-12">
          <EmptyState
            kind="forbidden"
            title="请先登录以访问资源库"
            description="所有工作空间与资源列表均需经服务端会话校验后加载。"
            action={
              <Button
                variant="primary"
                onClick={() => void navigate({ to: "/login" })}
              >
                前往登录
              </Button>
            }
          />
        </div>
      </DashboardShell>
    );
  }

  if (!currentWorkspace) {
    return (
      <DashboardShell title="资源库" subtitle={`工作空间：${slug}`}>
        <div className="dash-panel p-8 sm:p-12">
          <EmptyState
            kind="forbidden"
            title="未找到该工作空间或无权访问"
            description={`当前账号没有访问工作空间「${slug}」的成员权限。所有越权请求均由服务端拒绝。`}
            action={
              workspaces[0] ? (
                <Link
                  to="/w/$slug/resources"
                  params={{ slug: workspaces[0].slug }}
                  className="lk-btn lk-btn-primary lk-btn-md no-underline"
                >
                  前往 {workspaces[0].name}
                </Link>
              ) : (
                <Link to="/" className="lk-btn lk-btn-secondary lk-btn-md no-underline">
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
  const hasFilters = Boolean(debouncedKeyword || statusFilter);
  const canCreate = currentWorkspace.role !== "viewer";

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
    return <CopyField value={item.short_url} copyLabel="复制" copiedLabel="已复制" />;
  };

  return (
    <DashboardShell
      title="资源库"
      subtitle={`${currentWorkspace.name}（${formatRoleLabel(currentWorkspace.role)}）· ${currentWorkspace.slug}`}
      actions={
        <div className="flex w-full flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex w-full flex-col gap-2 sm:flex-row sm:items-center lg:w-auto lg:flex-1">
            <div className="w-full sm:max-w-xs lg:max-w-sm">
              <TextInput
                type="search"
                aria-label="搜索资源"
                placeholder="搜索标题、短网址或别名…"
                value={rawKeyword}
                onChange={(e) => setRawKeyword(e.target.value)}
              />
            </div>

            <div className="w-full sm:w-40">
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
          </div>

          <Button
            variant="primary"
            leadingIcon="create"
            className="w-full sm:w-auto"
            disabled={!canCreate}
            title={!canCreate ? "只读角色无权创建资源" : undefined}
            onClick={() => {
              setHandoffTargetUrl("");
              setHandoffNotice(null);
              setDrawerOpen(true);
            }}
          >
            新建短网址
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        {handoffError ? (
          <Alert tone="warn" title="草稿交接提示">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>{handoffError}</span>
              <a
                href="http://127.0.0.1:4321/"
                className="font-medium text-[var(--brand)]"
              >
                返回官网
              </a>
            </div>
          </Alert>
        ) : null}

        {handoffNotice ? (
          <Alert tone="info" title="官网草稿已就绪">
            {handoffNotice}
          </Alert>
        ) : null}

        {resourcesQuery.isError ? (
          <div className="dash-panel p-8">
            <EmptyState
              kind={
                resourcesQuery.error instanceof ApiError && resourcesQuery.error.status === 403
                  ? "forbidden"
                  : "error"
              }
              title="资源列表加载失败"
              description={formatApiError(resourcesQuery.error)}
              action={
                <Button variant="primary" onClick={() => void resourcesQuery.refetch()}>
                  重试加载
                </Button>
              }
            />
          </div>
        ) : resourcesQuery.isLoading ? (
          <div className="dash-panel p-8 text-center text-sm text-[var(--muted)]">
            正在加载工作空间资源…
          </div>
        ) : items.length === 0 ? (
          <div className="dash-panel p-6 sm:p-10">
            <EmptyState
              kind={hasFilters ? "no-match" : "empty"}
              title={hasFilters ? "没有找到匹配的资源" : "还没有创建任何资源"}
              description={
                hasFilters
                  ? "当前搜索或筛选条件未命中记录，可以尝试清空条件后重试。"
                  : "点击「新建短网址」创建第一条链接，通过安全审核后即可复制分发。"
              }
              action={
                hasFilters ? (
                  <Button
                    variant="secondary"
                    onClick={() => {
                      setRawKeyword("");
                      setDebouncedKeyword("");
                      setStatusFilter("");
                      setCursorStack([]);
                      setCurrentCursor(undefined);
                    }}
                  >
                    清空筛选条件
                  </Button>
                ) : canCreate ? (
                  <Button
                    variant="primary"
                    leadingIcon="create"
                    onClick={() => setDrawerOpen(true)}
                  >
                    新建第一条短网址
                  </Button>
                ) : undefined
              }
            />
          </div>
        ) : (
          <div className="dash-panel overflow-hidden">
            {/* 桌面表格 */}
            <div className="hidden overflow-x-auto md:block">
              <table className="dash-table">
                <thead>
                  <tr>
                    <th>标题 / 别名</th>
                    <th>短网址</th>
                    <th>状态</th>
                    <th>更新时间</th>
                    <th className="text-right">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((item) => {
                    const meta = getResourceStatusMeta(item);
                    return (
                      <tr key={item.id}>
                        <td className="max-w-[260px]">
                          <Link
                            to="/w/$slug/resources/$id"
                            params={{ slug: currentWorkspace.slug, id: item.id }}
                            className="block truncate font-medium text-[var(--fg)] no-underline hover:text-[var(--brand)]"
                          >
                            {item.title || item.slug}
                          </Link>
                          <div className="lk-mono truncate text-xs text-[var(--muted)]">
                            /{item.slug}
                          </div>
                        </td>
                        <td className="min-w-[220px] max-w-[320px]">
                          {renderCopyAction(item)}
                        </td>
                        <td>
                          <StatusBadge
                            tone={meta.tone}
                            icon={meta.icon}
                            label={meta.label}
                            reason={meta.reason}
                          />
                        </td>
                        <td className="lk-tabular whitespace-nowrap text-xs text-[var(--muted)]">
                          {formatDateTime(item.updated_at)}
                        </td>
                        <td className="whitespace-nowrap text-right">
                          <div className="inline-flex items-center gap-1">
                            {meta.publiclyShareable ? (
                              <a
                                href={`http://127.0.0.1:18081/${item.slug}`}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="lk-btn lk-btn-ghost lk-btn-sm no-underline"
                                title="通过本地边缘网关测试 302 跳转"
                              >
                                <Icon name="external" size="inline" />
                              </a>
                            ) : null}
                            <Link
                              to="/w/$slug/resources/$id"
                              params={{ slug: currentWorkspace.slug, id: item.id }}
                              className="lk-btn lk-btn-secondary lk-btn-sm no-underline"
                            >
                              详情
                            </Link>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* 移动端紧凑两行列表（390px / 320px 无横向溢出） */}
            <ul className="divide-y divide-[var(--line)] md:hidden">
              {items.map((item) => {
                const meta = getResourceStatusMeta(item);
                return (
                  <li key={item.id} className="space-y-2.5 p-4">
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
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0 flex-1">{renderCopyAction(item)}</div>
                      <Link
                        to="/w/$slug/resources/$id"
                        params={{ slug: currentWorkspace.slug, id: item.id }}
                        className="lk-btn lk-btn-secondary lk-btn-sm shrink-0 no-underline"
                      >
                        管理
                      </Link>
                    </div>
                  </li>
                );
              })}
            </ul>

            {/* 游标分页栏 */}
            <div className="flex items-center justify-between border-t border-[var(--line)] px-4 py-3 text-xs text-[var(--muted)]">
              <span className="lk-tabular">本页 {items.length} 条</span>
              <div className="flex items-center gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={cursorStack.length === 0}
                  onClick={() => {
                    const prev = cursorStack[cursorStack.length - 1];
                    setCursorStack((s) => s.slice(0, -1));
                    setCurrentCursor(prev);
                  }}
                >
                  上一页
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!nextCursor}
                  onClick={() => {
                    if (!nextCursor) return;
                    setCursorStack((s) => [...s, currentCursor ?? ""]);
                    setCurrentCursor(nextCursor);
                  }}
                >
                  下一页
                </Button>
              </div>
            </div>
          </div>
        )}
      </div>

      <CreateUrlDrawer
        open={drawerOpen}
        onClose={() => {
          setDrawerOpen(false);
          setHandoffTargetUrl("");
          setHandoffNotice(null);
        }}
        workspaceId={currentWorkspace.id}
        workspaceSlug={currentWorkspace.slug}
        initialTargetUrl={handoffTargetUrl}
        fromHandoff={Boolean(handoffTargetUrl)}
        onCreated={() => {
          void resourcesQuery.refetch();
        }}
      />
    </DashboardShell>
  );
}
