import { useEffect, useMemo, useRef, useState } from "react";
import createGlobe, { type Globe, type Marker } from "cobe";
import { geoGraticule10, geoOrthographic, geoPath } from "d3-geo";
import type { InsightsCountry, InsightsEdgeNode } from "../lib/apiM6";
import { getWorldCountriesCollection, iso2ToNumeric, normalizeNumericId, useGeoTheme } from "./geoBasemap";

const DEG2RAD = Math.PI / 180;
const TWO_PI = Math.PI * 2;

/** 将地理经纬度转换为 cobe 球体朝向角 (phi, theta) */
function locationToAngles(lat: number, lng: number): [number, number] {
  return [
    Math.PI - (lng * DEG2RAD - Math.PI / 2),
    Math.max(-0.85, Math.min(0.85, lat * DEG2RAD)),
  ];
}

/** 计算角度差的最短弧度路径（避免跨过 2π 时整圈倒转） */
function shortestAngleDelta(from: number, to: number): number {
  let diff = (to - from) % TWO_PI;
  if (diff > Math.PI) diff -= TWO_PI;
  if (diff < -Math.PI) diff += TWO_PI;
  return diff;
}

function readReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function detectWebGLSupport(): boolean {
  if (typeof document === "undefined") return false;
  try {
    const testCanvas = document.createElement("canvas");
    return Boolean(
      testCanvas.getContext("webgl2", { failIfMajorPerformanceCaveat: false }) ||
        testCanvas.getContext("webgl", { failIfMajorPerformanceCaveat: false }) ||
        testCanvas.getContext("experimental-webgl"),
    );
  } catch {
    return false;
  }
}

/** 明暗双主题高对比球体调色板（浅色模式采用通透深海蓝宝石质感，深色模式维持锐利冷蓝对比） */
function getCobeThemeConfig(isDark: boolean) {
  if (isDark) {
    return {
      dark: 1,
      diffuse: 1.25,
      baseColor: [0.11, 0.17, 0.30] as [number, number, number],
      mapBrightness: 7.4,
      mapBaseBrightness: 0.05,
      glowColor: [0.18, 0.34, 0.66] as [number, number, number],
      markerColor: [0.35, 0.72, 1.0] as [number, number, number],
      selectedMarkerColor: [0.48, 0.90, 1.0] as [number, number, number],
    };
  }
  return {
    dark: 0.65,
    diffuse: 1.5,
    baseColor: [0.16, 0.30, 0.56] as [number, number, number],
    mapBrightness: 9,
    mapBaseBrightness: 0.14,
    glowColor: [0.80, 0.89, 1.0] as [number, number, number],
    markerColor: [0.98, 0.62, 0.14] as [number, number, number],
    selectedMarkerColor: [1.0, 0.84, 0.28] as [number, number, number],
  };
}

export interface GlobeTrafficMapProps {
  countries: InsightsCountry[];
  /** 保留可选属性以兼容既有调用，UI 不展示任何虚构节点名称或徽章 */
  edgeNode?: InsightsEdgeNode;
  selectedCode?: string | null;
  onSelectCountry?: (code: string | null) => void;
  className?: string;
}

/**
 * 无 WebGL 环境降级视图：使用真实 d3-geo geoOrthographic + Natural Earth 110m 矢量球体。
 */
