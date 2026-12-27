import { useEffect, useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ShieldAlert, TriangleAlert } from "lucide-react";
import { Button } from "./Button";
import { cn } from "../utils/cn";

export interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  /** 受影响的资源名称（例如短链别名、域名、成员邮箱） */
  targetName?: string;
  description: ReactNode;
  /** 明确说明影响范围与是否可撤销 */
  impact?: ReactNode;
  /** 是否可撤销（会在说明区显式标注） */
  reversible?: boolean;
  /** 可选自定义可撤销说明文案（避免注销等场景误用「回收站恢复」） */
  reversibleNote?: string;
  tone?: "default" | "warn" | "danger";
  confirmLabel?: string;
  cancelLabel?: string;
  loadingLabel?: string;
  pending?: boolean;
  onConfirm: () => void | Promise<void>;
  className?: string;
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

let scrollLockCount = 0;

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  targetName,
  description,
  impact,
  reversible,
  reversibleNote,
  tone = "default",
  confirmLabel = "确认操作",
  cancelLabel = "取消",
  loadingLabel = "处理中…",
  pending = false,
  onConfirm,
  className,
}: ConfirmDialogProps) {
  const titleId = useId();
  const descId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  // 独立引用计数锁定 body 滚动，避免多弹窗嵌套或路由切换导致 body 永久锁死
  useEffect(() => {
    if (!open || typeof document === "undefined") return;
    scrollLockCount += 1;
    document.body.style.overflow = "hidden";
    return () => {
      scrollLockCount = Math.max(0, scrollLockCount - 1);
      if (scrollLockCount === 0) {
        document.body.style.overflow = "";
      }
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;

    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    // 默认焦点严格落在「取消」按钮，降低误操作风险（docs/04-design.md）
    const raf = requestAnimationFrame(() => {
      cancelBtnRef.current?.focus();
    });

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (!pending) {
          event.preventDefault();
          onOpenChange(false);
        }
        return;
      }

      if (event.key === "Tab" && dialogRef.current) {
        const nodes = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        ).filter((el) => el.offsetParent !== null);
        if (nodes.length === 0) return;
        const first = nodes[0];
        const last = nodes[nodes.length - 1];
        if (!first || !last) return;

        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener("keydown", handleKeyDown);
      previousFocusRef.current?.focus?.();
    };
  }, [open, onOpenChange, pending]);

  if (!open || typeof document === "undefined") return null;

  const confirmVariant = tone === "danger" ? "danger" : "primary";

  return createPortal(
    <div
      className="lk-dialog-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !pending) {
          onOpenChange(false);
        }
      }}
    >
      <div
        ref={dialogRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        className={cn("lk-dialog", className)}
      >
        <div className="lk-dialog-header">
          {tone !== "default" ? (
            <span className="lk-dialog-icon" data-tone={tone} aria-hidden="true">
              {tone === "danger" ? (
                <ShieldAlert size={20} strokeWidth={1.8} />
              ) : (
                <TriangleAlert size={20} strokeWidth={1.8} />
              )}
            </span>
          ) : null}
          <div style={{ minWidth: 0, flex: "1 1 auto" }}>
            <h2 id={titleId} className="lk-dialog-title">
              {title}
            </h2>
            {targetName ? (
              <span className="lk-dialog-target" title={targetName}>
                {targetName}
              </span>
            ) : null}
          </div>
        </div>

        <p id={descId} className="lk-dialog-desc">
          {description}
        </p>

        {impact || reversible !== undefined ? (
          <div className="lk-dialog-impact">
            {impact ? <div>{impact}</div> : null}
            {reversible !== undefined ? (
              <div style={{ marginTop: impact ? 6 : 0, color: "var(--muted)" }}>
                {reversible
                  ? reversibleNote ?? "此操作可撤销，后续可在回收站或历史记录中恢复。"
                  : "此操作不可撤销，请确认目标与影响范围后再继续。"}
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="lk-dialog-actions">
          <button
            ref={cancelBtnRef}
            type="button"
            disabled={pending}
            className="lk-btn lk-btn-secondary"
            onClick={() => onOpenChange(false)}
          >
            {cancelLabel}
          </button>
          <Button
            variant={confirmVariant}
            pending={pending}
            loadingLabel={loadingLabel}
            onClick={() => {
              void onConfirm();
            }}
          >
            {confirmLabel}
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
