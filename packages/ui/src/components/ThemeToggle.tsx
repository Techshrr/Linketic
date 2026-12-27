import { useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { Moon, Sun } from "lucide-react";
import { cn } from "../utils/cn";

export type ThemeMode = "light" | "dark";

const STORAGE_KEY = "linketic-theme";
const COOKIE_NAME = "lk_theme";
const COOKIE_MAX_AGE = 31536000;
const SWITCH_ATTR = "data-theme-switching";
const SWITCH_DURATION_MS = 260;

let switchTimer: number | null = null;

type DocumentWithViewTransition = Document & {
  startViewTransition?: (updateCallback: () => void) => { finished: Promise<void> };
};

function readCookieTheme(): ThemeMode | null {
  if (typeof document === "undefined") return null;
  const match = document.cookie.match(new RegExp(`(?:^|;\\s*)${COOKIE_NAME}=(light|dark)(?:;|$)`));
  return match?.[1] === "dark" || match?.[1] === "light" ? match[1] : null;
}

/** 写入跨子域同步 Cookie（linketic.com 及其子域共享 Domain=.linketic.com） */
export function syncThemeCookie(theme: ThemeMode): void {
  if (typeof document === "undefined" || typeof window === "undefined") return;
  const host = window.location.hostname.toLowerCase();
  const isLinketicDomain = host === "linketic.com" || host.endsWith(".linketic.com");
  const domainPart = isLinketicDomain ? "; Domain=.linketic.com" : "";
  document.cookie = `${COOKIE_NAME}=${theme}; Path=/; Max-Age=${COOKIE_MAX_AGE}; SameSite=Lax${domainPart}`;
}

/** 读取跨子域统一主题偏好（优先级：Cookie > localStorage > DOM data-theme > 系统偏好） */
export function readSyncedTheme(): ThemeMode {
  const fromCookie = readCookieTheme();
  if (fromCookie) return fromCookie;

  if (typeof window !== "undefined") {
    try {
      const saved = window.localStorage.getItem(STORAGE_KEY);
      if (saved === "dark" || saved === "light") return saved;
    } catch {
      // 忽略禁用存储的浏览器环境
    }
  }

  if (typeof document !== "undefined") {
    const attr = document.documentElement.getAttribute("data-theme");
    if (attr === "dark" || attr === "light") return attr;
  }

  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches) {
    return "dark";
  }

  return "light";
}

function persistTheme(next: ThemeMode) {
  if (typeof document !== "undefined") {
    document.documentElement.setAttribute("data-theme", next);
  }
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // 忽略禁用存储的浏览器环境
    }
  }
  syncThemeCookie(next);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("lk-theme-change", { detail: { theme: next } }));
  }
}

function applyThemeFallback(next: ThemeMode, withTransition: boolean) {
  if (typeof document !== "undefined" && withTransition && typeof window !== "undefined") {
    const root = document.documentElement;
    if (switchTimer !== null) {
      window.clearTimeout(switchTimer);
    }
    root.setAttribute(SWITCH_ATTR, "true");
    switchTimer = window.setTimeout(() => {
      root.removeAttribute(SWITCH_ATTR);
      switchTimer = null;
    }, SWITCH_DURATION_MS);
  }
  persistTheme(next);
}

export interface ThemeToggleProps {
  className?: string;
}

export function ThemeToggle({ className }: ThemeToggleProps) {
  const [theme, setTheme] = useState<ThemeMode>("light");
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    const domAttr =
      typeof document !== "undefined"
        ? document.documentElement.getAttribute("data-theme")
        : null;
    const synced: ThemeMode =
      domAttr === "dark" || domAttr === "light" ? domAttr : readSyncedTheme();

    setTheme(synced);
    if (typeof document !== "undefined" && domAttr !== synced) {
      document.documentElement.setAttribute("data-theme", synced);
    }
    if (domAttr !== "dark" && domAttr !== "light") {
      syncThemeCookie(synced);
    }
    setMounted(true);

    if (typeof window === "undefined") return;

    const handleThemeChange = (event: Event) => {
      const next = (event as CustomEvent<{ theme?: unknown }>).detail?.theme;
      if (next === "dark" || next === "light") {
        setTheme(next);
      }
    };

    const handleStorage = (event: StorageEvent) => {
      if (event.key !== STORAGE_KEY) return;
      if (event.newValue === "dark" || event.newValue === "light") {
        if (typeof document !== "undefined") {
          document.documentElement.setAttribute("data-theme", event.newValue);
        }
        syncThemeCookie(event.newValue);
        setTheme(event.newValue);
      }
    };

    // 监听根节点 data-theme 属性变更，确保脚本或外部切换后图标与无障碍标签实时同步
    let observer: MutationObserver | null = null;
    if (typeof document !== "undefined" && typeof MutationObserver !== "undefined") {
      observer = new MutationObserver(() => {
        const attr = document.documentElement.getAttribute("data-theme");
        if (attr === "dark" || attr === "light") {
          setTheme((prev) => (prev === attr ? prev : attr));
        }
      });
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme"],
      });
    }

    window.addEventListener("lk-theme-change", handleThemeChange);
    window.addEventListener("storage", handleStorage);
    return () => {
      observer?.disconnect();
      window.removeEventListener("lk-theme-change", handleThemeChange);
      window.removeEventListener("storage", handleStorage);
    };
  }, []);

  const toggle = () => {
    const domAttr =
      typeof document !== "undefined"
        ? document.documentElement.getAttribute("data-theme")
        : null;
    const current: ThemeMode =
      domAttr === "dark" || domAttr === "light" ? domAttr : theme;
    const next: ThemeMode = current === "dark" ? "light" : "dark";
    const reducedMotion =
      typeof window !== "undefined" &&
      Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
    const doc = typeof document !== "undefined" ? (document as DocumentWithViewTransition) : null;

    if (reducedMotion) {
      persistTheme(next);
      setTheme(next);
      return;
    }

    if (doc && typeof doc.startViewTransition === "function") {
      try {
        const root = doc.documentElement;
        root.removeAttribute(SWITCH_ATTR);
        const transition = doc.startViewTransition(() => {
          flushSync(() => {
            persistTheme(next);
            setTheme(next);
          });
        });
        void transition.finished.catch(() => {
          // 忽略快速连续切换导致的中断异常
        });
        return;
      } catch {
        // 回退至显式属性平滑过渡
      }
    }

    applyThemeFallback(next, true);
    setTheme(next);
  };

  const isDark = mounted && theme === "dark";
  const label = isDark ? "切换为亮色主题" : "切换为暗色主题";

  return (
    <button
      type="button"
      className={cn("lk-icon-btn lk-theme-toggle", className)}
      onClick={toggle}
      aria-label={label}
      title={label}
      aria-pressed={mounted ? isDark : undefined}
    >
      <span className="lk-theme-icon-stack" aria-hidden="true">
        <Sun
          size={18}
          strokeWidth={1.8}
          className="lk-theme-icon lk-theme-icon-sun"
          data-active={isDark ? "true" : "false"}
        />
        <Moon
          size={18}
          strokeWidth={1.8}
          className="lk-theme-icon lk-theme-icon-moon"
          data-active={isDark ? "false" : "true"}
        />
      </span>
    </button>
  );
}
