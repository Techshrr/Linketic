import { useEffect, useRef } from "react";

interface OrbSpec {
  baseX: number;
  baseY: number;
  ampX: number;
  ampY: number;
  speedX: number;
  speedY: number;
  phase: number;
  radiusRatio: number;
  parallax: number;
  lightRgb: [number, number, number];
  lightAlpha: number;
  darkRgb: [number, number, number];
  darkAlpha: number;
}

const ORBS: readonly OrbSpec[] = [
  {
    baseX: 0.18,
    baseY: 0.14,
    ampX: 0.08,
    ampY: 0.06,
    speedX: 0.00018,
    speedY: 0.00013,
    phase: 0.2,
    radiusRatio: 0.48,
    parallax: 0.04,
    lightRgb: [37, 99, 235], // 极光钴蓝 #2563eb
    lightAlpha: 0.13,
    darkRgb: [59, 130, 246],
    darkAlpha: 0.22,
  },
  {
    baseX: 0.82,
    baseY: 0.18,
    ampX: 0.07,
    ampY: 0.08,
    speedX: 0.00015,
    speedY: 0.00019,
    phase: 1.8,
    radiusRatio: 0.44,
    parallax: -0.035,
    lightRgb: [6, 182, 212], // 晶透青碧 #06b6d4
    lightAlpha: 0.12,
    darkRgb: [34, 211, 238],
    darkAlpha: 0.17,
  },
  {
    baseX: 0.56,
    baseY: 0.08,
    ampX: 0.1,
    ampY: 0.05,
    speedX: 0.00012,
    speedY: 0.00016,
    phase: 3.1,
    radiusRatio: 0.4,
    parallax: 0.025,
    lightRgb: [99, 102, 241], // 星云靛紫 #6366f1
    lightAlpha: 0.09,
    darkRgb: [99, 102, 241],
    darkAlpha: 0.16,
  },
  {
    baseX: 0.42,
    baseY: 0.52,
    ampX: 0.09,
    ampY: 0.07,
    speedX: 0.00014,
    speedY: 0.00011,
    phase: 4.5,
    radiusRatio: 0.38,
    parallax: -0.02,
    lightRgb: [56, 189, 248], // 冰川蓝 #38bdf8
    lightAlpha: 0.08,
    darkRgb: [56, 189, 248],
    darkAlpha: 0.11,
  },
];

const LIGHT_BG: [number, number, number] = [242, 245, 252]; // #f2f5fc
const DARK_BG: [number, number, number] = [6, 9, 19]; // #060913
const THEME_TRANSITION_MS = 600;

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function readTheme(): "light" | "dark" {
  if (typeof document === "undefined") return "light";
  return document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
}

/**
 * 60fps 流体极光背景画布：
 * - 日间 Porcelain Lumina (#f2f5fc) 与夜间 Obsidian Aurora (#060913)
 * - 监听 lk-theme-change 与 data-theme 变化，在 600ms 内 lerp 平滑过渡
 * - prefers-reduced-motion: reduce 仅绘一帧静态高雅极光
 * - document.hidden 暂停 rAF 零耗电
 */
