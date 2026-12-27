/**
 * Linketic 轻量滚动交互脚本：
 * 1. 顶部 2px GPU scaleX 滚动阅读进度条（#lk-read-progress）
 * 2. 滚动进入视口渐现（[data-lk-reveal]）：首屏元素直接可见，视口下方随滚动平滑显现
 */

const REDUCED_QUERY = "(prefers-reduced-motion: reduce)";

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
    if (rect.top <= vh - 12) {
      el.dataset.lkRevealState = "visible";
    } else {
      el.dataset.lkRevealState = "pending";
      const stagger = el.dataset.lkStagger;
      if (stagger) {
        el.style.setProperty("--lk-stagger-delay", `${Number(stagger) * 55}ms`);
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
        if (entry.isIntersecting || entry.boundingClientRect.top <= (window.innerHeight || 900)) {
          reveal(entry.target as HTMLElement);
        }
      }
    },
    { threshold: 0.06, rootMargin: "0px 0px -24px 0px" },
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
      if (rect.top <= curVh - 16 || rect.bottom <= 0) {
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

let initialized = false;

export function initMotion(): void {
  if (initialized || typeof document === "undefined") return;
  initialized = true;
  initReadProgress();
  initReveals();
}
