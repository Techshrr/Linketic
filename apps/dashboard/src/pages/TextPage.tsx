import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import { marked } from "marked";
import DOMPurify from "dompurify";
import {
  Alert,
  Button,
  CopyField,
  EmptyState,
  Field,
  FormSkeleton,
  PasswordInput,
  Select,
  StatusBadge,
  TextArea,
  TextInput,
  toast,
} from "@linketic/ui";
import { DashboardShell } from "../components/DashboardShell";
import { QrCodeModal } from "../components/QrCodeModal";
import {
  createIdempotencyKey,
  fetchResourceDetail,
  fetchWorkspaceDomains,
  formatApiError,
  type ResourceDetail,
} from "../lib/api";
import { createTextResource, formatBytes } from "../lib/apiM4";
import { useAuth } from "../lib/auth";
import { buildScopePrefix, useScope } from "../lib/scope";
import { getResourceStatusMeta } from "../lib/resourceStatus";
import { getEdgeTestUrl } from "../lib/meta";
import { getRuntimeConfig } from "../lib/runtimeConfig";

const MAX_CHARS = 100_000;
const MAX_BYTES = 400 * 1024; // 400 KiB

function validateJsonWithLineCol(raw: string): { ok: true } | { ok: false; message: string } {
  try {
    JSON.parse(raw);
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    const posMatch = msg.match(/position\s+(\d+)/i);
    if (posMatch && posMatch[1]) {
      const pos = Number(posMatch[1]);
      const upTo = raw.slice(0, pos);
      const lines = upTo.split("\n");
      const line = lines.length;
      const col = (lines[lines.length - 1] ?? "").length + 1;
      return { ok: false, message: `JSON 语法错误（第 ${line} 行，第 ${col} 列），请检查括号、引号或逗号。` };
    }
    const lineColMatch = msg.match(/line\s+(\d+)\s+column\s+(\d+)/i);
    if (lineColMatch) {
      return { ok: false, message: `JSON 语法错误（第 ${lineColMatch[1]} 行，第 ${lineColMatch[2]} 列），请检查括号、引号或逗号。` };
    }
    return { ok: false, message: "JSON 语法错误，请检查格式是否符合规范。" };
  }
}

