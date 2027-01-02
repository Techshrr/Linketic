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
import type { HookDeliveryStatus as BaseHookDeliveryStatus, HookDeliverySummary as BaseHookDeliverySummary } from "./utmAndHooks";

export type HookDeliveryStatus = BaseHookDeliveryStatus | "dead_letter";
export type HookDeliveryFilterStatus = "all" | HookDeliveryStatus;

export type HookDeliverySummary = Omit<BaseHookDeliverySummary, "status"> & {
  status: HookDeliveryStatus;
  last_error_code?: string | null;
  suppressed_reason?: string | null;
};

// schema.d.ts 已同步基础字段；此处向后兼容扩展轮换元数据与投递/重放/死信视图类型。
export type HookItem = Omit<components["schemas"]["Hook"], "last_delivery"> & {
  key_version?: number;
  rotated_at?: string | null;
  prev_secret_expires_at?: string | null;
  has_previous_secret?: boolean;
  last_delivery?: HookDeliverySummary | null;
};
export type HookPage = Omit<components["schemas"]["HookPage"], "items" | "delivery_enabled"> & {
  items: HookItem[];
  delivery_enabled?: boolean;
};
export type IssuedHookData = components["schemas"]["Issued"] & {
  key_version?: number;
};

export interface HookDeliveryAttemptItem {
  attempt_id: string;
  attempt_no: number;
  http_status: number | null;
  error_code: string | null;
  is_replay: boolean;
  replayed_by: string | null;
  replay_reason: string | null;
  attempted_at: string;
}

export interface HookDeliveryDetailItem {
  event_id: string;
  original_event_id: string;
  event: string;
  status: HookDeliveryStatus;
  http_status: number | null;
  attempts: number;
  last_error_code: string | null;
  last_attempt_id: string | null;
  suppressed_reason: string | null;
  replayed_from_event_id: string | null;
  is_replay: boolean;
  next_at: string | null;
  finished_at: string | null;
  dead_letter_at: string | null;
  created_at: string;
  can_replay: boolean;
  replay_blocked_reason: string | null;
  attempt_history: HookDeliveryAttemptItem[];
}

export interface HookDeliveryPage {
  items: HookDeliveryDetailItem[];
  next_cursor: string | null;
  delivery_enabled: boolean;
  endpoint_active: boolean;
  retention_days: number;
}

export interface ReplayHookDeliveryResult {
  event_id: string;
  replay_event_id: string;
  attempt_id: string;
  status: "queued";
}

export interface RotateHookSecretResult {
  id: string;
  secret: string;
  key_version: number;
  rotated_at: string;
  prev_secret_expires_at: string | null;
}

export const HOOK_ROTATE_GRACE_OPTIONS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 0, label: "0 小时（立即切换，旧密钥立即失效）" },
  { value: 1, label: "1 小时过渡期" },
  { value: 24, label: "24 小时过渡期（推荐）" },
  { value: 72, label: "72 小时过渡期" },
  { value: 168, label: "168 小时过渡期（7 天）" },
];

export const HOOK_DELIVERY_FILTER_OPTIONS: ReadonlyArray<{ value: HookDeliveryFilterStatus; label: string }> = [
  { value: "all", label: "全部" },
  { value: "delivered", label: "投递成功" },
  { value: "retrying", label: "等待重试" },
  { value: "dead_letter", label: "死信" },
  { value: "failed", label: "投递失败" },
  { value: "suppressed", label: "已抑制" },
];

const HOOK_ERROR_CODE_LABELS: Record<string, string> = {
  http_5xx: "接收端服务异常（5xx）",
  http_4xx: "接收端拒绝请求（4xx）",
  http_3xx: "接收端返回重定向（已按安全策略阻断）",
  http_unexpected: "接收端返回非预期状态码",
  request_timeout: "请求超时（超过 5 秒）",
  unsafe_url: "目标地址未通过安全校验（SSRF 防护）",
  delivery_error: "网络连接或 TLS 握手失败",
  decrypt_failed: "签名密钥读取异常",
  webhook_delivery_disabled: "系统投递总开关已关闭",
  webhook_event_expired: "事件超过队列最大允许龄期（24 小时）",
  endpoint_inactive: "回调端点已停用",
  event_unsubscribed: "端点已取消订阅该事件",
  webhook_invalid_payload: "事件载荷格式无效",
  webhook_invalid_event: "事件类型不受支持",
  webhook_invalid_workspace: "工作空间标识无效",
  webhook_marshal_failed: "事件序列化失败",
};

export function formatHookErrorCode(code: string | null | undefined): string {
  const key = (code ?? "").trim();
  if (!key) return "—";
  return HOOK_ERROR_CODE_LABELS[key] ?? key;
}

