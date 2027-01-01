import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useQuery } from "@tanstack/react-query";
import { Button, Icon, ListSkeleton, StatusBadge, toast, writeClipboard } from "@linketic/ui";
import { useStaffAuth } from "../lib/staffAuth";
import { staffFetch } from "../lib/staffClient";

export interface SeoChecklistItem {
  key: string;
  label: string;
  hint: string;
  weight: number;
  passed: boolean;
}

export interface SeoPreviewResponse {
  score: number;
  checklist: SeoChecklistItem[];
  robots_txt: string;
  sitemap_xml: string;
  llms_txt: string;
  llms_full_txt: string;
}

export type SeoPreviewDocKey = "robots_txt" | "sitemap_xml" | "llms_txt" | "llms_full_txt";

const DOC_META: Array<{ key: SeoPreviewDocKey; label: string; filename: string; path: string; desc: string }> = [
  { key: "robots_txt", label: "robots.txt", filename: "robots.txt", path: "/robots.txt", desc: "搜索引擎与 AI 爬虫抓取协议" },
  { key: "sitemap_xml", label: "sitemap.xml", filename: "sitemap.xml", path: "/sitemap.xml", desc: "动态站点地图与法律文档索引" },
  { key: "llms_txt", label: "llms.txt", filename: "llms.txt", path: "/llms.txt", desc: "面向大模型的简洁品牌与页面索引" },
  { key: "llms_full_txt", label: "llms-full.txt", filename: "llms-full.txt", path: "/llms-full.txt", desc: "含 GEO 实体、sameAs 与 FAQ 的完整档案" },
];

export interface SeoGeoPreviewCardProps {
  siteOrigin?: string;
}

function normalizeHttpOrigin(raw?: string): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.origin;
    }
  } catch {
    return null;
  }
  return null;
}

