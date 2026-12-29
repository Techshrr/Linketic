import { useEffect, useMemo, useState } from "react";
import { Skeleton, StatusBadge } from "@linketic/ui";
import { resolveSafeAppOrigin } from "../lib/meta";
import type { PromoPresetMeta } from "../lib/promos";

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

/**
 * 10 套专属节气矢量背景艺术：一节一景，左右对称构图、中心克制留白保障文字可读性
 */
function PromoFestivalArtwork({ theme }: { theme: string }) {
  const renderArt = () => {
    switch (theme) {
      /* 1. 元旦迎新季：破晓日冕地平线 + 经纬星轨与精密星芒 */
      case "new-year":
        return (
          <>
            {/* 底部破晓日冕地平线弧 */}
            <path
              d="M 80 510 Q 720 350 1360 510"
              fill="none"
              stroke="var(--promo-art-primary)"
              strokeWidth="1.25"
            />
            <path
              d="M 220 515 Q 720 392 1220 515"
              fill="none"
              stroke="var(--promo-art-secondary)"
              strokeWidth="1"
              strokeDasharray="4 6"
            />
            {/* 左右经纬星环 */}
            <circle cx="170" cy="140" r="136" fill="none" stroke="var(--promo-art-primary)" strokeWidth="1" />
            <circle cx="170" cy="140" r="96" fill="none" stroke="var(--promo-art-secondary)" strokeWidth="1" strokeDasharray="3 7" />
            <ellipse cx="170" cy="140" rx="136" ry="44" fill="none" stroke="var(--promo-art-primary)" strokeWidth="0.9" transform="rotate(-18 170 140)" />
            <circle cx="1270" cy="150" r="142" fill="none" stroke="var(--promo-art-primary)" strokeWidth="1" />
            <circle cx="1270" cy="150" r="92" fill="none" stroke="var(--promo-art-secondary)" strokeWidth="1" strokeDasharray="3 7" />
            <ellipse cx="1270" cy="150" rx="142" ry="46" fill="none" stroke="var(--promo-art-secondary)" strokeWidth="0.9" transform="rotate(18 1270 150)" />
            {/* 破晓光线 */}
            <g stroke="var(--promo-art-secondary)" strokeWidth="1" opacity="0.8">
              <line x1="720" y1="0" x2="540" y2="120" />
              <line x1="720" y1="0" x2="900" y2="120" />
              <line x1="720" y1="0" x2="360" y2="90" />
              <line x1="720" y1="0" x2="1080" y2="90" />
            </g>
            {/* 四角星芒 */}
            <path d="M 272 78 L 276 92 L 290 96 L 276 100 L 272 114 L 268 100 L 254 96 L 268 92 Z" fill="var(--promo-art-secondary)" />
            <path d="M 1164 88 L 1168 100 L 1180 104 L 1168 108 L 1164 120 L 1160 108 L 1148 104 L 1160 100 Z" fill="var(--promo-art-secondary)" />
            <path d="M 1220 356 L 1223 365 L 1232 368 L 1223 371 L 1220 380 L 1217 371 L 1208 368 L 1217 365 Z" fill="var(--promo-art-primary)" />
            <circle cx="230" cy="364" r="3" fill="var(--promo-art-secondary)" />
            <circle cx="1120" cy="320" r="2.5" fill="var(--promo-art-primary)" />
          </>
        );

      /* 2. 新春贺岁盛典：中国传统回纹窗棂 + 流云瑞彩几何矢量画 */
      case "spring-festival":
        return (
          <>
            {/* 左上回纹窗棂角饰 */}
            <g fill="none" stroke="var(--promo-art-primary)" strokeWidth="1.25">
              <path d="M 48 36 H 228 V 196 H 204 V 60 H 72 V 172 H 180 V 84 H 96 V 148 H 156 V 108 H 120" />
              <rect x="48" y="36" width="228" height="228" strokeOpacity="0.45" />
            </g>
            {/* 右上回纹窗棂角饰（镜像） */}
            <g fill="none" stroke="var(--promo-art-primary)" strokeWidth="1.25">
              <path d="M 1392 36 H 1212 V 196 H 1236 V 60 H 1368 V 172 H 1260 V 84 H 1344 V 148 H 1284 V 108 H 1320" />
              <rect x="1164" y="36" width="228" height="228" strokeOpacity="0.45" />
            </g>
            {/* 双侧鎏金八角菱格窗花 */}
            <g fill="none" stroke="var(--promo-art-secondary)" strokeWidth="1.15">
              <polygon points="162,286 218,342 162,398 106,342" />
              <polygon points="162,304 200,342 162,380 124,342" />
              <circle cx="162" cy="342" r="10" fill="var(--promo-art-fill)" />
              <polygon points="1278,286 1334,342 1278,398 1222,342" />
              <polygon points="1278,304 1316,342 1278,380 1240,342" />
              <circle cx="1278" cy="342" r="10" fill="var(--promo-art-fill)" />
            </g>
            {/* 流云瑞彩对称卷云纹 */}
            <g fill="none" stroke="var(--promo-art-secondary)" strokeWidth="1.35" strokeLinecap="round">
              <path d="M 40 432 H 168 C 194 432 204 410 186 398 C 172 388 152 396 156 412 C 160 426 184 428 214 420 C 242 412 268 424 294 432 H 370" />
              <path d="M 96 458 H 236 C 258 458 268 442 254 432" strokeOpacity="0.72" />
              <path d="M 1400 432 H 1272 C 1246 432 1236 410 1254 398 C 1268 388 1288 396 1284 412 C 1280 426 1256 428 1226 420 C 1198 412 1172 424 1146 432 H 1070" />
              <path d="M 1344 458 H 1204 C 1182 458 1172 442 1186 432" strokeOpacity="0.72" />
            </g>
            {/* 顶部祥瑞细线饰边 */}
            <line x1="312" y1="54" x2="450" y2="54" stroke="var(--promo-art-secondary)" strokeWidth="1" />
            <line x1="990" y1="54" x2="1128" y2="54" stroke="var(--promo-art-secondary)" strokeWidth="1" />
          </>
        );

      /* 3. 618 年中增长季：动感上升波纹 + 增速脉冲柱列 */
      case "618":
        return (
          <>
            {/* 左侧上升增长波纹 */}
            <g fill="none" stroke="var(--promo-art-primary)" strokeWidth="1.25">
              <path d="M -20 440 C 90 420 140 320 240 280 C 310 252 340 190 410 140" />
              <path d="M -20 470 C 100 446 156 352 256 312 C 326 284 360 222 430 172" stroke="var(--promo-art-secondary)" strokeOpacity="0.82" />
              <path d="M -20 500 C 110 476 172 384 272 344 C 340 316 378 258 448 208" strokeOpacity="0.52" />
            </g>
            {/* 右侧阶梯增速脉冲柱与连线 */}
            <g fill="var(--promo-art-fill)" stroke="var(--promo-art-primary)" strokeWidth="1.15">
              <rect x="1076" y="348" width="28" height="128" rx="4" />
              <rect x="1124" y="294" width="28" height="182" rx="4" />
              <rect x="1172" y="232" width="28" height="244" rx="4" />
              <rect x="1220" y="168" width="28" height="308" rx="4" stroke="var(--promo-art-secondary)" />
              <rect x="1268" y="108" width="28" height="368" rx="4" stroke="var(--promo-art-secondary)" />
            </g>
            <polyline
              points="1090,322 1138,266 1186,204 1234,140 1282,80"
              fill="none"
              stroke="var(--promo-art-secondary)"
              strokeWidth="1.5"
              strokeDasharray="4 4"
            />
            <circle cx="1282" cy="80" r="6" fill="var(--promo-art-secondary)" />
            <circle cx="1282" cy="80" r="16" fill="none" stroke="var(--promo-art-secondary)" strokeWidth="1" />
            {/* 左侧增速涟漪 */}
            <circle cx="140" cy="128" r="38" fill="none" stroke="var(--promo-art-secondary)" strokeWidth="1" />
            <circle cx="140" cy="128" r="68" fill="none" stroke="var(--promo-art-primary)" strokeWidth="1" strokeDasharray="3 6" />
          </>
        );

      /* 4. 金秋国庆礼遇：礼宾绶带弧线 + 星辉放射刻度 */
      case "national-day":
        return (
          <>
            {/* 左侧飘逸礼宾双绶带 */}
            <g fill="none" strokeWidth="1.35">
              <path d="M -30 390 C 120 350 220 210 390 120" stroke="var(--promo-art-primary)" />
              <path d="M -30 422 C 138 380 238 240 414 148" stroke="var(--promo-art-secondary)" />
              <path d="M -30 454 C 156 410 254 270 432 178" stroke="var(--promo-art-primary)" strokeOpacity="0.48" />
            </g>
            {/* 右侧对称礼宾双绶带 */}
            <g fill="none" strokeWidth="1.35">
              <path d="M 1470 390 C 1320 350 1220 210 1050 120" stroke="var(--promo-art-primary)" />
              <path d="M 1470 422 C 1302 380 1202 240 1026 148" stroke="var(--promo-art-secondary)" />
              <path d="M 1470 454 C 1284 410 1186 270 1008 178" stroke="var(--promo-art-primary)" strokeOpacity="0.48" />
            </g>
            {/* 左右星辉放射圆阵 */}
            <g stroke="var(--promo-art-secondary)" strokeWidth="1.15" fill="none">
              <circle cx="176" cy="144" r="56" strokeDasharray="2 6" />
              <polygon points="176,104 185,131 213,131 190,148 199,175 176,158 153,175 162,148 139,131 167,131" fill="var(--promo-art-fill)" />
              <circle cx="1264" cy="144" r="56" strokeDasharray="2 6" />
              <polygon points="1264,104 1273,131 1301,131 1278,148 1287,175 1264,158 1241,175 1250,148 1227,131 1255,131" fill="var(--promo-art-fill)" />
            </g>
            <circle cx="312" cy="86" r="4" fill="var(--promo-art-secondary)" />
            <circle cx="1128" cy="86" r="4" fill="var(--promo-art-secondary)" />
          </>
        );

      /* 5. 11.11 年度大促：几何棱镜折光束矢量画 */
      case "double-11":
        return (
          <>
            {/* 左侧棱镜折光面 */}
            <g fill="none" stroke="var(--promo-art-primary)" strokeWidth="1.2">
              <polygon points="170,66 318,220 170,418 44,220" fill="var(--promo-art-fill)" />
              <line x1="170" y1="66" x2="170" y2="418" />
              <line x1="44" y1="220" x2="318" y2="220" stroke="var(--promo-art-secondary)" />
              <line x1="170" y1="66" x2="412" y2="12" stroke="var(--promo-art-secondary)" strokeOpacity="0.65" />
              <line x1="318" y1="220" x2="466" y2="120" stroke="var(--promo-art-primary)" strokeOpacity="0.55" />
              <line x1="170" y1="418" x2="386" y2="492" stroke="var(--promo-art-secondary)" strokeOpacity="0.6" />
            </g>
            {/* 右侧棱镜折光面 */}
            <g fill="none" stroke="var(--promo-art-secondary)" strokeWidth="1.2">
              <polygon points="1270,66 1396,220 1270,418 1122,220" fill="var(--promo-art-fill)" />
              <line x1="1270" y1="66" x2="1270" y2="418" />
              <line x1="1122" y1="220" x2="1396" y2="220" stroke="var(--promo-art-primary)" />
              <line x1="1270" y1="66" x2="1028" y2="12" stroke="var(--promo-art-primary)" strokeOpacity="0.65" />
              <line x1="1122" y1="220" x2="974" y2="120" stroke="var(--promo-art-secondary)" strokeOpacity="0.55" />
              <line x1="1270" y1="418" x2="1054" y2="492" stroke="var(--promo-art-primary)" strokeOpacity="0.6" />
            </g>
            {/* 折光菱形锚点 */}
            <polygon points="366,110 374,118 366,126 358,118" fill="var(--promo-art-primary)" />
            <polygon points="1074,110 1082,118 1074,126 1066,118" fill="var(--promo-art-secondary)" />
          </>
        );

      /* 6. Black Friday：拉丝钛金曜石 + 斜切金属光缝矢量画 */
      case "black-friday":
        return (
          <>
            {/* 左侧 45° 拉丝金属斜切光缝 */}
            <g stroke="var(--promo-art-primary)" strokeWidth="1.15">
              <line x1="-20" y1="260" x2="260" y2="-20" />
              <line x1="-20" y1="320" x2="320" y2="-20" stroke="var(--promo-art-secondary)" strokeWidth="1.8" />
              <line x1="-20" y1="348" x2="348" y2="-20" strokeOpacity="0.55" />
              <line x1="40" y1="520" x2="390" y2="170" strokeOpacity="0.45" />
              <line x1="100" y1="520" x2="420" y2="200" stroke="var(--promo-art-secondary)" strokeOpacity="0.7" />
            </g>
            {/* 右侧对称斜切金属光缝 */}
            <g stroke="var(--promo-art-primary)" strokeWidth="1.15">
              <line x1="1180" y1="-20" x2="1460" y2="260" />
              <line x1="1120" y1="-20" x2="1460" y2="320" stroke="var(--promo-art-secondary)" strokeWidth="1.8" />
              <line x1="1092" y1="-20" x2="1460" y2="348" strokeOpacity="0.55" />
              <line x1="1050" y1="170" x2="1400" y2="520" strokeOpacity="0.45" />
              <line x1="1020" y1="200" x2="1340" y2="520" stroke="var(--promo-art-secondary)" strokeOpacity="0.7" />
            </g>
            {/* 四角建筑倒角精框 */}
            <g fill="none" stroke="var(--promo-art-secondary)" strokeWidth="1.4">
              <path d="M 76 112 V 64 H 124" />
              <path d="M 1364 112 V 64 H 1316" />
              <path d="M 76 408 V 456 H 124" />
              <path d="M 1364 408 V 456 H 1316" />
            </g>
          </>
        );

      /* 7. Cyber Monday：精密电路总线与光纤路由矩阵 */
      case "cyber-monday":
        return (
          <>
            {/* 左侧 PCB 电路总线 */}
            <g fill="none" stroke="var(--promo-art-primary)" strokeWidth="1.25">
              <path d="M 0 116 H 152 L 204 168 H 336" />
              <path d="M 0 168 H 124 L 176 220 H 294" stroke="var(--promo-art-secondary)" />
              <path d="M 0 340 H 168 L 228 280 H 352" />
              <path d="M 48 424 H 212 L 264 372 H 392" stroke="var(--promo-art-secondary)" strokeOpacity="0.72" />
              <circle cx="342" cy="168" r="5" fill="var(--promo-art-fill)" />
              <circle cx="300" cy="220" r="4.5" stroke="var(--promo-art-secondary)" fill="var(--promo-art-fill)" />
              <circle cx="358" cy="280" r="5" fill="var(--promo-art-fill)" />
              <circle cx="398" cy="372" r="4" stroke="var(--promo-art-secondary)" />
            </g>
            {/* 右侧光纤路由总线 */}
            <g fill="none" stroke="var(--promo-art-primary)" strokeWidth="1.25">
              <path d="M 1440 116 H 1288 L 1236 168 H 1104" />
              <path d="M 1440 168 H 1316 L 1264 220 H 1146" stroke="var(--promo-art-secondary)" />
              <path d="M 1440 340 H 1272 L 1212 280 H 1088" />
              <path d="M 1392 424 H 1228 L 1176 372 H 1048" stroke="var(--promo-art-secondary)" strokeOpacity="0.72" />
              <circle cx="1098" cy="168" r="5" fill="var(--promo-art-fill)" />
              <circle cx="1140" cy="220" r="4.5" stroke="var(--promo-art-secondary)" fill="var(--promo-art-fill)" />
              <circle cx="1082" cy="280" r="5" fill="var(--promo-art-fill)" />
              <circle cx="1042" cy="372" r="4" stroke="var(--promo-art-secondary)" />
            </g>
            {/* 路由节点微型矩阵 */}
            <g fill="var(--promo-art-secondary)" opacity="0.65">
              <rect x="86" y="250" width="4" height="4" />
              <rect x="106" y="250" width="4" height="4" />
              <rect x="86" y="270" width="4" height="4" />
              <rect x="106" y="270" width="4" height="4" />
              <rect x="1330" y="250" width="4" height="4" />
              <rect x="1350" y="250" width="4" height="4" />
              <rect x="1330" y="270" width="4" height="4" />
              <rect x="1350" y="270" width="4" height="4" />
            </g>
          </>
        );

      /* 8. 暖冬圣诞礼季：精致六角冰晶雪花 + 松枝星芒与浆果红微点 */
      case "christmas":
        return (
          <>
            {/* 左侧大型六角结晶雪花 */}
            <g transform="translate(178 196)" stroke="var(--promo-art-primary)" strokeWidth="1.25" strokeLinecap="round" fill="none">
              <line x1="0" y1="-92" x2="0" y2="92" />
              <line x1="-80" y1="-46" x2="80" y2="46" />
              <line x1="-80" y1="46" x2="80" y2="-46" />
              <polyline points="-18,-62 0,-46 18,-62" />
              <polyline points="-18,62 0,46 18,62" />
              <polyline points="-60,-18 -40,-23 -45,-43" />
              <polyline points="60,18 40,23 45,43" />
              <polyline points="-60,18 -40,23 -45,43" />
              <polyline points="60,-18 40,-23 45,-43" />
              <polygon points="0,-24 21,-12 21,12 0,24 -21,12 -21,-12" fill="var(--promo-art-fill)" />
              <circle cx="0" cy="0" r="5" fill="var(--promo-art-secondary)" stroke="none" />
            </g>
            {/* 右侧对称六角结晶雪花 */}
            <g transform="translate(1262 216)" stroke="var(--promo-art-primary)" strokeWidth="1.25" strokeLinecap="round" fill="none">
              <line x1="0" y1="-84" x2="0" y2="84" />
              <line x1="-73" y1="-42" x2="73" y2="42" />
              <line x1="-73" y1="42" x2="73" y2="-42" />
              <polyline points="-16,-56 0,-42 16,-56" />
              <polyline points="-16,56 0,42 16,56" />
              <polyline points="-54,-16 -36,-21 -41,-39" />
              <polyline points="54,16 36,21 41,39" />
              <polyline points="-54,16 -36,21 -41,39" />
              <polyline points="54,-16 36,-21 41,-39" />
              <polygon points="0,-22 19,-11 19,11 0,22 -19,11 -19,-11" fill="var(--promo-art-fill)" />
              <circle cx="0" cy="0" r="4.5" fill="var(--promo-art-secondary)" stroke="none" />
            </g>
            {/* 小型副雪花与松枝星芒、暖冬浆果微点 */}
            <g stroke="var(--promo-art-primary)" strokeWidth="1" opacity="0.72">
              <line x1="320" y1="354" x2="320" y2="394" />
              <line x1="303" y1="364" x2="337" y2="384" />
              <line x1="303" y1="384" x2="337" y2="364" />
              <line x1="1126" y1="92" x2="1126" y2="128" />
              <line x1="1110" y1="101" x2="1142" y2="119" />
              <line x1="1110" y1="119" x2="1142" y2="101" />
            </g>
            <circle cx="288" cy="108" r="3.5" fill="var(--promo-art-secondary)" />
            <circle cx="1142" cy="368" r="3.5" fill="var(--promo-art-secondary)" />
            <circle cx="122" cy="382" r="3" fill="var(--promo-art-primary)" />
            <circle cx="1328" cy="96" r="3" fill="var(--promo-art-primary)" />
          </>
        );

      /* 9. 品牌周年庆典：同心纪年星环与精密刻度勋章 */
      case "anniversary":
        return (
          <>
            {/* 左侧同心纪年星环勋章 */}
            <g transform="translate(174 236)" fill="none">
              <circle r="136" stroke="var(--promo-art-primary)" strokeWidth="1" />
              <circle r="110" stroke="var(--promo-art-secondary)" strokeWidth="1.2" strokeDasharray="2 8" />
              <circle r="76" stroke="var(--promo-art-primary)" strokeWidth="1" strokeOpacity="0.7" />
              <circle r="40" fill="var(--promo-art-fill)" stroke="var(--promo-art-secondary)" strokeWidth="1" />
              <line x1="0" y1="-152" x2="0" y2="-124" stroke="var(--promo-art-secondary)" strokeWidth="1.4" />
              <line x1="0" y1="124" x2="0" y2="152" stroke="var(--promo-art-secondary)" strokeWidth="1.4" />
              <line x1="-152" y1="0" x2="-124" y2="0" stroke="var(--promo-art-secondary)" strokeWidth="1.4" />
              <line x1="124" y1="0" x2="152" y2="0" stroke="var(--promo-art-secondary)" strokeWidth="1.4" />
            </g>
            {/* 右侧同心纪年星环勋章 */}
            <g transform="translate(1266 236)" fill="none">
              <circle r="136" stroke="var(--promo-art-primary)" strokeWidth="1" />
              <circle r="110" stroke="var(--promo-art-secondary)" strokeWidth="1.2" strokeDasharray="2 8" />
              <circle r="76" stroke="var(--promo-art-primary)" strokeWidth="1" strokeOpacity="0.7" />
              <circle r="40" fill="var(--promo-art-fill)" stroke="var(--promo-art-secondary)" strokeWidth="1" />
              <line x1="0" y1="-152" x2="0" y2="-124" stroke="var(--promo-art-secondary)" strokeWidth="1.4" />
              <line x1="0" y1="124" x2="0" y2="152" stroke="var(--promo-art-secondary)" strokeWidth="1.4" />
              <line x1="-152" y1="0" x2="-124" y2="0" stroke="var(--promo-art-secondary)" strokeWidth="1.4" />
              <line x1="124" y1="0" x2="152" y2="0" stroke="var(--promo-art-secondary)" strokeWidth="1.4" />
            </g>
            <path d="M 332 104 L 336 114 L 346 118 L 336 122 L 332 132 L 328 122 L 318 118 L 328 114 Z" fill="var(--promo-art-secondary)" />
            <path d="M 1108 104 L 1112 114 L 1122 118 L 1112 122 L 1108 132 L 1104 122 L 1094 118 L 1104 114 Z" fill="var(--promo-art-secondary)" />
          </>
        );

      /* 10. 限时尊享专场：日食轨道双环与舞台聚光束 */
      case "special":
      default:
        return (
          <>
            {/* 舞台顶部聚光束 */}
            <g stroke="var(--promo-art-primary)" strokeWidth="1" opacity="0.62">
              <line x1="720" y1="-20" x2="220" y2="520" />
              <line x1="720" y1="-20" x2="1220" y2="520" />
              <line x1="720" y1="-20" x2="40" y2="390" stroke="var(--promo-art-secondary)" strokeOpacity="0.6" />
              <line x1="720" y1="-20" x2="1400" y2="390" stroke="var(--promo-art-secondary)" strokeOpacity="0.6" />
            </g>
            {/* 倾斜日食轨道双椭圆环 */}
            <ellipse
              cx="720"
              cy="248"
              rx="620"
              ry="152"
              fill="none"
              stroke="var(--promo-art-primary)"
              strokeWidth="1.15"
              transform="rotate(-8 720 248)"
            />
            <ellipse
              cx="720"
              cy="248"
              rx="540"
              ry="124"
              fill="none"
              stroke="var(--promo-art-secondary)"
              strokeWidth="1.1"
              strokeDasharray="4 8"
              transform="rotate(7 720 248)"
            />
            {/* 轨道珍珠金星点 */}
            <circle cx="152" cy="316" r="5" fill="var(--promo-art-secondary)" />
            <circle cx="152" cy="316" r="14" fill="none" stroke="var(--promo-art-secondary)" strokeWidth="1" />
            <circle cx="1286" cy="180" r="5" fill="var(--promo-art-secondary)" />
            <circle cx="1286" cy="180" r="14" fill="none" stroke="var(--promo-art-secondary)" strokeWidth="1" />
          </>
        );
    }
  };

  return (
    <div className="promo-artwork-layer" aria-hidden="true">
      <svg
        className="promo-artwork-svg"
        viewBox="0 0 1440 520"
        preserveAspectRatio="xMidYMid slice"
        focusable="false"
      >
        {renderArt()}
      </svg>
      <div className="promo-artwork-scrim" />
    </div>
  );
}

