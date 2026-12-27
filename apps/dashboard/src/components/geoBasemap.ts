import { useEffect, useState } from "react";

/**
 * 轻量级简化地理陆地掩膜与坐标数据集（零外部 GeoJSON 大包，无政治边界描边争议）。
 * 用于在 Canvas 3D 地球仪与 SVG 热力分布图中生成清晰、克制的点阵大陆底图。
 */

export type GeoThemeMode = "light" | "dark";

export function readGeoTheme(): GeoThemeMode {
  if (typeof document === "undefined") return "light";
  return document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
}

/** 订阅控制台明暗主题变化（与 @linketic/ui ThemeToggle 同步） */
export function useGeoTheme(): GeoThemeMode {
  const [theme, setTheme] = useState<GeoThemeMode>(readGeoTheme);

  useEffect(() => {
    if (typeof document === "undefined" || typeof window === "undefined") return;
    const sync = () => setTheme(readGeoTheme());
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    window.addEventListener("lk-theme-change", sync);
    return () => {
      observer.disconnect();
      window.removeEventListener("lk-theme-change", sync);
    };
  }, []);

  return theme;
}

export interface GeoPoint {
  lat: number;
  lng: number;
}

type Ring = Array<[number, number]>; // [lng, lat]

/** 简化大陆/主要岛屿多边形（仅用于渲染均匀低密度背景点阵，不绘制政治国界线） */
const LAND_POLYGONS: Ring[] = [
  // 北美洲
  [
    [-168, 66], [-162, 70], [-140, 70], [-125, 69], [-110, 68], [-94, 68],
    [-82, 62], [-66, 60], [-56, 52], [-64, 45], [-70, 42], [-76, 35],
    [-81, 25], [-84, 30], [-94, 29], [-97, 22], [-90, 21], [-83, 10],
    [-78, 8], [-82, 8], [-87, 13], [-95, 16], [-105, 20], [-112, 28],
    [-117, 32], [-123, 38], [-125, 49], [-132, 55], [-142, 60], [-152, 60],
    [-162, 55], [-166, 60],
  ],
  // 格陵兰
  [
    [-54, 60], [-44, 60], [-22, 70], [-18, 81], [-40, 83], [-68, 78], [-58, 68],
  ],
  // 南美洲
  [
    [-78, 9], [-72, 11], [-61, 10], [-50, 1], [-35, -6], [-38, -14],
    [-42, -23], [-52, -33], [-65, -42], [-68, -55], [-74, -52], [-72, -38],
    [-71, -18], [-81, -5], [-79, 2],
  ],
  // 欧亚大陆主体
  [
    [-9, 37], [-9, 43], [-2, 43], [-4, 48], [2, 51], [8, 54], [10, 58],
    [5, 62], [14, 68], [28, 71], [44, 68], [60, 70], [82, 72], [108, 74],
    [138, 72], [168, 67], [178, 66], [162, 58], [156, 51], [142, 54],
    [140, 46], [134, 42], [128, 35], [122, 40], [118, 38], [122, 31],
    [120, 24], [114, 22], [108, 21], [109, 12], [104, 10], [101, 13],
    [102, 2], [99, 8], [96, 16], [90, 22], [84, 19], [80, 13], [77, 8],
    [72, 20], [66, 25], [56, 26], [59, 22], [52, 15], [44, 12], [39, 21],
    [34, 31], [36, 36], [26, 37], [24, 41], [16, 40], [12, 44], [5, 43],
    [0, 39], [-5, 36],
  ],
  // 英国与爱尔兰
  [
    [-6, 50], [2, 51], [1, 55], [-4, 58], [-6, 55],
  ],
  // 斯堪的纳维亚南部微补
  [
    [12, 56], [20, 60], [24, 65], [16, 63], [11, 59],
  ],
  // 非洲
  [
    [-17, 15], [-16, 26], [-8, 35], [4, 36], [12, 37], [14, 32],
    [25, 32], [33, 31], [39, 21], [44, 11], [51, 11], [44, 2],
    [40, -10], [35, -24], [28, -33], [18, -34], [14, -22], [12, -8],
    [8, 4], [-2, 5], [-10, 5], [-16, 11],
  ],
  // 马达加斯加
  [
    [44, -25], [49, -13], [50, -18], [46, -25],
  ],
  // 阿拉伯微精修（已含于欧亚）+ 日本列岛
  [
    [130, 31], [134, 33], [140, 35], [142, 41], [145, 44], [140, 43],
    [136, 37], [131, 34],
  ],
  // 台湾岛
  [
    [120.2, 22], [121.6, 22.3], [121.9, 25.1], [120.6, 24.8],
  ],
  // 海南岛
  [
    [108.7, 18.4], [110.9, 18.5], [110.8, 20.0], [109.1, 19.8],
  ],
  // 菲律宾群岛
  [
    [120, 14], [123, 18], [126, 10], [124, 6], [122, 12],
  ],
  // 印度尼西亚（苏门答腊、爪哇、加里曼丹）
  [
    [95, 5], [105, -6], [103, -6], [96, 2],
  ],
  [
    [106, -6], [115, -8], [114, -9], [106, -7],
  ],
  [
    [109, 1], [117, 6], [119, -2], [112, -3],
  ],
  // 澳大利亚
  [
    [114, -22], [122, -16], [136, -12], [142, -11], [146, -18],
    [153, -27], [150, -37], [138, -36], [124, -34], [115, -34], [113, -26],
  ],
  // 新西兰
  [
    [167, -46], [174, -36], [178, -38], [171, -44],
  ],
];

