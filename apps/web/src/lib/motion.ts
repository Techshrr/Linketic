/**
 * Linketic V6 零依赖丝滑动效引擎：
 * 1. 顶部 2px GPU scaleX 滚动阅读进度条（#lk-read-progress）
 * 2. 真实清晰级联滚动入场（[data-lk-reveal]）：
 *    - 视口下方元素初始保持 pending（opacity 0 + translate3d(0, 28px, 0) scale(0.985)）
 *    - 严格随滚动进入视口（IntersectionObserver + scroll 位置检查）才触发丝滑浮现
 *    - 已移除 V5 的 800ms 强制提前全部显现定时器，杜绝偷跑
 * 3. 单格光标径向追光（[data-lk-spotlight]）：仅桌面精细指针设备监听
 */

const REDUCED_QUERY = "(prefers-reduced-motion: reduce)";
const FINE_POINTER_QUERY = "(hover: hover) and (pointer: fine)";

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia(REDUCED_QUERY).matches;
}

function hasFinePointer(): boolean {
  return typeof window !== "undefined" && window.matchMedia(FINE_POINTER_QUERY).matches;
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

function initSpotlights(): void {
  const cards = Array.from(document.querySelectorAll<HTMLElement>("[data-lk-spotlight]"));
  if (cards.length === 0 || !hasFinePointer()) return;

  for (const card of cards) {
    card.addEventListener(
      "pointermove",
      (event: PointerEvent) => {
        if (event.pointerType === "touch") return;
        const rect = card.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        const x = ((event.clientX - rect.left) / rect.width) * 100;
        const y = ((event.clientY - rect.top) / rect.height) * 100;
        card.style.setProperty("--mx", `${x.toFixed(1)}%`);
        card.style.setProperty("--my", `${y.toFixed(1)}%`);
      },
      { passive: true },
    );
  }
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
    // 严格仅首屏已可见或已经滚过的元素立即 visible；视口下方保持 pending 等待滚动触发
    if (rect.top <= vh - 12) {
      el.dataset.lkRevealState = "visible";
    } else {
      el.dataset.lkRevealState = "pending";
      const stagger = el.dataset.lkStagger;
      if (stagger) {
        el.style.setProperty("--lk-stagger-delay", `${Number(stagger) * 70}ms`);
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
    { threshold: 0.06, rootMargin: "0px 0px -32px 0px" },
  );

  for (const el of pending) {
    observer.observe(el);
  }

  // 快速滚动与锚点跳转兜底：只放行“已进入视口或已被滚过”的元素，绝不提前偷跑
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
  initSpotlights();
  initReveals();
}
