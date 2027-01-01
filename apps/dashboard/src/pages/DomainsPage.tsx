import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import {
  Alert,
  Button,
  ChevronDown,
  ChevronUp,
  ConfirmDialog,
  EmptyState,
  Field,
  InlineCopyLink,
  Select,
  StatusBadge,
  TableSkeleton,
  TextInput,
  type DomainDnsCategory,
  type DomainDnsRecord,
  type StatusTone,
  useFeedback,
} from "@linketic/ui";
import { DashboardShell } from "../components/DashboardShell";
import { StepUpDialog } from "../components/StepUpDialog";
import { ApiError, fetchWorkspaceDomains, formatApiError, type DomainItem } from "../lib/api";
import { createCustomDomain, detachCustomDomain, editCustomDomain, verifyCustomDomain } from "../lib/apiM3";
import { getWorkspaceBill } from "../lib/apiM7";
import { useAuth } from "../lib/auth";
import { formatDateTime } from "../lib/resourceStatus";
import { formatRegionZh } from "../lib/meta";
import { buildScopePrefix, useScope } from "../lib/scope";

const VERIFY_POLL_INTERVAL_MS = 1200;
const VERIFY_POLL_MAX_ATTEMPTS = 12;

const CATEGORY_LABEL: Record<DomainDnsCategory, string> = {
  ownership: "平台所有权验证",
  routing: "流量指向（CNAME）",
  dcv: "证书签发校验（DCV）",
};

function mapDnsRecords(domain: DomainItem): DomainDnsRecord[] {
  return (domain.records ?? []).map((rec, idx) => {
    const p = (rec.purpose || "").toLowerCase();
    const category: DomainDnsCategory = p.includes("dcv") || p.includes("cert")
      ? "dcv"
      : p.includes("rout") || rec.record_type === "CNAME" || rec.record_type === "A" || rec.record_type === "AAAA"
        ? "routing"
        : "ownership";
    const typedRec = rec as DomainItem["records"][number] & { verified?: boolean; reason?: string };
    const fallbackVerified =
      domain.state === "active" || (category === "ownership" && (domain.state === "verified" || domain.state === "issuing"));
    return {
      id: `${domain.id}-${idx}`,
      category,
      type: rec.record_type,
      name: rec.host,
      value: rec.value,
      verified: typeof typedRec.verified === "boolean" ? typedRec.verified : fallbackVerified,
      reason: typedRec.reason || undefined,
    };
  });
}

function getDomainStatusMeta(state: DomainItem["state"]): {
  label: string;
  tone: StatusTone;
  icon: "ok" | "warn" | "danger" | "pending" | "paused" | "info";
} {
  switch (state) {
    case "active":
      return { label: "已生效", tone: "ok", icon: "ok" };
    case "issuing":
      return { label: "证书签发中", tone: "brand", icon: "pending" };
    case "verified":
      return { label: "所有权已验证", tone: "brand", icon: "ok" };
    case "pending":
      return { label: "待验证 DNS", tone: "warn", icon: "pending" };
    case "failed":
      return { label: "验证异常", tone: "danger", icon: "danger" };
    case "suspended":
      return { label: "已暂停", tone: "neutral", icon: "paused" };
    case "detaching":
      return { label: "正在解除", tone: "warn", icon: "pending" };
    case "released":
      return { label: "已释放", tone: "neutral", icon: "info" };
    default:
      return { label: "未知状态", tone: "neutral", icon: "info" };
  }
}

function formatPurposeZh(purpose: DomainItem["purpose"]): string {
  if (purpose === "short") return "短网址";
  if (purpose === "file") return "文件域";
  return "个人主页";
}

