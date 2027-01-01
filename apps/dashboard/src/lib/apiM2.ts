import {
  apiClient,
  ApiError,
  createIdempotencyKey,
  ensureCsrf,
  resetCsrfCache,
  setCsrfToken,
  type CaptchaSubmission,
  type LoginResult,
  type UserData,
  type WorkspaceItem,
} from "./api";
import type { components } from "@linketic/api-client";

export type SessionItem = components["schemas"]["Session"];
export type SessionPage = components["schemas"]["SessionPage"];
export type MfaStartData = components["schemas"]["MFA"];
export type RecoveryCodesData = components["schemas"]["Codes"];
export type SocialStartData = components["schemas"]["AuthStart"];
export type MemberItem = components["schemas"]["Member"];
export type InvitationItem = components["schemas"]["Invitation"];
export type AuditItem = components["schemas"]["Audit"];
export type NoticeItem = components["schemas"]["Notice"];
export type AppealItem = components["schemas"]["Case"];
export type JobData = components["schemas"]["Job"];
export type PrivacyExportItem = components["schemas"]["PrivacyExport"];
export type PrivacyExportPage = components["schemas"]["PrivacyExportPage"];
export type PrivacyExportPolicy = components["schemas"]["PrivacyExportPolicy"];

function toApiErr(response: Response, errorBody: unknown): ApiError {
  if (errorBody && typeof errorBody === "object") {
    return new ApiError(response.status, errorBody as Partial<components["schemas"]["Problem"]>);
  }
  return new ApiError(response.status);
}

// -------- 密码恢复与再验证 --------
export async function forgotPassword(
  email: string,
  captcha?: CaptchaSubmission | null,
): Promise<void> {
  const csrf = await ensureCsrf();
  const { error, response } = await apiClient.POST("/auth/password/forgot", {
    params: { header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf } },
    body: { email, ...(captcha ? { captcha } : {}) },
  });
  if (error) throw toApiErr(response, error);
}

export async function resetPassword(token: string, password: string): Promise<void> {
  const csrf = await ensureCsrf();
  const { error, response } = await apiClient.POST("/auth/password/reset", {
    params: { header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf } },
    body: { token, password },
  });
  if (error) throw toApiErr(response, error);
}

export async function stepUpAuth(method: "password" | "totp" | "social", proof: string): Promise<LoginResult> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/auth/step-up", {
    params: { header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf } },
    body: { method, proof },
  });
  if (error || !data) throw toApiErr(response, error);
  if (data.csrf) setCsrfToken(data.csrf);
  return data;
}

export async function logoutAllDevices(): Promise<void> {
  const csrf = await ensureCsrf();
  const { error, response } = await apiClient.POST("/auth/logout-all", {
    params: { header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf } },
  });
  resetCsrfCache();
  if (error) throw toApiErr(response, error);
}

export async function cancelAccountClosure(token: string): Promise<LoginResult> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/auth/closure/cancel", {
    params: { header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf } },
    body: { token },
  });
  if (error || !data) throw toApiErr(response, error);
  if (data.csrf) setCsrfToken(data.csrf);
  return data;
}

// -------- 社交登录 --------
export async function startSocialAuth(
  provider: "google" | "github",
  intent: "login" | "link",
  returnPath?: string,
): Promise<SocialStartData> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/auth/social/start", {
    params: { header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf } },
    body: {
      provider,
      intent,
      ...(returnPath ? { return_path: returnPath } : {}),
    },
  });
  if (error || !data) throw toApiErr(response, error);
  return data;
}

export async function submitGoogleCredential(
  transaction: string,
  credential: string,
  entry: "button" | "onetap" = "button",
): Promise<LoginResult> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/auth/google/credential", {
    params: { header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf } },
    body: { transaction, credential, entry },
  });
  if (error || !data) throw toApiErr(response, error);
  if (data.csrf) setCsrfToken(data.csrf);
  return data;
}

export async function exchangeGithubCode(code: string, state: string): Promise<LoginResult> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/auth/github/exchange", {
    params: { header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf } },
    body: { code, state },
  });
  if (error || !data) throw toApiErr(response, error);
  if (data.csrf) setCsrfToken(data.csrf);
  return data;
}

