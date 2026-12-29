import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { cn } from "../utils/cn";
import {
  tokenizeCode,
  type CodeLanguage,
  type CodeToken,
} from "../utils/syntaxHighlight";
import { writeClipboard } from "./CopyField";

export interface CodeBlockProps {
  /** 要展示的原始代码文本（复制时保留完整原文） */
  code: string;
  /** 语法高亮语言类型 */
  language?: CodeLanguage;
  /** 顶栏左侧标题（可选，如「创建短链」或「请求示例」） */
  title?: string;
  /** 顶栏徽章（可选，如「cURL」「JSON」「POST」） */
  badge?: string;
  /** 是否显示等宽行号 */
  showLineNumbers?: boolean;
  /** 是否显示一键复制按钮（默认 true） */
  copyable?: boolean;
  className?: string;
}

const DEFAULT_LANG_BADGE: Record<CodeLanguage, string> = {
  bash: "Shell",
  curl: "cURL",
  json: "JSON",
  http: "HTTP",
  text: "TEXT",
};

/** 将令牌流按换行符拆分为行数组，避免 dangerouslySetInnerHTML 风险并支持精准行号对齐。 */
function splitTokensIntoLines(tokens: CodeToken[]): CodeToken[][] {
  const lines: CodeToken[][] = [[]];
  for (const token of tokens) {
    const parts = token.value.split("\n");
    for (let i = 0; i < parts.length; i += 1) {
      if (i > 0) lines.push([]);
      const seg = parts[i];
      if (seg) {
        lines[lines.length - 1]?.push({ type: token.type, value: seg });
      }
    }
  }
  return lines;
}

export function CodeBlock({
  code,
  language = "text",
  title,
  badge,
  showLineNumbers = false,
  copyable = true,
  className,
}: CodeBlockProps) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  useEffect(() => {
    setCopied(false);
  }, [code]);

  const normalizedCode = useMemo(() => code.replace(/\r\n/g, "\n"), [code]);
  const tokens = useMemo(
    () => tokenizeCode(normalizedCode, language),
    [normalizedCode, language],
  );
  const lines = useMemo(() => {
    if (!showLineNumbers) return [];
    const split = splitTokensIntoLines(tokens);
    // 若原始代码以单个换行结尾且行数大于 1，不额外渲染尾部空白行号
    const lastLine = split[split.length - 1];
    if (split.length > 1 && lastLine && lastLine.length === 0) {
      return split.slice(0, -1);
    }
    return split;
  }, [showLineNumbers, tokens]);

  const resolvedBadge = badge ?? (title ? undefined : DEFAULT_LANG_BADGE[language]);
  const showHeader = Boolean(title || resolvedBadge || copyable);

  const handleCopy = async () => {
    if (!code) return;
    if (timerRef.current) clearTimeout(timerRef.current);
    const ok = await writeClipboard(code);
    if (!ok) return;
    setCopied(true);
    timerRef.current = setTimeout(() => {
      setCopied(false);
    }, 2000);
  };

  return (
    <div className={cn("lk-codeblock", className)} data-lang={language}>
      {showHeader ? (
        <div className="lk-codeblock-head">
          <div className="lk-codeblock-meta">
            <span className="lk-codeblock-dots" aria-hidden="true">
              <span />
              <span />
              <span />
            </span>
            {title ? <span className="lk-codeblock-title">{title}</span> : null}
            {resolvedBadge ? (
              <span className="lk-codeblock-badge">{resolvedBadge}</span>
            ) : null}
          </div>
          {copyable ? (
            <button
              type="button"
              className="lk-codeblock-copy"
              data-copied={copied ? "true" : undefined}
              onClick={() => {
                void handleCopy();
              }}
              aria-label={copied ? "已复制代码" : "复制代码"}
            >
              {copied ? (
                <>
                  <Check size={13} strokeWidth={2.2} aria-hidden="true" />
                  <span>已复制 ✓</span>
                </>
              ) : (
                <>
                  <Copy size={13} strokeWidth={1.8} aria-hidden="true" />
                  <span>复制</span>
                </>
              )}
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="lk-codeblock-scroll">
        <pre className="lk-codeblock-pre">
          <code className="lk-codeblock-code">
            {showLineNumbers
              ? lines.map((lineTokens, lineIdx) => (
                  <span key={lineIdx} className="lk-codeblock-line">
                    <span className="lk-codeblock-ln" aria-hidden="true">
                      {lineIdx + 1}
                    </span>
                    <span className="lk-codeblock-lc">
                      {lineTokens.length === 0 ? "\u00a0" : null}
                      {lineTokens.map((tok, tokIdx) =>
                        tok.type === "plain" ? (
                          tok.value
                        ) : (
                          <span key={tokIdx} className={`lk-tok-${tok.type}`}>
                            {tok.value}
                          </span>
                        ),
                      )}
                    </span>
                  </span>
                ))
              : tokens.map((tok, tokIdx) =>
                  tok.type === "plain" ? (
                    tok.value
                  ) : (
                    <span key={tokIdx} className={`lk-tok-${tok.type}`}>
                      {tok.value}
                    </span>
                  ),
                )}
          </code>
        </pre>
      </div>
    </div>
  );
}