export function SeoGeoPreviewCard({ siteOrigin }: SeoGeoPreviewCardProps = {}) {
  const { staff, role } = useStaffAuth();
  const [modalDoc, setModalDoc] = useState<SeoPreviewDocKey | null>(null);
  const [copied, setCopied] = useState(false);

  const previewQuery = useQuery({
    queryKey: ["staff", role ?? "anon", "seo-preview"],
    queryFn: () => staffFetch<SeoPreviewResponse>("/api/v1/staff/settings/seo/preview"),
    enabled: Boolean(staff),
    staleTime: 15_000,
  });

  useEffect(() => {
    if (!modalDoc) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setModalDoc(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [modalDoc]);

  useEffect(() => {
    setCopied(false);
  }, [modalDoc]);

  const data = previewQuery.data;
  const score = data?.score ?? 0;
  const scoreTone: "ok" | "warn" | "danger" =
    score >= 80 ? "ok" : score >= 50 ? "warn" : "danger";
  const scoreColor =
    score >= 80 ? "var(--ok)" : score >= 50 ? "var(--warn)" : "var(--danger)";
  const passedCount = (data?.checklist ?? []).filter((c) => c.passed).length;
  const totalCount = (data?.checklist ?? []).length;

  const activeDocMeta = DOC_META.find((d) => d.key === modalDoc) ?? DOC_META[0]!;
  const activeContent = modalDoc && data ? data[modalDoc] : "";
  const safeOrigin = normalizeHttpOrigin(siteOrigin);
  const liveDocUrl = safeOrigin ? `${safeOrigin}${activeDocMeta.path}` : null;

  const handleCopy = () => {
    if (!activeContent) return;
    void writeClipboard(activeContent).then((ok) => {
      if (!ok) {
        toast.show({
          tone: "danger",
          title: `复制 ${activeDocMeta.filename} 失败`,
          message: "请手动选中预览内容复制。",
        });
        return;
      }
      setCopied(true);
      toast.show({
        tone: "ok",
        title: `已复制 ${activeDocMeta.filename}`,
        message: "内容已写入系统剪贴板。",
      });
      window.setTimeout(() => setCopied(false), 1800);
    });
  };

  return (
    <>
      <section className="adm-section space-y-4" aria-label="SEO 与 GEO 就绪体检">
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="text-[var(--muted)]" aria-hidden="true">
              <Icon name="stats" size="inline" />
            </span>
            <div>
              <h2 className="text-sm font-semibold text-[var(--fg)]">SEO & GEO 就绪体检</h2>
              <p className="text-[11.5px] text-[var(--muted)]">保存设置或上传资产后自动重算</p>
            </div>
          </div>
          {data ? (
            <StatusBadge
              tone={scoreTone}
              label={`${score} / 100`}
              dot={false}
            />
          ) : null}
        </div>

        {previewQuery.isLoading ? (
          <ListSkeleton rows={4} showAvatar={false} />
        ) : previewQuery.isError ? (
          <div className="space-y-2 rounded-lg border border-[var(--line)] bg-[var(--surface-subtle)] p-3 text-xs text-[var(--muted)]">
            <p>体检数据加载失败：{previewQuery.error instanceof Error ? previewQuery.error.message : "请重试。"}</p>
            <Button type="button" size="sm" variant="secondary" onClick={() => void previewQuery.refetch()}>
              重新检测
            </Button>
          </div>
        ) : data ? (
          <>
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="text-[var(--muted)]">
                  就绪通过 <strong className="lk-tabular text-[var(--fg)]">{passedCount}</strong> / {totalCount} 项
                </span>
                <button
                  type="button"
                  onClick={() => void previewQuery.refetch()}
                  className="text-xs font-medium text-[var(--brand)] hover:underline"
                >
                  刷新体检
                </button>
              </div>
              <div className="adm-score-track" role="progressbar" aria-valuenow={score} aria-valuemin={0} aria-valuemax={100}>
                <div
                  className="adm-score-fill"
                  style={{ width: `${Math.max(0, Math.min(100, score))}%`, backgroundColor: scoreColor }}
                />
              </div>
            </div>

            <ul className="divide-y divide-[var(--line)] border-t border-[var(--line)]">
              {(data.checklist ?? []).map((item) => (
                <li key={item.key} className="adm-check-item">
                  <span
                    className="adm-check-dot"
                    data-passed={item.passed ? "true" : "false"}
                    aria-hidden="true"
                  >
                    {item.passed ? "✓" : "!"}
                  </span>
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className={item.passed ? "font-medium text-[var(--fg)]" : "font-medium text-[var(--warn)]"}>
                        {item.label}
                      </span>
                      <span className="lk-tabular shrink-0 text-[11px] text-[var(--muted)]">
                        {item.weight}分
                      </span>
                    </div>
                    {!item.passed && item.hint ? (
                      <p className="text-[11.5px] leading-relaxed text-[var(--muted)]">{item.hint}</p>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>

            <div className="space-y-2 border-t border-[var(--line)] pt-3">
              <div className="text-xs font-medium text-[var(--fg)]">在线生成文件预览</div>
              <p className="text-[11.5px] leading-relaxed text-[var(--muted)]">
                由服务端按当前配置动态生成并直接输出至官网根路径，无需手动存放文件。
              </p>
              <div className="grid grid-cols-2 gap-2">
                {DOC_META.map((doc) => (
                  <Button
                    key={doc.key}
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => setModalDoc(doc.key)}
                    className="justify-start font-mono text-xs"
                  >
                    <Icon name="file" size="inline" />
                    <span>{doc.label}</span>
                  </Button>
                ))}
              </div>
            </div>
          </>
        ) : null}
      </section>

      {modalDoc && data && typeof document !== "undefined"
        ? createPortal(
            <div
              className="adm-modal-backdrop"
              role="dialog"
              aria-modal="true"
              aria-label={`预览 ${activeDocMeta.filename}`}
              onClick={(e) => {
                if (e.target === e.currentTarget) setModalDoc(null);
              }}
            >
              <div className="adm-modal-panel">
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--line)] px-5 py-3.5">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <h3 className="font-mono text-sm font-semibold text-[var(--fg)]">
                        {activeDocMeta.filename}
                      </h3>
                      <StatusBadge tone="neutral" label="实时输出" dot={false} />
                    </div>
                    <p className="mt-0.5 text-xs text-[var(--muted)]">{activeDocMeta.desc}</p>
                  </div>
                  <div className="flex items-center gap-2">
                    {liveDocUrl ? (
                      <a
                        href={liveDocUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="lk-btn lk-btn-secondary lk-btn-sm"
                      >
                        <span className="lk-btn-label">线上打开</span>
                      </a>
                    ) : null}
                    <Button type="button" size="sm" variant="primary" onClick={handleCopy}>
                      {copied ? "已复制" : "一键复制"}
                    </Button>
                    <Button type="button" size="sm" variant="ghost" onClick={() => setModalDoc(null)}>
                      关闭
                    </Button>
                  </div>
                </div>

                <div className="flex items-center gap-1 overflow-x-auto border-b border-[var(--line)] px-5 py-2">
                  <div className="lk-segmented lk-segmented-sm" role="tablist" aria-label="切换预览文件">
                    {DOC_META.map((doc) => {
                      const active = doc.key === modalDoc;
                      return (
                        <button
                          key={doc.key}
                          type="button"
                          role="tab"
                          aria-selected={active}
                          className="lk-segmented-item font-mono"
                          onClick={() => setModalDoc(doc.key)}
                        >
                          {doc.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <pre className="adm-code-preview">{activeContent || "（当前内容为空）"}</pre>
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
