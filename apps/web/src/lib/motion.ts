/**
 * Linketic 大厂级渐入渐出与交互动效编排脚本（v1.2.2）：
 * 1. 顶部 2px GPU scaleX 滚动阅读进度条（#lk-read-progress）
 * 2. 全局滚动渐入（[data-lk-reveal] + 自动同组错峰 60ms cascade）：
 *    - 视口内首屏元素立即显现，杜绝白屏空盒
 *    - IntersectionObserver + scroll/resize 扫掠 + 安全兜底超时，确保任何滚速都顺滑落定
 *    - 入场动画完成后 CSS 回到 transform: none，100% 保证 Windows HiDPI 文字锐利不模糊
 * 3. 卡片鼠标微光追踪（[data-lk-spotlight]）：纯 --mx/--my 径向受光，零 hover transform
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

function assignAutoCascade(nodes: HTMLElement[]): void {
  // 对同父容器下的连续 reveal 元素自动分配 60ms 错峰延迟（若已显式声明 data-lk-stagger 则优先保留）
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
  // 自动为未显式标记的卡片组补充渐入能力，覆盖首页与各内页
  const explicit = Array.from(document.querySelectorAll<HTMLElement>("[data-lk-reveal]"));
  const autoTargets = Array.from(
    document.querySelectorAll<HTMLElement>(
      ".bento-card, .matrix-group-row, .policy-card, .step-card, .changelog-item, .pricing-matrix-section",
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

  // 安全兜底：确保任何极端场景下都不永久隐藏元素
  window.setTimeout(() => {
    for (const el of Array.from(remaining)) {
      const rect = el.getBoundingClientRect();
      if (rect.top <= (window.innerHeight || 900) + 120) {
        reveal(el);
      }
    }
  }, 1600);
}

function initSpotlights(): void {
  if (prefersReducedMotion()) return;
  if (typeof window === "undefined" || !window.matchMedia(FINE_HOVER_QUERY).matches) return;

  const targets = Array.from(
    document.querySelectorAll<HTMLElement>(
      ".bento-card, .matrix-cell, .arch-card, .plan-card, .step-card, .closing-card, .policy-card, .changelog-item",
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
