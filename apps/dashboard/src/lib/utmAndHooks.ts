/**
 * UTM 五字段配置、游标分页去重合并与 Webhook 投递状态映射工具（纯函数，无框架依赖）。
 */

export interface UtmFieldsLike {
  source?: string;
  medium?: string;
  campaign?: string;
  term?: string;
  content?: string;
}

export interface UtmFormValues {
  source: string;
  medium: string;
  campaign: string;
  term: string;
  content: string;
}

export type HookDeliveryStatus = "delivered" | "retrying" | "failed" | "suppressed";

export interface HookDeliverySummary {
  event_id: string;
  event: string;
  status: HookDeliveryStatus;
  http_status: number | null;
  attempts: number;
  next_at: string | null;
  finished_at: string | null;
  created_at: string;
}

export type StatusToneLike = "neutral" | "brand" | "ok" | "warn" | "danger";
export type StatusIconLike = "ok" | "warn" | "danger" | "pending" | "paused" | "blocked" | "info";

export interface HookEndpointStatusMeta {
  tone: StatusToneLike;
  icon: StatusIconLike;
  label: string;
}

export interface GlobalDeliveryBannerMeta {
  tone: "ok" | "warn" | "info";
  title: string;
  description: string;
}

export interface HookDeliveryDisplayMeta {
  tone: StatusToneLike;
  headline: string;
  detail: string;
}

export function createEmptyUtmForm(): UtmFormValues {
  return {
    source: "",
    medium: "",
    campaign: "",
    term: "",
    content: "",
  };
}

/**
 * 将已有模板或资源的 UTM 对象转为完整五项表单值；未设置的字段统一置空，避免旧输入残留。
 */
export function utmFormFromFields(fields?: UtmFieldsLike | null): UtmFormValues {
  return {
    source: typeof fields?.source === "string" ? fields.source : "",
    medium: typeof fields?.medium === "string" ? fields.medium : "",
    campaign: typeof fields?.campaign === "string" ? fields.campaign : "",
    term: typeof fields?.term === "string" ? fields.term : "",
    content: typeof fields?.content === "string" ? fields.content : "",
  };
}

/**
 * 读取全部五个 UTM 字段，裁剪首尾空白并仅输出非空项。
 */
export function buildUtmFields(form: UtmFormValues): UtmFieldsLike {
  const out: UtmFieldsLike = {};
  const source = form.source.trim();
  const medium = form.medium.trim();
  const campaign = form.campaign.trim();
  const term = form.term.trim();
  const content = form.content.trim();
  if (source) out.source = source;
  if (medium) out.medium = medium;
  if (campaign) out.campaign = campaign;
  if (term) out.term = term;
  if (content) out.content = content;
  return out;
}

export function hasAnyUtmField(fields?: UtmFieldsLike | null): boolean {
  if (!fields) return false;
  return Boolean(
    fields.source?.trim() ||
      fields.medium?.trim() ||
      fields.campaign?.trim() ||
      fields.term?.trim() ||
      fields.content?.trim(),
  );
}

/**
 * 以现有 routing_rules 为底做浅拷贝合并，更新/剔除 utm（以及可选的到期兜底地址与状态码），
 * 避免保存访问策略时误删 social_og、passthrough_keys、geo_targets 等其他字段。
 */
export function mergeRoutingRulesUtm(
  existing: Record<string, unknown> | null | undefined,
  form: UtmFormValues,
  options?: {
    httpStatus?: 302 | 307;
    fallbackUrl?: string;
  },
): Record<string, unknown> {
  const base: Record<string, unknown> = existing ? { ...existing } : {};
  delete base.utm;

  if (options?.httpStatus !== undefined) {
    base.http_status = options.httpStatus;
  }
  if (options && "fallbackUrl" in options) {
    const trimmedFallback = (options.fallbackUrl ?? "").trim();
    if (trimmedFallback) {
      base.expiration_fallback_url = trimmedFallback;
    } else {
      delete base.expiration_fallback_url;
    }
  }

  const utmFields = buildUtmFields(form);
  if (hasAnyUtmField(utmFields)) {
    base.utm = utmFields;
  }
  return base;
}

/**
 * 按首次出现的顺序基于 id 去重，防止游标翻页并发或删除补位造成重复渲染。
 */
