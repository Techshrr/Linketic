import { useEffect, useMemo, useRef, useState } from "react";
import { geoDistance, geoGraticule, geoInterpolate, geoOrthographic, geoPath } from "d3-geo";
import { Icon } from "@linketic/ui";
import { formatSharePct, type InsightsCountry, type InsightsEdgeNode } from "../lib/apiM6";
import {
  ISO2_ZH_FALLBACK,
  getWorldCountriesCollection,
  iso2ToNumeric,
  normalizeNumericId,
  useGeoTheme,
} from "./geoBasemap";

const TWO_PI = Math.PI * 2;
const DEG2RAD = Math.PI / 180;

/** 严格遵守 N07：仅当明确非未知地区、经纬度有限且非 (0,0) 占位点时才允许绘制球面热点 */
export function hasValidGeoLocation(c: InsightsCountry): boolean {
  if (c.location_known === false) return false;
  if (!Number.isFinite(c.lat) || !Number.isFinite(c.lng)) return false;
  const code = (c.code || "").trim().toUpperCase();
  if (!code || code === "XX" || code === "ZZ" || code === "UNKNOWN" || code === "UNK") {
    return false;
  }
  if (Math.abs(c.lat) < 0.001 && Math.abs(c.lng) < 0.001) return false;
  return true;
}

function normalizeLon(lon: number): number {
  let out = ((lon + 180) % 360 + 360) % 360 - 180;
  if (out === -180) out = 180;
  return out;
}

function shortestLonDelta(from: number, to: number): number {
  let diff = (to - from) % 360;
  if (diff > 180) diff -= 360;
  if (diff < -180) diff += 360;
  return diff;
}

function clampLat(lat: number): number {
  return Math.max(-42, Math.min(42, lat));
}

function easeOutCubic(t: number): number {
  return 1 - Math.pow(1 - Math.max(0, Math.min(1, t)), 3);
}

function isValidEdgeCoord(edgeNode?: InsightsEdgeNode): edgeNode is InsightsEdgeNode {
  if (!edgeNode) return false;
  if (!Number.isFinite(edgeNode.lat) || !Number.isFinite(edgeNode.lng)) return false;
  return !(Math.abs(edgeNode.lat) < 0.001 && Math.abs(edgeNode.lng) < 0.001);
}

function readReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function getCountryChoroplethColor(ratio: number, isDark: boolean, isSelected: boolean): string {
  const t = Math.max(0, Math.min(1, ratio));
  if (isSelected) {
    return isDark ? "#fbbf24" : "#1e40af";
  }
  if (isDark) {
    if (t >= 0.72) return "#3b82f6";
    if (t >= 0.42) return "#2563eb";
    if (t >= 0.18) return "#1d4ed8";
    return "#1e3a8a";
  }
  if (t >= 0.72) return "#1d4ed8";
  if (t >= 0.42) return "#2563eb";
  if (t >= 0.18) return "#3b82f6";
  return "#60a5fa";
}

interface ProjectedMarker {
  country: InsightsCountry;
  x: number;
  y: number;
  r: number;
  visible: boolean;
}

interface HoveredTip {
  country: InsightsCountry;
  x: number;
  y: number;
}

export interface GlobeTrafficMapProps {
  countries: InsightsCountry[];
  /** 保留可选属性以兼容既有调用，仅在无真实热点时用作默认初始视角参考 */
  edgeNode?: InsightsEdgeNode;
  selectedCode?: string | null;
  onSelectCountry?: (code: string | null) => void;
  className?: string;
}

