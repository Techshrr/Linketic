import { useMemo } from "react";
import QRCode from "qrcode";
import { cn } from "../utils/cn";

const SSR_FALLBACK_VALUE = "https://example.com";

function resolveFallbackValue(): string {
  if (typeof window !== "undefined" && window.location?.origin && window.location.origin !== "null") {
    return window.location.origin;
  }
  return SSR_FALLBACK_VALUE;
}

export interface QrCodeSvgProps {
  /** 待编码内容（空值或异常时优先回落当前站点 origin，SSR 环境兜底为 https://example.com） */
  value: string;
  /** 输出 SVG 逻辑像素边长（默认 120） */
  size?: number;
  /** ISO/IEC 18004 静区模块数（默认 4） */
  quietZone?: number;
  /** 深色模块前景（默认 #0f172a） */
  fgColor?: string;
  /** 背景色（默认 #ffffff，保证手机微信与相机高识别率） */
  bgColor?: string;
  className?: string;
  ariaLabel?: string;
}

/** 遵循 ISO/IEC 18004 标准同步生成可真实扫码识别的高清矢量二维码（M 级纠错，4-module 静区） */
export function QrCodeSvg({
  value,
  size = 120,
  quietZone = 4,
  fgColor = "#0f172a",
  bgColor = "#ffffff",
  className,
  ariaLabel,
}: QrCodeSvgProps) {
  const { pathData, viewBoxSize, resolvedValue } = useMemo(() => {
    const trimmed = typeof value === "string" ? value.trim() : "";
    const fallbackValue = resolveFallbackValue();
    const target = trimmed || fallbackValue;
    const margin = Math.max(0, Math.floor(quietZone));

    let qr: QRCode.QRCode;
    let finalValue = target;
    try {
      qr = QRCode.create(target, { errorCorrectionLevel: "M" });
    } catch {
      finalValue = fallbackValue;
      qr = QRCode.create(fallbackValue, { errorCorrectionLevel: "M" });
    }

    const moduleCount = qr.modules.size;
    const data = qr.modules.data;
    const total = moduleCount + margin * 2;
    const parts: string[] = [];

    // 合并相邻横向深色模块，生成紧凑清晰的单一 <path>
    for (let row = 0; row < moduleCount; row += 1) {
      let col = 0;
      while (col < moduleCount) {
        if (data[row * moduleCount + col]) {
          let run = 1;
          while (col + run < moduleCount && data[row * moduleCount + col + run]) {
            run += 1;
          }
          parts.push(`M${col + margin},${row + margin}h${run}v1h-${run}z`);
          col += run;
        } else {
          col += 1;
        }
      }
    }

    return {
      pathData: parts.join(""),
      viewBoxSize: total,
      resolvedValue: finalValue,
    };
  }, [value, quietZone]);

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox={`0 0 ${viewBoxSize} ${viewBoxSize}`}
      width={size}
      height={size}
      role="img"
      aria-label={ariaLabel ?? `二维码：${resolvedValue}`}
      className={cn("lk-qrcode-svg", className)}
      shapeRendering="crispEdges"
      focusable="false"
    >
      <rect width={viewBoxSize} height={viewBoxSize} fill={bgColor} />
      <path d={pathData} fill={fgColor} />
    </svg>
  );
}
