import { useEffect, useRef, useState, type ChangeEvent, type DragEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Button,
  ConfirmDialog,
  Icon,
  Skeleton,
  StatusBadge,
  toast,
} from "@linketic/ui";
import { useStaffAuth } from "../lib/staffAuth";
import { staffFetch } from "../lib/staffClient";
import {
  readAdminBootstrapBrand,
  syncAdminBootstrapBrand,
} from "./brandBootstrap";

export type BrandAssetSlot =
  | "logo_light"
  | "logo_dark"
  | "favicon"
  | "og_image"
  | "footer_qr_1"
  | "footer_qr_2";

export interface BrandAssetMetaItem {
  slot: BrandAssetSlot;
  exists: boolean;
  mime_type?: string;
  byte_size?: number;
  sha256?: string;
  url?: string;
  updated_at?: string;
}

export interface BrandAssetsPublicMap {
  logo_light_url?: string;
  logo_dark_url?: string;
  favicon_url?: string;
  og_image_url?: string;
  footer_qr_1_url?: string;
  footer_qr_2_url?: string;
  versions?: Record<string, string>;
}

export interface BrandAssetsResponse {
  items: BrandAssetMetaItem[];
  brand_assets: BrandAssetsPublicMap;
}

export const MAX_BRAND_ASSET_BYTES = 2 * 1024 * 1024;

interface SlotSpec {
  title: string;
  subtitle: string;
  accept: string;
  formatsLabel: string;
  previewMode: "dual-light" | "dual-dark" | "favicon" | "og" | "qr";
  sizeHint: string;
  publicUrlKey: keyof Pick<
    BrandAssetsPublicMap,
    | "logo_light_url"
    | "logo_dark_url"
    | "favicon_url"
    | "og_image_url"
    | "footer_qr_1_url"
    | "footer_qr_2_url"
  >;
}

const SLOT_SPECS: Record<BrandAssetSlot, SlotSpec> = {
  logo_light: {
    title: "浅色模式 Logo",
    subtitle: "用于浅色主题顶栏、官网与事务邮件页头",
    accept: "image/png,image/webp,image/svg+xml,.png,.webp,.svg",
    formatsLabel: "PNG / WebP / SVG",
    previewMode: "dual-light",
    sizeHint: "推荐横向透明底 · 高度 48–96px · ≤2MB",
    publicUrlKey: "logo_light_url",
  },
  logo_dark: {
    title: "深色模式 Logo",
    subtitle: "用于深色主题顶栏，未上传时自动回落浅色 Logo",
    accept: "image/png,image/webp,image/svg+xml,.png,.webp,.svg",
    formatsLabel: "PNG / WebP / SVG",
    previewMode: "dual-dark",
    sizeHint: "推荐浅色反白透明底 · ≤2MB",
    publicUrlKey: "logo_dark_url",
  },
  favicon: {
    title: "网站图标（Favicon）",
    subtitle: "用于浏览器标签页、书签与搜索结果图标",
    accept: "image/png,image/x-icon,image/vnd.microsoft.icon,image/svg+xml,.png,.ico,.svg",
    formatsLabel: "PNG / ICO / SVG",
    previewMode: "favicon",
    sizeHint: "推荐 1:1 正方形（32×32 或 64×64）· ≤2MB",
    publicUrlKey: "favicon_url",
  },
  og_image: {
    title: "OG 社交分享封面图",
    subtitle: "用于微信、Twitter、飞书与社交媒体链接卡片封面",
    accept: "image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp",
    formatsLabel: "PNG / JPEG / WebP",
    previewMode: "og",
    sizeHint: "推荐 1200×630 横版封面 · ≤2MB",
    publicUrlKey: "og_image_url",
  },
  footer_qr_1: {
    title: "页脚二维码位 1",
    subtitle: "官网页脚品牌简介下方展示（如微信公众号）",
    accept: "image/png,image/jpeg,image/webp,image/svg+xml,.png,.jpg,.jpeg,.webp,.svg",
    formatsLabel: "PNG / JPG / WebP / SVG",
    previewMode: "qr",
    sizeHint: "推荐 1:1 正方形（≥200×200px）· ≤2MB",
    publicUrlKey: "footer_qr_1_url",
  },
  footer_qr_2: {
    title: "页脚二维码位 2",
    subtitle: "官网页脚品牌简介下方展示（如客服或交流群）",
    accept: "image/png,image/jpeg,image/webp,image/svg+xml,.png,.jpg,.jpeg,.webp,.svg",
    formatsLabel: "PNG / JPG / WebP / SVG",
    previewMode: "qr",
    sizeHint: "推荐 1:1 正方形（≥200×200px）· ≤2MB",
    publicUrlKey: "footer_qr_2_url",
  },
};

