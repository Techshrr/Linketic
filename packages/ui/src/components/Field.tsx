import {
  Children,
  Fragment,
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type InputHTMLAttributes,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from "react";
import { createPortal } from "react-dom";
import { AlertCircle, Check, ChevronDown, Eye, EyeOff } from "lucide-react";
import { cn } from "../utils/cn";

export interface FieldControlProps {
  id: string;
  required?: boolean;
  autoComplete?: string;
  "aria-invalid"?: true;
  "aria-describedby"?: string;
  "aria-required"?: true;
}

export interface FieldProps {
  /** 表单标签（必填，确保语义关联） */
  label: string;
  /** 辅助说明文本 */
  help?: ReactNode;
  /** 校验错误文本（显示时优先通过 aria-describedby 关联，并设置 aria-invalid） */
  error?: string;
  required?: boolean;
  /** 可选标记：为 true 时在标签右侧展示柔和「选填」提示 */
  optional?: boolean;
  /** 浏览器自动填充提示（会通过 render prop 透传到控件） */
  autocomplete?: string;
  htmlFor?: string;
  className?: string;
  /** 既支持 render prop 注入无障碍属性，也支持直接传入子节点 */
  children: ReactNode | ((controlProps: FieldControlProps) => ReactNode);
}

export function Field({
  label,
  help,
  error,
  required = false,
  optional = false,
  autocomplete,
  htmlFor,
  className,
  children,
}: FieldProps) {
  const autoId = useId();
  const id = htmlFor ?? autoId;
  const helpId = help ? `${id}-help` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [errorId, helpId].filter(Boolean).join(" ") || undefined;

  const controlProps: FieldControlProps = {
    id,
    required: required || undefined,
    autoComplete: autocomplete,
    "aria-invalid": error ? true : undefined,
    "aria-required": required ? true : undefined,
    "aria-describedby": describedBy,
  };

  return (
    <div className={cn("lk-field", error && "lk-field-invalid", className)}>
      <div className="lk-field-label-row">
        <label className="lk-field-label" htmlFor={id}>
          <span>{label}</span>
          {required ? (
            <>
              <span className="lk-field-required" aria-hidden="true">
                *
              </span>
              <span className="lk-sr-only">（必填）</span>
            </>
          ) : null}
        </label>
        {optional && !required ? <span className="lk-field-optional">选填</span> : null}
      </div>

      {typeof children === "function" ? children(controlProps) : children}

      {help ? (
        <p id={helpId} className="lk-field-help">
          {help}
        </p>
      ) : null}

      {error ? (
        <p id={errorId} className="lk-field-error" role="alert">
          <AlertCircle size={15} strokeWidth={1.8} className="lk-icon" aria-hidden="true" />
          <span>{error}</span>
        </p>
      ) : null}
    </div>
  );
}

export type TextInputProps = InputHTMLAttributes<HTMLInputElement>;

export function TextInput({ className, type = "text", ...rest }: TextInputProps) {
  return <input type={type} className={cn("lk-input", className)} {...rest} />;
}

export type PasswordInputProps = Omit<InputHTMLAttributes<HTMLInputElement>, "type">;

/** 高质感密码输入框（初始严格 type="password"，内置 Eye / EyeOff 显隐切换按钮） */
export function PasswordInput({ className, disabled, ...rest }: PasswordInputProps) {
  const [visible, setVisible] = useState(false);

  return (
    <div className={cn("lk-password-wrap", disabled && "is-disabled")}>
      <input
        {...rest}
        type={visible ? "text" : "password"}
        disabled={disabled}
        className={cn("lk-input lk-password-input", className)}
      />
      <button
        type="button"
        className="lk-password-toggle"
        disabled={disabled}
        aria-label={visible ? "隐藏密码" : "显示密码"}
        title={visible ? "隐藏密码" : "显示密码"}
        aria-pressed={visible}
        onClick={() => setVisible((prev) => !prev)}
      >
        {visible ? (
          <EyeOff size={17} strokeWidth={1.8} aria-hidden="true" />
        ) : (
          <Eye size={17} strokeWidth={1.8} aria-hidden="true" />
        )}
      </button>
    </div>
  );
}

export type TextAreaProps = TextareaHTMLAttributes<HTMLTextAreaElement>;

export function TextArea({ className, ...rest }: TextAreaProps) {
  return <textarea className={cn("lk-textarea", className)} {...rest} />;
}

/* -------- Select（定制无障碍下拉框，100% 向下兼容 <option>/<optgroup>） -------- */
interface ParsedOption {
  kind: "option";
  key: string;
  value: string;
  label: ReactNode;
  text: string;
  disabled: boolean;
  group?: string;
}

interface OptionGroupHeader {
  kind: "group";
  key: string;
  label: string;
}

type ParsedEntry = ParsedOption | OptionGroupHeader;

function extractNodeText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractNodeText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractNodeText(node.props.children);
  }
  return "";
}