/** 射线法判断点是否在多边形内 */
function pointInRing(lng: number, lat: number, ring: Ring): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]!;
    const [xj, yj] = ring[j]!;
    const intersect =
      yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi + 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

export function isLandCoordinate(lat: number, lng: number): boolean {
  for (let i = 0; i < LAND_POLYGONS.length; i++) {
    if (pointInRing(lng, lat, LAND_POLYGONS[i]!)) return true;
  }
  return false;
}

let cachedGlobeDots: GeoPoint[] | null = null;
/** 预计算 3D 地球仪陆地点阵（约 1200–1600 点，兼顾 60fps 与地理辨识度） */
export function getGlobeLandDots(): GeoPoint[] {
  if (cachedGlobeDots) return cachedGlobeDots;
  const dots: GeoPoint[] = [];
  const stepLat = 3.6;
  for (let lat = -58; lat <= 78; lat += stepLat) {
    const cosLat = Math.max(0.28, Math.cos((lat * Math.PI) / 180));
    const stepLng = stepLat / cosLat;
    for (let lng = -180; lng < 180; lng += stepLng) {
      if (isLandCoordinate(lat, lng)) {
        dots.push({ lat, lng });
      }
    }
  }
  cachedGlobeDots = dots;
  return dots;
}

let cachedFlatWorldDots: GeoPoint[] | null = null;
/** 预计算全球平面 SVG 热力图底图点阵 */
export function getFlatWorldLandDots(): GeoPoint[] {
  if (cachedFlatWorldDots) return cachedFlatWorldDots;
  const dots: GeoPoint[] = [];
  for (let lat = -52; lat <= 74; lat += 4.2) {
    for (let lng = -168; lng <= 176; lng += 4.4) {
      if (isLandCoordinate(lat, lng)) {
        dots.push({ lat, lng });
      }
    }
  }
  cachedFlatWorldDots = dots;
  return dots;
}

/** 34 个中国省级行政区中心坐标（用于中国省级热力分布锚点） */
export interface ChinaProvinceRef {
  code: string;
  name_zh: string;
  lat: number;
  lng: number;
}

