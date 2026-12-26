import fs from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

const WEB_URL = (process.env.LINKETIC_WEB_URL ?? "http://127.0.0.1:4321").replace(/\/+$/, "");
const DASH_URL = (process.env.LINKETIC_DASHBOARD_URL ?? "http://127.0.0.1:5173").replace(/\/+$/, "");
const ADMIN_URL = (process.env.LINKETIC_ADMIN_URL ?? "http://127.0.0.1:5174").replace(/\/+$/, "");
const SHOT_DIR = path.resolve(process.cwd(), "artifacts/audit/v114-fe-verify");

test.beforeAll(() => {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
});

async function assertNoOverflow(page: Page, label: string) {
  const res = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(res.scrollWidth, `${label} 横向溢出 (${res.scrollWidth} > ${res.innerWidth})`).toBeLessThanOrEqual(
    res.innerWidth + 1,
  );
}

async function stubDashboardAuth(page: Page) {
  await page.route("**/api/v1/auth/bootstrap", (r) =>
    r.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ authenticated: true, csrf: "csrf-v114-fe" }),
    }),
  );
  await page.route("**/api/v1/csrf", (r) =>
    r.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ csrf_token: "csrf-v114-fe" }),
    }),
  );
  await page.route("**/api/v1/meta", (r) =>
    r.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        service: "linketic",
        version: "1.1.4",
        stage: "V1.1.4",
        deploy_mode: "native",
        allow_registration: true,
        min_password_length: 8,
        auth_mode: "live",
        billing_effective_mode: "disabled",
      }),
    }),
  );
  await page.route("**/api/v1/me", (r) =>
    r.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        id: "11111111-1111-1111-1111-111111111111",
        email: "demo-verify@example.invalid",
        display_name: "验收用户",
        time_zone: "Asia/Shanghai",
        email_verified: true,
        mfa: false,
        methods: ["password"],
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
            id: "22222222-2222-2222-2222-222222222222",
            name: "个人空间",
            slug: "personal-demo",
            kind: "personal",
            role: "owner",
            tier: "free",
          },
        ],
        next_cursor: null,
      }),
    }),
  );
}

async function stubStaffAuth(page: Page) {
  await page.route("**/staff/auth/bootstrap", (r) =>
    r.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        authenticated: true,
        csrf: "staff-csrf-v114",
        dev_login_enabled: false,
        role: "super_admin",
        staff: {
          id: "33333333-3333-3333-3333-333333333333",
          role: "super_admin",
          display_name: "超管验收",
        },
      }),
    }),
  );
}