export function TextPage() {
  const { slug } = useParams({ from: "/w/$slug/text" });
  const { user, workspaces, loading, meta } = useAuth();
  const { scope, setWorkspaceScope } = useScope();
  const currentWs = useMemo(() => workspaces.find((w) => w.slug === slug) ?? null, [workspaces, slug]);
  const wid = currentWs?.id;
  const basePrefix = buildScopePrefix({ ...scope, workspaceId: wid ?? null });

  const [format, setFormat] = useState<"plain" | "markdown" | "code" | "json">("plain");
  const [language, setLanguage] = useState("typescript");
  const [title, setTitle] = useState("");
  const [customSlug, setCustomSlug] = useState("");
  const [content, setContent] = useState("");
  const [domainId, setDomainId] = useState("");
  const [password, setPassword] = useState("");
  const [burn, setBurn] = useState(false);
  const [editable, setEditable] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<ResourceDetail | null>(null);
  const [qrOpen, setQrOpen] = useState(false);
  const idemKeyRef = useRef<string>(createIdempotencyKey());

  useEffect(() => {
    setWorkspaceScope({ workspaceId: wid ?? null, workspaceSlug: slug });
  }, [wid, slug, setWorkspaceScope]);

  // 切空间时重置发布域名与上一空间创建结果
  useEffect(() => {
    setDomainId("");
    setCreated(null);
    setError(null);
    setQrOpen(false);
    idemKeyRef.current = createIdempotencyKey();
  }, [wid]);

  const domainsQuery = useQuery({
    queryKey: [...basePrefix, "domains"],
    queryFn: ({ signal }) => fetchWorkspaceDomains(wid as string, signal),
    enabled: Boolean(user && wid),
  });

  const shortDomains = (domainsQuery.data ?? []).filter(
    (d) => d.purpose === "short" && d.state === "active",
  );

  useEffect(() => {
    if (domainId || shortDomains.length === 0) return;
    const preferredHost = getRuntimeConfig().shortHost?.toLowerCase();
    const preferred =
      (preferredHost ? shortDomains.find((d) => d.hostname.toLowerCase() === preferredHost) : undefined) ??
      shortDomains[0];
    if (preferred) setDomainId(preferred.id);
  }, [domainId, shortDomains]);

  // 创建后若仍在安全审核中，受控有限次轮询并在失败时提示
  useEffect(() => {
    if (!created || !wid || created.review !== "pending") return;
    let cancelled = false;
    let attempts = 0;
    const maxAttempts = 20;
    const timer = window.setInterval(async () => {
      attempts += 1;
      try {
        const latest = await fetchResourceDetail(wid, created.id);
        if (!cancelled) setCreated(latest.data);
        if (latest.data.review !== "pending") {
          window.clearInterval(timer);
        }
      } catch (err) {
        if (attempts >= 3 && !cancelled) {
          window.clearInterval(timer);
          setError(`刷新审核状态失败：${formatApiError(err)}，请稍后前往管理详情核对。`);
        }
        return;
      }
      if (attempts >= maxAttempts) {
        window.clearInterval(timer);
      }
    }, 1500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [created, wid]);

  const charCount = useMemo(() => [...content].length, [content]);
  const byteCount = useMemo(() => new TextEncoder().encode(content).length, [content]);
  const overLimit = charCount > MAX_CHARS || byteCount > MAX_BYTES;

  const jsonCheck = useMemo(() => {
    if (format !== "json" || !content.trim()) return null;
    return validateJsonWithLineCol(content);
  }, [format, content]);

  const sanitizedMarkdownHtml = useMemo(() => {
    if (format !== "markdown" || !content.trim()) return "";
    const rawHtml = marked.parse(content, { async: false, breaks: true }) as string;
    // 严格清洗：禁止 script、事件处理器、iframe、img（阻断远程图片跟踪）等任何高风险 HTML
    return DOMPurify.sanitize(rawHtml, {
      FORBID_TAGS: ["script", "style", "iframe", "object", "embed", "form", "input", "button", "img", "svg"],
      FORBID_ATTR: ["onerror", "onload", "onclick", "onmouseover", "style"],
    });
  }, [format, content]);

  if (loading) {
    return (
      <DashboardShell title="文本分享">
        <div className="py-4">
          <FormSkeleton fields={4} />
        </div>
      </DashboardShell>
    );
  }
  if (!user || !currentWs || !wid) {
    return (
      <DashboardShell title="文本分享">
        <div className="py-10 sm:py-14">
          <EmptyState kind="forbidden" title="无权访问文本分享工作台" />
        </div>
      </DashboardShell>
    );
  }

  const canWrite = currentWs.role !== "viewer";
  const statusMeta = created ? getResourceStatusMeta(created) : null;

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    if (!content.trim()) {
      setError("请输入要分享的文本内容。");
      return;
    }
    if (overLimit) {
      setError(`文本超出上限（最多 ${MAX_CHARS.toLocaleString()} 字符且不超过 ${formatBytes(MAX_BYTES)}）。`);
      return;
    }
    if (format === "json" && jsonCheck && !jsonCheck.ok) {
      setError(`${jsonCheck.message}。已保留您的原稿，请修正后再提交。`);
      return;
    }
    if (!domainId) {
      setError("请选择可用的短网址域名。");
      return;
    }

    setSubmitting(true);
    try {
      const res = await createTextResource(
        wid,
        {
          domain_id: domainId,
          format,
          content,
          ...(format === "code" ? { language } : {}),
          editable: burn ? false : editable,
          burn,
          ...(title.trim() ? { title: title.trim() } : {}),
          ...(customSlug.trim() ? { slug: customSlug.trim().toLowerCase() } : {}),
          ...(password.trim() ? { password: password.trim() } : {}),
        },
        idemKeyRef.current,
      );
      setCreated(res.data);
      idemKeyRef.current = createIdempotencyKey();
      toast.ok("文本分享已创建");
    } catch (err) {
      const detail = formatApiError(err);
      setError(detail);
      toast.danger(detail);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <DashboardShell
      title="文本分享"
      subtitle={`${currentWs.name} · 加密文本与阅后即焚`}
    >
      <div className="space-y-6">
        {created && statusMeta ? (
          <section className="dash-section border-b border-[var(--line)] pb-6">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-base font-semibold text-[var(--fg)]">
                文本分享已创建：{created.title || created.slug}
              </h2>
              <StatusBadge
                tone={statusMeta.tone}
                icon={statusMeta.icon}
                label={statusMeta.label}
                reason={statusMeta.reason}
              />
            </div>

            {statusMeta.publiclyShareable ? (
              <div className="max-w-3xl space-y-3">
                <CopyField
                  label={burn ? "阅后即焚链接（仅限读取一次）" : "公开访问链接"}
                  value={created.short_url}
                />
                <div className="flex flex-wrap gap-2">
                  <Button variant="secondary" size="sm" leadingIcon="qr" onClick={() => setQrOpen(true)}>
                    二维码
                  </Button>
                  {(() => {
                    const edgeUrl = getEdgeTestUrl(created.slug, meta);
                    return edgeUrl ? (
                      <a
                        href={edgeUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="lk-btn lk-btn-secondary lk-btn-sm no-underline"
                      >
                        网关跳转测试
                      </a>
                    ) : null;
                  })()}
                  <Link
                    to="/w/$slug/resources/$id"
                    params={{ slug: currentWs.slug, id: created.id }}
                    className="lk-btn lk-btn-ghost lk-btn-sm no-underline"
                  >
                    管理详情
                  </Link>
                </div>
              </div>
            ) : (
              <Alert tone="warn" title="安全审核中，通过前尚不可公开访问">
                审核通过前请勿将链接发送给他人；页面将自动刷新审核结果。
              </Alert>
            )}
          </section>
        ) : null}

        <div className="grid gap-8 lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)] lg:items-start">
          <form className="min-w-0 space-y-5" onSubmit={handleSubmit} noValidate>
            {error ? <Alert tone="danger">{error}</Alert> : null}

            <div className={`grid gap-3 ${format === "code" ? "sm:grid-cols-3" : "sm:grid-cols-2"}`}>
              <Field label="文本格式">
                {(props) => (
                  <Select
                    {...props}
                    value={format}
                    onChange={(e) => {
                      setFormat(e.target.value as "plain" | "markdown" | "code" | "json");
                      idemKeyRef.current = createIdempotencyKey();
                    }}
                  >
                    <option value="plain">纯文本</option>
                    <option value="markdown">Markdown</option>
                    <option value="code">代码片段</option>
                    <option value="json">JSON</option>
                  </Select>
                )}
              </Field>

              {format === "code" ? (
                <Field label="代码语言">
                  {(props) => (
                    <Select
                      {...props}
                      value={language}
                      onChange={(e) => setLanguage(e.target.value)}
                    >
                      <option value="typescript">TypeScript</option>
                      <option value="javascript">JavaScript</option>
                      <option value="go">Go</option>
                      <option value="python">Python</option>
                      <option value="sql">SQL</option>
                      <option value="bash">Shell</option>
                      <option value="yaml">YAML</option>
                    </Select>
                  )}
                </Field>
              ) : null}

              <Field label="发布域名">
                {(props) => (
                  <div className="space-y-1.5">
                    <Select
                      {...props}
                      disabled={domainsQuery.isLoading || domainsQuery.isError || shortDomains.length === 0}
                      value={domainId}
                      onChange={(e) => setDomainId(e.target.value)}
                    >
                      {shortDomains.length === 0 ? (
                        <option value="">
                          {domainsQuery.isError ? "域名加载失败" : domainsQuery.isLoading ? "加载中…" : "暂无可用短链域名"}
                        </option>
                      ) : null}
                      {shortDomains.map((d) => (
                        <option key={d.id} value={d.id}>{d.hostname}</option>
                      ))}
                    </Select>
                    {domainsQuery.isError ? (
                      <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--danger)]" role="alert">
                        <span>域名列表加载失败：{formatApiError(domainsQuery.error)}</span>
                        <button
                          type="button"
                          className="font-medium text-[var(--accent-ink)] underline underline-offset-2"
                          onClick={() => void domainsQuery.refetch()}
                        >
                          重试
                        </button>
                      </div>
                    ) : null}
                  </div>
                )}
              </Field>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="标题备注（可选）">
                {(props) => (
                  <TextInput
                    {...props}
                    placeholder="例如：接口调试样例"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                  />
                )}
              </Field>
              <Field label="自定义别名（可选）">
                {(props) => (
                  <TextInput
                    {...props}
                    placeholder="留空自动生成"
                    value={customSlug}
                    onChange={(e) => setCustomSlug(e.target.value)}
                  />
                )}
              </Field>
            </div>

            <Field
              label="正文内容"
              required
              help={`已输入 ${charCount.toLocaleString()} / ${MAX_CHARS.toLocaleString()} 字符 · ${formatBytes(byteCount)} / ${formatBytes(MAX_BYTES)}`}
            >
              {(props) => (
                <TextArea
                  {...props}
                  rows={12}
                  className="lk-mono text-sm"
                  placeholder={
                    format === "json"
                      ? '{\n  "example": true\n}'
                      : format === "markdown"
                        ? "# 标题\n\n支持 Markdown 安全预览（已禁用原生脚本与 iframe）"
                        : "在此输入或粘贴文本内容…"
                  }
                  value={content}
                  onChange={(e) => {
                    setContent(e.target.value);
                    idemKeyRef.current = createIdempotencyKey();
                  }}
                />
              )}
            </Field>

            {overLimit ? (
              <Alert tone="danger">已超出字符数或 400 KB UTF-8 字节上限，请精简后再提交。</Alert>
            ) : null}

            {jsonCheck && !jsonCheck.ok ? (
              <Alert tone="warn" title="JSON 格式有误（原稿已保留）">
                {jsonCheck.message}
              </Alert>
            ) : jsonCheck?.ok ? (
              <p className="text-xs text-[var(--ok)]">JSON 语法校验通过。</p>
            ) : null}

            <div data-active={burn ? "true" : "false"} className="dash-burn-card space-y-2.5 p-4">
              <label className="flex cursor-pointer items-start gap-2.5 text-sm text-[var(--fg)]">
                <input
                  type="checkbox"
                  className="mt-1 h-4 w-4 accent-[var(--danger)]"
                  checked={burn}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setBurn(checked);
                    if (checked) setEditable(false);
                  }}
                />
                <span>
                  <strong>启用阅后即焚</strong>（自动锁定为不可编辑、最大访问次数 1 次）
                </span>
              </label>

              {burn ? (
                <p className="pl-6 text-xs font-medium text-[var(--danger)]">
                  单次读取后原文将永久清除，无法恢复；不写入缓存、日志或历史快照。
                </p>
              ) : (
                <label className="flex cursor-pointer items-center gap-2.5 text-sm text-[var(--fg)]">
                  <input
                    type="checkbox"
                    className="h-4 w-4 accent-[var(--brand)]"
                    checked={editable}
                    onChange={(e) => setEditable(e.target.checked)}
                  />
                  <span>允许后续编辑正文</span>
                </label>
              )}
            </div>

            <Field label="访问密码（可选）" help="访客解锁后方可查看正文（阅后即焚模式需先解锁再确认消费）">
              {(props) => (
                <PasswordInput
                  {...props}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="可选，6–128 位字符"
                />
              )}
            </Field>

            <Button
              type="submit"
              variant="primary"
              fullWidth
              disabled={!canWrite || overLimit}
              pending={submitting}
              loadingLabel="创建中…"
            >
              {burn ? "创建阅后即焚分享" : "创建文本分享"}
            </Button>
            <p className="text-xs leading-relaxed text-[var(--muted)]">
              请勿直接分享生产密码、API 私钥或长期访问令牌；平台无法阻止接收方本地复制或截屏。
            </p>
          </form>

          {/* 右侧开放式安全预览区 */}
          <section className="flex min-w-0 flex-col border-t border-[var(--line)] pt-6 lg:sticky lg:top-[82px] lg:border-l lg:border-t-0 lg:pl-7 lg:pt-0">
            <header className="flex items-center justify-between border-b border-[var(--line)] pb-3">
              <h2 className="text-sm font-semibold text-[var(--fg)]">实时预览</h2>
              <span className="lk-tabular text-xs text-[var(--muted)]">
                {formatBytes(byteCount)}
              </span>
            </header>
            <div className="flex-1 overflow-auto pt-4">
              {!content.trim() ? (
                <p className="text-sm text-[var(--muted)]">输入内容后可在此实时预览效果。</p>
              ) : format === "markdown" ? (
                <div
                  className="prose max-w-none text-sm leading-relaxed text-[var(--fg)]"
                  dangerouslySetInnerHTML={{ __html: sanitizedMarkdownHtml }}
                />
              ) : (
                <pre className="lk-mono whitespace-pre-wrap break-words rounded-lg border border-[var(--line)] bg-[var(--surface-subtle)]/70 p-4 text-xs leading-relaxed text-[var(--fg)]">
                  {content}
                </pre>
              )}
            </div>
          </section>
        </div>
      </div>

      {created && qrOpen ? (
        <QrCodeModal
          open={true}
          onClose={() => setQrOpen(false)}
          shortUrl={created.short_url}
          slug={created.slug}
        />
      ) : null}
    </DashboardShell>
  );
}
