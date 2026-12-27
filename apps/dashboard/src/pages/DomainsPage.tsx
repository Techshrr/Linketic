import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import {
  Alert,
  Button,
  ConfirmDialog,
  DomainWizard,
  EmptyState,
  Field,
  Select,
  StatusBadge,
  TableSkeleton,
  TextInput,
  type DomainDnsRecord,
  type DomainWizardStatus,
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

function mapDomainStatus(state: DomainItem["state"]): DomainWizardStatus {
  switch (state) {
    case "pending":
    case "verified":
    case "issuing":
    case "active":
    case "detaching":
    case "released":
      return state;
    case "suspended":
      return "paused";
    case "failed":
    default:
      return "error";
  }
}

function mapDnsRecords(domain: DomainItem): DomainDnsRecord[] {
  return (domain.records ?? []).map((rec, idx) => {
    const p = (rec.purpose || "").toLowerCase();
    const category = p.includes("dcv") || p.includes("cert")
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

function stateLabelZh(state: DomainItem["state"]): string {
  switch (state) {
    case "active":
      return "已生效";
    case "issuing":
      return "证书签发中";
    case "verified":
      return "所有权已验证";
    case "pending":
      return "待验证 DNS";
    case "failed":
      return "验证异常";
    case "suspended":
      return "已暂停";
    case "detaching":
      return "正在解除";
    case "released":
      return "已释放";
    default:
      return state;
  }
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
      if (unmountedRef.current || !wid) return;
      attempts += 1;
      try {
        const refreshed = await domainsQuery.refetch();
        const latest = (refreshed.data ?? []).find((item) => item.id === targetId);
        if (latest && (latest.version !== initialVersion || latest.state !== initialState)) {
          clearPollTimer();
          setCheckingId(null);
          if (latest.state === "active") {
            setMsg({ tone: "ok", text: `域名 ${targetHostname} 已验证生效。` });
          } else if (latest.state === "issuing" || latest.state === "verified") {
            setMsg({
              tone: "info",
              text: `域名 ${targetHostname} 所有权已通过，当前状态：${stateLabelZh(latest.state)}。`,
            });
          } else {
            const detail = latest.problem?.trim();
            setMsg({
              tone: "warn",
              text: detail
                ? `域名 ${targetHostname} 复查完成（${stateLabelZh(latest.state)}）：${detail}`
                : `域名 ${targetHostname} 复查完成，当前状态：${stateLabelZh(latest.state)}。`,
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
        <div className="dash-panel p-8">
          <EmptyState kind="forbidden" title="无权访问域名管理" />
        </div>
      </DashboardShell>
    );
  }

  const canManage = currentWs.role === "owner" || currentWs.role === "admin";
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

  return (
    <DashboardShell title="域名管理" subtitle={currentWs.name}>
      <div className="space-y-6">
        {msg ? <Alert tone={msg.tone}>{msg.text}</Alert> : null}

        {/* 配额概览 */}
        <section className="dash-panel flex flex-wrap items-center justify-between gap-4 px-6 py-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="text-sm font-semibold text-[var(--fg)]">
                自定义域名配额：已用{" "}
                <span className="lk-tabular">{quotaUsed}</span> / 上限{" "}
                <span className="lk-tabular">
                  {quotaLimit === null ? "不限" : typeof quotaLimit === "number" ? quotaLimit : "—"}
                </span>
              </span>
              {quotaBlockedFree ? (
                <StatusBadge tone="warn" icon="info" label="当前套餐不含自定义域名" />
              ) : quotaExhausted ? (
                <StatusBadge tone="warn" icon="warn" label="配额已用满" />
              ) : null}
            </div>
            <p className="text-xs text-[var(--muted)]">
              支持 CNAME 指向目标主机，或使用根域 A 记录 / CNAME 展平（公网 IP 一致即通过校验）。
            </p>
          </div>
          <Link
            to="/w/$slug/billing"
            params={{ slug: currentWs.slug }}
            className="lk-btn lk-btn-secondary lk-btn-sm whitespace-nowrap no-underline"
          >
            {quotaBlockedFree || quotaExhausted ? "升级套餐解锁更多配额" : "查看配额与账单"}
          </Link>
        </section>

        {quotaBlockedFree ? (
          <section className="dash-panel flex flex-wrap items-center justify-between gap-4 p-6">
            <div className="space-y-1">
              <h2 className="text-base font-semibold text-[var(--fg)]">升级套餐以绑定专属品牌域名</h2>
              <p className="text-sm text-[var(--muted)]">
                当前免费版仅支持使用下方只读公共平台域名；升级至付费套餐后即可绑定自定义短链域、文件域与个人主页域并自动签发 HTTPS 证书。
              </p>
            </div>
            <Link
              to="/w/$slug/billing"
              params={{ slug: currentWs.slug }}
              className="lk-btn lk-btn-primary whitespace-nowrap no-underline"
            >
              前往套餐与账单升级
            </Link>
          </section>
        ) : null}

        {canManage ? (
          <section className="dash-panel space-y-4 p-6">
            <div>
              <h2 className="text-base font-semibold text-[var(--fg)]">绑定自定义域名</h2>
              <p className="mt-0.5 text-xs text-[var(--muted)]">
                支持 Unicode / IDNA 域名规范化；禁止绑定 IP、内网主机、平台保留域与通配符。
              </p>
            </div>
            <form className="flex flex-wrap items-end gap-3" onSubmit={handleBind}>
              <div className="min-w-[240px] flex-1">
                <Field label="域名" required help="例如：go.example.com">
                  {(props) => (
                    <TextInput
                      {...props}
                      placeholder="go.example.com"
                      value={hostname}
                      disabled={quotaBlockedFree}
                      onChange={(e) => setHostname(e.target.value)}
                    />
                  )}
                </Field>
              </div>
              <div className="w-40">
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
          </section>
        ) : null}

        <section className="space-y-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-base font-semibold text-[var(--fg)]">自定义域名</h2>
            {!canManage ? (
              <span className="text-xs text-[var(--muted)]">
                绑定、复查与解除自定义域名需要管理员或所有者权限。
              </span>
            ) : null}
          </div>
          {domainsQuery.isError ? (
            <div className="dash-panel p-8">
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
            <div className="dash-panel p-4">
              <TableSkeleton rows={3} cols={4} />
            </div>
          ) : customDomains.length === 0 ? (
            <div className="dash-panel p-8">
              <EmptyState kind="empty" title="尚未绑定自定义域名" description="添加私有域名后，可在此查看 TXT/CNAME/DCV 记录与签发状态。" />
            </div>
          ) : (
            <div className="space-y-4">
              {customDomains.map((d) => (
                <DomainWizard
                  key={d.id}
                  domain={d.hostname}
                  purposeLabel={d.purpose === "short" ? "短网址" : d.purpose === "file" ? "文件域" : "个人主页"}
                  status={mapDomainStatus(d.state)}
                  statusReason={d.problem || undefined}
                  validUntil={d.valid_until ? formatDateTime(d.valid_until) : undefined}
                  routingHint="支持 CNAME 指向目标主机，或使用根域 A 记录 / CNAME 展平（公网 IP 一致即通过校验）。"
                  records={mapDnsRecords(d)}
                  checking={checkingId === d.id}
                  checkDisabled={!canManage || d.state === "detaching" || d.state === "released"}
                  scheduleNote={`当前版本 v${d.version} · 区域 ${formatRegionZh(d.region)}`}
                  defaultExpanded={d.state !== "active"}
                  onCheckNow={
                    canManage
                      ? async () => {
                          setCheckingId(d.id);
                          setMsg(null);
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
                        }
                      : undefined
                  }
                  footerActions={
                    <div className="flex w-full flex-wrap items-center justify-end gap-2">
                      {canManage && d.state !== "released" && d.state !== "detaching" && editingDomainId === d.id ? (
                        <form
                          className="flex w-full flex-col gap-3 rounded-[var(--radius-control)] border border-[var(--line)] bg-[var(--surface-subtle)] p-4 text-left"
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
                        <>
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
                                  setEditingDomainId(d.id);
                                  setEditingDefaultUrl(d.default_url ?? "");
                                  setEditingNotFoundUrl(d.not_found_url ?? "");
                                }}
                              >
                                设置兜底跳转
                              </Button>
                              <Button variant="danger" size="sm" onClick={() => setDetachTarget(d)}>
                                解除绑定
                              </Button>
                            </>
                          ) : null}
                        </>
                      )}
                    </div>
                  }
                />
              ))}
            </div>
          )}
        </section>

        <section className="dash-panel overflow-hidden">
          <div className="border-b border-[var(--line)] px-5 py-3.5">
            <h2 className="text-base font-semibold text-[var(--fg)]">公共平台域名（只读）</h2>
          </div>
          <div className="overflow-x-auto">
            <table className="dash-table">
              <thead>
                <tr>
                  <th>主机名</th>
                  <th>用途</th>
                  <th>区域</th>
                  <th>状态</th>
                </tr>
              </thead>
              <tbody>
                {sharedDomains.map((d) => (
                  <tr key={d.id}>
                    <td className="lk-mono font-medium text-[var(--fg)]">{d.hostname}</td>
                    <td>{d.purpose === "short" ? "短网址" : d.purpose === "file" ? "文件分发" : "个人主页"}</td>
                    <td className="text-xs text-[var(--muted)]">{formatRegionZh(d.region)}</td>
                    <td>
                      <StatusBadge
                        tone={d.state === "active" ? "ok" : d.state === "suspended" || d.state === "failed" ? "danger" : "warn"}
                        icon={d.state === "active" ? "ok" : d.state === "suspended" || d.state === "failed" ? "paused" : "pending"}
                        label={d.state === "active" ? "正常可用（平台托管）" : stateLabelZh(d.state)}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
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
        reason="解除自定义域名属于高影响操作，需近期身份验证。"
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
