import {
  apiClient,
  ApiError,
  createIdempotencyKey,
  ensureCsrf,
  type DomainItem,
  type ResourceDetail,
  type ResourcePage,
  type ResourceWithETag,
} from "./api";
import type { components } from "@linketic/api-client";

export type TagItem = components["schemas"]["Tag"];
export type FolderItem = components["schemas"]["Folder"];
export type VersionItem = components["schemas"]["Version"];
export type PreviewResult = components["schemas"]["Preview"];
export type JobItem = components["schemas"]["Job"];

function toApiErr(response: Response, errorBody: unknown): ApiError {
  if (errorBody && typeof errorBody === "object") {
    return new ApiError(response.status, errorBody as Partial<components["schemas"]["Problem"]>);
  }
  return new ApiError(response.status);
}

// -------- 增强资源查询（支持标签/文件夹/域名/回收站） --------
export async function queryWorkspaceResources(
  wid: string,
  params: {
    q?: string;
    resource_type?: "url" | "file" | "text" | "bio";
    /** 向后兼容旧调用方，最终按契约规范以 resource_type 发送 */
    kind?: "url" | "file" | "text" | "bio";
    domain_id?: string;
    tag_id?: string;
    tag?: string;
    folder_id?: string;
    status?: string;
    deleted?: boolean;
    cursor?: string;
    limit?: number;
  },
  signal?: AbortSignal,
): Promise<ResourcePage> {
  const qs = new URLSearchParams();
  if (params.q) qs.set("q", params.q);
  const resourceType = params.resource_type ?? params.kind;
  if (resourceType) qs.set("resource_type", resourceType);
  if (params.domain_id) qs.set("domain_id", params.domain_id);
  if (params.tag_id) qs.set("tag_id", params.tag_id);
  else if (params.tag) qs.set("tag", params.tag);
  if (params.folder_id) qs.set("folder_id", params.folder_id);
  if (params.status) qs.set("status", params.status);
  if (params.deleted) qs.set("deleted", "true");
  if (params.cursor) qs.set("cursor", params.cursor);
  qs.set("limit", String(params.limit ?? 20));

  const res = await fetch(`/api/v1/workspaces/${encodeURIComponent(wid)}/resources?${qs.toString()}`, {
    method: "GET",
    credentials: "include",
    cache: "no-store",
    headers: { Accept: "application/json" },
    signal,
  });
  if (!res.ok) {
    let body: unknown = undefined;
    try {
      body = await res.json();
    } catch {
      // ignore
    }
    throw toApiErr(res, body);
  }
  return (await res.json()) as ResourcePage;
}

// -------- 软删、恢复、更换地址、版本历史、预览、批量 --------
export async function deleteResource(wid: string, id: string, etag: string): Promise<void> {
  const csrf = await ensureCsrf();
  const { error, response } = await apiClient.DELETE("/workspaces/{wid}/resources/{id}", {
    params: {
      path: { wid, id },
      header: { "If-Match": etag, "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
  });
  if (error) throw toApiErr(response, error);
}

export async function restoreResource(
  wid: string,
  id: string,
  version: number,
): Promise<ResourceWithETag> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/workspaces/{wid}/resources/{id}/restore", {
    params: {
      path: { wid, id },
      header: {
        "If-Match": `"${version}"`,
        "Idempotency-Key": createIdempotencyKey(),
        "X-CSRF-Token": csrf,
      },
    },
  });
  if (error || !data) throw toApiErr(response, error);
  return {
    data: data as unknown as ResourceDetail,
    etag: response.headers.get("ETag") ?? `"${(data as { version?: number }).version ?? 1}"`,
  };
}

export async function changeResourceAddress(
  wid: string,
  id: string,
  etag: string,
  input: { domain_id: string; slug?: string; keep_old: boolean },
): Promise<ResourceWithETag> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/workspaces/{wid}/resources/{id}/address", {
    params: {
      path: { wid, id },
      header: { "If-Match": etag, "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
    body: input,
  });
  if (error || !data) throw toApiErr(response, error);
  return {
    data,
    etag: response.headers.get("ETag") ?? `"${data.version}"`,
  };
}

export async function listResourceVersions(
  wid: string,
  id: string,
  signal?: AbortSignal,
): Promise<VersionItem[]> {
  const { data, error, response } = await apiClient.GET("/workspaces/{wid}/resources/{id}/versions", {
    params: { path: { wid, id } },
    signal,
  });
  if (error || !data) throw toApiErr(response, error);
  return data.items;
}

export async function restoreResourceVersion(
  wid: string,
  id: string,
  etag: string,
  version: number,
): Promise<ResourceWithETag> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/workspaces/{wid}/resources/{id}/restore-version", {
    params: {
      path: { wid, id },
      header: { "If-Match": etag, "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
    body: { version },
  });
  if (error || !data) throw toApiErr(response, error);
  return {
    data,
    etag: response.headers.get("ETag") ?? `"${data.version}"`,
  };
}

export async function previewResource(
  wid: string,
  id: string,
  input: { country?: string; device?: "ios" | "android" | "desktop" } = {},
): Promise<PreviewResult> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/workspaces/{wid}/resources/{id}/preview", {
    params: {
      path: { wid, id },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
    body: input,
  });
  if (error || !data) throw toApiErr(response, error);
  return data;
}

