import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import {
  Alert,
  Button,
  CardGridSkeleton,
  EmptyState,
  Field,
  Select,
  Skeleton,
  StatusBadge,
} from "@linketic/ui";
import { DashboardShell } from "../components/DashboardShell";
import { ApiError, formatApiError } from "../lib/api";
import { getWorkspaceJob } from "../lib/apiM3";
import { formatBytes } from "../lib/apiM4";
import {
  exportAnalyticsCsv,
  queryAnalyticsSummary,
  type StatsQueryInput,
} from "../lib/apiM6";
import { useAuth } from "../lib/auth";
import { buildScopePrefix, useScope } from "../lib/scope";
import { formatDateTime } from "../lib/resourceStatus";
import { formatJobStateZh } from "../lib/meta";

const GROUP_OPTIONS: Array<{ value: StatsQueryInput["group_by"]; label: string }> = [
  { value: "timeseries", label: "时间趋势" },
  { value: "country", label: "国家 / 地区" },
  { value: "device", label: "设备类型" },
  { value: "os", label: "操作系统" },
  { value: "browser", label: "浏览器" },
  { value: "referer", label: "来源域名" },
  { value: "utm_source", label: "UTM 来源" },
  { value: "resource", label: "按资源" },
];

export function AnalyticsPage() {
  const { slug } = useParams({ from: "/w/$slug/analytics" });
  const { user, workspaces, loading } = useAuth();
  const { scope, setWorkspaceScope } = useScope();
  const currentWs = useMemo(() => workspaces.find((w) => w.slug === slug) ?? null, [workspaces, slug]);
  const wid = currentWs?.id;
  const basePrefix = buildScopePrefix({ ...scope, workspaceId: wid ?? null });

  const [days, setDays] = useState<"7" | "30">("7");
  const [groupBy, setGroupBy] = useState<StatsQueryInput["group_by"]>("timeseries");
  const [includeBots, setIncludeBots] = useState(false);
  const [exportMsg, setExportMsg] = useState<{ tone: "ok" | "warn" | "danger"; text: string; downloadUrl?: string } | null>(null);
  const [exporting, setExporting] = useState(false);
  const pollTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (pollTimerRef.current !== null) {
        window.clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    setWorkspaceScope({ workspaceId: wid ?? null, workspaceSlug: slug });
  }, [wid, slug, setWorkspaceScope]);

  const queryBody = useMemo<StatsQueryInput>(() => {
    const now = new Date();
    const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
    const from = new Date(to.getTime() - Number(days) * 86400 * 1000);
    return {
      from: from.toISOString(),
      to: to.toISOString(),
      group_by: groupBy,
      ...(groupBy === "timeseries" ? { interval: "day" } : {}),
      include_bots: includeBots,
      time_zone: "UTC",
    };
  }, [days, groupBy, includeBots]);

  const statsQuery = useQuery({
    queryKey: [...basePrefix, "analytics", queryBody],
    queryFn: ({ signal }) => queryAnalyticsSummary(wid as string, queryBody, signal),
    enabled: Boolean(user && wid),
    retry: false,
  });

  if (loading) {
    return (
      <DashboardShell title="数据分析">
        <div className="space-y-4">
          <CardGridSkeleton count={4} />
          <div className="dash-panel p-6"><Skeleton width="100%" height={240} radius={12} /></div>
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
  const buckets = statsQuery.data?.buckets ?? [];
  const totalClicks = buckets.reduce((s, b) => s + b.clicks, 0);
  const totalViews = buckets.reduce((s, b) => s + b.views, 0);
  const totalDownloads = buckets.reduce((s, b) => s + b.downloads, 0);
  const totalUvSum = buckets.reduce((s, b) => s + b.daily_uv_sum, 0);
  const totalBytes = buckets.reduce((s, b) => s + b.bytes, 0);

  const isDelayed =
    statsQuery.isError &&
    statsQuery.error instanceof ApiError &&
    (statsQuery.error.status === 503 || statsQuery.error.code === "analytics_delayed");

  const handleExport = async () => {
    setExporting(true);
    setExportMsg(null);
    try {
      const job = await exportAnalyticsCsv(wid, queryBody);
      setExportMsg({
        tone: "ok",
        text: `已创建导出任务（${job.id}），正在生成防公式注入的安全 CSV…`,
      });
      if (pollTimerRef.current !== null) {
        window.clearInterval(pollTimerRef.current);
      }
      pollTimerRef.current = window.setInterval(() => {
        void getWorkspaceJob(wid, job.id)
          .then((latest) => {
            if (latest.state === "succeeded") {
              if (pollTimerRef.current !== null) {
                window.clearInterval(pollTimerRef.current);
                pollTimerRef.current = null;
              }
              setExportMsg({
                tone: "ok",
                text: "统计 CSV 已生成完成，下载时服务端将再次校验您的管理员权限。",
                downloadUrl: latest.result_url || `/api/v1/workspaces/${encodeURIComponent(wid)}/jobs/${encodeURIComponent(job.id)}/download`,
              });
            } else if (latest.state === "failed" || latest.state === "cancelled") {
              if (pollTimerRef.current !== null) {
                window.clearInterval(pollTimerRef.current);
                pollTimerRef.current = null;
              }
              setExportMsg({
                tone: "danger",
                text: `导出任务未完成（当前状态：${formatJobStateZh(latest.state)}），请稍后重试。`,
              });
            }
          })
          .catch(() => {
            if (pollTimerRef.current !== null) {
              window.clearInterval(pollTimerRef.current);
              pollTimerRef.current = null;
            }
          });
      }, 1000);
    } catch (err) {
      setExportMsg({ tone: "danger", text: formatApiError(err) });
    } finally {
      setExporting(false);
    }
  };

  return (
    <DashboardShell
      title="数据分析"
      subtitle={`${currentWs.name} · 异步事件统计（统计停机不影响访客跳转）`}
      actions={
        <div className="flex w-full flex-wrap items-end justify-between gap-3">
          <div className="flex flex-wrap items-end gap-2">
            <div className="w-32">
              <Field label="时间范围">
                {(props) => (
                  <Select
                    {...props}
                    value={days}
                    onChange={(e) => setDays(e.target.value as "7" | "30")}
                  >
                    <option value="7">近 7 天</option>
                    <option value="30">近 30 天</option>
                  </Select>
                )}
              </Field>
            </div>
            <div className="w-40">
              <Field label="统计维度">
                {(props) => (
                  <Select
                    {...props}
                    value={groupBy}
                    onChange={(e) => setGroupBy(e.target.value as StatsQueryInput["group_by"])}
                  >
                    {GROUP_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                  </Select>
                )}
              </Field>
            </div>
            <label className="flex h-[var(--control-height)] cursor-pointer items-center gap-2 text-xs text-[var(--fg)]">
              <input
                type="checkbox"
                className="h-4 w-4 accent-[var(--brand)]"
                checked={includeBots}
                onChange={(e) => setIncludeBots(e.target.checked)}
              />
              <span>包含机器人流量</span>
            </label>
          </div>

          <div className="flex items-center gap-2">
            <Button variant="secondary" size="sm" onClick={() => void statsQuery.refetch()}>
              刷新数据
            </Button>
            {canExport ? (
              <Button variant="primary" size="sm" pending={exporting} onClick={() => void handleExport()}>
                导出 CSV
              </Button>
            ) : null}
          </div>
        </div>
      }
    >
      <div className="space-y-5">
        <Alert tone="info" title="统计口径说明">
          统计窗口按 <strong>UTC</strong> 计算；跨日独立访客为<strong>每日独立访客之和（估算）</strong>；地域维度低于 10 次的事件合并为「其他」；不记录完整 IP、完整 URL 或原始 User-Agent。
          {statsQuery.data?.as_of ? (
            <span className="ml-2">
              数据更新时间：<span className="lk-tabular">{formatDateTime(statsQuery.data.as_of)}</span>
            </span>
          ) : null}
        </Alert>

        {exportMsg ? (
          <Alert tone={exportMsg.tone}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>{exportMsg.text}</span>
              {exportMsg.downloadUrl ? (
                <a
                  href={exportMsg.downloadUrl}
                  className="lk-btn lk-btn-secondary lk-btn-sm no-underline"
                >
                  下载 CSV
                </a>
              ) : null}
            </div>
          </Alert>
        ) : null}

        {isDelayed ? (
          <Alert tone="warn" title="统计数据同步延迟">
            分析服务当前暂时不可用或正在同步积压事件。访客短链跳转与访问控制不受任何影响，请稍后点击刷新。
          </Alert>
        ) : statsQuery.isError ? (
          <div className="dash-panel p-8">
            <EmptyState
              kind="error"
              title="查询统计数据失败"
              description={formatApiError(statsQuery.error)}
              action={
                <Button variant="primary" onClick={() => void statsQuery.refetch()}>
                  重试
                </Button>
              }
            />
          </div>
        ) : (
          <>
            {/* 核心指标汇总 */}
            <div className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-5">
              <div className="dash-panel p-4">
                <div className="text-xs text-[var(--muted)]">链接点击</div>
                <div className="lk-tabular mt-1 text-2xl font-semibold text-[var(--fg)]">{totalClicks.toLocaleString()}</div>
              </div>
              <div className="dash-panel p-4">
                <div className="text-xs text-[var(--muted)]">页面浏览</div>
                <div className="lk-tabular mt-1 text-2xl font-semibold text-[var(--fg)]">{totalViews.toLocaleString()}</div>
              </div>
              <div className="dash-panel p-4">
                <div className="text-xs text-[var(--muted)]">文件下载</div>
                <div className="lk-tabular mt-1 text-2xl font-semibold text-[var(--fg)]">{totalDownloads.toLocaleString()}</div>
              </div>
              <div className="dash-panel p-4">
                <div className="text-xs text-[var(--muted)]">日独立访客之和（估算）</div>
                <div className="lk-tabular mt-1 text-2xl font-semibold text-[var(--fg)]">{totalUvSum.toLocaleString()}</div>
              </div>
              <div className="dash-panel p-4">
                <div className="text-xs text-[var(--muted)]">传输流量</div>
                <div className="lk-tabular mt-1 text-2xl font-semibold text-[var(--fg)]">{formatBytes(totalBytes)}</div>
              </div>
            </div>

            {/* Recharts 可视化图表 */}
            <section className="dash-panel p-5" aria-label="统计图表">
              <div className="mb-3 flex items-center justify-between">
                <h2 className="text-sm font-semibold text-[var(--fg)]">
                  可视化趋势（{GROUP_OPTIONS.find((o) => o.value === groupBy)?.label}）
                </h2>
                <StatusBadge tone="neutral" icon="info" label={includeBots ? "含机器人" : "已排机器人"} />
              </div>

              {statsQuery.isLoading ? (
                <div className="space-y-3 py-4">
                  <Skeleton width="100%" height={248} radius={12} label="正在加载统计图表" />
                </div>
              ) : buckets.length === 0 ? (
                <div className="py-10">
                  <EmptyState
                    kind="empty"
                    title="当前时间窗暂无访问数据"
                    description="访客访问已审核通过的短链、文件、文本或个人主页后，数据将在数秒内异步入库展示。"
                  />
                </div>
              ) : (
                <div className="h-72 w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    {groupBy === "timeseries" ? (
                      <LineChart data={buckets}>
                        <CartesianGrid strokeDasharray="3 3" stroke="var(--line)" />
                        <XAxis dataKey="key" tick={{ fontSize: 12, fill: "var(--muted)" }} />
                        <YAxis tick={{ fontSize: 12, fill: "var(--muted)" }} />
                        <Tooltip
                          contentStyle={{
                            backgroundColor: "var(--surface-elevated)",
                            borderColor: "var(--glass-border)",
                            borderRadius: "10px",
                            color: "var(--fg)",
                            boxShadow: "var(--shadow-md)",
                          }}
                        />
                        <Line type="monotone" dataKey="clicks" name="点击" stroke="var(--accent)" strokeWidth={2.25} dot={{ r: 3 }} activeDot={{ r: 5 }} />
                        <Line type="monotone" dataKey="views" name="浏览" stroke="var(--ok)" strokeWidth={2} dot={{ r: 3 }} />
                        <Line type="monotone" dataKey="downloads" name="下载" stroke="var(--warn)" strokeWidth={2} dot={{ r: 3 }} />
                      </LineChart>
                    ) : (
                      <BarChart data={buckets}>
                        <CartesianGrid strokeDasharray="3 3" stroke="var(--line)" />
                        <XAxis dataKey="key" tick={{ fontSize: 12, fill: "var(--muted)" }} />
                        <YAxis tick={{ fontSize: 12, fill: "var(--muted)" }} />
                        <Tooltip
                          contentStyle={{
                            backgroundColor: "var(--surface-elevated)",
                            borderColor: "var(--glass-border)",
                            borderRadius: "10px",
                            color: "var(--fg)",
                            boxShadow: "var(--shadow-md)",
                          }}
                        />
                        <Bar dataKey="clicks" name="点击" fill="var(--accent)" radius={[6, 6, 0, 0]} />
                        <Bar dataKey="views" name="浏览" fill="var(--ok)" radius={[6, 6, 0, 0]} />
                      </BarChart>
                    )}
                  </ResponsiveContainer>
                </div>
              )}
            </section>

            {/* 无障碍完整数据表 */}
            <section className="dash-panel overflow-hidden">
              <div className="border-b border-[var(--line)] px-5 py-3.5">
                <h2 className="text-sm font-semibold text-[var(--fg)]">对应明细数据表（读屏友好）</h2>
              </div>
              <div className="overflow-x-auto">
                <table className="dash-table">
                  <thead>
                    <tr>
                      <th>维度值</th>
                      <th>点击</th>
                      <th>浏览</th>
                      <th>下载</th>
                      <th>日独立访客之和（估算）</th>
                      <th>流量</th>
                    </tr>
                  </thead>
                  <tbody>
                    {buckets.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="text-center text-xs text-[var(--muted)]">
                          暂无数据
                        </td>
                      </tr>
                    ) : (
                      buckets.map((b) => (
                        <tr key={b.key}>
                          <td className="lk-mono font-medium text-[var(--fg)]">{b.key}</td>
                          <td className="lk-tabular">{b.clicks.toLocaleString()}</td>
                          <td className="lk-tabular">{b.views.toLocaleString()}</td>
                          <td className="lk-tabular">{b.downloads.toLocaleString()}</td>
                          <td className="lk-tabular">{b.daily_uv_sum.toLocaleString()}</td>
                          <td className="lk-tabular text-xs text-[var(--muted)]">{formatBytes(b.bytes)}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          </>
        )}
      </div>
    </DashboardShell>
  );
}
