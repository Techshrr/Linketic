import { expect, test } from "@playwright/test";

const DASH_URL = process.env.LINKETIC_DASHBOARD_URL ?? "http://127.0.0.1:5173";
const ADMIN_URL = process.env.LINKETIC_ADMIN_URL ?? "http://127.0.0.1:5174";
const GIS_SCRIPT_URL = "https://accounts.google.com/gsi/client";

test.describe("v1.1.2 复查修复专项 E2E", () => {
  test("安全页直达刷新绑定 Google：首轮脚本失败 -> 重试加载 -> 渲染按钮 -> 绑定成功并刷新列表", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    let googleLinked = false;
    let gisAttempts = 0;
    let capturedCredentialTx = "";
    let capturedCredentialEntry = "";
    const serverNonce = "nonce-link-v112-001";
    const serverTx = "tx-link-v112-001";

    await page.route("**/api/v1/auth/bootstrap", (r) =>
      r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ authenticated: true, csrf: "csrf-v112" }),
      }),
    );
    await page.route("**/api/v1/csrf", (r) =>
      r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ csrf_token: "csrf-v112" }),
      }),
    );
    await page.route("**/api/v1/meta", (r) =>
      r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          version: "1.1.2",
          allow_registration: true,
          min_password_length: 8,
          auth_mode: "live",
          google_enabled: true,
          google_client_id: "client-v112.apps.googleusercontent.com",
          enable_google_onetap: true,
        }),
      }),
    );
    await page.route("**/api/v1/me", (r) =>
      r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          id: "u-v112-1",
          email: "demo@linketic.test",
          display_name: "测试用户",
          time_zone: "Asia/Shanghai",
          mfa: false,
          methods: googleLinked ? ["password", "google"] : ["password"],
        }),
      }),
    );
    await page.route("**/api/v1/workspaces*", (r) =>
      r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          items: [
            {
              id: "ws-v112-1",
              slug: "demo-space",
              name: "测试空间",
              role: "owner",
              kind: "personal",
            },
          ],
        }),
      }),
    );
    await page.route("**/api/v1/me/sessions*", (r) =>
      r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          items: [
            {
              id: "sess-1",
              device: "Chrome Desktop",
              current: true,
              seen_at: "2026-12-26T12:00:00Z",
              expires_at: "2027-01-25T12:00:00Z",
            },
          ],
        }),
      }),
    );
    await page.route("**/api/v1/auth/social/start", async (r) => {
      await r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          transaction: serverTx,
          nonce: serverNonce,
          authorization_url: "",
          expires_in: 300,
        }),
      });
    });
    await page.route("**/api/v1/auth/google/credential", async (r) => {
      const body = (r.request().postDataJSON() ?? {}) as {
        transaction?: string;
        credential?: string;
        entry?: string;
      };
      capturedCredentialTx = body.transaction ?? "";
      capturedCredentialEntry = body.entry ?? "";
      googleLinked = true;
      await r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ next: "complete", csrf: "csrf-v112-2" }),
      });
    });
    await page.route(GIS_SCRIPT_URL, async (r) => {
      gisAttempts += 1;
      if (gisAttempts === 1) {
        await r.abort("failed");
        return;
      }
      const scriptBody = `
        window.__gisLinkInit = null;
        window.google = {
          accounts: {
            id: {
              initialize(cfg) {
                window.__gisLinkInit = cfg;
              },
              renderButton(el) {
                const btn = document.createElement("button");
                btn.type = "button";
                btn.textContent = "Google 授权绑定（测试替身）";
                btn.setAttribute("data-testid", "stub-google-gis-btn");
                btn.addEventListener("click", () => {
                  if (window.__gisLinkInit && typeof window.__gisLinkInit.callback === "function") {
                    window.__gisLinkInit.callback({ credential: "stub-id-token-v112", select_by: "btn" });
                  }
                });
                el.appendChild(btn);
              },
              prompt() {}
            }
          }
        };
      `;
      await r.fulfill({
        status: 200,
        contentType: "application/javascript",
        body: scriptBody,
      });
    });

    // 直接访问安全页并强制刷新页面
    await page.goto(`${DASH_URL}/account/security`, { waitUntil: "networkidle" });
    await page.reload({ waitUntil: "networkidle" });
    await expect(page.getByRole("button", { name: "绑定 Google" })).toBeVisible();

    // 点击「绑定 Google」-> 首轮 GIS 脚本失败 -> 展示错误提示与「重试加载」按钮
    await page.getByRole("button", { name: "绑定 Google" }).click();
    await expect(page.getByTestId("google-link-panel")).toBeVisible();
    await expect(page.getByRole("button", { name: "重试加载" })).toBeVisible();
    await expect(page.getByText(/加载失败/)).toBeVisible();
    expect(gisAttempts).toBe(1);

    // 点击「重试加载」-> 第二轮脚本成功加载并渲染 Google 按钮
    await page.getByRole("button", { name: "重试加载" }).click();
    const stubBtn = page.getByTestId("stub-google-gis-btn");
    await expect(stubBtn).toBeVisible();
    expect(gisAttempts).toBe(2);

    const initMeta = await page.evaluate(() => {
      const cfg = (
        window as unknown as {
          __gisLinkInit?: { client_id?: string; nonce?: string };
        }
      ).__gisLinkInit;
      return { client_id: cfg?.client_id ?? "", nonce: cfg?.nonce ?? "" };
    });
    expect(initMeta.client_id).toBe("client-v112.apps.googleusercontent.com");
    expect(initMeta.nonce).toBe(serverNonce);

    // 点击模拟 Google 授权按钮 -> 提交凭据 -> 刷新列表展示「解绑 Google」
    await stubBtn.click();
    await expect(page.getByText("已成功绑定 Google 登录方式。")).toBeVisible();
    await expect(page.getByRole("button", { name: "解绑 Google" })).toBeVisible();
    await expect(page.getByTestId("google-link-panel")).toHaveCount(0);
    expect(capturedCredentialTx).toBe(serverTx);
    expect(capturedCredentialEntry).toBe("button");
    expect(pageErrors).toEqual([]);
  });

  test("安全页取消绑定 Google：干净关闭面板并恢复按钮", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await page.route("**/api/v1/auth/bootstrap", (r) =>
      r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ authenticated: true, csrf: "csrf-cancel" }),
      }),
    );
    await page.route("**/api/v1/csrf", (r) =>
      r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ csrf_token: "csrf-cancel" }),
      }),
    );
    await page.route("**/api/v1/meta", (r) =>
      r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          version: "1.1.2",
          auth_mode: "live",
          google_enabled: true,
          google_client_id: "client-v112.apps.googleusercontent.com",
        }),
      }),
    );
    await page.route("**/api/v1/me", (r) =>
      r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          id: "u-v112-2",
          email: "cancel@linketic.test",
          display_name: "取消测试",
          time_zone: "Asia/Shanghai",
          mfa: false,
          methods: ["password"],
        }),
      }),
    );
    await page.route("**/api/v1/workspaces*", (r) =>
      r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: [] }) }),
    );
    await page.route("**/api/v1/me/sessions*", (r) =>
      r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: [] }) }),
    );
    await page.route("**/api/v1/auth/social/start", (r) =>
      r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          transaction: "tx-cancel-1",
          nonce: "nonce-cancel-1",
          authorization_url: "",
          expires_in: 300,
        }),
      }),
    );
    await page.route(GIS_SCRIPT_URL, (r) =>
      r.fulfill({
        status: 200,
        contentType: "application/javascript",
        body: `
          window.google = {
            accounts: {
              id: {
                initialize() {},
                renderButton(el) { el.innerHTML = '<button type="button">Google 取消替身</button>'; },
                prompt() {}
              }
            }
          };
        `,
      }),
    );

    await page.goto(`${DASH_URL}/account/security`, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "绑定 Google" }).click();
    await expect(page.getByTestId("google-link-panel")).toBeVisible();
    await page.getByRole("button", { name: "取消绑定" }).click();
    await expect(page.getByTestId("google-link-panel")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "绑定 Google" })).toBeEnabled();
    await expect(page.getByText("已取消 Google 绑定事务。")).toBeVisible();
    expect(pageErrors).toEqual([]);
  });

  test("登录页回归：GIS One Tap 初始化、老用户登录进入 MFA 入口", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await page.route("**/api/v1/auth/bootstrap", (r) =>
      r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ authenticated: false, csrf: "csrf-login" }),
      }),
    );
    await page.route("**/api/v1/csrf", (r) =>
      r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ csrf_token: "csrf-login" }),
      }),
    );
    await page.route("**/api/v1/meta", (r) =>
      r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          version: "1.1.2",
          allow_registration: false,
          min_password_length: 8,
          auth_mode: "live",
          google_enabled: true,
          google_client_id: "client-v112.apps.googleusercontent.com",
          enable_google_onetap: true,
        }),
      }),
    );
    await page.route("**/api/v1/auth/captcha/config*", (r) =>
      r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ provider: "none", enabled: false }),
      }),
    );
    await page.route("**/api/v1/auth/social/start", (r) =>
      r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          transaction: "tx-login-1",
          nonce: "nonce-login-1",
          authorization_url: "",
          expires_in: 300,
        }),
      }),
    );
    await page.route("**/api/v1/auth/login", (r) =>
      r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ next: "mfa", challenge: "chal-mfa-1" }),
      }),
    );
    await page.route(GIS_SCRIPT_URL, (r) =>
      r.fulfill({
        status: 200,
        contentType: "application/javascript",
        body: `
          window.__loginGisEvents = [];
          window.google = {
            accounts: {
              id: {
                initialize(cfg) {
                  window.__loginGisEvents.push("init:" + (cfg.nonce || ""));
                },
                renderButton(el) {
                  window.__loginGisEvents.push("render");
                  el.innerHTML = '<button type="button">Google 登录替身</button>';
                },
                prompt() {
                  window.__loginGisEvents.push("prompt");
                }
              }
            }
          };
        `,
      }),
    );

    await page.goto(`${DASH_URL}/login`, { waitUntil: "networkidle" });
    await page.waitForTimeout(300);
    const gisEvents = await page.evaluate(
      () => (window as unknown as { __loginGisEvents?: string[] }).__loginGisEvents ?? [],
    );
    expect(gisEvents).toContain("init:nonce-login-1");
    expect(gisEvents).toContain("render");
    expect(gisEvents).toContain("prompt");

    // 老用户邮箱密码登录触发 MFA 视图
    await page.locator('input[type="email"]').fill("old-user@linketic.test");
    await page.locator('input[type="password"]').fill("StrongPass#123");
    await page.getByRole("button", { name: "登录控制台" }).click();
    await expect(page.getByRole("heading", { name: "两步验证" })).toBeVisible();
    await expect(page.getByRole("button", { name: "完成登录" })).toBeVisible();
    expect(pageErrors).toEqual([]);
  });

  test("后台设置页（存储/域名/安全）：清晰展示重启后生效与仅环境变量生效标注", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await page.route("**/staff/auth/bootstrap", (r) =>
      r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          authenticated: true,
          csrf: "staff-csrf",
          dev_login_enabled: false,
          role: "super_admin",
          staff: { id: "s1", role: "super_admin", display_name: "超管验收" },
        }),
      }),
    );
    await page.route("**/api/v1/staff/settings/storage", (r) =>
      r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          s3_endpoint: "http://127.0.0.1:19000",
          s3_bucket: "linketic-files",
          s3_region: "us-east-1",
          s3_access_key_id: "minioadmin",
          has_s3_secret_access_key: true,
          signed_url_ttl_seconds: 300,
          max_upload_mb: 500,
          blocked_extensions: ["exe"],
          default_redirect_code: "302",
          default_slug_length: 6,
          allow_custom_slug: true,
          enable_burn_after_read: true,
          enable_smart_routing: false,
          enable_webhooks: false,
          version: 1,
          runtime_meta: {
            apply_mode: "restart_required",
            env_locked: false,
            effective_summary: "对象存储连接变更需重启 core-api / worker / edge-router 后生效。",
          },
        }),
      }),
    );
    await page.route("**/api/v1/staff/settings/domains", (r) =>
      r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          domain_mode: "caddy",
          short_host: "go.linketic.com",
          file_host: "dl.linketic.com",
          saas_target: "edge.linketic.com",
          cloudflare_zone_id: "",
          cloudflare_api_base_url: "",
          has_cloudflare_api_token: false,
          caddy_ask_allowed_cidrs: "127.0.0.1/32",
          reserved_root_domains: ["linketic.com"],
          version: 1,
          runtime_meta: {
            apply_mode: "realtime",
            env_locked: false,
            effective_summary: "当前生效模式：caddy（主机与 CIDR 仅环境变量生效，需重启）",
          },
        }),
      }),
    );
    await page.route("**/api/v1/staff/settings/security", (r) =>
      r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          threat_mode: "webrisk",
          webrisk_endpoint_url: "",
          has_webrisk_api_key: true,
          filescan_mode: "http",
          clamav_addr: "",
          filescan_http_url: "https://scanner.internal/scan",
          has_filescan_http_token: true,
          auto_review_on_create: true,
          auto_review_on_target_change: true,
          blocked_domains: [],
          blocked_keywords: [],
          reserved_slugs: ["admin"],
          trusted_proxy_cidrs: "127.0.0.1/32",
          blocked_ips: [],
          version: 1,
          runtime_meta: {
            apply_mode: "realtime",
            env_locked: false,
            effective_summary: "URL 威胁检测：webrisk；文件扫描：http（Worker 逐任务热读取；信任代理 CIDR 仅环境变量生效）",
          },
        }),
      }),
    );

    // 1. 存储与分发页
    await page.goto(`${ADMIN_URL}/settings/storage`, { waitUntil: "networkidle" });
    await expect(page.getByText(/重启 core-api \/ worker \/ edge-router 后生效/).first()).toBeVisible();
    await expect(page.getByText(/仅存档 \/ 未接入运行期/).first()).toBeVisible();

    // 2. 域名与证书页
    await page.goto(`${ADMIN_URL}/settings/domains`, { waitUntil: "networkidle" });
    await expect(page.getByText(/Worker 逐任务热读取/).first()).toBeVisible();
    await expect(page.getByText(/仅环境变量生效（需重启）/).first()).toBeVisible();
    await expect(page.getByLabel("默认短链主机")).toHaveAttribute("readonly", "");
    await expect(page.getByLabel("默认文件主机")).toHaveAttribute("readonly", "");
    await expect(page.getByLabel("SaaS CNAME 目标")).toHaveAttribute("readonly", "");
    await expect(page.getByLabel("Caddy Ask 允许来源 CIDR")).toHaveAttribute("readonly", "");

    // 3. 安全与风控页
    await page.goto(`${ADMIN_URL}/settings/security`, { waitUntil: "networkidle" });
    await expect(page.getByText(/Worker 逐任务热读取/).first()).toBeVisible();
    await expect(page.getByText(/仅环境变量生效（需重启）/).first()).toBeVisible();
    await expect(page.getByLabel("受信任反向代理 CIDR")).toHaveAttribute("readonly", "");

    expect(pageErrors).toEqual([]);
  });
});
