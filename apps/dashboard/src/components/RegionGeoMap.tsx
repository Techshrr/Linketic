import { useMemo, useState } from "react";
import { formatBytes } from "../lib/apiM4";
import type { InsightsCountry, InsightsEdgeNode, InsightsProvince } from "../lib/apiM6";
import { CHINA_PROVINCES, getChinaBgDots, getFlatWorldLandDots, useGeoTheme } from "./geoBasemap";

interface TooltipItem {
  code: string;
  name: string;
  total: number;
  share: number;
  clicks?: number;
  views?: number;
  downloads?: number;
  bytes?: number;
  x: number;
  y: number;
}

function heatColor(ratio: number, isDark: boolean): string {
  const t = Math.max(0, Math.min(1, ratio));
  if (isDark) {
    if (t >= 0.72) return "#38bdf8";
    if (t >= 0.45) return "#3b82f6";
    if (t >= 0.22) return "#2563eb";
    return "#1d4ed8";
  }
  if (t >= 0.72) return "#0369a1";
  if (t >= 0.45) return "#0284c7";
  if (t >= 0.22) return "#2563eb";
  return "#60a5fa";
}

function projectWorld(lat: number, lng: number): { x: number; y: number } {
  const x = ((lng + 172) / 356) * 560;
  const y = ((78 - lat) / 138) * 290;
  return { x, y };
}

function projectChina(lat: number, lng: number): { x: number; y: number } {
  const x = 38 + ((lng - 73) / 63) * 484;
  const y = 22 + ((54 - lat) / 37) * 246;
  return { x, y };
}

export interface RegionGeoMapProps {
  countries: InsightsCountry[];
  provinces: InsightsProvince[];
  edgeNode: InsightsEdgeNode;
  selectedCode?: string | null;
  onSelectCountry?: (code: string | null) => void;
}

/**
 * 交互式 SVG 矢量热力分布图（全球分布 / 中国省级分布一键切换）：
 * - 基于经纬度投影与简化陆地点阵背景（无错版手工政治边界描边）
 * - 明暗双主题高对比度蓝青热力色阶
 * - 悬停浮卡 + 点击节点与右侧 Top 区域进度排行条双向联动
 */
