import { useEffect, useState } from "react";
import QRCode from "qrcode";
import jsQR from "jsqr";
import { Alert, Button, CopyField, Field, Select, TextInput, X } from "@linketic/ui";

export interface QrCodeModalProps {
  open: boolean;
  onClose: () => void;
  shortUrl: string;
  slug: string;
}

/**
 * 本地二维码生成器（零外部网络请求）。
 * 严格遵循 AT-028：安静区 ≥ 4 模块、默认黑白/M 容错；
 * 下载 PNG 前使用 jsQR 解码核对内容与真实短链完全一致，失败自动回退黑白。
 */
export function QrCodeModal({ open, onClose, shortUrl, slug }: QrCodeModalProps) {
  const [size, setSize] = useState<256 | 512 | 1024>(512);
  const [fgColor, setFgColor] = useState("#000000");
  const [bgColor, setBgColor] = useState("#ffffff");
  const [svgMarkup, setSvgMarkup] = useState("");
  const [status, setStatus] = useState<{ tone: "ok" | "warn" | "danger"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void QRCode.toString(shortUrl, {
      type: "svg",
      errorCorrectionLevel: "M",
      margin: 4,
      color: { dark: fgColor, light: bgColor },
    })
      .then((svg) => {
        if (!cancelled) setSvgMarkup(svg);
      })
      .catch(() => {
        if (!cancelled) setSvgMarkup("");
      });
    return () => {
      cancelled = true;
    };
  }, [open, shortUrl, fgColor, bgColor]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const renderAndVerifyPng = async (dark: string, light: string, width: number) => {
    const canvas = document.createElement("canvas");
    await QRCode.toCanvas(canvas, shortUrl, {
      width,
      margin: 4,
      errorCorrectionLevel: "M",
      color: { dark, light },
    });
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("无法创建画布上下文");
    }
    const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const decoded = jsQR(imgData.data, imgData.width, imgData.height);
    return {
      canvas,
      ok: Boolean(decoded && decoded.data === shortUrl),
      decodedText: decoded?.data ?? "",
    };
  };

  const triggerDownload = (href: string, filename: string) => {
    const link = document.createElement("a");
    link.href = href;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  const handleDownloadPng = async () => {
    setBusy(true);
    setStatus(null);
    try {
      let result = await renderAndVerifyPng(fgColor, bgColor, size);
      let fellBack = false;

      if (!result.ok && (fgColor.toLowerCase() !== "#000000" || bgColor.toLowerCase() !== "#ffffff")) {
        // 核验失败自动回退纯黑白高对比配色并再次解码确认
        setFgColor("#000000");
        setBgColor("#ffffff");
        result = await renderAndVerifyPng("#000000", "#ffffff", size);
        fellBack = true;
      }

      if (!result.ok) {
        setStatus({ tone: "danger", text: "二维码解码校验失败，已取消下载以防打印错误码。" });
        return;
      }

      triggerDownload(result.canvas.toDataURL("image/png"), `linketic-${slug}-${size}.png`);
      setStatus(
        fellBack
          ? {
              tone: "warn",
              text: `当前配色识别度不足，已自动回退黑白高对比配色并通过扫码核验（${size}×${size} PNG）。`,
            }
          : {
              tone: "ok",
              text: `已通过本地扫码核验与目标短链完全一致，开始下载 ${size}×${size} PNG。`,
            },
      );
    } catch (err) {
      setStatus({
        tone: "danger",
        text: err instanceof Error ? err.message : "生成二维码失败。",
      });
    } finally {
      setBusy(false);
    }
  };

  const handleDownloadSvg = async () => {
    setBusy(true);
    setStatus(null);
    try {
      // 下载 SVG 前同样先用 512px 画布核验当前配色可读性
      let check = await renderAndVerifyPng(fgColor, bgColor, 512);
      let dark = fgColor;
      let light = bgColor;
      let fellBack = false;
      if (!check.ok && (fgColor !== "#000000" || bgColor !== "#ffffff")) {
        dark = "#000000";
        light = "#ffffff";
        setFgColor(dark);
        setBgColor(light);
        check = await renderAndVerifyPng(dark, light, 512);
        fellBack = true;
      }
      if (!check.ok) {
        setStatus({ tone: "danger", text: "二维码解码校验失败，已取消 SVG 导出。" });
        return;
      }
      const svg = await QRCode.toString(shortUrl, {
        type: "svg",
        errorCorrectionLevel: "M",
        margin: 4,
        color: { dark, light },
      });
      const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      triggerDownload(url, `linketic-${slug}.svg`);
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setStatus(
        fellBack
          ? { tone: "warn", text: "当前配色不可读，已自动回退黑白并导出 SVG。" }
          : { tone: "ok", text: "已通过本地扫码核验，开始下载矢量 SVG。" },
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="lk-dialog-backdrop" role="presentation" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="qr-modal-title"
        className="lk-dialog max-w-lg"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 id="qr-modal-title" className="lk-dialog-title">
              本地二维码导出
            </h2>
            <p className="mt-1 text-xs text-[var(--muted)]">
              安静区 4 模块 · 容错 M 级 · 下载前自动执行本地扫码核验
            </p>
          </div>
          <button
            type="button"
            className="lk-icon-btn"
            onClick={onClose}
            aria-label="关闭二维码弹窗"
          >
            <X size={20} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </div>

        <div className="mt-4 space-y-4">
          <div className="flex justify-center py-2">
            {svgMarkup ? (
              <img
                src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgMarkup)}`}
                alt={`短链 ${shortUrl} 二维码预览`}
                className="h-52 w-52 rounded-xl border border-[var(--line)] bg-white p-1.5 shadow-[var(--shadow-xs)]"
              />
            ) : (
              <div className="flex h-52 w-52 items-center justify-center rounded-xl border border-[var(--line)] bg-[var(--surface-subtle)] text-xs text-[var(--muted)]">
                正在生成二维码…
              </div>
            )}
          </div>

          <CopyField label="编码短网址" value={shortUrl} copyLabel="复制短链" />

          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="PNG 尺寸">
              {(props) => (
                <Select
                  {...props}
                  value={String(size)}
                  onChange={(e) => setSize(Number(e.target.value) as 256 | 512 | 1024)}
                >
                  <option value="256">256 × 256</option>
                  <option value="512">512 × 512</option>
                  <option value="1024">1024 × 1024</option>
                </Select>
              )}
            </Field>
            <Field label="前景色">
              {(props) => (
                <TextInput
                  {...props}
                  type="color"
                  value={fgColor}
                  onChange={(e) => setFgColor(e.target.value)}
                />
              )}
            </Field>
            <Field label="背景色">
              {(props) => (
                <TextInput
                  {...props}
                  type="color"
                  value={bgColor}
                  onChange={(e) => setBgColor(e.target.value)}
                />
              )}
            </Field>
          </div>

          {status ? <Alert tone={status.tone}>{status.text}</Alert> : null}

          <div className="flex flex-wrap justify-end gap-2">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                setFgColor("#000000");
                setBgColor("#ffffff");
                setStatus(null);
              }}
            >
              重置黑白
            </Button>
            <Button
              variant="secondary"
              size="sm"
              pending={busy}
              onClick={() => void handleDownloadSvg()}
            >
              下载 SVG
            </Button>
            <Button
              variant="primary"
              size="sm"
              pending={busy}
              loadingLabel="核验中…"
              onClick={() => void handleDownloadPng()}
            >
              核验并下载 PNG
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
