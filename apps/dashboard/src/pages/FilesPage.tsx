import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import {
  Alert,
  Button,
  ConfirmDialog,
  CopyField,
  EmptyState,
  QuotaBar,
  Select,
  StatusBadge,
  TableSkeleton,
  useFeedback,
} from "@linketic/ui";
import { DashboardShell } from "../components/DashboardShell";
import { QrCodeModal } from "../components/QrCodeModal";
import { fetchWorkspaceDomains, formatApiError, type ResourceDetail } from "../lib/api";
import { getWorkspaceBill } from "../lib/apiM7";
import { formatDecimalBytes } from "../lib/meta";
import {
  abortUpload,
  completeUpload,
  createFileResource,
  createUpload,
  formatBytes,
  listFiles,
  listUploadParts,
  purgeFile,
  signUploadPart,
  type FileItem,
  type UploadPart,
} from "../lib/apiM4";
import { useAuth } from "../lib/auth";
import { buildScopePrefix, useScope } from "../lib/scope";
import { formatDateTime } from "../lib/resourceStatus";
import { getRuntimeConfig } from "../lib/runtimeConfig";

interface QueueItem {
  localId: string;
  file: File;
  uploadId?: string;
  partSize: number;
  uploadedBytes: number;
  progress: number;
  state: "queued" | "uploading" | "paused" | "completed" | "failed" | "cancelled";
  error?: string;
  fileId?: string;
}

const DEFAULT_PART_SIZE = 8 * 1024 * 1024; // 8 MiB
const SCAN_META: Record<FileItem["scan"], { label: string; tone: "ok" | "warn" | "danger" | "neutral" }> = {
  pending: { label: "安全扫描中", tone: "warn" },
  clean: { label: "扫描通过", tone: "ok" },
  rejected: { label: "安全拦截", tone: "danger" },
  error: { label: "扫描异常", tone: "warn" },
};

const QUEUE_STATE_META: Record<
  QueueItem["state"],
  { label: string; tone: "brand" | "ok" | "warn" | "danger" | "neutral"; icon: "ok" | "pending" | "danger" | "paused" | "info" }
> = {
  queued: { label: "等待上传", tone: "neutral", icon: "pending" },
  uploading: { label: "上传中", tone: "brand", icon: "pending" },
  paused: { label: "已暂停", tone: "warn", icon: "paused" },
  completed: { label: "上传完成", tone: "ok", icon: "ok" },
  failed: { label: "上传失败", tone: "danger", icon: "danger" },
  cancelled: { label: "已取消", tone: "neutral", icon: "paused" },
};

function formatUploadErrorZh(err: unknown): string {
  if (err instanceof TypeError || (err instanceof Error && /failed to fetch|networkerror|load failed/i.test(err.message))) {
    return "无法连接对象存储直传服务，可能是网络中断、HTTPS 证书或跨域配置尚未就绪，请稍后重试。";
  }
  return formatApiError(err);
}

