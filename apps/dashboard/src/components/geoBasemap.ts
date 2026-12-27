import { useEffect, useState } from "react";
import { feature } from "topojson-client";
import type { GeoGeometryObjects } from "d3-geo";
import worldAtlasRaw from "world-atlas/countries-110m.json";

/**
 * 真实 Natural Earth 110m 地理数据封装与主题同步工具。
 * - 使用 topojson-client 解析 world-atlas/countries-110m.json
 * - 完整 ISO-2 ↔ ISO-3166-1 numeric (3位字符串) 映射表，支持 Choropleth 区块着色
 * - 过滤南极洲（id "010"），优化全球视图可用空间与构图比例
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

export interface CountryProperties {
  name?: string;
}

export interface CountryFeature {
  type: "Feature";
  id?: string | number;
  properties: CountryProperties;
  geometry: GeoGeometryObjects;
}

export interface CountryFeatureCollection {
  type: "FeatureCollection";
  features: CountryFeature[];
}

/** ISO-3166-1 alpha-2 到 numeric (3位补零字符串) 完整映射表 */
export const ISO2_TO_NUMERIC: Record<string, string> = {
  AF: "004", AL: "008", AQ: "010", DZ: "012", AO: "024", AZ: "031", AR: "032",
  AU: "036", AT: "040", BS: "044", BD: "050", AM: "051", BE: "056", BT: "064",
  BO: "068", BA: "070", BW: "072", BR: "076", BZ: "084", SB: "090", BN: "096",
  BG: "100", MM: "104", BI: "108", BY: "112", KH: "116", CM: "120", CA: "124",
  CF: "140", LK: "144", TD: "148", CL: "152", CN: "156", TW: "158", CO: "170",
  CG: "178", CD: "180", CR: "188", HR: "191", CU: "192", CY: "196", CZ: "203",
  BJ: "204", DK: "208", DO: "214", EC: "218", SV: "222", GQ: "226", ET: "231",
  ER: "232", EE: "233", FK: "238", FJ: "242", FI: "246", FR: "250", TF: "260",
  DJ: "262", GA: "266", GE: "268", GM: "270", PS: "275", DE: "276", GH: "288",
  GR: "300", GL: "304", GT: "320", GN: "324", GY: "328", HT: "332", HN: "340",
  HU: "348", IS: "352", IN: "356", ID: "360", IR: "364", IQ: "368", IE: "372",
  IL: "376", IT: "380", CI: "384", JM: "388", JP: "392", KZ: "398", JO: "400",
  KE: "404", KP: "408", KR: "410", KW: "414", KG: "417", LA: "418", LB: "422",
  LS: "426", LV: "428", LR: "430", LY: "434", LT: "440", LU: "442", MG: "450",
  MW: "454", MY: "458", ML: "466", MR: "478", MX: "484", MN: "496", MD: "498",
  ME: "499", MA: "504", MZ: "508", OM: "512", NA: "516", NP: "524", NL: "528",
  NC: "540", VU: "548", NZ: "554", NI: "558", NE: "562", NG: "566", NO: "578",
  PK: "586", PA: "591", PG: "598", PY: "600", PE: "604", PH: "608", PL: "616",
  PT: "620", GW: "624", TL: "626", PR: "630", QA: "634", RO: "642", RU: "643",
  RW: "646", SA: "682", SN: "686", RS: "688", SL: "694", SK: "703", VN: "704",
  SI: "705", SO: "706", ZA: "710", ZW: "716", ES: "724", SS: "728", SD: "729",
  EH: "732", SR: "740", SZ: "748", SE: "752", CH: "756", SY: "760", TJ: "762",
  TH: "764", TG: "768", TT: "780", AE: "784", TN: "788", TR: "792", TM: "795",
  UG: "800", UA: "804", MK: "807", EG: "818", GB: "826", TZ: "834", US: "840",
  BF: "854", UY: "858", UZ: "860", VE: "862", YE: "887", ZM: "894",
  // 常见 110m 精度下以点位辅助显示的高频地区编码
  HK: "344", MO: "446", SG: "702",
};

/** ISO-3166-1 numeric 到 alpha-2 反向映射表 */
export const NUMERIC_TO_ISO2: Record<string, string> = Object.fromEntries(
  Object.entries(ISO2_TO_NUMERIC).map(([alpha2, numeric]) => [numeric, alpha2]),
);

/** 归一化国家 numeric id（确保 3 位补零字符串） */
export function normalizeNumericId(raw: string | number | undefined): string {
  if (raw === undefined || raw === null) return "";
  return String(raw).padStart(3, "0");
}

/** 根据 ISO-2 代码读取 numeric id */
export function iso2ToNumeric(code: string | undefined): string {
  if (!code) return "";
  return ISO2_TO_NUMERIC[code.trim().toUpperCase()] ?? "";
}

/** 常见 ISO-2 国家/地区中文名兜底（接口未返回 name_zh 时使用） */
export const ISO2_ZH_FALLBACK: Record<string, string> = {
  CN: "中国",
  HK: "中国香港",
  MO: "中国澳门",
  TW: "中国台湾",
  US: "美国",
  JP: "日本",
  KR: "韩国",
  SG: "新加坡",
  GB: "英国",
  DE: "德国",
  FR: "法国",
  CA: "加拿大",
  AU: "澳大利亚",
  NL: "荷兰",
  IN: "印度",
  BR: "巴西",
  RU: "俄罗斯",
  VN: "越南",
  TH: "泰国",
  MY: "马来西亚",
  ID: "印度尼西亚",
  PH: "菲律宾",
};

let cachedWorldCollection: CountryFeatureCollection | null = null;
let cachedChinaCollection: CountryFeatureCollection | null = null;

function parseWorldAtlas(): CountryFeatureCollection {
  if (cachedWorldCollection) return cachedWorldCollection;
  const topology = worldAtlasRaw as unknown as Parameters<typeof feature>[0] & {
    objects: { countries: Parameters<typeof feature>[1] };
  };
  const all = feature(topology, topology.objects.countries) as unknown as CountryFeatureCollection;
  // 过滤南极洲（id "010"），让全球主要居住大陆占据更均衡的画布面积
  const features = all.features.filter((f) => normalizeNumericId(f.id) !== "010");
  cachedWorldCollection = { type: "FeatureCollection", features };
  return cachedWorldCollection;
}

/** 获取过滤南极洲后的真实 Natural Earth 110m 全球国家矢量集合 */
export function getWorldCountriesCollection(): CountryFeatureCollection {
  return parseWorldAtlas();
}

/** 获取中国矢量轮廓集合（含 id "156" 与 id "158" 完整地理轮廓） */
export function getChinaOutlineCollection(): CountryFeatureCollection {
  if (cachedChinaCollection) return cachedChinaCollection;
  const world = parseWorldAtlas();
  const features = world.features.filter((f) => {
    const id = normalizeNumericId(f.id);
    return id === "156" || id === "158";
  });
  cachedChinaCollection = { type: "FeatureCollection", features };
  return cachedChinaCollection;
}

/** 34 个中国省级行政区中心坐标（用于中国省级视图圆点定位） */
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
