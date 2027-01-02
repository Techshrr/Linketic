import test from "node:test";
import assert from "node:assert/strict";
import type * as UtmAndHooksModule from "./utmAndHooks";

const mod = (await import(
  new URL("./utmAndHooks.ts", import.meta.url).href
)) as typeof UtmAndHooksModule;

const {
  buildUtmFields,
  createEmptyUtmForm,
  dedupeById,
  flattenPagesById,
  formatHookDeliverySummary,
  formatLoadedCountLabel,
  getGlobalDeliveryBannerMeta,
  getGlobalDeliveryEnabled,
  getHookEndpointStatusMeta,
  hasAnyUtmField,
  mergeRoutingRulesUtm,
  utmFormFromFields,
} = mod;

test("UTM 五字段构建、裁剪空白与仅填 term/content 校验", () => {
  const full = buildUtmFields({
    source: "  wechat ",
    medium: "social",
    campaign: " launch ",
    term: " short-link ",
    content: " banner-a ",
  });
  assert.deepEqual(full, {
    source: "wechat",
    medium: "social",
    campaign: "launch",
    term: "short-link",
    content: "banner-a",
  });
  assert.equal(hasAnyUtmField(full), true);

  const termOnly = buildUtmFields({
    ...createEmptyUtmForm(),
    term: "  only-term  ",
  });
  assert.deepEqual(termOnly, { term: "only-term" });
  assert.equal(hasAnyUtmField(termOnly), true);

  const contentOnly = buildUtmFields({
    ...createEmptyUtmForm(),
    content: "only-content",
  });
  assert.deepEqual(contentOnly, { content: "only-content" });
  assert.equal(hasAnyUtmField(contentOnly), true);

  const empty = buildUtmFields({
    source: "   ",
    medium: "",
    campaign: " ",
    term: "\t",
    content: "",
  });
  assert.deepEqual(empty, {});
  assert.equal(hasAnyUtmField(empty), false);
});

test("旧三字段模板回填时必须将 term 与 content 置空，避免旧输入残留", () => {
  const filledFromLegacy = utmFormFromFields({
    source: "newsletter",
    medium: "email",
    campaign: "spring",
  });
  assert.deepEqual(filledFromLegacy, {
    source: "newsletter",
    medium: "email",
    campaign: "spring",
    term: "",
    content: "",
  });

  const filledFromEmpty = utmFormFromFields(null);
  assert.deepEqual(filledFromEmpty, createEmptyUtmForm());

  const filledFromFive = utmFormFromFields({
    source: "s",
    medium: "m",
    campaign: "c",
    term: "t",
    content: "ct",
  });
  assert.deepEqual(filledFromFive, {
    source: "s",
    medium: "m",
    campaign: "c",
    term: "t",
    content: "ct",
  });
});

test("mergeRoutingRulesUtm 保留其他路由规则并在全空时剔除 utm 与旧备用网址", () => {
  const existing = {
    http_status: 302,
    expiration_fallback_url: "https://example.com/old-expired",
    social_og: { title: "活动卡片", description: "说明" },
    passthrough_keys: ["ref", "cid"],
    geo_targets: [{ countries: ["CN"], url: "https://example.cn" }],
    utm: { source: "old", term: "old-term" },
  };

  // 仅更新 UTM 五字段并保持其他规则完整
  const updated = mergeRoutingRulesUtm(
    existing,
    {
      source: "wechat",
      medium: "social",
      campaign: "v167",
      term: "kw",
      content: "hero",
    },
    { httpStatus: 307, fallbackUrl: "https://example.com/new-expired" },
  );
  assert.deepEqual(updated, {
    http_status: 307,
    expiration_fallback_url: "https://example.com/new-expired",
    social_og: { title: "活动卡片", description: "说明" },
    passthrough_keys: ["ref", "cid"],
    geo_targets: [{ countries: ["CN"], url: "https://example.cn" }],
    utm: {
      source: "wechat",
      medium: "social",
      campaign: "v167",
      term: "kw",
      content: "hero",
    },
  });
  // 不修改传入原对象
  assert.equal(existing.http_status, 302);
  assert.equal(existing.utm.source, "old");

  // 清空 UTM 与备用网址后仍保留 social_og / passthrough_keys / geo_targets
  const cleared = mergeRoutingRulesUtm(existing, createEmptyUtmForm(), {
    httpStatus: 302,
    fallbackUrl: "   ",
  });
  assert.deepEqual(cleared, {
    http_status: 302,
    social_og: { title: "活动卡片", description: "说明" },
    passthrough_keys: ["ref", "cid"],
    geo_targets: [{ countries: ["CN"], url: "https://example.cn" }],
  });
  assert.equal("utm" in cleared, false);
  assert.equal("expiration_fallback_url" in cleared, false);
});

test("跨页合并按 id 去重且保留首次出现顺序", () => {
  const deduped = dedupeById([
    { id: "a", v: 1 },
    { id: "b", v: 2 },
    { id: "a", v: 99 },
    { id: "c", v: 3 },
  ]);
  assert.deepEqual(deduped, [
    { id: "a", v: 1 },
    { id: "b", v: 2 },
    { id: "c", v: 3 },
  ]);

  const flattened = flattenPagesById([
    { items: [{ id: "1" }, { id: "2" }] },
    undefined,
    { items: [{ id: "2" }, { id: "3" }, { id: "4" }] },
    { items: [{ id: "4" }, { id: "5" }] },
  ]);
  assert.deepEqual(
    flattened.map((i) => i.id),
    ["1", "2", "3", "4", "5"],
  );
  assert.deepEqual(flattenPagesById(undefined), []);
});

