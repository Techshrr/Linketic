import { expect, test, type BrowserContext } from "@playwright/test";
import {
  logoutStaffSession,
  readStaffCsrfCookie,
  resolveStaffCsrfToken,
  safeLogoutStaffInFinally,
} from "./helpers/staffSession";

const ADMIN_URL = (process.env.LINKETIC_ADMIN_URL ?? "http://127.0.0.1:5174").replace(/\/+$/, "");
const STAFF_EMAIL = process.env.STAFF_E2E_EMAIL ?? "";
const STAFF_PASSWORD = process.env.STAFF_E2E_PASSWORD ?? "";
const STAFF_DEV_ROLE = process.env.STAFF_E2E_DEV_ROLE ?? "super_admin";
const PROTECTED_PATH = "/api/v1/staff/me";

async function fillBuiltinCaptchaIfPresent(context: BrowserContext, baseUrl: string) {
  const cfgRes = await context.request.get(`${baseUrl}/staff/auth/captcha/config`, {
    headers: { Accept: "application/json" },
  });
  if (!cfgRes.ok()) return undefined;
  const cfg = (await cfgRes.json()) as { enabled?: boolean; provider?: string };
  if (!cfg.enabled || cfg.provider !== "builtin") return undefined;

  const csrf = await resolveStaffCsrfToken(context, baseUrl);
  const chRes = await context.request.post(`${baseUrl}/staff/auth/captcha/challenge`, {
    headers: { Accept: "application/json", "Content-Type": "application/json", "X-CSRF-Token": csrf },
    data: { scene: "staff_login" },
  });
  if (!chRes.ok()) return undefined;
  const ch = (await chRes.json()) as { challenge_id?: string; image_data_url?: string };
  const raw = Buffer.from(
    (ch.image_data_url ?? "").replace(/^data:image\/svg\+xml;base64,/, ""),
    "base64",
  ).toString("utf8");
  const code = [...raw.matchAll(/>([A-Z0-9])<\/text>/g)].map((m) => m[1]).join("");
  if (!ch.challenge_id || !code) return undefined;
  return { provider: "builtin", token: code, challenge_id: ch.challenge_id };
}

async function loginStaffContext(context: BrowserContext, baseUrl: string): Promise<string> {
  const csrf = await resolveStaffCsrfToken(context, baseUrl);
  const bootRes = await context.request.get(`${baseUrl}/staff/auth/bootstrap`, {
    headers: { Accept: "application/json" },
  });
  const boot = (await bootRes.json()) as { dev_login_enabled?: boolean };

  if (STAFF_EMAIL && STAFF_PASSWORD) {
    const captcha = await fillBuiltinCaptchaIfPresent(context, baseUrl);
    const loginRes = await context.request.post(`${baseUrl}/staff/auth/login`, {
      headers: { Accept: "application/json", "Content-Type": "application/json", "X-CSRF-Token": csrf },
      data: {
        email: STAFF_EMAIL,
        password: STAFF_PASSWORD,
        ...(captcha ? { captcha } : {}),
      },
    });
    expect(loginRes.status(), "员工账密登录失败").toBe(200);
    return resolveStaffCsrfToken(context, baseUrl);
  }

  if (boot.dev_login_enabled) {
    const devRes = await context.request.post(`${baseUrl}/staff/auth/dev-login`, {
      headers: { Accept: "application/json", "Content-Type": "application/json", "X-CSRF-Token": csrf },
      data: { role: STAFF_DEV_ROLE },
    });
    expect(devRes.status(), "本地员工模拟登录失败").toBe(200);
    return resolveStaffCsrfToken(context, baseUrl);
  }

  throw new Error("未配置 STAFF_E2E_EMAIL/STAFF_E2E_PASSWORD 且目标环境已禁用 dev-login");
}

