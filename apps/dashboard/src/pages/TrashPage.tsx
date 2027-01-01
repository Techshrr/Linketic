import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import { Alert, Button, ConfirmDialog, EmptyState, StatusBadge, TableSkeleton, useFeedback } from "@linketic/ui";
import { DashboardShell, ResourcesSubtabs } from "../components/DashboardShell";
import { formatApiError, type ResourceItem } from "../lib/api";
import { queryWorkspaceResources, restoreResource } from "../lib/apiM3";
import { useAuth } from "../lib/auth";
import { buildScopePrefix, useScope } from "../lib/scope";
import { formatDateTime } from "../lib/resourceStatus";

export function TrashPage() {
  const { slug } = useParams({ from: "/w/$slug/trash" });
  const { user, workspaces, loading } = useAuth();
  const { scope, setWorkspaceScope } = useScope();
  const currentWs = useMemo(() => workspaces.find((w) => w.slug === slug) ?? null, [workspaces, slug]);
  const wid = currentWs?.id;

  const [msg, setMsg] = useFeedback<{ tone: "ok" | "warn" | "danger"; text: string }>();
  const [target, setTarget] = useState<ResourceItem | null>(null);
  const [pending, setPending] = useState(false);
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [cursorStack, setCursorStack] = useState<string[]>([]);

  useEffect(() => {
    setWorkspaceScope({ workspaceId: wid ?? null, workspaceSlug: slug });
  }, [wid, slug, setWorkspaceScope]);

  // 切空间时重置待恢复目标与分页游标
  useEffect(() => {
    setTarget(null);
    setCursor(undefined);
    setCursorStack([]);
    setMsg(null);
  }, [wid, setMsg]);

  const trashQuery = useQuery({
    queryKey: [...buildScopePrefix({ ...scope, workspaceId: wid ?? null }), "trash", cursor ?? ""],
    queryFn: ({ signal }) =>
      queryWorkspaceResources(wid as string, { deleted: true, cursor, limit: 20 }, signal),
    enabled: Boolean(user && wid),
  });

  if (loading) {
    return (
      <DashboardShell title="回收站">
        <TableSkeleton rows={4} cols={4} />
      </DashboardShell>
    );
  }
  if (!user || !currentWs || !wid) {
    return (
      <DashboardShell title="回收站">
        <div className="py-10 sm:py-14">
          <EmptyState kind="forbidden" title="无权访问回收站" />
        </div>
      </DashboardShell>
    );
  }

  const items = trashQuery.data?.items ?? [];
  const nextCursor = trashQuery.data?.next_cursor ?? null;
  const canRestore = currentWs.role !== "viewer";

  return (
    <DashboardShell
      title="回收站"
      subtitle={`${currentWs.name} · 已删除资源保留 30 天`}
      actions={
        <div className="flex w-full flex-col gap-3">
          <ResourcesSubtabs slug={currentWs.slug} />
          <div className="dash-toolbar w-full">
            <span className="text-xs text-[var(--muted)]">
              共 <strong className="lk-tabular font-semibold text-[var(--fg)]">{items.length}</strong> 项待恢复资源 · 移入满 30 天后自动清理
            </span>
            <div className="flex flex-wrap items-center gap-2">
              <Link
                to="/w/$slug/resources"
                params={{ slug: currentWs.slug }}
                className="lk-btn lk-btn-ghost lk-btn-sm no-underline"
              >
                返回全部资源
              </Link>
              <Button
                variant="secondary"
                size="sm"
                disabled={trashQuery.isFetching}
                onClick={() => void trashQuery.refetch()}
              >
                刷新
              </Button>
            </div>
          </div>
        </div>
      }
    >
      <div className="space-y-4">
        {msg ? <Alert tone={msg.tone}>{msg.text}</Alert> : null}

        {trashQuery.isError ? (
          <div className="py-8">
            <EmptyState
              kind="error"
              title="加载回收站失败"
              description={formatApiError(trashQuery.error)}
              action={
                <Button variant="secondary" onClick={() => void trashQuery.refetch()}>
                  重试
                </Button>
              }
            />
          </div>
        ) : trashQuery.isLoading ? (
          <div className="py-2">
            <TableSkeleton rows={4} cols={5} />
          </div>
        ) : items.length === 0 ? (
          <div className="py-8">
            <EmptyState kind="empty" title="回收站为空" description="没有待恢复的已删除资源。" />
          </div>
        ) : (
          <div className="space-y-3">
            <div className="dash-table-frame">
              <table className="dash-table">
                <thead>
                  <tr>
                    <th>标题 / 别名</th>
                    <th>原短地址</th>
                    <th>状态</th>
                    <th>删除时间</th>
                    <th className="text-right">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((item) => (
                    <tr key={item.id}>
                      <td>
                        <div className="font-medium text-[var(--fg)]">{item.title || item.slug}</div>
                        <div className="lk-mono text-xs text-[var(--muted)]">/{item.slug}</div>
                      </td>
                      <td className="lk-mono text-xs text-[var(--muted)]">{item.short_url}</td>
                      <td>
                        <StatusBadge tone="neutral" icon="blocked" label="已删除" reason="保留 30 天" />
                      </td>
                      <td className="lk-tabular text-xs text-[var(--muted)]">
                        {formatDateTime(item.updated_at)}
                      </td>
                      <td className="text-right">
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={!canRestore || pending}
                          onClick={() => setTarget(item)}
                        >
                          恢复至暂停
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {cursorStack.length > 0 || nextCursor ? (
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <span className="lk-tabular text-xs text-[var(--muted)]">第 {cursorStack.length + 1} 页</span>
                <div className="flex gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={cursorStack.length === 0}
                    onClick={() => {
                      const prev = cursorStack[cursorStack.length - 1];
                      setCursorStack((s) => s.slice(0, -1));
                      setCursor(prev || undefined);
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
                      setCursorStack((s) => [...s, cursor ?? ""]);
                      setCursor(nextCursor);
                    }}
                  >
                    下一页
                  </Button>
                </div>
              </div>
            ) : null}
          </div>
        )}

        <p className="text-xs leading-relaxed text-[var(--muted)]">
          资源恢复后默认处于暂停状态，请在全部资源核对后手动启用；受法务保全的对象暂不支持永久删除。
        </p>
      </div>

      <ConfirmDialog
        open={target !== null}
        onOpenChange={(open) => {
          if (!open) setTarget(null);
        }}
        title="确认恢复资源至暂停态？"
        targetName={target ? `${target.title || target.slug} (/${target.slug})` : undefined}
        description="恢复后该资源将回到全部资源且处于暂停态，不会立即恢复对外跳转。"
        impact="若关联域名已解绑或原别名已被占用，恢复可能失败。"
        reversible={true}
        confirmLabel="确认恢复"
        pending={pending}
        onConfirm={async () => {
          const item = target;
          setTarget(null);
          if (!item) return;
          setPending(true);
          setMsg(null);
          try {
            await restoreResource(wid, item.id, item.version);
            await trashQuery.refetch();
            setMsg({ tone: "ok", text: `已将「${item.title || item.slug}」恢复至暂停状态。` });
          } catch (err) {
            setMsg({ tone: "danger", text: formatApiError(err) });
          } finally {
            setPending(false);
          }
        }}
      />
    </DashboardShell>
  );
}
