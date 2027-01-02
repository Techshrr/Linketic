export type BioThemeId =
  | "minimal_light"
  | "carbon_dark"
  | "emerald_glow"
  | "glass_frost"
  | "editorial_serif"
  | "bento_grid"
  | "neo_brutal"
  | "sunset_mesh"
  | "paper_note"
  | "gallery_frame"
  | "business_card"
  | "podcast_show"
  | "product_catalog"
  | "photo_book"
  | "reading_list"
  | "event_schedule"
  | "resume_sheet"
  | "music_album"
  | "works_index"
  | "club_notice"
  | "travel_journal";

export type BioThemeGroupId = "classic" | "featured" | "scene";
export type BioLayoutId = "list" | "grid_2col" | "bento";

export interface BioThemePalette {
  bg: string;
  surface: string;
  surfaceAlt: string;
  ink: string;
  muted: string;
  accent: string;
  border: string;
}

export interface BioThemeDefinition {
  id: BioThemeId;
  code: string;
  label: string;
  group: BioThemeGroupId;
  free: boolean;
  recommendedLayout: BioLayoutId;
  description: string;
  isDark: boolean;
  fontKind: "sans" | "serif";
  eyebrow: string;
  palette: BioThemePalette;
}

export const BIO_THEME_GROUPS: ReadonlyArray<{
  id: BioThemeGroupId;
  label: string;
  subtitle: string;
}> = [
  { id: "classic", label: "基础经典", subtitle: "免费开放，稳定轻量" },
  { id: "featured", label: "精选风格", subtitle: "视觉风格与网格质感增强（Lite+）" },
  { id: "scene", label: "场景专题", subtitle: "13 套独立排版结构（Lite+）" },
];