test.describe("v1.1.4 员工退出清理与双会话隔离", () => {
  test("正向：同上下文 CSRF 真实退出返 200，旧会话返 401，同账号另一合法会话仍 200", async ({
    browser,
  }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop-1440", "API 会话隔离用例仅在桌面项目执行一次");
    test.skip(
      process.env.RUN_LIVE_STAFF_E2E !== "1" && !STAFF_EMAIL,
      "未启用 RUN_LIVE_STAFF_E2E=1（联调时由真实隔离后端验证）",
    );

    const ctxA = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const ctxB = await browser.newContext({ viewport: { width: 1440, height: 900 } });

    try {
      await loginStaffContext(ctxA, ADMIN_URL);
      await loginStaffContext(ctxB, ADMIN_URL);

      // 确认两条合法会话均可访问受保护接口
      const beforeA = await ctxA.request.get(`${ADMIN_URL}${PROTECTED_PATH}`, {
        headers: { Accept: "application/json" },
      });
      const beforeB = await ctxB.request.get(`${ADMIN_URL}${PROTECTED_PATH}`, {
        headers: { Accept: "application/json" },
      });
      expect(beforeA.status(), "会话 A 退出前应返回 200").toBe(200);
      expect(beforeB.status(), "会话 B 退出前应返回 200").toBe(200);

      // 同上下文读取真实员工 CSRF Cookie
      const csrfCookieA = await readStaffCsrfCookie(ctxA, ADMIN_URL);
      expect(csrfCookieA, "会话 A 必须存在员工 CSRF Cookie").toBeTruthy();

      // 退出会话 A：断言返回 200（若为 403 直接抛错判失败）
      await logoutStaffSession(ctxA, ADMIN_URL, {
        csrfToken: csrfCookieA as string,
        label: "session-A-logout",
      });

      // 旧会话 A 再次访问受保护接口必须返回 401
      const afterA = await ctxA.request.get(`${ADMIN_URL}${PROTECTED_PATH}`, {
        headers: { Accept: "application/json" },
      });
      expect(afterA.status(), "已退出旧会话 A 访问受保护接口必须返回 401").toBe(401);

      // 同账号另一条合法会话 B 必须仍返回 200
      const afterB = await ctxB.request.get(`${ADMIN_URL}${PROTECTED_PATH}`, {
        headers: { Accept: "application/json" },
      });
      expect(afterB.status(), "同账号另一条合法会话 B 应保持 200").toBe(200);
    } finally {
      // finally 兜底清理会话 B（若清理返 403 判测试失败）
      await safeLogoutStaffInFinally(ctxB, ADMIN_URL, {
        label: "session-B-finally-cleanup",
        protectedPath: PROTECTED_PATH,
      });
      await ctxA.close();
      await ctxB.close();
    }
  });

  test("反向（单列预期 403）：缺失或错误 CSRF 调员工退出返 403 且不误杀会话", async ({
    browser,
  }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop-1440", "API 反向 CSRF 用例仅在桌面项目执行一次");
    test.skip(
      process.env.RUN_LIVE_STAFF_E2E !== "1" && !STAFF_EMAIL,
      "未启用 RUN_LIVE_STAFF_E2E=1（联调时由真实隔离后端验证）",
    );

    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    try {
      await loginStaffContext(ctx, ADMIN_URL);

      // 显式预期 403：不带正确员工 CSRF 调用退出接口
      const badLogout = await ctx.request.post(`${ADMIN_URL}/api/v1/staff/logout`, {
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-CSRF-Token": "invalid-csrf-token-negative-test",
        },
        data: {},
      });
      expect(badLogout.status(), "错误 CSRF 调退出接口应被拒绝并返回 403").toBe(403);

      // 原会话仍应有效
      const stillAlive = await ctx.request.get(`${ADMIN_URL}${PROTECTED_PATH}`, {
        headers: { Accept: "application/json" },
      });
      expect(stillAlive.status(), "被 CSRF 拦截后原会话仍应保持 200").toBe(200);
    } finally {
      // 正确清理必须返回 200（403 会直接判失败）
      await safeLogoutStaffInFinally(ctx, ADMIN_URL, {
        label: "negative-test-finally-cleanup",
        protectedPath: PROTECTED_PATH,
      });
      await ctx.close();
    }
  });
});
