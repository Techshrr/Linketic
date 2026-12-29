import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Alert,
  Button,
  ConfirmDialog,
  DetailPanelSkeleton,
  EmptyState,
  Field,
  FormSkeleton,
  ListSkeleton,
  Select,
  Skeleton,
  StatusBadge,
  TextArea,
  TextInput,
  useFeedback,
} from "@linketic/ui";
import { MetaNote } from "../components/MetaNote";
import { SettingsLayout } from "../components/SettingsNav";
import { formatMailCategory, formatMailTemplate } from "../lib/auditLabels";
import { useStaffAuth } from "../lib/staffAuth";
import { StaffApiError, staffFetch } from "../lib/staffClient";

/* ============================================================================
 * 3. 邮件模板管理（/settings/mail-templates · 三段式宽屏工作台）
 * ============================================================================ */
interface MailTemplateItem {
  key: string;
  category: string;
  action: string;
  variables: string[];
  subject: string;
  body: string;
  cta: string;
  customized: boolean;
  updated_at?: string;
}

function escapePreviewHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function MailTemplatesPage() {
  const { staff, role } = useStaffAuth();
  const canEdit = role === "super_admin";

  const [categoryFilter, setCategoryFilter] = useState("");
  const [keyword, setKeyword] = useState("");
  const [selectedKey, setSelectedKey] = useState<string>("");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [cta, setCta] = useState("");
  const [previewMode, setPreviewMode] = useState<"html" | "text">("html");
  const [previewTheme, setPreviewTheme] = useState<"light" | "dark">("light");
  const [previewData, setPreviewData] = useState<{ subject: string; html: string; text: string } | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);
  const [feedback, setFeedback] = useFeedback<{ tone: "ok" | "warn" | "danger"; text: string }>();

  const query = useQuery({
    queryKey: ["staff", role ?? "anon", "settings-mail-templates"],
    queryFn: () => staffFetch<{ items: MailTemplateItem[] }>("/api/v1/staff/settings/mail-templates"),
    enabled: Boolean(staff),
  });

  const allItems = query.data?.items ?? [];
  const categories = useMemo(
    () => Array.from(new Set(allItems.map((i) => i.category).filter(Boolean))).sort(),
    [allItems],
  );
  const filteredItems = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    return allItems.filter((item) => {
      if (categoryFilter && item.category !== categoryFilter) return false;
      if (!q) return true;
      return (
        item.key.toLowerCase().includes(q) ||
        item.subject.toLowerCase().includes(q) ||
        formatMailTemplate(item.key).toLowerCase().includes(q)
      );
    });
  }, [allItems, categoryFilter, keyword]);

  const activeItem = useMemo(
    () => allItems.find((i) => i.key === selectedKey) ?? filteredItems[0] ?? allItems[0] ?? null,
    [allItems, filteredItems, selectedKey],
  );

  useEffect(() => {
    if (!activeItem) return;
    if (selectedKey !== activeItem.key) {
      setSelectedKey(activeItem.key);
    }
    setSubject(activeItem.subject);
    setBody(activeItem.body);
    setCta(activeItem.cta);
    setFeedback(null);
    setPreviewData(null);
  }, [activeItem?.key]); // eslint-disable-line react-hooks/exhaustive-deps

  const runPreview = async (key: string, s: string, b: string, c: string) => {
    setPreviewBusy(true);
    try {
      const res = await staffFetch<{ subject: string; html: string; text: string }>(
        `/api/v1/staff/settings/mail-templates/${encodeURIComponent(key)}/preview`,
        { method: "POST", body: JSON.stringify({ subject: s, body: b, cta: c }) },
      );
      setPreviewData(res);
    } catch (err) {
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "渲染预览失败。" });
    } finally {
      setPreviewBusy(false);
    }
  };

  useEffect(() => {
    if (!activeItem) return;
    const timer = window.setTimeout(() => {
      void runPreview(activeItem.key, subject, body, cta);
    }, 260);
    return () => window.clearTimeout(timer);
  }, [activeItem?.key, subject, body, cta]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeItem || !canEdit) return;
    setSaving(true);
    setFeedback(null);
    try {
      await staffFetch(`/api/v1/staff/settings/mail-templates/${encodeURIComponent(activeItem.key)}`, {
        method: "PUT",
        body: JSON.stringify({ subject, body, cta }),
      });
      await query.refetch();
      setFeedback({ tone: "ok", text: `已保存「${formatMailTemplate(activeItem.key)}」，新发送的邮件将立即生效。` });
    } catch (err) {
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "保存模板失败，请稍后重试。" });
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    if (!activeItem || !canEdit) return;
    setSaving(true);
    try {
      const resetItem = await staffFetch<MailTemplateItem>(
        `/api/v1/staff/settings/mail-templates/${encodeURIComponent(activeItem.key)}/reset`,
        { method: "POST", body: JSON.stringify({}) },
      );
      setSubject(resetItem.subject);
      setBody(resetItem.body);
      setCta(resetItem.cta);
      setResetOpen(false);
      await query.refetch();
      setFeedback({ tone: "ok", text: `「${formatMailTemplate(activeItem.key)}」已恢复默认文案。` });
    } catch (err) {
      setResetOpen(false);
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "恢复默认失败，请稍后重试。" });
    } finally {
      setSaving(false);
    }
  };

  const insertVar = (v: string) => {
    const token = `{${v}}`;
    setBody((prev) => `${prev}${token}`);
    if (navigator.clipboard) {
      void navigator.clipboard.writeText(token).catch(() => {});
    }
  };

  const iframeHtml = useMemo(() => {
    const raw = previewData?.html?.trim() ?? "";
    const isDark = previewTheme === "dark";
    const scheme = isDark ? "dark" : "light";

    // 与 product/mail/layout.html 100% 同步的亮/暗双主题强制样式（确保后台切换器不受系统偏好限制）
    const themeOverrideCss = isDark
      ? `<style>
          :root { color-scheme: dark !important; }
          html, body, .lk-body { background-color: #09090b !important; color: #fafafa !important; margin: 0 !important; padding: 0 !important; }
          .lk-card { background-color: #111113 !important; border-color: #27272a !important; }
          .lk-accent-bar { background-color: #3b82f6 !important; }
          .lk-header-cell { border-bottom-color: #27272a !important; }
          .lk-brand { color: #fafafa !important; }
          .lk-brand-glyph { stroke: #60a5fa !important; }
          .lk-kind-label { color: #a1a1aa !important; }
          .lk-title { color: #fafafa !important; }
          .lk-text { color: #d4d4d8 !important; }
          .lk-btn { background-color: #3b82f6 !important; border-color: #60a5fa !important; }
          .lk-btn-link { background-color: #3b82f6 !important; color: #ffffff !important; }
          .lk-fallback-card { background-color: #18181b !important; border-color: #27272a !important; }
          .lk-fallback-heading { color: #a1a1aa !important; }
          .lk-fallback-link { color: #93c5fd !important; }
          .lk-footer-wrap { background-color: #0d0d0f !important; border-top-color: #27272a !important; }
          .lk-footer { color: #a1a1aa !important; }
          .lk-footer-link { color: #e4e4e7 !important; }
          .lk-footer-muted { color: #a1a1aa !important; }
        </style>`
      : `<style>
          :root { color-scheme: light !important; }
          html, body, .lk-body { background-color: #f4f6fa !important; color: #0b1220 !important; margin: 0 !important; padding: 0 !important; }
          .lk-card { background-color: #ffffff !important; border-color: #e2e8f0 !important; }
          .lk-accent-bar { background-color: #2563eb !important; }
          .lk-header-cell { border-bottom-color: #eef2f6 !important; }
          .lk-brand { color: #111827 !important; }
          .lk-brand-glyph { stroke: #2563eb !important; }
          .lk-kind-label { color: #52525b !important; }
          .lk-title { color: #0b1220 !important; }
          .lk-text { color: #334155 !important; }
          .lk-btn { background-color: #2563eb !important; border-color: #2563eb !important; }
          .lk-btn-link { background-color: #2563eb !important; color: #ffffff !important; }
          .lk-fallback-card { background-color: #f8fafc !important; border-color: #e2e8f0 !important; }
          .lk-fallback-heading { color: #52525b !important; }
          .lk-fallback-link { color: #1d4ed8 !important; }
          .lk-footer-wrap { background-color: #f8fafc !important; border-top-color: #eef2f6 !important; }
          .lk-footer { color: #475569 !important; }
          .lk-footer-link { color: #0b1220 !important; }
          .lk-footer-muted { color: #52525b !important; }
        </style>`;

    // 如果后端已使用新版 product/mail/layout.html 渲染，直接注入主题强覆盖以保障实时双主题切换
    if (raw && raw.includes("lk-card") && /<html[\s>]/i.test(raw)) {
      if (/<\/head>/i.test(raw)) {
        return raw.replace(/<\/head>/i, `${themeOverrideCss}</head>`);
      }
      if (/<head[\s>]/i.test(raw)) {
        return raw.replace(/<head([^>]*)>/i, `<head$1>${themeOverrideCss}`);
      }
      return raw.replace(/<html([^>]*)>/i, `<html$1><head>${themeOverrideCss}</head>`);
    }

    // 回落/初载阶段：1:1 复刻 product/mail/layout.html 旗舰信纸壳
    const safeSubject = escapePreviewHtml((previewData?.subject || subject || "邮件标题预览").trim());
    const safeBody = escapePreviewHtml(body || "正在生成邮件预览…");
    const safeCta = escapePreviewHtml((cta || "前往查看").trim());
    const sampleUrl = "https://app.example.com/action/preview";

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="${scheme}">
  <style>
    body, table, td, p, a, h1 { -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%; }
    table, td { mso-table-lspace: 0pt; mso-table-rspace: 0pt; }
  </style>
  ${themeOverrideCss}
</head>
<body class="lk-body" style="margin:0;padding:0;background-color:${isDark ? "#09090b" : "#f4f6fa"};color:${isDark ? "#fafafa" : "#0b1220"};font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Hiragino Sans GB','Microsoft YaHei','Noto Sans CJK SC',Arial,sans-serif;font-size:15px;line-height:1.75;-webkit-font-smoothing:antialiased;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" class="lk-body" style="width:100%;">
    <tr>
      <td align="center" style="padding:28px 14px;">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" class="lk-card" style="width:100%;max-width:560px;background-color:${isDark ? "#111113" : "#ffffff"};border:1px solid ${isDark ? "#27272a" : "#e2e8f0"};border-radius:12px;border-collapse:separate;overflow:hidden;text-align:left;">
          <tr>
            <td class="lk-accent-bar" height="3" style="height:3px;line-height:3px;font-size:0;background-color:${isDark ? "#3b82f6" : "#2563eb"};">&nbsp;</td>
          </tr>
          <tr>
            <td style="padding:28px 30px 24px 30px;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
                <tr>
                  <td class="lk-header-cell" style="padding:0 0 18px 0;border-bottom:1px solid ${isDark ? "#27272a" : "#eef2f6"};">
                    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
                      <tr>
                        <td align="left" valign="middle" style="padding:0;">
                          <table role="presentation" cellspacing="0" cellpadding="0" border="0">
                            <tr>
                              <td valign="middle" style="padding:0 8px 0 0;line-height:0;">
                                <svg class="lk-brand-glyph" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="${isDark ? "#60a5fa" : "#2563eb"}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
                                  <path d="M9.5 14.5 14.5 9.5" />
                                  <path d="M11 7.2 12.6 5.6a3.9 3.9 0 0 1 5.5 5.5L16.5 12.7" />
                                  <path d="M13 16.8 11.4 18.4a3.9 3.9 0 0 1-5.5-5.5l1.6-1.6" />
                                </svg>
                              </td>
                              <td valign="middle" style="padding:0;">
                                <span class="lk-brand" style="display:inline-block;font-size:15px;font-weight:700;letter-spacing:-0.02em;line-height:1.4;">Linketic</span>
                              </td>
                            </tr>
                          </table>
                        </td>
                        <td align="right" valign="middle" style="padding:0;">
                          <span class="lk-kind-label" style="display:inline-block;font-size:12px;font-weight:500;line-height:1.2;letter-spacing:0.02em;white-space:nowrap;">系统通知</span>
                        </td>
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>

              <h1 class="lk-title" style="margin:24px 0 12px 0;font-size:22px;font-weight:700;line-height:1.35;letter-spacing:-0.02em;">${safeSubject}</h1>

              <p class="lk-text" style="margin:0 0 26px 0;font-size:15px;line-height:1.75;white-space:pre-line;">${safeBody}</p>

              <table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:0 0 24px 0;">
                <tr>
                  <td align="center" class="lk-btn" style="border-radius:8px;background-color:${isDark ? "#3b82f6" : "#2563eb"};">
                    <a href="${sampleUrl}" target="_blank" rel="noopener noreferrer" class="lk-btn-link" style="display:inline-block;padding:12px 26px;font-size:14px;font-weight:600;line-height:1.25;letter-spacing:0.01em;background-color:${isDark ? "#3b82f6" : "#2563eb"};color:#ffffff;text-decoration:none;border-radius:8px;">${safeCta}</a>
                  </td>
                </tr>
              </table>

              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" class="lk-fallback-card" style="width:100%;border:1px solid ${isDark ? "#27272a" : "#e2e8f0"};border-radius:8px;">
                <tr>
                  <td style="padding:14px 16px;">
                    <p class="lk-fallback-heading" style="margin:0 0 6px 0;font-size:12px;font-weight:500;line-height:1.5;">如果按钮无法打开，请复制以下链接到浏览器访问：</p>
                    <p style="margin:0;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace;font-size:12px;line-height:1.6;overflow-wrap:anywhere;word-break:break-all;">
                      <a href="${sampleUrl}" target="_blank" rel="noopener noreferrer" class="lk-fallback-link" style="text-decoration:underline;word-break:break-all;">${sampleUrl}</a>
                    </p>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td class="lk-footer-wrap" style="padding:18px 30px 22px 30px;border-top:1px solid ${isDark ? "#27272a" : "#eef2f6"};">
              <p class="lk-footer" style="margin:0 0 6px 0;font-size:12px;line-height:1.65;">
                此邮件由系统自动发送，如需帮助请前往&nbsp;<a href="${sampleUrl}" target="_blank" rel="noopener noreferrer" class="lk-footer-link" style="font-weight:500;text-decoration:underline;">帮助与支持</a>
              </p>
              <p class="lk-footer-muted" style="margin:0;font-size:12px;line-height:1.65;">
                请核对浏览器地址栏域名，我们不会在邮件中索要您的密码。
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
  }, [previewData?.html, previewData?.subject, previewTheme, subject, body, cta]);

  return (
    <SettingsLayout title="邮件模板" subtitle={`编辑并预览 ${allItems.length || 42} 套中文事务邮件`}>
      <div className="space-y-4">
        {!canEdit ? <MetaNote badge="只读模式">当前角色仅可浏览与预览模板，修改或恢复默认需超级管理员权限。</MetaNote> : null}
        {feedback ? <Alert tone={feedback.tone}>{feedback.text}</Alert> : null}

        {query.isError ? (
          <div className="adm-panel p-8">
            <EmptyState
              kind={query.error instanceof StaffApiError && query.error.status === 403 ? "forbidden" : "error"}
              title="无法加载邮件模板"
              description={query.error instanceof Error ? query.error.message : "请重试。"}
            />
          </div>
        ) : query.isLoading ? (
          <div className="adm-tpl-grid" role="status" aria-label="正在加载邮件模板">
            <span className="sr-only">正在加载…</span>
            <section className="adm-panel p-4"><ListSkeleton rows={7} showAvatar={false} /></section>
            <section className="adm-panel p-5"><FormSkeleton fields={4} /></section>
            <section className="adm-panel p-5"><DetailPanelSkeleton /></section>
          </div>
        ) : (
          <div className="adm-tpl-grid">
            {/* 左栏：42 套模板列表 */}
            <aside className="adm-panel flex max-h-[760px] flex-col overflow-hidden">
              <div className="space-y-2 border-b border-[var(--line)] p-3">
                <TextInput
                  type="search"
                  aria-label="搜索模板"
                  placeholder="搜索模板键或主题…"
                  value={keyword}
                  onChange={(e) => setKeyword(e.target.value)}
                />
                <Select aria-label="按分类筛选" value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value)}>
                  <option value="">全部分类（{allItems.length}）</option>
                  {categories.map((cat) => (
                    <option key={cat} value={cat}>{formatMailCategory(cat)}</option>
                  ))}
                </Select>
              </div>
              <div className="flex-1 divide-y divide-[var(--line)] overflow-y-auto">
                {filteredItems.map((item) => {
                  const active = activeItem?.key === item.key;
                  return (
                    <button
                      key={item.key}
                      type="button"
                      onClick={() => setSelectedKey(item.key)}
                      className={`w-full px-3.5 py-2.5 text-left transition-colors ${
                        active ? "adm-row-selected" : "adm-row-hover"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-xs font-semibold text-[var(--fg)]">
                          {formatMailTemplate(item.key)}
                        </span>
                        {item.customized ? <StatusBadge tone="brand" label="已自定义" dot={false} /> : null}
                      </div>
                      <div className="mt-0.5 truncate text-xs text-[var(--muted)]">{item.subject}</div>
                      <div className="lk-mono mt-0.5 truncate text-[11px] text-[var(--muted)] opacity-75">
                        {formatMailCategory(item.category)} · {item.key}
                      </div>
                    </button>
                  );
                })}
              </div>
            </aside>

            {/* 中栏：编辑器 */}
            <form className="adm-panel space-y-4 p-5" onSubmit={handleSave} noValidate>
              {activeItem ? (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--line)] pb-3">
                    <div>
                      <h2 className="text-sm font-semibold text-[var(--fg)]">
                        {formatMailTemplate(activeItem.key)}
                      </h2>
                      <p className="text-xs text-[var(--muted)]">
                        分类：{formatMailCategory(activeItem.category)} · 模板编码：<span className="lk-mono">{activeItem.key}</span>
                      </p>
                    </div>
                    <StatusBadge tone={activeItem.customized ? "brand" : "neutral"} label={activeItem.customized ? "已自定义" : "系统默认"} dot={false} />
                  </div>

                  <div className="space-y-1.5">
                    <span className="text-xs font-medium text-[var(--muted)]">可用变量（点击追加至正文并复制）</span>
                    <div className="flex flex-wrap gap-1.5">
                      {activeItem.variables.length === 0 ? (
                        <span className="text-xs text-[var(--muted)]">无占位变量</span>
                      ) : (
                        activeItem.variables.map((v) => (
                          <button key={v} type="button" className="adm-var-chip" onClick={() => insertVar(v)}>
                            {`{${v}}`}
                          </button>
                        ))
                      )}
                    </div>
                  </div>

                  <Field label="邮件主题（须保留模板必填变量，不可换行）" required>
                    {(props) => <TextInput {...props} disabled={!canEdit} value={subject} onChange={(e) => setSubject(e.target.value)} />}
                  </Field>

                  <Field label="正文内容（简体中文）" required>
                    {(props) => <TextArea {...props} rows={10} disabled={!canEdit} value={body} onChange={(e) => setBody(e.target.value)} />}
                  </Field>

                  <Field label="按钮文案（CTA）" required>
                    {(props) => <TextInput {...props} disabled={!canEdit} value={cta} onChange={(e) => setCta(e.target.value)} />}
                  </Field>

                  {canEdit ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--line)] pt-4">
                      <Button size="sm" variant="secondary" disabled={!activeItem.customized || saving} onClick={() => setResetOpen(true)}>
                        恢复默认文案
                      </Button>
                      <Button type="submit" size="sm" variant="primary" pending={saving} loadingLabel="保存中…">
                        保存覆盖模板
                      </Button>
                    </div>
                  ) : null}
                </>
              ) : (
                <p className="py-12 text-center text-sm text-[var(--muted)]">请从左侧选择模板。</p>
              )}
            </form>

            {/* 右栏：安全沙箱实时预览 */}
            <section className="adm-panel flex flex-col overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--line)] px-4 py-3">
                <div className="lk-segmented lk-segmented-sm" role="tablist" aria-label="邮件预览模式">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={previewMode === "html"}
                    className="lk-segmented-item"
                    onClick={() => setPreviewMode("html")}
                  >
                    HTML 预览
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={previewMode === "text"}
                    className="lk-segmented-item"
                    onClick={() => setPreviewMode("text")}
                  >
                    纯文本
                  </button>
                </div>
                {previewMode === "html" ? (
                  <div className="lk-segmented lk-segmented-sm" role="tablist" aria-label="预览明暗主题">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={previewTheme === "light"}
                      className="lk-segmented-item"
                      onClick={() => setPreviewTheme("light")}
                    >
                      亮色
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={previewTheme === "dark"}
                      className="lk-segmented-item"
                      onClick={() => setPreviewTheme("dark")}
                    >
                      暗色
                    </button>
                  </div>
                ) : null}
              </div>

              <div className="border-b border-[var(--line)] bg-[var(--surface-subtle)] px-4 py-2 text-xs text-[var(--muted)]">
                主题预览：<strong className="text-[var(--fg)]">{previewData?.subject ?? subject}</strong>
                {previewBusy ? <span className="ml-2">渲染中…</span> : null}
              </div>

              {previewMode === "html" ? (
                <iframe
                  title="邮件 HTML 预览"
                  sandbox=""
                  srcDoc={iframeHtml}
                  className={`min-h-[560px] w-full flex-1 border-0 ${previewTheme === "dark" ? "bg-[#09090b]" : "bg-[#f4f6fa]"}`}
                />
              ) : (
                <pre className="min-h-[560px] flex-1 overflow-auto whitespace-pre-wrap p-4 font-mono text-xs leading-relaxed text-[var(--fg)]">
                  {previewData?.text ?? ""}
                </pre>
              )}
            </section>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={resetOpen}
        onOpenChange={setResetOpen}
        title="确认恢复默认模板"
        targetName={activeItem?.key}
        description="将清除数据库中的自定义覆盖并恢复为系统内置默认中文模板。"
        reversible={true}
        confirmLabel="恢复默认"
        pending={saving}
        onConfirm={() => void handleReset()}
      />
    </SettingsLayout>
  );
}

/* ============================================================================
 * 4. 套餐与定价设置（/settings/plans）
 * ============================================================================ */
interface PlanItem {
  id: string;
  tier: string;
  revision: number;
  limits: Record<string, number | boolean | null>;
  prices: {
    CNY?: { month?: number; year?: number };
    USD?: { month?: number; year?: number };
  };
  workspace_count: number;
  published_at?: string;
}

const PLAN_LABELS: Record<string, string> = {
  free: "免费版",
  lite: "轻量版",
  pro: "专业版",
  business: "商业版",
  enterprise: "企业定制版",
};

type ByteUnit = "MB" | "GB" | "TB";

const BYTE_MULTIPLIER: Record<ByteUnit, number> = {
  MB: 1_000_000,
  GB: 1_000_000_000,
  TB: 1_000_000_000_000,
};

function bytesToReadable(bytes: number): { value: string; unit: ByteUnit } {
  if (!Number.isFinite(bytes) || bytes <= 0) return { value: "0", unit: "GB" };
  if (bytes >= BYTE_MULTIPLIER.TB && bytes % BYTE_MULTIPLIER.TB === 0) {
    return { value: String(bytes / BYTE_MULTIPLIER.TB), unit: "TB" };
  }
  if (bytes >= BYTE_MULTIPLIER.GB && (bytes % BYTE_MULTIPLIER.GB === 0 || bytes >= 10 * BYTE_MULTIPLIER.GB)) {
    const num = bytes / BYTE_MULTIPLIER.GB;
    return { value: Number.isInteger(num) ? String(num) : num.toFixed(2).replace(/\.?0+$/, ""), unit: "GB" };
  }
  if (bytes >= BYTE_MULTIPLIER.MB) {
    const num = bytes / BYTE_MULTIPLIER.MB;
    return { value: Number.isInteger(num) ? String(num) : num.toFixed(2).replace(/\.?0+$/, ""), unit: "MB" };
  }
  const num = bytes / BYTE_MULTIPLIER.MB;
  return { value: num.toFixed(3).replace(/\.?0+$/, ""), unit: "MB" };
}

function readableToBytes(rawValue: string, unit: ByteUnit): number {
  const num = Number(rawValue);
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.round(num * BYTE_MULTIPLIER[unit]);
}

const LIMIT_FIELDS: Array<{ key: string; label: string; unit: string; isBytes?: boolean }> = [
  { key: "creations", label: "月创建配额（条）", unit: "条 / 月" },
  { key: "bytes_stored", label: "存储容量上限", unit: "GB", isBytes: true },
  { key: "bytes_file", label: "单文件上限", unit: "MB", isBytes: true },
  { key: "bytes_egress", label: "月出站流量", unit: "GB", isBytes: true },
  { key: "domains", label: "自定义域名（个）", unit: "个" },
  { key: "bio", label: "个人主页（个）", unit: "个" },
  { key: "days", label: "统计保留（天）", unit: "天" },
  { key: "seats", label: "团队席位（人）", unit: "人" },
  { key: "rpm", label: "API 速率（次/分）", unit: "次 / 分钟" },
];

function getPlanRevision(p: PlanItem): number {
  const raw =
    (p as PlanItem & { version?: number }).revision ??
    (p as PlanItem & { version?: number }).version;
  return typeof raw === "number" && Number.isFinite(raw) ? raw : 1;
}

function getPlanWorkspaceCount(p: PlanItem): number {
  const raw =
    (p as PlanItem & { active_workspaces?: number }).workspace_count ??
    (p as PlanItem & { active_workspaces?: number }).active_workspaces;
  return typeof raw === "number" && Number.isFinite(raw) ? raw : 0;
}

const BOOL_CAPS: Array<{ key: string; label: string; desc: string }> = [
  { key: "smart", label: "智能路由规则", desc: "支持地区/设备/语言条件分流" },
  { key: "hide_brand", label: "隐藏品牌标识", desc: "允许在公开页隐藏平台角标" },
  { key: "csv", label: "CSV 批量导出", desc: "允许导出统计明细与审计表格" },
];

function minorToYuan(val: number | undefined): string {
  if (typeof val !== "number" || !Number.isFinite(val)) return "";
  return (val / 100).toString();
}

function yuanToMinor(raw: string): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.round(num * 100);
}

interface BillingConfigData {
  usd_to_cny_rate: number;
  annual_discount_pct: number;
  invoice_prefix_format: string;
  invoice_next_number: number;
  invoice_due_hours: number;
  invoice_reminder_before_hours: number;
  invoice_auto_cancel_days: number;
  personal_workspace_prefix: string;
  external_status_url: string;
}

const DEFAULT_BILLING_CONFIG: BillingConfigData = {
  usd_to_cny_rate: 7.2,
  annual_discount_pct: 80,
  invoice_prefix_format: "INV-{YYYY}{MM}-",
  invoice_next_number: 10001,
  invoice_due_hours: 72,
  invoice_reminder_before_hours: 24,
  invoice_auto_cancel_days: 7,
  personal_workspace_prefix: "p-",
  external_status_url: "",
};

function roundPrice2(val: number): string {
  if (!Number.isFinite(val) || val < 0) return "0";
  return (Math.round(val * 100) / 100).toFixed(2).replace(/\.00$/, "");
}

export function PlansSettingsPage() {
  const { staff, role } = useStaffAuth();
  const canEdit = role === "super_admin";
  const canViewBillingCfg = role === "super_admin" || role === "finance";

  const [selectedId, setSelectedId] = useState("");
  const [limitsDraft, setLimitsDraft] = useState<Record<string, number | boolean | null>>({});
  const [byteUnits, setByteUnits] = useState<Record<string, ByteUnit>>({
    bytes_stored: "GB",
    bytes_file: "MB",
    bytes_egress: "GB",
  });
  const [byteValues, setByteValues] = useState<Record<string, string>>({});
  const [cnyMonth, setCnyMonth] = useState("0");
  const [cnyYear, setCnyYear] = useState("0");
  const [usdMonth, setUsdMonth] = useState("0");
  const [usdYear, setUsdYear] = useState("0");
  const [saving, setSaving] = useState(false);

  // 汇率、年付折扣与账单编号设置
  const [billingCfgOpen, setBillingCfgOpen] = useState(false);
  const [billingCfg, setBillingCfg] = useState<BillingConfigData>(DEFAULT_BILLING_CONFIG);
  const [savingBillingCfg, setSavingBillingCfg] = useState(false);

  const [feedback, setFeedback] = useFeedback<{ tone: "ok" | "warn" | "danger"; text: string }>();

  const query = useQuery({
    queryKey: ["staff", role ?? "anon", "settings-plans"],
    queryFn: () => staffFetch<{ items: PlanItem[] }>("/api/v1/staff/settings/plans"),
    enabled: Boolean(staff),
  });

  const billingCfgQuery = useQuery({
    queryKey: ["staff", role ?? "anon", "settings-billing-config"],
    queryFn: () => staffFetch<Partial<BillingConfigData>>("/api/v1/staff/settings/billing-config"),
    enabled: Boolean(staff) && canViewBillingCfg,
  });

  useEffect(() => {
    if (!billingCfgQuery.data) return;
    setBillingCfg((prev) => ({
      ...prev,
      ...billingCfgQuery.data,
      usd_to_cny_rate:
        Number(billingCfgQuery.data?.usd_to_cny_rate) > 0
          ? Number(billingCfgQuery.data.usd_to_cny_rate)
          : prev.usd_to_cny_rate,
      annual_discount_pct:
        Number(billingCfgQuery.data?.annual_discount_pct) > 0
          ? Number(billingCfgQuery.data.annual_discount_pct)
          : prev.annual_discount_pct,
    }));
  }, [billingCfgQuery.data]);

  const items = query.data?.items ?? [];
  const activePlan = items.find((p) => p.id === selectedId) ?? items[0] ?? null;

  useEffect(() => {
    if (!activePlan) return;
    if (selectedId !== activePlan.id) setSelectedId(activePlan.id);
    setLimitsDraft({ ...activePlan.limits });
    const nextUnits: Record<string, ByteUnit> = {};
    const nextValues: Record<string, string> = {};
    for (const k of ["bytes_stored", "bytes_file", "bytes_egress"] as const) {
      const raw = activePlan.limits[k];
      if (typeof raw === "number" && Number.isFinite(raw)) {
        const parsed = bytesToReadable(raw);
        nextUnits[k] = parsed.unit;
        nextValues[k] = parsed.value;
      } else {
        nextUnits[k] = k === "bytes_file" ? "MB" : "GB";
        nextValues[k] = "";
      }
    }
    setByteUnits(nextUnits);
    setByteValues(nextValues);
    setCnyMonth(minorToYuan(activePlan.prices?.CNY?.month));
    setCnyYear(minorToYuan(activePlan.prices?.CNY?.year));
    setUsdMonth(minorToYuan(activePlan.prices?.USD?.month));
    setUsdYear(minorToYuan(activePlan.prices?.USD?.year));
    setFeedback(null);
  }, [activePlan?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // 年付价格防呆校验：若月付 > 0，则年付必须介于 月付 ~ 月付*12 之间
  const priceValidationError = useMemo(() => {
    const cm = Number(cnyMonth) || 0;
    const cy = Number(cnyYear) || 0;
    const um = Number(usdMonth) || 0;
    const uy = Number(usdYear) || 0;
    if (cm > 0 && (cy < cm || cy > cm * 12)) {
      return `CNY 年付价（¥${cy}）异常：应介于月付价 ¥${cm} 与 12 倍月付 ¥${roundPrice2(cm * 12)} 之间。`;
    }
    if (um > 0 && (uy < um || uy > um * 12)) {
      return `USD 年付价（$${uy}）异常：应介于月付价 $${um} 与 12 倍月付 $${roundPrice2(um * 12)} 之间。`;
    }
    return null;
  }, [cnyMonth, cnyYear, usdMonth, usdYear]);

  const handleSaveBillingConfig = async (e: FormEvent) => {
    e.preventDefault();
    if (!canEdit) return;
    if (billingCfg.usd_to_cny_rate <= 0) {
      setFeedback({ tone: "warn", text: "USD → CNY 基准汇率必须大于 0。" });
      return;
    }
    if (billingCfg.annual_discount_pct < 50 || billingCfg.annual_discount_pct > 100) {
      setFeedback({ tone: "warn", text: "默认年付折扣百分比需在 50%–100% 之间。" });
      return;
    }
    setSavingBillingCfg(true);
    setFeedback(null);
    try {
      // 显式构造 9 个可写白名单字段，严禁透传只读的 version 与 updated_at
      const payload = {
        usd_to_cny_rate: Number(billingCfg.usd_to_cny_rate),
        annual_discount_pct: Math.round(Number(billingCfg.annual_discount_pct)),
        invoice_prefix_format: String(billingCfg.invoice_prefix_format ?? "").trim(),
        invoice_next_number: Math.round(Number(billingCfg.invoice_next_number)),
        invoice_due_hours: Math.round(Number(billingCfg.invoice_due_hours)),
        invoice_reminder_before_hours: Math.round(Number(billingCfg.invoice_reminder_before_hours)),
        invoice_auto_cancel_days: Math.round(Number(billingCfg.invoice_auto_cancel_days)),
        personal_workspace_prefix: String(billingCfg.personal_workspace_prefix ?? "").trim(),
        external_status_url: String(billingCfg.external_status_url ?? "").trim(),
      };
      await staffFetch("/api/v1/staff/settings/billing-config", {
        method: "PUT",
        body: JSON.stringify(payload),
      });
      await billingCfgQuery.refetch();
      setFeedback({ tone: "ok", text: "汇率、年付折扣与账单编号设置已保存生效。" });
    } catch (err) {
      setFeedback({
        tone: "danger",
        text: err instanceof Error ? err.message : "保存计费全局配置失败。",
      });
    } finally {
      setSavingBillingCfg(false);
    }
  };

  const applyAnnualDiscount = () => {
    const ratio = (billingCfg.annual_discount_pct || 80) / 100;
    const cm = Number(cnyMonth) || 0;
    const um = Number(usdMonth) || 0;
    if (cm > 0) setCnyYear(roundPrice2(cm * 12 * ratio));
    if (um > 0) setUsdYear(roundPrice2(um * 12 * ratio));
    setFeedback({
      tone: "ok",
      text: `已按 ${billingCfg.annual_discount_pct}% 折扣联动填充年付价格（点击「保存套餐配置」后生效）。`,
    });
  };

  const applyCnyToUsd = () => {
    const rate = billingCfg.usd_to_cny_rate || 7.2;
    const cm = Number(cnyMonth) || 0;
    const cy = Number(cnyYear) || 0;
    if (cm > 0) setUsdMonth(roundPrice2(cm / rate));
    if (cy > 0) setUsdYear(roundPrice2(cy / rate));
    setFeedback({
      tone: "ok",
      text: `已按汇率 1 USD = ${rate} CNY 自动换算美元价格。`,
    });
  };

  const applyUsdToCny = () => {
    const rate = billingCfg.usd_to_cny_rate || 7.2;
    const um = Number(usdMonth) || 0;
    const uy = Number(usdYear) || 0;
    if (um > 0) setCnyMonth(roundPrice2(um * rate));
    if (uy > 0) setCnyYear(roundPrice2(uy * rate));
    setFeedback({
      tone: "ok",
      text: `已按汇率 1 USD = ${rate} CNY 自动换算人民币价格。`,
    });
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!activePlan || !canEdit) return;
    if (priceValidationError) {
      setFeedback({ tone: "danger", text: priceValidationError });
      return;
    }
    setSaving(true);
    setFeedback(null);
    try {
      const prices =
        activePlan.tier === "enterprise" && !cnyMonth && !usdMonth
          ? {}
          : {
              CNY: { month: yuanToMinor(cnyMonth), year: yuanToMinor(cnyYear) },
              USD: { month: yuanToMinor(usdMonth), year: yuanToMinor(usdYear) },
            };
      await staffFetch(`/api/v1/staff/settings/plans/${encodeURIComponent(activePlan.id)}`, {
        method: "PUT",
        body: JSON.stringify({ limits: limitsDraft, prices }),
      });
      await query.refetch();
      setFeedback({ tone: "ok", text: `「${PLAN_LABELS[activePlan.tier] ?? activePlan.tier}」套餐配置已保存。` });
    } catch (err) {
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "保存套餐失败，请稍后重试。" });
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsLayout
      title="套餐与定价"
      subtitle={
        items.length > 0
          ? `管理 ${items.length} 档套餐配额、功能开关与价格`
          : "管理套餐配额、功能开关与价格"
      }
    >
      <div className="space-y-5">
        {!canEdit ? <MetaNote badge="只读模式">当前角色仅可查看，调整套餐配额与价格需超级管理员权限。</MetaNote> : null}
        {feedback ? <Alert tone={feedback.tone}>{feedback.text}</Alert> : null}

        {/* 汇率、年付折扣与账单编号全局设置（仅 finance / super_admin 可见，避免 ops 静默吃 403 或看到假默认值） */}
        {canViewBillingCfg ? (
        <section className="adm-panel overflow-hidden">
          <button
            type="button"
            className="flex w-full items-center justify-between gap-3 px-5 py-3.5 text-left transition-colors hover:bg-[var(--surface-subtle)]"
            onClick={() => setBillingCfgOpen((v) => !v)}
            aria-expanded={billingCfgOpen}
          >
            <div>
              <h2 className="text-sm font-semibold text-[var(--fg)]">
                汇率、年付折扣与账单编号设置
              </h2>
              <p className="mt-0.5 text-xs text-[var(--muted)]">
                当前汇率：1 USD = {billingCfg.usd_to_cny_rate} CNY · 默认年付 {billingCfg.annual_discount_pct}% · 账单前缀 {billingCfg.invoice_prefix_format}
              </p>
            </div>
            <span className="shrink-0 text-xs font-medium text-[var(--brand)]">
              {billingCfgOpen ? "收起设置" : "展开编辑"}
            </span>
          </button>

          {billingCfgOpen ? (
            <form
              className="space-y-4 border-t border-[var(--line)] p-5"
              onSubmit={handleSaveBillingConfig}
              noValidate
            >
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                <Field label="USD → CNY 基准汇率" help="如 7.20，用于一键双币种换算">
                  {(props) => (
                    <TextInput
                      {...props}
                      type="number"
                      step="0.01"
                      min="0.01"
                      disabled={!canEdit}
                      value={String(billingCfg.usd_to_cny_rate)}
                      onChange={(e) =>
                        setBillingCfg((prev) => ({
                          ...prev,
                          usd_to_cny_rate: Number(e.target.value) || 0,
                        }))
                      }
                    />
                  )}
                </Field>
                <Field label="默认年付折扣（%）" help="如填 80 表示按 8 折计算年付">
                  {(props) => (
                    <TextInput
                      {...props}
                      type="number"
                      step="1"
                      min="1"
                      max="100"
                      disabled={!canEdit}
                      value={String(billingCfg.annual_discount_pct)}
                      onChange={(e) =>
                        setBillingCfg((prev) => ({
                          ...prev,
                          annual_discount_pct: Number(e.target.value) || 0,
                        }))
                      }
                    />
                  )}
                </Field>
                <Field label="账单编号前缀模板" help="支持 {YYYY} 与 {MM} 变量">
                  {(props) => (
                    <TextInput
                      {...props}
                      className="font-mono"
                      disabled={!canEdit}
                      value={billingCfg.invoice_prefix_format}
                      onChange={(e) =>
                        setBillingCfg((prev) => ({
                          ...prev,
                          invoice_prefix_format: e.target.value,
                        }))
                      }
                      placeholder="INV-{YYYY}{MM}-"
                    />
                  )}
                </Field>
                <Field label="下一起始编号" help="只允许向前调大防重号">
                  {(props) => (
                    <TextInput
                      {...props}
                      type="number"
                      min="1"
                      step="1"
                      disabled={!canEdit}
                      value={String(billingCfg.invoice_next_number)}
                      onChange={(e) =>
                        setBillingCfg((prev) => ({
                          ...prev,
                          invoice_next_number: Math.max(1, Math.floor(Number(e.target.value) || 1)),
                        }))
                      }
                    />
                  )}
                </Field>
                <Field label="未付账单过期小时数">
                  {(props) => (
                    <TextInput
                      {...props}
                      type="number"
                      min="1"
                      disabled={!canEdit}
                      value={String(billingCfg.invoice_due_hours)}
                      onChange={(e) =>
                        setBillingCfg((prev) => ({
                          ...prev,
                          invoice_due_hours: Math.max(1, Math.floor(Number(e.target.value) || 1)),
                        }))
                      }
                    />
                  )}
                </Field>
                <Field label="到期前提醒小时数">
                  {(props) => (
                    <TextInput
                      {...props}
                      type="number"
                      min="1"
                      disabled={!canEdit}
                      value={String(billingCfg.invoice_reminder_before_hours)}
                      onChange={(e) =>
                        setBillingCfg((prev) => ({
                          ...prev,
                          invoice_reminder_before_hours: Math.max(1, Math.floor(Number(e.target.value) || 1)),
                        }))
                      }
                    />
                  )}
                </Field>
                <Field label="逾期自动取消天数">
                  {(props) => (
                    <TextInput
                      {...props}
                      type="number"
                      min="1"
                      disabled={!canEdit}
                      value={String(billingCfg.invoice_auto_cancel_days)}
                      onChange={(e) =>
                        setBillingCfg((prev) => ({
                          ...prev,
                          invoice_auto_cancel_days: Math.max(1, Math.floor(Number(e.target.value) || 1)),
                        }))
                      }
                    />
                  )}
                </Field>
                <Field label="新建个人空间默认前缀" help="默认 p-，可改为 u- / ws- 或留空">
                  {(props) => (
                    <TextInput
                      {...props}
                      className="font-mono"
                      disabled={!canEdit}
                      value={billingCfg.personal_workspace_prefix}
                      onChange={(e) =>
                        setBillingCfg((prev) => ({
                          ...prev,
                          personal_workspace_prefix: e.target.value,
                        }))
                      }
                      placeholder="p-"
                    />
                  )}
                </Field>
                <Field
                  label="外接独立状态页 URL"
                  help="可选，如 https://status.yourdomain.com，留空使用内置客户视角状态页"
                >
                  {(props) => (
                    <TextInput
                      {...props}
                      type="url"
                      disabled={!canEdit}
                      value={billingCfg.external_status_url}
                      onChange={(e) =>
                        setBillingCfg((prev) => ({
                          ...prev,
                          external_status_url: e.target.value,
                        }))
                      }
                      placeholder="https://status.yourdomain.com"
                    />
                  )}
                </Field>
              </div>
              {canEdit ? (
                <div className="flex justify-end border-t border-[var(--line)] pt-3">
                  <Button
                    type="submit"
                    size="sm"
                    variant="primary"
                    pending={savingBillingCfg}
                    loadingLabel="保存中…"
                  >
                    保存计费与编号设置
                  </Button>
                </div>
              ) : null}
            </form>
          ) : null}
        </section>
        ) : null}

        {query.isError ? (
          <div className="adm-panel p-8">
            <EmptyState
              kind={query.error instanceof StaffApiError && query.error.status === 403 ? "forbidden" : "error"}
              title="无法加载套餐配置"
              description={query.error instanceof Error ? query.error.message : "请重试。"}
            />
          </div>
        ) : query.isLoading || !activePlan ? (
          <div className="space-y-4" role="status" aria-label="正在加载套餐配置">
            <span className="sr-only">正在加载…</span>
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
              {[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} width="100%" height={76} radius={12} />)}
            </div>
            <div className="adm-split-7-5">
              <section className="adm-panel p-6"><FormSkeleton fields={6} /></section>
              <section className="adm-panel p-6"><DetailPanelSkeleton /></section>
            </div>
          </div>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
              {items.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  data-active={activePlan.id === p.id ? "true" : undefined}
                  onClick={() => setSelectedId(p.id)}
                  className="adm-plan-tab"
                >
                  <span className="text-sm font-semibold text-[var(--fg)]">{PLAN_LABELS[p.tier] ?? p.tier}</span>
                  <span className="lk-tabular text-xs text-[var(--muted)]">修订版本 v{getPlanRevision(p)}</span>
                  <span className="lk-tabular text-xs text-[var(--muted)]">当前空间：{getPlanWorkspaceCount(p)}</span>
                </button>
              ))}
            </div>

            <form className="adm-split-7-5" onSubmit={handleSave} noValidate>
              <section className="adm-panel divide-y divide-[var(--line)]">
                <div className="space-y-4 p-6">
                  <h2 className="text-sm font-semibold text-[var(--fg)]">配额上限配置（勾选「不限」表示无固定上限）</h2>
                  <div className="grid gap-x-5 gap-y-4 sm:grid-cols-2 lg:grid-cols-3">
                    {LIMIT_FIELDS.map((lf) => {
                      const val = limitsDraft[lf.key];
                      const isUnlimited = val === null || val === undefined;
                      if (lf.isBytes) {
                        const unit = byteUnits[lf.key] ?? (lf.key === "bytes_file" ? "MB" : "GB");
                        const displayVal = isUnlimited ? "" : (byteValues[lf.key] ?? "");
                        const numericBytes = typeof val === "number" && Number.isFinite(val) ? val : 0;
                        return (
                          <div key={lf.key} className="space-y-1.5">
                            <div className="flex min-h-[20px] items-center justify-between gap-2">
                              <span className="truncate whitespace-nowrap text-xs font-medium text-[var(--fg)]">{lf.label}</span>
                              <label className="flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap text-xs text-[var(--muted)]">
                                <input
                                  type="checkbox"
                                  disabled={!canEdit}
                                  checked={isUnlimited}
                                  onChange={(e) => {
                                    if (e.target.checked) {
                                      setLimitsDraft((prev) => ({ ...prev, [lf.key]: null }));
                                      setByteValues((prev) => ({ ...prev, [lf.key]: "" }));
                                    } else {
                                      const defaultVal = lf.key === "bytes_file" ? "25" : "10";
                                      const defaultUnit: ByteUnit = lf.key === "bytes_file" ? "MB" : "GB";
                                      setByteUnits((prev) => ({ ...prev, [lf.key]: defaultUnit }));
                                      setByteValues((prev) => ({ ...prev, [lf.key]: defaultVal }));
                                      setLimitsDraft((prev) => ({
                                        ...prev,
                                        [lf.key]: readableToBytes(defaultVal, defaultUnit),
                                      }));
                                    }
                                  }}
                                  className="h-3.5 w-3.5 accent-[var(--brand)]"
                                />
                                <span>不限</span>
                              </label>
                            </div>
                            <div
                              className="lk-input-group"
                              data-disabled={!canEdit || isUnlimited ? "true" : undefined}
                              title={!isUnlimited ? `精确值：${numericBytes.toLocaleString()} 字节（十进制）` : "无固定上限"}
                            >
                              <input
                                type="number"
                                step="any"
                                min="0"
                                aria-label={lf.label}
                                disabled={!canEdit || isUnlimited}
                                value={displayVal}
                                placeholder={isUnlimited ? "无固定上限" : "输入数值"}
                                onChange={(e) => {
                                  const nextStr = e.target.value;
                                  setByteValues((prev) => ({ ...prev, [lf.key]: nextStr }));
                                  setLimitsDraft((prev) => ({
                                    ...prev,
                                    [lf.key]: readableToBytes(nextStr, unit),
                                  }));
                                }}
                                className="lk-input-group-field lk-tabular"
                              />
                              <select
                                aria-label={`${lf.label}单位`}
                                disabled={!canEdit || isUnlimited}
                                value={unit}
                                onChange={(e) => {
                                  const nextUnit = e.target.value as ByteUnit;
                                  setByteUnits((prev) => ({ ...prev, [lf.key]: nextUnit }));
                                  setLimitsDraft((prev) => ({
                                    ...prev,
                                    [lf.key]: readableToBytes(byteValues[lf.key] ?? "0", nextUnit),
                                  }));
                                }}
                                className="lk-input-group-select"
                              >
                                <option value="MB">MB</option>
                                <option value="GB">GB</option>
                                <option value="TB">TB</option>
                              </select>
                            </div>
                          </div>
                        );
                      }
                      return (
                        <div key={lf.key} className="space-y-1.5">
                          <div className="flex min-h-[20px] items-center justify-between gap-2">
                            <span className="truncate whitespace-nowrap text-xs font-medium text-[var(--fg)]">{lf.label}</span>
                            <label className="flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap text-xs text-[var(--muted)]">
                              <input
                                type="checkbox"
                                disabled={!canEdit}
                                checked={isUnlimited}
                                onChange={(e) =>
                                  setLimitsDraft((prev) => ({
                                    ...prev,
                                    [lf.key]: e.target.checked ? null : 0,
                                  }))
                                }
                                className="h-3.5 w-3.5 accent-[var(--brand)]"
                              />
                              <span>不限</span>
                            </label>
                          </div>
                          <TextInput
                            type="number"
                            min="0"
                            disabled={!canEdit || isUnlimited}
                            value={isUnlimited ? "" : String(val)}
                            placeholder={isUnlimited ? "无固定上限" : lf.unit}
                            onChange={(e) =>
                              setLimitsDraft((prev) => ({
                                ...prev,
                                [lf.key]: Number(e.target.value) || 0,
                              }))
                            }
                          />
                        </div>
                      );
                    })}
                  </div>
                </div>

                <div className="space-y-2 p-6">
                  <h2 className="text-sm font-semibold text-[var(--fg)]">高级能力开关</h2>
                  <div className="divide-y divide-[var(--line)]">
                    {BOOL_CAPS.map((cap) => (
                      <label key={cap.key} className="adm-toggle-row cursor-pointer">
                        <div>
                          <div className="text-sm font-medium text-[var(--fg)]">{cap.label}</div>
                          <div className="text-xs text-[var(--muted)]">{cap.desc}</div>
                        </div>
                        <input
                          type="checkbox"
                          disabled={!canEdit}
                          checked={Boolean(limitsDraft[cap.key])}
                          onChange={(e) =>
                            setLimitsDraft((prev) => ({
                              ...prev,
                              [cap.key]: e.target.checked,
                            }))
                          }
                          className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]"
                        />
                      </label>
                    ))}
                  </div>
                </div>

                <div className="flex items-center justify-between gap-3 px-6 py-4">
                  <span className="text-xs text-[var(--muted)]">保存后立即同步至配额校验与前台定价展示。</span>
                  {canEdit ? (
                    <Button
                      type="submit"
                      variant="primary"
                      pending={saving}
                      disabled={Boolean(priceValidationError)}
                      loadingLabel="保存中…"
                    >
                      保存套餐配置
                    </Button>
                  ) : null}
                </div>
              </section>

              <aside className="space-y-5">
                <section className="adm-panel space-y-4 p-6">
                  <div>
                    <h2 className="text-sm font-semibold text-[var(--fg)]">双币种价格（元 / 美元）</h2>
                    <p className="mt-1 text-xs text-[var(--muted)]">按主单位输入，保存时自动换算为分/美分存储。</p>
                  </div>
                  {canEdit ? (
                    <div className="flex flex-wrap gap-2">
                      <Button size="sm" variant="secondary" onClick={applyAnnualDiscount}>
                        按折扣算年付
                      </Button>
                      <Button size="sm" variant="secondary" onClick={applyCnyToUsd}>
                        CNY → USD 换算
                      </Button>
                      <Button size="sm" variant="secondary" onClick={applyUsdToCny}>
                        USD → CNY 换算
                      </Button>
                    </div>
                  ) : null}
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label="CNY 月付（元）">
                      {(props) => <TextInput {...props} type="number" step="0.01" min="0" disabled={!canEdit} value={cnyMonth} onChange={(e) => setCnyMonth(e.target.value)} />}
                    </Field>
                    <Field label="CNY 年付（元）">
                      {(props) => <TextInput {...props} type="number" step="0.01" min="0" disabled={!canEdit} value={cnyYear} onChange={(e) => setCnyYear(e.target.value)} />}
                    </Field>
                    <Field label="USD 月付（美元）">
                      {(props) => <TextInput {...props} type="number" step="0.01" min="0" disabled={!canEdit} value={usdMonth} onChange={(e) => setUsdMonth(e.target.value)} />}
                    </Field>
                    <Field label="USD 年付（美元）">
                      {(props) => <TextInput {...props} type="number" step="0.01" min="0" disabled={!canEdit} value={usdYear} onChange={(e) => setUsdYear(e.target.value)} />}
                    </Field>
                  </div>
                  {priceValidationError ? (
                    <p className="text-xs font-medium text-[var(--tone-red-fg)]" role="alert">
                      {priceValidationError}
                    </p>
                  ) : null}
                </section>

                <section className="adm-panel space-y-3 p-6">
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="text-sm font-semibold text-[var(--fg)]">前台定价预览</h2>
                    <StatusBadge tone="brand" label={`${getPlanWorkspaceCount(activePlan)} 个空间`} dot={false} />
                  </div>
                  <div className="space-y-1.5 border-t border-[var(--line)] pt-3">
                    <div className="text-sm font-semibold text-[var(--fg)]">{PLAN_LABELS[activePlan.tier] ?? activePlan.tier}</div>
                    <div className="lk-tabular text-2xl font-semibold text-[var(--fg)]">
                      {activePlan.tier === "enterprise" && !Number(cnyMonth) ? "按需报价" : `¥${cnyMonth || "0"} / 月`}
                    </div>
                    <div className="lk-tabular text-xs text-[var(--muted)]">
                      年付 ¥{cnyYear || "0"} · 美元 ${usdMonth || "0"}/月
                    </div>
                    <div className="pt-1 text-xs text-[var(--muted)]">
                      自定义域名：{limitsDraft.domains === null ? "不限" : String(limitsDraft.domains ?? 0)} · 团队席位：{limitsDraft.seats === null ? "不限" : String(limitsDraft.seats ?? 0)}
                    </div>
                  </div>
                </section>
              </aside>
            </form>
          </>
        )}
      </div>
    </SettingsLayout>
  );
}

/* ============================================================================
 * 6. 法律中心配置（/settings/legal）
 * ============================================================================ */
interface LegalVariables {
  operator: string;
  registered_address: string;
  effective_date: string;
  version: string;
  privacy_contact: string;
  abuse_contact: string;
  billing_contact: string;
  support_contact: string;
  regional_notice: string;
  jurisdiction: string;
  refund_window: string;
  refund_rules: string;
  retention_days: string;
  sla_target: string;
}

interface LegalDocView {
  slug: string;
  title: string;
  markdown: string;
  rendered_markdown: string;
  version: string;
  published: boolean;
  customized: boolean;
  updated_at?: string;
}

interface LegalDefaultDocResponse {
  slug: string;
  title: string;
  markdown: string;
  rendered_markdown: string;
  suggested_version: string;
  current_version: string;
  current_published: boolean;
}

const LEGAL_DRAFT_MARKERS = [
  "审阅稿",
  "签署草稿",
  "沙箱草案",
  "本草稿",
  "草案",
  "待填写运营主体地址",
  "待填写适用法律",
  "运营主体地址待完善",
] as const;

function detectDraftMarkers(markdown: string): string[] {
  const hits: string[] = LEGAL_DRAFT_MARKERS.filter((marker) => markdown.includes(marker));
  if (/@(?:[a-z0-9-]+\.)*example\.(?:com|org|net)(?![a-z0-9-]|\.[a-z0-9-])/i.test(markdown)) hits.push("示例邮箱");
  if (markdown.includes("{{") || markdown.includes("}}")) hits.push("未替换变量");
  return hits;
}

function renderSafeMarkdownPreview(md: string): string {
  const esc = (s: string) =>
    s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  const inline = (s: string) =>
    esc(s)
      .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
      .replace(/`([^`]+)`/g, "<code>$1</code>");

  const lines = md.split(/\r?\n/);
  const out: string[] = [];
  let inList = false;
  let inTable = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      if (inList) { out.push("</ul>"); inList = false; }
      if (inTable) { out.push("</tbody></table>"); inTable = false; }
      continue;
    }
    if (line.startsWith("|") && line.endsWith("|")) {
      if (/^\|[\s|:-]+\|$/.test(line)) continue;
      const cells = line.slice(1, -1).split("|").map((c) => c.trim());
      if (!inTable) {
        out.push("<table><thead><tr>" + cells.map((c) => `<th>${inline(c)}</th>`).join("") + "</tr></thead><tbody>");
        inTable = true;
      } else {
        out.push("<tr>" + cells.map((c) => `<td>${inline(c)}</td>`).join("") + "</tr>");
      }
      continue;
    }
    if (inTable) { out.push("</tbody></table>"); inTable = false; }
    if (line.startsWith("# ")) {
      if (inList) { out.push("</ul>"); inList = false; }
      out.push(`<h1>${inline(line.slice(2))}</h1>`);
    } else if (line.startsWith("## ")) {
      if (inList) { out.push("</ul>"); inList = false; }
      out.push(`<h2>${inline(line.slice(3))}</h2>`);
    } else if (line.startsWith("### ")) {
      if (inList) { out.push("</ul>"); inList = false; }
      out.push(`<h3>${inline(line.slice(4))}</h3>`);
    } else if (line.startsWith("- ") || line.startsWith("* ")) {
      if (!inList) { out.push("<ul>"); inList = true; }
      out.push(`<li>${inline(line.slice(2))}</li>`);
    } else {
      if (inList) { out.push("</ul>"); inList = false; }
      out.push(`<p>${inline(line)}</p>`);
    }
  }
  if (inList) out.push("</ul>");
  if (inTable) out.push("</tbody></table>");
  return out.join("");
}

const LEGAL_VAR_LABELS: Array<{ key: keyof LegalVariables; label: string }> = [
  { key: "operator", label: "运营主体名称" },
  { key: "registered_address", label: "注册地址" },
  { key: "effective_date", label: "生效日期" },
  { key: "version", label: "默认版本号" },
  { key: "privacy_contact", label: "隐私联系邮箱" },
  { key: "abuse_contact", label: "滥用举报邮箱" },
  { key: "billing_contact", label: "账单联系邮箱" },
  { key: "support_contact", label: "客服支持邮箱" },
  { key: "regional_notice", label: "地区说明" },
  { key: "jurisdiction", label: "适用法律与管辖地" },
  { key: "refund_window", label: "退款申请期限（按实际政策填写）" },
  { key: "refund_rules", label: "退款条件与折算方式" },
  { key: "retention_days", label: "保留天数说明" },
  { key: "sla_target", label: "可用性目标" },
];

export function LegalSettingsPage() {
  const { staff, role } = useStaffAuth();
  const canEdit = role === "super_admin";

  const [tab, setTab] = useState<"vars" | "docs">("vars");
  const [varsDraft, setVarsDraft] = useState<LegalVariables>({
    operator: "",
    registered_address: "",
    effective_date: "",
    version: "v1.0",
    privacy_contact: "",
    abuse_contact: "",
    billing_contact: "",
    support_contact: "",
    regional_notice: "",
    jurisdiction: "",
    refund_window: "",
    refund_rules: "",
    retention_days: "",
    sla_target: "",
  });
  const [selectedSlug, setSelectedSlug] = useState("terms");
  const [docTitle, setDocTitle] = useState("");
  const [docVersion, setDocVersion] = useState("v1.0");
  const [docPublished, setDocPublished] = useState(false);
  const [docNotifyUsers, setDocNotifyUsers] = useState(false);
  const [docMarkdown, setDocMarkdown] = useState("");
  const [loadingDefault, setLoadingDefault] = useState(false);
  const [suggestedVersionHint, setSuggestedVersionHint] = useState<{
    suggested: string;
    current: string;
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useFeedback<{ tone: "ok" | "danger"; text: string }>();

  const query = useQuery({
    queryKey: ["staff", role ?? "anon", "settings-legal"],
    queryFn: () =>
      staffFetch<{ variables: LegalVariables; render_variables?: Record<string, string>; published_warnings?: Record<string, string>; docs: LegalDocView[]; version: number; updated_at?: string }>(
        "/api/v1/staff/settings/legal",
      ),
    enabled: Boolean(staff),
  });

  useEffect(() => {
    if (!query.data?.variables) return;
    setVarsDraft(query.data.variables);
  }, [query.data?.variables]);

  const docs = query.data?.docs ?? [];
  const activeDoc = docs.find((d) => d.slug === selectedSlug) ?? docs[0] ?? null;

  useEffect(() => {
    if (!activeDoc) return;
    if (selectedSlug !== activeDoc.slug) setSelectedSlug(activeDoc.slug);
    setDocTitle(activeDoc.title);
    setDocVersion(activeDoc.version);
    setDocPublished(activeDoc.published);
    setDocNotifyUsers(false);
    setDocMarkdown(activeDoc.markdown);
    setSuggestedVersionHint(null);
    setFeedback(null);
  }, [activeDoc?.slug]); // eslint-disable-line react-hooks/exhaustive-deps

  const previewMarkdown = useMemo(() => {
    // 正式保存读取已保存的主体参数，文档版本始终取编辑器的版本号。
    const values: Record<string, string> = {
      ...(query.data?.render_variables ?? query.data?.variables),
      version: docVersion.trim() || "v1.0",
    };
    return docMarkdown.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (raw, key: string) =>
      Object.hasOwn(values, key) && values[key] ? values[key] : raw,
    );
  }, [docMarkdown, docVersion, query.data]);
  const draftWarnings = useMemo(() => detectDraftMarkers(previewMarkdown), [previewMarkdown]);
  const missingEntityWarning = useMemo(() => {
    const addr = (varsDraft.registered_address ?? "").trim();
    const jur = (varsDraft.jurisdiction ?? "").trim();
    const issues: string[] = [];
    if (!addr || addr.includes("待填写")) issues.push("注册地址");
    if (!jur || jur.includes("待填写")) issues.push("适用法律与管辖地");
    return issues;
  }, [varsDraft.registered_address, varsDraft.jurisdiction]);

  const handleLoadDefaultTemplate = async () => {
    if (!activeDoc || !canEdit) return;
    setLoadingDefault(true);
    setFeedback(null);
    try {
      const res = await staffFetch<LegalDefaultDocResponse>(
        `/api/v1/staff/settings/legal/docs/${encodeURIComponent(activeDoc.slug)}/default`,
      );
      setDocMarkdown(res.markdown);
      if (res.title && !docTitle.trim()) {
        setDocTitle(res.title);
      }
      if (res.current_published && res.suggested_version && res.suggested_version !== docVersion.trim()) {
        setSuggestedVersionHint({
          suggested: res.suggested_version,
          current: res.current_version || docVersion,
        });
      } else {
        setSuggestedVersionHint(null);
      }
      setFeedback({
        tone: "ok",
        text: `已将「${res.title || docTitle}」的最新内置正式模板载入编辑器，请核对后保存发布。`,
      });
    } catch (err) {
      setFeedback({
        tone: "danger",
        text: err instanceof Error ? err.message : "加载内置正式模板失败，请稍后重试。",
      });
    } finally {
      setLoadingDefault(false);
    }
  };

  const previewHtml = useMemo(() => renderSafeMarkdownPreview(previewMarkdown), [previewMarkdown]);

  const handleSaveVars = async (e: FormEvent) => {
    e.preventDefault();
    if (!canEdit) return;
    setSaving(true);
    setFeedback(null);
    try {
      await staffFetch("/api/v1/staff/settings/legal", {
        method: "PUT",
        body: JSON.stringify(varsDraft),
      });
      await query.refetch();
      setFeedback({
        tone: "ok",
        text: "法律主体信息已保存，将在草稿预览及下次发布新版本时自动应用，已发布的不可变快照不受影响。",
      });
    } catch (err) {
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "保存失败，请稍后重试。" });
    } finally {
      setSaving(false);
    }
  };

  const handleSaveDoc = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeDoc || !canEdit || loadingDefault || (docPublished && draftWarnings.length > 0)) return;
    setSaving(true);
    setFeedback(null);
    try {
      await staffFetch(`/api/v1/staff/settings/legal/docs/${encodeURIComponent(activeDoc.slug)}`, {
        method: "PUT",
        body: JSON.stringify({
          title: docTitle.trim(),
          version: docVersion.trim(),
          published: docPublished,
          notify_users: docPublished && docNotifyUsers,
          markdown: docMarkdown,
        }),
      });
      setDocNotifyUsers(false);
      await query.refetch();
      setFeedback({
        tone: "ok",
        text: docPublished
          ? docNotifyUsers
            ? `「${docTitle}」（${docVersion}）已发布，并已加入用户政策更新邮件队列。`
            : `「${docTitle}」（${docVersion}）已发布生效。`
          : `「${docTitle}」已保存为草稿。`,
      });
    } catch (err) {
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "保存文档失败，请稍后重试。" });
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsLayout title="法律与合规" subtitle="维护主体信息并发布法律文档">
      <div className="space-y-5">
        {!canEdit ? <MetaNote badge="只读模式">当前角色仅可查看，修改主体信息与发布文档需超级管理员权限。</MetaNote> : null}
        {feedback ? <Alert tone={feedback.tone}>{feedback.text}</Alert> : null}

        <div className="lk-segmented" role="tablist" aria-label="法律中心视图">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "vars"}
            className="lk-segmented-item"
            onClick={() => setTab("vars")}
          >
            主体参数配置
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "docs"}
            className="lk-segmented-item"
            onClick={() => setTab("docs")}
          >
            9 份法律文档编辑
          </button>
        </div>

        {query.isError ? (
          <div className="adm-panel p-8">
            <EmptyState
              kind={query.error instanceof StaffApiError && query.error.status === 403 ? "forbidden" : "error"}
              title="无法加载法律中心配置"
              description={query.error instanceof Error ? query.error.message : "请重试。"}
            />
          </div>
        ) : query.isLoading ? (
          <section className="adm-panel p-6" role="status" aria-label="正在加载法律中心配置">
            <span className="sr-only">正在加载…</span>
            <FormSkeleton fields={6} />
          </section>
        ) : tab === "vars" ? (
          <form className="adm-panel space-y-5 p-6" onSubmit={handleSaveVars} noValidate>
            {missingEntityWarning.length > 0 ? (
              <Alert tone="warn" title="主体信息尚待完善">
                检测到「{missingEntityWarning.join("、")}」为空或仍包含「待填写」占位内容，请先填写真实运营主体与联系地址后再发布正式法律文档。
              </Alert>
            ) : null}
            <div>
              <h2 className="text-sm font-semibold text-[var(--fg)]">全局主体参数（自动替换文档中的 {`{{token}}`}）</h2>
              <p className="mt-1 text-xs text-[var(--muted)]">修改后将在草稿预览及下次发布新版本时自动替换变量，已发布的不可变快照不受影响。</p>
            </div>
            <div className="grid gap-4 md:grid-cols-2">
              {LEGAL_VAR_LABELS.map((item) => (
                <Field key={item.key} label={item.label}>
                  {(props) => (
                    <TextInput
                      {...props}
                      disabled={!canEdit}
                      value={varsDraft[item.key] ?? ""}
                      onChange={(e) => setVarsDraft((prev) => ({ ...prev, [item.key]: e.target.value }))}
                    />
                  )}
                </Field>
              ))}
            </div>
            {canEdit ? (
              <div className="flex justify-end border-t border-[var(--line)] pt-4">
                <Button type="submit" variant="primary" pending={saving} loadingLabel="保存中…">
                  保存主体参数
                </Button>
              </div>
            ) : null}
          </form>
        ) : (
          <div className="space-y-4">
            <div className="flex flex-wrap gap-2">
              {docs.map((d) => (
                <button
                  key={d.slug}
                  type="button"
                  data-active={selectedSlug === d.slug ? "true" : undefined}
                  disabled={loadingDefault || saving}
                  onClick={() => setSelectedSlug(d.slug)}
                  className="adm-doc-tab"
                >
                  <span
                    className="adm-doc-tab-dot"
                    style={{ background: d.published ? "var(--tone-green-dot)" : "var(--control)" }}
                    aria-hidden="true"
                  />
                  <span>{d.title}{query.data?.published_warnings?.[d.slug] ? " · 已发布版本待检查" : ""}</span>
                </button>
              ))}
            </div>

            {activeDoc ? (
              <form className="grid gap-5 lg:grid-cols-2" onSubmit={handleSaveDoc} noValidate>
                <section className="adm-panel space-y-4 p-5">
                  {query.data?.published_warnings?.[activeDoc.slug] && (
                    <Alert tone="warn" title="官网已发布版本仍有待处理内容">
                      {query.data.published_warnings[activeDoc.slug]} 请核对后递增版本发布，保存草稿不会更新官网。
                    </Alert>
                  )}
                  {draftWarnings.length > 0 ? (
                    <Alert tone="warn" title="检测到草稿或占位词条">
                      当前正文包含：{draftWarnings.map((w) => `「${w}」`).join("、")}。建议清理并核对主体参数后再正式发布。
                    </Alert>
                  ) : null}
                  {suggestedVersionHint ? (
                    <Alert tone="warn" title="建议递增版本号发布">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <span>
                          当前文档已发布版本 <strong>{suggestedVersionHint.current}</strong>，建议新版本使用{" "}
                          <strong>{suggestedVersionHint.suggested}</strong> 以保留历史不可变快照。
                        </span>
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => {
                            setDocVersion(suggestedVersionHint.suggested);
                            setSuggestedVersionHint(null);
                          }}
                        >
                          采用建议版本 {suggestedVersionHint.suggested}
                        </Button>
                      </div>
                    </Alert>
                  ) : null}
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label="文档标题" required>
                      {(props) => <TextInput {...props} disabled={!canEdit} value={docTitle} onChange={(e) => setDocTitle(e.target.value)} />}
                    </Field>
                    <Field label="版本号" required>
                      {(props) => <TextInput {...props} disabled={!canEdit} value={docVersion} onChange={(e) => setDocVersion(e.target.value)} placeholder="v1.0" />}
                    </Field>
                  </div>
                  {canEdit ? (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs text-[var(--muted)]">
                        可一键载入去草稿后的最新内置正式模板正文（不会自动保存或发布）。
                      </span>
                      <Button
                        size="sm"
                        variant="secondary"
                        pending={loadingDefault}
                        loadingLabel="加载中…"
                        onClick={() => void handleLoadDefaultTemplate()}
                      >
                        加载最新内置正式模板
                      </Button>
                    </div>
                  ) : null}
                  <div className="divide-y divide-[var(--line)] border-y border-[var(--line)]">
                    <label className="adm-toggle-row cursor-pointer">
                      <div>
                        <div className="text-sm font-medium text-[var(--fg)]">正式发布此文档</div>
                        <div className="text-xs text-[var(--muted)]">发布后将同步至注册同意版本与官网法律中心。</div>
                      </div>
                      <input
                        type="checkbox"
                        disabled={!canEdit}
                        checked={docPublished}
                        onChange={(e) => {
                          const checked = e.target.checked;
                          setDocPublished(checked);
                          if (!checked) setDocNotifyUsers(false);
                        }}
                        className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]"
                      />
                    </label>
                    <label className={`adm-toggle-row ${canEdit && docPublished ? "cursor-pointer" : "opacity-60"}`}>
                      <div>
                        <div className="text-sm font-medium text-[var(--fg)]">
                          发布后向活跃已验证用户发送「服务政策更新」通知邮件（默认不发送）
                        </div>
                        <div className="text-xs text-[var(--muted)]">
                          仅在勾选「正式发布此文档」且显式开启本选项时触发通知广播，避免误发。
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        disabled={!canEdit || !docPublished}
                        checked={docPublished && docNotifyUsers}
                        onChange={(e) => setDocNotifyUsers(e.target.checked)}
                        className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]"
                      />
                    </label>
                  </div>
                  <Field label="Markdown 正文" required>
                    {(props) => (
                      <TextArea
                        {...props}
                        rows={18}
                        disabled={!canEdit}
                        className="font-mono text-xs"
                        value={docMarkdown}
                        onChange={(e) => setDocMarkdown(e.target.value)}
                      />
                    )}
                  </Field>
                  {canEdit ? (
                    <div className="flex justify-end border-t border-[var(--line)] pt-3">
                      <Button type="submit" variant="primary" pending={saving} disabled={loadingDefault || (docPublished && draftWarnings.length > 0)} loadingLabel="保存中…">
                        {docPublished ? "保存并发布" : "保存为草稿"}
                      </Button>
                    </div>
                  ) : null}
                </section>

        <section className="adm-panel flex flex-col overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--line)] px-5 py-3">
            <h2 className="text-sm font-semibold text-[var(--fg)]">正文预览（使用已保存的主体参数）</h2>
            <StatusBadge tone={docPublished ? "ok" : "warn"} label={docPublished ? "将正式发布" : "审阅草稿"} />
          </div>
          <div
            className="adm-legal-preview max-h-[680px] overflow-y-auto p-6"
            // previewHtml 已通过 renderSafeMarkdownPreview 全量 HTML 转义
            dangerouslySetInnerHTML={{ __html: previewHtml }}
          />
        </section>
              </form>
            ) : null}
          </div>
        )}
      </div>
    </SettingsLayout>
  );
}