function VectorOrthographicFallback({
  countries,
  defaultCenter,
  selectedCode,
  onSelectCountry,
}: {
  countries: InsightsCountry[];
  defaultCenter: { lat: number; lng: number };
  selectedCode?: string | null;
  onSelectCountry?: (code: string | null) => void;
}) {
  const theme = useGeoTheme();
  const isDark = theme === "dark";
  const world = useMemo(() => getWorldCountriesCollection(), []);
  const graticule = useMemo(() => geoGraticule10(), []);
  const [rotation, setRotation] = useState<[number, number, number]>([
    -defaultCenter.lng,
    -Math.max(-50, Math.min(50, defaultCenter.lat * 0.55)),
    0,
  ]);
  const dragRef = useRef<{ active: boolean; x: number; y: number }>({ active: false, x: 0, y: 0 });

  useEffect(() => {
    if (!selectedCode) return;
    const hit = countries.find((c) => c.code === selectedCode);
    if (hit && Number.isFinite(hit.lat) && Number.isFinite(hit.lng)) {
      setRotation([-hit.lng, -Math.max(-60, Math.min(60, hit.lat * 0.85)), 0]);
    }
  }, [selectedCode, countries]);

  const projection = useMemo(
    () => geoOrthographic().scale(138).translate([170, 154]).clipAngle(90).rotate(rotation),
    [rotation],
  );
  const pathGen = useMemo(() => geoPath(projection), [projection]);

  const activeNumeric = selectedCode ? iso2ToNumeric(selectedCode) : "";
  const numericCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const c of countries) {
      const nid = iso2ToNumeric(c.code);
      if (nid) map.set(nid, (map.get(nid) ?? 0) + c.total);
    }
    return map;
  }, [countries]);
  const maxTotal = Math.max(1, ...countries.map((c) => c.total));

  return (
    <div
      className="relative flex h-full w-full items-center justify-center select-none"
      onPointerDown={(e) => {
        dragRef.current = { active: true, x: e.clientX, y: e.clientY };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        if (!dragRef.current.active) return;
        const dx = e.clientX - dragRef.current.x;
        const dy = e.clientY - dragRef.current.y;
        dragRef.current.x = e.clientX;
        dragRef.current.y = e.clientY;
        setRotation(([lon, lat, roll]) => [
          lon + dx * 0.45,
          Math.max(-65, Math.min(65, lat - dy * 0.35)),
          roll,
        ]);
      }}
      onPointerUp={(e) => {
        dragRef.current.active = false;
        try {
          e.currentTarget.releasePointerCapture(e.pointerId);
        } catch {
          // 忽略已释放指针
        }
      }}
      onPointerLeave={() => {
        dragRef.current.active = false;
      }}
    >
      <svg
        viewBox="0 0 340 308"
        className="h-full max-h-[308px] w-full max-w-[340px] cursor-grab active:cursor-grabbing"
        role="img"
        aria-label="全球访客分布矢量地球仪（支持拖拽旋转）"
      >
        <defs>
          <radialGradient id="lk-ortho-ocean" cx="35%" cy="32%" r="72%">
            <stop offset="0%" stopColor={isDark ? "#20304f" : "#1d355d"} />
            <stop offset="68%" stopColor={isDark ? "#131e33" : "#122340"} />
            <stop offset="100%" stopColor="#0a1426" />
          </radialGradient>
        </defs>
        <circle cx={170} cy={154} r={138} fill="url(#lk-ortho-ocean)" stroke={isDark ? "rgba(96,165,250,0.32)" : "rgba(37,99,235,0.28)"} strokeWidth="1.2" />
        <path d={pathGen(graticule) ?? ""} fill="none" stroke="rgba(148,197,253,0.12)" strokeWidth="0.6" />
        <g>
          {world.features.map((feat, idx) => {
            const nid = normalizeNumericId(feat.id);
            const total = numericCounts.get(nid) ?? 0;
            const isSel = Boolean(activeNumeric && nid === activeNumeric);
            const ratio = total > 0 ? Math.sqrt(total / maxTotal) : 0;
            const fill = isSel
              ? "#fbbf24"
              : total > 0
                ? `rgba(56, 189, 248, ${0.42 + ratio * 0.48})`
                : isDark
                  ? "#334b6e"
                  : "#3b5680";
            return (
              <path
                key={nid || idx}
                d={pathGen(feat) ?? ""}
                fill={fill}
                stroke={isSel ? "#ffffff" : "rgba(15, 23, 42, 0.35)"}
                strokeWidth={isSel ? 1.1 : 0.45}
                className={total > 0 ? "cursor-pointer" : undefined}
                onClick={() => {
                  if (total <= 0) return;
                  const matched = countries.find((c) => iso2ToNumeric(c.code) === nid);
                  if (matched && onSelectCountry) {
                    onSelectCountry(selectedCode === matched.code ? null : matched.code);
                  }
                }}
              />
            );
          })}
        </g>
        {countries.slice(0, 12).map((c) => {
          if (c.total <= 0 || !Number.isFinite(c.lat) || !Number.isFinite(c.lng)) return null;
          const pt = projection([c.lng, c.lat]);
          if (!pt) return null;
          const isSel = selectedCode === c.code;
          const r = (isSel ? 5.2 : 3.2) + Math.sqrt(c.total / maxTotal) * 3.5;
          return (
            <circle
              key={c.code}
              cx={pt[0]}
              cy={pt[1]}
              r={r}
              fill={isSel ? "#fbbf24" : "#38bdf8"}
              stroke="#ffffff"
              strokeWidth={1.1}
              className="cursor-pointer"
              onClick={() => onSelectCountry?.(selectedCode === c.code ? null : c.code)}
            />
          );
        })}
      </svg>

      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          setRotation([-defaultCenter.lng, -Math.max(-50, Math.min(50, defaultCenter.lat * 0.55)), 0]);
          onSelectCountry?.(null);
        }}
        className="absolute right-3 top-3 rounded-lg border border-[var(--line)] bg-[color-mix(in_srgb,var(--surface)_92%,transparent)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--muted)] transition-colors duration-150 hover:border-[var(--line-strong)] hover:text-[var(--fg)]"
      >
        重置视角
      </button>
    </div>
  );
}

