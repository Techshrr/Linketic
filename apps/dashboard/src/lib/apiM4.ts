import {
  apiClient,
  ApiError,
  createIdempotencyKey,
  ensureCsrf,
  type ResourceDetail,
  type ResourceWithETag,
} from "./api";
import type { components } from "@linketic/api-client";

export type UploadData = components["schemas"]["Upload"];
export type UploadPart = components["schemas"]["Part"];
export type SignedPartData = components["schemas"]["SignedPart"];
export type FileItem = components["schemas"]["File"];
export type JobData = components["schemas"]["Job"];

function toApiErr(response: Response, errorBody: unknown): ApiError {
  if (errorBody && typeof errorBody === "object") {
    return new ApiError(response.status, errorBody as Partial<components["schemas"]["Problem"]>);
  }
  return new ApiError(response.status);
}

// -------- 分片上传 --------
export async function createUpload(
  wid: string,
  input: { filename: string; size_bytes: number; mime_type: string; sha256?: string },
): Promise<UploadData> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/workspaces/{wid}/uploads", {
    params: {
      path: { wid },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
    body: input,
  });
  if (error || !data) throw toApiErr(response, error);
  return data;
}

export async function getUploadStatus(wid: string, id: string): Promise<UploadData> {
  const { data, error, response } = await apiClient.GET("/workspaces/{wid}/uploads/{id}", {
    params: { path: { wid, id } },
  });
  if (error || !data) throw toApiErr(response, error);
  return data;
}

export async function listUploadParts(wid: string, id: string): Promise<UploadPart[]> {
  const { data, error, response } = await apiClient.GET("/workspaces/{wid}/uploads/{id}/parts", {
    params: { path: { wid, id } },
  });
  if (error || !data) throw toApiErr(response, error);
  return data.items;
}

export async function signUploadPart(
  wid: string,
  id: string,
  part_number: number,
): Promise<SignedPartData> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/workspaces/{wid}/uploads/{id}/parts", {
    params: {
      path: { wid, id },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
    body: { part_number },
  });
  if (error || !data) throw toApiErr(response, error);
  return data;
}

export async function completeUpload(
  wid: string,
  id: string,
  parts: UploadPart[],
): Promise<UploadData> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/workspaces/{wid}/uploads/{id}/complete", {
    params: {
      path: { wid, id },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
    body: { parts },
  });
  if (error || !data) throw toApiErr(response, error);
  return data;
}

export async function abortUpload(wid: string, id: string): Promise<void> {
  const csrf = await ensureCsrf();
  const { error, response } = await apiClient.DELETE("/workspaces/{wid}/uploads/{id}", {
    params: {
      path: { wid, id },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
  });
  if (error && response.status !== 404) throw toApiErr(response, error);
}

// -------- 文件对象 --------
export async function listFiles(wid: string, signal?: AbortSignal): Promise<FileItem[]> {
  const { data, error, response } = await apiClient.GET("/workspaces/{wid}/files", {
    params: { path: { wid } },
    signal,
  });
  if (error || !data) throw toApiErr(response, error);
  return data.items;
}

export async function getFileInfo(wid: string, id: string): Promise<FileItem> {
  const { data, error, response } = await apiClient.GET("/workspaces/{wid}/files/{id}", {
    params: { path: { wid, id } },
  });
  if (error || !data) throw toApiErr(response, error);
  return data;
}

export async function purgeFile(wid: string, id: string): Promise<void> {
  const csrf = await ensureCsrf();
  const { error, response } = await apiClient.DELETE("/workspaces/{wid}/files/{id}", {
    params: {
      path: { wid, id },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
  });
  if (error) throw toApiErr(response, error);
}

// -------- 创建文件资源 / 文本资源 / CSV 导入 --------
export async function createFileResource(
  wid: string,
  input: {
    domain_id: string;
    file_id: string;
    disposition: "inline" | "attachment";
    download_filename?: string;
    title?: string;
    slug?: string;
  },
): Promise<ResourceWithETag> {
  const csrf = await ensureCsrf();
  const body: components["schemas"]["CreateFile"] = {
    resource_type: "file",
    domain_id: input.domain_id,
    file_id: input.file_id,
    file_meta: {
      disposition: input.disposition,
      ...(input.download_filename ? { download_filename: input.download_filename } : {}),
    },
    ...(input.title ? { title: input.title } : {}),
    ...(input.slug ? { slug: input.slug } : {}),
  };
  const { data, error, response } = await apiClient.POST("/workspaces/{wid}/resources", {
    params: {
      path: { wid },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
    body,
  });
  if (error || !data) throw toApiErr(response, error);
  return {
    data: data as ResourceDetail,
    etag: response.headers.get("ETag") ?? `"${data.version}"`,
  };
}

export async function createTextResource(
  wid: string,
  input: {
    domain_id: string;
    format: "plain" | "markdown" | "code" | "json";
    content: string;
    language?: string;
    editable: boolean;
    burn: boolean;
    title?: string;
    slug?: string;
    password?: string;
    max_clicks?: number;
  },
  idempotencyKey?: string,
): Promise<ResourceWithETag> {
  const csrf = await ensureCsrf();
  const body: components["schemas"]["CreateText"] = {
    resource_type: "text",
    domain_id: input.domain_id,
    content_payload: {
      format: input.format,
      content: input.content,
      editable: input.burn ? false : input.editable,
      burn: input.burn,
      ...(input.language ? { language: input.language } : {}),
    },
    ...(input.title ? { title: input.title } : {}),
    ...(input.slug ? { slug: input.slug } : {}),
    ...(input.password ? { password: input.password } : {}),
    ...(input.burn ? { max_clicks: 1 } : input.max_clicks ? { max_clicks: input.max_clicks } : {}),
  };
  const { data, error, response } = await apiClient.POST("/workspaces/{wid}/resources", {
    params: {
      path: { wid },
      header: {
        "Idempotency-Key": idempotencyKey ?? createIdempotencyKey(),
        "X-CSRF-Token": csrf,
      },
    },
    body,
  });
  if (error || !data) throw toApiErr(response, error);
  return {
    data: data as ResourceDetail,
    etag: response.headers.get("ETag") ?? `"${data.version}"`,
  };
}

export async function importCsvResources(
  wid: string,
  file_id: string,
  dry_run: boolean,
): Promise<JobData> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/workspaces/{wid}/resources/import", {
    params: {
      path: { wid },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
    body: { file_id, dry_run },
  });
  if (error || !data) throw toApiErr(response, error);
  return data;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}