export const BIO_THEME_REGISTRY: ReadonlyArray<BioThemeDefinition> = [
  // 基础经典（2 套）
  {
    id: "minimal_light",
    code: "T01",
    label: "简明白",
    group: "classic",
    free: true,
    recommendedLayout: "list",
    description: "中性浅色画布与锐利单层卡片",
    isDark: false,
    fontKind: "sans",
    eyebrow: "基础经典",
    palette: { bg: "#f4f5f7", surface: "#ffffff", surfaceAlt: "#f9fafb", ink: "#111827", muted: "#6b7280", accent: "#2563eb", border: "#e5e7eb" },
  },
  {
    id: "carbon_dark",
    code: "T02",
    label: "深色碳黑",
    group: "classic",
    free: true,
    recommendedLayout: "list",
    description: "低噪深色画布与高对比卡片层",
    isDark: true,
    fontKind: "sans",
    eyebrow: "基础经典",
    palette: { bg: "#08090a", surface: "#111318", surfaceAlt: "#171a21", ink: "#f3f4f6", muted: "#9ca3af", accent: "#3b82f6", border: "rgba(255,255,255,0.12)" },
  },

  // 精选风格（6 套）
  {
    id: "emerald_glow",
    code: "T03",
    label: "翡翠微光",
    group: "featured",
    free: false,
    recommendedLayout: "list",
    description: "深绿底、柔和光晕、细边界与光环头像",
    isDark: true,
    fontKind: "sans",
    eyebrow: "精选主页",
    palette: { bg: "#06110e", surface: "#0d1f19", surfaceAlt: "#112921", ink: "#ecfdf5", muted: "#86b6a5", accent: "#10b981", border: "rgba(52,211,153,0.28)" },
  },
  {
    id: "glass_frost",
    code: "T04",
    label: "磨砂玻璃",
    group: "featured",
    free: false,
    recommendedLayout: "list",
    description: "分层半透明面板，无滤镜环境实色回退",
    isDark: false,
    fontKind: "sans",
    eyebrow: "磨砂视图",
    palette: { bg: "#dfe9f5", surface: "#f8fbff", surfaceAlt: "#eef4fb", ink: "#0f172a", muted: "#475569", accent: "#1d4ed8", border: "rgba(15,23,42,0.14)" },
  },
  {
    id: "editorial_serif",
    code: "T05",
    label: "杂志衬线",
    group: "featured",
    free: false,
    recommendedLayout: "list",
    description: "系统中文衬线刊头、双线分隔与目录行",
    isDark: false,
    fontKind: "serif",
    eyebrow: "刊头 · 专刊",
    palette: { bg: "#f9f7f2", surface: "#fdfcf9", surfaceAlt: "#f1ede4", ink: "#1c1917", muted: "#57534e", accent: "#7c2d12", border: "#d6d3c9" },
  },
  {
    id: "bento_grid",
    code: "T06",
    label: "便当网格",
    group: "featured",
    free: false,
    recommendedLayout: "bento",
    description: "跨列模块网格、奇数块自动填平无空洞",
    isDark: false,
    fontKind: "sans",
    eyebrow: "模块主页",
    palette: { bg: "#eef0f4", surface: "#ffffff", surfaceAlt: "#e6eaf2", ink: "#0f172a", muted: "#475569", accent: "#2563eb", border: "#dde2ea" },
  },
  {
    id: "neo_brutal",
    code: "T07",
    label: "新粗野主义",
    group: "featured",
    free: false,
    recommendedLayout: "list",
    description: "硬边框、偏移阴影与零抖动按压反馈",
    isDark: false,
    fontKind: "sans",
    eyebrow: "硬边档案",
    palette: { bg: "#fff8db", surface: "#ffffff", surfaceAlt: "#fde047", ink: "#111111", muted: "#3f3f46", accent: "#1d4ed8", border: "#111111" },
  },
  {
    id: "sunset_mesh",
    code: "T08",
    label: "落日渐变",
    group: "featured",
    free: false,
    recommendedLayout: "list",
    description: "静态暖色网格背景、高对比前景与纯色回退",
    isDark: false,
    fontKind: "sans",
    eyebrow: "暖阳映色",
    palette: { bg: "#fff3ea", surface: "#fffbf7", surfaceAlt: "#fde8d8", ink: "#2b140d", muted: "#6b3e2e", accent: "#c2410c", border: "rgba(154,52,18,0.22)" },
  },

  // 场景专题（13 套）
  {
    id: "paper_note",
    code: "T09",
    label: "纸笺",
    group: "scene",
    free: false,
    recommendedLayout: "list",
    description: "信笺横线留白边框、右上签标头部",
    isDark: false,
    fontKind: "serif",
    eyebrow: "信笺 · 精选",
    palette: { bg: "#f4efe4", surface: "#fcfaf2", surfaceAlt: "#f3ecda", ink: "#292524", muted: "#61594f", accent: "#9a3412", border: "#8b7355" },
  },
  {
    id: "gallery_frame",
    code: "T10",
    label: "画廊",
    group: "scene",
    free: false,
    recommendedLayout: "grid_2col",
    description: "宽幅展示框、双列展品画幅与居中题注",
    isDark: false,
    fontKind: "sans",
    eyebrow: "EXHIBITION · 展厅",
    palette: { bg: "#f2f2f0", surface: "#ffffff", surfaceAlt: "#f7f7f5", ink: "#171717", muted: "#525252", accent: "#171717", border: "#d4d4d0" },
  },
  {
    id: "business_card",
    code: "T11",
    label: "名片",
    group: "scene",
    free: false,
    recommendedLayout: "grid_2col",
    description: "横向双栏身份头图与紧凑联系方式条带",
    isDark: false,
    fontKind: "sans",
    eyebrow: "数字名片",
    palette: { bg: "#e8edf3", surface: "#ffffff", surfaceAlt: "#f1f5f9", ink: "#0f172a", muted: "#475569", accent: "#1e3a8a", border: "#cbd5e1" },
  },
  {
    id: "podcast_show",
    code: "T12",
    label: "播客",
    group: "scene",
    free: false,
    recommendedLayout: "list",
    description: "节目封面徽章头图与分集条纹播放清单",
    isDark: true,
    fontKind: "sans",
    eyebrow: "播客节目单",
    palette: { bg: "#12131a", surface: "#1b1d28", surfaceAlt: "#222534", ink: "#f4f4f8", muted: "#a5a9c0", accent: "#a855f7", border: "rgba(255,255,255,0.12)" },
  },
  {
    id: "product_catalog",
    code: "T13",
    label: "产品目录",
    group: "scene",
    free: false,
    recommendedLayout: "grid_2col",
    description: "双列陈列卡片墙与规格标签留白位",
    isDark: false,
    fontKind: "sans",
    eyebrow: "商品与清单目录",
    palette: { bg: "#f6f6f4", surface: "#ffffff", surfaceAlt: "#efefeb", ink: "#1c1917", muted: "#57534e", accent: "#0f766e", border: "#e2e2dc" },
  },
  {
    id: "photo_book",
    code: "T14",
    label: "摄影集",
    group: "scene",
    free: false,
    recommendedLayout: "grid_2col",
    description: "画册宽边距、胶片边框留白与极简排版",
    isDark: false,
    fontKind: "serif",
    eyebrow: "摄影画册",
    palette: { bg: "#ebeae6", surface: "#f9f8f5", surfaceAlt: "#f1efe9", ink: "#1f1f1d", muted: "#5c5b56", accent: "#2f2f2b", border: "#d2d0c8" },
  },
  {
    id: "reading_list",
    code: "T15",
    label: "阅读清单",
    group: "scene",
    free: false,
    recommendedLayout: "list",
    description: "左对齐书签线、书单编号行与紧凑摘要",
    isDark: false,
    fontKind: "serif",
    eyebrow: "阅读书单",
    palette: { bg: "#f7f5f0", surface: "#ffffff", surfaceAlt: "#f1ede6", ink: "#1e2923", muted: "#516158", accent: "#2d4c3b", border: "#d8ddd6" },
  },
  {
    id: "event_schedule",
    code: "T16",
    label: "日程",
    group: "scene",
    free: false,
    recommendedLayout: "list",
    description: "竖线节点时间轴与清晰徽标对齐",
    isDark: false,
    fontKind: "sans",
    eyebrow: "活动日程",
    palette: { bg: "#f4f6fb", surface: "#ffffff", surfaceAlt: "#ebf0fa", ink: "#0f172a", muted: "#475569", accent: "#364fc7", border: "#d6deec" },
  },
  {
    id: "resume_sheet",
    code: "T17",
    label: "个人简历",
    group: "scene",
    free: false,
    recommendedLayout: "list",
    description: "A4 文档双栏摘要头与分节下划线",
    isDark: false,
    fontKind: "sans",
    eyebrow: "个人履历 · RESUME",
    palette: { bg: "#e5e7eb", surface: "#ffffff", surfaceAlt: "#f3f4f6", ink: "#111827", muted: "#4b5563", accent: "#1f2937", border: "#d1d5db" },
  },
  {
    id: "music_album",
    code: "T18",
    label: "音乐专辑",
    group: "scene",
    free: false,
    recommendedLayout: "list",
    description: "黑胶封面主视觉、曲目分隔行与袖套注脚",
    isDark: true,
    fontKind: "sans",
    eyebrow: "ALBUM · 专辑页",
    palette: { bg: "#141118", surface: "#1d1824", surfaceAlt: "#262030", ink: "#f7f3fa", muted: "#b4a8c4", accent: "#f59e0b", border: "rgba(255,255,255,0.14)" },
  },
  {
    id: "works_index",
    code: "T19",
    label: "作品索引",
    group: "scene",
    free: false,
    recommendedLayout: "list",
    description: "档案索引表头、等宽序号对齐与高密度列表",
    isDark: false,
    fontKind: "sans",
    eyebrow: "INDEX · 作品档案",
    palette: { bg: "#f4f5f6", surface: "#ffffff", surfaceAlt: "#ebedf0", ink: "#111315", muted: "#50565f", accent: "#111315", border: "#cfd4da" },
  },
  {
    id: "club_notice",
    code: "T20",
    label: "社团公告",
    group: "scene",
    free: false,
    recommendedLayout: "list",
    description: "公告板条纹顶栏、置顶强调边框与分区列表",
    isDark: false,
    fontKind: "sans",
    eyebrow: "社团公告板",
    palette: { bg: "#f1f3f8", surface: "#ffffff", surfaceAlt: "#eef2ff", ink: "#172554", muted: "#475569", accent: "#1e3a8a", border: "#cbd5e1" },
  },
  {
    id: "travel_journal",
    code: "T21",
    label: "旅行手记",
    group: "scene",
    free: false,
    recommendedLayout: "list",
    description: "虚线邮戳分隔、章节段落与画幅留白框",
    isDark: false,
    fontKind: "serif",
    eyebrow: "旅行手记",
    palette: { bg: "#f6f2eb", surface: "#fffdf9", surfaceAlt: "#efe8dc", ink: "#2d261f", muted: "#6b5d4d", accent: "#8f4b2f", border: "#7c5e3f" },
  },
];

