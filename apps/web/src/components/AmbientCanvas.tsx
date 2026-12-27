import { useEffect, useRef } from "react";

const LIGHT_BG: [number, number, number] = [244, 246, 250]; // #f4f6fa
const DARK_BG: [number, number, number] = [8, 9, 10]; // #08090a

interface AuroraOrb {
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

/** 四层丝绸极光光团：品牌蓝 / 靛青 / 天青 / 浅紫微光 */
const AURORA_ORBS: readonly AuroraOrb[] = [
  {
    bx: 0.24,
    by: 0.14,
    ax: 0.11,
    ay: 0.08,
    fx: 0.22,
    fy: 0.17,
    phase: 0.0,
    radius: 0.56,
    parallax: 0.045,
    lightColor: [59, 130, 246], // 品牌蓝
    darkColor: [59, 130, 246],
    lightAlpha: 0.16,
    darkAlpha: 0.24,
  },
  {
    bx: 0.72,
    by: 0.16,
    ax: 0.12,
    ay: 0.09,
    fx: 0.19,
    fy: 0.23,
    phase: 2.1,
    radius: 0.52,
    parallax: -0.055,
    lightColor: [99, 102, 241], // 靛青
    darkColor: [99, 102, 241],
    lightAlpha: 0.13,
    darkAlpha: 0.22,
  },
  {
    bx: 0.52,
    by: 0.34,
    ax: 0.15,
    ay: 0.1,
    fx: 0.15,
    fy: 0.21,
    phase: 4.2,
    radius: 0.48,
    parallax: 0.032,
    lightColor: [14, 165, 233], // 天青
    darkColor: [14, 165, 233],
    lightAlpha: 0.11,
    darkAlpha: 0.18,
  },
  {
    bx: 0.84,
    by: 0.72,
    ax: 0.1,
    ay: 0.11,
    fx: 0.16,
    fy: 0.14,
    phase: 1.3,
    radius: 0.44,
    parallax: -0.028,
    lightColor: [129, 140, 248], // 柔和暮蓝
    darkColor: [129, 140, 248],
    lightAlpha: 0.075,
    darkAlpha: 0.13,
  },
];

const THEME_TRANSITION_MS = 320;
const RENDER_SCALE = 0.5; // 超柔和光场采用半分辨率渲染，丝滑且极低 GPU/CPU 消耗

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function readTheme(): "light" | "dark" {
  if (typeof document === "undefined") return "light";
  return document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
}

/**
 * 实时流动呼吸极光光场（Linketic v1.2.1）：
 * - 多层品牌蓝 / 靛青 / 天青丝绸极光柔和缓慢漂移 + 细腻光脉动
 * - 桌面精细指针柔和视差跟随（低耗阻尼插值）
 * - 浅色清透高级、深色曜石通透不刺眼，绝无刺眼霓虹色
 * - 页面隐藏或 prefers-reduced-motion 自动暂停（零后台耗电）
 */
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

      smoothPX = lerp(smoothPX, pointerX, 0.045);
      smoothPY = lerp(smoothPY, pointerY, 0.045);

      const bgR = Math.round(lerp(LIGHT_BG[0], DARK_BG[0], darkMix));
      const bgG = Math.round(lerp(LIGHT_BG[1], DARK_BG[1], darkMix));
      const bgB = Math.round(lerp(LIGHT_BG[2], DARK_BG[2], darkMix));
      ctx.globalCompositeOperation = "source-over";
      ctx.fillStyle = `rgb(${bgR}, ${bgG}, ${bgB})`;
      ctx.fillRect(0, 0, width, height);

      const t = reducedMotion ? 0 : (now - startTime) * 0.00055;
      const baseDim = Math.max(width, height);

      // 多层极光丝绸光团柔和呼吸与飘动
      for (const orb of AURORA_ORBS) {
        const ox =
          (orb.bx +
            Math.sin(t * orb.fx * 2.2 + orb.phase) * orb.ax +
            Math.cos(t * orb.fy * 1.15 + orb.phase * 0.7) * (orb.ax * 0.35) +
            smoothPX * orb.parallax) *
          width;
        const oy =
          (orb.by +
            Math.cos(t * orb.fy * 2.1 + orb.phase * 1.1) * orb.ay +
            Math.sin(t * orb.fx * 1.3 + orb.phase * 0.5) * (orb.ay * 0.3) +
            smoothPY * orb.parallax) *
          height;

        const pulse = 1 + Math.sin(t * 1.8 + orb.phase * 1.4) * 0.14;
        const r = baseDim * orb.radius * pulse;
        const cR = Math.round(lerp(orb.lightColor[0], orb.darkColor[0], darkMix));
        const cG = Math.round(lerp(orb.lightColor[1], orb.darkColor[1], darkMix));
        const cB = Math.round(lerp(orb.lightColor[2], orb.darkColor[2], darkMix));
        const alpha = lerp(orb.lightAlpha, orb.darkAlpha, darkMix) * (0.9 + Math.sin(t * 1.5 + orb.phase) * 0.1);

        const grad = ctx.createRadialGradient(ox, oy, 0, ox, oy, r);
        grad.addColorStop(0, `rgba(${cR}, ${cG}, ${cB}, ${alpha.toFixed(4)})`);
        grad.addColorStop(0.45, `rgba(${cR}, ${cG}, ${cB}, ${(alpha * 0.42).toFixed(4)})`);
        grad.addColorStop(1, `rgba(${cR}, ${cG}, ${cB}, 0)`);
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, width, height);
      }

      // 顶部丝绸流动高光带（轻盈斜向呼吸扫掠）
      if (!reducedMotion) {
        const bandX = width * (0.5 + Math.sin(t * 0.85) * 0.28);
        const bandR = baseDim * 0.42;
        const bandAlpha = lerp(0.06, 0.11, darkMix);
        const bandGrad = ctx.createRadialGradient(bandX, -bandR * 0.15, 0, bandX, height * 0.08, bandR);
        bandGrad.addColorStop(0, `rgba(147, 197, 253, ${bandAlpha.toFixed(4)})`);
        bandGrad.addColorStop(0.6, `rgba(165, 180, 252, ${(bandAlpha * 0.35).toFixed(4)})`);
        bandGrad.addColorStop(1, "rgba(147, 197, 253, 0)");
        ctx.fillStyle = bandGrad;
        ctx.fillRect(0, 0, width, height * 0.65);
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