export function dedupeById<T extends { id: string }>(items: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

export function flattenPagesById<T extends { id: string }>(
  pages: ReadonlyArray<{ items?: readonly T[] | null } | undefined> | undefined,
): T[] {
  if (!pages || pages.length === 0) return [];
  const merged: T[] = [];
  for (const page of pages) {
    if (page?.items && Array.isArray(page.items)) {
      merged.push(...page.items);
    }
  }
  return dedupeById(merged);
}

/**
 * 统一「已加载」计数文案，避免将当前分页窗口长度误标为全量总数。
 */
export function formatLoadedCountLabel(
  count: number,
  unit: string,
  hasNextPage: boolean,
): string {
  return hasNextPage ? `已加载 ${count} ${unit}（还有更多）` : `已加载 ${count} ${unit}`;
}

export function getGlobalDeliveryEnabled(
  pages: ReadonlyArray<{ delivery_enabled?: boolean } | undefined> | undefined,
): boolean | undefined {
  if (!pages || pages.length === 0) return undefined;
  for (let i = pages.length - 1; i >= 0; i -= 1) {
    const val = pages[i]?.delivery_enabled;
    if (typeof val === "boolean") return val;
  }
  return undefined;
}

export function getGlobalDeliveryBannerMeta(
  deliveryEnabled: boolean | undefined,
): GlobalDeliveryBannerMeta {
  if (deliveryEnabled === false) {
    return {
      tone: "warn",
      title: "系统投递关闭",
      description:
        "可保存订阅配置，但系统当前不会向外发送事件；重新开启后不会群发历史事件。",
    };
  }
  if (deliveryEnabled === true) {
    return {
      tone: "ok",
      title: "系统投递已启用",
      description: "当前处于可投递状态，已启用的回调端点将按订阅接收实时事件。",
    };
  }
  return {
    tone: "info",
    title: "投递状态未知",
    description: "投递状态未知（请确认服务已升级），暂无法确认系统当前是否向外发送事件。",
  };
}

export function getHookEndpointStatusMeta(
  active: boolean,
  deliveryEnabled: boolean | undefined,
): HookEndpointStatusMeta {
  if (!active) {
    return { tone: "neutral", icon: "paused", label: "已停用" };
  }
  if (deliveryEnabled === true) {
    return { tone: "ok", icon: "ok", label: "可投递" };
  }
  if (deliveryEnabled === false) {
    return { tone: "warn", icon: "warn", label: "已保存订阅 · 系统投递关闭" };
  }
  return { tone: "neutral", icon: "info", label: "已保存订阅" };
}

export function formatHookDeliverySummary(
  delivery: HookDeliverySummary | null | undefined,
  formatEventName: (event: string) => string,
  formatTime: (iso: string) => string,
): HookDeliveryDisplayMeta {
  if (!delivery) {
    return {
      tone: "neutral",
      headline: "尚无投递记录",
      detail: "",
    };
  }

  const eventLabel = formatEventName(delivery.event);
  const statusPart =
    typeof delivery.http_status === "number" ? `HTTP ${delivery.http_status}` : null;
  const attemptsPart =
    typeof delivery.attempts === "number" ? `尝试 ${delivery.attempts} 次` : null;

  switch (delivery.status) {
    case "delivered": {
      const timeIso = delivery.finished_at ?? delivery.created_at;
      const parts = [eventLabel, statusPart, attemptsPart, timeIso ? formatTime(timeIso) : null].filter(Boolean);
      return {
        tone: "ok",
        headline: "最近投递成功",
        detail: parts.join(" · "),
      };
    }
    case "retrying": {
      const nextPart = delivery.next_at ? `下次重试 ${formatTime(delivery.next_at)}` : null;
      const parts = [eventLabel, statusPart, attemptsPart, nextPart].filter(Boolean);
      return {
        tone: "warn",
        headline: "等待重试中",
        detail: parts.join(" · "),
      };
    }
    case "failed": {
      const timeIso = delivery.finished_at ?? delivery.created_at;
      const endPart = timeIso ? `结束于 ${formatTime(timeIso)}` : null;
      const parts = [eventLabel, statusPart, attemptsPart, endPart].filter(Boolean);
      return {
        tone: "danger",
        headline: "投递失败（已达上限）",
        detail: parts.join(" · "),
      };
    }
    case "suppressed": {
      const timeIso = delivery.finished_at ?? delivery.created_at;
      const parts = [eventLabel, timeIso ? formatTime(timeIso) : null].filter(Boolean);
      return {
        tone: "warn",
        headline: "系统投递关闭未外发",
        detail: parts.join(" · "),
      };
    }
  }
}
