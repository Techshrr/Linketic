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
