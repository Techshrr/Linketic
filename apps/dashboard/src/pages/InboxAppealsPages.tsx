import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Alert,
  Button,
  EmptyState,
  Field,
  ListSkeleton,
  StatusBadge,
  TextArea,
  TextInput,
  toast,
  useFeedback,
} from "@linketic/ui";
import { DashboardShell, SupportSubtabs } from "../components/DashboardShell";
import { formatApiError } from "../lib/api";
import { listAppeals, listNotifications, markAllNotificationsRead, markNotificationRead, submitAppeal } from "../lib/apiM2";
import { useAuth } from "../lib/auth";
import { formatDateTime } from "../lib/resourceStatus";
import { formatAppealStateZh } from "../lib/meta";

const CATEGORY_ZH: Record<string, string> = {
  resource: "资源",
  workspace: "工作空间",
  account: "账号",
  domain: "域名",
  phishing: "钓鱼欺诈",
  malware: "恶意软件",
  copyright: "侵权内容",
  spam: "垃圾信息",
  privacy: "侵犯隐私",
  other: "其他",
};

export function InboxPage() {
  const { user } = useAuth();
  const [msg, setMsg] = useState<string | null>(null);
  const [markingAll, setMarkingAll] = useState(false);

  const noticesQuery = useQuery({
    queryKey: ["account", user?.id ?? "anon", "notifications"],
    queryFn: ({ signal }) => listNotifications(signal),
    enabled: Boolean(user),
  });

  if (!user) {
    return (
      <DashboardShell title="站内消息">
        <div className="dash-panel p-8">
          <EmptyState
            kind="forbidden"
            title="请先登录查看消息中心"
            action={
              <Link to="/login" className="lk-btn lk-btn-primary no-underline">
                前往登录
              </Link>
            }
          />
        </div>
      </DashboardShell>
    );
  }

  const items = noticesQuery.data ?? [];
  const unreadCount = items.filter((n) => !n.read_at).length;

  const handleMarkAllRead = async () => {
    if (unreadCount === 0) return;
    setMsg(null);
    setMarkingAll(true);
    try {
      const res = await markAllNotificationsRead();
      toast.ok(res.updated > 0 ? `已将 ${res.updated} 条消息标为已读` : "所有消息均为已读状态");
      await noticesQuery.refetch();
    } catch (err) {
      const detail = formatApiError(err);
      setMsg(detail);
      toast.danger(detail);
    } finally {
      setMarkingAll(false);
    }
  };

  return (
    <DashboardShell
      title="站内消息"
      subtitle={unreadCount > 0 ? `审核结果、成员变更与平台通知 · ${unreadCount} 条未读` : "审核结果、成员变更与平台通知"}
      actions={
        <div className="flex w-full flex-col gap-3">
          <SupportSubtabs unreadCount={unreadCount} />
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs text-[var(--muted)]">
              <StatusBadge
                tone={unreadCount > 0 ? "brand" : "neutral"}
                dot={false}
                label={unreadCount > 0 ? `${unreadCount} 条未读` : "全部已读"}
              />
            </div>
            <Button
              variant="secondary"
              size="sm"
              disabled={unreadCount === 0 || noticesQuery.isLoading}
              pending={markingAll}
              loadingLabel="处理中…"
              onClick={() => void handleMarkAllRead()}
            >
              全部标为已读
            </Button>
          </div>
        </div>
      }
    >
      <div className="space-y-4">
        {msg ? <Alert tone="danger">{msg}</Alert> : null}
        <div className="dash-panel overflow-hidden">
          {noticesQuery.isError ? (
            <div className="p-8">
              <EmptyState
                kind="error"
                title="加载站内消息失败"
                description={formatApiError(noticesQuery.error)}
                action={
                  <Button variant="secondary" onClick={() => void noticesQuery.refetch()}>
                    重试
                  </Button>
                }
              />
            </div>
          ) : noticesQuery.isLoading ? (
            <div className="p-5"><ListSkeleton rows={4} showAvatar={false} /></div>
          ) : items.length === 0 ? (
            <div className="p-8">
              <EmptyState kind="empty" title="暂无站内消息" description="系统通知与处置结果将展示在此处。" />
            </div>
          ) : (
            <ul className="divide-y divide-[var(--line)]">
              {items.map((n) => (
                <li key={n.id} className="flex flex-wrap items-start justify-between gap-3 p-5">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-[var(--fg)]">{n.title}</span>
                      <StatusBadge
                        tone={n.read_at ? "neutral" : "brand"}
                        dot={!n.read_at}
                        icon={n.read_at ? "ok" : "info"}
                        label={n.read_at ? "已读" : "未读"}
                      />
                    </div>
                    <p className="text-sm text-[var(--muted)]">{n.body}</p>
                    <p className="lk-tabular text-xs text-[var(--muted)]">{formatDateTime(n.created_at)}</p>
                  </div>
                  {!n.read_at ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() =>
                        void markNotificationRead(n.id)
                          .then(() => {
                            toast.ok("已标为已读");
                            return noticesQuery.refetch();
                          })
                          .catch((err) => {
                            const detail = formatApiError(err);
                            setMsg(detail);
                            toast.danger(detail);
                          })
                      }
                    >
                      标为已读
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </DashboardShell>
  );
}

export function AppealsPage() {
  const { user } = useAuth();
  const [actionId, setActionId] = useState("");
  const [detail, setDetail] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [msg, setMsg] = useFeedback<{ tone: "ok" | "danger"; text: string }>();

  const appealsQuery = useQuery({
    queryKey: ["account", user?.id ?? "anon", "appeals"],
    queryFn: ({ signal }) => listAppeals(signal),
    enabled: Boolean(user),
  });

  if (!user) {
    return (
      <DashboardShell title="申诉记录">
        <div className="dash-panel p-8">
          <EmptyState
            kind="forbidden"
            title="请先登录查看申诉记录"
            action={
              <Link to="/login" className="lk-btn lk-btn-primary no-underline">
                前往登录
              </Link>
            }
          />
        </div>
      </DashboardShell>
    );
  }

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!actionId.trim() || !detail.trim()) {
      setMsg({ tone: "danger", text: "请填写处置记录 ID 与申诉说明。" });
      return;
    }
    setSubmitting(true);
    setMsg(null);
    try {
      const res = await submitAppeal(actionId.trim(), detail.trim());
      setActionId("");
      setDetail("");
      await appealsQuery.refetch();
      setMsg({ tone: "ok", text: `申诉已提交（${formatAppealStateZh(res.state).label}），将由专人复核。` });
    } catch (err) {
      setMsg({ tone: "danger", text: formatApiError(err) });
    } finally {
      setSubmitting(false);
    }
  };

  const items = appealsQuery.data ?? [];

  return (
    <DashboardShell title="申诉记录" subtitle="对平台限制或误拦截提交复核申诉">
      <SupportSubtabs />
      <div className="space-y-6">
        {msg ? <Alert tone={msg.tone}>{msg.text}</Alert> : null}

        <section className="dash-panel space-y-4 p-6">
          <h2 className="text-base font-semibold text-[var(--fg)]">提交申诉</h2>
          <form className="max-w-3xl space-y-4" onSubmit={handleSubmit} noValidate>
            <Field label="处置记录编号" required help="可在站内处置通知或资源限制详情中找到">
              {(props) => (
                <TextInput
                  {...props}
                  placeholder="请粘贴通知中的处置记录编号"
                  value={actionId}
                  onChange={(e) => setActionId(e.target.value)}
                />
              )}
            </Field>
            <Field label="申诉说明" required help="请说明用途与整改情况">
              {(props) => (
                <TextArea
                  {...props}
                  rows={4}
                  placeholder="请填写客观事实与复核理由…"
                  value={detail}
                  onChange={(e) => setDetail(e.target.value)}
                />
              )}
            </Field>
            <Button type="submit" variant="primary" pending={submitting} loadingLabel="提交中…">
              提交复核申诉
            </Button>
          </form>
        </section>

        <section className="dash-panel overflow-hidden">
          <div className="border-b border-[var(--line)] px-5 py-3.5">
            <h2 className="text-base font-semibold text-[var(--fg)]">我的申诉</h2>
          </div>
          {appealsQuery.isError ? (
            <div className="p-8">
              <EmptyState
                kind="error"
                title="加载申诉记录失败"
                description={formatApiError(appealsQuery.error)}
                action={
                  <Button variant="secondary" onClick={() => void appealsQuery.refetch()}>
                    重试
                  </Button>
                }
              />
            </div>
          ) : appealsQuery.isLoading ? (
            <div className="p-5"><ListSkeleton rows={4} showAvatar={false} /></div>
          ) : items.length === 0 ? (
            <div className="p-8">
              <EmptyState
                kind="empty"
                title="暂无申诉记录"
                description="如资源或账号被处置，可在此提交复核申诉；一般使用咨询请前往「工单支持」。"
                action={
                  <Link to="/tickets" className="lk-btn lk-btn-secondary lk-btn-sm no-underline">
                    前往工单支持
                  </Link>
                }
              />
            </div>
          ) : (
            <ul className="divide-y divide-[var(--line)]">
              {items.map((item) => {
                const sm = formatAppealStateZh(item.state);
                return (
                  <li key={item.id} className="space-y-1 p-5 text-sm">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="lk-mono text-xs font-medium text-[var(--fg)]">{item.id}</span>
                      <StatusBadge tone={sm.tone} icon="info" label={sm.label} />
                    </div>
                    <p className="text-[var(--fg)]">{item.summary}</p>
                    <p className="lk-tabular text-xs text-[var(--muted)]">
                      分类：{CATEGORY_ZH[item.category] ?? item.category} · 提交时间：{formatDateTime(item.created_at)}
                    </p>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    </DashboardShell>
  );
}