test("计数文案统一使用「已加载」并区分是否还有更多", () => {
  assert.equal(formatLoadedCountLabel(50, "个模板", true), "已加载 50 个模板（还有更多）");
  assert.equal(formatLoadedCountLabel(51, "个模板", false), "已加载 51 个模板");
  assert.equal(formatLoadedCountLabel(100, "个", true), "已加载 100 个（还有更多）");
  assert.equal(formatLoadedCountLabel(101, "个", false), "已加载 101 个");
});

test("Webhook 全局投递状态与端点状态徽标映射", () => {
  assert.equal(getGlobalDeliveryEnabled(undefined), undefined);
  assert.equal(getGlobalDeliveryEnabled([{ delivery_enabled: true }]), true);
  assert.equal(
    getGlobalDeliveryEnabled([{ delivery_enabled: true }, { delivery_enabled: false }]),
    false,
  );
  assert.equal(
    getGlobalDeliveryEnabled([{ delivery_enabled: false }, {}]),
    false,
  );

  assert.equal(getGlobalDeliveryBannerMeta(false).tone, "warn");
  assert.equal(getGlobalDeliveryBannerMeta(false).title, "系统投递关闭");
  assert.match(getGlobalDeliveryBannerMeta(false).description, /不会群发历史事件/);
  assert.equal(getGlobalDeliveryBannerMeta(true).tone, "ok");
  assert.equal(getGlobalDeliveryBannerMeta(true).title, "系统投递已启用");
  assert.equal(getGlobalDeliveryBannerMeta(undefined).tone, "info");
  assert.match(getGlobalDeliveryBannerMeta(undefined).description, /投递状态未知/);

  assert.deepEqual(getHookEndpointStatusMeta(true, true), {
    tone: "ok",
    icon: "ok",
    label: "可投递",
  });
  assert.deepEqual(getHookEndpointStatusMeta(true, false), {
    tone: "warn",
    icon: "warn",
    label: "已保存订阅 · 系统投递关闭",
  });
  assert.deepEqual(getHookEndpointStatusMeta(true, undefined), {
    tone: "neutral",
    icon: "info",
    label: "已保存订阅",
  });
  assert.deepEqual(getHookEndpointStatusMeta(false, true), {
    tone: "neutral",
    icon: "paused",
    label: "已停用",
  });
  assert.deepEqual(getHookEndpointStatusMeta(false, false), {
    tone: "neutral",
    icon: "paused",
    label: "已停用",
  });
});

test("Webhook 最近结果摘要覆盖无记录及全部四类状态", () => {
  const fmtEvent = (ev: string) => (ev === "resource.created" ? "资源创建" : ev);
  const fmtTime = (iso: string) => `T(${iso})`;

  assert.deepEqual(formatHookDeliverySummary(null, fmtEvent, fmtTime), {
    tone: "neutral",
    headline: "尚无投递记录",
    detail: "",
  });

  assert.deepEqual(
    formatHookDeliverySummary(
      {
        event_id: "e1",
        event: "resource.created",
        status: "delivered",
        http_status: 200,
        attempts: 1,
        next_at: null,
        finished_at: "2027-01-01T00:00:00Z",
        created_at: "2027-01-01T00:00:00Z",
      },
      fmtEvent,
      fmtTime,
    ),
    {
      tone: "ok",
      headline: "最近投递成功",
      detail: "资源创建 · HTTP 200 · 尝试 1 次 · T(2027-01-01T00:00:00Z)",
    },
  );

  assert.deepEqual(
    formatHookDeliverySummary(
      {
        event_id: "e2",
        event: "resource.created",
        status: "retrying",
        http_status: 502,
        attempts: 2,
        next_at: "2027-01-01T00:05:00Z",
        finished_at: null,
        created_at: "2027-01-01T00:00:00Z",
      },
      fmtEvent,
      fmtTime,
    ),
    {
      tone: "warn",
      headline: "等待重试中",
      detail: "资源创建 · HTTP 502 · 尝试 2 次 · 下次重试 T(2027-01-01T00:05:00Z)",
    },
  );

  assert.deepEqual(
    formatHookDeliverySummary(
      {
        event_id: "e3",
        event: "resource.created",
        status: "failed",
        http_status: 500,
        attempts: 5,
        next_at: null,
        finished_at: "2027-01-01T01:00:00Z",
        created_at: "2027-01-01T00:00:00Z",
      },
      fmtEvent,
      fmtTime,
    ),
    {
      tone: "danger",
      headline: "投递失败（已达上限）",
      detail: "资源创建 · HTTP 500 · 尝试 5 次 · 结束于 T(2027-01-01T01:00:00Z)",
    },
  );

  assert.deepEqual(
    formatHookDeliverySummary(
      {
        event_id: "e4",
        event: "resource.created",
        status: "suppressed",
        http_status: null,
        attempts: 0,
        next_at: null,
        finished_at: null,
        created_at: "2027-01-01T02:00:00Z",
      },
      fmtEvent,
      fmtTime,
    ),
    {
      tone: "warn",
      headline: "系统投递关闭未外发",
      detail: "资源创建 · T(2027-01-01T02:00:00Z)",
    },
  );
});