const THEME_MAP = new Map<BioThemeId, BioThemeDefinition>(
  BIO_THEME_REGISTRY.map((item) => [item.id, item]),
);

export function getBioThemeDefinition(id: string | undefined): BioThemeDefinition {
  if (id && THEME_MAP.has(id as BioThemeId)) {
    return THEME_MAP.get(id as BioThemeId)!;
  }
  return BIO_THEME_REGISTRY[0]!;
}

export function groupBioThemes(): Array<{
  id: BioThemeGroupId;
  label: string;
  subtitle: string;
  themes: BioThemeDefinition[];
}> {
  return BIO_THEME_GROUPS.map((g) => ({
    ...g,
    themes: BIO_THEME_REGISTRY.filter((t) => t.group === g.id),
  }));
}

/** 根据空间套餐 tier 判断扩展主题是否默认解锁（最终仍由后端严格鉴权） */
export function isPremiumBioThemeUnlocked(tier: string | undefined): boolean {
  const normalized = (tier ?? "").trim().toLowerCase();
  return ["lite", "pro", "team", "business", "enterprise"].includes(normalized);
}

export function deepCloneValue<T>(val: T): T {
  if (typeof structuredClone === "function") {
    return structuredClone(val);
  }
  return JSON.parse(JSON.stringify(val)) as T;
}