function formatByteSize(bytes?: number): string {
  if (!bytes || bytes <= 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatMimeShort(mime?: string): string {
  switch (mime) {
    case "image/png":
      return "PNG";
    case "image/jpeg":
      return "JPEG";
    case "image/webp":
      return "WebP";
    case "image/svg+xml":
      return "SVG";
    case "image/x-icon":
      return "ICO";
    default:
      return mime || "—";
  }
}

export function useStaffBrandAssets() {
  const { staff, role } = useStaffAuth();
  const canRead = Boolean(
    staff && (role === "super_admin" || role === "ops" || role === "security"),
  );
  return useQuery({
    queryKey: ["staff", role ?? "anon", "brand-assets"],
    queryFn: () =>
      staffFetch<BrandAssetsResponse>("/api/v1/staff/settings/brand-assets"),
    enabled: canRead,
    staleTime: 60_000,
  });
}

function isAllowedClientFile(slot: BrandAssetSlot, file: File): string | null {
  if (file.size === 0) return "上传文件为空，请重新选择图片。";
  if (file.size > MAX_BRAND_ASSET_BYTES) {
    return `文件体积为 ${formatByteSize(file.size)}，超过 2 MB 上限。`;
  }
  const name = file.name.toLowerCase();
  const type = (file.type || "").toLowerCase();
  if (slot === "favicon") {
    const ok =
      type === "image/png" ||
      type === "image/x-icon" ||
      type === "image/vnd.microsoft.icon" ||
      type === "image/svg+xml" ||
      name.endsWith(".png") ||
      name.endsWith(".ico") ||
      name.endsWith(".svg");
    if (!ok) return "Favicon 仅支持 PNG、ICO 或 SVG 格式。";
    return null;
  }
  if (slot === "og_image") {
    const ok =
      type === "image/png" ||
      type === "image/jpeg" ||
      type === "image/webp" ||
      name.endsWith(".png") ||
      name.endsWith(".jpg") ||
      name.endsWith(".jpeg") ||
      name.endsWith(".webp");
    if (!ok) return "OG 封面图仅支持 PNG、JPEG 或 WebP 格式。";
    return null;
  }
  if (slot === "footer_qr_1" || slot === "footer_qr_2") {
    const ok =
      type === "image/png" ||
      type === "image/jpeg" ||
      type === "image/webp" ||
      type === "image/svg+xml" ||
      name.endsWith(".png") ||
      name.endsWith(".jpg") ||
      name.endsWith(".jpeg") ||
      name.endsWith(".webp") ||
      name.endsWith(".svg");
    if (!ok) return "页脚二维码仅支持 PNG、JPG、WebP 或 SVG 格式。";
    return null;
  }
  const ok =
    type === "image/png" ||
    type === "image/webp" ||
    type === "image/svg+xml" ||
    name.endsWith(".png") ||
    name.endsWith(".webp") ||
    name.endsWith(".svg");
  if (!ok) return "Logo 仅支持 PNG、WebP 或 SVG 格式。";
  return null;
}

export interface BrandAssetSlotUploaderProps {
  slot: BrandAssetSlot;
  meta?: BrandAssetMetaItem;
  previewUrl?: string;
  canEdit: boolean;
  compact?: boolean;
  onChanged?: (next: BrandAssetsResponse | null) => void;
}

export function BrandAssetSlotUploader({
  slot,
  meta,
  previewUrl,
  canEdit,
  compact = false,
  onChanged,
}: BrandAssetSlotUploaderProps) {
  const spec = SLOT_SPECS[slot];
  const queryClient = useQueryClient();
  const { role } = useStaffAuth();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [imgError, setImgError] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);

  const resolvedUrl = meta?.exists ? previewUrl || meta.url : undefined;
  const displayUrl =
    resolvedUrl && retryNonce > 0
      ? `${resolvedUrl}${resolvedUrl.includes("?") ? "&" : "?"}_r=${retryNonce}`
      : resolvedUrl;

  useEffect(() => {
    setImgError(false);
    setRetryNonce(0);
  }, [resolvedUrl]);

  const syncBootstrapFromNext = (
    next: BrandAssetsResponse | null,
    optimisticUrl?: string | null,
  ) => {
    const current = readAdminBootstrapBrand();
    const overviewCached = queryClient.getQueryData<{
      settings_summary?: { brand_name?: string };
    }>(["staff", role ?? "anon", "overview"]);
    const brandName =
      overviewCached?.settings_summary?.brand_name ||
      current?.brand_name ||
      "Linketic";
    if (next?.brand_assets) {
      syncAdminBootstrapBrand({
        brand_name: brandName,
        brand_assets: {
          logo_light_url: next.brand_assets.logo_light_url || undefined,
          logo_dark_url: next.brand_assets.logo_dark_url || undefined,
          favicon_url: next.brand_assets.favicon_url || undefined,
          og_image_url: next.brand_assets.og_image_url || undefined,
          footer_qr_1_url: next.brand_assets.footer_qr_1_url || undefined,
          footer_qr_2_url: next.brand_assets.footer_qr_2_url || undefined,
        },
      });
      return;
    }
    const mergedAssets = { ...(current?.brand_assets ?? {}) };
    if (optimisticUrl) {
      mergedAssets[spec.publicUrlKey] = optimisticUrl;
    } else if (optimisticUrl === null) {
      delete mergedAssets[spec.publicUrlKey];
    }
    syncAdminBootstrapBrand({
      brand_name: brandName,
      brand_assets: mergedAssets,
    });
  };

  const invalidateBrandQueries = async (optimisticUrl?: string | null) => {
    const next = await queryClient
      .fetchQuery({
        queryKey: ["staff", role ?? "anon", "brand-assets"],
        queryFn: () =>
          staffFetch<BrandAssetsResponse>("/api/v1/staff/settings/brand-assets"),
      })
      .catch(() => null);
    syncBootstrapFromNext(next, optimisticUrl);
    void queryClient.invalidateQueries({ queryKey: ["staff", role ?? "anon", "seo-preview"] });
    void queryClient.invalidateQueries({ queryKey: ["staff", role ?? "anon", "overview"] });
    onChanged?.(next);
  };

  const handleUpload = async (file: File) => {
    if (!canEdit || uploading) return;
    const validationErr = isAllowedClientFile(slot, file);
    if (validationErr) {
      toast.show({ tone: "danger", title: "无法上传", message: validationErr });
      return;
    }

    setUploading(true);
    setImgError(false);
    try {
      const formData = new FormData();
      formData.append("file", file);
      const uploaded = await staffFetch<BrandAssetMetaItem>(
        `/api/v1/staff/settings/brand-assets/${slot}`,
        {
          method: "POST",
          body: formData,
        },
      );
      await invalidateBrandQueries(uploaded?.url);
      toast.show({
        tone: "ok",
        title: `${spec.title}已更新`,
        message: "已同步至运营后台与公开品牌元数据。",
      });
    } catch (err) {
      toast.show({
        tone: "danger",
        title: `上传${spec.title}失败`,
        message: err instanceof Error ? err.message : "请检查图片格式与体积后重试。",
      });
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const handleDelete = async () => {
    if (!canEdit || deleting) return;
    setDeleting(true);
    try {
      await staffFetch<{ ok: boolean; slot: string; deleted: boolean }>(
        `/api/v1/staff/settings/brand-assets/${slot}`,
        { method: "DELETE" },
      );
      setConfirmOpen(false);
      setImgError(false);
      await invalidateBrandQueries(null);
      toast.show({
        tone: "ok",
        title: isQrSlot ? `${spec.title}已移除` : `${spec.title}已恢复默认`,
        message: isQrSlot
          ? "已删除二维码图片，官网页脚将自动隐藏该位。"
          : "已移除自定义图片并回退至系统默认标识。",
      });
    } catch (err) {
      toast.show({
        tone: "danger",
        title: isQrSlot ? "移除二维码失败" : "恢复默认失败",
        message: err instanceof Error ? err.message : "请稍后重试。",
      });
    } finally {
      setDeleting(false);
    }
  };

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (file) void handleUpload(file);
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (!canEdit || uploading) return;
    if (!dragging) setDragging(true);
  };

  const handleDragLeave = () => {
    if (dragging) setDragging(false);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    if (!canEdit || uploading) return;
    const file = event.dataTransfer.files?.[0];
    if (file) void handleUpload(file);
  };

  const isQrSlot = slot === "footer_qr_1" || slot === "footer_qr_2";

  const renderPreview = () => {
    if (spec.previewMode === "qr") {
      const hasImage = Boolean(resolvedUrl && !imgError);
      return (
        <div className="flex items-center justify-center rounded-lg border border-dashed border-[var(--line)] bg-[var(--surface-subtle)] p-4">
          <div
            className={`flex h-[100px] w-[100px] items-center justify-center overflow-hidden rounded-[10px] border p-[6px] ${
              hasImage
                ? "border-[rgba(15,23,42,0.08)] bg-white"
                : "border-[var(--line)] bg-[var(--surface-subtle)]"
            }`}
          >
            {hasImage ? (
              <img
                src={resolvedUrl}
                alt={`${spec.title} 预览`}
                className="h-[88px] w-[88px] object-contain"
                onError={() => setImgError(true)}
              />
            ) : (
              <span className="text-center text-[11px] leading-snug text-[var(--muted)]">
                暂未上传
                <br />
                前端自动隐藏
              </span>
            )}
          </div>
        </div>
      );
    }

    if (spec.previewMode === "og") {
      return (
        <div className="adm-og-checker flex aspect-[1200/630] w-full items-center justify-center overflow-hidden rounded-lg border border-[var(--line)]">
          {resolvedUrl && !imgError ? (
            <img
              src={resolvedUrl}
              alt={`${spec.title} 预览`}
              className="h-full w-full object-cover"
              onError={() => setImgError(true)}
            />
          ) : (
            <div className="flex flex-col items-center gap-1.5 px-4 text-center text-xs">
              <Icon name="stats" size="toolbar" />
              <span>尚未上传自定义封面（推荐 1200×630）</span>
            </div>
          )}
        </div>
      );
    }

    if (spec.previewMode === "favicon") {
      return (
        <div className="grid grid-cols-2 gap-2.5">
          <div className="adm-checker-light flex h-[78px] flex-col items-center justify-center gap-1.5 rounded-lg border border-[var(--line)] px-2">
            {resolvedUrl && !imgError ? (
              <img
                src={resolvedUrl}
                alt="浅色背景 Favicon 预览"
                className="h-8 w-8 object-contain"
                onError={() => setImgError(true)}
              />
            ) : (
              <svg
                viewBox="0 0 24 24"
                width="26"
                height="26"
                fill="none"
                stroke="#2563eb"
                strokeWidth="2.1"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M9.5 14.5 14.5 9.5" />
                <path d="M11 7.2 12.6 5.6a3.9 3.9 0 0 1 5.5 5.5L16.5 12.7" />
                <path d="M13 16.8 11.4 18.4a3.9 3.9 0 0 1-5.5-5.5l1.6-1.6" />
              </svg>
            )}
            <span className="text-[11px] font-medium text-[#52525b]">浅白棋盘</span>
          </div>
          <div className="adm-checker-dark flex h-[78px] flex-col items-center justify-center gap-1.5 rounded-lg border border-[var(--line)] px-2">
            {resolvedUrl && !imgError ? (
              <img
                src={resolvedUrl}
                alt="深色背景 Favicon 预览"
                className="h-8 w-8 object-contain"
                onError={() => setImgError(true)}
              />
            ) : (
              <svg
                viewBox="0 0 24 24"
                width="26"
                height="26"
                fill="none"
                stroke="#60a5fa"
                strokeWidth="2.1"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M9.5 14.5 14.5 9.5" />
                <path d="M11 7.2 12.6 5.6a3.9 3.9 0 0 1 5.5 5.5L16.5 12.7" />
                <path d="M13 16.8 11.4 18.4a3.9 3.9 0 0 1-5.5-5.5l1.6-1.6" />
              </svg>
            )}
            <span className="text-[11px] font-medium text-[#d4d4d8]">深暗棋盘</span>
          </div>
        </div>
      );
    }

    const renderLogoContent = (tone: "light" | "dark") => {
      if (displayUrl && !imgError) {
        return (
          <img
            key={`${displayUrl}-${retryNonce}`}
            src={displayUrl}
            alt={`${spec.title}（${tone === "light" ? "浅色" : "深色"}底）`}
            className="h-8 w-auto max-h-9 max-w-[160px] object-contain"
            onError={() => setImgError(true)}
          />
        );
      }
      if (meta?.exists && imgError) {
        return (
          <span
            className="inline-flex items-center gap-1.5 text-[11px]"
            style={{ color: tone === "light" ? "#b91c1c" : "#fca5a5" }}
          >
            <span>预览加载失败</span>
            <button
              type="button"
              className="font-medium underline underline-offset-2"
              onClick={() => {
                setImgError(false);
                setRetryNonce((n) => n + 1);
              }}
            >
              重试
            </button>
          </span>
        );
      }
      return (
        <span
          className="inline-flex items-center gap-2 text-sm font-semibold"
          style={{ color: tone === "light" ? "#09090b" : "#fafafa" }}
        >
          <svg
            viewBox="0 0 24 24"
            width="18"
            height="18"
            fill="none"
            stroke={tone === "light" ? "#2563eb" : "#60a5fa"}
            strokeWidth="2.1"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M9.5 14.5 14.5 9.5" />
            <path d="M11 7.2 12.6 5.6a3.9 3.9 0 0 1 5.5 5.5L16.5 12.7" />
            <path d="M13 16.8 11.4 18.4a3.9 3.9 0 0 1-5.5-5.5l1.6-1.6" />
          </svg>
          <span>默认标识</span>
        </span>
      );
    };

    return (
      <div className="grid grid-cols-2 gap-2.5">
        <div
          className="adm-checker-light flex h-[78px] flex-col items-center justify-center gap-1 rounded-lg border border-[var(--line)] px-3"
          title="浅白棋盘预览"
        >
          <div className="flex h-10 items-center justify-center">{renderLogoContent("light")}</div>
          <span className="text-[11px] font-medium text-[#52525b]">浅白棋盘</span>
        </div>
        <div
          className="adm-checker-dark flex h-[78px] flex-col items-center justify-center gap-1 rounded-lg border border-[var(--line)] px-3"
          title="深暗棋盘预览"
        >
          <div className="flex h-10 items-center justify-center">{renderLogoContent("dark")}</div>
          <span className="text-[11px] font-medium text-[#d4d4d8]">深暗棋盘</span>
        </div>
      </div>
    );
  };

  return (
    <div
      className={compact ? "flex h-full min-w-0 flex-col gap-3" : "flex h-full min-w-0 flex-col gap-3 py-1"}
      data-dragging={dragging ? "true" : undefined}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold text-[var(--fg)]">{spec.title}</h3>
            <StatusBadge
              tone={meta?.exists ? "ok" : "neutral"}
              label={meta?.exists ? "已自定义" : "默认"}
              dot={false}
            />
          </div>
          <p className="text-xs leading-relaxed text-[var(--muted)]">{spec.subtitle}</p>
        </div>
      </div>

      {renderPreview()}

      <div className="flex flex-wrap items-center justify-between gap-2 overflow-hidden pr-0.5 text-[11.5px] text-[var(--muted)]">
        <span className="lk-tabular">
          {meta?.exists
            ? `${formatMimeShort(meta.mime_type)} · ${formatByteSize(meta.byte_size)}`
            : `${spec.formatsLabel} · ${spec.sizeHint}`}
        </span>
        {meta?.exists && meta.sha256 ? (
          <span className="lk-mono shrink-0 text-[11px] tabular-nums">#{meta.sha256.slice(0, 8)}</span>
        ) : null}
      </div>

      <input
        ref={fileInputRef}
        type="file"
        accept={spec.accept}
        className="sr-only"
        onChange={handleFileChange}
        disabled={!canEdit || uploading}
      />

      {canEdit ? (
        <div className="mt-auto flex flex-wrap items-center gap-2 pt-1">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            pending={uploading}
            loadingLabel="上传中…"
            onClick={() => fileInputRef.current?.click()}
          >
            {meta?.exists ? "替换图片" : "上传图片"}
          </Button>
          {meta?.exists ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={uploading || deleting}
              onClick={() => setConfirmOpen(true)}
            >
              {isQrSlot ? "移除图片" : "恢复默认"}
            </Button>
          ) : null}
        </div>
      ) : (
        <p className="mt-auto pt-1 text-[11.5px] text-[var(--muted)]">
          {isQrSlot
            ? "仅超级管理员可上传或移除页脚二维码。"
            : "仅超级管理员可上传替换或恢复默认品牌资产。"}
        </p>
      )}

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={isQrSlot ? `移除${spec.title}？` : `恢复默认${spec.title}？`}
        description={
          isQrSlot
            ? "删除后官网页脚将不再展示此二维码位，已填写的标题与副标题可保留以便下次重新上传。"
            : "删除自定义上传图片后，运营后台、官网与邮件将自动回退至系统默认标识。"
        }
        confirmLabel={isQrSlot ? "确认移除" : "确认恢复默认"}
        tone="danger"
        pending={deleting}
        onConfirm={() => void handleDelete()}
      />
    </div>
  );
}

/**
 * 品牌标识与图标中心（用于 /settings/general 顶部）：
 * 集中管理浅色 Logo、深色 Logo 与 Favicon。
 */
export function BrandAssetsCenter({ canEdit }: { canEdit: boolean }) {
  const query = useStaffBrandAssets();
  const data = query.data;
  const slots: BrandAssetSlot[] = ["logo_light", "logo_dark", "favicon"];

  const itemBySlot = new Map<BrandAssetSlot, BrandAssetMetaItem>();
  for (const item of data?.items ?? []) {
    itemBySlot.set(item.slot, item);
  }

  return (
    <section className="adm-section space-y-4 pb-6 border-b border-[var(--line)]" aria-label="品牌标识与图标">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-2.5">
          <span className="mt-0.5 text-[var(--muted)]" aria-hidden="true">
            <Icon name="settings" size="inline" />
          </span>
          <div className="space-y-0.5">
            <h2 className="text-sm font-semibold text-[var(--fg)]">品牌标识与图标</h2>
            <p className="text-xs text-[var(--muted)]">
              上传后即时同步至官网、控制台、运营后台与事务邮件。单文件不超过 2 MB，SVG 自动执行安全校验
              <span className="adm-drop-hint">，支持拖拽上传</span>。
            </p>
          </div>
        </div>
        {!canEdit ? (
          <StatusBadge tone="neutral" label="只读预览" dot={false} />
        ) : null}
      </div>

      {query.isLoading ? (
        <div className="grid gap-4 lg:grid-cols-3">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} width="100%" height={192} radius={10} />
          ))}
        </div>
      ) : query.isError ? (
        <p className="rounded-lg border border-[var(--line)] bg-[var(--surface-subtle)] px-4 py-3 text-xs text-[var(--muted)]">
          品牌资产元信息加载失败：{query.error instanceof Error ? query.error.message : "请稍后刷新重试。"}
        </p>
      ) : (
        <div className="grid items-stretch gap-6 lg:grid-cols-3 lg:divide-x lg:divide-[var(--line)]">
          {slots.map((slot, idx) => {
            const spec = SLOT_SPECS[slot];
            const meta = itemBySlot.get(slot);
            const publicUrl = data?.brand_assets?.[spec.publicUrlKey];
            return (
              <div key={slot} className={idx > 0 ? "flex flex-col lg:pl-6" : "flex flex-col"}>
                <BrandAssetSlotUploader
                  slot={slot}
                  meta={meta}
                  previewUrl={publicUrl || meta?.url}
                  canEdit={canEdit}
                />
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
