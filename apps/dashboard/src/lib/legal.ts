import type { PolicyItem } from "./api";

export const LEGAL_FETCH_TIMEOUT_MS = 12_000;

export type LegalDocKind = "terms" | "privacy";

export interface RequiredLegalDocs {
  terms: PolicyItem | null;
  privacy: PolicyItem | null;
  ready: boolean;
}

export interface LegalVersionSnapshot {
  termsId: string;
  privacyId: string;
}

export class LegalPolicyError extends Error {
  readonly code: "legal_timeout" | "legal_invalid_payload" | "legal_network" | "legal_unavailable";

  constructor(
    code: "legal_timeout" | "legal_invalid_payload" | "legal_network" | "legal_unavailable",
    message: string,
  ) {
    super(message);
    this.name = "LegalPolicyError";
    this.code = code;
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * 严格校验 /api/v1/legal 返回的 items 列表：
 * - 必须是数组且不含 null/非对象/坏成员；
 * - terms 与 privacy 必须均存在，且 id 与 version 均为非空字符串。
 */
export function parseLegalPolicies(list: unknown): PolicyItem[] {
  if (!Array.isArray(list)) {
    throw new LegalPolicyError(
      "legal_invalid_payload",
      "协议数据格式异常，请重新加载服务条款和隐私告知，已填写的内容将保留。",
    );
  }

  for (const item of list) {
    if (!item || typeof item !== "object" || typeof (item as { document?: unknown }).document !== "string") {
      throw new LegalPolicyError(
        "legal_invalid_payload",
        "协议列表包含无效记录，请重新加载服务条款和隐私告知，已填写的内容将保留。",
      );
    }
    const candidate = item as { id?: unknown; version?: unknown };
    if (candidate.id !== undefined && !isNonEmptyString(candidate.id)) {
      throw new LegalPolicyError(
        "legal_invalid_payload",
        "协议记录缺少有效标识，请重新加载服务条款和隐私告知，已填写的内容将保留。",
      );
    }
    if (candidate.version !== undefined && !isNonEmptyString(candidate.version)) {
      throw new LegalPolicyError(
        "legal_invalid_payload",
        "协议记录缺少有效版本号，请重新加载服务条款和隐私告知，已填写的内容将保留。",
      );
    }
  }

  const typed = list as PolicyItem[];
  const { terms, privacy, ready } = extractRequiredLegalDocs(typed);
  if (!ready || !terms || !privacy) {
    throw new LegalPolicyError(
      "legal_invalid_payload",
      "缺少生效中的服务条款或隐私告知版本，请重新加载协议，已填写的内容将保留。",
    );
  }

  return typed;
}

/** 提取注册/结账必需的 terms 与 privacy 文档，并判断是否均具有非空 id 与 version */
export function extractRequiredLegalDocs(policies: readonly PolicyItem[] | null | undefined): RequiredLegalDocs {
  if (!Array.isArray(policies)) {
    return { terms: null, privacy: null, ready: false };
  }
  const terms =
    policies.find(
      (item) =>
        item &&
        item.document === "terms" &&
        isNonEmptyString(item.id) &&
        isNonEmptyString(item.version),
    ) ?? null;
  const privacy =
    policies.find(
      (item) =>
        item &&
        item.document === "privacy" &&
        isNonEmptyString(item.id) &&
        isNonEmptyString(item.version),
    ) ?? null;
  return {
    terms,
    privacy,
    ready: Boolean(terms && privacy),
  };
}

/** 提取用于比对版本变化的快照 */
export function toLegalVersionSnapshot(
  policies: readonly PolicyItem[] | null | undefined,
): LegalVersionSnapshot | null {
  const { terms, privacy, ready } = extractRequiredLegalDocs(policies);
  if (!ready || !terms || !privacy) return null;
  return {
    termsId: terms.id.trim(),
    privacyId: privacy.id.trim(),
  };
}

/** 判断重试加载后的协议版本（terms.id 或 privacy.id）是否与先前版本不一致 */
export function hasLegalVersionChanged(
  prev: LegalVersionSnapshot | null | undefined,
  next: LegalVersionSnapshot | null | undefined,
): boolean {
  if (!prev || !next) return false;
  return prev.termsId !== next.termsId || prev.privacyId !== next.privacyId;
}

/** 将协议请求失败归类为面向用户的简体中文提示，绝不暴露英文原始堆栈 */
export function classifyLegalFetchError(err: unknown): string {
  if (err instanceof LegalPolicyError) {
    return err.message;
  }

  const name =
    err && typeof err === "object" && typeof (err as { name?: unknown }).name === "string"
      ? (err as { name: string }).name
      : "";
  const code =
    err && typeof err === "object" && typeof (err as { code?: unknown }).code === "string"
      ? (err as { code: string }).code
      : "";
  const status =
    err && typeof err === "object" && typeof (err as { status?: unknown }).status === "number"
      ? (err as { status: number }).status
      : 0;
  const rawMessage =
    err && typeof err === "object" && typeof (err as { message?: unknown }).message === "string"
      ? (err as { message: string }).message
      : "";

  if (code === "legal_timeout" || name === "AbortError" || name === "TimeoutError" || status === 408 || status === 504) {
    return "加载协议超时，请检查网络后点击“重新加载协议”，已填写的内容将保留。";
  }

  if (status === 503 || status === 502) {
    return "协议服务暂时不可用（503），请稍后点击“重新加载协议”，已填写的内容将保留。";
  }

  if (status >= 500) {
    return "协议服务暂时出现异常，请稍后点击“重新加载协议”，已填写的内容将保留。";
  }

  if (
    name === "TypeError" ||
    /failed to fetch|networkerror|load failed|network request failed/i.test(rawMessage)
  ) {
    return "网络连接异常，无法获取服务条款和隐私告知，请检查网络后重试，已填写的内容将保留。";
  }

  if (code === "legal_invalid_payload") {
    return "缺少有效的协议版本，请重新加载服务条款和隐私告知，已填写的内容将保留。";
  }

  return "暂时无法加载服务条款和隐私告知，请点击“重新加载协议”重试，已填写的内容将保留。";
}
