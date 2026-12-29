/**
 * Linketic 官网旗舰动效编排脚本：
 * - [data-lk-reveal] 滚动错峰渐入（入场完毕回归 transform: none，保障高分屏字体锐利）
 * - 顶部 2px 渐隐品牌蓝阅读进度条（纯 GPU scaleX 合成）
 * - [data-lk-count] 关键指标平滑滚数（首帧保留终值以兼顾 SEO 与无 JS 可读）
 * - 首屏独立合成层光标柔光跟随（rAF Lerp 阻尼直接写独立图层 transform，零触碰文字层）
 * - Linear / Raycast 风格独立伪元素 1px 卡片边缘光标高光（仅更新当前命中卡片自身坐标）
 */

const REDUCED_QUERY = "(prefers-reduced-motion: reduce)";
const FINE_POINTER_QUERY = "(hover: hover) and (pointer: fine)";

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia(REDUCED_QUERY).matches;
}

function isFinePointer(): boolean {
  return typeof window !== "undefined" && window.matchMedia(FINE_POINTER_QUERY).matches;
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
        const delay = Math.min(360, Math.max(0, Number(el.dataset.lkStagger) * 65));
        el.style.setProperty("--lk-stagger-delay", `${delay}ms`);
      } else if (group.length > 1) {
        const delay = Math.min(320, idx * 65);
        el.style.setProperty("--lk-stagger-delay", `${delay}ms`);
      }
    });
  }
}

function initReveals(): void {
  const explicit = Array.from(document.querySelectorAll<HTMLElement>("[data-lk-reveal]"));
  const autoTargets = Array.from(
    document.querySelectorAll<HTMLElement>(
      ".bento-card, .arch-rail, .spec-split, .changelog-entry, .pricing-matrix-section, .open-section, .plan-card",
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

/** 顶部 2px 渐隐品牌蓝阅读进度条（纯 GPU scaleX 合成） */
function initScrollProgress(): void {
  if (prefersReducedMotion()) return;
  let bar = document.querySelector<HTMLElement>(".lk-scroll-progress");
  if (!bar) {
    bar = document.createElement("div");
    bar.className = "lk-scroll-progress";
    bar.setAttribute("aria-hidden", "true");
    document.body.appendChild(bar);
  }
  const el = bar;
  let raf = 0;
  const update = () => {
    raf = 0;
    const scrollTop = window.scrollY || document.documentElement.scrollTop || 0;
    const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    if (maxScroll <= 120) {
      el.style.opacity = "0";
      el.style.transform = "scaleX(0)";
      return;
    }
    const progress = Math.min(1, Math.max(0, scrollTop / maxScroll));
    el.style.opacity = scrollTop > 16 ? "1" : "0";
    el.style.transform = `scaleX(${progress.toFixed(4)})`;
  };
  const schedule = () => {
    if (raf !== 0) return;
    raf = window.requestAnimationFrame(update);
  };
  update();
  window.addEventListener("scroll", schedule, { passive: true });
  window.addEventListener("resize", schedule, { passive: true });
}

/** 关键指标平滑滚数（首帧即保留终值确保 SEO 与无 JS 可读，入视口时平滑滚动至终值） */
function initCounters(): void {
  const nodes = Array.from(document.querySelectorAll<HTMLElement>("[data-lk-count]"));
  if (nodes.length === 0) return;
  if (prefersReducedMotion() || typeof IntersectionObserver === "undefined") return;

  const formatter = new Intl.NumberFormat("zh-CN");
  const started = new WeakSet<HTMLElement>();

  const animate = (el: HTMLElement) => {
    if (started.has(el)) return;
    started.add(el);
    const rawTarget = Number(el.dataset.lkCount);
    if (!Number.isFinite(rawTarget)) return;
    const suffix = el.dataset.lkSuffix ?? "";
    const duration = rawTarget >= 1000 ? 1050 : 780;
    const startTime = performance.now();

    const tick = (now: number) => {
      const elapsed = Math.min(1, Math.max(0, (now - startTime) / duration));
      // Strong cubic ease-out
      const eased = 1 - Math.pow(1 - elapsed, 3);
      const val = elapsed >= 1 ? rawTarget : Math.round(rawTarget * eased);
      el.textContent = `${formatter.format(val)}${suffix}`;
      if (elapsed < 1) {
        window.requestAnimationFrame(tick);
      }
    };
    window.requestAnimationFrame(tick);
  };

  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          const target = entry.target as HTMLElement;
          animate(target);
          observer.unobserve(target);
        }
      }
    },
    { threshold: 0.25, rootMargin: "0px 0px 24px 0px" },
  );

  for (const el of nodes) {
    observer.observe(el);
  }
}

