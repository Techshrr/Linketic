import { useEffect, useMemo, useState, type CSSProperties } from "react";
import { Skeleton, StatusBadge } from "@linketic/ui";
import { fetchPublicMeta, readBootPublicMeta, resolveSafeAppOrigin } from "../lib/meta";
import type { PromoPresetMeta } from "../lib/promos";
import { getUserDisplayMeta, useAuthSession } from "../lib/session";

interface PublicPromoData {
  slug: string;
  name?: string;
  active: boolean;
  status: "active" | "upcoming" | "ended" | "inactive" | string;
  theme?: string;
  badge?: string;
  headline?: string;
  subheadline?: string;
  description?: string;
  highlights?: string[];
  rules?: string[];
  starts_at?: string;
  ends_at?: string;
  discount_pct?: number;
  plan_prices?: Record<string, Record<string, Record<string, number>>>;
}

interface PlanLimits {
  creations?: number | string | null;
  bytes_stored?: number | string | null;
  bytes_file?: number | string | null;
  bytes_egress?: number | string | null;
  domains?: number | string | null;
  bio?: number | string | null;
  days?: number | string | null;
  seats?: number | string | null;
  rpm?: number | string | null;
  smart?: boolean | string;
  hide_brand?: boolean | string;
  csv?: boolean | string;
}

interface PlanItem {
  id: string;
  tier: string;
  prices?: Record<string, { month?: number; year?: number }>;
  limits?: PlanLimits;
}

interface ParticleSpec {
  left: string;
  top?: string;
  size: number;
  delay: string;
  duration: string;
  drift: string;
  opacity?: number;
}

const TIER_NAME_ZH: Record<string, string> = {
  lite: "轻量版",
  pro: "专业版",
  business: "商业版",
};

const TIER_DESC_ZH: Record<string, string> = {
  lite: "适合个人创作者与轻量化分享需求",
  pro: "适合增长团队与品牌自定义域名运营",
  business: "适合高频分发、多域名与协作团队",
};

/* 确定性粒子坐标（不含随机数，确保 SSR 与客户端水合严格一致） */
const PARTICLE_MAP: Record<string, readonly ParticleSpec[]> = {
  "new-year": [
    { left: "8%", top: "18%", size: 10, delay: "0s", duration: "3.4s", drift: "0px", opacity: 0.9 },
    { left: "16%", top: "62%", size: 6, delay: "0.9s", duration: "2.8s", drift: "0px", opacity: 0.72 },
    { left: "24%", top: "28%", size: 8, delay: "1.6s", duration: "4.1s", drift: "0px", opacity: 0.85 },
    { left: "34%", top: "14%", size: 5, delay: "0.4s", duration: "3.1s", drift: "0px", opacity: 0.65 },
    { left: "66%", top: "16%", size: 6, delay: "1.1s", duration: "3.6s", drift: "0px", opacity: 0.7 },
    { left: "75%", top: "30%", size: 9, delay: "0.3s", duration: "3.9s", drift: "0px", opacity: 0.88 },
    { left: "84%", top: "66%", size: 7, delay: "1.9s", duration: "3.2s", drift: "0px", opacity: 0.78 },
    { left: "91%", top: "22%", size: 11, delay: "0.7s", duration: "4.4s", drift: "0px", opacity: 0.92 },
    { left: "11%", top: "78%", size: 5, delay: "2.2s", duration: "3.5s", drift: "0px", opacity: 0.62 },
    { left: "88%", top: "82%", size: 6, delay: "1.4s", duration: "2.9s", drift: "0px", opacity: 0.7 },
  ],
  "spring-festival": [
    { left: "7%", size: 8, delay: "-1.2s", duration: "9.5s", drift: "22px", opacity: 0.9 },
    { left: "15%", size: 6, delay: "-4.8s", duration: "11s", drift: "-18px", opacity: 0.78 },
    { left: "23%", size: 9, delay: "-2.6s", duration: "8.8s", drift: "26px", opacity: 0.86 },
    { left: "31%", size: 5, delay: "-6.4s", duration: "12.2s", drift: "-14px", opacity: 0.72 },
    { left: "69%", size: 7, delay: "-3.1s", duration: "10.4s", drift: "18px", opacity: 0.84 },
    { left: "77%", size: 9, delay: "-7.2s", duration: "9.2s", drift: "-24px", opacity: 0.92 },
    { left: "85%", size: 6, delay: "-0.8s", duration: "11.6s", drift: "20px", opacity: 0.76 },
    { left: "92%", size: 8, delay: "-5.5s", duration: "8.6s", drift: "-16px", opacity: 0.88 },
    { left: "46%", size: 5, delay: "-4.0s", duration: "13s", drift: "12px", opacity: 0.55 },
    { left: "56%", size: 6, delay: "-8.2s", duration: "12.4s", drift: "-12px", opacity: 0.58 },
  ],
  "618": [
    { left: "10%", size: 6, delay: "-0.5s", duration: "4.6s", drift: "14px", opacity: 0.85 },
    { left: "20%", size: 5, delay: "-2.1s", duration: "5.4s", drift: "-10px", opacity: 0.72 },
    { left: "30%", size: 7, delay: "-3.4s", duration: "4.2s", drift: "18px", opacity: 0.8 },
    { left: "70%", size: 6, delay: "-1.3s", duration: "4.8s", drift: "-14px", opacity: 0.86 },
    { left: "79%", size: 8, delay: "-2.8s", duration: "3.9s", drift: "12px", opacity: 0.9 },
    { left: "88%", size: 5, delay: "-4.0s", duration: "5.2s", drift: "-12px", opacity: 0.76 },
    { left: "15%", size: 4, delay: "-1.8s", duration: "6.0s", drift: "8px", opacity: 0.65 },
    { left: "84%", size: 5, delay: "-3.2s", duration: "5.6s", drift: "-8px", opacity: 0.7 },
  ],
  "national-day": [
    { left: "9%", top: "24%", size: 8, delay: "0s", duration: "3.8s", drift: "0px", opacity: 0.86 },
    { left: "18%", top: "68%", size: 6, delay: "1.1s", duration: "3.2s", drift: "0px", opacity: 0.74 },
    { left: "28%", top: "20%", size: 5, delay: "2.0s", duration: "4.0s", drift: "0px", opacity: 0.66 },
    { left: "72%", top: "22%", size: 6, delay: "0.6s", duration: "3.5s", drift: "0px", opacity: 0.72 },
    { left: "82%", top: "62%", size: 9, delay: "1.5s", duration: "4.2s", drift: "0px", opacity: 0.88 },
    { left: "91%", top: "26%", size: 7, delay: "0.2s", duration: "3.4s", drift: "0px", opacity: 0.82 },
    { left: "13%", top: "46%", size: 5, delay: "1.8s", duration: "4.4s", drift: "0px", opacity: 0.68 },
    { left: "87%", top: "44%", size: 6, delay: "2.4s", duration: "3.7s", drift: "0px", opacity: 0.75 },
  ],
  "double-11": [
    { left: "8%", size: 7, delay: "-0.8s", duration: "5.8s", drift: "16px", opacity: 0.86 },
    { left: "19%", size: 5, delay: "-3.1s", duration: "6.4s", drift: "-14px", opacity: 0.7 },
    { left: "29%", size: 6, delay: "-4.5s", duration: "5.2s", drift: "12px", opacity: 0.78 },
    { left: "71%", size: 7, delay: "-1.7s", duration: "5.6s", drift: "-18px", opacity: 0.84 },
    { left: "81%", size: 6, delay: "-2.9s", duration: "6.2s", drift: "16px", opacity: 0.78 },
    { left: "91%", size: 8, delay: "-0.3s", duration: "5.0s", drift: "-12px", opacity: 0.88 },
    { left: "13%", size: 4, delay: "-2.2s", duration: "7.0s", drift: "10px", opacity: 0.62 },
    { left: "86%", size: 5, delay: "-3.8s", duration: "6.6s", drift: "-10px", opacity: 0.68 },
  ],
  "black-friday": [
    { left: "12%", top: "28%", size: 4, delay: "0.2s", duration: "5.2s", drift: "0px", opacity: 0.68 },
    { left: "22%", top: "70%", size: 3, delay: "1.9s", duration: "4.6s", drift: "0px", opacity: 0.56 },
    { left: "78%", top: "24%", size: 4, delay: "1.0s", duration: "5.6s", drift: "0px", opacity: 0.7 },
    { left: "88%", top: "64%", size: 5, delay: "2.4s", duration: "4.8s", drift: "0px", opacity: 0.75 },
    { left: "16%", top: "48%", size: 3, delay: "3.1s", duration: "5.8s", drift: "0px", opacity: 0.52 },
    { left: "84%", top: "46%", size: 3, delay: "0.7s", duration: "4.9s", drift: "0px", opacity: 0.6 },
  ],
  "cyber-monday": [
    { left: "7%", top: "20%", size: 5, delay: "0s", duration: "2.9s", drift: "0px", opacity: 0.85 },
    { left: "18%", top: "54%", size: 4, delay: "0.8s", duration: "3.3s", drift: "0px", opacity: 0.7 },
    { left: "26%", top: "78%", size: 5, delay: "1.5s", duration: "2.6s", drift: "0px", opacity: 0.76 },
    { left: "74%", top: "74%", size: 4, delay: "0.4s", duration: "3.1s", drift: "0px", opacity: 0.72 },
    { left: "82%", top: "26%", size: 6, delay: "1.2s", duration: "2.8s", drift: "0px", opacity: 0.88 },
    { left: "92%", top: "58%", size: 4, delay: "2.0s", duration: "3.5s", drift: "0px", opacity: 0.78 },
  ],
  christmas: [
    { left: "6%", size: 6, delay: "-1.0s", duration: "11s", drift: "24px", opacity: 0.85 },
    { left: "13%", size: 4, delay: "-4.5s", duration: "13.5s", drift: "-18px", opacity: 0.68 },
    { left: "21%", size: 7, delay: "-7.0s", duration: "10.2s", drift: "20px", opacity: 0.82 },
    { left: "29%", size: 5, delay: "-2.3s", duration: "14s", drift: "-22px", opacity: 0.62 },
    { left: "38%", size: 4, delay: "-5.8s", duration: "12.5s", drift: "16px", opacity: 0.5 },
    { left: "62%", size: 4, delay: "-3.4s", duration: "13.2s", drift: "-16px", opacity: 0.52 },
    { left: "71%", size: 6, delay: "-8.1s", duration: "11.4s", drift: "20px", opacity: 0.76 },
    { left: "79%", size: 8, delay: "-1.9s", duration: "9.8s", drift: "-26px", opacity: 0.88 },
    { left: "87%", size: 5, delay: "-6.2s", duration: "12.8s", drift: "18px", opacity: 0.72 },
    { left: "94%", size: 6, delay: "-4.0s", duration: "10.6s", drift: "-20px", opacity: 0.82 },
    { left: "17%", size: 3, delay: "-9.0s", duration: "15s", drift: "12px", opacity: 0.55 },
    { left: "83%", size: 3, delay: "-0.6s", duration: "14.5s", drift: "-14px", opacity: 0.58 },
  ],
  anniversary: [
    { left: "8%", size: 8, delay: "-1.4s", duration: "9.6s", drift: "20px", opacity: 0.88 },
    { left: "17%", size: 6, delay: "-4.2s", duration: "11.2s", drift: "-18px", opacity: 0.74 },
    { left: "27%", size: 7, delay: "-6.6s", duration: "10.4s", drift: "16px", opacity: 0.78 },
    { left: "73%", size: 7, delay: "-2.5s", duration: "9.8s", drift: "-20px", opacity: 0.82 },
    { left: "83%", size: 8, delay: "-5.1s", duration: "10.8s", drift: "22px", opacity: 0.86 },
    { left: "92%", size: 6, delay: "-0.9s", duration: "11.6s", drift: "-16px", opacity: 0.76 },
    { left: "12%", size: 5, delay: "-7.8s", duration: "12.6s", drift: "14px", opacity: 0.65 },
    { left: "88%", size: 5, delay: "-3.6s", duration: "12.0s", drift: "-14px", opacity: 0.68 },
  ],
  special: [
    { left: "10%", top: "24%", size: 5, delay: "0.3s", duration: "4.6s", drift: "0px", opacity: 0.78 },
    { left: "20%", top: "66%", size: 4, delay: "1.6s", duration: "5.2s", drift: "0px", opacity: 0.66 },
    { left: "78%", top: "22%", size: 6, delay: "0.9s", duration: "4.2s", drift: "0px", opacity: 0.82 },
    { left: "89%", top: "60%", size: 4, delay: "2.2s", duration: "5.0s", drift: "0px", opacity: 0.7 },
    { left: "15%", top: "44%", size: 3, delay: "2.8s", duration: "5.4s", drift: "0px", opacity: 0.6 },
    { left: "85%", top: "42%", size: 4, delay: "1.2s", duration: "4.8s", drift: "0px", opacity: 0.72 },
  ],
};

