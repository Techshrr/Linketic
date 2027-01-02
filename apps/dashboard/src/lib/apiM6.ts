import {
  apiClient,
  ApiError,
  createIdempotencyKey,
  ensureCsrf,
} from "./api";
import type { components } from "@linketic/api-client";

export type StatsQueryInput = components["schemas"]["StatsQuery"];
export type StatsResult = components["schemas"]["Stats"];
export type StatsBucket = components["schemas"]["Bucket"];
export type ApiKeyItem = components["schemas"]["Key"];
export type IssuedKeyData = components["schemas"]["Issued"];
export type JobData = components["schemas"]["Job"];

function toApiErr(response: Response, errorBody: unknown): ApiError {
  if (errorBody && typeof errorBody === "object") {
    return new ApiError(response.status, errorBody as Partial<components["schemas"]["Problem"]>);
  }
  return new ApiError(response.status);
}

export interface AnalyticsInsightsInput {
  from: string;
  to: string;
  interval?: "hour" | "day" | "month";
  resource_id?: string;
  domain_id?: string;
  include_bots?: boolean;
  time_zone?: string;
}

export interface InsightsEdgeNode {
  code: string;
  name_zh: string;
  lat: number;
  lng: number;
}

export interface InsightsTotals {
  clicks: number;
  views: number;
  downloads: number;
  total: number;
  daily_uv_sum: number;
  bytes: number;
  status_events: number;
  bot_events: number;
  success_rate: number;
}

export interface InsightsTimeseriesPoint {
  key: string;
  clicks: number;
  views: number;
  downloads: number;
  daily_uv_sum: number;
  bytes: number;
  blocked_or_denied: number;
}

export interface InsightsCountry {
  code: string;
  name_zh: string;
  lat: number;
  lng: number;
  clicks: number;
  views: number;
  downloads: number;
  total: number;
  bytes: number;
  /** 0–100 百分数（如 60.6 表示 60.6%） */
  share: number;
  /** 后端标记是否为已知真实地理位置（false 时不绘制坐标热点） */
  location_known?: boolean;
}

export interface InsightsProvince {
  code: string;
  name_zh: string;
  lat: number;
  lng: number;
  total: number;
  /** 0–100 百分数（如 60.6 表示 60.6%） */
  share: number;
  location_known?: boolean;
}

export interface InsightsCityBucket {
  key: string;
  clicks?: number;
  views?: number;
  downloads?: number;
  daily_uv_sum?: number;
  bytes?: number;
}

export interface InsightsShareBucket {
  key: string;
  label: string;
  count: number;
  /** 0–100 百分数（如 60.6 表示 60.6%） */
  share: number;
}

/** 后端返回的占比字段已是 0–100 百分数，钳制到安全范围避免越界 */
export function clampSharePct(value: number | null | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

/** 格式化 0–100 占比百分数（例如 60.6 -> "60.6%"） */
export function formatSharePct(value: number | null | undefined, digits = 1): string {
  return `${clampSharePct(value).toFixed(digits)}%`;
}

export interface InsightsTopResource {
  resource_id: string;
  title: string;
  slug: string;
  kind: string;
  clicks: number;
  views: number;
  downloads: number;
  total: number;
  bytes: number;
}

export interface InsightsRecentEvent {
  event_id: string;
  occurred_at: string;
  resource_id: string;
  title: string;
  slug: string;
  kind: string;
  event_type: string;
  outcome: string;
  http_status: number;
  country: string;
  country_zh: string;
  region: string;
  city: string;
  device: string;
  browser: string;
  is_bot: boolean;
}

export interface AnalyticsInsightsResult {
  as_of: string;
  edge_node: InsightsEdgeNode;
  totals: InsightsTotals;
  timeseries: InsightsTimeseriesPoint[];
  countries: InsightsCountry[];
  cn_provinces: InsightsProvince[];
  cities: InsightsCityBucket[];
  outcomes: InsightsShareBucket[];
  devices: InsightsShareBucket[];
  oses: InsightsShareBucket[];
  browsers: InsightsShareBucket[];
  referers: InsightsShareBucket[];
  utm_sources: InsightsShareBucket[];
  top_resources: InsightsTopResource[];
  recent_events: InsightsRecentEvent[];
}

function asNum(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function asStr(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

function asArr<T>(v: unknown): T[] {
  return Array.isArray(v) ? (v as T[]) : [];
}

export async function queryAnalyticsInsights(
  wid: string,
  input: AnalyticsInsightsInput,
  signal?: AbortSignal,
): Promise<AnalyticsInsightsResult> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/workspaces/{wid}/analytics/insights", {
    params: {
      path: { wid },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
    body: input,
    signal,
  });
  if (error || !data) throw toApiErr(response, error);

  const raw = data as Record<string, unknown>;
  const edgeRaw = (raw.edge_node ?? {}) as Record<string, unknown>;
  const totalsRaw = (raw.totals ?? {}) as Record<string, unknown>;

  return {
    as_of: asStr(raw.as_of),
    edge_node: {
      code: asStr(edgeRaw.code, "HKG"),
      name_zh: asStr(edgeRaw.name_zh, "边缘分发节点"),
      lat: asNum(edgeRaw.lat, 22.3193),
      lng: asNum(edgeRaw.lng, 114.1694),
    },
    totals: {
      clicks: asNum(totalsRaw.clicks),
      views: asNum(totalsRaw.views),
      downloads: asNum(totalsRaw.downloads),
      total: asNum(totalsRaw.total),
      daily_uv_sum: asNum(totalsRaw.daily_uv_sum),
      bytes: asNum(totalsRaw.bytes),
      status_events: asNum(totalsRaw.status_events),
      bot_events: asNum(totalsRaw.bot_events),
      success_rate: asNum(totalsRaw.success_rate, 100),
    },
    timeseries: asArr<InsightsTimeseriesPoint>(raw.timeseries),
    countries: asArr<InsightsCountry>(raw.countries).map((c) => ({
      ...c,
      share: clampSharePct(c.share),
    })),
    cn_provinces: asArr<InsightsProvince>(raw.cn_provinces).map((p) => ({
      ...p,
      share: clampSharePct(p.share),
    })),
    cities: asArr<InsightsCityBucket>(raw.cities),
    outcomes: asArr<InsightsShareBucket>(raw.outcomes).map((o) => ({
      ...o,
      share: clampSharePct(o.share),
    })),
    devices: asArr<InsightsShareBucket>(raw.devices).map((d) => ({
      ...d,
      share: clampSharePct(d.share),
    })),
    oses: asArr<InsightsShareBucket>(raw.oses).map((o) => ({
      ...o,
      share: clampSharePct(o.share),
    })),
    browsers: asArr<InsightsShareBucket>(raw.browsers).map((b) => ({
      ...b,
      share: clampSharePct(b.share),
    })),
    referers: asArr<InsightsShareBucket>(raw.referers).map((r) => ({
      ...r,
      share: clampSharePct(r.share),
    })),
    utm_sources: asArr<InsightsShareBucket>(raw.utm_sources).map((u) => ({
      ...u,
      share: clampSharePct(u.share),
    })),
    top_resources: asArr<InsightsTopResource>(raw.top_resources),
    recent_events: asArr<InsightsRecentEvent>(raw.recent_events),
  };
}

export async function queryAnalyticsSummary(
  wid: string,
  input: StatsQueryInput,
  signal?: AbortSignal,
): Promise<StatsResult> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/workspaces/{wid}/analytics/summary", {
    params: {
      path: { wid },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
    body: input,
    signal,
  });
  if (error || !data) throw toApiErr(response, error);
  return data;
}

