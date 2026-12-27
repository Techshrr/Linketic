import { useMemo, useState } from "react";
import { geoMercator, geoNaturalEarth1, geoPath } from "d3-geo";
import { formatBytes } from "../lib/apiM4";
import {
  clampSharePct,
  formatSharePct,
  type InsightsCountry,
  type InsightsEdgeNode,
  type InsightsProvince,
} from "../lib/apiM6";
import {
  CHINA_PROVINCES,
  ISO2_ZH_FALLBACK,
  NUMERIC_TO_ISO2,
  getChinaOutlineCollection,
  getWorldCountriesCollection,
  iso2ToNumeric,
  normalizeNumericId,
  useGeoTheme,
} from "./geoBasemap";

/** 密集区域省份标签定向偏移，避免京津冀、长三角、珠三角等标签重叠 */
const PROVINCE_LABEL_OFFSETS: Record<
  string,
  { dx: number; dy: number; anchor: "start" | "middle" | "end" }
> = {
  BJ: { dx: -8, dy: -8, anchor: "end" },
  TJ: { dx: 10, dy: 4, anchor: "start" },
  HE: { dx: -10, dy: 6, anchor: "end" },
  SH: { dx: 12, dy: -6, anchor: "start" },
  JS: { dx: -10, dy: -8, anchor: "end" },
  ZJ: { dx: 12, dy: 12, anchor: "start" },
  AH: { dx: -10, dy: 4, anchor: "end" },
  GD: { dx: -10, dy: 12, anchor: "end" },
  HK: { dx: 12, dy: 2, anchor: "start" },
  MO: { dx: -8, dy: 14, anchor: "end" },
  TW: { dx: 10, dy: 2, anchor: "start" },
  HI: { dx: 0, dy: 14, anchor: "middle" },
};

interface DetailSnapshot {
  code: string;
  name: string;
  total: number;
  share: number;
  clicks?: number;
  views?: number;
  downloads?: number;
  bytes?: number;
  sourceLabel?: string;
}

/** 区块与圆点热力色阶（明暗双主题高对比） */
function choroplethFill(ratio: number, isDark: boolean): string {
  const t = Math.max(0, Math.min(1, ratio));
  if (isDark) {
    if (t >= 0.72) return "#38bdf8";
    if (t >= 0.45) return "#2563eb";
    if (t >= 0.22) return "#1d4ed8";
    return "#1e40af";
  }
  if (t >= 0.72) return "#1d4ed8";
  if (t >= 0.45) return "#2563eb";
  if (t >= 0.22) return "#3b82f6";
  return "#93c5fd";
}

function bubbleFill(ratio: number, isDark: boolean): string {
  const t = Math.max(0, Math.min(1, ratio));
  if (isDark) {
    if (t >= 0.72) return "#7dd3fc";
    if (t >= 0.45) return "#38bdf8";
    if (t >= 0.22) return "#60a5fa";
    return "#3b82f6";
  }
  if (t >= 0.72) return "#0c4a6e";
  if (t >= 0.45) return "#0369a1";
  if (t >= 0.22) return "#0284c7";
  return "#2563eb";
}

const SVG_W = 560;
const SVG_H = 290;

export interface RegionGeoMapProps {
  countries: InsightsCountry[];
  provinces: InsightsProvince[];
  /** 保留可选属性以兼容既有调用，不在图面渲染虚构节点 */
  edgeNode?: InsightsEdgeNode;
  selectedCode?: string | null;
  onSelectCountry?: (code: string | null) => void;
}

/**
 * 真实 Natural Earth 110m 矢量世界地图 + 真实中国轮廓省级分布图：
 * - 全球视图：geoNaturalEarth1 投影过滤南极洲，支持真实国家区块热力着色（Choropleth）+ 热点微光圆点
 * - 中国省级视图：基于 world-atlas 中国矢量轮廓放大投影 + 34 个省级行政区准确经纬度圆点与防重叠标签
 * - 彻底移除遮挡地图的悬浮 Tooltip 浮卡，改为地图下方固定高度的地区明细栏（0 遮挡）
 */