function formatMoney(minor: number, currency: "CNY" | "USD"): string {
  const major = minor / 100;
  const formatted = new Intl.NumberFormat("zh-CN", {
    minimumFractionDigits: Number.isInteger(major) ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(major);
  return currency === "CNY" ? `¥${formatted}` : `$${formatted}`;
}

function trimNum(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

/** 兼容服务端返回数字、数字字符串、"unlimited" 或 null（不限），undefined 视为未提供 */
function parseLimitValue(raw: unknown): number | "unlimited" | null {
  if (raw === undefined) return null;
  if (raw === null) return "unlimited";
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw < 0 ? "unlimited" : raw;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed) return null;
    if (trimmed === "unlimited" || trimmed === "null") return "unlimited";
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) {
      return parsed < 0 ? "unlimited" : parsed;
    }
  }
  return null;
}

/** 与定价页保持一致的十进制存储空间格式化 */
function formatBytesLimit(raw: unknown): string | null {
  const val = parseLimitValue(raw);
  if (val === null) return null;
  if (val === "unlimited") return "不限存储空间";
  if (val >= 1_000_000_000_000) return `${trimNum(val / 1_000_000_000_000)} TB 存储空间`;
  if (val >= 1_000_000_000) return `${trimNum(val / 1_000_000_000)} GB 存储空间`;
  if (val >= 1_000_000) return `${trimNum(val / 1_000_000)} MB 存储空间`;
  if (val >= 1_000) return `${trimNum(val / 1_000)} KB 存储空间`;
  return `${val} B 存储空间`;
}

function formatCountLimit(
  raw: unknown,
  suffix: string,
  unlimitedLabel: string,
): string | null {
  const val = parseLimitValue(raw);
  if (val === null) return null;
  if (val === "unlimited") return unlimitedLabel;
  return `${new Intl.NumberFormat("zh-CN").format(val)}${suffix}`;
}

function formatDateZh(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(d);
}

interface CountdownParts {
  days: string;
  hours: string;
  minutes: string;
  seconds: string;
}

function getCountdownParts(targetIso?: string, nowMs = Date.now()): CountdownParts | null {
  if (!targetIso) return null;
  const target = new Date(targetIso).getTime();
  if (!Number.isFinite(target) || target <= nowMs) return null;
  const diffSec = Math.floor((target - nowMs) / 1000);
  const days = Math.floor(diffSec / 86400);
  const hours = Math.floor((diffSec % 86400) / 3600);
  const minutes = Math.floor((diffSec % 3600) / 60);
  const seconds = diffSec % 60;
  return {
    days: String(days).padStart(2, "0"),
    hours: String(hours).padStart(2, "0"),
    minutes: String(minutes).padStart(2, "0"),
    seconds: String(seconds).padStart(2, "0"),
  };
}

/** 精绘中国传统宫灯（独立定位，绕顶部挂点柔雅摇曳） */
function SpringFestivalLantern({ side }: { side: "left" | "right" }) {
  const gradId = `sf-lantern-body-${side}`;
  const goldId = `sf-lantern-gold-${side}`;
  const glowId = `sf-lantern-glow-${side}`;
  return (
    <div
      className={`promo-sf-lantern promo-sf-lantern-${side}`}
      aria-hidden="true"
    >
      <svg viewBox="0 0 180 340" focusable="false">
        <defs>
          <radialGradient id={glowId} cx="50%" cy="46%" r="50%">
            <stop offset="0%" stopColor="#ffdd7a" stopOpacity="0.45" />
            <stop offset="55%" stopColor="#ef4444" stopOpacity="0.16" />
            <stop offset="100%" stopColor="#ef4444" stopOpacity="0" />
          </radialGradient>
          <radialGradient id={gradId} cx="46%" cy="38%" r="60%">
            <stop offset="0%" stopColor="#ff9f43" stopOpacity="0.96" />
            <stop offset="28%" stopColor="#ef4444" stopOpacity="0.96" />
            <stop offset="68%" stopColor="#b91c1c" />
            <stop offset="100%" stopColor="#690a10" />
          </radialGradient>
          <linearGradient id={goldId} x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stopColor="#b45309" />
            <stop offset="45%" stopColor="#fde68a" />
            <stop offset="100%" stopColor="#92400e" />
          </linearGradient>
        </defs>
        {/* 暖光晕 */}
        <circle cx="90" cy="156" r="88" fill={`url(#${glowId})`} />
        {/* 挂绳 */}
        <line x1="90" y1="0" x2="90" y2="66" stroke={`url(#${goldId})`} strokeWidth="2.8" />
        <circle cx="90" cy="60" r="5" fill="none" stroke={`url(#${goldId})`} strokeWidth="2.2" />
        {/* 上鎏金灯冠 */}
        <path d="M 60 72 Q 90 62 120 72 L 114 86 H 66 Z" fill={`url(#${goldId})`} />
        <rect x="64" y="84" width="52" height="5" rx="2.5" fill="#7c2d12" opacity="0.4" />
        {/* 鼓腹红绸灯身 */}
        <ellipse cx="90" cy="148" rx="64" ry="60" fill={`url(#${gradId})`} stroke="#f59e0b" strokeWidth="1.2" strokeOpacity="0.55" />
        {/* 经纬竹骨棱筋 */}
        <ellipse cx="90" cy="148" rx="44" ry="59" fill="none" stroke="#fde68a" strokeWidth="0.9" strokeOpacity="0.42" />
        <ellipse cx="90" cy="148" rx="22" ry="60" fill="none" stroke="#fde68a" strokeWidth="0.9" strokeOpacity="0.46" />
        <line x1="90" y1="88" x2="90" y2="208" stroke="#fde68a" strokeWidth="0.85" strokeOpacity="0.4" />
        {/* 中腰祥瑞菱纹 */}
        <polygon points="90,122 114,148 90,174 66,148" fill="none" stroke="#fde68a" strokeWidth="1.25" strokeOpacity="0.65" />
        <polygon points="90,130 106,148 90,166 74,148" fill="#fef3c7" fillOpacity="0.16" stroke="#fde68a" strokeWidth="0.8" strokeOpacity="0.65" />
        <circle cx="90" cy="148" r="6" fill="#fde68a" fillOpacity="0.55" />
        {/* 下鎏金灯座 */}
        <path d="M 64 206 H 116 L 122 218 Q 90 226 58 218 Z" fill={`url(#${goldId})`} />
        {/* 金珠与长穗流苏 */}
        <line x1="90" y1="220" x2="90" y2="246" stroke={`url(#${goldId})`} strokeWidth="2.4" />
        <circle cx="90" cy="240" r="6" fill={`url(#${goldId})`} />
        <path d="M 78 248 H 102 L 106 256 H 74 Z" fill={`url(#${goldId})`} />
        <g stroke="#fbbf24" strokeLinecap="round" opacity="0.88">
          <line x1="78" y1="256" x2="74" y2="322" strokeWidth="2" />
          <line x1="84" y1="256" x2="82" y2="328" strokeWidth="2" />
          <line x1="90" y1="256" x2="90" y2="332" strokeWidth="2.2" />
          <line x1="96" y1="256" x2="98" y2="328" strokeWidth="2" />
          <line x1="102" y1="256" x2="106" y2="322" strokeWidth="2" />
        </g>
        <g stroke="#dc2626" strokeLinecap="round" opacity="0.72">
          <line x1="81" y1="256" x2="78" y2="318" strokeWidth="1.6" />
          <line x1="87" y1="256" x2="86" y2="326" strokeWidth="1.6" />
          <line x1="93" y1="256" x2="94" y2="326" strokeWidth="1.6" />
          <line x1="99" y1="256" x2="102" y2="318" strokeWidth="1.6" />
        </g>
      </svg>
    </div>
  );
}

