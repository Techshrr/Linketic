import { useEffect, useRef } from "react";

const LIGHT_BG: [number, number, number] = [244, 246, 250]; // #f4f6fa
const DARK_BG: [number, number, number] = [8, 9, 10]; // #08090a
const LIGHT_TINT_A: [number, number, number] = [79, 70, 229]; // #4f46e5
const LIGHT_TINT_B: [number, number, number] = [14, 165, 233]; // #0ea5e9
const DARK_TINT_A: [number, number, number] = [59, 130, 246]; // #3b82f6
const DARK_TINT_B: [number, number, number] = [129, 140, 248]; // #818cf8
const THEME_TRANSITION_MS = 280;

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function readTheme(): "light" | "dark" {
  if (typeof document === "undefined") return "light";
  return document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
}

/**
 * 克制丝绸光场画布（Linketic v1.1.9 2.0）：
 * - 浅色：温润微冷画布 (#f8fafc) + 顶部柔和有边界的丝绸光场
 * - 深色：曜石黑 (#08090a) + 顶部羽化柔光束，零赛博彩虹霓虹
 * - 静止零 rAF 耗电，仅明暗切换时做 280ms 指数缓出插值
 * - 尊重 prefers-reduced-motion: reduce
 */
export function AmbientCanvas() {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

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

      const bgR = Math.round(lerp(LIGHT_BG[0], DARK_BG[0], darkMix));
      const bgG = Math.round(lerp(LIGHT_BG[1], DARK_BG[1], darkMix));
      const bgB = Math.round(lerp(LIGHT_BG[2], DARK_BG[2], darkMix));
      ctx.fillStyle = `rgb(${bgR}, ${bgG}, ${bgB})`;
      ctx.fillRect(0, 0, width, height);

      // 主光场：顶部居中柔和羽化光束
      const aR = Math.round(lerp(LIGHT_TINT_A[0], DARK_TINT_A[0], darkMix));
      const aG = Math.round(lerp(LIGHT_TINT_A[1], DARK_TINT_A[1], darkMix));
      const aB = Math.round(lerp(LIGHT_TINT_A[2], DARK_TINT_A[2], darkMix));
      const alphaA = lerp(0.068, 0.115, darkMix);
      const radiusA = Math.max(420, Math.min(width * 0.78, 980));
      const gradA = ctx.createRadialGradient(
        width * 0.5,
        -radiusA * 0.18,
        0,
        width * 0.5,
        0,
        radiusA,
      );
      gradA.addColorStop(0, `rgba(${aR}, ${aG}, ${aB}, ${alphaA.toFixed(3)})`);
      gradA.addColorStop(0.55, `rgba(${aR}, ${aG}, ${aB}, ${(alphaA * 0.34).toFixed(3)})`);
      gradA.addColorStop(1, `rgba(${aR}, ${aG}, ${aB}, 0)`);
      ctx.fillStyle = gradA;
      ctx.fillRect(0, 0, width, Math.min(height, radiusA));

      // 次光场：右上极淡微冷靛蓝平衡，增添纸张/光学层次而不刺眼
      const bR = Math.round(lerp(LIGHT_TINT_B[0], DARK_TINT_B[0], darkMix));
      const bG = Math.round(lerp(LIGHT_TINT_B[1], DARK_TINT_B[1], darkMix));
      const bB = Math.round(lerp(LIGHT_TINT_B[2], DARK_TINT_B[2], darkMix));
      const alphaB = lerp(0.036, 0.055, darkMix);
      const radiusB = Math.max(320, Math.min(width * 0.52, 640));
      const gradB = ctx.createRadialGradient(
        width * 0.82,
        -radiusB * 0.08,
        0,
        width * 0.82,
        radiusB * 0.05,
        radiusB,
      );
      gradB.addColorStop(0, `rgba(${bR}, ${bG}, ${bB}, ${alphaB.toFixed(3)})`);
      gradB.addColorStop(1, `rgba(${bR}, ${bG}, ${bB}, 0)`);
      ctx.fillStyle = gradB;
      ctx.fillRect(0, 0, width, Math.min(height, radiusB));
    };

    const startTransition = () => {
      if (stopped || rafId !== 0 || document.hidden) return;
      const tick = (now: number) => {
        rafId = 0;
        drawFrame(now);
        if (!stopped && !document.hidden && darkMix !== targetDarkMix) {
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
      if (reducedMotion || document.hidden) {
        darkMix = targetDarkMix;
        drawFrame(performance.now());
      } else {
        startTransition();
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

    const onResize = () => {
      resize();
      drawFrame(performance.now());
    };

    window.addEventListener("lk-theme-change", onThemeEvent);
    window.addEventListener("resize", onResize, { passive: true });

    drawFrame(performance.now());

    return () => {
      stopped = true;
      if (rafId !== 0) window.cancelAnimationFrame(rafId);
      observer.disconnect();
      window.removeEventListener("lk-theme-change", onThemeEvent);
      window.removeEventListener("resize", onResize);
    };
  }, []);

  return <canvas ref={canvasRef} className="lk-ambient-canvas" aria-hidden="true" />;
}
