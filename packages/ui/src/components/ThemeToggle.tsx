import { useCallback, useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { Moon, Sun } from "lucide-react";
import { cn } from "../utils/cn";
import {
  ADMIN_THEME_PREF_STORAGE_KEY,
  LEGACY_SITE_THEME_STORAGE_KEY,
  SITE_APPEARANCE_STORAGE_KEY,
  SITE_THEME_PREF_STORAGE_KEY,
  THEME_CHANGE_EVENT,
  applyDocumentTheme,
  clearExplicitUserTheme,
  detectThemeScope,
  readResolvedThemeState,
  readSyncedTheme,
  saveExplicitUserTheme,
  syncThemeCookie,
  type SiteAppearancePolicy,
  type ThemeChangeSource,
  type ThemeMode,
  type ThemeScope,
} from "../utils/theme";

export { readSyncedTheme, syncThemeCookie, type ThemeMode };

const SWITCH_ATTR = "data-theme-switching";
const SWITCH_DURATION_MS = 260;

let switchTimer: number | null = null;

type DocumentWithViewTransition = Document & {
  startViewTransition?: (updateCallback: () => void) => { finished: Promise<void> };
};

function applyThemeWithTransition(
  next: ThemeMode,
  source: ThemeChangeSource,
  persist: () => void,
  onAfterState: () => void,
) {
  const reducedMotion =
    typeof window !== "undefined" &&
    Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
  const doc = typeof document !== "undefined" ? (document as DocumentWithViewTransition) : null;

  if (reducedMotion) {
    persist();
    applyDocumentTheme(next, true, source);
    onAfterState();
    return;
  }

  if (doc && typeof doc.startViewTransition === "function") {
    try {
      const root = doc.documentElement;
      root.removeAttribute(SWITCH_ATTR);
      const transition = doc.startViewTransition(() => {
        flushSync(() => {
          persist();
          applyDocumentTheme(next, true, source);
          onAfterState();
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

  if (typeof document !== "undefined" && typeof window !== "undefined") {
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
  persist();
  applyDocumentTheme(next, true, source);
  onAfterState();
}

export interface ThemeToggleProps {
  className?: string;
  /** site 与官网/控制台共用策略；admin 使用运营后台独立键且不受站点锁定影响 */
  scope?: ThemeScope;
  /** 站点外观策略（仅 scope="site" 生效） */
  sitePolicy?: SiteAppearancePolicy;
  /** 当存在显式用户偏好且未锁定时，是否展示「恢复站点默认」/「恢复跟随系统」入口 */
  showReset?: boolean;
  /** 点击重置后的可选回调 */
  onReset?: () => void;
}

export function ThemeToggle({
  className,
  scope,
  sitePolicy,
  showReset = false,
  onReset,
}: ThemeToggleProps) {
  const [effectiveScope, setEffectiveScope] = useState<ThemeScope>(scope ?? "site");
  const [theme, setTheme] = useState<ThemeMode>("light");
  const [hasExplicitPref, setHasExplicitPref] = useState(false);
  const [usesSystem, setUsesSystem] = useState(false);
  const [locked, setLocked] = useState(false);
  const [mounted, setMounted] = useState(false);

  const policyThemeDefault = sitePolicy?.theme_default;
  const policyAllowSwitch = sitePolicy?.allow_user_theme_switch;

  const syncFromSource = useCallback(
    (emitIfChanged: boolean, sourceOverride?: ThemeChangeSource) => {
      const nextScope = scope ?? detectThemeScope();
      const policyOverride =
        policyThemeDefault !== undefined && policyAllowSwitch !== undefined
          ? {
              theme_default: policyThemeDefault,
              allow_user_theme_switch: policyAllowSwitch,
            }
          : undefined;
      const state = readResolvedThemeState(nextScope, policyOverride);
      const currentDom =
        typeof document !== "undefined"
          ? document.documentElement.getAttribute("data-theme")
          : null;

      setEffectiveScope(nextScope);
      setTheme(state.effectiveTheme);
      setHasExplicitPref(state.hasExplicitPreference);
      setUsesSystem(state.usesSystem);
      setLocked(state.locked);

      if (currentDom !== state.effectiveTheme) {
        const resolvedSource: ThemeChangeSource =
          sourceOverride ??
          (state.source === "policy_locked" || state.source === "policy_default"
            ? "policy"
            : "system");
        applyDocumentTheme(state.effectiveTheme, emitIfChanged, resolvedSource);
      }
      return state;
    },
    [scope, policyThemeDefault, policyAllowSwitch],
  );

  useEffect(() => {
    syncFromSource(true);
    setMounted(true);

    if (typeof window === "undefined") return;

    const handleThemeChange = (event: Event) => {
      const next = (event as CustomEvent<{ theme?: unknown }>).detail?.theme;
      if (next === "dark" || next === "light") {
        setTheme(next);
      }
      const nextScope = scope ?? detectThemeScope();
      const policyOverride =
        policyThemeDefault !== undefined && policyAllowSwitch !== undefined
          ? {
              theme_default: policyThemeDefault,
              allow_user_theme_switch: policyAllowSwitch,
            }
          : undefined;
      const state = readResolvedThemeState(nextScope, policyOverride);
      setHasExplicitPref(state.hasExplicitPreference);
      setUsesSystem(state.usesSystem);
      setLocked(state.locked);
    };

    const handleStorage = (event: StorageEvent) => {
      const nextScope = scope ?? detectThemeScope();
      const relevant =
        nextScope === "admin"
          ? event.key === ADMIN_THEME_PREF_STORAGE_KEY || event.key === null
          : event.key === SITE_THEME_PREF_STORAGE_KEY ||
            event.key === LEGACY_SITE_THEME_STORAGE_KEY ||
            event.key === SITE_APPEARANCE_STORAGE_KEY ||
            event.key === null;
      if (!relevant) return;
      syncFromSource(true, event.key === SITE_APPEARANCE_STORAGE_KEY ? "policy" : "system");
    };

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

    window.addEventListener(THEME_CHANGE_EVENT, handleThemeChange);
    window.addEventListener("storage", handleStorage);
    return () => {
      observer?.disconnect();
      window.removeEventListener(THEME_CHANGE_EVENT, handleThemeChange);
      window.removeEventListener("storage", handleStorage);
    };
  }, [scope, policyThemeDefault, policyAllowSwitch, syncFromSource]);

  // 仅在有效解析模式为 system 时监听 matchMedia 变化，卸载或切换出 system 时移除监听
  useEffect(() => {
    if (!mounted || !usesSystem || typeof window === "undefined" || !window.matchMedia) {
      return;
    }
    const mql = window.matchMedia("(prefers-color-scheme: dark)");
    const onSystemChange = () => {
      syncFromSource(true, "system");
    };
    if (typeof mql.addEventListener === "function") {
      mql.addEventListener("change", onSystemChange);
      return () => mql.removeEventListener("change", onSystemChange);
    }
    // 兼容较旧 Safari MediaQueryList
    const legacyMql = mql as MediaQueryList & {
      addListener?: (cb: () => void) => void;
      removeListener?: (cb: () => void) => void;
    };
    legacyMql.addListener?.(onSystemChange);
    return () => legacyMql.removeListener?.(onSystemChange);
  }, [mounted, usesSystem, syncFromSource]);

  const isLocked =
    locked || (effectiveScope === "site" && sitePolicy?.allow_user_theme_switch === false);

  if (effectiveScope === "site" && isLocked) {
    return null;
  }

  const toggle = () => {
    const domAttr =
      typeof document !== "undefined"
        ? document.documentElement.getAttribute("data-theme")
        : null;
    const current: ThemeMode = domAttr === "dark" || domAttr === "light" ? domAttr : theme;
    const next: ThemeMode = current === "dark" ? "light" : "dark";
    const targetScope = scope ?? detectThemeScope();

    applyThemeWithTransition(
      next,
      "user",
      () => {
        saveExplicitUserTheme(next, targetScope);
      },
      () => {
        setEffectiveScope(targetScope);
        setTheme(next);
        setHasExplicitPref(true);
        setUsesSystem(false);
      },
    );
  };

  const reset = () => {
    const targetScope = scope ?? detectThemeScope();
    const policyOverride =
      policyThemeDefault !== undefined && policyAllowSwitch !== undefined
        ? {
            theme_default: policyThemeDefault,
            allow_user_theme_switch: policyAllowSwitch,
          }
        : undefined;
    clearExplicitUserTheme(targetScope);
    const nextState = readResolvedThemeState(targetScope, policyOverride);
    applyThemeWithTransition(
      nextState.effectiveTheme,
      "reset",
      () => {
        // 已清除新旧显式偏好，绝不把自动解析值回写为手选值
      },
      () => {
        setEffectiveScope(targetScope);
        setTheme(nextState.effectiveTheme);
        setHasExplicitPref(false);
        setUsesSystem(nextState.usesSystem);
        setLocked(nextState.locked);
      },
    );
    onReset?.();
  };

  const isDark = mounted && theme === "dark";
  const label = isDark ? "切换为亮色主题" : "切换为暗色主题";
  const resetLabel = effectiveScope === "admin" ? "恢复跟随系统" : "恢复站点默认";

  const buttonNode = (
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

  if (!mounted || !showReset || !hasExplicitPref) {
    return buttonNode;
  }

  return (
    <span className="lk-theme-control">
      {buttonNode}
      <button
        type="button"
        className="lk-theme-reset-btn"
        onClick={reset}
        aria-label={resetLabel}
        title={resetLabel}
      >
        <span className="lk-theme-reset-label-full">{resetLabel}</span>
        <span className="lk-theme-reset-label-short">重置</span>
      </button>
    </span>
  );
}
