import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import { Alert, Button } from "@linketic/ui";
import { AuthLayout } from "./AuthPages";
import { formatApiError } from "../lib/api";
import { unsubscribeByToken, type UnsubscribeResult } from "../lib/apiM2";

const CATEGORY_LABEL_MAP: Record<string, string> = {
  resource_moderation: "内容审核与处置通知",
  workspace_invite: "团队邀请与成员变更",
  ticket_updates: "工单动态与提醒",
  billing_reminders: "续费与配额提醒",
  product_updates: "产品更新与活动通知",
};

/**
 * 公开免登录退订确认页（/unsubscribe?token=...）。
 * 安全约束：严禁在页面挂载时自动提交退订请求，防止邮件安全网关/预抓取扫描器误触发退订。
 */
export function UnsubscribePage() {
  const [token] = useState(() => {
    if (typeof window === "undefined") return "";
    const params = new URLSearchParams(window.location.search);
    return (params.get("token") ?? "").trim();
  });

  useEffect(() => {
    if (typeof window === "undefined" || !token) return;
    if (window.location.search.includes("token=")) {
      const params = new URLSearchParams(window.location.search);
      params.delete("token");
      const qs = params.toString();
      window.history.replaceState(
        {},
        document.title,
        qs ? `${window.location.pathname}?${qs}` : window.location.pathname,
      );
    }
  }, [token]);

  const [pendingScope, setPendingScope] = useState<"category" | "all_optional" | null>(null);
  const [result, setResult] = useState<UnsubscribeResult | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleConfirm = async (scope: "category" | "all_optional") => {
    if (!token || pendingScope !== null) return;
    setPendingScope(scope);
    setErrorMsg(null);
    try {
      const res = await unsubscribeByToken(token, scope);
      setResult(res);
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setPendingScope(null);
    }
  };

  const categoryLabel = result?.category ? CATEGORY_LABEL_MAP[result.category] || result.category : "";

  return (
    <AuthLayout
      title="退订通知邮件"
      subtitle="您可以自主选择不再接收此类可选通知邮件，无需登录账号。"
      navAction="login"
      footer={
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <Link to="/login" className="font-medium text-[var(--accent-ink)] hover:underline">
            返回登录
          </Link>
          <Link to="/account/notifications" className="font-medium text-[var(--accent-ink)] hover:underline">
            前往通知偏好
          </Link>
        </div>
      }
    >
      {!token ? (
        <div className="space-y-4">
          <Alert tone="warn" title="缺少退订令牌">
            当前页面地址中未检测到有效的退订参数。请直接使用邮件页脚中的完整退订链接打开本页，或登录后前往「通知偏好」自行调整。
          </Alert>
          <div className="flex flex-wrap gap-2">
            <Link to="/account/notifications" className="lk-btn lk-btn-primary no-underline">
              前往通知偏好
            </Link>
            <Link to="/login" className="lk-btn lk-btn-secondary no-underline">
              返回登录
            </Link>
          </div>
        </div>
      ) : result ? (
        <div className="space-y-4">
          <Alert tone="ok" title={result.scope === "all_optional" ? "已退订全部非必要通知" : "退订已生效"}>
            <div className="space-y-1.5">
              <p>{result.message}</p>
              {result.scope !== "all_optional" && categoryLabel ? (
                <p className="text-xs text-[var(--muted)]">已关闭分类：{categoryLabel}</p>
              ) : null}
            </div>
          </Alert>
          <p className="text-xs leading-relaxed text-[var(--muted)]">
            账号安全、密码找回、登录验证、邮箱变更以及核心扣款与退款通知属于必要事务邮件，不受本次退订影响。如需重新开启提醒，可随时登录控制台在「通知偏好」中恢复。
          </p>
          <div className="flex flex-wrap gap-2">
            <Link to="/account/notifications" className="lk-btn lk-btn-primary no-underline">
              前往通知偏好
            </Link>
            <Link to="/login" className="lk-btn lk-btn-secondary no-underline">
              返回登录
            </Link>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {errorMsg ? (
            <Alert tone="danger" title="退订未完成">
              {errorMsg}
            </Alert>
          ) : null}

          <p className="text-sm leading-relaxed text-[var(--fg)]">
            为防止邮件安全扫描误操作，打开本页不会自动退订。请点击下方按钮确认您的选择。
          </p>

          <div className="flex flex-col gap-2.5">
            <Button
              variant="primary"
              fullWidth
              pending={pendingScope === "category"}
              loadingLabel="正在退订…"
              disabled={pendingScope !== null}
              onClick={() => void handleConfirm("category")}
            >
              确认退订此类通知
            </Button>
            <Button
              variant="secondary"
              fullWidth
              pending={pendingScope === "all_optional"}
              loadingLabel="正在处理…"
              disabled={pendingScope !== null}
              onClick={() => void handleConfirm("all_optional")}
            >
              退订全部非必要通知
            </Button>
          </div>

          <p className="border-t border-[var(--line)] pt-3.5 text-xs leading-relaxed text-[var(--muted)]">
            账号安全、密码找回、登录验证及核心扣款与退款等必要事务邮件不受本次退订影响。
          </p>
        </div>
      )}
    </AuthLayout>
  );
}