function parseSelectChildren(children: ReactNode): {
  entries: ParsedEntry[];
  options: ParsedOption[];
} {
  const entries: ParsedEntry[] = [];
  const options: ParsedOption[] = [];
  let seq = 0;

  const visit = (nodes: ReactNode, groupLabel?: string) => {
    Children.forEach(nodes, (child) => {
      if (!isValidElement(child)) return;
      if (child.type === Fragment) {
        const frag = child as ReactElement<{ children?: ReactNode }>;
        visit(frag.props.children, groupLabel);
        return;
      }
      if (child.type === "optgroup") {
        const el = child as ReactElement<{
          label?: string;
          disabled?: boolean;
          children?: ReactNode;
        }>;
        const gLabel = el.props.label ?? "";
        entries.push({ kind: "group", key: `g-${seq++}`, label: gLabel });
        visit(el.props.children, gLabel);
        return;
      }
      if (child.type === "option") {
        const el = child as ReactElement<{
          value?: string | number | readonly string[];
          disabled?: boolean;
          children?: ReactNode;
        }>;
        const rawText = extractNodeText(el.props.children);
        const val =
          el.props.value !== undefined
            ? Array.isArray(el.props.value)
              ? el.props.value.join(",")
              : String(el.props.value)
            : rawText;
        const opt: ParsedOption = {
          kind: "option",
          key: `o-${seq++}-${val}`,
          value: val,
          label: el.props.children ?? val,
          text: rawText || val,
          disabled: Boolean(el.props.disabled),
          group: groupLabel,
        };
        entries.push(opt);
        options.push(opt);
      }
    });
  };

  visit(children);
  return { entries, options };
}

export type SelectProps = SelectHTMLAttributes<HTMLSelectElement> & {
  /** 紧凑 36px 规格，用于工具栏筛选区或表格行内与 sm 按钮齐平 */
  compact?: boolean;
};

