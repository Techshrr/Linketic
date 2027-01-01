import { useEffect, useState } from "react";
import { cn } from "../utils/cn";
import {
  BRAND_LOGO_ATTR,
  DEFAULT_BRAND_NAME,
  readDocumentTheme,
  sanitizeBrandAssetUrl,
  subscribeDocumentTheme,
  useBrandAssets,
  type BrandThemeMode,
} from "./BrandAssetsContext";

export interface BrandMarkProps {
  /** 链接目标，留空则渲染为非交互 span */
  href?: string;
  /** 可选附加徽记文案，如「控制台」「平台运营后台」 */
  suffix?: string;
  /** 显式覆盖品牌名称（优先级高于 BrandAssetsContext） */
  brandName?: string;
  /** 显式传入浅色主题 Logo URL（优先级高于 BrandAssetsContext） */
  logoLightUrl?: string;
  /** 显式传入深色主题 Logo URL（优先级高于 BrandAssetsContext） */
  logoDarkUrl?: string;
  /** Logo 高度档位：sm=20px、md=24px（默认 h-6）、lg=28px（h-7） */
  size?: "sm" | "md" | "lg";
  className?: string;
}

/**
 * Linketic 品牌标识组件：
 * - 优先使用与当前主题匹配的品牌 Logo（深色优先 logo_dark_url 回落 logo_light_url；浅色优先 logo_light_url）；
 * - 图片加载失败或未配置时自动无痕回退至矢量图标 + 品牌文字；
 * - 支持通过 BrandAssetsContext 全局下发，也支持显式传入 props 覆盖。
 */
export function BrandMark({
  href = "/",
  suffix,
  brandName: brandNameProp,
  logoLightUrl,
  logoDarkUrl,
  size = "md",
  className,
}: BrandMarkProps) {
  const { brandName: ctxBrandName, brandAssets } = useBrandAssets();
  const [theme, setTheme] = useState<BrandThemeMode>("light");
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  useEffect(() => {
    setTheme(readDocumentTheme());
    return subscribeDocumentTheme((nextTheme) => {
      setTheme(nextTheme);
    });
  }, []);

  const resolvedBrandName =
    (typeof brandNameProp === "string" && brandNameProp.trim()) ||
    ctxBrandName ||
    DEFAULT_BRAND_NAME;

  const resolvedLightUrl =
    sanitizeBrandAssetUrl(logoLightUrl) ?? sanitizeBrandAssetUrl(brandAssets.logo_light_url);
  const resolvedDarkUrl =
    sanitizeBrandAssetUrl(logoDarkUrl) ?? sanitizeBrandAssetUrl(brandAssets.logo_dark_url);

  const activeLogoUrl =
    theme === "dark" ? resolvedDarkUrl ?? resolvedLightUrl : resolvedLightUrl;

  useEffect(() => {
    if (activeLogoUrl && failedUrl && failedUrl !== activeLogoUrl) {
      setFailedUrl(null);
    }
  }, [activeLogoUrl, failedUrl]);

  const isForcedFallback = Boolean(activeLogoUrl && failedUrl === activeLogoUrl);
  const showImageLogo = Boolean(activeLogoUrl && !isForcedFallback);
  const logoSizeClass =
    size === "sm"
      ? "lk-brand-logo-sm"
      : size === "lg"
        ? "lk-brand-logo-lg"
        : undefined;

  const content = (
    <>
      {showImageLogo ? (
        <img
          src={activeLogoUrl}
          alt={resolvedBrandName}
          className={cn("lk-brand-logo-img", logoSizeClass)}
          fetchPriority="high"
          decoding="sync"
          onError={() => {
            setFailedUrl(activeLogoUrl ?? null);
            if (typeof document !== "undefined") {
              document.documentElement.removeAttribute(BRAND_LOGO_ATTR);
            }
          }}
        />
      ) : (
        <span
          className={cn(
            "lk-brand-fallback",
            isForcedFallback && "lk-brand-fallback--forced",
          )}
        >
          <svg
            className="lk-brand-glyph"
            viewBox="0 0 24 24"
            width="24"
            height="24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            focusable="false"
          >
            <path d="M9.5 14.5 14.5 9.5" />
            <path d="M11 7.2 12.6 5.6a3.9 3.9 0 0 1 5.5 5.5L16.5 12.7" />
            <path d="M13 16.8 11.4 18.4a3.9 3.9 0 0 1-5.5-5.5l1.6-1.6" />
          </svg>
          <span className="lk-brand-wordmark">{resolvedBrandName}</span>
        </span>
      )}
      {suffix ? <span className="lk-brand-note">{suffix}</span> : null}
    </>
  );

  if (!href) {
    return <span className={cn("lk-brand", className)}>{content}</span>;
  }

  return (
    <a
      className={cn("lk-brand", className)}
      href={href}
      aria-label={suffix ? `${resolvedBrandName} ${suffix}` : `${resolvedBrandName} 首页`}
    >
      {content}
    </a>
  );
}