/**
 * 切换主题预设时深拷贝 profile / blocks / seo，保证 6 类组件及全部可选字段零丢失、零乱序。
 */
export function applyBioThemePreset<
  T extends {
    theme: { preset_id: BioThemeId; layout: BioLayoutId; [key: string]: unknown };
    blocks: unknown[];
    profile: unknown;
    seo?: unknown;
  },
>(doc: T, nextThemeId: BioThemeId, options?: { applyRecommendedLayout?: boolean }): T {
  const def = getBioThemeDefinition(nextThemeId);
  const nextDoc = deepCloneValue(doc);
  nextDoc.theme = {
    ...nextDoc.theme,
    preset_id: def.id,
    layout: options?.applyRecommendedLayout ? def.recommendedLayout : nextDoc.theme.layout,
  };
  return nextDoc;
}

function parseHex(hex: string): [number, number, number] | null {
  const raw = hex.trim().replace(/^#/, "");
  const full =
    raw.length === 3
      ? raw
          .split("")
          .map((ch) => ch + ch)
          .join("")
      : raw;
  if (!/^[0-9a-f]{6}$/i.test(full)) return null;
  return [
    parseInt(full.slice(0, 2), 16),
    parseInt(full.slice(2, 4), 16),
    parseInt(full.slice(4, 6), 16),
  ];
}

export function relativeLuminance(hex: string): number {
  const rgb = parseHex(hex);
  if (!rgb) return 0.5;
  const lin = (v: number) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
}

export function contrastRatio(fgHex: string, bgHex: string): number {
  let l1 = relativeLuminance(fgHex);
  let l2 = relativeLuminance(bgHex);
  if (l1 < l2) {
    const t = l1;
    l1 = l2;
    l2 = t;
  }
  return (l1 + 0.05) / (l2 + 0.05);
}

/** 按 WCAG 对比度为任意背景色选择高可读深/浅文字色 */
export function pickContrastTextColor(hex: string | undefined): string {
  const bg = (hex ?? "#1649c6").trim();
  const darkInk = "#0b1120";
  const lightInk = "#ffffff";
  return contrastRatio(darkInk, bg) >= contrastRatio(lightInk, bg) ? darkInk : lightInk;
}

/** 当自定义品牌色相对画布对比度不足 4.5:1 时回退到主题强调色 */
export function ensureReadableAccent(
  brandHex: string | undefined,
  surfaceHex: string,
  fallbackHex: string,
): string {
  if (!brandHex || !/^#[0-9a-f]{6}$/i.test(brandHex.trim())) {
    return fallbackHex;
  }
  return contrastRatio(brandHex.trim(), surfaceHex) >= 4.5 ? brandHex.trim() : fallbackHex;
}