/**
 * 2x 高清 Canvas 实时 60fps 3D 矢量海洋地球仪（基于 d3-geo geoOrthographic + world-atlas 110m）：
 * - 零 WebGL 黑球兼容性问题，明暗双主题均呈现锐利通透的立体球面质感
 * - 浅色模式：冰海蓝径向光照 + 外大气光晕 + 15° 经纬网格 + 柔和浅白大陆 + 皇家蓝热力着色 + 流光弧线
 * - 深色模式：曜石深海蓝球体 + 电蓝大气环 + 青蓝细网格 + 冷灰蓝大陆 + 电蓝/琥珀发光热点与流动光弧
 * - 严格遵守 N07：仅绘制已知有效经纬度的地区热点与定位按钮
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
  const activePointerIdRef = useRef<number | null>(null);
  const theme = useGeoTheme();
  const isDark = theme === "dark";
  const [hoveredTip, setHoveredTip] = useState<HoveredTip | null>(null);
  const [resetting, setResetting] = useState(false);
  const [justReset, setJustReset] = useState(false);
  const resetFeedbackTimerRef = useRef<number | null>(null);
  const justResetTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (resetFeedbackTimerRef.current !== null) {
        window.clearTimeout(resetFeedbackTimerRef.current);
      }
      if (justResetTimerRef.current !== null) {
        window.clearTimeout(justResetTimerRef.current);
      }
    };
  }, []);

  const world = useMemo(() => getWorldCountriesCollection(), []);
  const graticule = useMemo(() => geoGraticule().step([15, 15])(), []);

  // 仅保留符合 N07 的有效地理位置国家，按访问量降序取前 18 个上球标注
  const activeCountries = useMemo(
    () =>
      [...countries]
        .filter((c) => c.total > 0 && hasValidGeoLocation(c))
        .sort((a, b) => b.total - a.total)
        .slice(0, 18),
    [countries],
  );

  // 用于大陆多边形热力填色的 numericId 索引
  const numericMap = useMemo(() => {
    const map = new Map<string, InsightsCountry>();
    for (const c of activeCountries) {
      const nid = iso2ToNumeric(c.code);
      if (nid) map.set(nid, c);
    }
    return map;
  }, [activeCountries]);

  const maxTotal = useMemo(
    () => Math.max(1, ...activeCountries.map((c) => c.total)),
    [activeCountries],
  );

  // 构建球面连接光弧（多地区由 Top1 向其他热门地区辐射；仅 1 地区且存在有效不同坐标边缘节点时连线至边缘节点）
  const arcs = useMemo(() => {
    if (activeCountries.length === 1) {
      const only = activeCountries[0]!;
      if (isValidEdgeCoord(edgeNode)) {
        const from: [number, number] = [edgeNode.lng, edgeNode.lat];
        const to: [number, number] = [only.lng, only.lat];
        if (geoDistance(from, to) > 0.08) {
          return [
            {
              id: `edge-${only.code}`,
              from,
              to,
              destCode: only.code,
              phaseOffset: 0,
              speed: 0.28,
              weight: 0.78,
            },
          ];
        }
      }
      return [];
    }
    if (activeCountries.length < 2) return [];
    const hub = activeCountries[0]!;
    return activeCountries.slice(1, 8).map((dest, idx) => ({
      id: `${hub.code}-${dest.code}`,
      from: [hub.lng, hub.lat] as [number, number],
      to: [dest.lng, dest.lat] as [number, number],
      destCode: dest.code,
      phaseOffset: idx * 0.27,
      speed: 0.26 + (idx % 3) * 0.055,
      weight: Math.max(0.45, Math.sqrt(dest.total / maxTotal)),
    }));
  }, [activeCountries, edgeNode, maxTotal]);

  const defaultRotation = useMemo<[number, number]>(() => {
    const top = activeCountries[0];
    if (top) {
      return [normalizeLon(-top.lng), clampLat(-top.lat * 0.72)];
    }
    if (isValidEdgeCoord(edgeNode)) {
      return [normalizeLon(-edgeNode.lng), clampLat(-edgeNode.lat * 0.65)];
    }
    return [-108, -24];
  }, [activeCountries, edgeNode]);

  const stateRef = useRef({
    lon: defaultRotation[0],
    lat: defaultRotation[1],
    targetLon: null as number | null,
    targetLat: null as number | null,
    resetAnim: null as {
      startTs: number;
      durationMs: number;
      fromLon: number;
      fromLat: number;
      toLon: number;
      toLat: number;
    } | null,
    velLon: 0,
    velLat: 0,
    dragging: false,
    movedDuringDrag: false,
    hovering: false,
    pointerX: 0,
    pointerY: 0,
    lastX: 0,
    lastY: 0,
    reducedMotion: false,
    projectedMarkers: [] as ProjectedMarker[],
  });

  // 同步最新的渲染参数到 ref，避免高频动画循环反复销毁重启
  const dataRef = useRef({
    isDark,
    world,
    graticule,
    activeCountries,
    numericMap,
    maxTotal,
    arcs,
    selectedCode: selectedCode ?? null,
  });
  dataRef.current = {
    isDark,
    world,
    graticule,
    activeCountries,
    numericMap,
    maxTotal,
    arcs,
    selectedCode: selectedCode ?? null,
  };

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

  // 窗口失焦或标签页隐藏时兜底终止拖拽并安全释放指针捕获，避免切回后滚轮/交互卡死
  useEffect(() => {
    const releaseDrag = () => {
      const st = stateRef.current;
      st.dragging = false;
      st.hovering = false;
      const pid = activePointerIdRef.current;
      activePointerIdRef.current = null;
      const canvas = canvasRef.current;
      if (pid !== null && canvas) {
        try {
          if (typeof canvas.hasPointerCapture !== "function" || canvas.hasPointerCapture(pid)) {
            canvas.releasePointerCapture(pid);
          }
        } catch {
          // 忽略已失效或已释放的指针
        }
      }
      setHoveredTip(null);
    };
    const onVisibilityChange = () => {
      if (document.hidden || document.visibilityState !== "visible") {
        releaseDrag();
      }
    };
    window.addEventListener("blur", releaseDrag);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("blur", releaseDrag);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  // 选中某个国家时平滑缓动聚焦到其经纬度
  useEffect(() => {
    if (!selectedCode) return;
    const target = activeCountries.find(
      (c) => c.code.toUpperCase() === selectedCode.toUpperCase(),
    );
    if (!target) return;
    const st = stateRef.current;
    st.velLon = 0;
    st.velLat = 0;
    st.targetLon = normalizeLon(-target.lng);
    st.targetLat = clampLat(-target.lat * 0.78);
  }, [selectedCode, activeCountries]);

  // 2x 高清 Canvas 60fps 渲染主循环
  useEffect(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let width = 320;
    let height = 312;
    let dpr = Math.min(window.devicePixelRatio || 1, 2);

    const resize = () => {
      const nextW = Math.max(240, Math.floor(wrap.clientWidth));
      const nextH = Math.max(240, Math.floor(wrap.clientHeight));
      const nextDpr = Math.min(window.devicePixelRatio || 1, 2);
      if (nextW === width && nextH === height && nextDpr === dpr && canvas.width === Math.floor(nextW * nextDpr)) {
        return;
      }
      width = nextW;
      height = nextH;
      dpr = nextDpr;
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    };
    resize();

    const projection = geoOrthographic().clipAngle(90).precision(0.65);
    const pathGen = geoPath(projection, ctx);

    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(resize) : null;
    ro?.observe(wrap);

    let rafId = 0;
    let lastTs = performance.now();

    const draw = (ts: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (ts - lastTs) / 1000));
      lastTs = ts;
      const st = stateRef.current;
      const cur = dataRef.current;
      const elapsedSec = ts / 1000;

      // 物理阻尼、500ms 复位插值与轻柔自动旋转
      if (!st.dragging) {
        if (st.resetAnim) {
          const { startTs, durationMs, fromLon, fromLat, toLon, toLat } = st.resetAnim;
          const rawT = st.reducedMotion ? 1 : Math.min(1, (ts - startTs) / durationMs);
          const eased = easeOutCubic(rawT);
          st.lon = normalizeLon(fromLon + shortestLonDelta(fromLon, toLon) * eased);
          st.lat = clampLat(fromLat + (toLat - fromLat) * eased);
          if (rawT >= 1) {
            st.lon = toLon;
            st.lat = toLat;
            st.resetAnim = null;
          }
        } else if (st.targetLon !== null && st.targetLat !== null) {
          const dLon = shortestLonDelta(st.lon, st.targetLon);
          const dLat = st.targetLat - st.lat;
          if (Math.abs(dLon) < 0.15 && Math.abs(dLat) < 0.15) {
            st.lon = st.targetLon;
            st.lat = st.targetLat;
            st.targetLon = null;
            st.targetLat = null;
          } else {
            const ease = st.reducedMotion ? 1 : 0.11;
            st.lon = normalizeLon(st.lon + dLon * ease);
            st.lat = clampLat(st.lat + dLat * ease);
          }
        } else if (Math.abs(st.velLon) > 0.015 || Math.abs(st.velLat) > 0.015) {
          st.lon = normalizeLon(st.lon + st.velLon);
          st.lat = clampLat(st.lat + st.velLat);
          st.velLon *= 0.9;
          st.velLat *= 0.88;
        } else if (!st.hovering && !st.reducedMotion) {
          st.lon = normalizeLon(st.lon - dt * 5.2);
        }
      }

      const cx = width / 2;
      const cy = height / 2;
      const radius = Math.max(88, Math.min(width, height) * 0.42);
      const centerGeo: [number, number] = [-st.lon, -st.lat];

      projection.scale(radius).translate([cx, cy]).rotate([st.lon, st.lat, 0]);

      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      // 1. 克制外大气光晕（暗色融入纯炭灰背景，拒绝廉价赛博蓝雾）
      const haloGrad = ctx.createRadialGradient(cx, cy, radius * 0.92, cx, cy, radius * 1.22);
      if (cur.isDark) {
        haloGrad.addColorStop(0, "rgba(255, 255, 255, 0.075)");
        haloGrad.addColorStop(0.45, "rgba(59, 130, 246, 0.05)");
        haloGrad.addColorStop(1, "rgba(12, 12, 15, 0)");
      } else {
        haloGrad.addColorStop(0, "rgba(9, 9, 11, 0.07)");
        haloGrad.addColorStop(0.55, "rgba(37, 99, 235, 0.04)");
        haloGrad.addColorStop(1, "rgba(248, 248, 250, 0)");
      }
      ctx.fillStyle = haloGrad;
      ctx.beginPath();
      ctx.arc(cx, cy, radius * 1.22, 0, TWO_PI);
      ctx.fill();

      // 2. 海洋球体立体径向光照（暗色克制深炭海洋，浅色干净微灰纸白）
      const oceanGrad = ctx.createRadialGradient(
        cx - radius * 0.34,
        cy - radius * 0.32,
        radius * 0.08,
        cx,
        cy,
        radius,
      );
      if (cur.isDark) {
        oceanGrad.addColorStop(0, "#1c1d23");
        oceanGrad.addColorStop(0.58, "#121318");
        oceanGrad.addColorStop(1, "#0c0c0f");
      } else {
        oceanGrad.addColorStop(0, "#ffffff");
        oceanGrad.addColorStop(0.56, "#f4f4f6");
        oceanGrad.addColorStop(1, "#e7e8ee");
      }
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, TWO_PI);
      ctx.fillStyle = oceanGrad;
      ctx.fill();

      // 裁剪到球面内部绘制网格与大陆
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, TWO_PI);
      ctx.clip();

      // 3. 纤细 15° 经纬网格
      ctx.beginPath();
      pathGen(cur.graticule);
      ctx.strokeStyle = cur.isDark ? "rgba(255, 255, 255, 0.06)" : "rgba(9, 9, 11, 0.065)";
      ctx.lineWidth = 0.6;
      ctx.stroke();

      // 4. 真实七大洲矢量大陆多边形与热力填色
      const selectedUpper = cur.selectedCode?.toUpperCase() || "";
      for (const feat of cur.world.features) {
        const nid = normalizeNumericId(feat.id);
        const match = nid ? cur.numericMap.get(nid) : undefined;
        const isSel = Boolean(match && selectedUpper && match.code.toUpperCase() === selectedUpper);
        const ratio = match ? match.total / cur.maxTotal : 0;

        ctx.beginPath();
        pathGen(feat);
        if (match) {
          ctx.fillStyle = getCountryChoroplethColor(ratio, cur.isDark, isSel);
          ctx.fill();
          ctx.strokeStyle = isSel
            ? cur.isDark
              ? "#fef3c7"
              : "#ffffff"
            : cur.isDark
              ? "rgba(255, 255, 255, 0.28)"
              : "rgba(255, 255, 255, 0.85)";
          ctx.lineWidth = isSel ? 1.25 : 0.65;
          ctx.stroke();
        } else {
          ctx.fillStyle = cur.isDark ? "#23252c" : "#ffffff";
          ctx.fill();
          ctx.strokeStyle = cur.isDark ? "rgba(255, 255, 255, 0.14)" : "rgba(9, 9, 11, 0.16)";
          ctx.lineWidth = 0.55;
          ctx.stroke();
        }
      }

      // 5. 柔和球面高光反射
      const sheen = ctx.createRadialGradient(
        cx - radius * 0.36,
        cy - radius * 0.36,
        radius * 0.02,
        cx - radius * 0.25,
        cy - radius * 0.25,
        radius * 0.85,
      );
      if (cur.isDark) {
        sheen.addColorStop(0, "rgba(255, 255, 255, 0.075)");
        sheen.addColorStop(1, "rgba(12, 12, 15, 0)");
      } else {
        sheen.addColorStop(0, "rgba(255, 255, 255, 0.56)");
        sheen.addColorStop(1, "rgba(255, 255, 255, 0)");
      }
      ctx.fillStyle = sheen;
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, TWO_PI);
      ctx.fill();
      ctx.restore();

      // 6. 球面外缘描边
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, TWO_PI);
      ctx.strokeStyle = cur.isDark ? "rgba(255, 255, 255, 0.14)" : "rgba(9, 9, 11, 0.12)";
      ctx.lineWidth = 1.05;
      ctx.stroke();

      // 7. 带动态流光粒子的 3D 球面连接光弧（严格裁剪在球面内，地平线前平滑淡出）
      const HORIZON = Math.PI * 0.485;
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, radius - 0.5, 0, TWO_PI);
      ctx.clip();

      for (let arcIdx = 0; arcIdx < cur.arcs.length; arcIdx++) {
        const arc = cur.arcs[arcIdx]!;
        const interp = geoInterpolate(arc.from, arc.to);
        const isArcActive = Boolean(
          selectedUpper && arc.destCode.toUpperCase() === selectedUpper,
        );
        const steps = 48;
        const pts: Array<{ x: number; y: number; fade: number } | null> = [];
        const arcDist = geoDistance(arc.from, arc.to);
        const lift = Math.min(0.11, 0.032 + arcDist * 0.045);

        // 计算投影平面上的柔和法线偏移，避免跨欧亚航线显得生硬笔直像直线辐条
        const pFrom = projection(arc.from);
        const pTo = projection(arc.to);
        let nx = 0;
        let ny = -1;
        let curveAmp = 0;
        if (pFrom && pTo) {
          const sx = pTo[0] - pFrom[0];
          const sy = pTo[1] - pFrom[1];
          const chordLen = Math.hypot(sx, sy);
          if (chordLen > 6) {
            nx = -sy / chordLen;
            ny = sx / chordLen;
            // 统一朝球心上方/外侧微拱，并随索引做轻微层次分离
            const sign = ny <= 0 ? 1 : -1;
            nx *= sign;
            ny *= sign;
            const spread = 0.14 + (arcIdx % 3) * 0.028;
            curveAmp = Math.min(radius * 0.22, chordLen * spread);
          }
        }

        const evalArcPoint = (t: number): { x: number; y: number; fade: number } | null => {
          const lonLat = interp(t);
          const dist = geoDistance(lonLat, centerGeo);
          if (dist >= HORIZON) return null;
          const projected = projection(lonLat);
          if (!projected) return null;
          const fade = Math.min(1, Math.max(0, (HORIZON - dist) / 0.22));
          const bell = Math.sin(t * Math.PI);
          const elevation = bell * lift;
          const dx = projected[0] - cx;
          const dy = projected[1] - cy;
          const bx = cx + dx * (1 + elevation) + nx * bell * curveAmp;
          const by = cy + dy * (1 + elevation) + ny * bell * curveAmp;
          // 确保偏移后的控制点始终收束在球面裁剪半径之内，杜绝外溢飘线
          const rx = bx - cx;
          const ry = by - cy;
          const rDist = Math.hypot(rx, ry);
          const maxR = radius - 3;
          if (rDist > maxR && rDist > 0) {
            const scale = maxR / rDist;
            return { x: cx + rx * scale, y: cy + ry * scale, fade };
          }
          return { x: bx, y: by, fade };
        };

        let validCount = 0;
        for (let i = 0; i <= steps; i++) {
          const pt = evalArcPoint(i / steps);
          pts.push(pt);
          if (pt) validCount++;
        }

        // 跳过有效采样过少的边缘碎段
        if (validCount < 4) continue;

        // 逐段绘制基础弧线轨迹并按地平线距离平滑淡出
        const baseAlpha = cur.isDark
          ? isArcActive
            ? 0.82
            : 0.3 + arc.weight * 0.26
          : isArcActive
            ? 0.86
            : 0.3 + arc.weight * 0.28;
        ctx.lineWidth = isArcActive ? 1.7 : 1.1;
        ctx.lineCap = "round";
        for (let i = 1; i < pts.length; i++) {
          const p0 = pts[i - 1];
          const p1 = pts[i];
          if (!p0 || !p1) continue;
          const segFade = Math.min(p0.fade, p1.fade);
          if (segFade <= 0.02) continue;
          const a = baseAlpha * segFade;
          ctx.beginPath();
          ctx.moveTo(p0.x, p0.y);
          ctx.lineTo(p1.x, p1.y);
          ctx.strokeStyle = cur.isDark
            ? isArcActive
              ? `rgba(251, 191, 36, ${a})`
              : `rgba(56, 189, 248, ${a})`
            : isArcActive
              ? `rgba(30, 64, 175, ${a})`
              : `rgba(37, 99, 235, ${a})`;
          ctx.stroke();
        }

        // 动态流光粒子彗尾（沿同一弯曲光弧轨迹行进）
        if (!st.reducedMotion) {
          const headT = (elapsedSec * arc.speed + arc.phaseOffset) % 1;
          const tailLen = 0.22;
          const segs = 12;
          for (let s = 0; s < segs; s++) {
            const t0 = headT - tailLen * (1 - s / segs);
            const t1 = headT - tailLen * (1 - (s + 1) / segs);
            if (t0 < 0 || t1 > 1 || t1 < 0) continue;
            const ep0 = evalArcPoint(t0);
            const ep1 = evalArcPoint(t1);
            if (!ep0 || !ep1) continue;
            const segFade = Math.min(ep0.fade, ep1.fade);
            if (segFade <= 0.04) continue;
            const alpha = ((s + 1) / segs) * segFade;
            ctx.beginPath();
            ctx.moveTo(ep0.x, ep0.y);
            ctx.lineTo(ep1.x, ep1.y);
            ctx.strokeStyle = cur.isDark
              ? isArcActive
                ? `rgba(253, 224, 71, ${alpha})`
                : `rgba(125, 211, 252, ${alpha * 0.95})`
              : `rgba(29, 78, 216, ${alpha * 0.92})`;
            ctx.lineWidth = (isArcActive ? 2.4 : 1.9) * (0.4 + 0.6 * ((s + 1) / segs));
            ctx.lineCap = "round";
            ctx.stroke();
          }

          // 粒子亮核
          const hp = evalArcPoint(headT);
          if (hp && hp.fade >= 0.08) {
            ctx.beginPath();
            ctx.arc(hp.x, hp.y, isArcActive ? 3.1 : 2.3, 0, TWO_PI);
            ctx.fillStyle = cur.isDark
              ? isArcActive
                ? `rgba(253, 224, 71, ${hp.fade})`
                : `rgba(224, 242, 254, ${hp.fade})`
              : `rgba(255, 255, 255, ${hp.fade})`;
            ctx.fill();
          }
        }
      }

      ctx.restore();

      // 8. 呼吸脉冲发光热点标记
      const nextProjected: ProjectedMarker[] = [];
      for (let i = 0; i < cur.activeCountries.length; i++) {
        const c = cur.activeCountries[i]!;
        const lonLat: [number, number] = [c.lng, c.lat];
        const visible = geoDistance(lonLat, centerGeo) <= Math.PI * 0.485;
        const pt = visible ? projection(lonLat) : null;
        if (!visible || !pt) {
          nextProjected.push({ country: c, x: -999, y: -999, r: 0, visible: false });
          continue;
        }
        const isSel = Boolean(selectedUpper && c.code.toUpperCase() === selectedUpper);
        const isSingleRegion = cur.activeCountries.length === 1;
        const ratio = Math.sqrt(c.total / cur.maxTotal);
        const r = (isSel ? 5.0 : 3.2) + ratio * 3.4;
        nextProjected.push({ country: c, x: pt[0], y: pt[1], r, visible: true });

        // 呼吸波纹（单地区时额外呈现克制双环聚焦脉冲，避免孤零零一个点）
        const pulse = st.reducedMotion ? 0.5 : (elapsedSec * 0.92 + i * 0.37) % 1;
        const pulseR = r + pulse * (isSel || isSingleRegion ? 18 : 10);
        const pulseAlpha = (1 - pulse) * (isSel || isSingleRegion ? 0.62 : 0.4);
        ctx.save();
        ctx.beginPath();
        ctx.arc(cx, cy, radius, 0, TWO_PI);
        ctx.clip();
        ctx.beginPath();
        ctx.arc(pt[0], pt[1], pulseR, 0, TWO_PI);
        ctx.strokeStyle = cur.isDark
          ? isSel
            ? `rgba(251, 191, 36, ${pulseAlpha})`
            : `rgba(96, 165, 250, ${pulseAlpha})`
          : isSel
            ? `rgba(30, 64, 175, ${pulseAlpha})`
            : `rgba(37, 99, 235, ${pulseAlpha})`;
        ctx.lineWidth = isSel || isSingleRegion ? 1.5 : 1.15;
        ctx.stroke();

        if (isSingleRegion) {
          const pulse2 = st.reducedMotion ? 0.2 : (pulse + 0.5) % 1;
          const pulseR2 = r + pulse2 * 22;
          const pulseAlpha2 = (1 - pulse2) * 0.34;
          ctx.beginPath();
          ctx.arc(pt[0], pt[1], pulseR2, 0, TWO_PI);
          ctx.strokeStyle = cur.isDark
            ? `rgba(96, 165, 250, ${pulseAlpha2})`
            : `rgba(37, 99, 235, ${pulseAlpha2})`;
          ctx.lineWidth = 1;
          ctx.stroke();
        }
        ctx.restore();

        // 柔和发光底圈
        ctx.beginPath();
        ctx.arc(pt[0], pt[1], r + 3, 0, TWO_PI);
        ctx.fillStyle = cur.isDark
          ? isSel
            ? "rgba(251, 191, 36, 0.26)"
            : "rgba(96, 165, 250, 0.22)"
          : isSel
            ? "rgba(30, 64, 175, 0.22)"
            : "rgba(37, 99, 235, 0.18)";
        ctx.fill();

        // 实体热点核心
        ctx.beginPath();
        ctx.arc(pt[0], pt[1], r, 0, TWO_PI);
        ctx.fillStyle = cur.isDark
          ? isSel
            ? "#fbbf24"
            : "#60a5fa"
          : isSel
            ? "#1e40af"
            : "#2563eb";
        ctx.fill();
        ctx.strokeStyle = cur.isDark ? "#0c0c0f" : "#ffffff";
        ctx.lineWidth = 1.4;
        ctx.stroke();

        // 仅给选中态或前 3 大热点绘制清晰标签（避免拥挤重叠）
        if (isSel || i < 3) {
          const label = c.name_zh || ISO2_ZH_FALLBACK[c.code.toUpperCase()] || c.code;
          ctx.font = `${isSel ? "600" : "500"} 11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
          ctx.textAlign = "left";
          ctx.textBaseline = "middle";
          const lx = pt[0] + r + 6;
          const ly = pt[1];
          ctx.lineWidth = 3;
          ctx.strokeStyle = cur.isDark ? "rgba(9, 9, 11, 0.9)" : "rgba(255, 255, 255, 0.92)";
          ctx.strokeText(label, lx, ly);
          ctx.fillStyle = cur.isDark ? (isSel ? "#fef3c7" : "#fafafa") : "#09090b";
          ctx.fillText(label, lx, ly);
        }
      }

      st.projectedMarkers = nextProjected;
      ctx.restore();
      rafId = window.requestAnimationFrame(draw);
    };

    rafId = window.requestAnimationFrame(draw);

    return () => {
      window.cancelAnimationFrame(rafId);
      ro?.disconnect();
    };
  }, []);

  const hitTestMarker = (localX: number, localY: number): ProjectedMarker | null => {
    let best: ProjectedMarker | null = null;
    let bestDist = Infinity;
    for (const m of stateRef.current.projectedMarkers) {
      if (!m.visible) continue;
      const d = Math.hypot(localX - m.x, localY - m.y);
      const hitRadius = Math.max(13, m.r + 7);
      if (d <= hitRadius && d < bestDist) {
        best = m;
        bestDist = d;
      }
    }
    return best;
  };

  const handleResetView = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    const st = stateRef.current;
    st.dragging = false;
    st.hovering = false;
    st.velLon = 0;
    st.velLat = 0;
    st.targetLon = null;
    st.targetLat = null;
    st.resetAnim = {
      startTs: performance.now(),
      durationMs: 500,
      fromLon: st.lon,
      fromLat: st.lat,
      toLon: defaultRotation[0],
      toLat: defaultRotation[1],
    };
    setHoveredTip(null);
    onSelectCountry?.(null);
    setResetting(true);
    setJustReset(true);
    if (resetFeedbackTimerRef.current !== null) {
      window.clearTimeout(resetFeedbackTimerRef.current);
    }
    resetFeedbackTimerRef.current = window.setTimeout(() => {
      setResetting(false);
    }, 520);
    if (justResetTimerRef.current !== null) {
      window.clearTimeout(justResetTimerRef.current);
    }
    justResetTimerRef.current = window.setTimeout(() => {
      setJustReset(false);
    }, 900);
  };

  const quickPills = activeCountries.slice(0, 4);

  return (
    <div className={`flex flex-col gap-2.5 ${className ?? ""}`}>
      <div
        ref={wrapRef}
        className="dash-globe-well relative flex h-[312px] w-full items-center justify-center overflow-hidden select-none"
      >
        <canvas
          ref={canvasRef}
          className="block h-full w-full cursor-grab touch-none active:cursor-grabbing"
          role="img"
          aria-label="全球访客分布 3D 矢量交互地球仪，支持拖拽旋转查看各地区访问热点"
          onPointerDown={(e) => {
            const st = stateRef.current;
            st.dragging = true;
            st.movedDuringDrag = false;
            st.resetAnim = null;
            st.targetLon = null;
            st.targetLat = null;
            st.velLon = 0;
            st.velLat = 0;
            st.lastX = e.clientX;
            st.lastY = e.clientY;
            activePointerIdRef.current = e.pointerId;
            try {
              e.currentTarget.setPointerCapture(e.pointerId);
            } catch {
              // 忽略不支持指针捕获的环境
            }
          }}
          onPointerMove={(e) => {
            const st = stateRef.current;
            const rect = e.currentTarget.getBoundingClientRect();
            const lx = e.clientX - rect.left;
            const ly = e.clientY - rect.top;
            st.pointerX = lx;
            st.pointerY = ly;

            if (st.dragging) {
              const dx = e.clientX - st.lastX;
              const dy = e.clientY - st.lastY;
              if (Math.hypot(dx, dy) > 2) st.movedDuringDrag = true;
              st.lastX = e.clientX;
              st.lastY = e.clientY;
              const dLon = dx * 0.42;
              const dLat = -dy * 0.32;
              st.lon = normalizeLon(st.lon + dLon);
              st.lat = clampLat(st.lat + dLat);
              st.velLon = dLon * 0.78;
              st.velLat = dLat * 0.6;
              setHoveredTip(null);
              return;
            }

            st.hovering = true;
            const hit = hitTestMarker(lx, ly);
            if (hit) {
              setHoveredTip({ country: hit.country, x: hit.x, y: hit.y });
            } else {
              setHoveredTip(null);
            }
          }}
          onPointerUp={(e) => {
            const st = stateRef.current;
            const wasClick = !st.movedDuringDrag;
            st.dragging = false;
            activePointerIdRef.current = null;
            try {
              if (
                typeof e.currentTarget.hasPointerCapture !== "function" ||
                e.currentTarget.hasPointerCapture(e.pointerId)
              ) {
                e.currentTarget.releasePointerCapture(e.pointerId);
              }
            } catch {
              // 忽略已释放指针
            }
            if (wasClick) {
              const rect = e.currentTarget.getBoundingClientRect();
              const hit = hitTestMarker(e.clientX - rect.left, e.clientY - rect.top);
              if (hit) {
                const code = hit.country.code;
                onSelectCountry?.(selectedCode === code ? null : code);
              }
            }
          }}
          onPointerCancel={(e) => {
            const st = stateRef.current;
            st.dragging = false;
            st.hovering = false;
            activePointerIdRef.current = null;
            try {
              if (
                typeof e.currentTarget.hasPointerCapture !== "function" ||
                e.currentTarget.hasPointerCapture(e.pointerId)
              ) {
                e.currentTarget.releasePointerCapture(e.pointerId);
              }
            } catch {
              // 忽略已释放指针
            }
            setHoveredTip(null);
          }}
          onPointerLeave={() => {
            stateRef.current.dragging = false;
            stateRef.current.hovering = false;
            activePointerIdRef.current = null;
            setHoveredTip(null);
          }}
        />

        {/* 轻巧悬停浮标 */}
        {hoveredTip ? (
          <div
            className="dash-map-tooltip"
            style={{
              left: Math.min(Math.max(12, hoveredTip.x + 14), 200),
              top: Math.max(12, hoveredTip.y - 44),
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-[var(--fg)]">
                {hoveredTip.country.name_zh ||
                  ISO2_ZH_FALLBACK[hoveredTip.country.code.toUpperCase()] ||
                  hoveredTip.country.code}
              </span>
              <span className="lk-tabular font-semibold text-[var(--brand)]">
                {formatSharePct(hoveredTip.country.share)}
              </span>
            </div>
            <div className="lk-tabular mt-0.5 text-[11px] text-[var(--muted)]">
              访问 {hoveredTip.country.total.toLocaleString()} · 点击 {hoveredTip.country.clicks.toLocaleString()}
            </div>
          </div>
        ) : null}

        <button
          type="button"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={handleResetView}
          className={`absolute right-3 top-3 z-10 inline-flex items-center gap-1.5 rounded-[7px] border px-2.5 py-1 text-[11.5px] font-medium transition-colors duration-150 ${
            justReset
              ? "border-[var(--tone-blue-border)] bg-[var(--tone-blue-bg)] text-[var(--tone-blue-fg)]"
              : "border-[var(--line)] bg-[color-mix(in_srgb,var(--surface)_92%,transparent)] text-[var(--muted)] hover:border-[var(--line-strong)] hover:text-[var(--fg)]"
          }`}
          title="重置地球仪视角"
        >
          <Icon
            name="restore"
            size={13}
            className={resetting ? "animate-spin" : undefined}
          />
          <span>{justReset ? "已复位" : "重置视角"}</span>
        </button>
      </div>

      {/* 已知地区热点快捷切换芯片（N07：绝不包含未知地区，无多余圆点） */}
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
                  aria-pressed={isSelected}
                  onClick={() => onSelectCountry?.(isSelected ? null : c.code)}
                  className={`inline-flex h-6 items-center justify-center rounded-[6px] border px-2.5 text-[11.5px] font-medium leading-none transition-colors duration-150 ${
                    isSelected
                      ? "border-[var(--tone-blue-border)] bg-[var(--tone-blue-bg)] font-semibold text-[var(--tone-blue-fg)]"
                      : "border-[var(--line)] bg-[var(--surface)] text-[var(--fg)] hover:border-[var(--line-strong)] hover:bg-[var(--surface-subtle)]"
                  }`}
                >
                  {c.name_zh || ISO2_ZH_FALLBACK[c.code.toUpperCase()] || c.code}
                </button>
              );
            })}
          </>
        ) : (
          <span className="text-[11.5px] text-[var(--muted)]">
            {countries.length > 0
              ? "当前记录均为未知地区，列表仍保留统计，无有效坐标可供球面定位。"
              : "当前时间窗暂无地区热点，产生访问后可在此快速定位。"}
          </span>
        )}
      </div>
    </div>
  );
}
