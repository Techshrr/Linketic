import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";
import {
  Alert,
  Button,
  ConfirmDialog,
  DomainWizard,
  EmptyState,
  Field,
  Select,
  TextInput,
  type DomainDnsRecord,
  type DomainWizardStatus,
} from "@linketic/ui";
import { DashboardShell } from "../components/DashboardShell";
import { StepUpDialog } from "../components/StepUpDialog";
import { ApiError, fetchWorkspaceDomains, formatApiError, type DomainItem } from "../lib/api";
import { createCustomDomain, detachCustomDomain, editCustomDomain, verifyCustomDomain } from "../lib/apiM3";
import { useAuth } from "../lib/auth";
import { buildScopePrefix, useScope } from "../lib/scope";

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
      : p.includes("rout") || rec.record_type === "CNAME" || rec.record_type === "A"
        ? "routing"
        : "ownership";
    return {
      id: `${domain.id}-${idx}`,
      category,
      type: rec.record_type,
      name: rec.host,
      value: rec.value,
      verified: domain.state === "active" || (category === "ownership" && domain.state === "verified"),
    };
  });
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
  const [msg, setMsg] = useState<{ tone: "ok" | "warn" | "danger"; text: string } | null>(null);
  const [detachTarget, setDetachTarget] = useState<DomainItem | null>(null);
  const [editingDomainId, setEditingDomainId] = useState<string | null>(null);
  const [editingDefaultUrl, setEditingDefaultUrl] = useState("");
  const [stepUpOpen, setStepUpOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<(() => Promise<void>) | null>(null);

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

  if (loading) {
    return (
      <DashboardShell title="域名管理">
        <div className="dash-panel p-8 text-center text-sm text-[var(--muted)]">正在加载域名…</div>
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
      await domainsQuery.refetch();
      setMsg({
        tone: "ok",
        text: `已添加域名 ${created.hostname}，请按下方 DNS 向导添加记录并点击「立即复查 DNS」。`,
      });
    } catch (err) {
      setMsg({ tone: "danger", text: formatApiError(err) });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <DashboardShell title="域名管理" subtitle={`${currentWs.name} · 共享平台域只读，自定义域名须通过 TXT 所有权验证`}>
      <div className="space-y-6">
        {msg ? <Alert tone={msg.tone}>{msg.text}</Alert> : null}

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
                      onChange={(e) => setPurpose(e.target.value as "short" | "file" | "bio")}
                    >
                      <option value="short">短网址</option>
                      <option value="file">文件分发</option>
                      <option value="bio">个人主页</option>
                    </Select>
                  )}
                </Field>
              </div>
              <Button type="submit" variant="primary" pending={submitting} loadingLabel="创建中…">
                添加域名并生成 DNS
              </Button>
            </form>
          </section>
        ) : (
          <Alert tone="info">当前角色为只读或普通成员；绑定、复查与解除自定义域名需管理员或所有者权限。</Alert>
        )}

        <section className="space-y-4">
          <h2 className="text-base font-semibold text-[var(--fg)]">自定义域名</h2>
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
                  records={mapDnsRecords(d)}
                  checking={checkingId === d.id}
                  checkDisabled={!canManage || d.state === "detaching" || d.state === "released"}
                  scheduleNote={`当前版本 v${d.version} · 区域 ${d.region}`}
                  defaultExpanded={d.state !== "active"}
                  onCheckNow={
                    canManage
                      ? async () => {
                          setCheckingId(d.id);
                          setMsg(null);
                          try {
                            await verifyCustomDomain(wid, d.id);
                            await domainsQuery.refetch();
                            setMsg({ tone: "ok", text: `已发起 ${d.hostname} DNS 与证书复查。` });
                          } catch (err) {
                            setMsg({ tone: "danger", text: formatApiError(err) });
                          } finally {
                            setCheckingId(null);
                          }
                        }
                      : undefined
                  }
                  footerActions={
                    canManage && d.state !== "released" && d.state !== "detaching" ? (
                      <div className="flex flex-wrap items-center gap-2">
                        {editingDomainId === d.id ? (
                          <form
                            className="flex flex-wrap items-center gap-2"
                            onSubmit={(ev) => {
                              ev.preventDefault();
                              const trimmed = editingDefaultUrl.trim();
                              void runWithStepUp(async () => {
                                await editCustomDomain(wid, d.id, d.version, {
                                  default_url: trimmed || null,
                                });
                                setEditingDomainId(null);
                                await domainsQuery.refetch();
                                setMsg({
                                  tone: "ok",
                                  text: trimmed
                                    ? `已更新 ${d.hostname} 的默认根跳转地址。`
                                    : `已清除 ${d.hostname} 的默认根跳转地址。`,
                                });
                              });
                            }}
                          >
                            <TextInput
                              aria-label="默认根跳转地址"
                              type="url"
                              placeholder="https://example.com（留空清除）"
                              value={editingDefaultUrl}
                              onChange={(e) => setEditingDefaultUrl(e.target.value)}
                              className="w-56"
                            />
                            <Button type="submit" variant="primary" size="sm">
                              保存
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => setEditingDomainId(null)}
                            >
                              取消
                            </Button>
                          </form>
                        ) : (
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => {
                              setEditingDomainId(d.id);
                              setEditingDefaultUrl("");
                            }}
                          >
                            设置兜底跳转
                          </Button>
                        )}
                        <Button variant="danger" size="sm" onClick={() => setDetachTarget(d)}>
                          解除绑定
                        </Button>
                      </div>
                    ) : null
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
                    <td className="lk-mono text-xs text-[var(--muted)]">{d.region}</td>
                    <td className="text-xs text-[var(--ok)]">正常可用（平台托管）</td>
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
        description="解除绑定后，该域名下全部短链地址将置为墓碑状态并清理旧访客授权；重新绑定必须完成全新 TXT 所有权验证。"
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
            await domainsQuery.refetch();
            setMsg({ tone: "warn", text: `已发起解除域名 ${d.hostname} 的异步作业，原地址将转为墓碑态。` });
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
