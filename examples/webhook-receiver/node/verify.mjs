import crypto from "node:crypto";
import http from "node:http";
import { fileURLToPath } from "node:url";

export const DEFAULT_MAX_SKEW_SECONDS = 300;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/i;

/**
 * 解析 X-Linketic-Signature 请求头（支持双签多个 v1 项）。
 * 拒绝缺失时间戳、重复时间戳或空 v1 列表。
 */
export function parseSignatureHeader(header) {
  if (typeof header !== "string" || header.trim() === "") {
    throw new Error("缺少 X-Linketic-Signature 请求头");
  }
  let timestamp = null;
  const signatures = [];

  for (const rawPart of header.split(",")) {
    const part = rawPart.trim();
    if (!part) continue;
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();

    if (key === "t") {
      if (timestamp !== null) {
        throw new Error("签名头包含重复时间戳");
      }
      if (!/^\d+$/.test(val)) {
        throw new Error("签名时间戳格式无效");
      }
      const parsed = Number.parseInt(val, 10);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new Error("签名时间戳超出安全范围");
      }
      timestamp = parsed;
    } else if (key === "v1") {
      if (HEX_SHA256_RE.test(val)) {
        signatures.push(val.toLowerCase());
      }
    }
  }

  if (timestamp === null || signatures.length === 0) {
    throw new Error("签名头缺少有效的时间戳或 v1 签名");
  }
  return { timestamp, signatures };
}

/**
 * 计算单个 v1 HMAC-SHA256 十六进制摘要（基于原始字节）。
 */
export function computeV1Hex(secret, timestamp, rawBody) {
  const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, "utf8");
  const hmac = crypto.createHmac("sha256", Buffer.from(secret, "utf8"));
  hmac.update(`${timestamp}.`);
  hmac.update(bodyBuf);
  return hmac.digest("hex");
}

/**
 * 校验 Linketic 出站 Webhook 签名。
 * @param {object} params
 * @param {Buffer|string} params.rawBody HTTP 原始请求体字节（严禁重序列化 JSON）
 * @param {string} params.signatureHeader X-Linketic-Signature 请求头
 * @param {string} [params.timestampHeader] 可选 X-Linketic-Timestamp 请求头（若提供则需与 t 一致）
 * @param {string[]} params.secrets 当前接受的密钥列表（轮换期可同时传新密钥与旧密钥）
 * @param {number} [params.nowSeconds] 当前 Unix 秒级时间戳（测试注入）
 * @param {number} [params.maxSkewSeconds] 允许时间偏差秒数（默认 300）
 */
export function verifyWebhookSignature({
  rawBody,
  signatureHeader,
  timestampHeader,
  secrets,
  nowSeconds = Math.floor(Date.now() / 1000),
  maxSkewSeconds = DEFAULT_MAX_SKEW_SECONDS,
}) {
  const { timestamp, signatures } = parseSignatureHeader(signatureHeader);

  if (typeof timestampHeader === "string" && timestampHeader.trim() !== "") {
    if (!/^\d+$/.test(timestampHeader.trim()) || Number.parseInt(timestampHeader.trim(), 10) !== timestamp) {
      throw new Error("X-Linketic-Timestamp 与签名时间戳不一致");
    }
  }

  if (Math.abs(nowSeconds - timestamp) > maxSkewSeconds) {
    throw new Error("签名时间戳超出允许容差范围");
  }

  const validSecrets = Array.isArray(secrets)
    ? secrets.filter((s) => typeof s === "string" && s.length > 0)
    : [];
  if (validSecrets.length === 0) {
    throw new Error("未配置可用的验签密钥");
  }

  for (const secret of validSecrets) {
    const expected = Buffer.from(computeV1Hex(secret, timestamp, rawBody), "hex");
    for (const candidateHex of signatures) {
      const candidate = Buffer.from(candidateHex, "hex");
      if (candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected)) {
        return { ok: true, timestamp };
      }
    }
  }
  throw new Error("HMAC 签名校验未通过");
}

/**
 * 内存幂等去重器（生产环境请替换为 PostgreSQL 唯一约束或 Redis 持久化存储）。
 */
export function createMemoryDeduplicator(maxEntries = 10000) {
  const seen = new Set();
  return {
    tryMarkProcessed(deliveryId) {
      if (typeof deliveryId !== "string" || deliveryId.trim() === "") {
        throw new Error("缺少 X-Linketic-Delivery 事件 ID");
      }
      const key = deliveryId.trim();
      if (seen.has(key)) return false;
      if (seen.size >= maxEntries) {
        const first = seen.values().next().value;
        seen.delete(first);
      }
      seen.add(key);
      return true;
    },
  };
}

/**
 * 创建零依赖 Webhook 接收 HTTP 服务。
 */
export function createWebhookServer({
  getSecrets,
  onEvent,
  deduplicator = createMemoryDeduplicator(),
  nowSeconds = () => Math.floor(Date.now() / 1000),
  maxSkewSeconds = DEFAULT_MAX_SKEW_SECONDS,
}) {
  return http.createServer((req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "method_not_allowed" }));
      return;
    }

    const chunks = [];
    let totalBytes = 0;
    const maxBytes = 1024 * 1024;
    req.on("data", (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        res.writeHead(413, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "payload_too_large" }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", async () => {
      if (res.writableEnded) return;
      const rawBody = Buffer.concat(chunks);
      const sigHeader = req.headers["x-linketic-signature"];
      const tsHeader = req.headers["x-linketic-timestamp"];
      const deliveryId = req.headers["x-linketic-delivery"];
      const attemptId = req.headers["x-linketic-attempt"];
      const eventName = req.headers["x-linketic-event"];
      const keyVersion = req.headers["x-linketic-key-version"];

      try {
        verifyWebhookSignature({
          rawBody,
          signatureHeader: typeof sigHeader === "string" ? sigHeader : "",
          timestampHeader: typeof tsHeader === "string" ? tsHeader : undefined,
          secrets: getSecrets(),
          nowSeconds: nowSeconds(),
          maxSkewSeconds,
        });
      } catch {
        res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "invalid_signature" }));
        return;
      }

      if (typeof deliveryId !== "string" || deliveryId.trim() === "") {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "missing_delivery_id" }));
        return;
      }

      let payload;
      try {
        payload = JSON.parse(rawBody.toString("utf8"));
      } catch {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "invalid_json" }));
        return;
      }

      const isNew = deduplicator.tryMarkProcessed(deliveryId);
      if (isNew && typeof onEvent === "function") {
        await onEvent({
          deliveryId,
          attemptId: typeof attemptId === "string" ? attemptId : "",
          event: typeof eventName === "string" ? eventName : "",
          keyVersion: typeof keyVersion === "string" ? keyVersion : "1",
          payload,
        });
      }

      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, duplicate: !isNew }));
    });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes("--serve")) {
  const port = Number.parseInt(process.env.PORT || "8099", 10);
  const secrets = (process.env.LINKETIC_WEBHOOK_SECRETS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (secrets.length === 0) {
    console.error("请通过 LINKETIC_WEBHOOK_SECRETS 配置至少一个签名密钥");
    process.exit(1);
  }
  const server = createWebhookServer({
    getSecrets: () => secrets,
    onEvent: async (evt) => {
      console.log(
        JSON.stringify({
          delivery_id: evt.deliveryId,
          attempt_id: evt.attemptId,
          event: evt.event,
          key_version: evt.keyVersion,
        }),
      );
    },
  });
  server.listen(port, "127.0.0.1", () => {
    console.log(`Linketic Webhook 示例接收端已监听 http://127.0.0.1:${port}`);
  });
}