export async function batchResourcesAction(
  wid: string,
  ids: string[],
  action: "pause" | "resume" | "delete",
): Promise<JobItem> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/workspaces/{wid}/resources/batch", {
    params: {
      path: { wid },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
    body: { ids, action },
  });
  if (error || !data) throw toApiErr(response, error);
  return data;
}

export async function getWorkspaceJob(wid: string, jobId: string): Promise<JobItem> {
  const { data, error, response } = await apiClient.GET("/workspaces/{wid}/jobs/{id}", {
    params: { path: { wid, id: jobId } },
  });
  if (error || !data) throw toApiErr(response, error);
  return data;
}

// -------- 标签与文件夹 --------
export async function listTags(wid: string, signal?: AbortSignal): Promise<TagItem[]> {
  const { data, error, response } = await apiClient.GET("/workspaces/{wid}/tags", {
    params: { path: { wid } },
    signal,
  });
  if (error || !data) throw toApiErr(response, error);
  return data.items;
}

export async function createTag(wid: string, name: string): Promise<TagItem> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/workspaces/{wid}/tags", {
    params: {
      path: { wid },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
    body: { name },
  });
  if (error || !data) throw toApiErr(response, error);
  return data;
}

export async function deleteTag(wid: string, id: string): Promise<void> {
  const csrf = await ensureCsrf();
  const { error, response } = await apiClient.DELETE("/workspaces/{wid}/tags/{id}", {
    params: {
      path: { wid, id },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
  });
  if (error) throw toApiErr(response, error);
}

export async function listFolders(wid: string, signal?: AbortSignal): Promise<FolderItem[]> {
  const { data, error, response } = await apiClient.GET("/workspaces/{wid}/folders", {
    params: { path: { wid } },
    signal,
  });
  if (error || !data) throw toApiErr(response, error);
  return data.items;
}

export async function createFolder(wid: string, name: string, parent_id?: string): Promise<FolderItem> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/workspaces/{wid}/folders", {
    params: {
      path: { wid },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
    body: { name, ...(parent_id ? { parent_id } : {}) },
  });
  if (error || !data) throw toApiErr(response, error);
  return data;
}

export async function deleteFolder(wid: string, id: string): Promise<void> {
  const csrf = await ensureCsrf();
  const { error, response } = await apiClient.DELETE("/workspaces/{wid}/folders/{id}", {
    params: {
      path: { wid, id },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
  });
  if (error) throw toApiErr(response, error);
}

// -------- 自定义域名 --------
export async function createCustomDomain(
  wid: string,
  hostname: string,
  purpose: "short" | "file" | "bio" = "short",
): Promise<DomainItem> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/workspaces/{wid}/domains", {
    params: {
      path: { wid },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
    body: { hostname, purpose },
  });
  if (error || !data) throw toApiErr(response, error);
  return data;
}

export async function verifyCustomDomain(wid: string, id: string): Promise<DomainItem> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/workspaces/{wid}/domains/{id}/verify", {
    params: {
      path: { wid, id },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
  });
  if (error || !data) throw toApiErr(response, error);
  return data;
}

export async function detachCustomDomain(
  wid: string,
  id: string,
  version: number,
): Promise<void> {
  const csrf = await ensureCsrf();
  const { error, response } = await apiClient.DELETE("/workspaces/{wid}/domains/{id}", {
    params: {
      path: { wid, id },
      header: {
        "If-Match": `"${version}"`,
        "Idempotency-Key": createIdempotencyKey(),
        "X-CSRF-Token": csrf,
      },
    },
  });
  if (error) throw toApiErr(response, error);
}

export async function editCustomDomain(
  wid: string,
  id: string,
  version: number,
  input: { default_url?: string | null; not_found_url?: string | null },
): Promise<DomainItem> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.PATCH("/workspaces/{wid}/domains/{id}", {
    params: {
      path: { wid, id },
      header: {
        "If-Match": `"${version}"`,
        "Idempotency-Key": createIdempotencyKey(),
        "X-CSRF-Token": csrf,
      },
    },
    body: input,
  });
  if (error || !data) throw toApiErr(response, error);
  return data;
}

export async function editFolder(
  wid: string,
  id: string,
  name: string,
): Promise<FolderItem> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.PATCH("/workspaces/{wid}/folders/{id}", {
    params: {
      path: { wid, id },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
    body: { name },
  });
  if (error || !data) throw toApiErr(response, error);
  return data;
}

// -------- UTM 模板管理 --------
export type UtmFields = components["schemas"]["Utm"];
export type UtmTemplateItem = components["schemas"]["Template"];
export type UtmTemplatePage = components["schemas"]["TemplatePage"];

export async function listUtmTemplates(
  wid: string,
  params?: { cursor?: string; limit?: number },
  signal?: AbortSignal,
): Promise<UtmTemplatePage> {
  const { data, error, response } = await apiClient.GET("/workspaces/{wid}/utm", {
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
  return data;
}

export async function createUtmTemplate(
  wid: string,
  input: { name: string; fields: UtmFields },
): Promise<UtmTemplateItem> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/workspaces/{wid}/utm", {
    params: {
      path: { wid },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
    body: input,
  });
  if (error || !data) throw toApiErr(response, error);
  return data;
}

export async function deleteUtmTemplate(wid: string, id: string): Promise<{ ok: true }> {
  const csrf = await ensureCsrf();
  const { error, response } = await apiClient.DELETE("/workspaces/{wid}/utm/{id}", {
    params: {
      path: { wid, id },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
  });
  if (error) throw toApiErr(response, error);
  return { ok: true };
}
