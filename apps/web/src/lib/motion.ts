/**
 * Linketic 轻量滚动交互与光学聚光灯脚本（v1.2.1）：
 * 1. 顶部 2px GPU scaleX 滚动阅读进度条（#lk-read-progress）
 * 2. 滚动进入视口渐现（[data-lk-reveal]）：
 *    - 首屏与接近视口元素立即显现，杜绝滚屏空白空盒
 *    - 配备宽松预触发 margin + scroll/resize 扫掠 + 兜底 reveal，确保任何滚速都不会停留在 opacity: 0
 * 3. 光学鼠标跟随聚光灯（[data-lk-spotlight]）：仅桌面精细指针 + 非减弱动效下生效
 */

const REDUCED_QUERY = "(prefers-reduced-motion: reduce)";
const FINE_HOVER_QUERY = "(hover: hover) and (pointer: fine)";

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia(REDUCED_QUERY).matches;
}

function initReadProgress(): void {
  const bar = document.getElementById("lk-read-progress");
  if (!bar) return;

  let rafId = 0;
  const update = () => {
    rafId = 0;
    const scrollTop = window.scrollY || document.documentElement.scrollTop || 0;
    const maxScroll = Math.max(
      1,
      document.documentElement.scrollHeight -
        (window.innerHeight || document.documentElement.clientHeight || 0),
    );
    const ratio = Math.max(0, Math.min(1, scrollTop / maxScroll));
    bar.style.transform = `scaleX(${ratio.toFixed(4)})`;
  };

  const schedule = () => {
    if (rafId !== 0) return;
    rafId = window.requestAnimationFrame(update);
  };

  update();
  window.addEventListener("scroll", schedule, { passive: true });
  window.addEventListener("resize", schedule, { passive: true });
}

function initReveals(): void {
  const nodes = Array.from(document.querySelectorAll<HTMLElement>("[data-lk-reveal]"));
  if (nodes.length === 0) return;

  if (prefersReducedMotion() || typeof IntersectionObserver === "undefined") {
    for (const el of nodes) {
      el.dataset.lkRevealState = "visible";
    }
    return;
  }

  const vh = window.innerHeight || document.documentElement.clientHeight || 900;
  const pending: HTMLElement[] = [];

  for (const el of nodes) {
    const rect = el.getBoundingClientRect();
    // 扩大初始立即可见范围：视口内及下方 120px 内的区块不隐藏
    if (rect.top <= vh + 120) {
      el.dataset.lkRevealState = "visible";
    } else {
      el.dataset.lkRevealState = "pending";
      const stagger = el.dataset.lkStagger;
      if (stagger) {
        const delay = Math.min(260, Math.max(0, Number(stagger) * 55));
        el.style.setProperty("--lk-stagger-delay", `${delay}ms`);
      }
      pending.push(el);
    }
  }

  if (pending.length === 0) return;

  const remaining = new Set<HTMLElement>(pending);
  const reveal = (el: HTMLElement) => {
    if (!remaining.has(el)) return;
    el.dataset.lkRevealState = "visible";
    remaining.delete(el);
    observer.unobserve(el);
  };

  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting || entry.boundingClientRect.top <= (window.innerHeight || 900) + 120) {
          reveal(entry.target as HTMLElement);
        }
      }
    },
    { threshold: 0, rootMargin: "0px 0px 120px 0px" },
  );

  for (const el of pending) {
    observer.observe(el);
  }

  let sweepRaf = 0;
  const sweep = () => {
    sweepRaf = 0;
    const curVh = window.innerHeight || document.documentElement.clientHeight || 900;
    for (const el of Array.from(remaining)) {
      const rect = el.getBoundingClientRect();
      if (rect.top <= curVh + 120 || rect.bottom <= 0) {
        reveal(el);
      }
    }
    if (remaining.size === 0) {
      window.removeEventListener("scroll", scheduleSweep);
      window.removeEventListener("resize", scheduleSweep);
    }
  };
  const scheduleSweep = () => {
    if (sweepRaf !== 0) return;
    sweepRaf = window.requestAnimationFrame(sweep);
  };

  window.addEventListener("scroll", scheduleSweep, { passive: true });
  window.addEventListener("resize", scheduleSweep, { passive: true });
}

function initSpotlights(): void {
  if (prefersReducedMotion()) return;
  if (typeof window === "undefined" || !window.matchMedia(FINE_HOVER_QUERY).matches) return;

  const targets = Array.from(
    document.querySelectorAll<HTMLElement>(
      ".bento-card, .matrix-cell, .arch-card, .plan-card, .step-card, .closing-card",
    ),
  );
  if (targets.length === 0) return;

  for (const el of targets) {
    el.setAttribute("data-lk-spotlight", "true");
    el.addEventListener(
      "pointermove",
      (event: PointerEvent) => {
        if (event.pointerType === "touch") return;
        const rect = el.getBoundingClientRect();
        const x = event.clientX - rect.left;
        const y = event.clientY - rect.top;
        el.style.setProperty("--mx", `${x.toFixed(1)}px`);
        el.style.setProperty("--my", `${y.toFixed(1)}px`);
      },
      { passive: true },
    );
  }
}

let initialized = false;

export function initMotion(): void {
  if (initialized || typeof document === "undefined") return;
  initialized = true;
  initReadProgress();
  initReveals();
  initSpotlights();
}
