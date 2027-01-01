import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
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
import { formatAppealStateZh, isAppealResolvedState } from "../lib/meta";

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
  const queryClient = useQueryClient();
  const [msg, setMsg] = useState<string | null>(null);
  const [markingAll, setMarkingAll] = useState(false);
  const [readFilter, setReadFilter] = useState<"all" | "unread">("all");

  const noticesQuery = useQuery({
    queryKey: ["account", user?.id ?? "anon", "notifications"],
    queryFn: ({ signal }) => listNotifications(signal),
    enabled: Boolean(user),
  });

  if (!user) {
    return (
      <DashboardShell title="站内消息">
        <div className="py-10 sm:py-14">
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
  const visibleItems = readFilter === "unread" ? items.filter((n) => !n.read_at) : items;

  const handleMarkAllRead = async () => {
    if (unreadCount === 0) return;
    setMsg(null);
    setMarkingAll(true);
    try {
      const res = await markAllNotificationsRead();
      toast.ok(res.updated > 0 ? `已将 ${res.updated} 条消息标为已读` : "所有消息均为已读状态");
      await Promise.all([
        noticesQuery.refetch(),
        queryClient.invalidateQueries({ queryKey: ["shell-unread"] }),
        queryClient.invalidateQueries({ queryKey: ["overview"] }),
      ]);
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
      subtitle="审核结果、成员变更与平台通知"
      actions={
        <div className="flex w-full flex-col gap-3">
          <SupportSubtabs unreadCount={unreadCount} />
          <div className="dash-toolbar w-full">
            <div className="flex flex-wrap items-center gap-2">
              <div className="lk-segmented lk-segmented-sm" role="group" aria-label="按阅读状态筛选站内消息">
                <button
                  type="button"
                  className="lk-segmented-item"
                  aria-pressed={readFilter === "all"}
                  data-active={readFilter === "all" ? "true" : undefined}
                  onClick={() => setReadFilter("all")}
                >
                  全部消息（{items.length}）
                </button>
                <button
                  type="button"
                  className="lk-segmented-item"
                  aria-pressed={readFilter === "unread"}
                  data-active={readFilter === "unread" ? "true" : undefined}
                  onClick={() => setReadFilter("unread")}
                >
                  未读（{unreadCount}）
                </button>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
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
        </div>
      }
    >
      <div className="space-y-4">
        {msg ? <Alert tone="danger">{msg}</Alert> : null}
        {noticesQuery.isError ? (
          <div className="py-8">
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
          <div className="py-4"><ListSkeleton rows={4} showAvatar={false} /></div>
        ) : items.length === 0 ? (
          <div className="py-8">
            <EmptyState kind="empty" title="暂无站内消息" description="系统通知与处置结果将展示在此处。" />
          </div>
        ) : visibleItems.length === 0 ? (
          <div className="py-8">
            <EmptyState
              kind="no-match"
              title="当前没有未读消息"
              description="所有站内通知均已阅读。"
              action={
                <Button variant="secondary" size="sm" onClick={() => setReadFilter("all")}>
                  查看全部消息
                </Button>
              }
            />
          </div>
        ) : (
          <ul className="dash-ledger divide-y divide-[var(--line)]">
            {visibleItems.map((n) => (
              <li key={n.id} className="dash-list-row flex flex-wrap items-start justify-between gap-3 px-1 py-4">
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
                          return Promise.all([
                            noticesQuery.refetch(),
                            queryClient.invalidateQueries({ queryKey: ["shell-unread"] }),
                            queryClient.invalidateQueries({ queryKey: ["overview"] }),
                          ]);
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
    </DashboardShell>
  );
}

export function AppealsPage() {
  const { user } = useAuth();
  const [actionId, setActionId] = useState("");
  const [detail, setDetail] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [stateFilter, setStateFilter] = useState<"all" | "open" | "resolved">("all");
  const [msg, setMsg] = useFeedback<{ tone: "ok" | "danger"; text: string }>();

  const appealsQuery = useQuery({
    queryKey: ["account", user?.id ?? "anon", "appeals"],
    queryFn: ({ signal }) => listAppeals(signal),
    enabled: Boolean(user),
  });

  if (!user) {
    return (
      <DashboardShell title="申诉记录">
        <div className="py-10 sm:py-14">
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
  const filteredAppeals = items.filter((item) => {
    if (stateFilter === "all") return true;
    const isResolved = isAppealResolvedState(item.state);
    return stateFilter === "resolved" ? isResolved : !isResolved;
  });

  return (
    <DashboardShell
      title="申诉记录"
      subtitle="对平台限制或误拦截提交复核申诉"
      actions={
        <div className="w-full">
          <SupportSubtabs />
        </div>
      }
    >
      <div className="space-y-6">
        {msg ? <Alert tone={msg.tone}>{msg.text}</Alert> : null}

        <section className="dash-split-section pt-0">
          <div className="dash-split-aside">
            <h2 className="dash-split-title">提交申诉</h2>
            <p className="dash-split-desc">
              如您的短链接、文件或工作空间受到风控限制，请附上处置记录编号及合规用途说明，审核团队将逐单复核。
            </p>
          </div>
          <form className="dash-split-body max-w-2xl" onSubmit={handleSubmit} noValidate>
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
            <div>
              <Button type="submit" variant="primary" pending={submitting} loadingLabel="提交中…">
                提交复核申诉
              </Button>
            </div>
          </form>
        </section>

        <section className="dash-section dash-section-divider">
          <div className="dash-toolbar">
            <h2 className="text-base font-semibold text-[var(--fg)]">我的申诉</h2>
            <div className="lk-segmented lk-segmented-sm" role="group" aria-label="按处理状态筛选申诉记录">
              <button
                type="button"
                className="lk-segmented-item"
                aria-pressed={stateFilter === "all"}
                data-active={stateFilter === "all" ? "true" : undefined}
                onClick={() => setStateFilter("all")}
              >
                全部（{items.length}）
              </button>
              <button
                type="button"
                className="lk-segmented-item"
                aria-pressed={stateFilter === "open"}
                data-active={stateFilter === "open" ? "true" : undefined}
                onClick={() => setStateFilter("open")}
              >
                复核中
              </button>
              <button
                type="button"
                className="lk-segmented-item"
                aria-pressed={stateFilter === "resolved"}
                data-active={stateFilter === "resolved" ? "true" : undefined}
                onClick={() => setStateFilter("resolved")}
              >
                已结案
              </button>
            </div>
          </div>

          {appealsQuery.isError ? (
            <div className="py-8">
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
            <div className="py-4"><ListSkeleton rows={4} showAvatar={false} /></div>
          ) : items.length === 0 ? (
            <div className="py-8">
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
          ) : filteredAppeals.length === 0 ? (
            <div className="py-8">
              <EmptyState
                kind="no-match"
                title="没有符合当前筛选状态的申诉"
                action={
                  <Button variant="secondary" size="sm" onClick={() => setStateFilter("all")}>
                    查看全部申诉
                  </Button>
                }
              />
            </div>
          ) : (
            <ul className="dash-ledger divide-y divide-[var(--line)]">
              {filteredAppeals.map((item) => {
                const sm = formatAppealStateZh(item.state);
                return (
                  <li key={item.id} className="dash-list-row space-y-1.5 px-1 py-4 text-sm">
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
