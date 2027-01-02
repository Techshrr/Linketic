import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import {
  computeV1Hex,
  createWebhookServer,
  verifyWebhookSignature,
} from "./verify.mjs";

const OLD_SECRET = "whsec_old_rotation_example_001";
const NEW_SECRET = "whsec_new_rotation_example_002";
const BASE_TS = 1770000000;
const RAW_BODY = Buffer.from(
  '{\n  "id": "01960000-0000-7000-8000-000000000001",\n  "event": "resource.created"\n}',
  "utf8",
);

function singleSig(secret, ts = BASE_TS, body = RAW_BODY) {
  return `t=${ts},v1=${computeV1Hex(secret, ts, body)}`;
}

function dualSig(newSec, oldSec, ts = BASE_TS, body = RAW_BODY) {
  return `t=${ts},v1=${computeV1Hex(newSec, ts, body)},v1=${computeV1Hex(oldSec, ts, body)}`;
}

test("轮换过渡前：仅旧密钥单签通过，错密钥与重序列化 JSON 拒绝", () => {
  const sig = singleSig(OLD_SECRET);
  const res = verifyWebhookSignature({
    rawBody: RAW_BODY,
    signatureHeader: sig,
    timestampHeader: String(BASE_TS),
    secrets: [OLD_SECRET],
    nowSeconds: BASE_TS + 10,
  });
  assert.equal(res.ok, true);

  // 错密钥必须拒绝
  assert.throws(() =>
    verifyWebhookSignature({
      rawBody: RAW_BODY,
      signatureHeader: sig,
      secrets: [NEW_SECRET],
      nowSeconds: BASE_TS + 10,
    }),
  );

  // 原始字节改动（例如 JSON.stringify 重序列化去除了缩进/换行）必须拒绝
  const reserialized = Buffer.from(JSON.stringify(JSON.parse(RAW_BODY.toString("utf8"))), "utf8");
  assert.throws(() =>
    verifyWebhookSignature({
      rawBody: reserialized,
      signatureHeader: sig,
      secrets: [OLD_SECRET],
      nowSeconds: BASE_TS + 10,
    }),
  );
});

test("轮换过渡中：双签对仅新、仅旧、双密钥均通过，错签/篡改/超窗拒绝", () => {
  const sig = dualSig(NEW_SECRET, OLD_SECRET);

  // 仍只配置旧密钥的实例：通过
  assert.equal(
    verifyWebhookSignature({
      rawBody: RAW_BODY,
      signatureHeader: sig,
      timestampHeader: String(BASE_TS),
      secrets: [OLD_SECRET],
      nowSeconds: BASE_TS + 60,
    }).ok,
    true,
  );

  // 已升级仅配置新密钥的实例：通过
  assert.equal(
    verifyWebhookSignature({
      rawBody: RAW_BODY,
      signatureHeader: sig,
      timestampHeader: String(BASE_TS),
      secrets: [NEW_SECRET],
      nowSeconds: BASE_TS + 60,
    }).ok,
    true,
  );

  // 同时配置新旧密钥的实例：通过
  assert.equal(
    verifyWebhookSignature({
      rawBody: RAW_BODY,
      signatureHeader: sig,
      timestampHeader: String(BASE_TS),
      secrets: [NEW_SECRET, OLD_SECRET],
      nowSeconds: BASE_TS + 60,
    }).ok,
    true,
  );

  // 伪造签名必须拒绝
  assert.throws(() =>
    verifyWebhookSignature({
      rawBody: RAW_BODY,
      signatureHeader: dualSig("whsec_wrong_a", "whsec_wrong_b"),
      secrets: [NEW_SECRET, OLD_SECRET],
      nowSeconds: BASE_TS + 60,
    }),
  );

  // 超过 ±300 秒容差（过去与未来）均拒绝
  assert.throws(() =>
    verifyWebhookSignature({
      rawBody: RAW_BODY,
      signatureHeader: sig,
      secrets: [NEW_SECRET],
      nowSeconds: BASE_TS + 301,
    }),
  );
  assert.throws(() =>
    verifyWebhookSignature({
      rawBody: RAW_BODY,
      signatureHeader: sig,
      secrets: [NEW_SECRET],
      nowSeconds: BASE_TS - 301,
    }),
  );
  // 边界恰好 300 秒：通过
  assert.equal(
    verifyWebhookSignature({
      rawBody: RAW_BODY,
      signatureHeader: sig,
      secrets: [NEW_SECRET],
      nowSeconds: BASE_TS + 300,
    }).ok,
    true,
  );
});