export function Select({
  className,
  compact = false,
  children,
  value,
  defaultValue,
  onChange,
  disabled = false,
  id,
  name,
  required,
  style,
  title,
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledBy,
  "aria-describedby": ariaDescribedBy,
  "aria-invalid": ariaInvalid,
  "aria-required": ariaRequired,
  onBlur,
  onFocus,
}: SelectProps) {
  const autoId = useId();
  const listboxId = `${id ?? autoId}-listbox`;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const { entries, options } = useMemo(() => parseSelectChildren(children), [children]);

  const isControlled = value !== undefined;
  const initialValue = useMemo(() => {
    if (defaultValue !== undefined) return String(defaultValue);
    return options[0]?.value ?? "";
  }, [defaultValue, options]);

  const [internalValue, setInternalValue] = useState<string>(initialValue);
  const currentValue = isControlled ? String(value) : internalValue;

  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [placement, setPlacement] = useState<"bottom" | "top">("bottom");
  const [coords, setCoords] = useState<{
    left: number;
    top: number;
    width: number;
    maxHeight: number;
  }>({ left: 0, top: 0, width: 220, maxHeight: 280 });

  const selectedIndex = useMemo(
    () => options.findIndex((opt) => opt.value === currentValue),
    [options, currentValue],
  );
  const selectedOption = selectedIndex >= 0 ? options[selectedIndex] : options[0];

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger || typeof window === "undefined") return;
    const rect = trigger.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom - 12;
    const spaceAbove = rect.top - 12;
    const preferTop = spaceBelow < 180 && spaceAbove > spaceBelow;
    const maxHeight = Math.max(120, Math.min(280, preferTop ? spaceAbove : spaceBelow));
    const width = Math.max(rect.width, 140);
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    const top = preferTop ? Math.max(8, rect.top - 6) : rect.bottom + 6;
    setPlacement(preferTop ? "top" : "bottom");
    setCoords({ left, top, width, maxHeight });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target)) return;
      if (popoverRef.current?.contains(target)) return;
      setOpen(false);
    };
    const handleScrollOrResize = (event: Event) => {
      if (event.type === "scroll" && popoverRef.current?.contains(event.target as Node | null)) {
        return;
      }
      updatePosition();
    };
    document.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("resize", handleScrollOrResize);
    window.addEventListener("scroll", handleScrollOrResize, true);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("resize", handleScrollOrResize);
      window.removeEventListener("scroll", handleScrollOrResize, true);
    };
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open || activeIndex < 0) return;
    optionRefs.current[activeIndex]?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex]);

  const findNextEnabled = useCallback(
    (start: number, step: 1 | -1) => {
      if (options.length === 0) return -1;
      let idx = start;
      for (let i = 0; i < options.length; i += 1) {
        idx = (idx + step + options.length) % options.length;
        if (!options[idx]?.disabled) return idx;
      }
      return -1;
    },
    [options],
  );

  const openMenu = useCallback(() => {
    if (disabled || options.length === 0) return;
    const initialIdx =
      selectedIndex >= 0 && !options[selectedIndex]?.disabled
        ? selectedIndex
        : options.findIndex((o) => !o.disabled);
    setActiveIndex(initialIdx);
    setOpen(true);
  }, [disabled, options, selectedIndex]);

  const commitValue = useCallback(
    (nextVal: string) => {
      if (!isControlled) {
        setInternalValue(nextVal);
      }
      if (onChange) {
        const syntheticTarget = {
          value: nextVal,
          name: name ?? "",
          id: id ?? "",
        };
        const syntheticEvent = {
          target: syntheticTarget,
          currentTarget: syntheticTarget,
        } as unknown as ChangeEvent<HTMLSelectElement>;
        onChange(syntheticEvent);
      }
      setOpen(false);
      triggerRef.current?.focus();
    },
    [id, isControlled, name, onChange],
  );

  const handleTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    switch (event.key) {
      case "ArrowDown": {
        event.preventDefault();
        if (!open) {
          openMenu();
        } else {
          setActiveIndex((prev) => findNextEnabled(prev < 0 ? -1 : prev, 1));
        }
        break;
      }
      case "ArrowUp": {
        event.preventDefault();
        if (!open) {
          openMenu();
        } else {
          setActiveIndex((prev) => findNextEnabled(prev < 0 ? 0 : prev, -1));
        }
        break;
      }
      case "Home": {
        if (open) {
          event.preventDefault();
          const first = options.findIndex((o) => !o.disabled);
          if (first >= 0) setActiveIndex(first);
        }
        break;
      }
      case "End": {
        if (open) {
          event.preventDefault();
          for (let i = options.length - 1; i >= 0; i -= 1) {
            if (!options[i]?.disabled) {
              setActiveIndex(i);
              break;
            }
          }
        }
        break;
      }
      case "Enter":
      case " ": {
        event.preventDefault();
        if (!open) {
          openMenu();
        } else if (activeIndex >= 0 && options[activeIndex] && !options[activeIndex].disabled) {
          commitValue(options[activeIndex].value);
        }
        break;
      }
      case "Escape": {
        if (open) {
          event.preventDefault();
          event.stopPropagation();
          setOpen(false);
        }
        break;
      }
      case "Tab": {
        if (open) {
          setOpen(false);
        }
        break;
      }
      default:
        break;
    }
  };

  let optionCursor = -1;

  return (
    <div className="lk-select-wrap" style={style}>
      {name ? <input type="hidden" name={name} value={currentValue} disabled={disabled} /> : null}
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
        aria-invalid={ariaInvalid}
        aria-required={ariaRequired ?? (required || undefined)}
        disabled={disabled}
        title={title}
        data-open={open ? "true" : undefined}
        className={cn("lk-select-trigger", compact && "lk-select-sm", className)}
        onClick={() => {
          if (open) {
            setOpen(false);
          } else {
            openMenu();
          }
        }}
        onKeyDown={handleTriggerKeyDown}
        onBlur={() => {
          onBlur?.({} as unknown as React.FocusEvent<HTMLSelectElement>);
        }}
        onFocus={() => {
          onFocus?.({} as unknown as React.FocusEvent<HTMLSelectElement>);
        }}
      >
        <span className="lk-select-value">{selectedOption ? selectedOption.label : ""}</span>
        <ChevronDown
          size={16}
          strokeWidth={1.8}
          className="lk-select-chevron"
          aria-hidden="true"
        />
      </button>

      {open && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={popoverRef}
              id={listboxId}
              role="listbox"
              data-placement={placement}
              className="lk-select-popover"
              style={{
                left: `${coords.left}px`,
                top: `${coords.top}px`,
                width: `${coords.width}px`,
                maxHeight: `${coords.maxHeight}px`,
                transform: placement === "top" ? "translateY(-100%)" : undefined,
              }}
            >
              {entries.map((entry) => {
                if (entry.kind === "group") {
                  return (
                    <div key={entry.key} className="lk-select-group-label" role="presentation">
                      {entry.label}
                    </div>
                  );
                }
                optionCursor += 1;
                const idx = optionCursor;
                const isSelected = entry.value === currentValue;
                const isActive = idx === activeIndex;
                return (
                  <button
                    key={entry.key}
                    ref={(el) => {
                      optionRefs.current[idx] = el;
                    }}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    disabled={entry.disabled}
                    data-active={isActive ? "true" : undefined}
                    data-selected={isSelected ? "true" : undefined}
                    className="lk-select-option"
                    onMouseEnter={() => {
                      if (!entry.disabled) setActiveIndex(idx);
                    }}
                    onMouseDown={(event) => {
                      // 避免先触发失焦关闭再点击
                      event.preventDefault();
                    }}
                    onClick={() => {
                      if (!entry.disabled) commitValue(entry.value);
                    }}
                  >
                    <span className="lk-select-option-label">{entry.label}</span>
                    {isSelected ? (
                      <Check
                        size={15}
                        strokeWidth={2.2}
                        className="lk-select-check"
                        aria-hidden="true"
                      />
                    ) : null}
                  </button>
                );
              })}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
