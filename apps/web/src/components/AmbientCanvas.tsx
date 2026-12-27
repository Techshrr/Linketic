import { useEffect, useRef } from "react";

const LIGHT_BG: [number, number, number] = [250, 250, 250]; // #fafafa 纯净纸白画布
const DARK_BG: [number, number, number] = [9, 9, 11]; // #09090b 纯粹石墨炭黑（零发蓝）

interface SoftBeam {
  bx: number;
  by: number;
  ax: number;
  ay: number;
  fx: number;
  fy: number;
  phase: number;
  radius: number;
  parallax: number;
  lightColor: [number, number, number];
  darkColor: [number, number, number];
  lightAlpha: number;
  darkAlpha: number;
}

/**
 * 克制中性架构舞台受光（对标 Linear / Vercel / Resend）：
 * - 彻底摒弃赛博发蓝/紫霓虹漂浮雾球
 * - 仅在顶部与右上留存极柔和的银白中性呼吸光，保持画布纯粹安静、高级耐看
 */
const SOFT_BEAMS: readonly SoftBeam[] = [
  {
    bx: 0.5,
    by: 0.04,
    ax: 0.08,
    ay: 0.03,
    fx: 0.14,
    fy: 0.11,
    phase: 0.0,
    radius: 0.62,
    parallax: 0.02,
    lightColor: [255, 255, 255],
    darkColor: [255, 255, 255],
    lightAlpha: 0.65,
    darkAlpha: 0.038,
  },
  {
    bx: 0.28,
    by: 0.12,
    ax: 0.07,
    ay: 0.04,
    fx: 0.11,
    fy: 0.13,
    phase: 1.9,
    radius: 0.44,
    parallax: 0.015,
    lightColor: [228, 228, 231],
    darkColor: [212, 212, 216],
    lightAlpha: 0.22,
    darkAlpha: 0.026,
  },
  {
    bx: 0.78,
    by: 0.14,
    ax: 0.06,
    ay: 0.04,
    fx: 0.13,
    fy: 0.09,
    phase: 3.7,
    radius: 0.42,
    parallax: -0.018,
    lightColor: [219, 234, 254],
    darkColor: [228, 228, 231],
    lightAlpha: 0.16,
    darkAlpha: 0.022,
  },
];

const THEME_TRANSITION_MS = 280;
const RENDER_SCALE = 0.5;

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function readTheme(): "light" | "dark" {
  if (typeof document === "undefined") return "light";
  return document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
}