test.describe("v1.1.4 前端隐私导出、Docker 升级限制与运行时配置回归", () => {
  test("1. 控制台 /account/privacy：全状态展示、申请/重试/下载、明暗主题与移动视口", async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop-1440", "自带多视口切换，仅在桌面项目执行一次");
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(String(e)));

    await stubDashboardAuth(page);
    let retriedId = "";
    let exportRequested = false;

    await page.route("**/api/v1/me/privacy/exports", (r) =>
      r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          available: true,
          unavailable_reason: "",
          policy: {
            ttl_hours: 24,
            cooldown_hours: 24,
            max_bytes: 50_000_000,
            max_attempts: 3,
          },
          items: [
            {
              id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
              job_id: "job-ready-1",
              state: "ready",
              filename: "linketic-export-20261227.zip",
              content_type: "application/zip",
              size_bytes: 24576,
              sha256: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
              attempts: 1,
              max_attempts: 3,
              downloaded_count: 1,
              created_at: "2026-12-27T01:00:00Z",
              ready_at: "2026-12-27T01:00:12Z",
              expires_at: "2026-12-28T01:00:12Z",
              can_download: true,
              can_retry: false,
            },
            {
              id: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
              job_id: "job-failed-1",
              state: retriedId ? "queued" : "failed",
              filename: "",
              content_type: "application/zip",
              size_bytes: 0,
              attempts: 1,
              max_attempts: 3,
              error_code: "storage_timeout",
              error_detail: "写入私有存储超时，请稍后重试",
              downloaded_count: 0,
              created_at: "2026-12-26T12:00:00Z",
              can_download: false,
              can_retry: !retriedId,
            },
            {
              id: "cccccccc-cccc-cccc-cccc-cccccccccccc",
              job_id: "job-expired-1",
              state: "expired",
              filename: "linketic-export-20261220.zip",
              content_type: "application/zip",
              size_bytes: 18432,
              attempts: 1,
              max_attempts: 3,
              downloaded_count: 2,
              created_at: "2026-12-20T01:00:00Z",
              ready_at: "2026-12-20T01:00:09Z",
              expires_at: "2026-12-21T01:00:09Z",
              can_download: false,
              can_retry: false,
            },
          ],
        }),
      }),
    );

    await page.route("**/api/v1/me/privacy", (r) => {
      if (r.request().method() === "POST") {
        exportRequested = true;
        return r.fulfill({
          status: 202,
          contentType: "application/json",
          body: JSON.stringify({ id: "job-new-1", kind: "export", state: "queued" }),
        });
      }
      return r.continue();
    });

    await page.route("**/api/v1/me/privacy/exports/*/retry", (r) => {
      retriedId = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
      return r.fulfill({
        status: 202,
        contentType: "application/json",
        body: JSON.stringify({
          id: retriedId,
          state: "queued",
          size_bytes: 0,
          attempts: 1,
          max_attempts: 3,
          downloaded_count: 0,
          created_at: "2026-12-26T12:00:00Z",
          can_download: false,
          can_retry: false,
        }),
      });
    });

    await page.route("**/api/v1/me/privacy/exports/*/download", (r) =>
      r.fulfill({
        status: 200,
        headers: {
          "Content-Type": "application/zip",
          "Content-Disposition": 'attachment; filename="linketic-export-20261227.zip"',
        },
        body: Buffer.from("PK\x03\x04mock-zip"),
      }),
    );

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${DASH_URL}/account/privacy`, { waitUntil: "networkidle" });
    await expect(page.getByRole("heading", { name: "导出个人数据" })).toBeVisible();
    await expect(page.getByText(/每 24 小时可申请 1 次/)).toBeVisible();
    await expect(page.getByText("可下载")).toBeVisible();
    await expect(page.getByText("生成失败")).toBeVisible();
    await expect(page.getByText("已过期")).toBeVisible();
    await expect(page.getByRole("link", { name: "前往工单中心申请导出" })).toBeVisible();
    await assertNoOverflow(page, "dash-privacy-1440-light");
    await page.screenshot({ path: path.join(SHOT_DIR, "dash-privacy-1440-light.png"), fullPage: true });

    // 键盘焦点可见性核查
    const applyBtn = page.getByRole("button", { name: "申请导出个人数据" });
    await applyBtn.focus();
    await page.screenshot({ path: path.join(SHOT_DIR, "dash-privacy-focus-1440.png") });

    // 暗色主题
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(SHOT_DIR, "dash-privacy-1440-dark.png"), fullPage: true });

    // 移动端 390×844
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(150);
    await assertNoOverflow(page, "dash-privacy-390-light");
    await page.screenshot({ path: path.join(SHOT_DIR, "dash-privacy-390-light.png"), fullPage: true });

    // 触发申请与重试
    await page.setViewportSize({ width: 1440, height: 900 });
    await applyBtn.click();
    await expect(page.getByText(/已提交个人数据导出申请/)).toBeVisible();
    expect(exportRequested).toBe(true);

    await page.getByRole("button", { name: "重试导出" }).click();
    await expect(page.getByText(/已重新加入个人数据导出队列/)).toBeVisible();

    expect(pageErrors).toEqual([]);
  });

  test("2. 控制台 /account/privacy：存储未配置明确错误提示并禁用申请", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop-1440", "仅在桌面项目执行一次");
    await stubDashboardAuth(page);
    await page.route("**/api/v1/me/privacy/exports", (r) =>
      r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          available: false,
          unavailable_reason: "私有导出对象存储尚未配置（请设置 S3/R2 参数或通过工单中心人工办理）。",
          policy: {
            ttl_hours: 24,
            cooldown_hours: 24,
            max_bytes: 50_000_000,
            max_attempts: 3,
          },
          items: [],
        }),
      }),
    );

    await page.goto(`${DASH_URL}/account/privacy`, { waitUntil: "networkidle" });
    await expect(page.getByText("当前环境暂不支持自助在线导出")).toBeVisible();
    await expect(page.getByText(/私有导出对象存储尚未配置/)).toBeVisible();
    await expect(page.getByRole("button", { name: "申请导出个人数据" })).toBeDisabled();
    await expect(page.getByRole("link", { name: "前往工单中心申请导出" })).toBeVisible();
    await page.screenshot({ path: path.join(SHOT_DIR, "dash-privacy-unavailable-1440.png"), fullPage: true });
  });

  test("3. 运营后台 /privacy 与 /settings/upgrade（docker 模式禁宿主机执行）", async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop-1440", "自带多视口切换，仅在桌面项目执行一次");
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(String(e)));

    await stubStaffAuth(page);
    await page.route("**/api/v1/staff/privacy*", (r) => {
      if (/\/api\/v1\/staff\/privacy\/[^/?]+/.test(r.request().url())) {
        return r.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            id: "pr-exp-1",
            label: "export",
            state: "ready",
            updated_at: "2026-12-27T01:05:00Z",
            facts: { kind: "export", requested_at: "2026-12-27T01:00:00Z" },
          }),
        });
      }
      return r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          items: [
            {
              id: "pr-exp-1",
              label: "export",
              state: "ready",
              updated_at: "2026-12-27T01:05:00Z",
              facts: { kind: "export", requested_at: "2026-12-27T01:00:00Z" },
            },
          ],
          next_cursor: null,
        }),
      });
    });

    await page.route("**/api/v1/staff/system/upgrade", (r) =>
      r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          version: "1.1.4",
          stage: "V1.1.4",
          deploy_mode: "docker",
          commit: "verify00",
          build_time: "2026-12-27T01:00:00Z",
          os: "linux",
          arch: "amd64",
          db_schema_applied: 8,
          db_schema_expected: 8,
          disk_free_bytes: 20_000_000_000,
          helper_configured: true,
          upgrade_config: {
            channel: "stable",
            feed_url: "",
            auto_check: false,
            keep_backups: 3,
            allow_prerelease: false,
            has_feed_token: false,
          },
          active_run: null,
          recent_runs: [
            {
              id: "run-1",
              from_version: "1.1.3",
              to_version: "1.1.4",
              from_schema: 7,
              to_schema: 8,
              channel: "stable",
              source: "online",
              package_sha256: "abc",
              backup_path: "/backups/run-1",
              state: "succeeded",
              step_logs: [{ step: "done", status: "ok", detail: "升级完成", at: "2026-12-27T01:00:00Z" }],
              error_message: "",
              started_at: "2026-12-27T00:55:00Z",
              finished_at: "2026-12-27T01:00:00Z",
            },
          ],
          available_backups: [
            {
              run_id: "run-1",
              from_version: "1.1.3",
              to_version: "1.1.4",
              backup_path: "/backups/run-1",
              created_at: "2026-12-27T00:55:00Z",
            },
          ],
        }),
      }),
    );

    // /privacy：禁下载按钮、禁手工完成导出任务
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${ADMIN_URL}/privacy`, { waitUntil: "networkidle" });
    await page.locator("table tbody tr").first().click();
    await expect(page.getByText("个人数据导出受隐私隔离保护")).toBeVisible();
    await expect(page.getByRole("button", { name: /下载/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /提交受控操作/ })).toHaveCount(0);
    await assertNoOverflow(page, "admin-privacy-1440-light");
    await page.screenshot({ path: path.join(SHOT_DIR, "admin-privacy-1440-light.png"), fullPage: true });

    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(SHOT_DIR, "admin-privacy-1440-dark.png"), fullPage: true });

    // /settings/upgrade：docker 部署提示并禁用宿主机执行按钮与回滚按钮
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
    await page.goto(`${ADMIN_URL}/settings/upgrade`, { waitUntil: "networkidle" });
    await expect(page.getByText("当前为容器部署模式（Docker）")).toBeVisible();
    await expect(page.getByText(/宝塔面板、1Panel 或 Docker Compose/)).toBeVisible();
    await expect(page.getByRole("button", { name: /开始真实升级（容器模式已禁用）/ })).toBeDisabled();
    await expect(page.getByRole("button", { name: /回滚/ }).first()).toBeDisabled();
    await assertNoOverflow(page, "admin-upgrade-docker-1440-light");
    await page.screenshot({ path: path.join(SHOT_DIR, "admin-upgrade-docker-1440-light.png"), fullPage: true });

    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(SHOT_DIR, "admin-upgrade-docker-1440-dark.png"), fullPage: true });

    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(150);
    await assertNoOverflow(page, "admin-upgrade-docker-390-light");
    await page.screenshot({ path: path.join(SHOT_DIR, "admin-upgrade-docker-390-light.png"), fullPage: true });

    expect(pageErrors).toEqual([]);
  });

  test("4. 官网 /docs、/help、/changelog 文案与 runtime-config 动态切换", async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop-1440", "自带多视口切换，仅在桌面项目执行一次");

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${WEB_URL}/docs`, { waitUntil: "networkidle" });
    const docsText = await page.locator("main").innerText();
    expect(docsText).not.toContain("自助在线导出暂未开放");
    expect(docsText).toContain("export_unavailable");

    await page.goto(`${WEB_URL}/help`, { waitUntil: "networkidle" });
    const helpText = await page.locator("main").innerText();
    expect(helpText).not.toContain("自助在线导出功能暂未开放");
    await page.screenshot({ path: path.join(SHOT_DIR, "web-help-1440-light.png"), fullPage: true });

    await page.goto(`${WEB_URL}/changelog`, { waitUntil: "networkidle" });
    const changelogText = await page.locator("main").innerText();
    expect(changelogText).toContain("v1.1.4");
    expect(changelogText).toContain("v1.1.3");
    await assertNoOverflow(page, "web-changelog-1440-light");
    await page.screenshot({ path: path.join(SHOT_DIR, "web-changelog-1440-light.png"), fullPage: true });

    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(SHOT_DIR, "web-changelog-1440-dark.png"), fullPage: true });

    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(150);
    await assertNoOverflow(page, "web-changelog-390-light");
    await page.screenshot({ path: path.join(SHOT_DIR, "web-changelog-390-light.png"), fullPage: true });

    // 验证 runtime-config.js 动态域名覆盖（无 localhost/.test 残留）
    await page.addInitScript(() => {
      (window as unknown as { __LINKETIC_CONFIG__: Record<string, string> }).__LINKETIC_CONFIG__ = {
        webOrigin: "https://www.alpha-verify.example",
        appOrigin: "https://app.alpha-verify.example",
        apiOrigin: "https://app.alpha-verify.example",
        edgeOrigin: "https://s.alpha-verify.example",
        shortHost: "s.alpha-verify.example",
        deployMode: "docker",
        version: "1.1.4",
      };
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${WEB_URL}/`, { waitUntil: "networkidle" });
    const loginHref = await page.locator("header a", { hasText: "登录" }).first().getAttribute("href");
    expect(loginHref).toBe("https://app.alpha-verify.example/login");
  });
});
