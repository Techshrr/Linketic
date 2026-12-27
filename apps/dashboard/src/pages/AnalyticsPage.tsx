import { useEffect, useMemo } from "react";
import { useParams } from "@tanstack/react-router";
import { CardGridSkeleton, EmptyState, Skeleton } from "@linketic/ui";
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
        <div className="space-y-4">
          <CardGridSkeleton count={4} />
          <div className="dash-panel p-6">
            <Skeleton width="100%" height={280} radius={12} />
          </div>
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
      title="全景数据分析"
      subtitle={`${currentWs.name} · 全球访问链路、地域热力分布与健康状态洞察`}
    >
      <AnalyticsInsightBoard
        workspaceId={wid}
        workspaceSlug={currentWs.slug}
        canExport={canExport}
      />
    </DashboardShell>
  );
}
