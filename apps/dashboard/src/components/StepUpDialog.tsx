import { useState, type FormEvent } from "react";
import { Alert, Button, Field, Select, TextInput, X } from "@linketic/ui";
import { formatApiError } from "../lib/api";
import { stepUpAuth } from "../lib/apiM2";

export interface StepUpDialogProps {
  open: boolean;
  onClose: () => void;
  onSuccess: () => void;
  reason?: string;
}

/**
 * 敏感操作遇 403 step_up_required 时原地唤起再验证对话框（10 分钟提权窗口）。
 */
export function StepUpDialog({ open, onClose, onSuccess, reason }: StepUpDialogProps) {
  const [method, setMethod] = useState<"password" | "totp">("password");
  const [proof, setProof] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open) return null;

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!proof.trim()) {
      setError(method === "password" ? "请输入当前登录密码。" : "请输入 6 位动态口令。");
      return;
    }
    setPending(true);
    setError(null);
    try {
      await stepUpAuth(method, proof);
      setProof("");
      onSuccess();
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="lk-dialog-backdrop" role="presentation">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="step-up-title"
        className="lk-dialog"
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 id="step-up-title" className="lk-dialog-title">
              需要近期身份再验证
            </h2>
            <p className="mt-1 text-sm text-[var(--muted)]">
              {reason ?? "此操作属于敏感安全变更，请先验证身份以开启 10 分钟操作窗口。"}
            </p>
          </div>
          <button
            type="button"
            className="lk-icon-btn"
            onClick={onClose}
            aria-label="关闭再验证弹窗"
          >
            <X size={20} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </div>

        <form className="mt-4 space-y-4" onSubmit={handleSubmit} noValidate>
          {error ? <Alert tone="danger">{error}</Alert> : null}

          <Field label="验证方式">
            {(props) => (
              <Select
                {...props}
                value={method}
                onChange={(e) => {
                  setMethod(e.target.value as "password" | "totp");
                  setProof("");
                }}
              >
                <option value="password">当前账号密码</option>
                <option value="totp">TOTP 动态口令（已开通 MFA 时）</option>
              </Select>
            )}
          </Field>

          <Field
            label={method === "password" ? "登录密码" : "动态口令 / 恢复码"}
            required
            autocomplete={method === "password" ? "current-password" : "one-time-code"}
          >
            {(props) => (
              <TextInput
                {...props}
                type={method === "password" ? "password" : "text"}
                value={proof}
                onChange={(e) => setProof(e.target.value)}
                placeholder={method === "password" ? "请输入当前密码" : "请输入 6 位验证码"}
              />
            )}
          </Field>

          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={onClose} disabled={pending}>
              取消
            </Button>
            <Button type="submit" variant="primary" pending={pending} loadingLabel="验证中…">
              验证并继续
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