export function AmbientCanvas() {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const finePointer = window.matchMedia("(hover: hover) and (pointer: fine)").matches;

    let width = window.innerWidth;
    let height = window.innerHeight;
    let dpr = Math.min(window.devicePixelRatio || 1, 1.5);

    const resize = () => {
      width = window.innerWidth;
      height = window.innerHeight;
      dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      canvas.width = Math.max(1, Math.floor(width * dpr));
      canvas.height = Math.max(1, Math.floor(height * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();

    let darkMix = readTheme() === "dark" ? 1 : 0;
    let targetDarkMix = darkMix;
    let transitionStartMix = darkMix;
    let transitionStartTime = 0;

    let pointerX = 0;
    let pointerY = 0;
    let smoothX = 0;
    let smoothY = 0;
    let rafId = 0;
    let stopped = false;

    const drawFrame = (now: number) => {
      if (darkMix !== targetDarkMix) {
        const elapsed = Math.max(0, now - transitionStartTime);
        const progress = Math.min(1, elapsed / THEME_TRANSITION_MS);
        const eased = 1 - Math.pow(1 - progress, 3);
        darkMix = lerp(transitionStartMix, targetDarkMix, eased);
        if (progress >= 1) darkMix = targetDarkMix;
      }

      smoothX = lerp(smoothX, pointerX, 0.045);
      smoothY = lerp(smoothY, pointerY, 0.045);

      const bgR = Math.round(lerp(LIGHT_BG[0], DARK_BG[0], darkMix));
      const bgG = Math.round(lerp(LIGHT_BG[1], DARK_BG[1], darkMix));
      const bgB = Math.round(lerp(LIGHT_BG[2], DARK_BG[2], darkMix));
      ctx.fillStyle = `rgb(${bgR}, ${bgG}, ${bgB})`;
      ctx.fillRect(0, 0, width, height);

      const maxDim = Math.max(width, height);
      const t = reducedMotion ? 1200 : now;

      for (const orb of ORBS) {
        const cx =
          (orb.baseX + Math.sin(t * orb.speedX + orb.phase) * orb.ampX) * width +
          smoothX * width * orb.parallax;
        const cy =
          (orb.baseY + Math.cos(t * orb.speedY + orb.phase) * orb.ampY) * height +
          smoothY * height * orb.parallax;
        const radius = Math.max(260, maxDim * orb.radiusRatio);

        const r = Math.round(lerp(orb.lightRgb[0], orb.darkRgb[0], darkMix));
        const g = Math.round(lerp(orb.lightRgb[1], orb.darkRgb[1], darkMix));
        const b = Math.round(lerp(orb.lightRgb[2], orb.darkRgb[2], darkMix));
        const alpha = lerp(orb.lightAlpha, orb.darkAlpha, darkMix);

        const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius);
        grad.addColorStop(0, `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(3)})`);
        grad.addColorStop(0.45, `rgba(${r}, ${g}, ${b}, ${(alpha * 0.42).toFixed(3)})`);
        grad.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);

        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, width, height);
      }
    };

    const startLoop = () => {
      if (stopped || rafId !== 0 || document.hidden) return;
      const tick = (now: number) => {
        rafId = 0;
        drawFrame(now);
        const animatingTheme = darkMix !== targetDarkMix;
        if (!stopped && !document.hidden && (!reducedMotion || animatingTheme)) {
          rafId = window.requestAnimationFrame(tick);
        }
      };
      rafId = window.requestAnimationFrame(tick);
    };

    const syncThemeTarget = (nextTheme?: string) => {
      const resolved =
        nextTheme === "dark" || nextTheme === "light" ? nextTheme : readTheme();
      const nextMix = resolved === "dark" ? 1 : 0;
      if (nextMix === targetDarkMix) return;
      transitionStartMix = darkMix;
      targetDarkMix = nextMix;
      transitionStartTime = performance.now();
      if (reducedMotion) {
        darkMix = targetDarkMix;
        drawFrame(performance.now());
      } else {
        startLoop();
      }
    };

    const onThemeEvent = (event: Event) => {
      const detail = (event as CustomEvent<{ theme?: string }>).detail;
      syncThemeTarget(detail?.theme);
    };

    const observer = new MutationObserver(() => syncThemeTarget());
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });

    const onPointerMove = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      pointerX = event.clientX / Math.max(1, width) - 0.5;
      pointerY = event.clientY / Math.max(1, height) - 0.5;
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        if (rafId !== 0) {
          window.cancelAnimationFrame(rafId);
          rafId = 0;
        }
      } else {
        drawFrame(performance.now());
        startLoop();
      }
    };

    const onResize = () => {
      resize();
      drawFrame(performance.now());
    };

    window.addEventListener("lk-theme-change", onThemeEvent);
    window.addEventListener("resize", onResize, { passive: true });
    document.addEventListener("visibilitychange", onVisibilityChange);
    if (finePointer && !reducedMotion) {
      window.addEventListener("pointermove", onPointerMove, { passive: true });
    }

    drawFrame(performance.now());
    if (!reducedMotion) {
      startLoop();
    }

    return () => {
      stopped = true;
      if (rafId !== 0) window.cancelAnimationFrame(rafId);
      observer.disconnect();
      window.removeEventListener("lk-theme-change", onThemeEvent);
      window.removeEventListener("resize", onResize);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pointermove", onPointerMove);
    };
  }, []);

  return <canvas ref={canvasRef} className="lk-ambient-canvas" aria-hidden="true" />;
}