/**
 * 1:1 对齐真实活动页结构的专属骨架屏：
 * 开放式节日 Hero 骨架 + 连体 3 列活动套餐矩阵骨架 + 开放式双栏规则骨架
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
      {/* 顶部开放式节日 Hero 骨架 */}
      <div className="promo-editorial-hero">
        <PromoFestivalArtwork theme={theme} />
        <div className="promo-hero-container">
          <div className="promo-editorial-inner promo-skeleton-hero-inner" aria-hidden="true">
            {/* 状态胶囊 + 节气标签 */}
            <div className="promo-editorial-badges">
              <Skeleton width={82} height={26} radius={6} />
              <Skeleton width={136} height={26} radius={6} />
            </div>

            {/* 主标题 */}
            <Skeleton width="min(460px, 82%)" height={46} radius={10} />

            {/* 两行副标题 */}
            <div className="promo-skeleton-subtitle-stack">
              <Skeleton width="min(560px, 92%)" height={18} radius={6} />
              <Skeleton width="min(410px, 72%)" height={18} radius={6} />
            </div>

            {/* 开放式 4 栏倒计时骨架条 */}
            <div className="promo-countdown-band">
              <Skeleton width={108} height={13} radius={5} />
              <div className="promo-countdown-strip">
                {[0, 1, 2, 3].map((idx) => (
                  <div key={idx} className="promo-cd-unit promo-skeleton-countdown-unit">
                    <Skeleton width={48} height={38} radius={8} />
                    <Skeleton width={20} height={12} radius={4} />
                  </div>
                ))}
              </div>
            </div>

            {/* 双 CTA 按钮骨架 */}
            <div className="promo-editorial-actions">
              <Skeleton width={196} height={46} radius={10} />
              <Skeleton width={154} height={46} radius={10} />
            </div>

            {/* 底部信任提示条骨架 */}
            <div className="promo-editorial-trust">
              <Skeleton width={108} height={13} radius={5} />
              <Skeleton width={116} height={13} radius={5} />
              <Skeleton width={128} height={13} radius={5} />
            </div>
          </div>
        </div>
      </div>

      {/* 下方连体 3 列活动套餐矩阵 + 双栏规则骨架 */}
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
                    <Skeleton width={118} height={38} radius={8} />
                    <Skeleton width={32} height={14} radius={4} />
                  </div>
                  <Skeleton width={112} height={13} radius={5} />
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

        {/* 开放式双栏适用权益与活动规则骨架 */}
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

  useEffect(() => {
    setEffectiveAppOrigin(resolveSafeAppOrigin(appOrigin));
  }, [appOrigin]);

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

  const isActive = Boolean(promo?.active && promo.status === "active");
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
    : promo?.status === "active"
      ? "ok"
      : promo?.status === "upcoming"
        ? "brand"
        : "neutral";

  const buildCheckoutHref = (tier: string) => {
    const next = encodeURIComponent(
      `/?promo=${preset.slug}&plan=${tier}&period=${period}&currency=${currency}`,
    );
    return `${normalizedOrigin}/register?next=${next}`;
  };

  if (loading) {
    return <PromoPageSkeleton theme={preset.theme} />;
  }

  return (
    <section className={`promo-editorial-stage promo-theme-${theme}`}>
      {/* 全幅开放式节日氛围舞台 */}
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
                  <div className="promo-countdown-band" aria-live="polite">
                    <span className="promo-countdown-label">距本次活动结束</span>
                    <div className="promo-countdown-strip">
                      <div className="promo-cd-unit">
                        <strong className="promo-cd-value lk-tabular">{countdown.days}</strong>
                        <span className="promo-cd-caption">天</span>
                      </div>
                      <div className="promo-cd-unit">
                        <strong className="promo-cd-value lk-tabular">{countdown.hours}</strong>
                        <span className="promo-cd-caption">时</span>
                      </div>
                      <div className="promo-cd-unit">
                        <strong className="promo-cd-value lk-tabular">{countdown.minutes}</strong>
                        <span className="promo-cd-caption">分</span>
                      </div>
                      <div className="promo-cd-unit">
                        <strong className="promo-cd-value lk-tabular">{countdown.seconds}</strong>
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
                    href={`${normalizedOrigin}/login?next=${encodeURIComponent(`/?promo=${preset.slug}`)}`}
                    className="lk-btn lk-btn-lg promo-cta-btn-primary"
                  >
                    <span className="lk-btn-label">{preset.ctaLabel}</span>
                  </a>
                  <a
                    href="/pricing"
                    className="lk-btn lk-btn-lg promo-cta-btn-secondary"
                  >
                    <span className="lk-btn-label">对比完整套餐配额</span>
                  </a>
                </div>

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
                    className="lk-btn lk-btn-lg promo-cta-btn-primary"
                    onClick={() => setReloadSeq((n) => n + 1)}
                  >
                    <span className="lk-btn-label">重试</span>
                  </button>
                  <a
                    href="/pricing"
                    className="lk-btn lk-btn-lg promo-cta-btn-secondary"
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
                    : promo?.status === "ended"
                      ? "本次限时活动已结束，感谢您的关注。您仍可随时以标准透明定价订阅或升级工作空间。"
                      : "当前活动暂未开启。如您有订阅或扩容计划，欢迎直接查看标准定价方案。"}
                </p>
                <div className="promo-editorial-actions">
                  <a
                    href="/pricing"
                    className="lk-btn lk-btn-lg promo-cta-btn-primary"
                  >
                    <span className="lk-btn-label">查看标准定价</span>
                  </a>
                  <a
                    href="/"
                    className="lk-btn lk-btn-lg promo-cta-btn-secondary"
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
                const savedPct =
                  basePrice > 0 && promoPrice < basePrice
                    ? Math.round(((basePrice - promoPrice) / basePrice) * 100)
                    : 0;
                const limits = plan.limits ?? {};
                const quotaLines = [
                  formatCountLimit(limits.creations, " 条 / 月创建额度", "不限月创建额度"),
                  formatBytesLimit(limits.bytes_stored),
                  formatCountLimit(limits.domains, " 个自定义域名", "不限自定义域名"),
                  formatCountLimit(limits.seats, " 个团队成员席位", "不限团队成员席位"),
                ].filter((x): x is string => Boolean(x));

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
                      {basePrice > 0 && promoPrice < basePrice ? (
                        <div className="promo-tier-price-old lk-tabular">
                          标准{period === "year" ? "年付" : "月付"} {formatMoney(basePrice, currency)}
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
                      <span className="lk-btn-label">前往控制台选购</span>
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