export function FilesPage() {
  const { slug } = useParams({ from: "/w/$slug/files" });
  const { user, workspaces, loading } = useAuth();
  const { scope, setWorkspaceScope } = useScope();
  const currentWs = useMemo(() => workspaces.find((w) => w.slug === slug) ?? null, [workspaces, slug]);
  const wid = currentWs?.id;
  const basePrefix = buildScopePrefix({ ...scope, workspaceId: wid ?? null });

  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [msg, setMsg] = useFeedback<{ tone: "ok" | "warn" | "danger"; text: string }>();
  const [selectedDomainId, setSelectedDomainId] = useState("");
  const [sharedResource, setSharedResource] = useState<ResourceDetail | null>(null);
  const [sharedIsImage, setSharedIsImage] = useState(false);
  const [qrTarget, setQrTarget] = useState<ResourceDetail | null>(null);
  const [purgeTarget, setPurgeTarget] = useState<FileItem | null>(null);
  const [dragging, setDragging] = useState(false);
  const cancelMapRef = useRef<Map<string, boolean>>(new Map());

  useEffect(() => {
    setWorkspaceScope({ workspaceId: wid ?? null, workspaceSlug: slug });
  }, [wid, slug, setWorkspaceScope]);

  // 切空间时彻底重置域名、分享输出、上传队列与删除弹窗
  useEffect(() => {
    cancelMapRef.current.clear();
    setSelectedDomainId("");
    setSharedResource(null);
    setSharedIsImage(false);
    setQrTarget(null);
    setPurgeTarget(null);
    setQueue([]);
    setDragging(false);
    setMsg(null);
  }, [wid, setMsg]);

  const filesQuery = useQuery({
    queryKey: [...basePrefix, "files"],
    queryFn: ({ signal }) => listFiles(wid as string, signal),
    enabled: Boolean(user && wid),
    refetchInterval: (q) => ((q.state.data ?? []).some((f) => f.scan === "pending") ? 2000 : false),
  });

  const storageQuotaQuery = useQuery({
    queryKey: [...basePrefix, "billing"],
    queryFn: ({ signal }) => getWorkspaceBill(wid as string, signal),
    enabled: Boolean(user && wid),
    staleTime: 60_000,
  });

  const storageUsage = storageQuotaQuery.data?.usage?.find((u) => u.metric === "bytes_stored");

  const domainsQuery = useQuery({
    queryKey: [...basePrefix, "domains"],
    queryFn: ({ signal }) => fetchWorkspaceDomains(wid as string, signal),
    enabled: Boolean(user && wid),
  });

  const fileDomains = (domainsQuery.data ?? []).filter(
    (d) => (d.purpose === "file" || d.purpose === "short") && d.state === "active",
  );

  useEffect(() => {
    if (selectedDomainId || fileDomains.length === 0) return;
    const preferredHost = getRuntimeConfig().fileHost?.toLowerCase();
    const preferred =
      (preferredHost ? fileDomains.find((d) => d.hostname.toLowerCase() === preferredHost) : undefined) ??
      fileDomains[0];
    if (preferred) setSelectedDomainId(preferred.id);
  }, [fileDomains, selectedDomainId]);

  if (loading) {
    return (
      <DashboardShell title="文件存储">
        <TableSkeleton rows={5} cols={5} />
      </DashboardShell>
    );
  }
  if (!user || !currentWs || !wid) {
    return (
      <DashboardShell title="文件存储">
        <div className="py-10 sm:py-14">
          <EmptyState kind="forbidden" title="无权访问文件存储" />
        </div>
      </DashboardShell>
    );
  }

  const canWrite = currentWs.role !== "viewer";

  const updateItem = (localId: string, patch: Partial<QueueItem>) => {
    setQueue((prev) => prev.map((it) => (it.localId === localId ? { ...it, ...patch } : it)));
  };

  const runMultipartUpload = async (item: QueueItem) => {
    cancelMapRef.current.set(item.localId, false);
    updateItem(item.localId, { state: "uploading", error: undefined });
    try {
      let uploadId = item.uploadId;
      let partSize = item.partSize || DEFAULT_PART_SIZE;
      if (!uploadId) {
        const created = await createUpload(wid, {
          filename: item.file.name,
          size_bytes: item.file.size,
          mime_type: item.file.type || "application/octet-stream",
        });
        uploadId = created.id;
        partSize = created.part_size || DEFAULT_PART_SIZE;
        updateItem(item.localId, { uploadId, partSize });
      }

      // 断点续传：拉取已完成分片列表
      const existingParts = await listUploadParts(wid, uploadId).catch(() => [] as UploadPart[]);
      const doneMap = new Map<number, string>();
      for (const p of existingParts) {
        doneMap.set(p.part_number, p.etag);
      }

      const totalParts = Math.max(1, Math.ceil(item.file.size / partSize));
      let bytesDone = 0;

      for (let partNum = 1; partNum <= totalParts; partNum++) {
        if (cancelMapRef.current.get(item.localId)) {
          const aborted = await abortUpload(wid, uploadId)
            .then(() => true)
            .catch(() => false);
          updateItem(item.localId, {
            state: "cancelled",
            error: aborted ? undefined : "取消请求未确认，请稍后刷新核对配额。",
          });
          void storageQuotaQuery.refetch();
          return;
        }
        const start = (partNum - 1) * partSize;
        const end = Math.min(item.file.size, start + partSize);
        const chunk = item.file.slice(start, end);

        if (doneMap.has(partNum)) {
          bytesDone += chunk.size;
          updateItem(item.localId, {
            uploadedBytes: bytesDone,
            progress: Math.round((bytesDone / Math.max(1, item.file.size)) * 100),
          });
          continue;
        }

        let uploaded = false;
        let lastErr: unknown = null;
        for (let attempt = 0; attempt < 3 && !uploaded; attempt++) {
          if (cancelMapRef.current.get(item.localId)) {
            const aborted = await abortUpload(wid, uploadId)
              .then(() => true)
              .catch(() => false);
            updateItem(item.localId, {
              state: "cancelled",
              error: aborted ? undefined : "取消请求未确认，请稍后刷新核对配额。",
            });
            void storageQuotaQuery.refetch();
            return;
          }
          try {
            const signed = await signUploadPart(wid, uploadId, partNum);
            const putRes = await fetch(signed.url, {
              method: "PUT",
              headers: signed.headers,
              body: chunk,
            });
            if (!putRes.ok) {
              throw new Error(`分片 #${partNum} 上传失败（存储服务返回 ${putRes.status}），请稍后重试。`);
            }
            const rawEtag = putRes.headers.get("ETag");
            if (!rawEtag || !rawEtag.trim()) {
              throw new Error(`分片 #${partNum} 上传后未收到存储校验标识，请联系站点管理员检查对象存储直传响应头配置。`);
            }
            doneMap.set(partNum, rawEtag);
            uploaded = true;
          } catch (err) {
            lastErr = err;
            await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
          }
        }
        if (!uploaded) {
          throw lastErr instanceof Error ? lastErr : new Error(`分片 #${partNum} 上传失败，请点击重试。`);
        }

        bytesDone += chunk.size;
        updateItem(item.localId, {
          uploadedBytes: bytesDone,
          progress: Math.round((bytesDone / Math.max(1, item.file.size)) * 100),
        });
      }

      const orderedParts: UploadPart[] = [];
      for (let i = 1; i <= totalParts; i++) {
        orderedParts.push({ part_number: i, etag: doneMap.get(i) ?? "" });
      }
      const completed = await completeUpload(wid, uploadId, orderedParts);
      updateItem(item.localId, {
        state: "completed",
        progress: 100,
        uploadedBytes: item.file.size,
        fileId: completed.file_id,
      });
      setMsg({ tone: "ok", text: `文件「${item.file.name}」已上传，正在安全扫描。` });
      void filesQuery.refetch();
      void storageQuotaQuery.refetch();
    } catch (err) {
      if (cancelMapRef.current.get(item.localId)) {
        updateItem(item.localId, { state: "cancelled", error: undefined });
        return;
      }
      updateItem(item.localId, { state: "failed", error: formatUploadErrorZh(err) });
    }
  };

  const handleSelectFiles = (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const added: QueueItem[] = Array.from(fileList).map((f) => ({
      localId: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
      file: f,
      partSize: DEFAULT_PART_SIZE,
      uploadedBytes: 0,
      progress: 0,
      state: "queued",
    }));
    setQueue((prev) => [...added, ...prev]);
    for (const item of added) {
      void runMultipartUpload(item);
    }
  };

  const handleCreateShare = async (file: FileItem) => {
    if (!selectedDomainId) {
      setMsg({ tone: "warn", text: "请先选择可用的文件分享域名。" });
      return;
    }
    setMsg(null);
    try {
      const created = await createFileResource(wid, {
        domain_id: selectedDomainId,
        file_id: file.id,
        disposition: file.media_type.startsWith("image/") ? "inline" : "attachment",
        download_filename: file.filename,
        title: file.filename,
      });
      setSharedResource(created.data);
      setSharedIsImage(file.media_type.startsWith("image/"));
      setMsg({
        tone: created.data.review === "approved" ? "ok" : "warn",
        text:
          created.data.review === "approved"
            ? "文件分享链接已生成。"
            : "分享已创建，通过安全审核后可公开访问。",
      });
    } catch (err) {
      setMsg({ tone: "danger", text: formatApiError(err) });
    }
  };

  const files = filesQuery.data ?? [];

  return (
    <DashboardShell
      title="文件存储"
      subtitle={`${currentWs.name} · 文件上传与分享管理`}
      actions={
        <div className="dash-toolbar w-full">
          <span className="text-xs text-[var(--muted)]">
            已上传 <strong className="lk-tabular font-semibold text-[var(--fg)]">{files.length}</strong> 个文件对象 · 通过安全扫描后可创建公开直链
          </span>
          <div className="flex items-center gap-2">
            <label htmlFor="files-domain-select" className="shrink-0 text-xs font-medium text-[var(--muted)]">
              分享域名
            </label>
            <div className="w-44">
              <Select
                id="files-domain-select"
                value={selectedDomainId}
                onChange={(e) => setSelectedDomainId(e.target.value)}
              >
                {fileDomains.map((d) => (
                  <option key={d.id} value={d.id}>{d.hostname}</option>
                ))}
              </Select>
            </div>
          </div>
        </div>
      }
    >
      <div className="space-y-6">
        {msg ? <Alert tone={msg.tone}>{msg.text}</Alert> : null}

        {storageUsage ? (
          <div className="py-1">
            <QuotaBar
              label="空间文件存储配额"
              used={storageUsage.used}
              reserved={storageUsage.reserved}
              limit={storageUsage.limit}
              formatValue={formatDecimalBytes}
            />
          </div>
        ) : null}

        {canWrite ? (
          <div
            data-dragging={dragging ? "true" : "false"}
            onDragEnter={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={(e) => {
              e.preventDefault();
              setDragging(false);
            }}
            onDrop={(e) => {
              e.preventDefault();
              setDragging(false);
              handleSelectFiles(e.dataTransfer.files);
            }}
            className="dash-dropzone flex flex-wrap items-center justify-between gap-4 px-6 py-6 text-sm"
          >
            <div className="space-y-1">
              <p className="text-base font-semibold text-[var(--fg)]">
                {dragging ? "松开即可加入分片上传队列" : "拖拽文件到此区域，或点击选择文件上传"}
              </p>
              <p className="text-xs text-[var(--muted)]">
                支持 8 MB 分片断点续传；上传后将自动执行安全扫描，仅通过扫描的文件可生成公开直链。
              </p>
            </div>
            <label className="lk-btn lk-btn-primary lk-btn-sm cursor-pointer">
              <span className="lk-btn-label">选择文件</span>
              <input
                type="file"
                multiple
                className="sr-only"
                disabled={!canWrite}
                onChange={(e) => {
                  handleSelectFiles(e.target.files);
                  e.target.value = "";
                }}
              />
            </label>
          </div>
        ) : null}

        {/* 分享成功后的多格式复制区 */}
        {sharedResource ? (
          <section className="dash-section dash-section-divider">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-base font-semibold text-[var(--fg)]">
                文件分享输出：{sharedResource.title}
              </h2>
              <div className="flex gap-2">
                <Button size="sm" variant="secondary" leadingIcon="qr" onClick={() => setQrTarget(sharedResource)}>
                  二维码
                </Button>
                <Link
                  to="/w/$slug/resources/$id"
                  params={{ slug: currentWs.slug, id: sharedResource.id }}
                  className="lk-btn lk-btn-ghost lk-btn-sm no-underline"
                >
                  管理详情
                </Link>
              </div>
            </div>
            <div className="grid gap-3 md:grid-cols-2">
              <CopyField label="直链地址" value={sharedResource.short_url} />
              <CopyField
                label="Markdown"
                value={
                  sharedIsImage
                    ? `![${sharedResource.title}](${sharedResource.short_url})`
                    : `[${sharedResource.title}](${sharedResource.short_url})`
                }
              />
              <CopyField label="HTML" value={`<a href="${sharedResource.short_url}">${sharedResource.title}</a>`} />
              <CopyField label="BBCode" value={`[url=${sharedResource.short_url}]${sharedResource.title}[/url]`} />
            </div>
          </section>
        ) : null}

        {/* 上传队列（带 aria-live 读屏播报） */}
        {queue.length > 0 ? (
          <section className="dash-section dash-section-divider" aria-live="polite">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-[var(--fg)]">分片上传队列（8 MB / 片）</h2>
              <Button
                size="sm"
                variant="ghost"
                disabled={!queue.some((i) => i.state === "completed" || i.state === "cancelled")}
                onClick={() =>
                  setQueue((q) => q.filter((i) => i.state !== "completed" && i.state !== "cancelled"))
                }
              >
                清理已完成/已取消
              </Button>
            </div>
            <ul className="dash-ledger divide-y divide-[var(--line)]">
              {queue.map((item) => {
                const qm = QUEUE_STATE_META[item.state];
                return (
                  <li key={item.localId} className="dash-list-row space-y-2 px-1 py-3.5 text-sm">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="truncate font-medium text-[var(--fg)]">{item.file.name}</span>
                        <StatusBadge tone={qm.tone} icon={qm.icon} label={qm.label} />
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="lk-tabular text-xs text-[var(--muted)]">
                          {formatBytes(item.uploadedBytes)} / {formatBytes(item.file.size)}（{item.progress}%）
                        </span>
                        {item.state === "uploading" ? (
                          <Button
                            size="sm"
                            variant="danger"
                            onClick={() => {
                              cancelMapRef.current.set(item.localId, true);
                            }}
                          >
                            取消上传
                          </Button>
                        ) : item.state === "failed" || item.state === "cancelled" ? (
                          <>
                            <Button
                              size="sm"
                              variant="secondary"
                              onClick={() =>
                                void runMultipartUpload({
                                  ...item,
                                  uploadId: item.state === "cancelled" ? undefined : item.uploadId,
                                  uploadedBytes: item.state === "cancelled" ? 0 : item.uploadedBytes,
                                  progress: item.state === "cancelled" ? 0 : item.progress,
                                })
                              }
                            >
                              {item.state === "cancelled" ? "重新上传" : "重试"}
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() =>
                                setQueue((q) => q.filter((x) => x.localId !== item.localId))
                              }
                            >
                              移除
                            </Button>
                          </>
                        ) : null}
                      </div>
                    </div>
                    <div className="h-2 w-full overflow-hidden rounded-full bg-[var(--surface-subtle)]">
                      <div
                        className={`h-full w-full origin-left transition-transform duration-150 ${
                          item.state === "failed"
                            ? "bg-[var(--danger)]"
                            : item.state === "completed"
                              ? "bg-[var(--ok)]"
                              : "bg-[var(--brand)]"
                        }`}
                        style={{ transform: `scaleX(${Math.max(0, Math.min(1, item.progress / 100))})` }}
                      />
                    </div>
                    {item.error ? (
                      <p className="text-xs leading-relaxed text-[var(--danger)]">{item.error}</p>
                    ) : null}
                    {item.state === "cancelled" && !item.error ? (
                      <p className="text-xs text-[var(--muted)]">已取消本次上传并释放预占存储额度，可点击「重新上传」再次发起。</p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </section>
        ) : null}

        {/* 文件对象列表 */}
        <section className="dash-section dash-section-divider">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-base font-semibold text-[var(--fg)]">已上传文件</h2>
            <span className="lk-tabular text-xs text-[var(--muted)]">共 {files.length} 项</span>
          </div>
          {filesQuery.isError ? (
            <div className="py-8">
              <EmptyState
                kind="error"
                title="加载文件列表失败"
                description={formatApiError(filesQuery.error)}
                action={
                  <Button variant="secondary" onClick={() => void filesQuery.refetch()}>
                    重试
                  </Button>
                }
              />
            </div>
          ) : filesQuery.isLoading ? (
            <div className="py-2">
              <TableSkeleton rows={5} cols={5} />
            </div>
          ) : files.length === 0 ? (
            <div className="py-8">
              <EmptyState kind="empty" title="还没有上传文件" description="上传的文件会先完成安全扫描，通过后即可生成公开分享链接。" />
            </div>
          ) : (
            <div className="dash-table-frame">
              <table className="dash-table">
                <thead>
                  <tr>
                    <th>文件名 / 类型</th>
                    <th>大小</th>
                    <th>安全扫描</th>
                    <th>上传时间</th>
                    <th className="text-right">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {files.map((f) => {
                    const sm = SCAN_META[f.scan];
                    return (
                      <tr key={f.id}>
                        <td>
                          <div className="font-medium text-[var(--fg)]">{f.filename}</div>
                          <div className="lk-mono text-xs text-[var(--muted)]">{f.media_type}</div>
                        </td>
                        <td className="lk-tabular text-xs">{formatBytes(f.size_bytes)}</td>
                        <td>
                          <StatusBadge
                            tone={sm.tone}
                            icon={f.scan === "clean" ? "ok" : f.scan === "rejected" ? "danger" : "pending"}
                            label={sm.label}
                          />
                        </td>
                        <td className="lk-tabular text-xs text-[var(--muted)]">{formatDateTime(f.created_at)}</td>
                        <td className="whitespace-nowrap text-right">
                          <div className="inline-flex items-center gap-2">
                            <Button
                              size="sm"
                              variant="secondary"
                              disabled={!canWrite || f.scan !== "clean"}
                              title={f.scan !== "clean" ? "仅扫描通过的文件可生成公开分享" : undefined}
                              onClick={() => void handleCreateShare(f)}
                            >
                              创建分享
                            </Button>
                            <Button
                              size="sm"
                              variant="danger-ghost"
                              disabled={!canWrite}
                              onClick={() => setPurgeTarget(f)}
                            >
                              删除
                            </Button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>

      <ConfirmDialog
        open={purgeTarget !== null}
        onOpenChange={(open) => {
          if (!open) setPurgeTarget(null);
        }}
        title="确认删除文件对象？"
        targetName={purgeTarget?.filename}
        description="仅未被引用的文件可删除，删除后将释放存储空间额度。"
        tone="danger"
        reversible={false}
        confirmLabel="确认删除"
        onConfirm={async () => {
          const t = purgeTarget;
          setPurgeTarget(null);
          if (!t) return;
          try {
            await purgeFile(wid, t.id);
            await Promise.all([filesQuery.refetch(), storageQuotaQuery.refetch()]);
            setMsg({ tone: "ok", text: `已删除文件「${t.filename}」。` });
          } catch (err) {
            setMsg({ tone: "danger", text: formatApiError(err) });
          }
        }}
      />

      {qrTarget ? (
        <QrCodeModal
          open={true}
          onClose={() => setQrTarget(null)}
          shortUrl={qrTarget.short_url}
          slug={qrTarget.slug}
        />
      ) : null}
    </DashboardShell>
  );
}
