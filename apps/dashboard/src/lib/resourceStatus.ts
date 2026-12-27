import type { StatusBadgeProps } from "@linketic/ui";
import type { ResourceItem } from "./api";

export interface ResourceStatusMeta {
  tone: NonNullable<StatusBadgeProps["tone"]>;
  icon: NonNullable<StatusBadgeProps["icon"]>;
  label: string;
  reason?: string;
  /** 仅当服务端明确返回 approved + active 时才允许作为可分发公开短链复制 */
  publiclyShareable: boolean;
}

/**
 * 仅将服务端返回的状态映射为简体中文视觉徽标。
 * 绝不基于前端假设放行分发或覆盖平台限制。
 */
export function getResourceStatusMeta(
  resource: Pick<ResourceItem, "status" | "review" | "effective_status">,
): ResourceStatusMeta {
  if (resource.status === "deleted") {
    return {
      tone: "neutral",
      icon: "blocked",
      label: "已移入回收站",
      reason: "不对外分发",
      publiclyShareable: false,
    };
  }

  if (resource.review === "blocked") {
    return {
      tone: "danger",
      icon: "danger",
      label: "安全拦截",
      reason: "未通过审核，禁止分发",
      publiclyShareable: false,
    };
  }

  if (resource.review === "error") {
    return {
      tone: "warn",
      icon: "warn",
      label: "审核异常",
      reason: "保持未发布，请稍后重试",
      publiclyShareable: false,
    };
  }

  if (resource.review === "pending") {
    return {
      tone: "warn",
      icon: "pending",
      label: "安全审核中",
      reason: "通过前尚不可公开访问",
      publiclyShareable: false,
    };
  }

  if (resource.status === "paused") {
    return {
      tone: "neutral",
      icon: "paused",
      label: "已暂停",
      reason: "访客将看到暂停提示页",
      publiclyShareable: false,
    };
  }

  if (resource.status === "active" && resource.review === "approved") {
    if (resource.effective_status && resource.effective_status !== "active") {
      return {
        tone: "warn",
        icon: "warn",
        label: "暂未生效",
        reason: translateEffectiveStatus(resource.effective_status),
        publiclyShareable: false,
      };
    }
    return {
      tone: "ok",
      icon: "ok",
      label: "可公开访问",
      publiclyShareable: true,
    };
  }

  return {
    tone: "neutral",
    icon: "info",
    label: "草稿",
    reason: "尚未发布",
    publiclyShareable: false,
  };
}

function translateEffectiveStatus(code: string): string {
  switch (code) {
    case "expired":
      return "已过有效期";
    case "scheduled":
      return "尚未到达生效时间";
    case "domain_inactive":
      return "关联域名暂不可用";
    case "quota_exceeded":
    case "click_limit_reached":
    case "limit_reached":
      return "已达访问上限";
    case "exhausted":
      return "已达访问上限或已销毁";
    case "burned":
      return "阅后即焚已销毁";
    case "paused":
      return "已暂停";
    case "pending_review":
      return "安全审核中";
    case "blocked":
      return "已被平台限制";
    default:
      return code;
  }
}

export function normalizeSlugPreview(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "");
}

export function formatRoleLabel(role: string): string {
  switch (role) {
    case "owner":
      return "所有者";
    case "admin":
      return "管理员";
    case "member":
      return "成员";
    case "viewer":
      return "只读";
    default:
      return role;
  }
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(d);
}
