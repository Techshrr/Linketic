import { cn } from "../utils/cn";

export interface BrandMarkProps {
  /** 链接目标，留空则渲染为非交互 span */
  href?: string;
  /** 可选附加徽记文案，如「控制台」「平台运营后台」 */
  suffix?: string;
  className?: string;
}

/**
 * Linketic 临时文字标占位组件（未导入最终品牌母版与 OPlusSans 字体前使用）。
 * 图形为简洁 180° 对称连接符号占位，待正式品牌母版确认后替换。
 */
export function BrandMark({ href = "/", suffix, className }: BrandMarkProps) {
  const content = (
    <>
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
      <span>Linketic</span>
      {suffix ? <span className="lk-brand-note">{suffix}</span> : null}
    </>
  );

  if (!href) {
    return <span className={cn("lk-brand", className)}>{content}</span>;
  }

  return (
    <a className={cn("lk-brand", className)} href={href} aria-label={suffix ? `Linketic ${suffix}` : "Linketic 首页"}>
      {content}
    </a>
  );
}
