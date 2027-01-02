import { ApiError, createIdempotencyKey, ensureCsrf, formatApiError } from "./api";

export {
  SENSITIVE_QUERY_EXACT,
  buildSmartRoutingPatch,
  createEmptySmartRoutingForm,
  hasAnySmartRuleInput,
  hasArchivedSmartRules,
  isSensitiveQueryKey,
  moveGeoRule,
  parsePassthroughKeys,
  smartRoutingFormFromRules,
  sumAbWeights,
  validateAbVariants,
  type RoutingAbRule,
  type RoutingDevicesRule,
  type RoutingGeoRule,
  type RoutingVariantRule,
  type SmartRoutingFormState,
} from "./routingRules";

export interface RoutingCapabilities {
  smart_routing_enabled: boolean;
  env_enabled: boolean;
  platform_enabled: boolean;
  plan_allows_smart: boolean;
  default_attribution_window_days: number;
  max_passthrough_keys: number;
  reason?: string;
}

export interface RoutingPreviewInput {
  device?: string;
  country?: string;
  region?: string;
  bucket?: number;
  query?: Record<string, string[]>;
}

export interface RoutingPreviewResult {
  outcome: string;
  kind?: string;
  rule?: string;
  geo_index?: number;
  variant?: string;
  target_url?: string;
  url?: string;
  rule_version?: number;
  smart_active?: boolean;
  reason?: string;
}

export interface RouteBreakdownItem {
  route_kind: string;
  variant: string;
  label: string;
  count: number;
  share: number;
}

export interface ConversionCurrencyTotal {
  currency: string;
  value_minor: number;
  count: number;
}

export interface ConversionEventItem {
  event_name: string;
  count: number;
}

export interface ConversionSummary {
  has_data: boolean;
  total_count: number;
  unique_clicks: number;
  low_sample_merged: boolean;
  by_currency: ConversionCurrencyTotal[];
  by_event: ConversionEventItem[];
  by_route: RouteBreakdownItem[];
}

async function parseError(res: Response): Promise<ApiError> {
  try {
    const body = await res.json();
    return new ApiError(res.status, body);
  } catch {
    return new ApiError(res.status);
  }
}

export async function fetchRoutingCapabilities(
  wid: string,
  signal?: AbortSignal,
): Promise<RoutingCapabilities> {
  const res = await fetch(`/api/v1/workspaces/${encodeURIComponent(wid)}/routing/capabilities`, {
    method: "GET",
    credentials: "include",
    signal,
  });
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as RoutingCapabilities;
}

export async function previewResourceRoute(
  wid: string,
  resId: string,
  input: RoutingPreviewInput,
): Promise<RoutingPreviewResult> {
  const csrf = await ensureCsrf();
  const res = await fetch(
    `/api/v1/workspaces/${encodeURIComponent(wid)}/resources/${encodeURIComponent(resId)}/preview`,
    {
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        "X-CSRF-Token": csrf,
        "Idempotency-Key": createIdempotencyKey(),
      },
      body: JSON.stringify(input),
    },
  );
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as RoutingPreviewResult;
}

export async function fetchConversionSummary(
  wid: string,
  params: { from: string; to: string; resourceId?: string },
  signal?: AbortSignal,
): Promise<ConversionSummary> {
  const qs = new URLSearchParams({ from: params.from, to: params.to });
  if (params.resourceId) qs.set("resource_id", params.resourceId);
  const res = await fetch(
    `/api/v1/workspaces/${encodeURIComponent(wid)}/conversions/summary?${qs.toString()}`,
    {
      method: "GET",
      credentials: "include",
      signal,
    },
  );
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as ConversionSummary;
}

export async function fetchRouteBreakdownSummary(
  wid: string,
  input: { from: string; to: string; resource_id?: string; include_bots?: boolean },
  signal?: AbortSignal,
): Promise<{ items: RouteBreakdownItem[]; lowSampleMerged: boolean }> {
  const csrf = await ensureCsrf();
  const res = await fetch(`/api/v1/workspaces/${encodeURIComponent(wid)}/analytics/summary`, {
    method: "POST",
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      "X-CSRF-Token": csrf,
      "Idempotency-Key": createIdempotencyKey(),
    },
    body: JSON.stringify({
      ...input,
      group_by: "route_branch",
    }),
    signal,
  });
  if (!res.ok) throw await parseError(res);
  const body = (await res.json()) as {
    buckets?: Array<{ key: string; clicks?: number; views?: number; downloads?: number }>;
    low_sample_merged?: boolean;
  };
  const rawBuckets = Array.isArray(body.buckets) ? body.buckets : [];
  let sum = 0;
  const parsed = rawBuckets.map((b) => {
    const count = (b.clicks ?? 0) + (b.views ?? 0) + (b.downloads ?? 0);
    sum += count;
    const rawKey = String(b.key || "default");
    if (rawKey === "其他") {
      return { route_kind: "other", variant: "", label: "其他", count, share: 0 };
    }
    const [rk = "default", variant = ""] = rawKey.split(":");
    const label =
      rk === "device"
        ? "设备分流"
        : rk === "geo"
          ? "地域分流"
          : rk === "ab"
            ? variant
              ? `A/B 分支 · ${variant}`
              : "A/B 分流"
            : rk === "default"
              ? "默认地址"
              : rawKey;
    return { route_kind: rk, variant, label, count, share: 0 };
  });
  for (const item of parsed) {
    item.share = sum > 0 ? Math.round((item.count * 1000) / sum) / 10 : 0;
  }
  return { items: parsed, lowSampleMerged: body.low_sample_merged === true };
}

export function formatMinorCurrency(valueMinor: number, currency: string): string {
  const code = (currency || "CNY").toUpperCase();
  const amount = (valueMinor / 100).toLocaleString("zh-CN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${code} ${amount}`;
}

export function formatRouteErrorMessage(err: unknown): string {
  return formatApiError(err);
}