/** 精绘北欧星光圣诞树（独立左右定位，避免 SVG slice 裁切） */
function ChristmasTreeArt({ side }: { side: "left" | "right" }) {
  const starId = `xm-star-${side}`;
  return (
    <div className={`promo-xm-tree promo-xm-tree-${side}`} aria-hidden="true">
      <svg viewBox="0 0 220 320" focusable="false">
        <defs>
          <radialGradient id={starId} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#fef3c7" stopOpacity="0.95" />
            <stop offset="50%" stopColor="#f59e0b" stopOpacity="0.35" />
            <stop offset="100%" stopColor="#f59e0b" stopOpacity="0" />
          </radialGradient>
        </defs>
        {/* 顶星光晕与八芒星 */}
        <circle cx="110" cy="40" r="32" fill={`url(#${starId})`} />
        <path
          d="M110 18 L114 34 L130 40 L114 46 L110 62 L106 46 L90 40 L106 34 Z"
          fill="#fde68a"
        />
        {/* 分层冷杉剪影与鎏金描边 */}
        <path d="M110 66 L154 134 H66 Z" fill="#0d4a36" fillOpacity="0.72" stroke="#99f6e4" strokeOpacity="0.38" strokeWidth="1.1" />
        <path d="M110 108 L174 198 H46 Z" fill="#0b3f2f" fillOpacity="0.78" stroke="#99f6e4" strokeOpacity="0.34" strokeWidth="1.1" />
        <path d="M110 158 L196 268 H24 Z" fill="#083226" fillOpacity="0.86" stroke="#fde68a" strokeOpacity="0.36" strokeWidth="1.15" />
        {/* 树干 */}
        <rect x="98" y="268" width="24" height="30" rx="3" fill="#422006" fillOpacity="0.72" />
        {/* 鎏金星光挂饰弧线 */}
        <path d="M84 114 Q110 130 136 114" fill="none" stroke="#fde68a" strokeWidth="1.2" strokeOpacity="0.6" strokeDasharray="2 5" />
        <path d="M68 176 Q110 198 152 176" fill="none" stroke="#fde68a" strokeWidth="1.3" strokeOpacity="0.62" strokeDasharray="2 5" />
        <path d="M50 238 Q110 264 170 238" fill="none" stroke="#fde68a" strokeWidth="1.4" strokeOpacity="0.65" strokeDasharray="2 5" />
        {/* 暖金与冬青浆果装饰球 */}
        <circle cx="94" cy="116" r="3.5" fill="#fde68a" />
        <circle cx="128" cy="122" r="3" fill="#f87171" />
        <circle cx="80" cy="178" r="4" fill="#f87171" />
        <circle cx="112" cy="166" r="3.5" fill="#fde68a" />
        <circle cx="144" cy="182" r="4" fill="#fde68a" />
        <circle cx="62" cy="240" r="4.5" fill="#fde68a" />
        <circle cx="98" cy="232" r="4" fill="#f87171" />
        <circle cx="128" cy="246" r="4.5" fill="#fde68a" />
        <circle cx="160" cy="236" r="4" fill="#f87171" />
      </svg>
    </div>
  );
}

/**
 * 10 套震撼级 Full-Bleed 节日大舞台背景层：
 * 多层景深底色 + 精细定制矢量艺术 + 流畅 GPU 合成微动效（零文字干扰、支持减弱动效）
 */