export async function finishSocialSignup(input: {
  challenge: string;
  terms_id: string;
  privacy_id: string;
  marketing: boolean;
  email?: string;
}): Promise<LoginResult> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/auth/social/finish", {
    params: { header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf } },
    body: {
      challenge: input.challenge,
      legal: {
        terms_id: input.terms_id,
        privacy_id: input.privacy_id,
        accept_terms: true,
        marketing: input.marketing,
      },
      ...(input.email ? { email: input.email } : {}),
    },
  });
  if (error || !data) throw toApiErr(response, error);
  if (data.csrf) setCsrfToken(data.csrf);
  return data;
}

// -------- MFA --------
export async function verifyMfaLogin(challenge: string, code: string): Promise<LoginResult> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/auth/mfa/verify", {
    params: { header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf } },
    body: { challenge, code },
  });
  if (error || !data) throw toApiErr(response, error);
  if (data.csrf) setCsrfToken(data.csrf);
  return data;
}

export async function startMfaEnrollment(): Promise<MfaStartData> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/me/mfa/start", {
    params: { header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf } },
  });
  if (error || !data) throw toApiErr(response, error);
  return data;
}

export async function confirmMfaEnrollment(enrollment: string, code: string): Promise<string[]> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/me/mfa/confirm", {
    params: { header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf } },
    body: { enrollment, code },
  });
  if (error || !data) throw toApiErr(response, error);
  return data.codes;
}

export async function disableMfa(): Promise<void> {
  const csrf = await ensureCsrf();
  const { error, response } = await apiClient.POST("/me/mfa/disable", {
    params: { header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf } },
  });
  if (error) throw toApiErr(response, error);
}

export async function rotateRecoveryCodes(): Promise<string[]> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/me/mfa/recovery", {
    params: { header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf } },
  });
  if (error || !data) throw toApiErr(response, error);
  return data.codes;
}

// -------- 个人资料、会话、安全、隐私 --------
export async function updateMe(input: { display_name?: string; time_zone?: string }): Promise<UserData> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.PATCH("/me", {
    params: { header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf } },
    body: input,
  });
  if (error || !data) throw toApiErr(response, error);
  return data;
}

export async function listSessions(signal?: AbortSignal): Promise<SessionItem[]> {
  const { data, error, response } = await apiClient.GET("/me/sessions", { signal });
  if (error || !data) throw toApiErr(response, error);
  return data.items;
}

export async function revokeSession(id: string): Promise<void> {
  const csrf = await ensureCsrf();
  const { error, response } = await apiClient.DELETE("/me/sessions/{id}", {
    params: {
      path: { id },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
  });
  if (error) throw toApiErr(response, error);
}

export async function changeEmail(email: string): Promise<void> {
  const csrf = await ensureCsrf();
  const { error, response } = await apiClient.POST("/me/email", {
    params: { header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf } },
    body: { email },
  });
  if (error) throw toApiErr(response, error);
}

export async function changePassword(password: string): Promise<void> {
  const csrf = await ensureCsrf();
  const { error, response } = await apiClient.POST("/me/password", {
    params: { header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf } },
    body: { password },
  });
  if (error) throw toApiErr(response, error);
}

export async function unlinkIdentity(provider: "google" | "github"): Promise<void> {
  const csrf = await ensureCsrf();
  const { error, response } = await apiClient.POST("/me/identities/unlink", {
    params: { header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf } },
    body: { provider },
  });
  if (error) throw toApiErr(response, error);
}

export type PrivacyActionResult = JobData & {
  session_revoked?: boolean;
};

export async function requestPrivacyAction(
  kind: "export" | "close" | "correct",
  detail?: string,
): Promise<PrivacyActionResult> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/me/privacy", {
    params: { header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf } },
    body: { kind, ...(detail ? { detail } : {}) },
  });
  if (error || !data) throw toApiErr(response, error);
  return data as PrivacyActionResult;
}

export async function listPrivacyExports(signal?: AbortSignal): Promise<PrivacyExportPage> {
  const { data, error, response } = await apiClient.GET("/me/privacy/exports", { signal });
  if (error || !data) throw toApiErr(response, error);
  return data;
}

export async function retryPrivacyExport(id: string): Promise<PrivacyExportItem> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/me/privacy/exports/{id}/retry", {
    params: {
      path: { id },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
  });
  if (error || !data) throw toApiErr(response, error);
  return data;
}

