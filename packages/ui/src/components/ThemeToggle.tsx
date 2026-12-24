import { useEffect, useState } from "react";
import { Moon, Sun } from "lucide-react";
import { cn } from "../utils/cn";

export type ThemeMode = "light" | "dark";

const STORAGE_KEY = "linketic-theme";

function readInitialTheme(): ThemeMode {
  if (typeof document !== "undefined") {
    const attr = document.documentElement.getAttribute("data-theme");
    if (attr === "dark" || attr === "light") return attr;
  }
  if (typeof window !== "undefined") {
    try {
      const saved = window.localStorage.getItem(STORAGE_KEY);
      if (saved === "dark" || saved === "light") return saved;
    } catch {
      // 忽略禁用存储的浏览器环境
    }
    if (window.matchMedia?.("(prefers-color-scheme: dark)").matches) {
      return "dark";
    }
  }
  return "light";
}

export interface ThemeToggleProps {
  className?: string;
}

export function ThemeToggle({ className }: ThemeToggleProps) {
  const [theme, setTheme] = useState<ThemeMode>("light");
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setTheme(readInitialTheme());
    setMounted(true);
  }, []);

  const toggle = () => {
    const next: ThemeMode = theme === "dark" ? "light" : "dark";
    setTheme(next);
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
  };

  const label = theme === "dark" ? "切换为亮色主题" : "切换为暗色主题";

  return (
    <button
      type="button"
      className={cn("lk-icon-btn", className)}
      onClick={toggle}
      aria-label={label}
      title={label}
      aria-pressed={mounted ? theme === "dark" : undefined}
    >
      {mounted && theme === "dark" ? (
        <Sun size={18} strokeWidth={1.8} aria-hidden="true" />
      ) : (
        <Moon size={18} strokeWidth={1.8} aria-hidden="true" />
      )}
    </button>
  );
}
