import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import { Alert, Button, ConfirmDialog, EmptyState, StatusBadge, TableSkeleton, useFeedback } from "@linketic/ui";
import { DashboardShell } from "../components/DashboardShell";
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

  useEffect(() => {
    setWorkspaceScope({ workspaceId: wid ?? null, workspaceSlug: slug });
  }, [wid, slug, setWorkspaceScope]);

  const trashQuery = useQuery({
    queryKey: [...buildScopePrefix({ ...scope, workspaceId: wid ?? null }), "trash"],
    queryFn: ({ signal }) => queryWorkspaceResources(wid as string, { deleted: true, limit: 50 }, signal),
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
        <div className="dash-panel p-8">
          <EmptyState kind="forbidden" title="无权访问回收站" />
        </div>
      </DashboardShell>
    );
  }

  const items = trashQuery.data?.items ?? [];
  const canRestore = currentWs.role !== "viewer";

  return (
    <DashboardShell
      title="回收站"
      subtitle={`${currentWs.name} · 移入回收站的资源保留 30 天，恢复后默认处于暂停态`}
      actions={
        <Link
          to="/w/$slug/resources"
          params={{ slug: currentWs.slug }}
          className="lk-btn lk-btn-secondary lk-btn-sm no-underline"
        >
          ← 返回资源库
        </Link>
      }
    >
      <div className="space-y-4">
        {msg ? <Alert tone={msg.tone}>{msg.text}</Alert> : null}

        <Alert tone="info" title="恢复说明">
          从回收站恢复的资源会回到<strong>暂停态</strong>（不会自动恢复公开跳转），以便您确认内容与域名仍有效。若原域名已解除或别名冲突，服务端将拒绝恢复并提示原因。受法务保全的对象不提供永久删除操作。
        </Alert>

        <div className="dash-panel overflow-hidden">
          {trashQuery.isError ? (
            <div className="p-8">
              <EmptyState kind="error" title="加载回收站失败" description={formatApiError(trashQuery.error)} />
            </div>
          ) : trashQuery.isLoading ? (
            <div className="p-4">
              <TableSkeleton rows={4} cols={5} />
            </div>
          ) : items.length === 0 ? (
            <div className="p-8">
              <EmptyState kind="empty" title="回收站为空" description="没有待恢复的已删除资源。" />
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="dash-table">
                <thead>
                  <tr>
                    <th>标题 / 别名</th>
                    <th>原短地址</th>
                    <th>状态</th>
                    <th>更新时间（删除时间）</th>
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
          )}
        </div>
      </div>

      <ConfirmDialog
        open={target !== null}
        onOpenChange={(open) => {
          if (!open) setTarget(null);
        }}
        title="确认恢复资源至暂停态？"
        targetName={target ? `${target.title || target.slug} (/${target.slug})` : undefined}
        description="恢复后该资源将回到资源库且处于暂停态，不会立即恢复对外跳转。"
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
            setMsg({ tone: "ok", text: `已将「${item.title || item.slug}」恢复至暂停态，可在资源库中核查后启用。` });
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