test("过渡期结束或提前废止后：仅新签，旧密钥拒绝、新密钥通过", () => {
  const sig = singleSig(NEW_SECRET);
  assert.equal(
    verifyWebhookSignature({
      rawBody: RAW_BODY,
      signatureHeader: sig,
      secrets: [NEW_SECRET],
      nowSeconds: BASE_TS + 5,
    }).ok,
    true,
  );
  assert.throws(() =>
    verifyWebhookSignature({
      rawBody: RAW_BODY,
      signatureHeader: sig,
      secrets: [OLD_SECRET],
      nowSeconds: BASE_TS + 5,
    }),
  );
  // X-Linketic-Timestamp 与签名 t 不一致也必须拒绝
  assert.throws(() =>
    verifyWebhookSignature({
      rawBody: RAW_BODY,
      signatureHeader: sig,
      timestampHeader: String(BASE_TS + 1),
      secrets: [NEW_SECRET],
      nowSeconds: BASE_TS + 5,
    }),
  );
});

test("HTTP 接收端：端到端验签、幂等去重与错误拒绝", async () => {
  const processed = [];
  const server = createWebhookServer({
    getSecrets: () => [NEW_SECRET, OLD_SECRET],
    nowSeconds: () => BASE_TS + 15,
    onEvent: async (evt) => processed.push(evt),
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const url = `http://127.0.0.1:${addr.port}/webhook`;

  try {
    const send = (sig, deliveryId, attemptId, body = RAW_BODY) =>
      new Promise((resolve, reject) => {
        const req = http.request(
          url,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Content-Length": body.length,
              "X-Linketic-Event": "resource.created",
              "X-Linketic-Delivery": deliveryId,
              "X-Linketic-Attempt": attemptId,
              "X-Linketic-Timestamp": String(BASE_TS),
              "X-Linketic-Signature-Version": "v1",
              "X-Linketic-Key-Version": "2",
              "X-Linketic-Signature": sig,
            },
          },
          (res) => {
            const chunks = [];
            res.on("data", (c) => chunks.push(c));
            res.on("end", () => {
              resolve({
                status: res.statusCode,
                json: async () => JSON.parse(Buffer.concat(chunks).toString("utf8")),
              });
            });
          },
        );
        req.on("error", reject);
        req.end(body);
      });

    // 1. 首次合法双签
    const r1 = await send(dualSig(NEW_SECRET, OLD_SECRET), "ev-001", "att-001");
    assert.equal(r1.status, 200);
    assert.deepEqual(await r1.json(), { ok: true, duplicate: false });

    // 2. 同一 X-Linketic-Delivery 人工重放（新 attempt_id）：应返回 200 duplicate=true 且不重复入业务
    const r2 = await send(singleSig(NEW_SECRET), "ev-001", "att-002");
    assert.equal(r2.status, 200);
    assert.deepEqual(await r2.json(), { ok: true, duplicate: true });
    assert.equal(processed.length, 1);
    assert.equal(processed[0].attemptId, "att-001");

    // 3. 篡改请求体返回 401
    const r3 = await send(
      singleSig(NEW_SECRET),
      "ev-002",
      "att-003",
      Buffer.from('{"id":"ev-002","event":"tampered"}', "utf8"),
    );
    assert.equal(r3.status, 401);
    assert.equal(processed.length, 1);

    // 4. 缺失 X-Linketic-Delivery 返回 400
    const r4 = await send(singleSig(NEW_SECRET), "", "att-004");
    assert.equal(r4.status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