/** 首屏独立合成层光标柔光跟随（阻尼 Lerp 直接变换独立光斑层，绝不影响文字清晰度） */
function initHeroCursorGlow(): void {
  if (prefersReducedMotion() || !isFinePointer()) return;
  const stage = document.querySelector<HTMLElement>(".hero-stage");
  const glow = stage?.querySelector<HTMLElement>(".hero-cursor-glow");
  if (!stage || !glow) return;

  let targetX = 0;
  let targetY = 0;
  let currentX = 0;
  let currentY = 0;
  let active = false;
  let raf = 0;
  let rect = stage.getBoundingClientRect();

  const updateRect = () => {
    rect = stage.getBoundingClientRect();
  };

  const render = () => {
    currentX += (targetX - currentX) * 0.12;
    currentY += (targetY - currentY) * 0.12;
    glow.style.transform = `translate3d(${currentX.toFixed(1)}px, ${currentY.toFixed(1)}px, 0) translate(-50%, -50%)`;
    if (active || Math.abs(targetX - currentX) > 0.4 || Math.abs(targetY - currentY) > 0.4) {
      raf = window.requestAnimationFrame(render);
    } else {
      raf = 0;
    }
  };

  const startLoop = () => {
    if (raf === 0) raf = window.requestAnimationFrame(render);
  };

  stage.addEventListener(
    "pointerenter",
    (event) => {
      if (event.pointerType === "touch") return;
      updateRect();
      targetX = event.clientX - rect.left;
      targetY = event.clientY - rect.top;
      if (!active) {
        currentX = targetX;
        currentY = targetY;
      }
      active = true;
      glow.style.opacity = "1";
      startLoop();
    },
    { passive: true },
  );

  stage.addEventListener(
    "pointermove",
    (event) => {
      if (event.pointerType === "touch") return;
      if (!active) {
        updateRect();
        active = true;
        glow.style.opacity = "1";
      }
      targetX = event.clientX - rect.left;
      targetY = event.clientY - rect.top;
      startLoop();
    },
    { passive: true },
  );

  stage.addEventListener(
    "pointerleave",
    () => {
      active = false;
      glow.style.opacity = "0";
    },
    { passive: true },
  );

  window.addEventListener("scroll", updateRect, { passive: true });
  window.addEventListener("resize", updateRect, { passive: true });
}

/** Linear / Raycast 风格卡片 1px 独立伪元素边缘光标高光（绝不写父容器变量，绝不位移文字层） */
function initSpotlightBorders(): void {
  if (prefersReducedMotion() || !isFinePointer()) return;
  const selector = ".bento-card, .arch-card, .plan-card, .showcase-strip-card";
  let lastCard: HTMLElement | null = null;
  let raf = 0;
  let pendingX = 0;
  let pendingY = 0;

  const flush = () => {
    raf = 0;
    if (!lastCard) return;
    const rect = lastCard.getBoundingClientRect();
    const x = pendingX - rect.left;
    const y = pendingY - rect.top;
    lastCard.style.setProperty("--spot-x", `${x.toFixed(1)}px`);
    lastCard.style.setProperty("--spot-y", `${y.toFixed(1)}px`);
    lastCard.style.setProperty("--spot-opacity", "1");
  };

  document.addEventListener(
    "pointermove",
    (event) => {
      if (event.pointerType === "touch") return;
      const target = event.target instanceof Element ? event.target.closest<HTMLElement>(selector) : null;
      if (target !== lastCard) {
        if (lastCard) {
          lastCard.style.setProperty("--spot-opacity", "0");
        }
        lastCard = target;
      }
      if (!lastCard) return;
      pendingX = event.clientX;
      pendingY = event.clientY;
      if (raf === 0) raf = window.requestAnimationFrame(flush);
    },
    { passive: true },
  );

  document.addEventListener(
    "pointerleave",
    () => {
      if (lastCard) {
        lastCard.style.setProperty("--spot-opacity", "0");
        lastCard = null;
      }
    },
    { passive: true },
  );
}

let initialized = false;

export function initMotion(): void {
  if (initialized || typeof document === "undefined") return;
  initialized = true;
  initReveals();
  initScrollProgress();
  initCounters();
  initHeroCursorGlow();
  initSpotlightBorders();
}
