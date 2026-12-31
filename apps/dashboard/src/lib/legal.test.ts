import test from "node:test";
import assert from "node:assert/strict";
import type * as LegalModule from "./legal";

const mod = (await import(
  new URL("./legal.ts", import.meta.url).href
)) as typeof LegalModule;

const {
  LegalPolicyError,
  classifyLegalFetchError,
  extractRequiredLegalDocs,
  hasLegalVersionChanged,
  parseLegalPolicies,
  toLegalVersionSnapshot,
} = mod;

const validPolicies = [
  {
    id: "pol-terms-1",
    document: "terms",
    version: "2026-01-01",
    digest: "sha256:aaa",
    url: "https://www.linketic.com/legal/terms",
    effective_at: "2026-01-01T00:00:00Z",
  },
  {
    id: "pol-privacy-1",
    document: "privacy",
    version: "2026-01-01",
    digest: "sha256:bbb",
    url: "https://www.linketic.com/legal/privacy",
    effective_at: "2026-01-01T00:00:00Z",
  },
];

test("parseLegalPolicies: 正常包含 terms 与 privacy 且字段完整时通过", () => {
  const result = parseLegalPolicies(validPolicies);
  assert.equal(result.length, 2);
  const docs = extractRequiredLegalDocs(result);
  assert.equal(docs.ready, true);
  assert.equal(docs.terms?.id, "pol-terms-1");
  assert.equal(docs.privacy?.id, "pol-privacy-1");
});

test("parseLegalPolicies: 拒绝非数组、null 或坏成员", () => {
  assert.throws(() => parseLegalPolicies(null), LegalPolicyError);
  assert.throws(() => parseLegalPolicies({}), LegalPolicyError);
  assert.throws(() => parseLegalPolicies([null, ...validPolicies]), LegalPolicyError);
  assert.throws(
    () => parseLegalPolicies([{ id: "x", version: "1" }, ...validPolicies]),
    LegalPolicyError,
  );
  assert.throws(
    () =>
      parseLegalPolicies([
        { ...validPolicies[0], id: "   " },
        validPolicies[1],
      ]),
    LegalPolicyError,
  );
  assert.throws(
    () =>
      parseLegalPolicies([
        validPolicies[0],
        { ...validPolicies[1], version: "" },
      ]),
    LegalPolicyError,
  );
});

test("parseLegalPolicies: 缺少 terms 或 privacy 时抛错", () => {
  assert.throws(() => parseLegalPolicies([]), LegalPolicyError);
  assert.throws(() => parseLegalPolicies([validPolicies[0]]), LegalPolicyError);
  assert.throws(() => parseLegalPolicies([validPolicies[1]]), LegalPolicyError);
});

test("hasLegalVersionChanged: 仅在任一协议 id 变化时返回 true", () => {
  const v1 = toLegalVersionSnapshot(validPolicies);
  assert.ok(v1);
  assert.equal(hasLegalVersionChanged(null, v1), false);
  assert.equal(hasLegalVersionChanged(v1, { termsId: "pol-terms-1", privacyId: "pol-privacy-1" }), false);
  assert.equal(hasLegalVersionChanged(v1, { termsId: "pol-terms-2", privacyId: "pol-privacy-1" }), true);
  assert.equal(hasLegalVersionChanged(v1, { termsId: "pol-terms-1", privacyId: "pol-privacy-2" }), true);
});

test("classifyLegalFetchError: 超时/503/断网/坏数据返回可读简体中文且不露英文堆栈", () => {
  const timeoutMsg = classifyLegalFetchError(Object.assign(new Error("aborted"), { name: "AbortError" }));
  assert.match(timeoutMsg, /超时/);
  assert.doesNotMatch(timeoutMsg, /AbortError/i);

  const err503 = classifyLegalFetchError({ status: 503, message: "Service Unavailable" });
  assert.match(err503, /503|暂时不可用/);

  const netErr = classifyLegalFetchError(new TypeError("Failed to fetch"));
  assert.match(netErr, /网络/);
  assert.doesNotMatch(netErr, /Failed to fetch/i);

  const badPayload = classifyLegalFetchError(new LegalPolicyError("legal_invalid_payload", "缺少有效的协议版本"));
  assert.match(badPayload, /协议版本/);
});
