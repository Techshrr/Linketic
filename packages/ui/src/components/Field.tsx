import {
  useId,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from "react";
import { AlertCircle } from "lucide-react";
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
    <div className={cn("lk-field", className)}>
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

export type TextAreaProps = TextareaHTMLAttributes<HTMLTextAreaElement>;

export function TextArea({ className, ...rest }: TextAreaProps) {
  return <textarea className={cn("lk-textarea", className)} {...rest} />;
}

export type SelectProps = SelectHTMLAttributes<HTMLSelectElement>;

export function Select({ className, children, ...rest }: SelectProps) {
  return (
    <select className={cn("lk-select", className)} {...rest}>
      {children}
    </select>
  );
}
