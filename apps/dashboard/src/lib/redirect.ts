/**
 * 校验并规范化站内回跳路径，严格防止开放重定向与认证页死循环。
 */
export function safeNextPath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.includes("\\")) {
    return null;
  }
  if (/^\/(login|register)(\/|\?|$)/.test(trimmed)) {
    return null;
  }
  return trimmed;
}
