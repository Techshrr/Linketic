/**
 * 运行时公共配置读取器（由部署期 linketic-cli render-site 写入 /runtime-config.js）。
 * 严格仅包含非敏感公共地址与版本元信息，严禁存放任何密钥或令牌。
 */
export interface LinketicRuntimeConfig {
  brandName?: string;
  webOrigin?: string;
  appOrigin?: string;
  apiOrigin?: string;
  staffOrigin?: string;
  edgeOrigin?: string;
  shortHost?: string;
  fileHost?: string;
  saasTarget?: string;
  version?: string;
  stage?: string;
  deployMode?: "docker" | "native" | string;
  renderedAt?: string;
}

declare global {
  interface Window {
    __LINKETIC_CONFIG__?: Readonly<LinketicRuntimeConfig>;
  }
}

function normalizeString(val: unknown): string | undefined {
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  return trimmed ? trimmed : undefined;
}

export function getRuntimeConfig(): LinketicRuntimeConfig {
  if (typeof window === "undefined") return {};
  const raw = window.__LINKETIC_CONFIG__;
  if (!raw || typeof raw !== "object") return {};
  return {
    brandName: normalizeString(raw.brandName),
    webOrigin: normalizeString(raw.webOrigin),
    appOrigin: normalizeString(raw.appOrigin),
    apiOrigin: normalizeString(raw.apiOrigin),
    staffOrigin: normalizeString(raw.staffOrigin),
    edgeOrigin: normalizeString(raw.edgeOrigin),
    shortHost: normalizeString(raw.shortHost),
    fileHost: normalizeString(raw.fileHost),
    saasTarget: normalizeString(raw.saasTarget),
    version: normalizeString(raw.version),
    stage: normalizeString(raw.stage),
    deployMode: normalizeString(raw.deployMode),
    renderedAt: normalizeString(raw.renderedAt),
  };
}