export function RegionGeoMap({
  countries,
  provinces,
  edgeNode,
  selectedCode,
  onSelectCountry,
}: RegionGeoMapProps) {
  const [mode, setMode] = useState<"global" | "cn">("global");
  const theme = useGeoTheme();
  const [hovered, setHovered] = useState<TooltipItem | null>(null);
  const [selectedProv, setSelectedProv] = useState<string | null>(null);

  const isDark = theme === "dark";
  const worldDots = useMemo(() => getFlatWorldLandDots(), []);
  const chinaDots = useMemo(() => getChinaBgDots(), []);

  const sortedCountries = useMemo(
    () => [...countries].filter((c) => c.total > 0).sort((a, b) => b.total - a.total),
    [countries],
  );
  const maxCountryTotal = Math.max(1, sortedCountries[0]?.total ?? 1);

  const provinceMap = useMemo(() => {
    const map = new Map<string, InsightsProvince>();
    for (const p of provinces) {
      map.set(p.code.toUpperCase(), p);
      map.set(p.name_zh, p);
    }
    return map;
  }, [provinces]);

  const sortedProvinces = useMemo(
    () => [...provinces].filter((p) => p.total > 0).sort((a, b) => b.total - a.total),
    [provinces],
  );
  const maxProvinceTotal = Math.max(1, sortedProvinces[0]?.total ?? 1);

  const activeKey = mode === "global" ? selectedCode : selectedProv;
  const setActiveKey = (code: string | null) => {
    if (mode === "global") {
      onSelectCountry?.(code === selectedCode ? null : code);
    } else {
      setSelectedProv((prev) => (prev === code ? null : code));
    }
  };

  const rankingItems =
    mode === "global"
      ? sortedCountries.slice(0, 7).map((c) => ({
          code: c.code,
          name: c.name_zh || c.code,
          total: c.total,
          share: c.share,
        }))
      : sortedProvinces.slice(0, 7).map((p) => ({
          code: p.code,
          name: p.name_zh || p.code,
          total: p.total,
          share: p.share,
        }));

  const maxRankTotal = Math.max(1, rankingItems[0]?.total ?? 1);
  const edgePt = projectWorld(edgeNode.lat, edgeNode.lng);

  return (
    <div className="flex h-full flex-col gap-3">
      {/* 头部标题与全球 / 中国切换 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-[var(--fg)]">地域热力分布</h3>
          <p className="text-xs text-[var(--muted)]">
            {mode === "global"
              ? "按访问来源国家与地区聚合，点击气泡可联动高亮"
              : "覆盖中国 34 个省级行政区经纬度坐标矩阵（低于阈值归入其他）"}
          </p>
        </div>

        <div className="lk-segmented lk-segmented-sm" role="group" aria-label="地域分布视图切换">
          <button
            type="button"
            className="lk-segmented-item"
            aria-pressed={mode === "global"}
            data-active={mode === "global" ? "true" : undefined}
            onClick={() => {
              setHovered(null);
              setMode("global");
            }}
          >
            全球分布
          </button>
          <button
            type="button"
            className="lk-segmented-item"
            aria-pressed={mode === "cn"}
            data-active={mode === "cn" ? "true" : undefined}
            onClick={() => {
              setHovered(null);
              setMode("cn");
            }}
          >
            中国省级分布
          </button>
        </div>
      </div>

      {/* 地图画布 + 右侧 Top 排行 */}
      <div className="grid flex-1 gap-4 lg:grid-cols-[minmax(0,1.45fr)_minmax(180px,0.85fr)]">
        <div className="relative overflow-hidden rounded-[12px] border border-[var(--line)] bg-[var(--surface-subtle)]/55">
          <svg
            viewBox="0 0 560 290"
            className="block h-full w-full"
            role="img"
            aria-label={mode === "global" ? "全球访问热力分布图" : "中国省级访问热力分布图"}
            onMouseLeave={() => setHovered(null)}
          >
            {/* 细腻经纬参考线 */}
            <g stroke={isDark ? "rgba(148,163,184,0.08)" : "rgba(15,23,42,0.055)"} strokeWidth="0.8">
              {[60, 120, 180, 240].map((y) => (
                <line key={`h-${y}`} x1="0" y1={y} x2="560" y2={y} strokeDasharray="3 4" />
              ))}
              {[90, 180, 270, 360, 450].map((x) => (
                <line key={`v-${x}`} x1={x} y1="0" x2={x} y2="290" strokeDasharray="3 4" />
              ))}
            </g>

            {mode === "global" ? (
              <>
                {/* 全球陆地点阵底图 */}
                <g fill={isDark ? "rgba(148, 178, 224, 0.24)" : "rgba(100, 116, 139, 0.26)"}>
                  {worldDots.map((dot, idx) => {
                    const p = projectWorld(dot.lat, dot.lng);
                    return <circle key={idx} cx={p.x} cy={p.y} r="1.45" />;
                  })}
                </g>

                {/* 边缘分发枢纽菱形锚点 */}
                <g transform={`translate(${edgePt.x}, ${edgePt.y})`}>
                  <rect
                    x="-4.5"
                    y="-4.5"
                    width="9"
                    height="9"
                    transform="rotate(45)"
                    fill={isDark ? "#4ade80" : "#15803d"}
                    stroke={isDark ? "#0d1117" : "#ffffff"}
                    strokeWidth="1.5"
                  />
                </g>

                {/* 国家热力气泡 */}
                {sortedCountries.map((c) => {
                  if (!Number.isFinite(c.lat) || !Number.isFinite(c.lng)) return null;
                  const p = projectWorld(c.lat, c.lng);
                  const ratio = c.total / maxCountryTotal;
                  const weight = Math.sqrt(ratio);
                  const isActive = activeKey === c.code;
                  const r = (isActive ? 7.5 : 5) + weight * 13;
                  const color = heatColor(ratio, isDark);

                  return (
                    <g
                      key={c.code}
                      className="cursor-pointer"
                      onMouseEnter={() =>
                        setHovered({
                          code: c.code,
                          name: c.name_zh || c.code,
                          total: c.total,
                          share: c.share,
                          clicks: c.clicks,
                          views: c.views,
                          downloads: c.downloads,
                          bytes: c.bytes,
                          x: (p.x / 560) * 100,
                          y: (p.y / 290) * 100,
                        })
                      }
                      onClick={() => setActiveKey(c.code)}
                    >
                      <circle
                        cx={p.x}
                        cy={p.y}
                        r={r + (isActive ? 6 : 3)}
                        fill={color}
                        opacity={isActive ? 0.34 : 0.16}
                      />
                      <circle
                        cx={p.x}
                        cy={p.y}
                        r={r}
                        fill={color}
                        fillOpacity={isActive ? 0.92 : 0.72}
                        stroke={isActive ? (isDark ? "#e0f2fe" : "#0c4a6e") : isDark ? "#0b111c" : "#ffffff"}
                        strokeWidth={isActive ? 2 : 1.2}
                      />
                    </g>
                  );
                })}
              </>
            ) : (
              <>
                {/* 中国地理坐标参考点阵 */}
                <g fill={isDark ? "rgba(148, 178, 224, 0.22)" : "rgba(100, 116, 139, 0.24)"}>
                  {chinaDots.map((dot, idx) => {
                    const p = projectChina(dot.lat, dot.lng);
                    return <circle key={idx} cx={p.x} cy={p.y} r="1.55" />;
                  })}
                </g>

                {/* 34 个省级行政区锚点与访问热力 */}
                {CHINA_PROVINCES.map((ref) => {
                  const data = provinceMap.get(ref.code) ?? provinceMap.get(ref.name_zh);
                  const p = projectChina(ref.lat, ref.lng);
                  if (!data || data.total <= 0) {
                    return (
                      <circle
                        key={ref.code}
                        cx={p.x}
                        cy={p.y}
                        r="2.4"
                        fill={isDark ? "rgba(148,163,184,0.3)" : "rgba(100,116,139,0.34)"}
                      />
                    );
                  }
                  const ratio = data.total / maxProvinceTotal;
                  const weight = Math.sqrt(ratio);
                  const isActive = activeKey === data.code;
                  const r = (isActive ? 8 : 5.5) + weight * 14;
                  const color = heatColor(ratio, isDark);

                  return (
                    <g
                      key={ref.code}
                      className="cursor-pointer"
                      onMouseEnter={() =>
                        setHovered({
                          code: data.code,
                          name: data.name_zh || ref.name_zh,
                          total: data.total,
                          share: data.share,
                          x: (p.x / 560) * 100,
                          y: (p.y / 290) * 100,
                        })
                      }
                      onClick={() => setActiveKey(data.code)}
                    >
                      <circle
                        cx={p.x}
                        cy={p.y}
                        r={r + (isActive ? 6 : 3.5)}
                        fill={color}
                        opacity={isActive ? 0.36 : 0.18}
                      />
                      <circle
                        cx={p.x}
                        cy={p.y}
                        r={r}
                        fill={color}
                        fillOpacity={isActive ? 0.94 : 0.76}
                        stroke={isActive ? (isDark ? "#e0f2fe" : "#0c4a6e") : isDark ? "#0b111c" : "#ffffff"}
                        strokeWidth={isActive ? 2 : 1.2}
                      />
                      {ratio >= 0.25 || isActive ? (
                        <text
                          x={p.x}
                          y={p.y - r - 4}
                          textAnchor="middle"
                          fontSize="10"
                          fontWeight="600"
                          fill={isDark ? "#e2e8f0" : "#1e293b"}
                        >
                          {data.name_zh || ref.name_zh}
                        </text>
                      ) : null}
                    </g>
                  );
                })}
              </>
            )}
          </svg>

          {/* 热力色阶图例 */}
          <div className="pointer-events-none absolute bottom-2.5 left-3 flex items-center gap-1.5 rounded-full border border-[var(--line)] bg-[color-mix(in_srgb,var(--surface)_88%,transparent)] px-2.5 py-1 text-[10.5px] text-[var(--muted)] backdrop-blur-sm">
            <span>低</span>
            <span
              className="h-1.5 w-14 rounded-full"
              style={{
                background: isDark
                  ? "linear-gradient(90deg, #1d4ed8, #3b82f6, #38bdf8)"
                  : "linear-gradient(90deg, #93c5fd, #2563eb, #0369a1)",
              }}
              aria-hidden="true"
            />
            <span>高</span>
          </div>

          {hovered ? (
            <div
              className="dash-map-tooltip"
              style={{
                left: `clamp(8px, ${hovered.x + 2}%, calc(100% - 190px))`,
                top: `clamp(8px, ${hovered.y - 12}%, calc(100% - 96px))`,
              }}
            >
              <div className="mb-1 flex items-center justify-between gap-2">
                <span className="font-semibold text-[var(--fg)]">{hovered.name}</span>
                <span className="lk-tabular rounded bg-[var(--tone-blue-bg)] px-1.5 py-0.5 text-[10.5px] font-semibold text-[var(--tone-blue-fg)]">
                  {(hovered.share * 100).toFixed(1)}%
                </span>
              </div>
              <div className="lk-tabular space-y-0.5 text-[11.5px] text-[var(--muted)]">
                <div className="flex justify-between">
                  <span>访问总量</span>
                  <span className="font-medium text-[var(--fg)]">{hovered.total.toLocaleString()}</span>
                </div>
                {typeof hovered.clicks === "number" ? (
                  <div className="flex justify-between">
                    <span>点击 / 浏览 / 下载</span>
                    <span>
                      {hovered.clicks} / {hovered.views ?? 0} / {hovered.downloads ?? 0}
                    </span>
                  </div>
                ) : null}
                {typeof hovered.bytes === "number" ? (
                  <div className="flex justify-between">
                    <span>传输流量</span>
                    <span>{formatBytes(hovered.bytes)}</span>
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>

        {/* 右侧 Top 区域进度排行 */}
        <div className="flex flex-col justify-between gap-2 rounded-[12px] border border-[var(--line)] bg-[var(--surface)] p-3.5">
          <div className="space-y-2.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-[var(--fg)]">
                {mode === "global" ? "热门国家 / 地区" : "热门省份"}
              </span>
              <span className="text-[var(--muted)]">访问占比</span>
            </div>

            {rankingItems.length === 0 ? (
              <p className="py-8 text-center text-xs text-[var(--muted)]">
                {mode === "global" ? "当前时间窗暂无地域分布数据" : "暂无中国省级分布数据"}
              </p>
            ) : (
              <ul className="space-y-2">
                {rankingItems.map((item) => {
                  const barPct = Math.max(4, Math.round((item.total / maxRankTotal) * 100));
                  const isActive = activeKey === item.code;
                  return (
                    <li key={item.code}>
                      <button
                        type="button"
                        onClick={() => setActiveKey(item.code)}
                        className={`w-full rounded-lg border px-2.5 py-1.5 text-left transition-[background-color,border-color] duration-150 ${
                          isActive
                            ? "border-[var(--tone-blue-border)] bg-[var(--tone-blue-bg)]"
                            : "border-transparent hover:bg-[var(--surface-subtle)]"
                        }`}
                      >
                        <div className="mb-1 flex items-center justify-between gap-2 text-xs">
                          <span className="truncate font-medium text-[var(--fg)]">{item.name}</span>
                          <span className="lk-tabular shrink-0 text-[var(--muted)]">
                            {item.total.toLocaleString()} · {(item.share * 100).toFixed(1)}%
                          </span>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-subtle)]">
                          <div
                            className="h-full rounded-full transition-[width] duration-200"
                            style={{
                              width: `${barPct}%`,
                              background: isActive ? "var(--brand)" : isDark ? "#3b82f6" : "#2563eb",
                              opacity: isActive ? 1 : 0.72,
                            }}
                          />
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {activeKey ? (
            <button
              type="button"
              onClick={() => setActiveKey(null)}
              className="mt-1 self-end text-[11.5px] font-medium text-[var(--brand)] hover:underline"
            >
              取消高亮
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
