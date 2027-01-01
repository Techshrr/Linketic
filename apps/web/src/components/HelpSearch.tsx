import { useEffect, useState } from "react";
import { Icon } from "@linketic/ui";

const QUICK_QUESTIONS = [
  { label: "短链接能修改目标吗？", target: "#rules" },
  { label: "如何绑定自己的域名？", target: "#domains" },
  { label: "年付与续费怎么计算？", target: "#billing" },
  { label: "没收到验证邮件怎么办？", target: "#help-faq-p2" },
] as const;

/**
 * 帮助中心增强组件：
 * - 纯前端即时关键词检索（过滤章节与问答条，无匹配给出空态和清除按钮，关闭 JS 时全量内容仍完整可读）
 * - 左侧目录滚动高亮（IntersectionObserver Scrollspy）
 * - 常用直达问题锚点跳转，自动展开对应问答
 */
export function HelpSearch() {
  const [query, setQuery] = useState("");
  const [stats, setStats] = useState<{ matchedSections: number; totalSections: number; matchedFaqs: number } | null>(null);

  useEffect(() => {
    const sections = Array.from(document.querySelectorAll<HTMLElement>(".docs-section[id]"));
    const tocLinks = Array.from(document.querySelectorAll<HTMLAnchorElement>('.doc-sidebar-open a[href^="#"]'));
    if (sections.length === 0 || tocLinks.length === 0) return;

    const setActive = (id: string) => {
      tocLinks.forEach((link) => {
        if (link.getAttribute("href") === `#${id}`) {
          link.setAttribute("aria-current", "page");
        } else {
          link.removeAttribute("aria-current");
        }
      });
    };

    const initialHash = window.location.hash.replace(/^#/, "");
    if (initialHash && sections.some((s) => s.id === initialHash)) {
      setActive(initialHash);
    } else if (sections[0]) {
      setActive(sections[0].id);
    }

    const onHashClick = (event: Event) => {
      const link = event.currentTarget as HTMLAnchorElement;
      const id = (link.getAttribute("href") || "").replace(/^#/, "");
      if (id) setActive(id);
    };
    tocLinks.forEach((link) => link.addEventListener("click", onHashClick));

    let observer: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== "undefined") {
      observer = new IntersectionObserver(
        (entries) => {
          const visible = entries
            .filter((entry) => entry.isIntersecting)
            .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
          const first = visible[0]?.target as HTMLElement | undefined;
          if (first?.id) setActive(first.id);
        },
        { rootMargin: "-90px 0px -60% 0px", threshold: [0, 0.25] },
      );
      sections.forEach((sec) => observer?.observe(sec));
    }

    return () => {
      tocLinks.forEach((link) => link.removeEventListener("click", onHashClick));
      observer?.disconnect();
    };
  }, []);

  useEffect(() => {
    const keyword = query.trim().toLowerCase();
    const sections = Array.from(document.querySelectorAll<HTMLElement>(".docs-section[id]"));
    const emptyBox = document.getElementById("help-search-empty");

    if (!keyword) {
      sections.forEach((sec) => {
        sec.hidden = false;
        sec.querySelectorAll<HTMLElement>("[data-help-faq-item]").forEach((item) => {
          item.hidden = false;
        });
      });
      if (emptyBox) emptyBox.hidden = true;
      setStats(null);
      return;
    }

    let matchedSections = 0;
    let matchedFaqs = 0;

    sections.forEach((sec) => {
      const faqItems = Array.from(sec.querySelectorAll<HTMLElement>("[data-help-faq-item]"));
      if (faqItems.length > 0) {
        let localMatch = 0;
        faqItems.forEach((item) => {
          const text = (item.textContent || "").toLowerCase();
          const hit = text.includes(keyword);
          item.hidden = !hit;
          if (hit) {
            localMatch += 1;
            matchedFaqs += 1;
            item.dataset.open = "true";
            const panel = item.querySelector<HTMLElement>(".cream-faq-panel");
            const btn = item.querySelector<HTMLButtonElement>("button.cream-faq-trigger");
            if (panel) panel.dataset.open = "true";
            if (btn) btn.setAttribute("aria-expanded", "true");
          }
        });
        const headingHit = (sec.querySelector("h2")?.textContent || "").toLowerCase().includes(keyword);
        sec.hidden = localMatch === 0 && !headingHit;
        if (!sec.hidden) matchedSections += 1;
      } else {
        const hit = (sec.textContent || "").toLowerCase().includes(keyword);
        sec.hidden = !hit;
        if (hit) matchedSections += 1;
      }
    });

    if (emptyBox) emptyBox.hidden = matchedSections > 0;
    setStats({ matchedSections, totalSections: sections.length, matchedFaqs });
  }, [query]);

  const jumpToQuestion = (target: string) => {
    setQuery("");
    const scrollBehavior: ScrollBehavior =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
        ? "auto"
        : "smooth";
    window.setTimeout(() => {
      const el = document.querySelector<HTMLElement>(target);
      if (!el) return;
      el.hidden = false;
      const section = el.closest<HTMLElement>(".docs-section");
      if (section) section.hidden = false;
      const emptyBox = document.getElementById("help-search-empty");
      if (emptyBox) emptyBox.hidden = true;
      if (el.classList.contains("cream-faq-panel")) {
        const item = el.closest<HTMLElement>("[data-help-faq-item]");
        const btn = item?.querySelector<HTMLButtonElement>("button.cream-faq-trigger");
        if (item) {
          item.hidden = false;
          item.dataset.open = "true";
        }
        el.dataset.open = "true";
        if (btn) btn.setAttribute("aria-expanded", "true");
        (item ?? el).scrollIntoView({ behavior: scrollBehavior, block: "center" });
        return;
      }
      el.scrollIntoView({ behavior: scrollBehavior, block: "start" });
      if (target.startsWith("#")) {
        window.history.replaceState(null, "", target);
      }
    }, 0);
  };

  return (
    <div className="help-search-panel">
      <div className="help-search-bar">
        <span className="help-search-icon" aria-hidden="true">
          <Icon name="search" size={16} />
        </span>
        <input
          type="search"
          className="help-search-input"
          placeholder="搜索短链、域名、邮件或续费…"
          aria-label="搜索帮助中心内容"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        {query ? (
          <button
            type="button"
            className="help-search-clear"
            onClick={() => setQuery("")}
          >
            清除
          </button>
        ) : null}
      </div>

      <div className="help-quick-links" aria-label="高频问题直达">
        <span className="help-quick-label">常见直达：</span>
        {QUICK_QUESTIONS.map((item) => (
          <button
            key={item.target}
            type="button"
            className="help-quick-pill"
            onClick={() => jumpToQuestion(item.target)}
          >
            {item.label}
          </button>
        ))}
      </div>

      <p className="help-search-status" aria-live="polite">
        {stats
          ? stats.matchedSections > 0
            ? `已筛选出 ${stats.matchedSections} 个相关章节${stats.matchedFaqs > 0 ? `（含 ${stats.matchedFaqs} 条匹配问答）` : ""}。`
            : `未找到包含「${query.trim()}」的内容，请换个关键词或点击清除恢复全部指引。`
          : ""}
      </p>
    </div>
  );
}
