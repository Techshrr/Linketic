import { useEffect, useRef } from "react";

const LIGHT_BG: [number, number, number] = [247, 248, 250]; // #f7f8fa
const DARK_BG: [number, number, number] = [9, 11, 16]; // #090b10
const LIGHT_TINT: [number, number, number] = [37, 99, 235];
const DARK_TINT: [number, number, number] = [59, 130, 246];
const THEME_TRANSITION_MS = 320;

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function readTheme(): "light" | "dark" {
  if (typeof document === "undefined") return "light";
  return document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
}

/**
 * 克制中性静态画布：
 * - 日间微冷浅灰 (#f7f8fa) 与夜间深邃中性碳黑 (#090b10)，顶部仅保留极柔和的单色微光层次
 * - 平时静止零 rAF 耗电，仅在明暗主题切换时做 320ms 平滑插值过渡
 * - prefers-reduced-motion: reduce 立即切换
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

      // 顶部极克制的单色品牌冷调光影，提供空间层次而非三色极光光斑
      const tintR = Math.round(lerp(LIGHT_TINT[0], DARK_TINT[0], darkMix));
      const tintG = Math.round(lerp(LIGHT_TINT[1], DARK_TINT[1], darkMix));
      const tintB = Math.round(lerp(LIGHT_TINT[2], DARK_TINT[2], darkMix));
      const alpha = lerp(0.035, 0.075, darkMix);
      const radius = Math.max(360, Math.min(width * 0.72, 920));
      const grad = ctx.createRadialGradient(width * 0.5, 0, 0, width * 0.5, 0, radius);
      grad.addColorStop(0, `rgba(${tintR}, ${tintG}, ${tintB}, ${alpha.toFixed(3)})`);
      grad.addColorStop(1, `rgba(${tintR}, ${tintG}, ${tintB}, 0)`);
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, width, Math.min(height, radius));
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