/**
 * 真实 cobe WebGL 3D 交互地球仪：
 * - 真实世界七大洲高密度陆地点阵（mapSamples: 20000）
 * - 浅色模式采用深海蓝质感球体 + 高对比冷白陆地，杜绝苍白白气球
 * - 支持鼠标/触控惯性拖拽旋转、prefers-reduced-motion 自动停止自转、selectedCode 平滑聚焦
 * - 浏览器不支持 WebGL 时自动降级为 d3-geo geoOrthographic + world-atlas 真实矢量球体
 */
export function GlobeTrafficMap({
  countries,
  edgeNode,
  selectedCode,
  onSelectCountry,
  className,
}: GlobeTrafficMapProps) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const globeRef = useRef<Globe | null>(null);
  const theme = useGeoTheme();
  const isDark = theme === "dark";
  const [webglFailed, setWebglFailed] = useState(false);

  const webglAvailable = useMemo(() => detectWebGLSupport() && !webglFailed, [webglFailed]);

  // 热点国家列表（按访问量降序，最多取前 18 个上球标注）
  const activeCountries = useMemo(
    () =>
      [...countries]
        .filter((c) => c.total > 0 && Number.isFinite(c.lat) && Number.isFinite(c.lng))
        .sort((a, b) => b.total - a.total)
        .slice(0, 18),
    [countries],
  );

  // 初始朝向：优先聚焦访问量最高的国家，其次采用传入的地理中心或东亚默认视角
  const defaultCenter = useMemo(() => {
    const top = activeCountries[0];
    if (top) return { lat: top.lat, lng: top.lng };
    if (edgeNode && Number.isFinite(edgeNode.lat) && Number.isFinite(edgeNode.lng)) {
      return { lat: edgeNode.lat, lng: edgeNode.lng };
    }
    return { lat: 30, lng: 112 };
  }, [activeCountries, edgeNode]);

  const defaultAngles = useMemo(
    () => locationToAngles(defaultCenter.lat, defaultCenter.lng),
    [defaultCenter.lat, defaultCenter.lng],
  );

  const markers = useMemo<Marker[]>(() => {
    const maxTotal = Math.max(1, ...activeCountries.map((c) => c.total));
    const palette = getCobeThemeConfig(isDark);
    return activeCountries.map((c) => {
      const isSelected = Boolean(selectedCode && c.code === selectedCode);
      const ratio = Math.sqrt(c.total / maxTotal);
      return {
        id: c.code,
        location: [c.lat, c.lng],
        size: isSelected ? 0.088 : 0.036 + ratio * 0.044,
        color: isSelected ? palette.selectedMarkerColor : palette.markerColor,
      };
    });
  }, [activeCountries, isDark, selectedCode]);

  const stateRef = useRef({
    phi: defaultAngles[0],
    theta: defaultAngles[1],
    targetPhi: null as number | null,
    targetTheta: null as number | null,
    velPhi: 0,
    velTheta: 0,
    dragging: false,
    hovering: false,
    lastX: 0,
    lastY: 0,
    reducedMotion: false,
  });

  // 监听 prefers-reduced-motion
  useEffect(() => {
    stateRef.current.reducedMotion = readReducedMotion();
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = (e: MediaQueryListEvent) => {
      stateRef.current.reducedMotion = e.matches;
    };
    mq.addEventListener?.("change", onChange);
    return () => mq.removeEventListener?.("change", onChange);
  }, []);

  // 选中某个国家时，平滑旋转聚焦至其经纬度
  useEffect(() => {
    if (!selectedCode) return;
    const target = activeCountries.find((c) => c.code === selectedCode);
    if (!target) return;
    const [phi, theta] = locationToAngles(target.lat, target.lng);
    stateRef.current.velPhi = 0;
    stateRef.current.velTheta = 0;
    stateRef.current.targetPhi = phi;
    stateRef.current.targetTheta = theta;
  }, [selectedCode, activeCountries]);

  // 创建 cobe WebGL 实例与 60fps 惯性动画循环
  useEffect(() => {
    if (!webglAvailable) return;
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return;

    const readSize = () => {
      const w = Math.max(220, Math.floor(wrap.clientWidth));
      const h = Math.max(220, Math.floor(wrap.clientHeight));
      return Math.min(w, h);
    };

    let currentSize = readSize();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const palette = getCobeThemeConfig(isDark);

    let globe: Globe;
    try {
      globe = createGlobe(canvas, {
        devicePixelRatio: dpr,
        width: currentSize * dpr,
        height: currentSize * dpr,
        phi: stateRef.current.phi,
        theta: stateRef.current.theta,
        dark: palette.dark,
        diffuse: palette.diffuse,
        mapSamples: 20000,
        mapBrightness: palette.mapBrightness,
        mapBaseBrightness: palette.mapBaseBrightness,
        baseColor: palette.baseColor,
        markerColor: palette.markerColor,
        glowColor: palette.glowColor,
        markerElevation: 0.025,
        scale: 0.9,
        markers,
      });
    } catch {
      setWebglFailed(true);
      return;
    }

    globeRef.current = globe;

    let rafId = 0;
    let lastTs = performance.now();

    const frame = (ts: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (ts - lastTs) / 1000));
      lastTs = ts;
      const st = stateRef.current;

      if (!st.dragging) {
        if (st.targetPhi !== null && st.targetTheta !== null) {
          const dPhi = shortestAngleDelta(st.phi, st.targetPhi);
          const dTheta = st.targetTheta - st.theta;
          if (Math.abs(dPhi) < 0.004 && Math.abs(dTheta) < 0.004) {
            st.phi = st.targetPhi;
            st.theta = st.targetTheta;
            st.targetPhi = null;
            st.targetTheta = null;
          } else {
            const ease = st.reducedMotion ? 1 : 0.12;
            st.phi += dPhi * ease;
            st.theta += dTheta * ease;
          }
        } else if (Math.abs(st.velPhi) > 0.0001 || Math.abs(st.velTheta) > 0.0001) {
          st.phi += st.velPhi;
          st.theta = Math.max(-0.85, Math.min(0.85, st.theta + st.velTheta));
          st.velPhi *= 0.92;
          st.velTheta *= 0.92;
        } else if (!st.hovering && !st.reducedMotion) {
          st.phi += dt * 0.22;
        }
      }

      globe.update({
        phi: st.phi,
        theta: st.theta,
      });

      rafId = window.requestAnimationFrame(frame);
    };

    rafId = window.requestAnimationFrame(frame);

    const onResize = () => {
      const nextSize = readSize();
      if (nextSize === currentSize) return;
      currentSize = nextSize;
      const nextDpr = Math.min(window.devicePixelRatio || 1, 2);
      globe.update({
        width: nextSize * nextDpr,
        height: nextSize * nextDpr,
        devicePixelRatio: nextDpr,
      });
    };

    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(onResize) : null;
    ro?.observe(wrap);

    return () => {
      window.cancelAnimationFrame(rafId);
      ro?.disconnect();
      globeRef.current = null;
      globe.destroy();
    };
    // 仅在 WebGL 可用性变更时重建上下文；主题与标记通过下方 update() 平滑更新
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [webglAvailable]);

  // 主题与热点标记实时更新，无需销毁重建 WebGL 上下文
  useEffect(() => {
    const globe = globeRef.current;
    if (!globe) return;
    const palette = getCobeThemeConfig(isDark);
    globe.update({
      dark: palette.dark,
      diffuse: palette.diffuse,
      baseColor: palette.baseColor,
      mapBrightness: palette.mapBrightness,
      mapBaseBrightness: palette.mapBaseBrightness,
      glowColor: palette.glowColor,
      markerColor: palette.markerColor,
      markers,
    });
  }, [isDark, markers]);

  const quickPills = activeCountries.slice(0, 4);

  return (
    <div className={`flex flex-col gap-2.5 ${className ?? ""}`}>
      <div
        ref={wrapRef}
        className="dash-globe-well flex h-[312px] w-full items-center justify-center overflow-hidden select-none"
        onPointerDown={
          webglAvailable
            ? (e) => {
                const st = stateRef.current;
                st.dragging = true;
                st.targetPhi = null;
                st.targetTheta = null;
                st.velPhi = 0;
                st.velTheta = 0;
                st.lastX = e.clientX;
                st.lastY = e.clientY;
                e.currentTarget.setPointerCapture(e.pointerId);
              }
            : undefined
        }
        onPointerMove={
          webglAvailable
            ? (e) => {
                const st = stateRef.current;
                if (!st.dragging) {
                  st.hovering = true;
                  return;
                }
                const dx = e.clientX - st.lastX;
                const dy = e.clientY - st.lastY;
                st.lastX = e.clientX;
                st.lastY = e.clientY;
                const dPhi = dx * 0.008;
                const dTheta = -dy * 0.0065;
                st.phi += dPhi;
                st.theta = Math.max(-0.85, Math.min(0.85, st.theta + dTheta));
                st.velPhi = dPhi;
                st.velTheta = dTheta;
              }
            : undefined
        }
        onPointerUp={
          webglAvailable
            ? (e) => {
                stateRef.current.dragging = false;
                try {
                  e.currentTarget.releasePointerCapture(e.pointerId);
                } catch {
                  // 忽略已释放指针
                }
              }
            : undefined
        }
        onPointerLeave={
          webglAvailable
            ? () => {
                stateRef.current.dragging = false;
                stateRef.current.hovering = false;
              }
            : undefined
        }
      >
        {webglAvailable ? (
          <>
            <div className="flex h-full w-full items-center justify-center overflow-hidden p-1">
              <canvas
                ref={canvasRef}
                className="mx-auto block aspect-square h-full max-h-[300px] w-auto max-w-full cursor-grab touch-none active:cursor-grabbing"
                role="img"
                aria-label="全球访客分布 3D 交互地球仪，支持拖拽旋转查看各地区访问热点"
              />
            </div>

            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                stateRef.current.velPhi = 0;
                stateRef.current.velTheta = 0;
                stateRef.current.targetPhi = defaultAngles[0];
                stateRef.current.targetTheta = defaultAngles[1];
                onSelectCountry?.(null);
              }}
              className="absolute right-3 top-3 rounded-lg border border-[var(--line)] bg-[color-mix(in_srgb,var(--surface)_92%,transparent)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--muted)] transition-colors duration-150 hover:border-[var(--line-strong)] hover:text-[var(--fg)]"
              title="重置地球仪视角"
            >
              重置视角
            </button>
          </>
        ) : (
          <VectorOrthographicFallback
            countries={activeCountries}
            defaultCenter={defaultCenter}
            selectedCode={selectedCode}
            onSelectCountry={onSelectCountry}
          />
        )}
      </div>

      {/* 热点国家快捷切换胶囊（不遮挡地球仪主体） */}
      <div className="flex min-h-[28px] flex-wrap items-center gap-1.5">
        {quickPills.length > 0 ? (
          <>
            <span className="mr-0.5 text-[11.5px] text-[var(--muted)]">热点定位：</span>
            {quickPills.map((c) => {
              const isSelected = selectedCode === c.code;
              return (
                <button
                  key={c.code}
                  type="button"
                  onClick={() => onSelectCountry?.(isSelected ? null : c.code)}
                  className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11.5px] font-medium transition-colors duration-150 ${
                    isSelected
                      ? "border-[var(--tone-blue-border)] bg-[var(--tone-blue-bg)] text-[var(--tone-blue-fg)]"
                      : "border-[var(--line)] bg-[var(--surface)] text-[var(--fg)] hover:border-[var(--line-strong)] hover:bg-[var(--surface-subtle)]"
                  }`}
                >
                  <span
                    className="h-1.5 w-1.5 rounded-full"
                    style={{
                      backgroundColor: isSelected
                        ? isDark
                          ? "#38bdf8"
                          : "#1d4ed8"
                        : "#3b82f6",
                    }}
                    aria-hidden="true"
                  />
                  <span>{c.name_zh || c.code}</span>
                </button>
              );
            })}
          </>
        ) : (
          <span className="text-[11.5px] text-[var(--muted)]">
            当前时间窗暂无地区热点，产生访问后可在此快速定位。
          </span>
        )}
      </div>
    </div>
  );
}
