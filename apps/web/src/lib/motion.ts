/**
 * Linketic 官网滚动显现编排脚本：
 * - 仅保留低开销 [data-lk-reveal] 滚动渐入与自动 60ms 错峰
 * - 已移除全站顶部 2px 阅读进度条与父节点 pointermove CSS 变量聚光灯
 * - 入场结束后回到 transform: none，确保高 DPI 字体清晰锐利
 */

const REDUCED_QUERY = "(prefers-reduced-motion: reduce)";

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia(REDUCED_QUERY).matches;
}

function assignAutoCascade(nodes: HTMLElement[]): void {
  const siblingsMap = new Map<Element, HTMLElement[]>();
  for (const el of nodes) {
    const parent = el.parentElement;
    if (!parent) continue;
    const list = siblingsMap.get(parent) ?? [];
    list.push(el);
    siblingsMap.set(parent, list);
  }
  for (const group of siblingsMap.values()) {
    group.forEach((el, idx) => {
      if (el.dataset.lkStagger !== undefined) {
        const delay = Math.min(360, Math.max(0, Number(el.dataset.lkStagger) * 60));
        el.style.setProperty("--lk-stagger-delay", `${delay}ms`);
      } else if (group.length > 1) {
        const delay = Math.min(300, idx * 60);
        el.style.setProperty("--lk-stagger-delay", `${delay}ms`);
      }
    });
  }
}

function initReveals(): void {
  const explicit = Array.from(document.querySelectorAll<HTMLElement>("[data-lk-reveal]"));
  const autoTargets = Array.from(
    document.querySelectorAll<HTMLElement>(
      ".bento-card, .arch-rail, .spec-split, .changelog-entry, .pricing-matrix-section, .open-section",
    ),
  ).filter((el) => !el.hasAttribute("data-lk-reveal") && !el.closest("[data-lk-reveal]"));

  for (const el of autoTargets) {
    el.setAttribute("data-lk-reveal", "");
  }

  const nodes = [...explicit, ...autoTargets];
  if (nodes.length === 0) return;

  if (prefersReducedMotion() || typeof IntersectionObserver === "undefined") {
    for (const el of nodes) {
      el.dataset.lkRevealState = "visible";
    }
    return;
  }

  assignAutoCascade(nodes);

  const vh = window.innerHeight || document.documentElement.clientHeight || 900;
  const pending: HTMLElement[] = [];

  for (const el of nodes) {
    const rect = el.getBoundingClientRect();
    if (rect.top <= vh + 48) {
      el.dataset.lkRevealState = "visible";
    } else {
      el.dataset.lkRevealState = "pending";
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
        if (entry.isIntersecting || entry.boundingClientRect.top <= (window.innerHeight || 900) + 60) {
          reveal(entry.target as HTMLElement);
        }
      }
    },
    { threshold: 0.04, rootMargin: "0px 0px 48px 0px" },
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
      if (rect.top <= curVh + 64 || rect.bottom <= 0) {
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

  window.setTimeout(() => {
    for (const el of Array.from(remaining)) {
      const rect = el.getBoundingClientRect();
      if (rect.top <= (window.innerHeight || 900) + 120) {
        reveal(el);
      }
    }
  }, 1600);
}

let initialized = false;

export function initMotion(): void {
  if (initialized || typeof document === "undefined") return;
  initialized = true;
  initReveals();
}
