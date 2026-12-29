/**
 * 零依赖轻量级代码词法语法高亮引擎。
 * 支持 bash/curl、json、http、text；所有 HTML 输出均经过严格转义，杜绝 XSS。
 */

export type CodeLanguage = "bash" | "curl" | "json" | "http" | "text";

export type CodeTokenType =
  | "plain"
  | "command"
  | "method"
  | "flag"
  | "url"
  | "placeholder"
  | "header"
  | "status"
  | "key"
  | "string"
  | "number"
  | "boolean"
  | "null"
  | "comment"
  | "operator"
  | "punctuation";

export interface CodeToken {
  type: CodeTokenType;
  value: string;
}

const HTTP_METHODS = new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
  "TRACE",
  "CONNECT",
]);

const PLACEHOLDER_RE = /<[A-Z][A-Z0-9_.-]*>/g;
const PLACEHOLDER_HEAD_RE = /^<[A-Z][A-Z0-9_.-]*>/;
const URL_RE = /https?:\/\/[^\s'"\\]+/g;
const JSON_NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/;

function pushToken(tokens: CodeToken[], type: CodeTokenType, value: string): void {
  if (!value) return;
  const last = tokens[tokens.length - 1];
  if (last && last.type === type) {
    last.value += value;
    return;
  }
  tokens.push({ type, value });
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** 在文本片段中拆分高亮 `<PLACEHOLDER>` 占位变量，保留原始字符序列。 */
function emitWithPlaceholders(
  tokens: CodeToken[],
  text: string,
  baseType: CodeTokenType,
): void {
  if (!text) return;
  PLACEHOLDER_RE.lastIndex = 0;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PLACEHOLDER_RE.exec(text)) !== null) {
    if (match.index > lastIndex) {
      pushToken(tokens, baseType, text.slice(lastIndex, match.index));
    }
    pushToken(tokens, "placeholder", match[0]);
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) {
    pushToken(tokens, baseType, text.slice(lastIndex));
  }
}

/** 在片段中优先识别 URL（并在 URL 内拆分 `<PLACEHOLDER>`），其余按 baseType 输出。 */
function emitWithUrlsAndPlaceholders(
  tokens: CodeToken[],
  text: string,
  baseType: CodeTokenType,
): void {
  if (!text) return;
  URL_RE.lastIndex = 0;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_RE.exec(text)) !== null) {
    if (match.index > lastIndex) {
      emitWithPlaceholders(tokens, text.slice(lastIndex, match.index), baseType);
    }
    emitWithPlaceholders(tokens, match[0], "url");
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) {
    emitWithPlaceholders(tokens, text.slice(lastIndex), baseType);
  }
}

/** 对 JSON 文本进行词法切分（识别键名、字符串、占位符、数字、布尔、null 与标点）。 */
function tokenizeJson(code: string): CodeToken[] {
  const tokens: CodeToken[] = [];
  let i = 0;
  const len = code.length;

  while (i < len) {
    const ch = code.charAt(i);

    // 空白字符
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      let j = i + 1;
      while (j < len && (code[j] === " " || code[j] === "\t" || code[j] === "\r" || code[j] === "\n")) {
        j += 1;
      }
      pushToken(tokens, "plain", code.slice(i, j));
      i = j;
      continue;
    }

    // 字符串（前瞻冒号判定键名 vs 普通值）
    if (ch === "\"") {
      let j = i + 1;
      while (j < len) {
        if (code[j] === "\\") {
          j += 2;
          continue;
        }
        if (code[j] === "\"") {
          j += 1;
          break;
        }
        j += 1;
      }
      const raw = code.slice(i, j);
      let k = j;
      while (k < len && (code[k] === " " || code[k] === "\t" || code[k] === "\r" || code[k] === "\n")) {
        k += 1;
      }
      const isKey = code[k] === ":";
      if (isKey) {
        pushToken(tokens, "key", raw);
      } else {
        emitWithPlaceholders(tokens, raw, "string");
      }
      i = j;
      continue;
    }

    // 裸占位符（如 {"count": <COUNT>}）
    if (ch === "<") {
      const ph = PLACEHOLDER_HEAD_RE.exec(code.slice(i));
      if (ph) {
        pushToken(tokens, "placeholder", ph[0]);
        i += ph[0].length;
        continue;
      }
    }

    // 结构标点
    if (ch === "{" || ch === "}" || ch === "[" || ch === "]" || ch === ":" || ch === ",") {
      pushToken(tokens, "punctuation", ch);
      i += 1;
      continue;
    }

    // 数字
    if (ch === "-" || (ch >= "0" && ch <= "9")) {
      const rest = code.slice(i);
      const num = JSON_NUMBER_RE.exec(rest);
      if (num) {
        pushToken(tokens, "number", num[0]);
        i += num[0].length;
        continue;
      }
    }

    // 布尔与 null 关键字
    if (code.startsWith("true", i) && !isIdentChar(code[i + 4])) {
      pushToken(tokens, "boolean", "true");
      i += 4;
      continue;
    }
    if (code.startsWith("false", i) && !isIdentChar(code[i + 5])) {
      pushToken(tokens, "boolean", "false");
      i += 5;
      continue;
    }
    if (code.startsWith("null", i) && !isIdentChar(code[i + 4])) {
      pushToken(tokens, "null", "null");
      i += 4;
      continue;
    }

    pushToken(tokens, "plain", ch);
    i += 1;
  }

  return tokens;
}