function parseDownloadFilename(header: string | null, fallback?: string): string {
  if (header) {
    const utf8Match = header.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
    if (utf8Match?.[1]) {
      try {
        return decodeURIComponent(utf8Match[1].trim().replace(/^"|"$/g, ""));
      } catch {
        return utf8Match[1].trim().replace(/^"|"$/g, "");
      }
    }
    const plainMatch = header.match(/filename\s*=\s*"?([^";]+)"?/i);
    if (plainMatch?.[1]) return plainMatch[1].trim();
  }
  return fallback?.trim() || "linketic-privacy-export.zip";
}

export async function downloadPrivacyExport(id: string, fallbackFilename?: string): Promise<string> {
  const res = await fetch(`/api/v1/me/privacy/exports/${encodeURIComponent(id)}/download`, {
    method: "GET",
    credentials: "include",
    cache: "no-store",
    headers: { Accept: "application/zip, application/problem+json, application/json" },
  });
  if (!res.ok) {
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      body = undefined;
    }
    throw toApiErr(res, body);
  }
  const filename = parseDownloadFilename(res.headers.get("Content-Disposition"), fallbackFilename);
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    anchor.rel = "noopener";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return filename;
}

// -------- 通知、偏好、申诉 --------
export async function listNotifications(signal?: AbortSignal): Promise<NoticeItem[]> {
  const { data, error, response } = await apiClient.GET("/me/notifications", { signal });
  if (error || !data) throw toApiErr(response, error);
  return data.items;
}

export async function markNotificationRead(id: string): Promise<void> {
  const csrf = await ensureCsrf();
  const { error, response } = await apiClient.POST("/me/notifications/{id}/read", {
    params: {
      path: { id },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
  });
  if (error) throw toApiErr(response, error);
}

export async function markAllNotificationsRead(): Promise<{ ok: boolean; updated: number }> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/me/notifications/read-all", {
    params: {
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
  });
  if (error) throw toApiErr(response, error);
  const raw = (data ?? {}) as { ok?: unknown; updated?: unknown };
  return {
    ok: raw.ok !== false,
    updated: typeof raw.updated === "number" ? raw.updated : 0,
  };
}

export async function getNotificationPreferences(signal?: AbortSignal): Promise<string[]> {
  const { data, error, response } = await apiClient.GET("/me/preferences", { signal });
  if (error || !data) throw toApiErr(response, error);
  return data.categories;
}

export async function updateNotificationPreferences(categories: string[]): Promise<string[]> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.PUT("/me/preferences", {
    params: { header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf } },
    body: { categories },
  });
  if (error || !data) throw toApiErr(response, error);
  return data.categories;
}

export interface UnsubscribeResult {
  ok: boolean;
  category: string;
  scope: "category" | "all_optional";
  message: string;
}

export async function unsubscribeByToken(
  token: string,
  scope: "category" | "all_optional" = "category",
): Promise<UnsubscribeResult> {
  const res = await fetch("/api/v1/mail/unsubscribe", {
    method: "POST",
    credentials: "omit",
    cache: "no-store",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, application/problem+json",
    },
    body: JSON.stringify({ token, scope }),
  });
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    body = undefined;
  }
  if (!res.ok) {
    throw toApiErr(res, body);
  }
  const raw = (body ?? {}) as Partial<UnsubscribeResult>;
  return {
    ok: raw.ok !== false,
    category: typeof raw.category === "string" ? raw.category : "",
    scope: raw.scope === "all_optional" ? "all_optional" : "category",
    message:
      typeof raw.message === "string" && raw.message.trim()
        ? raw.message
        : "已退订此类通知邮件，您仍会正常收到账号安全与核心账单邮件。",
  };
}

export async function listAppeals(signal?: AbortSignal): Promise<AppealItem[]> {
  const { data, error, response } = await apiClient.GET("/me/appeals", { signal });
  if (error || !data) throw toApiErr(response, error);
  return data.items;
}

export async function submitAppeal(action_id: string, detail: string): Promise<components["schemas"]["State"]> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/me/appeals", {
    params: { header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf } },
    body: { action_id, detail },
  });
  if (error || !data) throw toApiErr(response, error);
  return data;
}

// -------- 工作空间团队协作与治理 --------
export async function createWorkspace(name: string, slug: string): Promise<WorkspaceItem> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/workspaces", {
    params: { header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf } },
    body: { name, slug },
  });
  if (error || !data) throw toApiErr(response, error);
  return data;
}