export const CHINA_PROVINCES: ChinaProvinceRef[] = [
  { code: "BJ", name_zh: "北京", lat: 39.9042, lng: 116.4074 },
  { code: "TJ", name_zh: "天津", lat: 39.0842, lng: 117.2009 },
  { code: "SH", name_zh: "上海", lat: 31.2304, lng: 121.4737 },
  { code: "CQ", name_zh: "重庆", lat: 29.4316, lng: 106.9123 },
  { code: "HE", name_zh: "河北", lat: 38.0428, lng: 114.5149 },
  { code: "SX", name_zh: "山西", lat: 37.8706, lng: 112.5489 },
  { code: "NM", name_zh: "内蒙古", lat: 40.8427, lng: 111.7492 },
  { code: "LN", name_zh: "辽宁", lat: 41.8057, lng: 123.4315 },
  { code: "JL", name_zh: "吉林", lat: 43.8171, lng: 125.3235 },
  { code: "HL", name_zh: "黑龙江", lat: 45.8038, lng: 126.535 },
  { code: "JS", name_zh: "江苏", lat: 32.0603, lng: 118.7969 },
  { code: "ZJ", name_zh: "浙江", lat: 30.2741, lng: 120.1551 },
  { code: "AH", name_zh: "安徽", lat: 31.8206, lng: 117.2272 },
  { code: "FJ", name_zh: "福建", lat: 26.0745, lng: 119.2965 },
  { code: "JX", name_zh: "江西", lat: 28.6829, lng: 115.8582 },
  { code: "SD", name_zh: "山东", lat: 36.6512, lng: 117.1201 },
  { code: "HA", name_zh: "河南", lat: 34.7466, lng: 113.6254 },
  { code: "HB", name_zh: "湖北", lat: 30.5928, lng: 114.3055 },
  { code: "HN", name_zh: "湖南", lat: 28.2282, lng: 112.9388 },
  { code: "GD", name_zh: "广东", lat: 23.1291, lng: 113.2644 },
  { code: "GX", name_zh: "广西", lat: 22.817, lng: 108.3665 },
  { code: "HI", name_zh: "海南", lat: 20.044, lng: 110.1999 },
  { code: "SC", name_zh: "四川", lat: 30.5728, lng: 104.0668 },
  { code: "GZ", name_zh: "贵州", lat: 26.647, lng: 106.6302 },
  { code: "YN", name_zh: "云南", lat: 25.0389, lng: 102.7183 },
  { code: "XZ", name_zh: "西藏", lat: 29.65, lng: 91.1 },
  { code: "SN", name_zh: "陕西", lat: 34.3416, lng: 108.9398 },
  { code: "GS", name_zh: "甘肃", lat: 36.0611, lng: 103.8343 },
  { code: "QH", name_zh: "青海", lat: 36.6171, lng: 101.7782 },
  { code: "NX", name_zh: "宁夏", lat: 38.4872, lng: 106.2309 },
  { code: "XJ", name_zh: "新疆", lat: 43.8256, lng: 87.6168 },
  { code: "HK", name_zh: "香港", lat: 22.3193, lng: 114.1694 },
  { code: "MO", name_zh: "澳门", lat: 22.1987, lng: 113.5439 },
  { code: "TW", name_zh: "台湾", lat: 25.033, lng: 121.5654 },
];

/** 简化中国大陆与周边岛屿轮廓点阵掩膜（仅用于背景参考矩阵，不含政治国界描边） */
const CHINA_SILHOUETTE_RING: Ring = [
  [73.5, 39.5], [79, 44.5], [87.5, 49.0], [96, 42.8], [108, 42.5],
  [118, 46.8], [122, 53.2], [134.5, 48.2], [130.5, 42.5], [123.5, 39.8],
  [121.5, 37.4], [120, 34], [122.2, 31.2], [121.5, 28], [119.5, 25],
  [116.5, 22.8], [113.5, 21.8], [108, 21.5], [102, 22.5], [98, 24.5],
  [97, 28.5], [88, 28], [79, 31.5], [75, 36.5],
];

let cachedChinaDots: GeoPoint[] | null = null;
export function getChinaBgDots(): GeoPoint[] {
  if (cachedChinaDots) return cachedChinaDots;
  const dots: GeoPoint[] = [];
  for (let lat = 18; lat <= 53.5; lat += 1.65) {
    for (let lng = 74; lng <= 135; lng += 1.95) {
      if (
        pointInRing(lng, lat, CHINA_SILHOUETTE_RING) ||
        (lat >= 18.2 && lat <= 20.1 && lng >= 108.7 && lng <= 111.0) || // 海南
        (lat >= 21.9 && lat <= 25.3 && lng >= 120.1 && lng <= 122.0)    // 台湾
      ) {
        dots.push({ lat, lng });
      }
    }
  }
  cachedChinaDots = dots;
  return dots;
}
