import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type * as ApiModule from "./api";
import type * as ApiM6Module from "./apiM6";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z]+$/i.test(specifier) &&
      context.parentURL?.startsWith("file:")
    ) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(candidate))) {
        return { url: candidate.href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
});

const OrigRequest = globalThis.Request;
let activeFetchImpl: typeof fetch = globalThis.fetch;

globalThis.Request = class TestRequest extends OrigRequest {
  constructor(input: RequestInfo | URL, init?: RequestInit) {
    if (typeof input === "string" && input.startsWith("/")) {
      super(`http://127.0.0.1${input}`, init);
      return;
    }
    super(input, init);
  }
} as typeof Request;

globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
  activeFetchImpl(input, init)) as typeof fetch;

const apiMod = (await import(new URL("./api.ts", import.meta.url).href)) as typeof ApiModule;
const m6Mod = (await import(new URL("./apiM6.ts", import.meta.url).href)) as typeof ApiM6Module;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("Webhook 死信与错误短码中文映射覆盖全部核心枚举", () => {
  assert.deepEqual(m6Mod.getHookDeliveryStatusMeta("delivered"), { tone: "ok", label: "投递成功" });
  assert.deepEqual(m6Mod.getHookDeliveryStatusMeta("retrying"), { tone: "warn", label: "等待重试" });
  assert.deepEqual(m6Mod.getHookDeliveryStatusMeta("dead_letter"), { tone: "danger", label: "死信" });
  assert.deepEqual(m6Mod.getHookDeliveryStatusMeta("failed"), { tone: "danger", label: "投递失败" });
  assert.deepEqual(m6Mod.getHookDeliveryStatusMeta("suppressed"), { tone: "warn", label: "已抑制" });

  assert.match(m6Mod.formatHookErrorCode("http_5xx"), /5xx/);
  assert.match(m6Mod.formatHookErrorCode("request_timeout"), /超时/);
  assert.match(m6Mod.formatHookErrorCode("unsafe_url"), /SSRF/);
  assert.match(m6Mod.formatHookErrorCode("webhook_delivery_disabled"), /关闭/);
  assert.equal(m6Mod.formatHookErrorCode(null), "—");

  assert.match(m6Mod.formatReplayBlockedReason("webhook_delivery_disabled"), /关闭/);
  assert.match(m6Mod.formatReplayBlockedReason("endpoint_inactive"), /停用/);
  assert.match(m6Mod.formatReplayBlockedReason("event_unsubscribed"), /取消订阅/);
  assert.match(m6Mod.formatReplayBlockedReason("event_expired"), /7 天/);
  assert.match(m6Mod.formatReplayBlockedReason("delivery_in_progress"), /进行中/);

  assert.deepEqual(
    m6Mod.HOOK_ROTATE_GRACE_OPTIONS.map((o) => o.value),
    [0, 1, 24, 72, 168],
  );
  assert.equal(
    m6Mod.buildHookDeliveryQueryString({ status: "all", limit: 20 }),
    "limit=20",
  );
  assert.equal(
    m6Mod.buildHookDeliveryQueryString({ status: "dead_letter", cursor: "cur_1", limit: 500 }),
    "status=dead_letter&cursor=cur_1&limit=100",
  );
});

test("listHookDeliveries / replayHookDelivery / rotateHookSecret / revokePreviousHookSecret 请求契约与错误映射", async () => {
  apiMod.resetCsrfCache();
  apiMod.setCsrfToken("csrf_test_token");
  const seen: Array<{ url: string; method: string; headers: Headers; body?: string }> = [];
  const prevFetch = activeFetchImpl;
  let nextResp: () => Response = () => jsonResponse({});

  activeFetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    seen.push({
      url,
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    return nextResp();
  }) as typeof fetch;

  try {
    // 1. 查询死信列表
    nextResp = () =>
      jsonResponse({
        items: [{ event_id: "ev-1", original_event_id: "ev-1", status: "dead_letter", can_replay: true, attempt_history: [] }],
        next_cursor: null,
        delivery_enabled: true,
        endpoint_active: true,
        retention_days: 7,
      });
    const page = await m6Mod.listHookDeliveries("ws 1", "hk/1", { status: "dead_letter", limit: 15 });
    assert.equal(page.items.length, 1);
    const req0 = seen[0];
    assert.ok(req0);
    assert.equal(req0.method, "GET");
    assert.equal(req0.url, "/api/v1/workspaces/ws%201/hooks/hk%2F1/deliveries?status=dead_letter&limit=15");

    // 2. 显式重放（携带 CSRF 与固定 Idempotency-Key）
    nextResp = () =>
      jsonResponse({ event_id: "ev-1", replay_event_id: "ev-2", attempt_id: "att-2", status: "queued" }, 202);
    const rep = await m6Mod.replayHookDelivery("ws-1", "hk-1", "ev-1", "  补发测试  ", "idem-fixed-001");
    assert.equal(rep.attempt_id, "att-2");
    const req1 = seen[1];
    assert.ok(req1);
    assert.equal(req1.method, "POST");
    assert.equal(req1.url, "/api/v1/workspaces/ws-1/hooks/hk-1/deliveries/ev-1/replay");
    assert.equal(req1.headers.get("X-CSRF-Token"), "csrf_test_token");
    assert.equal(req1.headers.get("Idempotency-Key"), "idem-fixed-001");
    assert.deepEqual(JSON.parse(req1.body ?? "{}"), { reason: "补发测试" });

    // 3. 轮换密钥（含 grace_hours）
    nextResp = () =>
      jsonResponse({
        id: "hk-1",
        secret: "whsec_new_once",
        key_version: 2,
        rotated_at: "2027-01-02T00:00:00Z",
        prev_secret_expires_at: "2027-01-03T00:00:00Z",
      });
    const rot = await m6Mod.rotateHookSecret("ws-1", "hk-1", 24, "idem-rot-001");
    assert.equal(rot.key_version, 2);
    const req2 = seen[2];
    assert.ok(req2);
    assert.equal(req2.method, "POST");
    assert.equal(req2.url, "/api/v1/workspaces/ws-1/hooks/hk-1/rotate");
    assert.deepEqual(JSON.parse(req2.body ?? "{}"), { grace_hours: 24 });

    // 4. 提前废止旧密钥
    nextResp = () => jsonResponse({ ok: true, revoked: true });
    const rev = await m6Mod.revokePreviousHookSecret("ws-1", "hk-1", "idem-rev-001");
    assert.deepEqual(rev, { ok: true, revoked: true });
    const req3 = seen[3];
    assert.ok(req3);
    assert.equal(req3.url, "/api/v1/workspaces/ws-1/hooks/hk-1/revoke-previous-secret");

    // 5. step_up_required 与 410 webhook_event_expired 准确抛为 ApiError
    nextResp = () => jsonResponse({ code: "step_up_required", detail: "请完成安全身份核验" }, 403);
    await assert.rejects(
      () => m6Mod.rotateHookSecret("ws-1", "hk-1", 0),
      (err: unknown) => err instanceof apiMod.ApiError && err.status === 403 && err.code === "step_up_required",
    );

    nextResp = () => jsonResponse({ code: "webhook_event_expired", detail: "事件已超重放保留期" }, 410);
    await assert.rejects(
      () => m6Mod.replayHookDelivery("ws-1", "hk-1", "ev-old", "retry"),
      (err: unknown) => err instanceof apiMod.ApiError && err.status === 410 && err.code === "webhook_event_expired",
    );
  } finally {
    activeFetchImpl = prevFetch;
    apiMod.resetCsrfCache();
  }
});
