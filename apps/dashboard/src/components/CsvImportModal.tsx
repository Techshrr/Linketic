import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Alert, Button, Field, Select, X } from "@linketic/ui";
import { formatApiError } from "../lib/api";
import { getWorkspaceJob } from "../lib/apiM3";
import {
  completeUpload,
  createUpload,
  importCsvResources,
  listFiles,
  signUploadPart,
  type JobData,
} from "../lib/apiM4";
import { formatJobStateZh } from "../lib/meta";
import { buildScopePrefix, useScope } from "../lib/scope";

export interface CsvImportModalProps {
  open: boolean;
  onClose: () => void;
  workspaceId: string;
  onImported: () => void;
}

/**
 * CSV 批量导入弹窗（严格对齐 OpenAPI ImportCsvInput { file_id, dry_run }）。
 * 支持直接从本地选择 CSV 上传并等待扫描，或选择已有通过扫描的 CSV 文件；
 * 先执行 dry_run=true 预检，再确认正式异步导入并轮询任务进度。
 */
export function CsvImportModal({ open, onClose, workspaceId, onImported }: CsvImportModalProps) {
  const { scope } = useScope();
  const basePrefix = buildScopePrefix({ ...scope, workspaceId });
  const [selectedFileId, setSelectedFileId] = useState("");
  const [busy, setBusy] = useState(false);
  const [uploadingLocal, setUploadingLocal] = useState(false);
  const [localUploadNote, setLocalUploadNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [job, setJob] = useState<JobData | null>(null);
  const [dryRunDone, setDryRunDone] = useState(false);
  const pollTimerRef = useRef<number | null>(null);
  const pollFailCountRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const stopPolling = () => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  useEffect(() => {
    stopPolling();
    pollFailCountRef.current = 0;
    setSelectedFileId("");
    setBusy(false);
    setUploadingLocal(false);
    setLocalUploadNote(null);
    setError(null);
    setPollError(null);
    setJob(null);
    setDryRunDone(false);
    return () => stopPolling();
  }, [open, workspaceId]);

  const filesQuery = useQuery({
    queryKey: [...basePrefix, "csv-import-files"],
    queryFn: () => listFiles(workspaceId),
    enabled: open && Boolean(workspaceId),
    refetchInterval: (q) =>
      (q.state.data ?? []).some((f) => f.scan === "pending" && f.filename.toLowerCase().endsWith(".csv"))
        ? 2000
        : false,
  });

  if (!open) return null;

  const csvFiles = (filesQuery.data ?? []).filter(
    (f) => f.scan === "clean" && (f.filename.toLowerCase().endsWith(".csv") || f.media_type.includes("csv")),
  );
  const pendingCsvCount = (filesQuery.data ?? []).filter(
    (f) => f.scan === "pending" && (f.filename.toLowerCase().endsWith(".csv") || f.media_type.includes("csv")),
  ).length;

  const handleUploadLocalCsv = async (file: File) => {
    if (!file.name.toLowerCase().endsWith(".csv") && !file.type.includes("csv")) {
      setError("请选择 UTF-8 编码的 .csv 文件。");
      return;
    }
    if (file.size === 0 || file.size > 5 * 1000 * 1000) {
      setError("CSV 文件大小需在 1 B 到 5 MB 之间。");
      return;
    }
    setUploadingLocal(true);
    setError(null);
    setLocalUploadNote(null);
    setDryRunDone(false);
    setJob(null);
    stopPolling();
    try {
      const upload = await createUpload(workspaceId, {
        filename: file.name,
        size_bytes: file.size,
        mime_type: "text/csv",
      });
      const signed = await signUploadPart(workspaceId, upload.id, 1);
      const putRes = await fetch(signed.url, {
        method: "PUT",
        headers: signed.headers,
        body: file,
      });
      if (!putRes.ok) {
        throw new Error(`上传 CSV 分片失败（HTTP ${putRes.status}）。`);
      }
      const etag = putRes.headers.get("ETag")?.replace(/"/g, "") || `part-1-${file.size}`;
      await completeUpload(workspaceId, upload.id, [{ part_number: 1, etag }]);
      setLocalUploadNote(`「${file.name}」已上传成功，正在执行安全扫描，通过后自动出现在下方列表中。`);
      await filesQuery.refetch();
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setUploadingLocal(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const pollJob = (jobId: string) => {
    stopPolling();
    pollFailCountRef.current = 0;
    setPollError(null);
    pollTimerRef.current = window.setInterval(() => {
      void getWorkspaceJob(workspaceId, jobId)
        .then((latest) => {
          pollFailCountRef.current = 0;
          setPollError(null);
          setJob(latest);
          if (latest.state === "succeeded" || latest.state === "failed" || latest.state === "cancelled") {
            stopPolling();
            if (latest.state === "succeeded") onImported();
          }
        })
        .catch((err) => {
          pollFailCountRef.current += 1;
          if (pollFailCountRef.current >= 3) {
            stopPolling();
            setPollError(`同步导入任务进度失败：${formatApiError(err)}，请点击下方按钮重新查询。`);
          }
        });
    }, 1000);
  };

  const runImport = async (dryRun: boolean) => {
    if (!selectedFileId) {
      setError("请先选择已通过扫描的 CSV 文件（≤1000 条 / 5 MB）。");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const created = await importCsvResources(workspaceId, selectedFileId, dryRun);
      setJob(created);
      if (dryRun) setDryRunDone(true);
      pollJob(created.id);
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="lk-dialog-backdrop" role="presentation" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="csv-import-title"
        className="lk-dialog max-w-lg"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 id="csv-import-title" className="lk-dialog-title">CSV 批量导入短链接</h2>
            <p className="mt-1 text-xs text-[var(--muted)]">
              支持 UTF-8（含 BOM），单批 ≤1000 条 / 5 MB；先预检再正式导入。
            </p>
          </div>
          <button type="button" className="lk-icon-btn" onClick={onClose} aria-label="关闭 CSV 导入弹窗">
            <X size={20} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </div>

        <div className="mt-4 space-y-4">
          {error ? <Alert tone="danger">{error}</Alert> : null}
          {pollError ? (
            <Alert tone="warn">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>{pollError}</span>
                {job ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => pollJob(job.id)}
                  >
                    重试查询
                  </Button>
                ) : null}
              </div>
            </Alert>
          ) : null}
          {localUploadNote ? <Alert tone="ok">{localUploadNote}</Alert> : null}

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed border-[var(--line-strong)] bg-[var(--surface-subtle)]/50 px-3.5 py-2.5 text-xs">
            <span className="text-[var(--muted)]">支持直接从本机上传 CSV 文件（自动安全扫描）</span>
            <input
              ref={fileInputRef}
              type="file"
              accept=".csv,text/csv"
              className="sr-only"
              disabled={uploadingLocal}
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void handleUploadLocalCsv(file);
              }}
            />
            <Button
              type="button"
              variant="secondary"
              size="sm"
              pending={uploadingLocal}
              loadingLabel="上传中…"
              onClick={() => fileInputRef.current?.click()}
            >
              上传本地 CSV
            </Button>
          </div>

          <Field label="选择已通过扫描的 CSV 文件">
            {(props) => (
              <Select
                {...props}
                value={selectedFileId}
                onChange={(e) => {
                  setSelectedFileId(e.target.value);
                  setDryRunDone(false);
                  setJob(null);
                  stopPolling();
                }}
              >
                <option value="">请选择文件…</option>
                {csvFiles.map((f) => (
                  <option key={f.id} value={f.id}>{f.filename}</option>
                ))}
              </Select>
            )}
          </Field>

          {csvFiles.length === 0 ? (
            <Alert tone="info">
              {pendingCsvCount > 0
                ? `检测到 ${pendingCsvCount} 个 CSV 文件正在安全扫描中，通过后将自动刷新可选。`
                : "当前暂无通过扫描的 CSV 文件，可直接点击上方「上传本地 CSV」。"}
            </Alert>
          ) : null}

          {job ? (
            <Alert tone={job.state === "failed" ? "danger" : job.state === "succeeded" ? "ok" : "info"}>
              任务状态：<strong>{formatJobStateZh(job.state)}</strong> · 进度：{job.progress}%
              {job.error_code ? `（错误：${job.error_code}）` : ""}
            </Alert>
          ) : null}

          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={onClose}>
              关闭
            </Button>
            <Button
              variant="secondary"
              size="sm"
              pending={busy}
              disabled={!selectedFileId}
              onClick={() => void runImport(true)}
            >
              执行预检
            </Button>
            <Button
              variant="primary"
              size="sm"
              pending={busy}
              disabled={!selectedFileId || !dryRunDone}
              onClick={() => void runImport(false)}
            >
              确认正式导入
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