export function AmbientCanvas() {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) return;

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const finePointer = window.matchMedia("(hover: hover) and (pointer: fine)").matches;

    let width = Math.max(1, Math.floor(window.innerWidth * RENDER_SCALE));
    let height = Math.max(1, Math.floor(window.innerHeight * RENDER_SCALE));

    const resize = () => {
      width = Math.max(1, Math.floor(window.innerWidth * RENDER_SCALE));
      height = Math.max(1, Math.floor(window.innerHeight * RENDER_SCALE));
      canvas.width = width;
      canvas.height = height;
    };
    resize();

    let darkMix = readTheme() === "dark" ? 1 : 0;
    let targetDarkMix = darkMix;
    let transitionStartMix = darkMix;
    let transitionStartTime = 0;

    let pointerX = 0;
    let pointerY = 0;
    let smoothPX = 0;
    let smoothPY = 0;

    let rafId = 0;
    let stopped = false;
    const startTime = performance.now();

    const drawFrame = (now: number) => {
      if (darkMix !== targetDarkMix) {
        const elapsed = Math.max(0, now - transitionStartTime);
        const progress = Math.min(1, elapsed / THEME_TRANSITION_MS);
        const eased = 1 - Math.pow(1 - progress, 3);
        darkMix = lerp(transitionStartMix, targetDarkMix, eased);
        if (progress >= 1) darkMix = targetDarkMix;
      }

      smoothPX = lerp(smoothPX, pointerX, 0.04);
      smoothPY = lerp(smoothPY, pointerY, 0.04);

      const bgR = Math.round(lerp(LIGHT_BG[0], DARK_BG[0], darkMix));
      const bgG = Math.round(lerp(LIGHT_BG[1], DARK_BG[1], darkMix));
      const bgB = Math.round(lerp(LIGHT_BG[2], DARK_BG[2], darkMix));
      ctx.globalCompositeOperation = "source-over";
      ctx.fillStyle = `rgb(${bgR}, ${bgG}, ${bgB})`;
      ctx.fillRect(0, 0, width, height);

      const t = reducedMotion ? 0 : (now - startTime) * 0.00045;
      const baseDim = Math.max(width, height);

      for (const beam of SOFT_BEAMS) {
        const ox =
          (beam.bx + Math.sin(t * beam.fx * 2.0 + beam.phase) * beam.ax + smoothPX * beam.parallax) *
          width;
        const oy =
          (beam.by + Math.cos(t * beam.fy * 2.0 + beam.phase) * beam.ay + smoothPY * beam.parallax) *
          height;
        const pulse = 1 + Math.sin(t * 1.4 + beam.phase) * 0.08;
        const r = baseDim * beam.radius * pulse;
        const cR = Math.round(lerp(beam.lightColor[0], beam.darkColor[0], darkMix));
        const cG = Math.round(lerp(beam.lightColor[1], beam.darkColor[1], darkMix));
        const cB = Math.round(lerp(beam.lightColor[2], beam.darkColor[2], darkMix));
        const alpha = lerp(beam.lightAlpha, beam.darkAlpha, darkMix);

        const grad = ctx.createRadialGradient(ox, oy, 0, ox, oy, r);
        grad.addColorStop(0, `rgba(${cR}, ${cG}, ${cB}, ${alpha.toFixed(4)})`);
        grad.addColorStop(0.55, `rgba(${cR}, ${cG}, ${cB}, ${(alpha * 0.35).toFixed(4)})`);
        grad.addColorStop(1, `rgba(${cR}, ${cG}, ${cB}, 0)`);
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, width, height);
      }
    };

    const scheduleFrame = () => {
      if (stopped || rafId !== 0 || document.hidden) return;
      rafId = window.requestAnimationFrame(tick);
    };

    const tick = (now: number) => {
      rafId = 0;
      drawFrame(now);
      if (!stopped && !document.hidden && (!reducedMotion || darkMix !== targetDarkMix)) {
        scheduleFrame();
      }
    };

    const syncThemeTarget = (nextTheme?: string) => {
      const resolved =
        nextTheme === "dark" || nextTheme === "light" ? nextTheme : readTheme();
      const nextMix = resolved === "dark" ? 1 : 0;
      if (nextMix === targetDarkMix) return;
      transitionStartMix = darkMix;
      targetDarkMix = nextMix;
      transitionStartTime = performance.now();
      if (reducedMotion || document.hidden) {
        darkMix = targetDarkMix;
        drawFrame(performance.now());
      } else {
        scheduleFrame();
      }
    };

    const onThemeEvent = (event: Event) => {
      const detail = (event as CustomEvent<{ theme?: string }>).detail;
      syncThemeTarget(detail?.theme);
    };

    const onPointerMove = (event: PointerEvent) => {
      if (!finePointer || event.pointerType === "touch") return;
      const vw = Math.max(1, window.innerWidth);
      const vh = Math.max(1, window.innerHeight);
      pointerX = (event.clientX / vw) * 2 - 1;
      pointerY = (event.clientY / vh) * 2 - 1;
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        if (rafId !== 0) {
          window.cancelAnimationFrame(rafId);
          rafId = 0;
        }
      } else if (!reducedMotion || darkMix !== targetDarkMix) {
        scheduleFrame();
      }
    };

    const onResize = () => {
      resize();
      drawFrame(performance.now());
    };

    const observer = new MutationObserver(() => syncThemeTarget());
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });

    window.addEventListener("lk-theme-change", onThemeEvent);
    window.addEventListener("resize", onResize, { passive: true });
    document.addEventListener("visibilitychange", onVisibilityChange);
    if (finePointer && !reducedMotion) {
      window.addEventListener("pointermove", onPointerMove, { passive: true });
    }

    drawFrame(performance.now());
    if (!reducedMotion && !document.hidden) {
      scheduleFrame();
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