const REPLAY_BLOCKED_REASON_LABELS: Record<string, string> = {
  webhook_delivery_disabled: "系统当前已关闭出站 Webhook 投递，无法重放",
  workspace_unavailable: "当前工作空间不可写，无法重放",
  endpoint_inactive: "回调端点已停用，无法重放",
  event_unsubscribed: "端点当前已取消订阅该事件，无法重放",
  event_expired: "事件已超过 7 天重放保留期",
  delivery_in_progress: "该事件仍有进行中的重试或重放任务",
};

export function formatReplayBlockedReason(code: string | null | undefined): string {
  const key = (code ?? "").trim();
  if (!key) return "当前暂不可重放";
  return REPLAY_BLOCKED_REASON_LABELS[key] ?? "当前暂不可重放";
}

export function getHookDeliveryStatusMeta(status: HookDeliveryStatus): {
  tone: "ok" | "warn" | "danger" | "neutral";
  label: string;
} {
  switch (status) {
    case "delivered":
      return { tone: "ok", label: "投递成功" };
    case "retrying":
      return { tone: "warn", label: "等待重试" };
    case "dead_letter":
      return { tone: "danger", label: "死信" };
    case "failed":
      return { tone: "danger", label: "投递失败" };
    case "suppressed":
      return { tone: "warn", label: "已抑制" };
  }
}

export function buildHookDeliveryQueryString(params?: {
  status?: HookDeliveryFilterStatus;
  cursor?: string;
  limit?: number;
}): string {
  const qs = new URLSearchParams();
  if (params?.status && params.status !== "all") {
    qs.set("status", params.status);
  }
  if (params?.cursor) {
    qs.set("cursor", params.cursor);
  }
  const lim = params?.limit ?? 20;
  qs.set("limit", String(Math.max(1, Math.min(100, lim))));
  return qs.toString();
}

async function readJSONOrThrow<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let errBody: unknown = undefined;
    try {
      errBody = await res.json();
    } catch {
      // 忽略非 JSON 错误体
    }
    throw toApiErr(res, errBody);
  }
  return (await res.json()) as T;
}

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
  return data as IssuedHookData;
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

export async function listHookDeliveries(
  wid: string,
  hookId: string,
  params?: { status?: HookDeliveryFilterStatus; cursor?: string; limit?: number },
  signal?: AbortSignal,
): Promise<HookDeliveryPage> {
  const qs = buildHookDeliveryQueryString(params);
  const res = await fetch(
    `/api/v1/workspaces/${encodeURIComponent(wid)}/hooks/${encodeURIComponent(hookId)}/deliveries?${qs}`,
    {
      method: "GET",
      credentials: "include",
      cache: "no-store",
      headers: { Accept: "application/json" },
      signal,
    },
  );
  return readJSONOrThrow<HookDeliveryPage>(res);
}

export async function replayHookDelivery(
  wid: string,
  hookId: string,
  eventId: string,
  reason: string,
  idempotencyKey?: string,
): Promise<ReplayHookDeliveryResult> {
  const csrf = await ensureCsrf();
  const res = await fetch(
    `/api/v1/workspaces/${encodeURIComponent(wid)}/hooks/${encodeURIComponent(hookId)}/deliveries/${encodeURIComponent(eventId)}/replay`,
    {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-CSRF-Token": csrf,
        "Idempotency-Key": idempotencyKey ?? createIdempotencyKey(),
      },
      body: JSON.stringify({ reason: reason.trim() }),
    },
  );
  return readJSONOrThrow<ReplayHookDeliveryResult>(res);
}

export async function rotateHookSecret(
  wid: string,
  hookId: string,
  graceHours: number,
  idempotencyKey?: string,
): Promise<RotateHookSecretResult> {
  const csrf = await ensureCsrf();
  const res = await fetch(
    `/api/v1/workspaces/${encodeURIComponent(wid)}/hooks/${encodeURIComponent(hookId)}/rotate`,
    {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-CSRF-Token": csrf,
        "Idempotency-Key": idempotencyKey ?? createIdempotencyKey(),
      },
      body: JSON.stringify({ grace_hours: graceHours }),
    },
  );
  return readJSONOrThrow<RotateHookSecretResult>(res);
}

export async function revokePreviousHookSecret(
  wid: string,
  hookId: string,
  idempotencyKey?: string,
): Promise<{ ok: boolean; revoked: boolean }> {
  const csrf = await ensureCsrf();
  const res = await fetch(
    `/api/v1/workspaces/${encodeURIComponent(wid)}/hooks/${encodeURIComponent(hookId)}/revoke-previous-secret`,
    {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-CSRF-Token": csrf,
        "Idempotency-Key": idempotencyKey ?? createIdempotencyKey(),
      },
      body: "{}",
    },
  );
  return readJSONOrThrow<{ ok: boolean; revoked: boolean }>(res);
}