function isIdentChar(ch: string | undefined): boolean {
  if (!ch) return false;
  return /[A-Za-z0-9_]/.test(ch);
}

/** 解析单行 `-H` 请求头字符串，识别 `Header-Name:` 与 `<PLACEHOLDER>`。 */
function tokenizeHeaderQuoted(tokens: CodeToken[], inner: string): void {
  const colonIdx = inner.indexOf(":");
  if (colonIdx > 0 && /^[A-Za-z0-9-]+$/.test(inner.slice(0, colonIdx))) {
    pushToken(tokens, "header", inner.slice(0, colonIdx));
    pushToken(tokens, "punctuation", ":");
    emitWithPlaceholders(tokens, inner.slice(colonIdx + 1), "string");
    return;
  }
  emitWithUrlsAndPlaceholders(tokens, inner, "string");
}

/** 对 bash / curl 命令进行词法切分，支持内嵌 JSON 递归高亮。 */
function tokenizeShell(code: string): CodeToken[] {
  const tokens: CodeToken[] = [];
  let i = 0;
  const len = code.length;
  let expectCommand = true;
  let expectMethod = false;
  let expectHeader = false;

  while (i < len) {
    const ch = code.charAt(i);

    // 空白与换行
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      let j = i + 1;
      while (j < len && (code[j] === " " || code[j] === "\t" || code[j] === "\r" || code[j] === "\n")) {
        j += 1;
      }
      const ws = code.slice(i, j);
      pushToken(tokens, "plain", ws);
      if (ws.includes("\n")) {
        // 若上一非空字符是反斜杠续行符，expectCommand 已置为 false
        if (expectCommand) {
          expectCommand = true;
        } else {
          // 仅在真正换行且非续行时重置命令状态
          const prevNonWs = findPrevNonSpace(tokens, tokens.length - 2);
          if (prevNonWs !== "\\") {
            expectCommand = true;
            expectMethod = false;
            expectHeader = false;
          }
        }
      }
      i = j;
      continue;
    }

    // 注释行
    if (ch === "#" && (i === 0 || code[i - 1] === "\n" || code[i - 1] === " " || code[i - 1] === "\t")) {
      let j = i;
      while (j < len && code[j] !== "\n") j += 1;
      pushToken(tokens, "comment", code.slice(i, j));
      i = j;
      continue;
    }

    // 续行符与运算符
    if (ch === "\\" && (code[i + 1] === "\n" || code[i + 1] === "\r")) {
      pushToken(tokens, "operator", ch);
      expectCommand = false;
      i += 1;
      continue;
    }
    if (code.startsWith("&&", i) || code.startsWith("||", i)) {
      pushToken(tokens, "operator", code.slice(i, i + 2));
      expectCommand = true;
      expectMethod = false;
      expectHeader = false;
      i += 2;
      continue;
    }
    if (ch === "|" || ch === ";") {
      pushToken(tokens, "operator", ch);
      expectCommand = true;
      expectMethod = false;
      expectHeader = false;
      i += 1;
      continue;
    }

    // 单引号字符串（内嵌 JSON 自动递归高亮）
    if (ch === "'") {
      let j = i + 1;
      while (j < len && code[j] !== "'") j += 1;
      const hasClose = j < len && code[j] === "'";
      const inner = code.slice(i + 1, j);
      const trimmed = inner.trim();

      if (hasClose && (trimmed.startsWith("{") || trimmed.startsWith("["))) {
        pushToken(tokens, "punctuation", "'");
        const jsonTokens = tokenizeJson(inner);
        for (const t of jsonTokens) pushToken(tokens, t.type, t.value);
        pushToken(tokens, "punctuation", "'");
      } else if (expectHeader) {
        pushToken(tokens, "punctuation", "'");
        tokenizeHeaderQuoted(tokens, inner);
        if (hasClose) pushToken(tokens, "punctuation", "'");
      } else {
        pushToken(tokens, "punctuation", "'");
        emitWithUrlsAndPlaceholders(tokens, inner, "string");
        if (hasClose) pushToken(tokens, "punctuation", "'");
      }
      expectCommand = false;
      expectMethod = false;
      expectHeader = false;
      i = hasClose ? j + 1 : j;
      continue;
    }

    // 双引号字符串
    if (ch === "\"") {
      let j = i + 1;
      while (j < len) {
        if (code[j] === "\\") {
          j += 2;
          continue;
        }
        if (code[j] === "\"") break;
        j += 1;
      }
      const hasClose = j < len && code[j] === "\"";
      const inner = code.slice(i + 1, j);
      if (expectHeader) {
        pushToken(tokens, "punctuation", "\"");
        tokenizeHeaderQuoted(tokens, inner);
        if (hasClose) pushToken(tokens, "punctuation", "\"");
      } else {
        pushToken(tokens, "punctuation", "\"");
        emitWithUrlsAndPlaceholders(tokens, inner, "string");
        if (hasClose) pushToken(tokens, "punctuation", "\"");
      }
      expectCommand = false;
      expectMethod = false;
      expectHeader = false;
      i = hasClose ? j + 1 : j;
      continue;
    }

    // 读取裸词
    let j = i;
    while (j < len && !/[\s'"\\|;&]/.test(code.charAt(j))) {
      j += 1;
    }
    const word = code.slice(i, j);
    if (!word) {
      pushToken(tokens, "plain", ch);
      i += 1;
      continue;
    }

    if (expectCommand) {
      pushToken(tokens, "command", word);
      expectCommand = false;
      i = j;
      continue;
    }

    if (word.startsWith("-") && word.length > 1 && /^--?[A-Za-z][A-Za-z0-9-]*$/.test(word)) {
      pushToken(tokens, "flag", word);
      expectMethod = word === "-X" || word === "--request";
      expectHeader = word === "-H" || word === "--header";
      i = j;
      continue;
    }

    if (expectMethod && HTTP_METHODS.has(word.toUpperCase())) {
      pushToken(tokens, "method", word);
      expectMethod = false;
      i = j;
      continue;
    }

    if (word.startsWith("http://") || word.startsWith("https://")) {
      emitWithUrlsAndPlaceholders(tokens, word, "url");
      expectMethod = false;
      expectHeader = false;
      i = j;
      continue;
    }

    if (HTTP_METHODS.has(word)) {
      pushToken(tokens, "method", word);
      expectMethod = false;
      expectHeader = false;
      i = j;
      continue;
    }

    if (word.includes("<") && word.includes(">")) {
      emitWithPlaceholders(tokens, word, "plain");
      expectMethod = false;
      expectHeader = false;
      i = j;
      continue;
    }

    pushToken(tokens, "plain", word);
    expectMethod = false;
    expectHeader = false;
    i = j;
  }

  return tokens;
}

