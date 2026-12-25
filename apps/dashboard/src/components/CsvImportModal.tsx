import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Alert, Button, Field, Select, X } from "@linketic/ui";
import { formatApiError } from "../lib/api";
import { getWorkspaceJob } from "../lib/apiM3";
import { importCsvResources, listFiles, type JobData } from "../lib/apiM4";
import { formatJobStateZh } from "../lib/meta";

export interface CsvImportModalProps {
  open: boolean;
  onClose: () => void;
  workspaceId: string;
  onImported: () => void;
}

/**
 * CSV 批量导入弹窗（严格对齐 OpenAPI ImportCsvInput { file_id, dry_run }）。
 * 先调用 dry_run=true 预检，再确认正式异步导入并轮询 Job 进度（关闭/卸载自动清理定时器）。
 */
export function CsvImportModal({ open, onClose, workspaceId, onImported }: CsvImportModalProps) {
  const [selectedFileId, setSelectedFileId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [job, setJob] = useState<JobData | null>(null);
  const [dryRunDone, setDryRunDone] = useState(false);
  const pollTimerRef = useRef<number | null>(null);

  const stopPolling = () => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  useEffect(() => {
    if (!open) {
      stopPolling();
    }
    return () => stopPolling();
  }, [open]);

  const filesQuery = useQuery({
    queryKey: ["csv-import-files", workspaceId],
    queryFn: () => listFiles(workspaceId),
    enabled: open && Boolean(workspaceId),
  });

  if (!open) return null;

  const csvFiles = (filesQuery.data ?? []).filter(
    (f) => f.scan === "clean" && (f.filename.toLowerCase().endsWith(".csv") || f.media_type.includes("csv")),
  );

  const pollJob = (jobId: string) => {
    stopPolling();
    pollTimerRef.current = window.setInterval(() => {
      void getWorkspaceJob(workspaceId, jobId)
        .then((latest) => {
          setJob(latest);
          if (latest.state === "succeeded" || latest.state === "failed" || latest.state === "cancelled") {
            stopPolling();
            if (latest.state === "succeeded") onImported();
          }
        })
        .catch(() => stopPolling());
    }, 1000);
  };

  const runImport = async (dryRun: boolean) => {
    if (!selectedFileId) {
      setError("请先在「文件存储」上传并通过扫描的 UTF-8 CSV 文件（≤1000 条 / 5 MB）。");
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
            <h2 id="csv-import-title" className="lk-dialog-title">CSV 批量导入短链</h2>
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
              当前空间暂无扫描通过的 CSV 文件，请先前往「文件存储」上传 CSV 文件并等待扫描通过。
            </Alert>
          ) : null}

          {job ? (
            <Alert tone={job.state === "failed" ? "danger" : job.state === "succeeded" ? "ok" : "info"}>
              任务 ID：<code className="text-xs">{job.id}</code> · 状态：<strong>{formatJobStateZh(job.state)}</strong> · 进度：{job.progress}%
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