function PromoFestivalArtwork({ theme }: { theme: string }) {
  const particles = PARTICLE_MAP[theme] ?? PARTICLE_MAP.special ?? [];

  const renderSvgArt = () => {
    switch (theme) {
      /* 1. 元旦迎新季：午夜星河蓝金盛典（绽放鎏金礼花星爆 + 旋转星轨） */
      case "new-year":
        return (
          <>
            {/* 底部破晓星河地平线 */}
            <path
              d="M -40 500 Q 720 330 1480 500"
              fill="none"
              stroke="rgba(245, 200, 91, 0.36)"
              strokeWidth="1.4"
            />
            <path
              d="M 120 510 Q 720 378 1320 510"
              fill="none"
              stroke="rgba(147, 197, 253, 0.28)"
              strokeWidth="1"
              strokeDasharray="4 7"
            />
            {/* 左侧绽放鎏金礼花星爆 */}
            <g className="promo-firework promo-firework-a" transform="translate(210 175)">
              <circle r="138" fill="none" stroke="rgba(245, 200, 91, 0.16)" strokeWidth="1" strokeDasharray="3 9" />
              <circle r="92" fill="none" stroke="rgba(191, 219, 254, 0.24)" strokeWidth="1" />
              <g stroke="#f6cf6e" strokeWidth="1.5" strokeLinecap="round">
                <line x1="0" y1="-112" x2="0" y2="-38" />
                <line x1="0" y1="38" x2="0" y2="112" />
                <line x1="-112" y1="0" x2="-38" y2="0" />
                <line x1="38" y1="0" x2="112" y2="0" />
                <line x1="-79" y1="-79" x2="-28" y2="-28" />
                <line x1="28" y1="-28" x2="79" y2="-79" />
                <line x1="-79" y1="79" x2="-28" y2="28" />
                <line x1="28" y1="28" x2="79" y2="79" />
              </g>
              <g stroke="rgba(147, 197, 253, 0.65)" strokeWidth="1.1" strokeLinecap="round">
                <line x1="42" y1="-102" x2="18" y2="-46" />
                <line x1="-42" y1="-102" x2="-18" y2="-46" />
                <line x1="102" y1="-42" x2="46" y2="-18" />
                <line x1="-102" y1="-42" x2="-46" y2="-18" />
                <line x1="102" y1="42" x2="46" y2="18" />
                <line x1="-102" y1="42" x2="-46" y2="18" />
                <line x1="42" y1="102" x2="18" y2="46" />
                <line x1="-42" y1="102" x2="-18" y2="46" />
              </g>
              <circle cx="0" cy="-118" r="3.5" fill="#fde68a" />
              <circle cx="118" cy="0" r="3.5" fill="#fde68a" />
              <circle cx="-118" cy="0" r="3" fill="#bfdbfe" />
              <circle cx="84" cy="-84" r="3" fill="#fde68a" />
              <circle cx="-84" cy="-84" r="2.8" fill="#fde68a" />
            </g>
            {/* 右侧绽放鎏金礼花星爆 */}
            <g className="promo-firework promo-firework-b" transform="translate(1230 165)">
              <circle r="154" fill="none" stroke="rgba(245, 200, 91, 0.16)" strokeWidth="1" strokeDasharray="3 10" />
              <circle r="102" fill="none" stroke="rgba(191, 219, 254, 0.22)" strokeWidth="1" />
              <g stroke="#f6cf6e" strokeWidth="1.6" strokeLinecap="round">
                <line x1="0" y1="-124" x2="0" y2="-42" />
                <line x1="0" y1="42" x2="0" y2="124" />
                <line x1="-124" y1="0" x2="-42" y2="0" />
                <line x1="42" y1="0" x2="124" y2="0" />
                <line x1="-88" y1="-88" x2="-30" y2="-30" />
                <line x1="30" y1="-30" x2="88" y2="-88" />
                <line x1="-88" y1="88" x2="-30" y2="30" />
                <line x1="30" y1="30" x2="88" y2="88" />
              </g>
              <g stroke="rgba(191, 219, 254, 0.65)" strokeWidth="1.1" strokeLinecap="round">
                <line x1="48" y1="-116" x2="20" y2="-50" />
                <line x1="-48" y1="-116" x2="-20" y2="-50" />
                <line x1="116" y1="-48" x2="50" y2="-20" />
                <line x1="-116" y1="-48" x2="-50" y2="-20" />
                <line x1="116" y1="48" x2="50" y2="20" />
                <line x1="-116" y1="48" x2="-50" y2="20" />
                <line x1="48" y1="116" x2="20" y2="50" />
                <line x1="-48" y1="116" x2="-20" y2="50" />
              </g>
              <circle cx="0" cy="-130" r="3.8" fill="#fde68a" />
              <circle cx="-130" cy="0" r="3.5" fill="#fde68a" />
              <circle cx="92" cy="-92" r="3.2" fill="#bfdbfe" />
              <circle cx="-92" cy="92" r="3" fill="#fde68a" />
            </g>
            {/* 倾斜旋转星轨 */}
            <g className="promo-orbit-slow" transform="translate(720 265)">
              <ellipse rx="560" ry="150" fill="none" stroke="rgba(245, 200, 91, 0.22)" strokeWidth="1.1" transform="rotate(-11)" />
              <ellipse rx="460" ry="118" fill="none" stroke="rgba(147, 197, 253, 0.2)" strokeWidth="1" strokeDasharray="4 10" transform="rotate(9)" />
            </g>
          </>
        );

      /* 2. 新春贺岁盛典：故宫回纹窗棂 + 祥云瑞彩 + 宫廷金线 */
      case "spring-festival":
        return (
          <>
            {/* 顶部宫廷檐线金饰 */}
            <line x1="0" y1="22" x2="1440" y2="22" stroke="rgba(253, 224, 71, 0.34)" strokeWidth="1.2" />
            <line x1="0" y1="28" x2="1440" y2="28" stroke="rgba(253, 224, 71, 0.16)" strokeWidth="1" />
            {/* 左上回纹窗棂角饰 */}
            <g fill="none" stroke="rgba(253, 224, 71, 0.34)" strokeWidth="1.4">
              <path d="M 38 44 H 214 V 202 H 190 V 68 H 62 V 178 H 166 V 92 H 86 V 154 H 142 V 116 H 110" />
              <rect x="38" y="44" width="204" height="184" strokeOpacity="0.4" />
            </g>
            {/* 右上回纹窗棂角饰（镜像） */}
            <g fill="none" stroke="rgba(253, 224, 71, 0.34)" strokeWidth="1.4">
              <path d="M 1402 44 H 1226 V 202 H 1250 V 68 H 1378 V 178 H 1274 V 92 H 1354 V 154 H 1298 V 116 H 1330" />
              <rect x="1198" y="44" width="204" height="184" strokeOpacity="0.4" />
            </g>
            {/* 左右八角宫廷窗花 */}
            <g fill="none" stroke="rgba(253, 224, 71, 0.36)" strokeWidth="1.2">
              <polygon points="168,312 222,366 168,420 114,366" />
              <polygon points="168,330 204,366 168,402 132,366" />
              <circle cx="168" cy="366" r="10" fill="rgba(251, 191, 36, 0.16)" />
              <polygon points="1272,312 1326,366 1272,420 1218,366" />
              <polygon points="1272,330 1308,366 1272,402 1236,366" />
              <circle cx="1272" cy="366" r="10" fill="rgba(251, 191, 36, 0.16)" />
            </g>
            {/* 层叠鎏金祥云卷纹 */}
            <g fill="none" stroke="rgba(253, 230, 138, 0.44)" strokeWidth="1.6" strokeLinecap="round">
              <path d="M -20 448 H 158 C 188 448 202 422 180 408 C 164 398 142 408 148 424 C 154 440 182 440 218 430 C 254 420 286 436 322 448 H 430" />
              <path d="M 48 476 H 214 C 242 476 254 456 234 444" strokeOpacity="0.62" />
              <path d="M 1460 448 H 1282 C 1252 448 1238 422 1260 408 C 1276 398 1298 408 1292 424 C 1286 440 1258 440 1222 430 C 1186 420 1154 436 1118 448 H 1010" />
              <path d="M 1392 476 H 1226 C 1198 476 1186 456 1206 444" strokeOpacity="0.62" />
            </g>
            {/* 祥瑞金扇底部暗纹弧 */}
            <circle cx="720" cy="690" r="320" fill="none" stroke="rgba(253, 224, 71, 0.22)" strokeWidth="1.4" />
            <circle cx="720" cy="690" r="286" fill="none" stroke="rgba(253, 224, 71, 0.14)" strokeWidth="1" strokeDasharray="4 8" />
          </>
        );

      /* 3. 618 年中增长季：深海青撞炽烈电光橙光弧与能量增速柱列 */
      case "618":
        return (
          <>
            {/* 左侧动态脉冲光弧 */}
            <g fill="none" strokeWidth="1.8" strokeLinecap="round">
              <path className="promo-arc-pulse" d="M -30 460 C 90 420 155 305 268 258 C 350 222 390 152 456 96" stroke="#38bdf8" strokeOpacity="0.55" />
              <path className="promo-arc-pulse" d="M -30 492 C 110 452 178 340 294 294 C 378 260 416 194 484 138" stroke="#fb923c" strokeOpacity="0.72" style={{ animationDelay: "0.9s" }} />
              <path d="M -30 520 C 128 480 198 376 318 332 C 402 300 442 238 510 182" stroke="rgba(56, 189, 248, 0.28)" strokeWidth="1.2" />
            </g>
            {/* 能量增速柱列 */}
            <g>
              <rect className="promo-bar-pulse" x="1084" y="346" width="28" height="150" rx="5" fill="rgba(56, 189, 248, 0.18)" stroke="rgba(56, 189, 248, 0.42)" />
              <rect className="promo-bar-pulse" x="1132" y="290" width="28" height="206" rx="5" fill="rgba(56, 189, 248, 0.2)" stroke="rgba(56, 189, 248, 0.5)" style={{ animationDelay: "0.25s" }} />
              <rect className="promo-bar-pulse" x="1180" y="226" width="28" height="270" rx="5" fill="rgba(251, 146, 60, 0.18)" stroke="rgba(251, 146, 60, 0.55)" style={{ animationDelay: "0.5s" }} />
              <rect className="promo-bar-pulse" x="1228" y="162" width="28" height="334" rx="5" fill="rgba(251, 146, 60, 0.24)" stroke="rgba(251, 146, 60, 0.65)" style={{ animationDelay: "0.75s" }} />
              <rect className="promo-bar-pulse" x="1276" y="98" width="28" height="398" rx="5" fill="rgba(249, 115, 22, 0.32)" stroke="#fdba74" strokeWidth="1.3" style={{ animationDelay: "1s" }} />
            </g>
            <polyline
              points="1098,320 1146,262 1194,198 1242,134 1290,70"
              fill="none"
              stroke="#fdba74"
              strokeWidth="2"
              strokeDasharray="6 5"
              className="promo-circuit-flow"
            />
            <circle cx="1290" cy="70" r="6" fill="#ffedd5" />
            <circle cx="1290" cy="70" r="18" fill="none" stroke="rgba(251, 146, 60, 0.6)" strokeWidth="1.2" />
            {/* 左侧增速同心涟漪 */}
            <circle cx="152" cy="144" r="44" fill="none" stroke="rgba(251, 146, 60, 0.45)" strokeWidth="1.2" />
            <circle cx="152" cy="144" r="82" fill="none" stroke="rgba(56, 189, 248, 0.32)" strokeWidth="1" strokeDasharray="4 7" />
          </>
        );

      /* 4. 金秋国庆礼遇：华章绯红晨曦放射射线 + 鎏金绶带与礼花星簇 */
      case "national-day":
        return (
          <>
            {/* 顶部恢弘晨曦放射射线 */}
            <g stroke="rgba(253, 224, 71, 0.16)" strokeWidth="1.6">
              <line x1="720" y1="-20" x2="80" y2="340" />
              <line x1="720" y1="-20" x2="240" y2="490" />
              <line x1="720" y1="-20" x2="460" y2="540" />
              <line x1="720" y1="-20" x2="980" y2="540" />
              <line x1="720" y1="-20" x2="1200" y2="490" />
              <line x1="720" y1="-20" x2="1360" y2="340" />
            </g>
            {/* 飘逸鎏金礼宾双绶带 */}
            <g fill="none" strokeLinecap="round">
              <path d="M -30 400 C 120 356 230 212 406 118" stroke="rgba(253, 224, 71, 0.56)" strokeWidth="2.2" />
              <path d="M -30 432 C 138 386 250 242 428 148" stroke="rgba(251, 191, 36, 0.34)" strokeWidth="1.3" />
              <path d="M -30 462 C 158 416 268 274 448 180" stroke="rgba(254, 240, 138, 0.22)" strokeWidth="1" />
              <path d="M 1470 400 C 1320 356 1210 212 1034 118" stroke="rgba(253, 224, 71, 0.56)" strokeWidth="2.2" />
              <path d="M 1470 432 C 1302 386 1190 242 1012 148" stroke="rgba(251, 191, 36, 0.34)" strokeWidth="1.3" />
              <path d="M 1470 462 C 1282 416 1172 274 992 180" stroke="rgba(254, 240, 138, 0.22)" strokeWidth="1" />
            </g>
            {/* 左右鎏金五角礼花星簇 */}
            <g className="promo-firework promo-firework-a" transform="translate(184 152)">
              <circle r="68" fill="none" stroke="rgba(253, 224, 71, 0.34)" strokeWidth="1" strokeDasharray="3 6" />
              <polygon
                points="0,-42 10,-12 41,-12 16,6 26,36 0,18 -26,36 -16,6 -41,-12 -10,-12"
                fill="rgba(251, 191, 36, 0.24)"
                stroke="#fde047"
                strokeWidth="1.4"
              />
            </g>
            <g className="promo-firework promo-firework-b" transform="translate(1256 152)">
              <circle r="68" fill="none" stroke="rgba(253, 224, 71, 0.34)" strokeWidth="1" strokeDasharray="3 6" />
              <polygon
                points="0,-42 10,-12 41,-12 16,6 26,36 0,18 -26,36 -16,6 -41,-12 -10,-12"
                fill="rgba(251, 191, 36, 0.24)"
                stroke="#fde047"
                strokeWidth="1.4"
              />
            </g>
          </>
        );

      /* 5. 11.11 年度大促：棱镜折光面与炽金几何线条 */
      case "double-11":
        return (
          <>
            {/* 左侧折光棱镜 */}
            <g fill="none">
              <polygon points="168,54 334,224 168,434 32,224" fill="rgba(244, 63, 94, 0.1)" stroke="rgba(253, 164, 175, 0.38)" strokeWidth="1.4" />
              <line x1="168" y1="54" x2="168" y2="434" stroke="rgba(253, 224, 71, 0.3)" strokeWidth="1" />
              <line x1="32" y1="224" x2="334" y2="224" stroke="rgba(253, 224, 71, 0.42)" strokeWidth="1.2" />
              <line x1="168" y1="54" x2="430" y2="-10" stroke="rgba(251, 191, 36, 0.38)" strokeWidth="1.2" />
              <line x1="334" y1="224" x2="496" y2="118" stroke="rgba(244, 63, 94, 0.4)" strokeWidth="1.1" />
            </g>
            {/* 右侧折光棱镜 */}
            <g fill="none">
              <polygon points="1272,54 1408,224 1272,434 1106,224" fill="rgba(251, 191, 36, 0.08)" stroke="rgba(253, 224, 71, 0.42)" strokeWidth="1.4" />
              <line x1="1272" y1="54" x2="1272" y2="434" stroke="rgba(251, 113, 133, 0.32)" strokeWidth="1" />
              <line x1="1106" y1="224" x2="1408" y2="224" stroke="rgba(251, 113, 133, 0.42)" strokeWidth="1.2" />
              <line x1="1272" y1="54" x2="1010" y2="-10" stroke="rgba(244, 63, 94, 0.38)" strokeWidth="1.2" />
              <line x1="1106" y1="224" x2="944" y2="118" stroke="rgba(251, 191, 36, 0.38)" strokeWidth="1.1" />
            </g>
            <polygon points="366,104 375,113 366,122 357,113" fill="#fde047" opacity="0.82" />
            <polygon points="1074,104 1083,113 1074,122 1065,113" fill="#fda4af" opacity="0.85" />
          </>
        );

      /* 6. Black Friday：黑曜石香槟金斜切聚光与建筑倒角框 */
      case "black-friday":
        return (
          <>
            {/* 左侧 45° 拉丝香槟金斜切光缝 */}
            <g>
              <line x1="-20" y1="252" x2="252" y2="-20" stroke="rgba(245, 200, 91, 0.24)" strokeWidth="1.2" />
              <line x1="-20" y1="318" x2="318" y2="-20" stroke="rgba(245, 200, 91, 0.56)" strokeWidth="2.2" />
              <line x1="-20" y1="348" x2="348" y2="-20" stroke="rgba(255, 255, 255, 0.14)" strokeWidth="1" />
              <line x1="56" y1="540" x2="420" y2="176" stroke="rgba(245, 200, 91, 0.22)" strokeWidth="1" />
            </g>
            {/* 右侧对称斜切光缝 */}
            <g>
              <line x1="1188" y1="-20" x2="1460" y2="252" stroke="rgba(245, 200, 91, 0.24)" strokeWidth="1.2" />
              <line x1="1122" y1="-20" x2="1460" y2="318" stroke="rgba(245, 200, 91, 0.56)" strokeWidth="2.2" />
              <line x1="1092" y1="-20" x2="1460" y2="348" stroke="rgba(255, 255, 255, 0.14)" strokeWidth="1" />
              <line x1="1020" y1="176" x2="1384" y2="540" stroke="rgba(245, 200, 91, 0.22)" strokeWidth="1" />
            </g>
            {/* 奢华建筑四角倒角精框 */}
            <g fill="none" stroke="rgba(245, 200, 91, 0.52)" strokeWidth="1.6">
              <path d="M 68 118 V 56 H 130" />
              <path d="M 1372 118 V 56 H 1310" />
              <path d="M 68 408 V 470 H 130" />
              <path d="M 1372 408 V 470 H 1310" />
            </g>
          </>
        );

      /* 7. Cyber Monday：发光电路总线与动态脉冲流动 */
      case "cyber-monday":
        return (
          <>
            {/* 左侧发光 PCB 总线 */}
            <g fill="none" strokeLinecap="round" strokeLinejoin="round">
              <path d="M 0 112 H 158 L 210 164 H 348" stroke="rgba(34, 211, 238, 0.3)" strokeWidth="1.5" />
              <path className="promo-circuit-flow" d="M 0 112 H 158 L 210 164 H 348" stroke="#67e8f9" strokeWidth="1.8" strokeDasharray="36 160" />
              <path d="M 0 176 H 128 L 180 228 H 302" stroke="rgba(45, 212, 191, 0.3)" strokeWidth="1.4" />
              <path className="promo-circuit-flow" d="M 0 176 H 128 L 180 228 H 302" stroke="#5eead4" strokeWidth="1.6" strokeDasharray="28 140" style={{ animationDelay: "0.7s" }} />
              <path d="M 0 344 H 170 L 228 286 H 358" stroke="rgba(56, 189, 248, 0.28)" strokeWidth="1.4" />
              <path className="promo-circuit-flow" d="M 0 344 H 170 L 228 286 H 358" stroke="#38bdf8" strokeWidth="1.7" strokeDasharray="40 170" style={{ animationDelay: "1.4s" }} />
              <circle cx="354" cy="164" r="5" fill="#22d3ee" />
              <circle cx="308" cy="228" r="4.5" fill="#2dd4bf" />
              <circle cx="364" cy="286" r="5" fill="#38bdf8" />
            </g>
            {/* 右侧发光光纤总线 */}
            <g fill="none" strokeLinecap="round" strokeLinejoin="round">
              <path d="M 1440 112 H 1282 L 1230 164 H 1092" stroke="rgba(34, 211, 238, 0.3)" strokeWidth="1.5" />
              <path className="promo-circuit-flow" d="M 1440 112 H 1282 L 1230 164 H 1092" stroke="#67e8f9" strokeWidth="1.8" strokeDasharray="36 160" style={{ animationDelay: "0.4s" }} />
              <path d="M 1440 176 H 1312 L 1260 228 H 1138" stroke="rgba(45, 212, 191, 0.3)" strokeWidth="1.4" />
              <path className="promo-circuit-flow" d="M 1440 176 H 1312 L 1260 228 H 1138" stroke="#5eead4" strokeWidth="1.6" strokeDasharray="28 140" style={{ animationDelay: "1.1s" }} />
              <path d="M 1440 344 H 1270 L 1212 286 H 1082" stroke="rgba(56, 189, 248, 0.28)" strokeWidth="1.4" />
              <path className="promo-circuit-flow" d="M 1440 344 H 1270 L 1212 286 H 1082" stroke="#38bdf8" strokeWidth="1.7" strokeDasharray="40 170" style={{ animationDelay: "1.8s" }} />
              <circle cx="1086" cy="164" r="5" fill="#22d3ee" />
              <circle cx="1132" cy="228" r="4.5" fill="#2dd4bf" />
              <circle cx="1076" cy="286" r="5" fill="#38bdf8" />
            </g>
          </>
        );

      /* 8. 暖冬圣诞礼季：六角冰晶雪花与冬青鎏金星点 */
      case "christmas":
        return (
          <>
            <g transform="translate(268 122)" stroke="rgba(226, 252, 241, 0.48)" strokeWidth="1.3" strokeLinecap="round" fill="none">
              <line x1="0" y1="-44" x2="0" y2="44" />
              <line x1="-38" y1="-22" x2="38" y2="22" />
              <line x1="-38" y1="22" x2="38" y2="-22" />
              <polyline points="-10,-30 0,-22 10,-30" />
              <polyline points="-10,30 0,22 10,30" />
              <circle cx="0" cy="0" r="4" fill="#fde68a" stroke="none" />
            </g>
            <g transform="translate(1172 132)" stroke="rgba(226, 252, 241, 0.48)" strokeWidth="1.3" strokeLinecap="round" fill="none">
              <line x1="0" y1="-40" x2="0" y2="40" />
              <line x1="-34" y1="-20" x2="34" y2="20" />
              <line x1="-34" y1="20" x2="34" y2="-20" />
              <polyline points="-9,-27 0,-20 9,-27" />
              <polyline points="-9,27 0,20 9,27" />
              <circle cx="0" cy="0" r="3.6" fill="#fde68a" stroke="none" />
            </g>
            <path d="M -20 456 Q 360 398 720 448 T 1460 440" fill="none" stroke="rgba(253, 230, 138, 0.24)" strokeWidth="1.2" />
          </>
        );

      /* 9. 品牌周年庆典：立体星耀纪年奖章与流金丝带 */
      case "anniversary":
        return (
          <>
            {/* 流金丝带弧线 */}
            <path d="M -40 390 C 260 280 500 470 720 410 C 960 344 1200 180 1480 280" fill="none" stroke="rgba(245, 200, 92, 0.28)" strokeWidth="2" />
            <path d="M -40 160 C 240 260 480 80 720 120 C 980 166 1220 380 1480 310" fill="none" stroke="rgba(199, 210, 254, 0.22)" strokeWidth="1.3" strokeDasharray="5 8" />
            {/* 左侧同心星耀奖章 */}
            <g className="promo-orbit-slow" transform="translate(182 238)" fill="none">
              <circle r="134" stroke="rgba(199, 210, 254, 0.28)" strokeWidth="1.1" />
              <circle r="108" stroke="rgba(245, 200, 92, 0.56)" strokeWidth="1.5" strokeDasharray="3 9" />
              <circle r="76" stroke="rgba(199, 210, 254, 0.24)" strokeWidth="1" />
              <circle r="40" fill="rgba(245, 200, 92, 0.12)" stroke="rgba(253, 230, 138, 0.5)" strokeWidth="1.2" />
              <path d="M0,-24 L6,-6 L24,0 L6,6 L0,24 L-6,6 L-24,0 L-6,-6 Z" fill="#fde68a" opacity="0.82" />
            </g>
            {/* 右侧同心星耀奖章 */}
            <g className="promo-orbit-slow" transform="translate(1258 238)" fill="none" style={{ animationDirection: "reverse" }}>
              <circle r="134" stroke="rgba(199, 210, 254, 0.28)" strokeWidth="1.1" />
              <circle r="108" stroke="rgba(245, 200, 92, 0.56)" strokeWidth="1.5" strokeDasharray="3 9" />
              <circle r="76" stroke="rgba(199, 210, 254, 0.24)" strokeWidth="1" />
              <circle r="40" fill="rgba(245, 200, 92, 0.12)" stroke="rgba(253, 230, 138, 0.5)" strokeWidth="1.2" />
              <path d="M0,-24 L6,-6 L24,0 L6,6 L0,24 L-6,6 L-24,0 L-6,-6 Z" fill="#fde68a" opacity="0.82" />
            </g>
          </>
        );

      /* 10. 限时尊享专场：宝石几何折射棱线与日食轨道双环 */
      case "special":
      default:
        return (
          <>
            <g fill="none">
              <polygon points="184,122 256,194 184,330 112,194" fill="rgba(245, 184, 65, 0.08)" stroke="rgba(245, 184, 65, 0.36)" strokeWidth="1.2" />
              <polygon points="184,152 230,198 184,296 138,198" stroke="rgba(255, 255, 255, 0.18)" strokeWidth="1" />
              <polygon points="1256,122 1328,194 1256,330 1184,194" fill="rgba(245, 184, 65, 0.08)" stroke="rgba(245, 184, 65, 0.36)" strokeWidth="1.2" />
              <polygon points="1256,152 1302,198 1256,296 1210,198" stroke="rgba(255, 255, 255, 0.18)" strokeWidth="1" />
            </g>
            <ellipse
              cx="720"
              cy="252"
              rx="630"
              ry="152"
              fill="none"
              stroke="rgba(245, 184, 65, 0.28)"
              strokeWidth="1.2"
              transform="rotate(-8 720 252)"
            />
            <ellipse
              cx="720"
              cy="252"
              rx="536"
              ry="124"
              fill="none"
              stroke="rgba(226, 232, 240, 0.2)"
              strokeWidth="1"
              strokeDasharray="4 9"
              transform="rotate(7 720 252)"
            />
            <circle cx="152" cy="318" r="5" fill="#fde68a" />
            <circle cx="1286" cy="184" r="5" fill="#fde68a" />
          </>
        );
    }
  };

  return (
    <div className="promo-stage-art-root" aria-hidden="true">
      {/* 饱和底色与多层景深光氛 */}
      <div className="promo-stage-backdrop" />

      {/* 特色主题纯 CSS 氛围层（极光 / 扫光 / 透视网格 / 聚光灯锥 / 金属水印） */}
      {theme === "new-year" ? (
        <div className="promo-stage-monogram promo-monogram-ny">NEW YEAR</div>
      ) : null}
      {theme === "double-11" ? (
        <>
          <div className="promo-stage-monogram promo-monogram-d11">11.11</div>
          <div className="promo-beam promo-beam-left" />
          <div className="promo-beam promo-beam-right" />
        </>
      ) : null}
      {theme === "cyber-monday" ? <div className="promo-cyber-grid" /> : null}
      {theme === "christmas" ? (
        <>
          <div className="promo-aurora promo-aurora-1" />
          <div className="promo-aurora promo-aurora-2" />
        </>
      ) : null}
      {theme === "black-friday" ? (
        <>
          <div className="promo-bf-spotlight promo-bf-spotlight-left" />
          <div className="promo-bf-spotlight promo-bf-spotlight-right" />
        </>
      ) : null}
      {theme === "special" ? (
        <>
          <div className="promo-special-cone promo-special-cone-left" />
          <div className="promo-special-cone promo-special-cone-right" />
        </>
      ) : null}

      {/* 精密矢量艺术画 */}
      <svg
        className="promo-artwork-svg"
        viewBox="0 0 1440 540"
        preserveAspectRatio="xMidYMid slice"
        focusable="false"
      >
        {renderSvgArt()}
      </svg>

      {/* 独立定位的主题主景元素（防 slice 裁切） */}
      {theme === "spring-festival" ? (
        <>
          <SpringFestivalLantern side="left" />
          <SpringFestivalLantern side="right" />
        </>
      ) : null}
      {theme === "christmas" ? (
        <>
          <ChristmasTreeArt side="left" />
          <ChristmasTreeArt side="right" />
        </>
      ) : null}

      {/* GPU 合成轻量装饰粒子层 */}
      <div className="promo-stage-particles">
        {particles.map((p, idx) => (
          <span
            key={idx}
            className="promo-particle"
            style={
              {
                left: p.left,
                top: p.top,
                width: `${p.size}px`,
                height: `${p.size}px`,
                animationDelay: p.delay,
                animationDuration: p.duration,
                opacity: p.opacity ?? 0.8,
                "--promo-p-drift": p.drift,
              } as CSSProperties
            }
          />
        ))}
      </div>

      {/* 中心微柔化压暗遮罩，保障标题、倒计时与主按钮锐利高对比 */}
      <div className="promo-artwork-scrim" />
    </div>
  );
}