function findPrevNonSpace(tokens: CodeToken[], startIdx: number): string {
  for (let idx = startIdx; idx >= 0; idx -= 1) {
    const tok = tokens[idx];
    if (!tok) continue;
    const trimmed = tok.value.trim();
    if (trimmed) return trimmed;
  }
  return "";
}

/** 对 HTTP 请求/响应报文进行词法切分，空行后的 JSON 体自动递归高亮。 */
function tokenizeHttp(code: string): CodeToken[] {
  const tokens: CodeToken[] = [];
  const lines = code.split(/(\r?\n)/);
  let inBody = false;
  let bodyBuffer = "";
  let lineIndex = 0;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const part = lines[idx] ?? "";
    if (inBody) {
      bodyBuffer += part;
      continue;
    }
    if (part === "\n" || part === "\r\n") {
      pushToken(tokens, "plain", part);
      continue;
    }
    if (part === "" && idx > 0) {
      inBody = true;
      continue;
    }

    // 首行：请求行或响应状态行
    if (lineIndex === 0) {
      const reqMatch = /^([A-Z]+)(\s+)(\S+)(\s+)(HTTP\/\d+(?:\.\d+)?)$/.exec(part);
      if (reqMatch) {
        const [, reqMethod = "", reqSp1 = "", reqTarget = "", reqSp2 = "", reqProto = ""] = reqMatch;
        if (HTTP_METHODS.has(reqMethod)) {
          pushToken(tokens, "method", reqMethod);
          pushToken(tokens, "plain", reqSp1);
          emitWithUrlsAndPlaceholders(tokens, reqTarget, "url");
          pushToken(tokens, "plain", reqSp2);
          pushToken(tokens, "command", reqProto);
          lineIndex += 1;
          continue;
        }
      }
      const resMatch = /^(HTTP\/\d+(?:\.\d+)?)(\s+)(\d{3})(.*)$/.exec(part);
      if (resMatch) {
        const [, resProto = "", resSp = "", resCode = "", resReason = ""] = resMatch;
        pushToken(tokens, "command", resProto);
        pushToken(tokens, "plain", resSp);
        pushToken(tokens, "status", resCode);
        emitWithPlaceholders(tokens, resReason, "plain");
        lineIndex += 1;
        continue;
      }
    }

    // Header 行
    const hdrMatch = /^([A-Za-z0-9-]+)(:)(.*)$/.exec(part);
    if (hdrMatch) {
      const [, hdrName = "", hdrColon = "", hdrVal = ""] = hdrMatch;
      pushToken(tokens, "header", hdrName);
      pushToken(tokens, "punctuation", hdrColon);
      emitWithUrlsAndPlaceholders(tokens, hdrVal, "string");
      lineIndex += 1;
      continue;
    }

    emitWithUrlsAndPlaceholders(tokens, part, "plain");
    lineIndex += 1;
  }

  if (bodyBuffer) {
    const trimmed = bodyBuffer.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      const jsonTokens = tokenizeJson(bodyBuffer);
      for (const t of jsonTokens) pushToken(tokens, t.type, t.value);
    } else {
      emitWithUrlsAndPlaceholders(tokens, bodyBuffer, "plain");
    }
  }

  return tokens;
}

/**
 * 将代码字符串拆分为带语义类型的词法令牌数组。
 * 保证 `tokens.map((t) => t.value).join("") === code`。
 */
export function tokenizeCode(code: string, lang: CodeLanguage = "text"): CodeToken[] {
  if (!code) return [];
  switch (lang) {
    case "bash":
    case "curl":
      return tokenizeShell(code);
    case "json":
      return tokenizeJson(code);
    case "http":
      return tokenizeHttp(code);
    case "text":
    default:
      return [{ type: "plain", value: code }];
  }
}

/**
 * 将代码字符串高亮为安全转义的 HTML 片段（使用 `.lk-tok-*` 类名）。
 */
export function highlightCodeToHtml(code: string, lang: CodeLanguage = "text"): string {
  const tokens = tokenizeCode(code, lang);
  return tokens
    .map((token) => {
      const safe = escapeHtml(token.value);
      if (token.type === "plain") return safe;
      return `<span class="lk-tok-${token.type}">${safe}</span>`;
    })
    .join("");
}
