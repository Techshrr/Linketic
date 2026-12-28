import test from "node:test";
import assert from "node:assert/strict";
import type * as PlanIntentModule from "./planIntent";

const planIntentMod = (await import(
  new URL("./planIntent.ts", import.meta.url).href
)) as typeof PlanIntentModule;
const {
  isValidPlanIntentToken,
  pickPreferredBillingWorkspace,
  resolvePostAuthDestination,
  sanitizePlanIntent,
} = planIntentMod;

const VALID_TOKEN = "pi_test_token_1234567890abcdef";

test("isValidPlanIntentToken 与 sanitizePlanIntent 校验令牌格式", () => {
  assert.equal(isValidPlanIntentToken(VALID_TOKEN), true);
  assert.equal(sanitizePlanIntent(`  ${VALID_TOKEN}  `), VALID_TOKEN);
  assert.equal(isValidPlanIntentToken("short"), false);
  assert.equal(isValidPlanIntentToken("bad token with space 12345678"), false);
  assert.equal(sanitizePlanIntent(null), undefined);
});

test("pickPreferredBillingWorkspace 优先选择 owner 空间，否则回退首个空间", () => {
  assert.equal(pickPreferredBillingWorkspace([]), null);
  assert.deepEqual(
    pickPreferredBillingWorkspace([
      { slug: "ws-member", role: "member" },
      { slug: "ws-owner", role: "owner" },
    ]),
    { slug: "ws-owner", role: "owner" },
  );
  assert.deepEqual(
    pickPreferredBillingWorkspace([
      { slug: "ws-member", role: "member" },
      { slug: "ws-admin", role: "admin" },
    ]),
    { slug: "ws-member", role: "member" },
  );
});

test("resolvePostAuthDestination: 有 safeNext 时始终优先回跳 safeNext", () => {
  const dest = resolvePostAuthDestination({
    safeNext: "/w/ws-a/domains",
    planIntent: VALID_TOKEN,
    workspaces: [{ slug: "ws-owner", role: "owner" }],
    handoffTicket: "hf_123",
  });
  assert.deepEqual(dest, {
    kind: "external_replace",
    href: "/w/ws-a/domains",
  });
});

test("resolvePostAuthDestination: 有 planIntent 且多空间时优先跳转 owner 账单页并显式带 search.plan_intent", () => {
  const dest = resolvePostAuthDestination({
    safeNext: null,
    planIntent: VALID_TOKEN,
    workspaces: [
      { slug: "ws-member", role: "member" },
      { slug: "ws-owner", role: "owner" },
    ],
  });
  assert.deepEqual(dest, {
    kind: "route",
    to: "/w/$slug/billing",
    params: { slug: "ws-owner" },
    search: { plan_intent: VALID_TOKEN },
  });
});

test("resolvePostAuthDestination: 有 planIntent 且仅非 owner 空间时跳转首个可用空间账单页", () => {
  const dest = resolvePostAuthDestination({
    safeNext: null,
    planIntent: VALID_TOKEN,
    workspaces: [{ slug: "ws-member", role: "member" }],
  });
  assert.deepEqual(dest, {
    kind: "route",
    to: "/w/$slug/billing",
    params: { slug: "ws-member" },
    search: { plan_intent: VALID_TOKEN },
  });
});

test("resolvePostAuthDestination: 有 planIntent 但无可用空间时返回 / 且保留 plan_intent", () => {
  const dest = resolvePostAuthDestination({
    safeNext: null,
    planIntent: VALID_TOKEN,
    workspaces: [],
  });
  assert.deepEqual(dest, {
    kind: "route",
    to: "/",
    search: { plan_intent: VALID_TOKEN },
  });
});

test("resolvePostAuthDestination: 无 planIntent 时按 defaultTarget 走常规默认跳转", () => {
  const autoDest = resolvePostAuthDestination({
    safeNext: null,
    planIntent: null,
    workspaces: [{ slug: "ws-owner", role: "owner" }],
    defaultTarget: "home",
  });
  assert.deepEqual(autoDest, {
    kind: "route",
    to: "/",
    search: {},
  });

  const postLoginDest = resolvePostAuthDestination({
    safeNext: null,
    planIntent: null,
    workspaces: [{ slug: "ws-owner", role: "owner" }],
    handoffTicket: "ticket_abc",
    defaultTarget: "workspace",
  });
  assert.deepEqual(postLoginDest, {
    kind: "route",
    to: "/w/$slug/resources",
    params: { slug: "ws-owner" },
    search: { handoff: "ticket_abc" },
  });

  const postLoginNoWs = resolvePostAuthDestination({
    safeNext: null,
    planIntent: null,
    workspaces: [],
    handoffTicket: "ticket_abc",
    defaultTarget: "workspace",
  });
  assert.deepEqual(postLoginNoWs, {
    kind: "route",
    to: "/",
    search: {},
  });
});
