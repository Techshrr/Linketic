import { useCallback, useEffect, useRef, useState } from "react";
import { CheckCircle2, Info, ShieldAlert, TriangleAlert, X } from "lucide-react";
import { cn } from "../utils/cn";
import type { AlertTone } from "./Alert";

export type ToastTone = AlertTone;

export interface FeedbackMessage {
  tone: ToastTone;
  text: string;
  title?: string;
}

export interface ToastItem {
  id: string;
  tone: ToastTone;
  title?: string;
  message: string;
  duration: number;
  createdAt: number;
  closing?: boolean;
}

export interface ToastShowInput {
  tone?: ToastTone;
  title?: string;
  message: string;
  duration?: number;
}

const MAX_VISIBLE_TOASTS = 4;
const DEDUPE_WINDOW_MS = 600;
const EXIT_ANIMATION_MS = 160;

type Listener = (items: ToastItem[]) => void;

let seq = 0;
let toasts: ToastItem[] = [];
const listeners = new Set<Listener>();
const closeTimers = new Map<string, number>();

function notify() {
  const snapshot = toasts;
  for (const listener of listeners) {
    listener(snapshot);
  }
}

function defaultDuration(tone: ToastTone): number {
  return tone === "warn" || tone === "danger" ? 6500 : 4000;
}

function removeToastImmediately(id: string) {
  const timer = closeTimers.get(id);
  if (timer !== undefined) {
    if (typeof window !== "undefined") {
      window.clearTimeout(timer);
    }
    closeTimers.delete(id);
  }
  const next = toasts.filter((item) => item.id !== id);
  if (next.length !== toasts.length) {
    toasts = next;
    notify();
  }
}

function dismissToast(id: string) {
  const target = toasts.find((item) => item.id === id);
  if (!target || target.closing) return;

  toasts = toasts.map((item) => (item.id === id ? { ...item, closing: true } : item));
  notify();

  if (typeof window === "undefined") {
    removeToastImmediately(id);
    return;
  }

  const timer = window.setTimeout(() => {
    removeToastImmediately(id);
  }, EXIT_ANIMATION_MS);
  closeTimers.set(id, timer);
}

function showToast(input: ToastShowInput): string {
  const message = input.message.trim();
  if (!message) return "";
  const tone: ToastTone = input.tone ?? "info";
  const now = Date.now();

  // 600ms 内相同语气与正文自动去重，防止双击连点刷屏
  const dup = toasts.find(
    (item) =>
      !item.closing &&
      item.tone === tone &&
      item.message === message &&
      (item.title ?? "") === (input.title ?? "") &&
      now - item.createdAt < DEDUPE_WINDOW_MS,
  );
  if (dup) return dup.id;

  const id = `lk-toast-${++seq}-${now}`;
  const item: ToastItem = {
    id,
    tone,
    title: input.title,
    message,
    duration: input.duration ?? defaultDuration(tone),
    createdAt: now,
  };

  let next = [...toasts, item];
  // 超出最大可见数量时挤掉最早且尚未离场的提示
  const activeCount = next.filter((t) => !t.closing).length;
  if (activeCount > MAX_VISIBLE_TOASTS) {
    let overflow = activeCount - MAX_VISIBLE_TOASTS;
    next = next.filter((t) => {
      if (overflow > 0 && !t.closing && t.id !== id) {
        overflow -= 1;
        const timer = closeTimers.get(t.id);
        if (timer !== undefined && typeof window !== "undefined") {
          window.clearTimeout(timer);
          closeTimers.delete(t.id);
        }
        return false;
      }
      return true;
    });
  }

  toasts = next;
  notify();
  return id;
}

export const toast = {
  show: showToast,
  ok(message: string, title?: string, duration?: number) {
    return showToast({ tone: "ok", message, title, duration });
  },
  warn(message: string, title?: string, duration?: number) {
    return showToast({ tone: "warn", message, title, duration });
  },
  danger(message: string, title?: string, duration?: number) {
    return showToast({ tone: "danger", message, title, duration });
  },
  info(message: string, title?: string, duration?: number) {
    return showToast({ tone: "info", message, title, duration });
  },
  dismiss: dismissToast,
};

function renderToastIcon(tone: ToastTone) {
  switch (tone) {
    case "ok":
      return <CheckCircle2 size={16} strokeWidth={2} className="lk-toast-icon" aria-hidden="true" />;
    case "warn":
      return <TriangleAlert size={16} strokeWidth={2} className="lk-toast-icon" aria-hidden="true" />;
    case "danger":
      return <ShieldAlert size={16} strokeWidth={2} className="lk-toast-icon" aria-hidden="true" />;
    case "info":
    default:
      return <Info size={16} strokeWidth={2} className="lk-toast-icon" aria-hidden="true" />;
  }
}