export async function exportAnalyticsCsv(
  wid: string,
  input: StatsQueryInput,
): Promise<JobData> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/workspaces/{wid}/analytics/export", {
    params: {
      path: { wid },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
    body: input,
  });
  if (error || !data) throw toApiErr(response, error);
  return data;
}

export async function listApiKeys(wid: string, signal?: AbortSignal): Promise<ApiKeyItem[]> {
  const { data, error, response } = await apiClient.GET("/workspaces/{wid}/keys", {
    params: { path: { wid } },
    signal,
  });
  if (error || !data) throw toApiErr(response, error);
  return data.items;
}

export async function issueApiKey(
  wid: string,
  input: { label: string; scopes: string[]; expires_at: string },
): Promise<IssuedKeyData> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/workspaces/{wid}/keys", {
    params: {
      path: { wid },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
    body: input,
  });
  if (error || !data) throw toApiErr(response, error);
  return data;
}

export async function revokeApiKey(wid: string, id: string): Promise<void> {
  const csrf = await ensureCsrf();
  const { error, response } = await apiClient.DELETE("/workspaces/{wid}/keys/{id}", {
    params: {
      path: { wid, id },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
  });
  if (error) throw toApiErr(response, error);
}

// -------- 出站通知回调（Webhook，仅 Owner + Step-Up） --------
import type { HookDeliveryStatus, HookDeliverySummary } from "./utmAndHooks";

export type { HookDeliveryStatus, HookDeliverySummary };

// schema.d.ts 已同步 HookDeliverySummary 与 delivery_enabled；此处收窄为 utmAndHooks 视图类型
export type HookItem = Omit<components["schemas"]["Hook"], "last_delivery"> & {
  last_delivery?: HookDeliverySummary | null;
};
export type HookPage = Omit<components["schemas"]["HookPage"], "items" | "delivery_enabled"> & {
  items: HookItem[];
  delivery_enabled?: boolean;
};
export type IssuedHookData = components["schemas"]["Issued"];

export async function listHooks(
  wid: string,
  params?: { cursor?: string; limit?: number },
  signal?: AbortSignal,
): Promise<HookPage> {
  const { data, error, response } = await apiClient.GET("/workspaces/{wid}/hooks", {
    params: {
      path: { wid },
      query: {
        ...(params?.cursor ? { cursor: params.cursor } : {}),
        limit: params?.limit ?? 50,
      },
    },
    signal,
  });
  if (error || !data) throw toApiErr(response, error);
  return data as HookPage;
}

export async function issueHook(
  wid: string,
  input: { url: string; events: string[] },
): Promise<IssuedHookData> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/workspaces/{wid}/hooks", {
    params: {
      path: { wid },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
    body: input,
  });
  if (error || !data) throw toApiErr(response, error);
  return data;
}

export async function revokeHook(wid: string, id: string): Promise<{ ok: true }> {
  const csrf = await ensureCsrf();
  const { error, response } = await apiClient.DELETE("/workspaces/{wid}/hooks/{id}", {
    params: {
      path: { wid, id },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
  });
  if (error) throw toApiErr(response, error);
  return { ok: true };
}
