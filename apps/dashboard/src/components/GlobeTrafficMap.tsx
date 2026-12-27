import { useEffect, useMemo, useRef, useState } from "react";
import { formatBytes } from "../lib/apiM4";
import { formatSharePct, type InsightsCountry, type InsightsEdgeNode } from "../lib/apiM6";
import { getGlobeLandDots, useGeoTheme } from "./geoBasemap";

const DEG2RAD = Math.PI / 180;

interface Vec3 {
  x: number;
  y: number;
  z: number;
}

function latLngToVec3(lat: number, lng: number): Vec3 {
  const phi = lat * DEG2RAD;
  const lam = lng * DEG2RAD;
  const cosPhi = Math.cos(phi);
  return {
    x: cosPhi * Math.sin(lam),
    y: Math.sin(phi),
    z: cosPhi * Math.cos(lam),
  };
}

/** 将单位球面向量按观察角（rotY 经度旋转、rotX 纬度俯仰）旋转到相机坐标 */
function rotateVec(v: Vec3, rotY: number, rotX: number): Vec3 {
  const cosY = Math.cos(rotY);
  const sinY = Math.sin(rotY);
  const x1 = v.x * cosY + v.z * sinY;
  const z1 = -v.x * sinY + v.z * cosY;

  const cosX = Math.cos(rotX);
  const sinX = Math.sin(rotX);
  const y2 = v.y * cosX - z1 * sinX;
  const z2 = v.y * sinX + z1 * cosX;

  return { x: x1, y: y2, z: z2 };
}

/** 在两个单位向量之间进行球面线性插值并抬升弧顶高度 */
function slerpElevated(a: Vec3, b: Vec3, t: number, altitude: number): Vec3 {
  const dot = Math.max(-1, Math.min(1, a.x * b.x + a.y * b.y + a.z * b.z));
  const theta = Math.acos(dot);
  let x: number;
  let y: number;
  let z: number;
  if (theta < 0.001) {
    x = a.x + (b.x - a.x) * t;
    y = a.y + (b.y - a.y) * t;
    z = a.z + (b.z - a.z) * t;
  } else {
    const sinT = Math.sin(theta);
    const w0 = Math.sin((1 - t) * theta) / sinT;
    const w1 = Math.sin(t * theta) / sinT;
    x = a.x * w0 + b.x * w1;
    y = a.y * w0 + b.y * w1;
    z = a.z * w0 + b.z * w1;
  }
  const len = Math.hypot(x, y, z) || 1;
  const lift = 1 + altitude * Math.sin(Math.PI * t);
  return { x: (x / len) * lift, y: (y / len) * lift, z: (z / len) * lift };
}

function readReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export interface GlobeTrafficMapProps {
  countries: InsightsCountry[];
  edgeNode: InsightsEdgeNode;
  selectedCode?: string | null;
  onSelectCountry?: (code: string | null) => void;
  className?: string;
}

