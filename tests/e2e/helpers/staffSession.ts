import { expect, type APIResponse, type BrowserContext } from "@playwright/test";

export const STAFF_CSRF_COOKIE_NAMES = ["__Host-lk-staff-csrf", "lk_staff_csrf"] as const;
export const STAFF_SESSION_COOKIE_NAMES = ["__Host-lk-staff", "lk_dev_staff", "lk_staff_session"] as const;

/**
 * 从当前员工浏览器上下文读取真实员工 CSRF Cookie（优先生产 __Host-lk-staff-csrf，兼容本地 lk_staff_csrf）。
 */
export async function readStaffCsrfCookie(
  context: BrowserContext,
  baseUrl: string,
): Promise<string | null> {
  const cookies = await context.cookies(baseUrl);
  for (const name of STAFF_CSRF_COOKIE_NAMES) {
    const hit = cookies.find((c) => c.name === name && c.value.length > 0);
    if (hit) return hit.value;
  }
  return null;
}

/**
 * 在同上下文中读取员工 CSRF Token（Cookie 优先，缺失时回退 /staff/auth/bootstrap 返回值）。
 */
export async function resolveStaffCsrfToken(
  context: BrowserContext,
  baseUrl: string,
): Promise<string> {
  const fromCookie = await readStaffCsrfCookie(context, baseUrl);
  if (fromCookie) return fromCookie;

  const bootRes = await context.request.get(`${baseUrl}/staff/auth/bootstrap`, {
    headers: { Accept: "application/json" },
  });
  expect(bootRes.status(), "读取 /staff/auth/bootstrap 获取员工 CSRF 失败").toBe(200);
  const boot = (await bootRes.json()) as { csrf?: string };
  expect(boot.csrf, "员工 bootstrap 未返回有效 CSRF 令牌").toBeTruthy();
  return boot.csrf as string;
}

/**
 * 退出当前上下文的员工会话。
 * 严格红线：清理若返回 403（例如误用客户 CSRF、缺失 CSRF 或越权上下文），立即判定测试失败，禁止吞错。
 */
export async function logoutStaffSession(
  context: BrowserContext,
  baseUrl: string,
  options?: { csrfToken?: string; label?: string },
): Promise<APIResponse> {
  const label = options?.label ?? "staff-logout";
  const csrf = options?.csrfToken ?? (await resolveStaffCsrfToken(context, baseUrl));
  const res = await context.request.post(`${baseUrl}/api/v1/staff/logout`, {
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "X-CSRF-Token": csrf,
    },
    data: {},
  });

  if (res.status() === 403) {
    const body = await res.text().catch(() => "");
    throw new Error(`[${label}] 员工退出清理返回 403 Forbidden（疑似 CSRF/Cookie 上下文不匹配）：${body}`);
  }
  expect(res.status(), `[${label}] 员工退出接口必须返回 200`).toBe(200);
  return res;
}

/**
 * 在 finally 中安全清理员工会话并校验无 403。
 */
export async function safeLogoutStaffInFinally(
  context: BrowserContext,
  baseUrl: string,
  options?: { label?: string; protectedPath?: string },
): Promise<void> {
  const hasSessionCookie = (await context.cookies(baseUrl)).some((c) =>
    (STAFF_SESSION_COOKIE_NAMES as readonly string[]).includes(c.name) && c.value.length > 0,
  );
  if (!hasSessionCookie) return;
  await logoutStaffSession(context, baseUrl, { label: options?.label });
  if (options?.protectedPath) {
    const check = await context.request.get(`${baseUrl}${options.protectedPath}`, {
      headers: { Accept: "application/json" },
    });
    expect(check.status(), `[${options.label ?? "staff-logout"}] 退出后旧会话访问受保护接口必须返回 401`).toBe(401);
  }
}