/**
 * 1:1 对齐新版 Full-Bleed 节日大舞台 + 翻牌倒计时 + 3 列矩阵骨架屏
 */
function PromoPageSkeleton({ theme }: { theme: string }) {
  const skeletonTiers = [
    { key: "lite", featured: false, widths: ["74%", "62%", "70%", "58%"] },
    { key: "pro", featured: true, widths: ["78%", "68%", "74%", "64%"] },
    { key: "business", featured: false, widths: ["72%", "64%", "78%", "62%"] },
  ] as const;

  return (
    <section
      className={`promo-editorial-stage promo-theme-${theme}`}
      role="status"
      aria-busy="true"
      aria-label="正在加载活动信息…"
    >
      <div className="promo-editorial-hero">
        <PromoFestivalArtwork theme={theme} />
        <div className="promo-hero-container">
          <div className="promo-editorial-inner promo-skeleton-hero-inner" aria-hidden="true">
            <div className="promo-editorial-badges">
              <Skeleton width={82} height={26} radius={6} />
              <Skeleton width={150} height={26} radius={6} />
            </div>

            <Skeleton width="min(520px, 84%)" height={52} radius={10} />

            <div className="promo-skeleton-subtitle-stack">
              <Skeleton width="min(560px, 92%)" height={18} radius={6} />
              <Skeleton width="min(420px, 74%)" height={18} radius={6} />
            </div>

            <div className="promo-countdown-band">
              <Skeleton width={108} height={13} radius={5} />
              <div className="promo-countdown-strip">
                {[0, 1, 2, 3].map((idx) => (
                  <div key={idx} className="promo-cd-unit">
                    <div className="promo-flip-card promo-skeleton-flip-card">
                      <Skeleton width={46} height={38} radius={8} />
                      <span className="promo-flip-hinge" aria-hidden="true" />
                    </div>
                    <Skeleton width={20} height={12} radius={4} />
                  </div>
                ))}
              </div>
            </div>

            <div className="promo-editorial-actions">
              <Skeleton width={196} height={48} radius={10} />
              <Skeleton width={160} height={48} radius={10} />
            </div>

            <div className="promo-editorial-trust">
              <Skeleton width={112} height={13} radius={5} />
              <Skeleton width={120} height={13} radius={5} />
              <Skeleton width={132} height={13} radius={5} />
            </div>
          </div>
        </div>
      </div>

      <div className="promo-body-container" aria-hidden="true">
        <div className="promo-matrix-section">
          <div className="promo-matrix-head">
            <div style={{ display: "flex", flexDirection: "column", gap: 8, maxWidth: "100%" }}>
              <Skeleton width={136} height={24} radius={6} />
              <Skeleton width="min(320px, 84vw)" height={14} radius={5} />
            </div>
            <div className="promo-editorial-switches">
              <Skeleton width={116} height={36} radius={9} />
              <Skeleton width={116} height={36} radius={9} />
            </div>
          </div>

          <div className="promo-tier-matrix">
            {skeletonTiers.map((col) => (
              <div
                key={col.key}
                className={`promo-tier-col${col.featured ? " is-featured" : ""}`}
              >
                <div className="promo-tier-head">
                  <div style={{ display: "flex", flexDirection: "column", gap: 8, flex: 1 }}>
                    <div className="promo-tier-name-row">
                      <Skeleton width={76} height={22} radius={6} />
                      {col.featured ? <Skeleton width={40} height={20} radius={5} /> : null}
                    </div>
                    <Skeleton width="84%" height={13} radius={5} />
                  </div>
                  <Skeleton width={56} height={22} radius={5} />
                </div>

                <div className="promo-tier-pricing">
                  <div className="promo-tier-price-row">
                    <Skeleton width={124} height={40} radius={8} />
                    <Skeleton width={32} height={14} radius={4} />
                  </div>
                  <div className="promo-tier-price-save-row">
                    <Skeleton width={110} height={13} radius={5} />
                    <Skeleton width={76} height={20} radius={5} />
                  </div>
                </div>

                <div className="promo-skeleton-tier-quotas">
                  {col.widths.map((w, rowIdx) => (
                    <div key={rowIdx} className="promo-skeleton-quota-row">
                      <Skeleton width={6} height={6} circle />
                      <Skeleton width={w} height={14} radius={5} />
                    </div>
                  ))}
                </div>

                <div className="promo-tier-cta">
                  <Skeleton width="100%" height={42} radius={9} />
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="promo-editorial-details">
          {[0, 1].map((colIdx) => (
            <div key={colIdx} className="promo-detail-col">
              <Skeleton width={92} height={22} radius={6} />
              <div className="promo-skeleton-detail-rows">
                <Skeleton width="92%" height={14} radius={5} />
                <Skeleton width="84%" height={14} radius={5} />
                <Skeleton width="76%" height={14} radius={5} />
              </div>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

export interface PromoLandingProps {
  preset: PromoPresetMeta;
  appOrigin: string;
}

export function PromoLanding({ preset, appOrigin }: PromoLandingProps) {
  const [promo, setPromo] = useState<PublicPromoData | null>(null);
  const [plans, setPlans] = useState<PlanItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [currency, setCurrency] = useState<"CNY" | "USD">("CNY");
  const [period, setPeriod] = useState<"month" | "year">("year");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [effectiveAppOrigin, setEffectiveAppOrigin] = useState(appOrigin);
  const [allowRegistration, setAllowRegistration] = useState(true);

  useEffect(() => {
    setEffectiveAppOrigin(resolveSafeAppOrigin(appOrigin));
    const bootMeta = readBootPublicMeta();
    if (bootMeta && bootMeta.allow_registration === false) {
      setAllowRegistration(false);
    }
    let cancelled = false;
    void fetchPublicMeta().then((meta) => {
      if (cancelled || !meta) return;
      setAllowRegistration(meta.allow_registration !== false);
    });
    return () => {
      cancelled = true;
    };
  }, [appOrigin]);

  const { session } = useAuthSession(effectiveAppOrigin);
  const isAuthed = session.authenticated === true;
  const authedDisplayMeta = isAuthed ? getUserDisplayMeta(session.user) : null;

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(false);
    Promise.all([
      fetch(`/api/v1/promos/${encodeURIComponent(preset.slug)}`, {
        cache: "no-store",
        headers: { Accept: "application/json" },
      })
        .then(async (res): Promise<{ data: PublicPromoData | null; error: boolean }> => {
          // 404 代表活动不存在或未配置，按未开启处理；5xx 与其余异常视为加载故障
          if (res.status === 404) return { data: null, error: false };
          if (!res.ok) return { data: null, error: true };
          try {
            const json = (await res.json()) as unknown;
            if (!json || typeof json !== "object" || Array.isArray(json)) {
              return { data: null, error: true };
            }
            return { data: json as PublicPromoData, error: false };
          } catch {
            return { data: null, error: true };
          }
        })
        .catch(() => ({ data: null, error: true })),
      fetch("/api/v1/plans", { headers: { Accept: "application/json" } })
        .then(async (res) => {
          if (!res.ok) return [] as PlanItem[];
          const json = (await res.json()) as { items?: PlanItem[] };
          return Array.isArray(json?.items) ? json.items : [];
        })
        .catch(() => [] as PlanItem[]),
    ]).then(([promoResult, planList]) => {
      if (cancelled) return;
      setPromo(promoResult.data);
      setLoadError(promoResult.error);
      setPlans(planList);
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [preset.slug, reloadSeq]);

  useEffect(() => {
    if (!promo?.active || !promo.ends_at) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [promo?.active, promo?.ends_at]);

  const endedLocally = Boolean(promo?.ends_at && nowMs >= Date.parse(promo.ends_at));
  const isActive = Boolean(promo?.active && promo.status === "active" && !endedLocally);
  const theme = promo?.theme || preset.theme;
  const countdown = isActive ? getCountdownParts(promo?.ends_at, nowMs) : null;
  const normalizedOrigin = effectiveAppOrigin.replace(/\/+$/, "");

  const paidPlans = useMemo(
    () =>
      plans.filter((p) => {
        const t = p.tier.toLowerCase();
        return t === "lite" || t === "pro" || t === "business";
      }),
    [plans],
  );

  const highlights =
    promo?.highlights && promo.highlights.length > 0
      ? promo.highlights
      : preset.defaultHighlights;
  const rules =
    promo?.rules && promo.rules.length > 0 ? promo.rules : preset.defaultRules;

  const statusText = (() => {
    if (loadError) return "加载失败";
    if (endedLocally) return "已结束";
    switch (promo?.status) {
      case "upcoming":
        return "即将开启";
      case "ended":
        return "已结束";
      case "active":
        return "进行中";
      default:
        return "暂未开启";
    }
  })();

  const statusTone = loadError
    ? "danger"
    : isActive
      ? "ok"
      : !endedLocally && promo?.status === "upcoming"
        ? "brand"
        : "neutral";

  const buildAuthedBillingPath = (query: string) => {
    const slug = session.default_workspace_slug?.trim();
    return `${normalizedOrigin}${slug ? `/w/${encodeURIComponent(slug)}/billing?${query}` : `/?${query}`}`;
  };

  const heroPrimaryHref = isAuthed
    ? buildAuthedBillingPath(`promo=${encodeURIComponent(preset.slug)}`)
    : `${normalizedOrigin}/login?next=${encodeURIComponent(`/?promo=${preset.slug}`)}`;

  const heroPrimaryLabel = isAuthed ? preset.authedCtaLabel : preset.ctaLabel;

  const buildCheckoutHref = (tier: string) => {
    const params = new URLSearchParams({
      promo: preset.slug,
      plan: tier,
      period,
      currency,
    });
    const query = params.toString();
    if (isAuthed) {
      return buildAuthedBillingPath(query);
    }
    const authPath = allowRegistration ? "/register" : "/login";
    return `${normalizedOrigin}${authPath}?next=${encodeURIComponent(`/?${query}`)}`;
  };

  if (loading) {
    return <PromoPageSkeleton theme={preset.theme} />;
  }

  return (
    <section className={`promo-editorial-stage promo-theme-${theme}`}>
      {/* Full-Bleed 沉浸式节日氛围大舞台 */}
      <div className="promo-editorial-hero">
        <PromoFestivalArtwork theme={theme} />

        <div className="promo-hero-container">
          <div className="promo-editorial-inner">
            <div className="promo-editorial-badges">
              <StatusBadge tone={statusTone} dot={isActive} label={statusText} />
              <span className="promo-season-eyebrow">{preset.eyebrow}</span>
              {isActive && promo?.badge ? (
                <span className="promo-editorial-chip">{promo.badge}</span>
              ) : null}
            </div>

            <h1 className="promo-editorial-title">
              {isActive && promo?.headline ? promo.headline : preset.defaultHeadline}
            </h1>
            <p className="promo-editorial-subtitle">
              {isActive && promo?.subheadline ? promo.subheadline : preset.defaultSubheadline}
            </p>

            {isActive ? (
              <>
                {countdown ? (
                  <div className="promo-countdown-band" aria-live="off">
                    <span className="promo-countdown-label">距本次活动结束</span>
                    <div className="promo-countdown-strip">
                      <div className="promo-cd-unit">
                        <div className="promo-flip-card">
                          <strong className="promo-cd-value lk-tabular">{countdown.days}</strong>
                          <span className="promo-flip-hinge" aria-hidden="true" />
                        </div>
                        <span className="promo-cd-caption">天</span>
                      </div>
                      <div className="promo-cd-unit">
                        <div className="promo-flip-card">
                          <strong className="promo-cd-value lk-tabular">{countdown.hours}</strong>
                          <span className="promo-flip-hinge" aria-hidden="true" />
                        </div>
                        <span className="promo-cd-caption">时</span>
                      </div>
                      <div className="promo-cd-unit">
                        <div className="promo-flip-card">
                          <strong className="promo-cd-value lk-tabular">{countdown.minutes}</strong>
                          <span className="promo-flip-hinge" aria-hidden="true" />
                        </div>
                        <span className="promo-cd-caption">分</span>
                      </div>
                      <div className="promo-cd-unit">
                        <div className="promo-flip-card">
                          <strong className="promo-cd-value lk-tabular">{countdown.seconds}</strong>
                          <span className="promo-flip-hinge" aria-hidden="true" />
                        </div>
                        <span className="promo-cd-caption">秒</span>
                      </div>
                    </div>
                  </div>
                ) : null}

                {promo?.starts_at || promo?.ends_at ? (
                  <p className="promo-editorial-window lk-tabular">
                    活动时间：{formatDateZh(promo?.starts_at)} — {formatDateZh(promo?.ends_at)}
                  </p>
                ) : null}

                <div className="promo-editorial-actions">
                  <a
                    href={heroPrimaryHref}
                    className="lk-btn lk-btn-lg promo-stage-btn-primary"
                  >
                    <span className="lk-btn-label">{heroPrimaryLabel}</span>
                  </a>
                  <a
                    href="/pricing"
                    className="lk-btn lk-btn-lg promo-stage-btn-secondary"
                  >
                    <span className="lk-btn-label">对比完整套餐配额</span>
                  </a>
                </div>

                {isAuthed && authedDisplayMeta ? (
                  <p className="promo-authed-hint">
                    <span className="promo-authed-dot" aria-hidden="true" />
                    <span>
                      当前已登录 <strong>{authedDisplayMeta.label}</strong> · 点击直达工作空间结算
                    </span>
                  </p>
                ) : null}

                <div className="promo-editorial-trust">
                  <span>服务端实时核定折扣</span>
                  <span>老用户续费自动顺延</span>
                  <span>CNY / USD 双币透明账单</span>
                </div>
              </>
            ) : loadError ? (
              <div className="promo-editorial-inactive" role="alert">
                <p className="promo-editorial-inactive-text">
                  暂时无法加载该活动的最新状态，可能是网络波动或服务繁忙，请稍后重试。
                </p>
                <div className="promo-editorial-actions">
                  <button
                    type="button"
                    className="lk-btn lk-btn-lg promo-stage-btn-primary"
                    onClick={() => setReloadSeq((n) => n + 1)}
                  >
                    <span className="lk-btn-label">重试</span>
                  </button>
                  <a
                    href="/pricing"
                    className="lk-btn lk-btn-lg promo-stage-btn-secondary"
                  >
                    <span className="lk-btn-label">查看标准定价</span>
                  </a>
                </div>
              </div>
            ) : (
              <div className="promo-editorial-inactive">
                <p className="promo-editorial-inactive-text">
                  {promo?.status === "upcoming"
                    ? `本期活动预计于 ${formatDateZh(promo.starts_at) || preset.season} 开启，届时本页面将自动展示专属限时价格。`
                    : promo?.status === "ended" || endedLocally
                      ? "本次限时活动已结束，感谢您的关注。您仍可随时以标准透明定价订阅或升级工作空间。"
                      : "当前活动暂未开启。如您有订阅或扩容计划，欢迎直接查看标准定价方案。"}
                </p>
                <div className="promo-editorial-actions">
                  <a
                    href="/pricing"
                    className="lk-btn lk-btn-lg promo-stage-btn-primary"
                  >
                    <span className="lk-btn-label">查看标准定价</span>
                  </a>
                  <a
                    href="/"
                    className="lk-btn lk-btn-lg promo-stage-btn-secondary"
                  >
                    <span className="lk-btn-label">返回官网首页</span>
                  </a>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* 下方开放式建筑主体内容区 */}
      <div className="promo-body-container">
        {isActive && paidPlans.length > 0 ? (
          <div className="promo-matrix-section">
            <div className="promo-matrix-head">
              <div>
                <h2 className="promo-editorial-heading">本期活动套餐</h2>
                <p className="promo-editorial-sub">
                  支持切换计费周期与结算币种实时预览，最终成交价以控制台下单时服务端核定账单为准。
                </p>
              </div>
              <div className="promo-editorial-switches">
                <div className="promo-editorial-seg" role="group" aria-label="选择计费周期">
                  <button
                    type="button"
                    className={period === "month" ? "is-active" : undefined}
                    onClick={() => setPeriod("month")}
                  >
                    月付
                  </button>
                  <button
                    type="button"
                    className={period === "year" ? "is-active" : undefined}
                    onClick={() => setPeriod("year")}
                  >
                    年付
                  </button>
                </div>
                <div className="promo-editorial-seg" role="group" aria-label="选择展示币种">
                  <button
                    type="button"
                    className={currency === "CNY" ? "is-active" : undefined}
                    onClick={() => setCurrency("CNY")}
                  >
                    CNY
                  </button>
                  <button
                    type="button"
                    className={currency === "USD" ? "is-active" : undefined}
                    onClick={() => setCurrency("USD")}
                  >
                    USD
                  </button>
                </div>
              </div>
            </div>

            {/* 连体式三档建筑价格矩阵 */}
            <div className="promo-tier-matrix">
              {paidPlans.map((plan) => {
                const tier = plan.tier.toLowerCase();
                const isFeatured = tier === "pro";
                const basePrice =
                  plan.prices?.[currency]?.[period] ??
                  plan.prices?.[currency.toLowerCase()]?.[period] ??
                  0;
                const explicitPromo =
                  promo?.plan_prices?.[tier]?.[currency]?.[period] ??
                  promo?.plan_prices?.[tier]?.[currency.toLowerCase()]?.[period];
                const promoPrice =
                  typeof explicitPromo === "number" && explicitPromo > 0
                    ? Math.min(explicitPromo, basePrice > 0 ? basePrice : explicitPromo)
                    : typeof promo?.discount_pct === "number" &&
                        promo.discount_pct >= 10 &&
                        promo.discount_pct < 100
                      ? Math.round((basePrice * promo.discount_pct) / 100)
                      : basePrice;
                const savedAmount =
                  basePrice > 0 && promoPrice < basePrice ? basePrice - promoPrice : 0;
                const savedPct =
                  savedAmount > 0 ? Math.round((savedAmount / basePrice) * 100) : 0;
                const limits = plan.limits ?? {};
                const quotaLines = [
                  formatCountLimit(limits.creations, " 条 / 月创建额度", "不限月创建额度"),
                  formatBytesLimit(limits.bytes_stored),
                  formatCountLimit(limits.domains, " 个自定义域名", "不限自定义域名"),
                  formatCountLimit(limits.seats, " 个团队成员席位", "不限团队成员席位"),
                ].filter((x): x is string => Boolean(x));

                const tierCtaLabel = isAuthed
                  ? isFeatured
                    ? "立即锁定此方案"
                    : "前往控制台结算"
                  : allowRegistration
                    ? "前往控制台选购"
                    : "登录已有账号选购";

                return (
                  <article
                    key={plan.id}
                    className={`promo-tier-col${isFeatured ? " is-featured" : ""}`}
                  >
                    <div className="promo-tier-head">
                      <div>
                        <div className="promo-tier-name-row">
                          <h3 className="promo-tier-name">{TIER_NAME_ZH[tier] || plan.tier}</h3>
                          {isFeatured ? <span className="promo-tier-rec-tag">推荐</span> : null}
                        </div>
                        <p className="promo-tier-desc">
                          {TIER_DESC_ZH[tier] || "按需扩容工作空间配额"}
                        </p>
                      </div>
                      {savedPct > 0 ? (
                        <span className="promo-tier-save lk-tabular">省 {savedPct}%</span>
                      ) : null}
                    </div>

                    <div className="promo-tier-pricing">
                      <div className="promo-tier-price-row">
                        <span className="promo-tier-price-now lk-tabular">
                          {promoPrice > 0 ? formatMoney(promoPrice, currency) : "按实核算"}
                        </span>
                        <span className="promo-tier-price-unit">
                          / {period === "year" ? "年" : "月"}
                        </span>
                      </div>
                      {savedAmount > 0 ? (
                        <div className="promo-tier-price-save-row">
                          <span className="promo-tier-price-old lk-tabular">
                            标准{period === "year" ? "年付" : "月付"} {formatMoney(basePrice, currency)}
                          </span>
                          <span className="promo-tier-save-money lk-tabular">
                            立省 {formatMoney(savedAmount, currency)}
                          </span>
                        </div>
                      ) : (
                        <div className="promo-tier-price-note">以控制台实时账单报价为准</div>
                      )}
                    </div>

                    {quotaLines.length > 0 ? (
                      <ul className="promo-tier-quotas">
                        {quotaLines.map((line) => (
                          <li key={line}>{line}</li>
                        ))}
                      </ul>
                    ) : null}

                    <a
                      href={buildCheckoutHref(tier)}
                      className={`lk-btn lk-btn-md lk-btn-full promo-tier-cta ${
                        isFeatured ? "promo-cta-btn-primary" : "promo-cta-btn-secondary"
                      }`}
                    >
                      <span className="lk-btn-label">{tierCtaLabel}</span>
                    </a>
                  </article>
                );
              })}
            </div>
          </div>
        ) : null}

        {/* 开放式双栏排印：适用权益 & 活动规则（零外框盒子） */}
        <div className={`promo-editorial-details${isActive ? "" : " is-single"}`}>
          {isActive && highlights.length > 0 ? (
            <div className="promo-detail-col">
              <h2 className="promo-editorial-heading">适用权益</h2>
              <ul className="promo-detail-list">
                {highlights.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </div>
          ) : null}

          <div className="promo-detail-col">
            <h2 className="promo-editorial-heading">活动规则</h2>
            <ul className="promo-detail-list">
              {rules.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </div>
        </div>
      </div>
    </section>
  );
}