export async function convertWorkspaceToTeam(wid: string, confirmation: string): Promise<JobData> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/workspaces/{wid}/convert", {
    params: {
      path: { wid },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
    body: { confirmation },
  });
  if (error || !data) throw toApiErr(response, error);
  return data;
}

export async function listMembers(wid: string, signal?: AbortSignal): Promise<MemberItem[]> {
  const { data, error, response } = await apiClient.GET("/workspaces/{wid}/members", {
    params: { path: { wid } },
    signal,
  });
  if (error || !data) throw toApiErr(response, error);
  return data.items;
}

export async function updateMemberRole(
  wid: string,
  memberId: string,
  role: "admin" | "member" | "viewer",
): Promise<MemberItem> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.PATCH("/workspaces/{wid}/members/{id}", {
    params: {
      path: { wid, id: memberId },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
    body: { role },
  });
  if (error || !data) throw toApiErr(response, error);
  return data;
}

export async function removeWorkspaceMember(wid: string, memberId: string): Promise<void> {
  const csrf = await ensureCsrf();
  const { error, response } = await apiClient.DELETE("/workspaces/{wid}/members/{id}", {
    params: {
      path: { wid, id: memberId },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
  });
  if (error) throw toApiErr(response, error);
}

export async function listInvitations(wid: string, signal?: AbortSignal): Promise<InvitationItem[]> {
  const { data, error, response } = await apiClient.GET("/workspaces/{wid}/invitations", {
    params: { path: { wid } },
    signal,
  });
  if (error || !data) throw toApiErr(response, error);
  return data.items;
}

export async function createInvitation(
  wid: string,
  email: string,
  role: "admin" | "member" | "viewer",
): Promise<InvitationItem> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/workspaces/{wid}/invitations", {
    params: {
      path: { wid },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
    body: { email, role },
  });
  if (error || !data) throw toApiErr(response, error);
  return data;
}

export async function resendInvitation(wid: string, id: string): Promise<void> {
  const csrf = await ensureCsrf();
  const { error, response } = await apiClient.POST("/workspaces/{wid}/invitations/{id}/resend", {
    params: {
      path: { wid, id },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
  });
  if (error) throw toApiErr(response, error);
}

export async function revokeInvitation(wid: string, id: string): Promise<void> {
  const csrf = await ensureCsrf();
  const { error, response } = await apiClient.DELETE("/workspaces/{wid}/invitations/{id}", {
    params: {
      path: { wid, id },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
  });
  if (error) throw toApiErr(response, error);
}

export async function acceptWorkspaceInvitation(token: string): Promise<WorkspaceItem> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/invitations/accept", {
    params: { header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf } },
    body: { token },
  });
  if (error || !data) throw toApiErr(response, error);
  return data;
}

export async function transferOwnership(wid: string, user_id: string): Promise<void> {
  const csrf = await ensureCsrf();
  const { error, response } = await apiClient.POST("/workspaces/{wid}/transfer", {
    params: {
      path: { wid },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
    body: { user_id },
  });
  if (error) throw toApiErr(response, error);
}

export async function acceptOwnershipTransfer(wid: string, token: string): Promise<void> {
  const csrf = await ensureCsrf();
  const { error, response } = await apiClient.POST("/workspaces/{wid}/transfer/accept", {
    params: {
      path: { wid },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
    body: { token },
  });
  if (error) throw toApiErr(response, error);
}

export async function closeWorkspace(wid: string, confirmation: string): Promise<JobData> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/workspaces/{wid}/close", {
    params: {
      path: { wid },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
    body: { confirmation },
  });
  if (error || !data) throw toApiErr(response, error);
  return data;
}

export async function listWorkspaceAudit(
  wid: string,
  cursor?: string,
  signal?: AbortSignal,
): Promise<{ items: AuditItem[]; next_cursor: string | null }> {
  const { data, error, response } = await apiClient.GET("/workspaces/{wid}/audit", {
    params: {
      path: { wid },
      query: { ...(cursor ? { cursor } : {}), limit: 20 },
    },
    signal,
  });
  if (error || !data) throw toApiErr(response, error);
  return data;
}

export async function editWorkspace(
  wid: string,
  input: { name: string },
): Promise<WorkspaceItem> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.PATCH("/workspaces/{wid}", {
    params: {
      path: { wid },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
    body: input,
  });
  if (error || !data) throw toApiErr(response, error);
  return data;
}