/**
 * 纯 Canvas 60fps 轻量化 3D 交互地球仪（零重型三维库依赖）。
 * - 正交球面投影 + 预计算陆地点阵
 * - 拖拽惯性旋转 + 自动缓速自转（悬停/拖拽/reduced-motion 自动暂停）
 * - 访客国家 → edge_node 发光大圆链路弧线与脉冲落点
 * - 悬停 tooltip + 点击国家与平面区域热力图联动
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
  const theme = useGeoTheme();
  const [hovered, setHovered] = useState<{
    country: InsightsCountry;
    x: number;
    y: number;
  } | null>(null);

  const landDots = useMemo(() => getGlobeLandDots(), []);
  const landVecs = useMemo(
    () => landDots.map((pt) => latLngToVec3(pt.lat, pt.lng)),
    [landDots],
  );
  const edgeVec = useMemo(
    () => latLngToVec3(edgeNode.lat, edgeNode.lng),
    [edgeNode.lat, edgeNode.lng],
  );
  const countryPoints = useMemo(
    () =>
      countries
        .filter((c) => c.total > 0 && Number.isFinite(c.lat) && Number.isFinite(c.lng))
        .slice(0, 18)
        .map((c) => ({
          data: c,
          vec: latLngToVec3(c.lat, c.lng),
        })),
    [countries],
  );

  // 初始朝向聚焦边缘节点附近（亚太/东亚或配置节点）
  const initRotY = -edgeNode.lng * DEG2RAD + 0.25;
  const initRotX = Math.max(-0.55, Math.min(0.65, edgeNode.lat * DEG2RAD * 0.65));

  const stateRef = useRef({
    rotY: initRotY,
    rotX: initRotX,
    velY: 0,
    velX: 0,
    dragging: false,
    hovering: false,
    lastX: 0,
    lastY: 0,
    dragMoved: 0,
    time: 0,
    reducedMotion: false,
  });

  // 屏幕坐标缓存用于 pointer hover & click 命中检测
  const projectedRef = useRef<Array<{ country: InsightsCountry; sx: number; sy: number; r: number }>>([]);
  const dataRef = useRef({
    landVecs,
    edgeVec,
    countryPoints,
    theme,
    selectedCode,
  });
  dataRef.current = { landVecs, edgeVec, countryPoints, theme, selectedCode };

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

  useEffect(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let width = 360;
    let height = 340;
    let dpr = Math.min(window.devicePixelRatio || 1, 2);
    let lastW = 0;
    let lastH = 0;
    let lastDpr = 0;
    let rafId = 0;
    let lastTs = performance.now();

    const draw = (ts: number, scheduleNext = true) => {
      const dt = Math.min(0.05, Math.max(0.001, (ts - lastTs) / 1000));
      lastTs = ts;
      const st = stateRef.current;
      const { landVecs: lvs, edgeVec: ev, countryPoints: cps, theme: curTheme, selectedCode: sel } = dataRef.current;

      if (!st.dragging) {
        if (Math.abs(st.velY) > 0.0001 || Math.abs(st.velX) > 0.0001) {
          st.rotY += st.velY;
          st.rotX = Math.max(-0.95, Math.min(0.95, st.rotX + st.velX));
          st.velY *= 0.92;
          st.velX *= 0.92;
        } else if (!st.hovering && !st.reducedMotion) {
          st.rotY += dt * 0.14;
        }
      }
      if (!st.reducedMotion) {
        st.time += dt;
      }

      const isDark = curTheme === "dark";
      const cx = width / 2;
      const cy = height / 2 + 2;
      const radius = Math.min(width, height) * 0.42;

      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      // 1) 克制的大气微光晕（低饱和，零霓虹刺眼感）
      const atmo = ctx.createRadialGradient(cx, cy, radius * 0.88, cx, cy, radius * 1.16);
      if (isDark) {
        atmo.addColorStop(0, "rgba(59, 130, 246, 0.14)");
        atmo.addColorStop(0.55, "rgba(37, 99, 235, 0.045)");
        atmo.addColorStop(1, "rgba(0, 0, 0, 0)");
      } else {
        atmo.addColorStop(0, "rgba(37, 99, 235, 0.09)");
        atmo.addColorStop(0.6, "rgba(59, 130, 246, 0.025)");
        atmo.addColorStop(1, "rgba(255, 255, 255, 0)");
      }
      ctx.fillStyle = atmo;
      ctx.beginPath();
      ctx.arc(cx, cy, radius * 1.16, 0, Math.PI * 2);
      ctx.fill();

      // 2) 球体海洋基底
      const sphereGrad = ctx.createRadialGradient(
        cx - radius * 0.3,
        cy - radius * 0.32,
        radius * 0.08,
        cx,
        cy,
        radius,
      );
      if (isDark) {
        sphereGrad.addColorStop(0, "#172338");
        sphereGrad.addColorStop(0.55, "#0d1422");
        sphereGrad.addColorStop(1, "#070b12");
      } else {
        sphereGrad.addColorStop(0, "#f8fbff");
        sphereGrad.addColorStop(0.58, "#e9f0fa");
        sphereGrad.addColorStop(1, "#d8e3f2");
      }
      ctx.fillStyle = sphereGrad;
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.fill();

      // 球面裁剪域（经纬线与陆地点阵不溢出边界）
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.clip();

      // 3) 精致经纬网
      ctx.lineWidth = 0.7;
      ctx.strokeStyle = isDark ? "rgba(148, 163, 184, 0.08)" : "rgba(15, 23, 42, 0.055)";
      for (let lat = -60; lat <= 60; lat += 30) {
        ctx.beginPath();
        let started = false;
        for (let lng = -180; lng <= 180; lng += 8) {
          const p = rotateVec(latLngToVec3(lat, lng), st.rotY, st.rotX);
          if (p.z > 0) {
            const sx = cx + p.x * radius;
            const sy = cy - p.y * radius;
            if (!started) {
              ctx.moveTo(sx, sy);
              started = true;
            } else {
              ctx.lineTo(sx, sy);
            }
          } else {
            started = false;
          }
        }
        ctx.stroke();
      }
      for (let lng = -150; lng <= 180; lng += 30) {
        ctx.beginPath();
        let started = false;
        for (let lat = -85; lat <= 85; lat += 6) {
          const p = rotateVec(latLngToVec3(lat, lng), st.rotY, st.rotX);
          if (p.z > 0) {
            const sx = cx + p.x * radius;
            const sy = cy - p.y * radius;
            if (!started) {
              ctx.moveTo(sx, sy);
              started = true;
            } else {
              ctx.lineTo(sx, sy);
            }
          } else {
            started = false;
          }
        }
        ctx.stroke();
      }

      // 4) 陆地点阵
      for (let i = 0; i < lvs.length; i++) {
        const p = rotateVec(lvs[i]!, st.rotY, st.rotX);
        if (p.z <= -0.02) continue;
        const alpha = Math.max(0.14, Math.min(1, (p.z + 0.05) * 1.15));
        const dotR = radius < 130 ? 1.15 : 1.4;
        ctx.fillStyle = isDark
          ? `rgba(148, 178, 224, ${0.22 + alpha * 0.42})`
          : `rgba(51, 88, 148, ${0.18 + alpha * 0.34})`;
        ctx.beginPath();
        ctx.arc(cx + p.x * radius, cy - p.y * radius, dotR, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.restore();

      // 5) 球面细边缘高光描边
      ctx.lineWidth = 1;
      ctx.strokeStyle = isDark ? "rgba(147, 197, 253, 0.2)" : "rgba(37, 99, 235, 0.16)";
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.stroke();

      // 6) 大圆链路弧线：访客国家 → edge_node
      const maxTotal = Math.max(1, ...cps.map((c) => c.data.total));
      const arcSteps = 28;
      for (let i = 0; i < cps.length; i++) {
        const cp = cps[i]!;
        const intensity = Math.max(0.28, Math.sqrt(cp.data.total / maxTotal));
        const isSelected = sel && cp.data.code === sel;
        const dotProd = cp.vec.x * ev.x + cp.vec.y * ev.y + cp.vec.z * ev.z;
        const dist = Math.acos(Math.max(-1, Math.min(1, dotProd)));
        if (dist < 0.08) continue;
        const altitude = Math.min(0.36, 0.08 + dist * 0.13);

        ctx.beginPath();
        let prevVisible = false;
        for (let s = 0; s <= arcSteps; s++) {
          const t = s / arcSteps;
          const pt = rotateVec(slerpElevated(cp.vec, ev, t, altitude), st.rotY, st.rotX);
          if (pt.z > -0.15) {
            const sx = cx + pt.x * radius;
            const sy = cy - pt.y * radius;
            if (!prevVisible) {
              ctx.moveTo(sx, sy);
              prevVisible = true;
            } else {
              ctx.lineTo(sx, sy);
            }
          } else {
            prevVisible = false;
          }
        }
        ctx.lineWidth = isSelected ? 2.1 : 1.0 + intensity * 0.9;
        ctx.strokeStyle = isDark
          ? `rgba(${isSelected ? "125, 211, 252" : "96, 165, 250"}, ${isSelected ? 0.9 : 0.25 + intensity * 0.42})`
          : `rgba(${isSelected ? "29, 78, 216" : "37, 99, 235"}, ${isSelected ? 0.88 : 0.24 + intensity * 0.42})`;
        ctx.stroke();

        // 流动光点脉冲（reduced-motion 下静默显示于弧线中点附近）
        if (!st.reducedMotion) {
          const phase = (st.time * 0.42 + i * 0.19) % 1;
          const pulsePt = rotateVec(slerpElevated(cp.vec, ev, phase, altitude), st.rotY, st.rotX);
          if (pulsePt.z > 0) {
            const px = cx + pulsePt.x * radius;
            const py = cy - pulsePt.y * radius;
            ctx.fillStyle = isDark ? "rgba(186, 230, 253, 0.95)" : "rgba(29, 78, 216, 0.9)";
            ctx.beginPath();
            ctx.arc(px, py, isSelected ? 2.8 : 2.1, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }

      // 7) 访客国家节点 & 命中区域缓存
      const nextProjected: Array<{ country: InsightsCountry; sx: number; sy: number; r: number }> = [];
      for (let i = 0; i < cps.length; i++) {
        const cp = cps[i]!;
        const p = rotateVec(cp.vec, st.rotY, st.rotX);
        if (p.z <= 0) continue;
        const sx = cx + p.x * radius;
        const sy = cy - p.y * radius;
        const weight = Math.sqrt(cp.data.total / maxTotal);
        const isSelected = sel && cp.data.code === sel;
        const dotR = (isSelected ? 5.2 : 3.2) + weight * 3.4;

        // 外圈微涟漪
        const pulse = st.reducedMotion ? 0.5 : (Math.sin(st.time * 2.4 + i) + 1) / 2;
        ctx.fillStyle = isDark
          ? `rgba(96, 165, 250, ${isSelected ? 0.34 : 0.14 + pulse * 0.12})`
          : `rgba(37, 99, 235, ${isSelected ? 0.28 : 0.12 + pulse * 0.1})`;
        ctx.beginPath();
        ctx.arc(sx, sy, dotR + (isSelected ? 5.5 : 3 + pulse * 2.5), 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = isSelected
          ? isDark
            ? "#38bdf8"
            : "#1d4ed8"
          : isDark
            ? "#93c5fd"
            : "#2563eb";
        ctx.beginPath();
        ctx.arc(sx, sy, dotR, 0, Math.PI * 2);
        ctx.fill();

        ctx.strokeStyle = isDark ? "#0b111c" : "#ffffff";
        ctx.lineWidth = 1.25;
        ctx.stroke();

        nextProjected.push({ country: cp.data, sx, sy, r: Math.max(10, dotR + 6) });
      }
      projectedRef.current = nextProjected;

      // 8) edge_node 边缘分发枢纽标记
      const ep = rotateVec(ev, st.rotY, st.rotX);
      if (ep.z > 0) {
        const ex = cx + ep.x * radius;
        const ey = cy - ep.y * radius;
        const ringPulse = st.reducedMotion ? 0.45 : (st.time * 0.8) % 1;
        ctx.strokeStyle = isDark
          ? `rgba(74, 222, 128, ${(1 - ringPulse) * 0.7})`
          : `rgba(21, 128, 61, ${(1 - ringPulse) * 0.55})`;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(ex, ey, 5 + ringPulse * 11, 0, Math.PI * 2);
        ctx.stroke();

        ctx.fillStyle = isDark ? "#4ade80" : "#15803d";
        ctx.beginPath();
        ctx.arc(ex, ey, 4.6, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = isDark ? "#070b12" : "#ffffff";
        ctx.lineWidth = 1.6;
        ctx.stroke();
      }

      ctx.restore();
      if (scheduleNext && (!st.reducedMotion || st.dragging || Math.abs(st.velY) > 0.0001 || Math.abs(st.velX) > 0.0001)) {
        rafId = window.requestAnimationFrame((nextTs) => draw(nextTs, true));
      }
    };

    const resize = () => {
      // 仅读取不含 border 的内容区尺寸，绝不写回 canvas.style.height，彻底避免 ResizeObserver 死循环膨胀
      const nextW = Math.max(240, Math.floor(wrap.clientWidth));
      const nextH = Math.max(280, Math.floor(wrap.clientHeight));
      const nextDpr = Math.min(window.devicePixelRatio || 1, 2);
      if (nextW === lastW && nextH === lastH && nextDpr === lastDpr) {
        return;
      }
      width = nextW;
      height = nextH;
      dpr = nextDpr;
      lastW = nextW;
      lastH = nextH;
      lastDpr = nextDpr;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      // 尺寸变更会清空 canvas 缓冲，立即同步重绘一帧防止闪黑
      draw(performance.now(), false);
    };

    resize();
    draw(performance.now(), true);

    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(resize) : null;
    ro?.observe(wrap);

    const requestRedraw = () => {
      if (stateRef.current.reducedMotion) {
        draw(performance.now(), false);
      }
    };
    const themeListener = () => requestRedraw();
    window.addEventListener("lk-theme-change", themeListener);

    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener("lk-theme-change", themeListener);
      ro?.disconnect();
    };
  }, [initRotY, initRotX]);

  const hitTest = (clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    const mx = clientX - rect.left;
    const my = clientY - rect.top;
    let best: { country: InsightsCountry; x: number; y: number; dist: number } | null = null;
    for (const pt of projectedRef.current) {
      const dist = Math.hypot(mx - pt.sx, my - pt.sy);
      if (dist <= pt.r && (!best || dist < best.dist)) {
        best = { country: pt.country, x: mx, y: my, dist };
      }
    }
    return best;
  };

  return (
    <div
      ref={wrapRef}
      className={`dash-globe-well h-[340px] w-full overflow-hidden select-none ${className ?? ""}`}
      onPointerDown={(e) => {
        stateRef.current.dragging = true;
        stateRef.current.lastX = e.clientX;
        stateRef.current.lastY = e.clientY;
        stateRef.current.velX = 0;
        stateRef.current.velY = 0;
        stateRef.current.dragMoved = 0;
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        const st = stateRef.current;
        if (st.dragging) {
          const dx = e.clientX - st.lastX;
          const dy = e.clientY - st.lastY;
          st.lastX = e.clientX;
          st.lastY = e.clientY;
          st.dragMoved += Math.abs(dx) + Math.abs(dy);
          const dRotY = dx * 0.0075;
          const dRotX = dy * 0.0065;
          st.rotY += dRotY;
          st.rotX = Math.max(-0.95, Math.min(0.95, st.rotX + dRotX));
          st.velY = dRotY;
          st.velX = dRotX;
          setHovered(null);
          return;
        }
        const hit = hitTest(e.clientX, e.clientY);
        if (hit) {
          st.hovering = true;
          setHovered({ country: hit.country, x: hit.x, y: hit.y });
        } else {
          st.hovering = false;
          setHovered(null);
        }
      }}
      onPointerUp={(e) => {
        const st = stateRef.current;
        const wasClick = st.dragMoved < 6;
        st.dragging = false;
        try {
          e.currentTarget.releasePointerCapture(e.pointerId);
        } catch {
          // 忽略已释放指针
        }
        if (wasClick && onSelectCountry) {
          const hit = hitTest(e.clientX, e.clientY);
          if (hit) {
            onSelectCountry(selectedCode === hit.country.code ? null : hit.country.code);
          } else {
            onSelectCountry(null);
          }
        }
      }}
      onPointerLeave={() => {
        stateRef.current.hovering = false;
        stateRef.current.dragging = false;
        setHovered(null);
      }}
    >
      <canvas
        ref={canvasRef}
        className="absolute inset-0 block h-full w-full cursor-grab active:cursor-grabbing"
        role="img"
        aria-label="全球访问链路 3D 交互地球仪，支持拖拽旋转与悬停查看国家流量"
      />

      {/* 左下角边缘分发节点图例 */}
      <div className="pointer-events-none absolute bottom-3 left-3 flex items-center gap-2 rounded-full border border-[var(--line)] bg-[color-mix(in_srgb,var(--surface)_88%,transparent)] px-2.5 py-1 text-[11.5px] text-[var(--muted)] backdrop-blur-sm">
        <span className="inline-block h-2 w-2 rounded-full bg-[var(--ok)]" aria-hidden="true" />
        <span className="font-medium text-[var(--fg)]">{edgeNode.name_zh}</span>
        <span className="lk-mono text-[10.5px] opacity-75">{edgeNode.code}</span>
      </div>

      {/* 右上角视角重置按钮 */}
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          stateRef.current.rotY = initRotY;
          stateRef.current.rotX = initRotX;
          stateRef.current.velX = 0;
          stateRef.current.velY = 0;
          onSelectCountry?.(null);
        }}
        className="absolute right-3 top-3 rounded-lg border border-[var(--line)] bg-[color-mix(in_srgb,var(--surface)_88%,transparent)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--muted)] backdrop-blur-sm transition-[color,border-color,background-color,transform] duration-150 hover:border-[var(--line-strong)] hover:text-[var(--fg)] active:scale-[0.97]"
        title="重置地球仪视角"
      >
        重置视角
      </button>

      {/* 悬停浮卡 */}
      {hovered ? (
        <div
          className="dash-map-tooltip"
          style={{
            left: Math.min(Math.max(12, hovered.x + 14), 220),
            top: Math.max(12, hovered.y - 16),
          }}
        >
          <div className="mb-1 flex items-center justify-between gap-2">
            <span className="font-semibold text-[var(--fg)]">
              {hovered.country.name_zh || hovered.country.code}
            </span>
            <span className="lk-tabular rounded bg-[var(--tone-blue-bg)] px-1.5 py-0.5 text-[10.5px] font-semibold text-[var(--tone-blue-fg)]">
              {formatSharePct(hovered.country.share)}
            </span>
          </div>
          <div className="lk-tabular space-y-0.5 text-[11.5px] text-[var(--muted)]">
            <div className="flex justify-between">
              <span>总访问</span>
              <span className="font-medium text-[var(--fg)]">{hovered.country.total.toLocaleString()}</span>
            </div>
            <div className="flex justify-between">
              <span>点击 / 浏览 / 下载</span>
              <span>
                {hovered.country.clicks} / {hovered.country.views} / {hovered.country.downloads}
              </span>
            </div>
            <div className="flex justify-between">
              <span>传输流量</span>
              <span>{formatBytes(hovered.country.bytes)}</span>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
