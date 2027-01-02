import assert from "node:assert/strict";
import { test } from "node:test";
import type * as RoutingRulesModule from "./routingRules";

const mod = (await import(
  new URL("./routingRules.ts", import.meta.url).href
)) as typeof RoutingRulesModule;

const {
  buildSmartRoutingPatch,
  createEmptySmartRoutingForm,
  hasArchivedSmartRules,
  isSensitiveQueryKey,
  moveGeoRule,
  parsePassthroughKeys,
  smartRoutingFormFromRules,
  validateAbVariants,
} = mod;

test("validateAbVariants 拦截总和不等100、去空白重键与非法权重", () => {
  assert.equal(
    validateAbVariants([
      { key: "a", weight: "50", url: "https://example.org/a" },
      { key: "b", weight: "49", url: "https://example.org/b" },
    ]).valid,
    false,
  );
  assert.equal(
    validateAbVariants([
      { key: "a", weight: "50", url: "https://example.org/a" },
      { key: "b", weight: "51", url: "https://example.org/b" },
    ]).valid,
    false,
  );
  assert.equal(
    validateAbVariants([
      { key: "a", weight: "50", url: "https://example.org/a" },
      { key: " a ", weight: "50", url: "https://example.org/b" },
    ]).valid,
    false,
  );
  assert.equal(
    validateAbVariants([
      { key: "a", weight: "20", url: "https://example.org/a" },
      { key: "b", weight: "20", url: "https://example.org/b" },
      { key: "c", weight: "20", url: "https://example.org/c" },
      { key: "d", weight: "20", url: "https://example.org/d" },
      { key: "e", weight: "20", url: "https://example.org/e" },
    ]).valid,
    true,
  );
});

test("parsePassthroughKeys 与敏感键拦截", () => {
  for (const bad of ["token", "password", "secret", "session", "cookie", "api_key", "auth_code", "sig", "signature", "user_token"]) {
    assert.equal(isSensitiveQueryKey(bad), true, `应拦截 ${bad}`);
    assert.notEqual(parsePassthroughKeys(bad).error, null, `应拒绝透传 ${bad}`);
  }
  const ok = parsePassthroughKeys("channel, ref_id, channel, lang");
  assert.equal(ok.error, null);
  assert.deepEqual(ok.keys, ["channel", "ref_id", "lang"]);
});

test("moveGeoRule 保持顺序调整无副作用", () => {
  const src = ["CN", "JP", "US"];
  assert.deepEqual(moveGeoRule(src, 1, -1), ["JP", "CN", "US"]);
  assert.deepEqual(moveGeoRule(src, 1, 1), ["CN", "US", "JP"]);
  assert.deepEqual(moveGeoRule(src, 0, -1), ["CN", "JP", "US"]);
  assert.deepEqual(src, ["CN", "JP", "US"]);
});

test("历史未显式启用规则检测与表单回填", () => {
  assert.equal(hasArchivedSmartRules({ geo_targets: [{ countries: ["JP"], url: "https://example.org/jp" }] }), true);
  assert.equal(hasArchivedSmartRules({ smart_enabled: true, geo_targets: [{ countries: ["JP"], url: "https://example.org/jp" }] }), false);
  const f = createEmptySmartRoutingForm();
  f.smartEnabled = true;
  f.iosUrl = "https://ios.example.org/app";
  f.passthroughKeysText = "channel";
  f.geoRules = [{ countriesText: "JP", regionsText: "13", url: "https://example.org/tokyo" }];
  const built = buildSmartRoutingPatch(f);
  assert.equal(built.error, null);
  const back = smartRoutingFormFromRules(built.patch);
  assert.equal(back.smartEnabled, true);
  assert.equal(back.iosUrl, "https://ios.example.org/app");
  assert.equal(back.geoRules.length, 1);
  assert.equal(back.geoRules[0]?.regionsText, "13");
});
