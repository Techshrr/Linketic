import {
  apiClient,
  ApiError,
  createIdempotencyKey,
  ensureCsrf,
  type ResourceDetail,
  type ResourceWithETag,
} from "./api";
import type { components } from "@linketic/api-client";
import { BIO_THEME_REGISTRY, type BioThemeId } from "./bioThemes";

export type BioTheme = Omit<components["schemas"]["Theme"], "preset_id"> & {
  preset_id: BioThemeId;
};
export type BioDoc = Omit<components["schemas"]["Bio"], "theme"> & {
  theme: BioTheme;
};
export type BioBlock = components["schemas"]["Block"];
export type BioProfile = components["schemas"]["Profile"];
export type BioSeo = components["schemas"]["Seo"];
export type BioDraftResponse = Omit<components["schemas"]["Draft"], "draft"> & {
  draft: BioDoc;
};

export interface BioDraftWithETag {
  data: BioDraftResponse;
  etag: string;
}

function toApiErr(response: Response, errorBody: unknown): ApiError {
  if (errorBody && typeof errorBody === "object") {
    return new ApiError(response.status, errorBody as Partial<components["schemas"]["Problem"]>);
  }
  return new ApiError(response.status);
}

export async function createBioResource(
  wid: string,
  input: {
    domain_id: string;
    slug?: string;
    root?: boolean;
    title?: string;
    content_payload: BioDoc;
  },
): Promise<ResourceWithETag> {
  const csrf = await ensureCsrf();
  const body = {
    resource_type: "bio",
    domain_id: input.domain_id,
    content_payload: input.content_payload,
    ...(input.root ? { root: true } : input.slug ? { slug: input.slug } : {}),
    ...(input.title ? { title: input.title } : {}),
  } as unknown as components["schemas"]["CreateBio"];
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

export async function getBioDraft(
  wid: string,
  id: string,
  signal?: AbortSignal,
): Promise<BioDraftWithETag> {
  const { data, error, response } = await apiClient.GET("/workspaces/{wid}/resources/{id}/bio", {
    params: { path: { wid, id } },
    signal,
  });
  if (error || !data) throw toApiErr(response, error);
  return {
    data: data as unknown as BioDraftResponse,
    etag: response.headers.get("ETag") ?? `"${data.version}"`,
  };
}

export async function saveBioDraft(
  wid: string,
  id: string,
  etag: string,
  draft: BioDoc,
): Promise<BioDraftWithETag> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.PUT("/workspaces/{wid}/resources/{id}/bio", {
    params: {
      path: { wid, id },
      header: {
        "If-Match": etag,
        "Idempotency-Key": createIdempotencyKey(),
        "X-CSRF-Token": csrf,
      },
    },
    body: draft as unknown as components["schemas"]["Bio"],
  });
  if (error || !data) throw toApiErr(response, error);
  return {
    data: data as unknown as BioDraftResponse,
    etag: response.headers.get("ETag") ?? `"${data.version}"`,
  };
}

export async function publishBioDraft(
  wid: string,
  id: string,
  draft_version: number,
  etag?: string,
): Promise<void> {
  const csrf = await ensureCsrf();
  const res = await fetch(
    `/api/v1/workspaces/${encodeURIComponent(wid)}/resources/${encodeURIComponent(id)}/bio/publish`,
    {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "Idempotency-Key": createIdempotencyKey(),
        "X-CSRF-Token": csrf,
        ...(etag ? { "If-Match": etag } : {}),
      },
      body: JSON.stringify({ draft_version }),
    },
  );
  if (!res.ok) {
    let body: unknown = undefined;
    try {
      body = await res.json();
    } catch {
      // ignore
    }
    throw toApiErr(res, body);
  }
}

export const BIO_THEMES: Array<{
  id: BioThemeId;
  label: string;
  available: boolean;
}> = BIO_THEME_REGISTRY.map((t) => ({
  id: t.id,
  label: t.label,
  available: t.free,
}));

export function makeDefaultBioDoc(displayName: string): BioDoc {
  return {
    schema_version: 1,
    profile: {
      display_name: displayName.slice(0, 60) || "我的主页",
    },
    theme: {
      preset_id: "minimal_light",
      layout: "list",
      brand_color: "#1649c6",
      button_style: "rounded",
      hide_platform_branding: false,
    },
    blocks: [],
  };
}
