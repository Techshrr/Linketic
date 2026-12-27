import { useEffect, useMemo } from "react";
import { useParams } from "@tanstack/react-router";
import { AnalyticsStageSkeleton, EmptyState, KpiStripSkeleton, Skeleton } from "@linketic/ui";
import { DashboardShell } from "../components/DashboardShell";
import { AnalyticsInsightBoard } from "../components/AnalyticsInsightBoard";
import { useAuth } from "../lib/auth";
import { useScope } from "../lib/scope";

export function AnalyticsPage() {
  const { slug } = useParams({ from: "/w/$slug/analytics" });
  const { user, workspaces, loading } = useAuth();
  const { setWorkspaceScope } = useScope();
  const currentWs = useMemo(
    () => workspaces.find((w) => w.slug === slug) ?? null,
    [workspaces, slug],
  );
  const wid = currentWs?.id;

  useEffect(() => {
    setWorkspaceScope({ workspaceId: wid ?? null, workspaceSlug: slug });
  }, [wid, slug, setWorkspaceScope]);

  if (loading) {
    return (
      <DashboardShell title="数据分析">
        <div className="space-y-5" role="status" aria-label="正在加载数据分析">
          <div className="dash-panel flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <div className="flex flex-wrap items-center gap-2.5">
              <Skeleton width={208} height={34} radius={9} />
              <Skeleton width={104} height={34} radius={8} />
              <Skeleton width={168} height={34} radius={8} />
            </div>
            <div className="flex items-center gap-2">
              <Skeleton width={64} height={34} radius={8} />
              <Skeleton width={96} height={34} radius={8} />
            </div>
          </div>
          <KpiStripSkeleton cols={5} />
          <AnalyticsStageSkeleton showStatusBar />
        </div>
      </DashboardShell>
    );
  }

  if (!user || !currentWs || !wid) {
    return (
      <DashboardShell title="数据分析">
        <div className="dash-panel p-8">
          <EmptyState kind="forbidden" title="无权访问数据分析" />
        </div>
      </DashboardShell>
    );
  }

  const canExport = currentWs.role === "owner" || currentWs.role === "admin";

  return (
    <DashboardShell
      title="数据分析"
      subtitle={`${currentWs.name} · 访问来源、区域分布与状态统计`}
    >
      <AnalyticsInsightBoard
        workspaceId={wid}
        workspaceSlug={currentWs.slug}
        canExport={canExport}
      />
    </DashboardShell>
  );
}