export function RegionGeoMap({
  countries,
  provinces,
  selectedCode,
  onSelectCountry,
}: RegionGeoMapProps) {
  const [mode, setMode] = useState<"global" | "cn">("global");
  const theme = useGeoTheme();
  const [hoveredCode, setHoveredCode] = useState<string | null>(null);
  const [selectedProv, setSelectedProv] = useState<string | null>(null);

  const isDark = theme === "dark";

  // 解析并缓存 Natural Earth 110m 矢量投影
  const worldCollection = useMemo(() => getWorldCountriesCollection(), []);
  const chinaCollection = useMemo(() => getChinaOutlineCollection(), []);

  const worldProjection = useMemo(
    () => geoNaturalEarth1().fitExtent([[10, 10], [SVG_W - 10, SVG_H - 10]], worldCollection),
    [worldCollection],
  );
  const worldPath = useMemo(() => geoPath(worldProjection), [worldProjection]);

  const chinaProjection = useMemo(
    () => geoMercator().fitExtent([[32, 16], [SVG_W - 32, SVG_H - 16]], chinaCollection),
    [chinaCollection],
  );
  const chinaPath = useMemo(() => geoPath(chinaProjection), [chinaProjection]);

  // 国家数据索引（支持 ISO-2 与 numeric id 双向查找）
  const sortedCountries = useMemo(
    () => [...countries].filter((c) => c.total > 0).sort((a, b) => b.total - a.total),
    [countries],
  );
  const countryByCode = useMemo(() => {
    const map = new Map<string, InsightsCountry>();
    for (const c of sortedCountries) {
      map.set(c.code.toUpperCase(), c);
    }
    return map;
  }, [sortedCountries]);
  const countryByNumeric = useMemo(() => {
    const map = new Map<string, InsightsCountry>();
    for (const c of sortedCountries) {
      const nid = iso2ToNumeric(c.code);
      if (nid) map.set(nid, c);
    }
    return map;
  }, [sortedCountries]);
  const maxCountryTotal = Math.max(1, sortedCountries[0]?.total ?? 1);

  // 中国省级数据索引
  const sortedProvinces = useMemo(
    () => [...provinces].filter((p) => p.total > 0).sort((a, b) => b.total - a.total),
    [provinces],
  );
  const provinceMap = useMemo(() => {
    const map = new Map<string, InsightsProvince>();
    for (const p of provinces) {
      map.set(p.code.toUpperCase(), p);
      map.set(p.name_zh, p);
    }
    return map;
  }, [provinces]);
  const maxProvinceTotal = Math.max(1, sortedProvinces[0]?.total ?? 1);

  // 按访问量降序预计算省级标签位置并做矩形碰撞躲避，确保邻近省份文字不重叠
  const visibleProvinceLabels = useMemo(() => {
    const placedBoxes: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
    const labelMap = new Map<
      string,
      { x: number; y: number; anchor: "start" | "middle" | "end"; text: string }
    >();

    const activeProvList = sortedProvinces.slice(0, 8);
    const activeCodes = new Set(activeProvList.map((p) => p.code.toUpperCase()));
    const activeNames = new Set(activeProvList.map((p) => p.name_zh));

    const candidates = CHINA_PROVINCES.map((ref) => {
      const data = provinceMap.get(ref.code) ?? provinceMap.get(ref.name_zh);
      if (!data || data.total <= 0) return null;
      const ratio = data.total / maxProvinceTotal;
      const isSelected = selectedProv === data.code;
      const isTop = activeCodes.has(ref.code) || activeNames.has(ref.name_zh);
      if (!isSelected && !(isTop && ratio >= 0.12)) return null;
      const pt = chinaProjection([ref.lng, ref.lat]);
      if (!pt) return null;
      return { ref, data, ratio, isSelected, x: pt[0], y: pt[1] };
    })
      .filter((item): item is NonNullable<typeof item> => item !== null)
      .sort((a, b) => {
        if (a.isSelected !== b.isSelected) return a.isSelected ? -1 : 1;
        return b.data.total - a.data.total;
      });

    for (const item of candidates) {
      const { ref, data, ratio, isSelected, x, y } = item;
      const r = (isSelected ? 7.5 : 5) + Math.sqrt(ratio) * 11;
      const text = data.name_zh || ref.name_zh;
      const estW = Math.max(22, text.length * 10.5);
      const estH = 13;

      const preferred = PROVINCE_LABEL_OFFSETS[ref.code];
      const fallbackDirs: Array<{ dx: number; dy: number; anchor: "start" | "middle" | "end" }> = [
        ...(preferred ? [preferred] : []),
        { dx: 0, dy: -(r + 5), anchor: "middle" },
        { dx: r + 5, dy: 3, anchor: "start" },
        { dx: -(r + 5), dy: 3, anchor: "end" },
        { dx: 0, dy: r + 12, anchor: "middle" },
      ];

      for (const dir of fallbackDirs) {
        const lx = x + dir.dx;
        const ly = y + dir.dy;
        let x1 = lx - estW / 2;
        if (dir.anchor === "start") x1 = lx;
        if (dir.anchor === "end") x1 = lx - estW;
        const box = { x1: x1 - 2, y1: ly - estH + 1, x2: x1 + estW + 2, y2: ly + 3 };

        const clampedOk = box.x1 >= 6 && box.x2 <= SVG_W - 6 && box.y1 >= 6 && box.y2 <= SVG_H - 6;
        const collides = placedBoxes.some(
          (b) => !(box.x2 < b.x1 || box.x1 > b.x2 || box.y2 < b.y1 || box.y1 > b.y2),
        );
        if ((clampedOk && !collides) || isSelected) {
          placedBoxes.push(box);
          labelMap.set(ref.code, { x: lx, y: ly, anchor: dir.anchor, text });
          break;
        }
      }
    }

    return labelMap;
  }, [sortedProvinces, provinceMap, maxProvinceTotal, selectedProv, chinaProjection]);

  const activeKey = mode === "global" ? selectedCode ?? null : selectedProv;
  const setActiveKey = (code: string | null) => {
    if (mode === "global") {
      onSelectCountry?.(code === selectedCode ? null : code);
    } else {
      setSelectedProv((prev) => (prev === code ? null : code));
    }
  };

  // 计算固定明细栏当前展示对象：悬停 > 选中 > Top 1 地区
  const detailSnapshot = useMemo<DetailSnapshot | null>(() => {
    if (mode === "global") {
      const targetCode = hoveredCode ?? selectedCode ?? sortedCountries[0]?.code ?? null;
      if (!targetCode) return null;
      const upper = targetCode.toUpperCase();
      const matched = countryByCode.get(upper);
      if (matched) {
        return {
          code: matched.code,
          name: matched.name_zh || ISO2_ZH_FALLBACK[upper] || matched.code,
          total: matched.total,
          share: matched.share,
          clicks: matched.clicks,
          views: matched.views,
          downloads: matched.downloads,
          bytes: matched.bytes,
          sourceLabel: hoveredCode ? "当前悬停" : selectedCode ? "当前选中" : "访问最高",
        };
      }
      return {
        code: upper,
        name: ISO2_ZH_FALLBACK[upper] || upper,
        total: 0,
        share: 0,
        clicks: 0,
        views: 0,
        downloads: 0,
        bytes: 0,
        sourceLabel: "当前悬停",
      };
    }

    const targetProv = hoveredCode ?? selectedProv ?? sortedProvinces[0]?.code ?? null;
    if (!targetProv) return null;
    const matched = provinceMap.get(targetProv.toUpperCase()) ?? provinceMap.get(targetProv);
    if (!matched) return null;
    return {
      code: matched.code,
      name: matched.name_zh || matched.code,
      total: matched.total,
      share: matched.share,
      sourceLabel: hoveredCode ? "当前悬停" : selectedProv ? "当前选中" : "访问最高",
    };
  }, [
    mode,
    hoveredCode,
    selectedCode,
    selectedProv,
    sortedCountries,
    sortedProvinces,
    countryByCode,
    provinceMap,
  ]);

  const rankingItems =
    mode === "global"
      ? sortedCountries.slice(0, 7).map((c) => ({
          code: c.code,
          name: c.name_zh || ISO2_ZH_FALLBACK[c.code.toUpperCase()] || c.code,
          total: c.total,
          share: c.share,
        }))
      : sortedProvinces.slice(0, 7).map((p) => ({
          code: p.code,
          name: p.name_zh || p.code,
          total: p.total,
          share: p.share,
        }));

  const neutralLandFill = isDark ? "#1b1b1f" : "#ececef";
  const neutralLandStroke = isDark ? "#2c2c34" : "#d4d4d8";
  const oceanBg = isDark ? "#0c0c0f" : "#f6f6f8";

  return (
    <div className="flex h-full flex-col gap-3">
      {/* 头部标题与全球 / 中国切换 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-[var(--fg)]">地图视图</h3>
          <p className="text-xs text-[var(--muted)]">
            支持全球与国内省份切换，点击地区查看明细
          </p>
        </div>

        <div className="flex items-center gap-2.5">
          {/* 紧凑色阶图例置于标题栏，0 遮挡地图画布 */}
          <div className="hidden items-center gap-1.5 text-[10.5px] text-[var(--muted)] sm:flex">
            <span>低</span>
            <span
              className="h-1.5 w-12 rounded-full"
              style={{
                background: isDark
                  ? "linear-gradient(90deg, #1e40af, #2563eb, #38bdf8)"
                  : "linear-gradient(90deg, #93c5fd, #2563eb, #1d4ed8)",
              }}
              aria-hidden="true"
            />
            <span>高</span>
          </div>

          <div className="lk-segmented lk-segmented-sm" role="group" aria-label="区域分布视图切换">
            <button
              type="button"
              className="lk-segmented-item"
              aria-pressed={mode === "global"}
              data-active={mode === "global" ? "true" : undefined}
              onClick={() => {
                setHoveredCode(null);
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
                setHoveredCode(null);
                setMode("cn");
              }}
            >
              中国省级
            </button>
          </div>
        </div>
      </div>

      {/* 地图画布 + 固定明细栏（左） 与 Top 排行（右） */}
      <div className="grid flex-1 gap-4 lg:grid-cols-[minmax(0,1.48fr)_minmax(188px,0.82fr)]">
        <div className="flex flex-col gap-2.5">
          <div
            className="relative overflow-hidden rounded-[12px] border border-[var(--line)]"
            style={{ background: oceanBg }}
          >
            <svg
              viewBox={`0 0 ${SVG_W} ${SVG_H}`}
              className="block h-[248px] w-full sm:h-[268px]"
              role="img"
              aria-label={mode === "global" ? "全球国家矢量分布图" : "中国省级矢量分布图"}
              onMouseLeave={() => setHoveredCode(null)}
            >
              {mode === "global" ? (
                <>
                  {/* Natural Earth 110m 真实国家多边形区块热力着色（Choropleth） */}
                  <g>
                    {worldCollection.features.map((feat, idx) => {
                      const nid = normalizeNumericId(feat.id);
                      const data = nid ? countryByNumeric.get(nid) : undefined;
                      const iso2 = data?.code.toUpperCase() || NUMERIC_TO_ISO2[nid] || "";
                      const isActive = Boolean(activeKey && iso2 && activeKey.toUpperCase() === iso2);
                      const isHovered = Boolean(hoveredCode && iso2 && hoveredCode.toUpperCase() === iso2);
                      const ratio = data ? data.total / maxCountryTotal : 0;

                      const fill = data
                        ? choroplethFill(ratio, isDark)
                        : neutralLandFill;
                      const stroke = isActive || isHovered
                        ? isDark
                          ? "#fafafa"
                          : "#09090b"
                        : data
                          ? isDark
                            ? "rgba(9, 9, 11, 0.65)"
                            : "rgba(255, 255, 255, 0.8)"
                          : neutralLandStroke;

                      return (
                        <path
                          key={nid || idx}
                          d={worldPath(feat) ?? ""}
                          fill={fill}
                          fillOpacity={data ? (isActive || isHovered ? 1 : 0.88) : 1}
                          stroke={stroke}
                          strokeWidth={isActive ? 1.4 : isHovered ? 1.1 : 0.55}
                          className={iso2 ? "cursor-pointer transition-[fill-opacity,stroke] duration-150" : undefined}
                          onMouseEnter={() => {
                            if (iso2) setHoveredCode(iso2);
                          }}
                          onClick={() => {
                            if (data) setActiveKey(data.code);
                          }}
                        />
                      );
                    })}
                  </g>

                  {/* 有访问国家的经纬度微光圆点（N07：跳过未知地区与 (0,0) 占位点） */}
                  <g>
                    {sortedCountries.map((c) => {
                      if (
                        c.location_known === false ||
                        !Number.isFinite(c.lat) ||
                        !Number.isFinite(c.lng) ||
                        (Math.abs(c.lat) < 0.001 && Math.abs(c.lng) < 0.001)
                      ) {
                        return null;
                      }
                      const pt = worldProjection([c.lng, c.lat]);
                      if (!pt) return null;
                      const ratio = c.total / maxCountryTotal;
                      const isActive = activeKey?.toUpperCase() === c.code.toUpperCase();
                      const isHovered = hoveredCode?.toUpperCase() === c.code.toUpperCase();
                      // 收敛为精致小圆点（3.5..6px + 细描边），避免盖住日本等狭长岛国国土
                      const r = isActive || isHovered ? 4.4 + Math.sqrt(ratio) * 1.6 : 3.5 + Math.sqrt(ratio) * 1.5;
                      const color = bubbleFill(ratio, isDark);

                      return (
                        <g
                          key={c.code}
                          className="cursor-pointer"
                          onMouseEnter={() => setHoveredCode(c.code)}
                          onClick={() => setActiveKey(c.code)}
                        >
                          <circle
                            cx={pt[0]}
                            cy={pt[1]}
                            r={r + (isActive ? 3.5 : 2)}
                            fill={color}
                            opacity={isActive ? 0.32 : 0.16}
                          />
                          <circle
                            cx={pt[0]}
                            cy={pt[1]}
                            r={r}
                            fill={isActive ? "#fbbf24" : color}
                            stroke={isDark ? "#0c0c0f" : "#ffffff"}
                            strokeWidth={isActive ? 1.4 : 1.1}
                          />
                        </g>
                      );
                    })}
                  </g>
                </>
              ) : (
                <>
                  {/* 真实 Natural Earth 中国矢量轮廓底图 */}
                  <g>
                    {chinaCollection.features.map((feat, idx) => (
                      <path
                        key={normalizeNumericId(feat.id) || idx}
                        d={chinaPath(feat) ?? ""}
                        fill={isDark ? "#1b1b1f" : "#ececef"}
                        stroke={isDark ? "#3f3f46" : "#b8b8c2"}
                        strokeWidth={1.15}
                        strokeLinejoin="round"
                      />
                    ))}
                  </g>

                  {/* 34 个省级行政区准确经纬度圆点 */}
                  <g>
                    {CHINA_PROVINCES.map((ref) => {
                      const data = provinceMap.get(ref.code) ?? provinceMap.get(ref.name_zh);
                      const pt = chinaProjection([ref.lng, ref.lat]);
                      if (!pt) return null;
                      if (!data || data.total <= 0) {
                        return (
                          <circle
                            key={ref.code}
                            cx={pt[0]}
                            cy={pt[1]}
                            r={2.2}
                            fill={isDark ? "rgba(148,163,184,0.42)" : "rgba(100,116,139,0.44)"}
                          />
                        );
                      }
                      const ratio = data.total / maxProvinceTotal;
                      const isActive = activeKey === data.code;
                      const isHovered = hoveredCode === data.code;
                      const r = (isActive || isHovered ? 6.5 : 4.5) + Math.sqrt(ratio) * 10.5;
                      const color = choroplethFill(ratio, isDark);

                      return (
                        <g
                          key={ref.code}
                          className="cursor-pointer"
                          onMouseEnter={() => setHoveredCode(data.code)}
                          onClick={() => setActiveKey(data.code)}
                        >
                          <circle
                            cx={pt[0]}
                            cy={pt[1]}
                            r={r + (isActive ? 5 : 3)}
                            fill={color}
                            opacity={isActive ? 0.34 : 0.18}
                          />
                          <circle
                            cx={pt[0]}
                            cy={pt[1]}
                            r={r}
                            fill={isActive ? "#fbbf24" : color}
                            fillOpacity={isActive || isHovered ? 0.96 : 0.84}
                            stroke={isDark ? "#0d1117" : "#ffffff"}
                            strokeWidth={isActive ? 1.8 : 1.2}
                          />
                        </g>
                      );
                    })}
                  </g>

                  {/* 防重叠省份标签 */}
                  <g className="pointer-events-none">
                    {Array.from(visibleProvinceLabels.entries()).map(([code, lbl]) => (
                      <text
                        key={code}
                        x={lbl.x}
                        y={lbl.y}
                        textAnchor={lbl.anchor}
                        fontSize="10.5"
                        fontWeight="600"
                        paintOrder="stroke"
                        stroke={isDark ? "#09090b" : "#f8f8fa"}
                        strokeWidth="3"
                        strokeLinejoin="round"
                        fill={isDark ? "#fafafa" : "#09090b"}
                      >
                        {lbl.text}
                      </text>
                    ))}
                  </g>
                </>
              )}
            </svg>
          </div>

          {/* 固定高度地区明细栏（彻底替代悬浮 Tooltip，确保 0 遮挡地图与气泡） */}
          <div
            className="flex min-h-[68px] flex-wrap items-center justify-between gap-3 rounded-[10px] border border-[var(--line)] bg-[var(--surface-subtle)]/55 px-3.5 py-2.5"
            aria-live="polite"
          >
            {detailSnapshot ? (
              <>
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-[13px] font-semibold text-[var(--fg)]">
                      {detailSnapshot.name}
                    </span>
                    <span className="lk-tabular rounded-[6px] bg-[var(--tone-blue-bg)] px-1.5 py-0.5 text-[10.5px] font-semibold text-[var(--tone-blue-fg)]">
                      {formatSharePct(detailSnapshot.share)}
                    </span>
                    {detailSnapshot.sourceLabel ? (
                      <span className="text-[11px] text-[var(--muted)]">
                        {detailSnapshot.sourceLabel}
                      </span>
                    ) : null}
                  </div>
                  <div className="mt-0.5 text-[11.5px] text-[var(--muted)]">
                    {mode === "global"
                      ? `地区代码 ${detailSnapshot.code}`
                      : `省级行政区 · ${detailSnapshot.code}`}
                  </div>
                </div>

                <div className="lk-tabular flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
                  <div>
                    <div className="text-[10.5px] text-[var(--muted)]">访问总量</div>
                    <div className="font-semibold text-[var(--fg)]">
                      {detailSnapshot.total.toLocaleString()}
                    </div>
                  </div>
                  {typeof detailSnapshot.clicks === "number" ? (
                    <div>
                      <div className="text-[10.5px] text-[var(--muted)]">点击 / 浏览 / 下载</div>
                      <div className="font-medium text-[var(--fg)]">
                        {detailSnapshot.clicks.toLocaleString()} / {(detailSnapshot.views ?? 0).toLocaleString()} /{" "}
                        {(detailSnapshot.downloads ?? 0).toLocaleString()}
                      </div>
                    </div>
                  ) : null}
                  {typeof detailSnapshot.bytes === "number" ? (
                    <div>
                      <div className="text-[10.5px] text-[var(--muted)]">传输流量</div>
                      <div className="font-medium text-[var(--fg)]">
                        {formatBytes(detailSnapshot.bytes)}
                      </div>
                    </div>
                  ) : null}
                </div>
              </>
            ) : (
              <div className="text-xs text-[var(--muted)]">
                {mode === "global"
                  ? "当前时间窗暂无地区访问数据，悬停或点击国家可查看详情。"
                  : "当前时间窗暂无中国省级访问数据。"}
              </div>
            )}
          </div>
        </div>

        {/* 右侧 Top 区域进度排行（无多余套娃边框） */}
        <div className="flex flex-col justify-between gap-2 border-t border-[var(--line)] pt-3 lg:border-l lg:border-t-0 lg:pl-4 lg:pt-0">
          <div className="space-y-2.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-[var(--fg)]">
                {mode === "global" ? "热门国家 / 地区" : "热门省份"}
              </span>
              <span className="text-[var(--muted)]">访问占比</span>
            </div>

            {rankingItems.length === 0 ? (
              <p className="py-8 text-center text-xs text-[var(--muted)]">
                {mode === "global" ? "暂无地区分布数据" : "暂无省级分布数据"}
              </p>
            ) : (
              <ul className="space-y-1.5">
                {rankingItems.map((item) => {
                  const clamped = clampSharePct(item.share);
                  const barPct = clamped > 0 ? Math.max(2, clamped) : 0;
                  const isActive = activeKey?.toUpperCase() === item.code.toUpperCase();
                  return (
                    <li key={item.code}>
                      <button
                        type="button"
                        onMouseEnter={() => setHoveredCode(item.code)}
                        onMouseLeave={() => setHoveredCode(null)}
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
                            {item.total.toLocaleString()} · {formatSharePct(item.share)}
                          </span>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-subtle)]">
                          <div
                            className="h-full rounded-full transition-[width] duration-200"
                            style={{
                              width: `${barPct}%`,
                              background: isActive ? "var(--brand)" : isDark ? "#3b82f6" : "#2563eb",
                              opacity: isActive ? 1 : 0.76,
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
              清除选中
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
