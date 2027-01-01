import { useEffect, useState, type FormEvent } from "react";
import { useNavigate } from "@tanstack/react-router";
import {
  Alert,
  Button,
  Field,
  Icon,
  PasswordInput,
  TextInput,
  X,
} from "@linketic/ui";
import { formatApiError } from "../lib/api";
import { stepUpAuth } from "../lib/apiM2";
import { useAuth } from "../lib/auth";

export interface StepUpDialogProps {
  open: boolean;
  onClose: () => void;
  onSuccess: () => void;
  reason?: string;
}

const DEFAULT_STEP_UP_REASON =
  "为保障您的账号与资产安全，继续前请先确认本人身份；通过后 10 分钟内无需重复核验。";

/**
 * 敏感操作遇 403 step_up_required 时原地唤起安全身份核验对话框（10 分钟核验窗口），
 * 根据当前账号已启用的密码与两步验证能力自适应呈现 4 种核验场景。
 */
export function StepUpDialog({ open, onClose, onSuccess, reason }: StepUpDialogProps) {
  const { user, logout } = useAuth();
  const navigate = useNavigate();

  const advertisedMethods = Array.isArray(user?.step_up_methods) ? user.step_up_methods : null;
  const hasPassword = advertisedMethods
    ? advertisedMethods.includes("password")
    : Boolean(user?.methods?.includes("password"));
  const hasMfa = advertisedMethods
    ? advertisedMethods.includes("totp")
    : Boolean(user?.mfa);
  const supportsSocialReauth = Boolean(
    advertisedMethods?.includes("social") ||
      (!hasPassword && !hasMfa && (user?.methods ?? []).some((m) => m === "google" || m === "github")),
  );
  const canChooseBoth = hasPassword && hasMfa;
  const needsSetup = !hasPassword && !hasMfa;

  const [method, setMethod] = useState<"password" | "totp">(hasMfa ? "totp" : "password");
  const [proof, setProof] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 每次打开弹窗时按最新账号安全能力重置默认核验方式与输入状态
  useEffect(() => {
    if (!open) return;
    setMethod(hasMfa ? "totp" : "password");
    setProof("");
    setError(null);
    setPending(false);
  }, [open, hasPassword, hasMfa]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !pending) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, pending, onClose]);

  if (!open) return null;

  const activeMethod: "password" | "totp" = canChooseBoth
    ? method
    : hasMfa
      ? "totp"
      : "password";

  const goToSecurityMfa = () => {
    onClose();
    void navigate({ to: "/account/security", hash: "mfa" });
  };

  const handleReauthLogin = async () => {
    setPending(true);
    try {
      const next =
        typeof window !== "undefined"
          ? `${window.location.pathname}${window.location.search}`
          : "/";
      await logout();
      onClose();
      await navigate({ to: "/login", search: { next } });
    } finally {
      setPending(false);
    }
  };

  const handleSelectMethod = (nextMethod: "password" | "totp") => {
    if (nextMethod === activeMethod || pending) return;
    setMethod(nextMethod);
    setProof("");
    setError(null);
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (needsSetup) return;

    const cleanedProof = activeMethod === "totp" ? proof.replace(/\s+/g, "") : proof;
    if (!cleanedProof.trim()) {
      setError(activeMethod === "password" ? "请输入当前登录密码。" : "请输入 6 位动态口令。");
      return;
    }
    if (activeMethod === "totp" && !/^\d{6}$/.test(cleanedProof)) {
      setError("请输入验证器应用显示的 6 位数字动态口令。");
      return;
    }

    setPending(true);
    setError(null);
    try {
      await stepUpAuth(activeMethod, cleanedProof);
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
              安全身份核验
            </h2>
            <p className="mt-1 text-sm leading-relaxed text-[var(--muted)]">
              {reason ?? DEFAULT_STEP_UP_REASON}
            </p>
          </div>
          <button
            type="button"
            className="lk-icon-btn"
            onClick={onClose}
            disabled={pending}
            aria-label="关闭安全身份核验弹窗"
          >
            <X size={20} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </div>

        {needsSetup ? (
          <div className="mt-5 space-y-4">
            <Alert tone="info" title={supportsSocialReauth ? "请重新验证登录或完善核验方式" : "尚未配置可用的核验方式"}>
              {supportsSocialReauth
                ? "您当前通过第三方账号登录，尚未设置登录密码或两步验证（TOTP）。刚完成第三方登录时系统会自动授予 10 分钟安全核验窗口；若窗口已过期，可点击下方「重新验证登录」刷新会话，或前往「账号与安全」开启两步验证 / 设置登录密码以长期支持原地核验。"
                : "您当前通过第三方账号登录，尚未设置登录密码或两步验证（TOTP）。请先前往「账号与安全」开启两步验证或设置登录密码，完成后即可继续操作。"}
            </Alert>
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="ghost" onClick={onClose} disabled={pending}>
                取消
              </Button>
              {supportsSocialReauth ? (
                <Button
                  variant="secondary"
                  pending={pending}
                  loadingLabel="正在跳转…"
                  onClick={() => void handleReauthLogin()}
                >
                  重新验证登录
                </Button>
              ) : null}
              <Button variant="primary" onClick={goToSecurityMfa} disabled={pending}>
                前往账号与安全
              </Button>
            </div>
          </div>
        ) : (
          <form className="mt-5 space-y-4" onSubmit={handleSubmit} noValidate>
            {error ? <Alert tone="danger">{error}</Alert> : null}

            {canChooseBoth ? (
              <div
                role="tablist"
                aria-label="核验方式"
                className="dash-stepup-tabs"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeMethod === "totp"}
                  data-active={activeMethod === "totp" ? "true" : undefined}
                  className="dash-stepup-tab"
                  disabled={pending}
                  onClick={() => handleSelectMethod("totp")}
                >
                  动态口令（推荐）
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeMethod === "password"}
                  data-active={activeMethod === "password" ? "true" : undefined}
                  className="dash-stepup-tab"
                  disabled={pending}
                  onClick={() => handleSelectMethod("password")}
                >
                  登录密码
                </button>
              </div>
            ) : null}

            {activeMethod === "totp" ? (
              <Field
                label="6 位动态口令"
                required
                autocomplete="one-time-code"
                help="打开身份验证器应用，输入当前的 6 位动态数字。"
              >
                {(props) => (
                  <TextInput
                    {...props}
                    type="text"
                    inputMode="numeric"
                    maxLength={6}
                    autoFocus
                    className="lk-mono tracking-[0.2em]"
                    value={proof}
                    onChange={(e) => {
                      const next = e.target.value.replace(/\D/g, "").slice(0, 6);
                      setProof(next);
                      if (error) setError(null);
                    }}
                    placeholder="000000"
                  />
                )}
              </Field>
            ) : (
              <Field
                label="登录密码"
                required
                autocomplete="current-password"
              >
                {(props) => (
                  <PasswordInput
                    {...props}
                    autoFocus
                    value={proof}
                    onChange={(e) => {
                      setProof(e.target.value);
                      if (error) setError(null);
                    }}
                    placeholder="请输入当前登录密码"
                  />
                )}
              </Field>
            )}

            {hasPassword && !hasMfa ? (
              <div className="dash-stepup-tip">
                <Icon
                  name="security"
                  size={15}
                  className="mt-0.5 shrink-0 text-[var(--muted)]"
                />
                <span className="min-w-0 flex-1">
                  开启两步验证（TOTP）后可用 6 位动态口令快速核验。
                </span>
                <button
                  type="button"
                  className="shrink-0 font-medium text-[var(--brand)] hover:underline"
                  onClick={goToSecurityMfa}
                >
                  前往设置
                </button>
              </div>
            ) : null}

            <div className="flex justify-end gap-2 pt-1">
              <Button variant="secondary" onClick={onClose} disabled={pending}>
                取消
              </Button>
              <Button type="submit" variant="primary" pending={pending} loadingLabel="核验中…">
                确认并继续
              </Button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