function ToastCard({ item }: { item: ToastItem }) {
  const [entered, setEntered] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [hidden, setHidden] = useState(
    () => typeof document !== "undefined" && document.visibilityState === "hidden",
  );
  const remainingRef = useRef<number>(item.duration);
  const startedAtRef = useRef<number>(0);

  // 首帧后再切换为已入场态，确保 transition 从 translateY(-8px) scale(0.97) 平滑进入
  useEffect(() => {
    const raf = window.requestAnimationFrame(() => setEntered(true));
    return () => window.cancelAnimationFrame(raf);
  }, []);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisChange = () => setHidden(document.visibilityState === "hidden");
    document.addEventListener("visibilitychange", onVisChange);
    return () => document.removeEventListener("visibilitychange", onVisChange);
  }, []);

  // 悬停或切走标签页时暂停倒计时，恢复时继续剩余时间
  useEffect(() => {
    if (item.closing || item.duration <= 0 || hovered || hidden) return;
    startedAtRef.current = Date.now();
    const wait = Math.max(0, remainingRef.current);
    const timer = window.setTimeout(() => {
      dismissToast(item.id);
    }, wait);
    return () => {
      window.clearTimeout(timer);
      const elapsed = Date.now() - startedAtRef.current;
      remainingRef.current = Math.max(0, remainingRef.current - elapsed);
    };
  }, [item.id, item.closing, item.duration, hovered, hidden]);

  const isAssertive = item.tone === "danger" || item.tone === "warn";

  return (
    <div
      className={cn("lk-toast", `lk-toast-${item.tone}`)}
      data-entered={entered ? "true" : "false"}
      data-closing={item.closing ? "true" : "false"}
      role={isAssertive ? "alert" : "status"}
      aria-live={isAssertive ? "assertive" : "polite"}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      {renderToastIcon(item.tone)}
      <div className="lk-toast-body">
        {item.title ? <p className="lk-toast-title">{item.title}</p> : null}
        <p className="lk-toast-message">{item.message}</p>
      </div>
      <button
        type="button"
        className="lk-toast-close"
        aria-label="关闭提示"
        onClick={() => dismissToast(item.id)}
      >
        <X size={15} strokeWidth={1.9} aria-hidden="true" />
      </button>
    </div>
  );
}

/**
 * 全局轻量悬浮通知容器：挂载于应用根节点即可接收 toast.* 与 useFeedback 的提示。
 */
export function Toaster() {
  const [items, setItems] = useState<ToastItem[]>(() => toasts);

  useEffect(() => {
    listeners.add(setItems);
    setItems(toasts);
    return () => {
      listeners.delete(setItems);
    };
  }, []);

  if (items.length === 0) return null;

  return (
    <div className="lk-toaster" aria-label="系统操作提示">
      {items.map((item) => (
        <ToastCard key={item.id} item={item} />
      ))}
    </div>
  );
}

export type FeedbackSetter<T extends FeedbackMessage> = (
  value: T | null | ((prev: T | null) => T | null),
  options?: { silent?: boolean; inline?: boolean },
) => void;

/**
 * 统一的操作反馈状态 Hook：
 * - 瞬时成功/信息提示默认仅向全局右上角 Toaster 推送，避免顶部 Alert 与 Toast 重复播报及布局跳动。
 * - 警告/错误默认同时保留内联 Alert，便于用户持续核对与修复。
 * - 传入 null 仅清空内联状态，不弹出 Toast。
 * - 可通过 `{ silent: true }` 禁止弹 Toast，或 `{ inline: true/false }` 显式控制是否写入内联 Alert。
 */
export function useFeedback<T extends FeedbackMessage = FeedbackMessage>(
  initial: T | null = null,
): readonly [T | null, FeedbackSetter<T>] {
  const [feedback, setFeedbackState] = useState<T | null>(initial);

  const setFeedback = useCallback<FeedbackSetter<T>>((value, options) => {
    const resolveInline = (next: T | null): T | null => {
      if (!next) return null;
      if (options?.inline !== undefined) return options.inline ? next : null;
      return next.tone === "ok" || next.tone === "info" ? null : next;
    };

    if (typeof value === "function") {
      setFeedbackState((prev) => {
        const next = value(prev);
        if (next && !options?.silent && next.text.trim()) {
          showToast({ tone: next.tone, title: next.title, message: next.text });
        }
        return resolveInline(next);
      });
      return;
    }
    setFeedbackState(resolveInline(value));
    if (value && !options?.silent && value.text.trim()) {
      showToast({ tone: value.tone, title: value.title, message: value.text });
    }
  }, []);

  return [feedback, setFeedback] as const;
}