export function DomainsPage() {
  const { slug } = useParams({ from: "/w/$slug/domains" });
  const { user, workspaces, loading } = useAuth();
  const { scope, setWorkspaceScope } = useScope();
  const currentWs = useMemo(() => workspaces.find((w) => w.slug === slug) ?? null, [workspaces, slug]);
  const wid = currentWs?.id;

  const [hostname, setHostname] = useState("");
  const [purpose, setPurpose] = useState<"short" | "file" | "bio">("short");
  const [submitting, setSubmitting] = useState(false);
  const [checkingId, setCheckingId] = useState<string | null>(null);
  const [expandedMap, setExpandedMap] = useState<Record<string, boolean>>({});
  const [msg, setMsg] = useFeedback<{ tone: "ok" | "warn" | "danger" | "info"; text: string }>();
  const [detachTarget, setDetachTarget] = useState<DomainItem | null>(null);
  const [editingDomainId, setEditingDomainId] = useState<string | null>(null);
  const [editingDefaultUrl, setEditingDefaultUrl] = useState("");
  const [editingNotFoundUrl, setEditingNotFoundUrl] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);
  const [stepUpOpen, setStepUpOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<(() => Promise<void>) | null>(null);

  const pollTimerRef = useRef<number | null>(null);
  const unmountedRef = useRef(false);
  const widRef = useRef<string | undefined>(wid);
  widRef.current = wid;

  const clearPollTimer = () => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      clearPollTimer();
    };
  }, []);

  useEffect(() => {
    setWorkspaceScope({ workspaceId: wid ?? null, workspaceSlug: slug });
  }, [wid, slug, setWorkspaceScope]);

  // 切空间时清理轮询定时器与全部瞬态编辑/弹窗状态
  useEffect(() => {
    clearPollTimer();
    setCheckingId(null);
    setEditingDomainId(null);
    setEditingDefaultUrl("");
    setEditingNotFoundUrl("");
    setExpandedMap({});
    setDetachTarget(null);
    setHostname("");
    setStepUpOpen(false);
    setPendingAction(null);
    setMsg(null);
  }, [wid, setMsg]);

  const domainsQuery = useQuery({
    queryKey: [...buildScopePrefix({ ...scope, workspaceId: wid ?? null }), "domains"],
    queryFn: ({ signal }) => fetchWorkspaceDomains(wid as string, signal),
    enabled: Boolean(user && wid),
    refetchInterval: (q) =>
      (q.state.data ?? []).some((d) => d.state === "issuing" || d.state === "detaching") ? 2000 : false,
  });

  const billQuery = useQuery({
    queryKey: [...buildScopePrefix({ ...scope, workspaceId: wid ?? null }), "billing-summary"],
    queryFn: ({ signal }) => getWorkspaceBill(wid as string, signal),
    enabled: Boolean(user && wid),
  });

  const runWithStepUp = async (fn: () => Promise<void>) => {
    setMsg(null);
    try {
      await fn();
    } catch (err) {
      if (err instanceof ApiError && err.status === 403 && err.code === "step_up_required") {
        setPendingAction(() => fn);
        setStepUpOpen(true);
        return;
      }
      setMsg({ tone: "danger", text: formatApiError(err) });
    }
  };

  const pollDomainVerification = (
    targetId: string,
    targetHostname: string,
    initialVersion: number,
    initialState: DomainItem["state"],
  ) => {
    clearPollTimer();
    let attempts = 0;

    const tick = async () => {
      if (unmountedRef.current || !wid || widRef.current !== wid) return;
      attempts += 1;
      try {
        const refreshed = await domainsQuery.refetch();
        if (unmountedRef.current || widRef.current !== wid) return;
        const latest = (refreshed.data ?? []).find((item) => item.id === targetId);
        if (latest && (latest.version !== initialVersion || latest.state !== initialState)) {
          clearPollTimer();
          setCheckingId(null);
          const latestMeta = getDomainStatusMeta(latest.state);
          if (latest.state === "active") {
            setMsg({ tone: "ok", text: `域名 ${targetHostname} 已验证生效。` });
          } else if (latest.state === "issuing" || latest.state === "verified") {
            setMsg({
              tone: "info",
              text: `域名 ${targetHostname} 所有权已通过，当前状态：${latestMeta.label}。`,
            });
          } else {
            const detail = latest.problem?.trim();
            setMsg({
              tone: "warn",
              text: detail
                ? `域名 ${targetHostname} 复查完成（${latestMeta.label}）：${detail}`
                : `域名 ${targetHostname} 复查完成，当前状态：${latestMeta.label}。`,
            });
          }
          return;
        }
      } catch {
        // 单次轮询失败不中断重试
      }

      if (attempts >= VERIFY_POLL_MAX_ATTEMPTS || unmountedRef.current) {
        clearPollTimer();
        setCheckingId(null);
        setMsg({
          tone: "info",
          text: `已提交 ${targetHostname} 的 DNS 复查任务，后台仍在核验中，稍后刷新页面查看最新结果。`,
        });
        return;
      }

      pollTimerRef.current = window.setTimeout(() => {
        void tick();
      }, VERIFY_POLL_INTERVAL_MS);
    };

    pollTimerRef.current = window.setTimeout(() => {
      void tick();
    }, VERIFY_POLL_INTERVAL_MS);
  };

  if (loading) {
    return (
      <DashboardShell title="域名管理">
        <TableSkeleton rows={4} cols={4} />
      </DashboardShell>
    );
  }
  if (!user || !currentWs || !wid) {
    return (
      <DashboardShell title="域名管理">
        <div className="py-12">
          <EmptyState kind="forbidden" title="无权访问域名管理" />
        </div>
      </DashboardShell>
    );
  }

  const canManage = currentWs.role === "owner" || currentWs.role === "admin";
  const isOwner = currentWs.role === "owner";
  const allDomains = domainsQuery.data ?? [];
  const sharedDomains = allDomains.filter((d) => d.shared);
  const customDomains = allDomains.filter((d) => !d.shared);

  const domainUsage = (billQuery.data?.usage ?? []).find((u) => u.metric === "domains");
  const quotaUsed = domainUsage ? domainUsage.used : customDomains.filter((d) => d.state !== "released").length;
  const quotaLimit = domainUsage ? domainUsage.limit : undefined;
  const quotaExhausted = typeof quotaLimit === "number" && quotaLimit > 0 && quotaUsed >= quotaLimit;
  const quotaBlockedFree = quotaLimit === 0;

  const handleBind = async (event: FormEvent) => {
    event.preventDefault();
    const cleaned = hostname.trim();
    if (!cleaned) {
      setMsg({ tone: "warn", text: "请输入需要绑定的自定义子域名或域名。" });
      return;
    }
    setSubmitting(true);
    setMsg(null);
    try {
      const created = await createCustomDomain(wid, cleaned, purpose);
      setHostname("");
      setExpandedMap((prev) => ({ ...prev, [created.id]: true }));
      await Promise.all([domainsQuery.refetch(), billQuery.refetch()]);
      setMsg({
        tone: "ok",
        text: `域名 ${created.hostname} 已添加，请按指引配置 DNS 记录。`,
      });
    } catch (err) {
      setMsg({ tone: "danger", text: formatApiError(err) });
    } finally {
      setSubmitting(false);
    }
  };

  const isExpanded = (domain: DomainItem): boolean => {
    if (Object.prototype.hasOwnProperty.call(expandedMap, domain.id)) {
      return Boolean(expandedMap[domain.id]);
    }
    return domain.state !== "active" || editingDomainId === domain.id;
  };

  return (
    <DashboardShell title="域名管理" subtitle={currentWs.name}>
      <div className="space-y-8">
        {msg ? <Alert tone={msg.tone}>{msg.text}</Alert> : null}

        {/* 开放式配额概览条 */}
        <div className="dash-toolbar">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="text-sm font-semibold text-[var(--fg)]">
                自定义域名配额：已用{" "}
                <span className="lk-tabular">{quotaUsed}</span> / 上限{" "}
                <span className="lk-tabular">
                  {quotaLimit === null ? "不限" : typeof quotaLimit === "number" ? quotaLimit : "—"}
                </span>
              </span>
              {quotaBlockedFree ? (
                <StatusBadge tone="warn" dot={false} label="当前套餐不含自定义域名" />
              ) : quotaExhausted ? (
                <StatusBadge tone="warn" icon="warn" label="配额已用满" />
              ) : null}
            </div>
            <p className="text-xs text-[var(--muted)]">
              支持 CNAME 指向目标主机，或使用根域 A 记录与 CNAME 展平（公网 IP 一致即通过校验）。
            </p>
          </div>
          {isOwner ? (
            <Link
              to="/w/$slug/billing"
              params={{ slug: currentWs.slug }}
              className="lk-btn lk-btn-secondary lk-btn-sm whitespace-nowrap no-underline"
            >
              {quotaBlockedFree || quotaExhausted ? "升级套餐解锁更多配额" : "查看配额与账单"}
            </Link>
          ) : (
            <span className="text-xs text-[var(--muted)]">
              如需扩容配额，请联系空间所有者处理
            </span>
          )}
        </div>

        {quotaBlockedFree ? (
          <Alert tone="warn" title="当前套餐不支持绑定专属品牌域名">
            <div className="mt-1 flex flex-wrap items-center justify-between gap-3">
              <span>
                {isOwner
                  ? "当前免费版仅支持使用下方只读公共平台域名；升级至付费套餐后即可绑定自定义短链域、文件域与个人主页域并自动签发 HTTPS 证书。"
                  : "当前免费版仅支持使用下方只读公共平台域名；如需绑定自定义域名，请联系空间所有者升级套餐。"}
              </span>
              {isOwner ? (
                <Link
                  to="/w/$slug/billing"
                  params={{ slug: currentWs.slug }}
                  className="lk-btn lk-btn-primary lk-btn-sm whitespace-nowrap no-underline"
                >
                  前往套餐与账单升级
                </Link>
              ) : null}
            </div>
          </Alert>
        ) : null}

        {canManage ? (
          <div className="dash-split-stack">
            <section className="dash-split-section">
              <div className="dash-split-aside">
                <h2 className="dash-split-title">绑定自定义域名</h2>
                <p className="dash-split-desc">
                  支持 Unicode 与 IDNA 域名规范化；禁止绑定 IP、内网主机、平台保留域与通配符。
                </p>
              </div>
              <div className="dash-split-body">
                <form
                  className="grid items-start gap-3 sm:grid-cols-[minmax(0,1fr)_160px_auto] sm:items-end"
                  onSubmit={handleBind}
                >
                  <div className="min-w-0">
                    <Field label="域名" required>
                      {(props) => (
                        <TextInput
                          {...props}
                          placeholder="例如：go.example.com"
                          value={hostname}
                          disabled={quotaBlockedFree}
                          onChange={(e) => setHostname(e.target.value)}
                        />
                      )}
                    </Field>
                  </div>
                  <div className="min-w-0">
                    <Field label="用途">
                      {(props) => (
                        <Select
                          {...props}
                          value={purpose}
                          disabled={quotaBlockedFree}
                          onChange={(e) => setPurpose(e.target.value as "short" | "file" | "bio")}
                        >
                          <option value="short">短网址</option>
                          <option value="file">文件分发</option>
                          <option value="bio">个人主页</option>
                        </Select>
                      )}
                    </Field>
                  </div>
                  <Button
                    type="submit"
                    variant="primary"
                    disabled={quotaBlockedFree || quotaExhausted}
                    pending={submitting}
                    loadingLabel="创建中…"
                  >
                    添加域名并生成 DNS
                  </Button>
                </form>
              </div>
            </section>
          </div>
        ) : null}

        {/* 自定义域名台账：单层细线分隔，核验指引以 1px 上分隔线内联展开 */}
        <section className={canManage ? "dash-section-divider space-y-4" : "space-y-4"}>
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div>
              <h2 className="dash-split-title">自定义域名</h2>
              <p className="mt-1 text-xs text-[var(--muted)]">
                {canManage
                  ? "展开任意域名即可查看并复制 TXT / CNAME / DCV 核验记录与兜底跳转配置。"
                  : "绑定、复查与解除自定义域名需要管理员或所有者权限。"}
              </p>
            </div>
            <span className="lk-tabular text-xs text-[var(--muted)]">{customDomains.length} 个域名</span>
          </div>

          {domainsQuery.isError ? (
            <div className="py-10">
              <EmptyState
                kind="error"
                title="加载域名列表失败"
                description={formatApiError(domainsQuery.error)}
                action={
                  <Button variant="secondary" onClick={() => void domainsQuery.refetch()}>
                    重试
                  </Button>
                }
              />
            </div>
          ) : domainsQuery.isLoading ? (
            <TableSkeleton rows={3} cols={4} />
          ) : customDomains.length === 0 ? (
            <div className="dash-ledger py-10">
              <EmptyState
                kind="empty"
                title="尚未绑定自定义域名"
                description="添加私有域名后，可在此查看 TXT、CNAME、DCV 记录与证书签发状态。"
              />
            </div>
          ) : (
            <div className="dash-ledger divide-y divide-[var(--line)]">
              {customDomains.map((d) => {
                const statusMeta = getDomainStatusMeta(d.state);
                const records = mapDnsRecords(d);
                const expanded = isExpanded(d);
                const isEditing = editingDomainId === d.id;

                return (
                  <section
                    key={d.id}
                    aria-label={`域名绑定向导：${d.hostname}`}
                    className="py-5"
                  >
                    <header className="flex flex-wrap items-start justify-between gap-4">
                      <div className="min-w-0 space-y-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="lk-mono break-all text-base font-semibold tracking-tight text-[var(--fg)]">
                            {d.hostname}
                          </h3>
                          <StatusBadge tone="neutral" dot={false} label={formatPurposeZh(d.purpose)} />
                        </div>
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-[var(--muted)]">
                          <StatusBadge
                            tone={statusMeta.tone}
                            icon={statusMeta.icon}
                            label={statusMeta.label}
                            reason={d.problem || undefined}
                          />
                          {d.valid_until ? (
                            <span className="lk-tabular">证书到期：{formatDateTime(d.valid_until)}</span>
                          ) : null}
                          <span className="lk-tabular">
                            当前版本 v{d.version} · {formatRegionZh(d.region)}
                          </span>
                        </div>
                      </div>

                      <div className="flex shrink-0 flex-wrap items-center gap-2">
                        {canManage ? (
                          <Button
                            variant="primary"
                            size="sm"
                            pending={checkingId === d.id}
                            disabled={d.state === "detaching" || d.state === "released"}
                            loadingLabel="正在复查…"
                            onClick={() => {
                              setCheckingId(d.id);
                              setMsg(null);
                              void (async () => {
                                try {
                                  await verifyCustomDomain(wid, d.id);
                                  setMsg({
                                    tone: "info",
                                    text: `已发起 ${d.hostname} DNS 与证书复查，正在自动轮询结果…`,
                                  });
                                  pollDomainVerification(d.id, d.hostname, d.version, d.state);
                                } catch (err) {
                                  setCheckingId(null);
                                  setMsg({ tone: "danger", text: formatApiError(err) });
                                }
                              })();
                            }}
                          >
                            立即复查 DNS
                          </Button>
                        ) : null}
                        <Button
                          variant="secondary"
                          size="sm"
                          aria-expanded={expanded}
                          onClick={() =>
                            setExpandedMap((prev) => ({ ...prev, [d.id]: !expanded }))
                          }
                        >
                          <span>{expanded ? "收起 DNS 记录" : "展开 DNS 记录"}</span>
                          {expanded ? (
                            <ChevronUp size={15} strokeWidth={2} aria-hidden="true" />
                          ) : (
                            <ChevronDown size={15} strokeWidth={2} aria-hidden="true" />
                          )}
                        </Button>
                      </div>
                    </header>

                    {expanded ? (
                      <div className="mt-4 space-y-4 border-t border-[var(--line)] pt-4">
                        <p className="text-xs leading-relaxed text-[var(--muted)]">
                          请在 DNS 服务商处添加以下记录，切勿删除现有的邮件 MX 或主站根记录。
                        </p>

                        {records.length === 0 ? (
                          <p className="text-sm text-[var(--muted)]">当前暂无需要配置的 DNS 记录。</p>
                        ) : (
                          <div className="dash-table-frame">
                            <table className="dash-table">
                              <thead>
                                <tr>
                                  <th scope="col">用途 / 类型</th>
                                  <th scope="col">主机记录</th>
                                  <th scope="col">记录值</th>
                                  <th scope="col" className="text-right">状态</th>
                                </tr>
                              </thead>
                              <tbody>
                                {records.map((rec) => {
                                  const recTone: StatusTone = rec.verified ? "ok" : rec.reason ? "danger" : "warn";
                                  const recIcon = rec.verified ? "ok" : rec.reason ? "danger" : "pending";
                                  const recLabel = rec.verified ? "已通过" : rec.reason ? "需处理" : "待检测";
                                  return (
                                    <tr key={rec.id}>
                                      <td>
                                        <div className="flex flex-wrap items-center gap-2">
                                          <span className="whitespace-nowrap text-xs font-medium text-[var(--fg)]">
                                            {CATEGORY_LABEL[rec.category]}
                                          </span>
                                          <code className="lk-mono rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--muted)]">
                                            {rec.type}
                                          </code>
                                        </div>
                                      </td>
                                      <td className="max-w-[260px]">
                                        <InlineCopyLink
                                          value={rec.name}
                                          ariaLabel={`复制 ${rec.name} 主机记录`}
                                        />
                                      </td>
                                      <td className="max-w-[300px]">
                                        <InlineCopyLink
                                          value={rec.value}
                                          ariaLabel={`复制 ${rec.name} 记录值`}
                                        />
                                        {rec.reason ? (
                                          <p className="mt-1 text-xs text-[var(--danger)]" role="status">
                                            复查原因：{rec.reason}
                                          </p>
                                        ) : null}
                                      </td>
                                      <td className="whitespace-nowrap text-right">
                                        <StatusBadge tone={recTone} icon={recIcon} label={recLabel} />
                                      </td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </div>
                        )}

                        {canManage && d.state !== "released" && d.state !== "detaching" && isEditing ? (
                          <form
                            className="space-y-4 border-t border-[var(--line)] pt-4"
                            onSubmit={(ev) => {
                              ev.preventDefault();
                              const defaultTrimmed = editingDefaultUrl.trim();
                              const notFoundTrimmed = editingNotFoundUrl.trim();
                              setSavingEdit(true);
                              void runWithStepUp(async () => {
                                try {
                                  await editCustomDomain(wid, d.id, d.version, {
                                    default_url: defaultTrimmed || null,
                                    not_found_url: notFoundTrimmed || null,
                                  });
                                  setEditingDomainId(null);
                                  await domainsQuery.refetch();
                                  setMsg({
                                    tone: "ok",
                                    text: `已保存 ${d.hostname} 的跳转设置。`,
                                  });
                                } finally {
                                  setSavingEdit(false);
                                }
                              });
                            }}
                          >
                            <div className="grid gap-3 md:grid-cols-2">
                              <Field label="默认根路径跳转" optional help="留空则清除">
                                {(props) => (
                                  <TextInput
                                    {...props}
                                    type="url"
                                    placeholder="https://example.com"
                                    value={editingDefaultUrl}
                                    onChange={(e) => setEditingDefaultUrl(e.target.value)}
                                  />
                                )}
                              </Field>
                              <Field label="404 未命中兜底跳转" optional help="留空则清除">
                                {(props) => (
                                  <TextInput
                                    {...props}
                                    type="url"
                                    placeholder="https://example.com/404"
                                    value={editingNotFoundUrl}
                                    onChange={(e) => setEditingNotFoundUrl(e.target.value)}
                                  />
                                )}
                              </Field>
                            </div>
                            <div className="flex flex-wrap items-center justify-end gap-2">
                              <Button
                                variant="ghost"
                                size="sm"
                                disabled={savingEdit}
                                onClick={() => setEditingDomainId(null)}
                              >
                                取消
                              </Button>
                              <Button type="submit" variant="primary" size="sm" pending={savingEdit} loadingLabel="保存中…">
                                保存设置
                              </Button>
                            </div>
                          </form>
                        ) : (
                          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                            {d.state === "active" && d.purpose === "short" ? (
                              <Link
                                to="/w/$slug/resources"
                                params={{ slug: currentWs.slug }}
                                className="lk-btn lk-btn-secondary lk-btn-sm whitespace-nowrap no-underline"
                              >
                                用此域名创建短链
                              </Link>
                            ) : null}

                            {canManage && d.state !== "released" && d.state !== "detaching" ? (
                              <>
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  onClick={() => {
                                    setExpandedMap((prev) => ({ ...prev, [d.id]: true }));
                                    setEditingDomainId(d.id);
                                    setEditingDefaultUrl(d.default_url ?? "");
                                    setEditingNotFoundUrl(d.not_found_url ?? "");
                                  }}
                                >
                                  设置兜底跳转
                                </Button>
                                <Button variant="danger-ghost" size="sm" onClick={() => setDetachTarget(d)}>
                                  解除绑定
                                </Button>
                              </>
                            ) : null}
                          </div>
                        )}
                      </div>
                    ) : null}
                  </section>
                );
              })}
            </div>
          )}
        </section>

        {/* 公共平台域名（只读紧凑 divide-y 行） */}
        <section className="dash-section-divider space-y-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div>
              <h2 className="dash-split-title">公共平台域名（只读）</h2>
              <p className="mt-1 text-xs text-[var(--muted)]">
                平台统一托管并维护证书，所有工作空间可直接使用。
              </p>
            </div>
            <span className="lk-tabular text-xs text-[var(--muted)]">{sharedDomains.length} 个域名</span>
          </div>

          {sharedDomains.length === 0 ? (
            <div className="dash-ledger py-6 text-sm text-[var(--muted)]">当前暂无可用的公共平台域名。</div>
          ) : (
            <ul className="dash-ledger divide-y divide-[var(--line)]">
              {sharedDomains.map((d) => {
                const statusMeta = getDomainStatusMeta(d.state);
                return (
                  <li
                    key={d.id}
                    className="dash-list-row flex flex-wrap items-center justify-between gap-3 px-1 py-3.5 text-sm"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="lk-mono break-all font-medium text-[var(--fg)]">{d.hostname}</span>
                        <StatusBadge tone="neutral" dot={false} label={formatPurposeZh(d.purpose)} />
                      </div>
                      <p className="text-xs text-[var(--muted)]">{formatRegionZh(d.region)}</p>
                    </div>
                    <StatusBadge
                      tone={d.state === "active" ? "ok" : d.state === "suspended" || d.state === "failed" ? "danger" : "warn"}
                      icon={d.state === "active" ? "ok" : d.state === "suspended" || d.state === "failed" ? "paused" : "pending"}
                      label={d.state === "active" ? "正常可用（平台托管）" : statusMeta.label}
                    />
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>

      <ConfirmDialog
        open={detachTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDetachTarget(null);
        }}
        title="确认解除自定义域名？"
        targetName={detachTarget?.hostname}
        description="解除绑定后，该域名下的公开链接将立即停止访问；重新绑定时需再次验证域名所有权。"
        impact="所有仍在使用该域名的公开链接将立即停止跳转。"
        reversible={false}
        tone="danger"
        confirmLabel="确认解除"
        onConfirm={async () => {
          const d = detachTarget;
          setDetachTarget(null);
          if (!d) return;
          await runWithStepUp(async () => {
            await detachCustomDomain(wid, d.id, d.version);
            await Promise.all([domainsQuery.refetch(), billQuery.refetch()]);
            setMsg({ tone: "warn", text: `已发起解除域名 ${d.hostname}，原链接将停止访问。` });
          });
        }}
      />

      <StepUpDialog
        open={stepUpOpen}
        reason="解除自定义域名属于高影响操作，请先确认本人身份。"
        onClose={() => {
          setStepUpOpen(false);
          setPendingAction(null);
        }}
        onSuccess={() => {
          setStepUpOpen(false);
          const act = pendingAction;
          setPendingAction(null);
          if (act) void runWithStepUp(act);
        }}
      />
    </DashboardShell>
  );
}
