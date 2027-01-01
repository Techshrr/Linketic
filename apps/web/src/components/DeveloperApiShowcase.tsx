import { useState } from "react";
import { Icon, tokenizeCode, writeClipboard, type CodeLanguage } from "@linketic/ui";

export interface ApiShowcaseTab {
  id: string;
  label: string;
  badge: string;
  badgeTone: "method" | "lang" | "warn";
  title: string;
  language: CodeLanguage;
  code: string;
  note: string;
}

export interface DeveloperApiShowcaseProps {
  tabs: readonly ApiShowcaseTab[];
}

/**
 * 开发者页交互式真实契约示例切换器（无装饰圆点，独立横向滚动，复制带状态与无障碍反馈）
 */
export function DeveloperApiShowcase({ tabs }: DeveloperApiShowcaseProps) {
  const [activeId, setActiveId] = useState<string>(tabs[0]?.id ?? "");
  const [copyFeedback, setCopyFeedback] = useState<{ id: string; ok: boolean } | null>(null);
  const current = tabs.find((item) => item.id === activeId) ?? tabs[0];
  if (!current) return null;

  const tokens = tokenizeCode(current.code, current.language);
  const isCopied = copyFeedback?.id === current.id && copyFeedback.ok;
  const isCopyFailed = copyFeedback?.id === current.id && !copyFeedback.ok;

  const handleCopy = async () => {
    const ok = await writeClipboard(current.code);
    setCopyFeedback({ id: current.id, ok });
    window.setTimeout(() => {
      setCopyFeedback((prev) => (prev?.id === current.id ? null : prev));
    }, 1800);
  };

  return (
    <div className="dev-showcase">
      <div className="dev-showcase-tabs" role="tablist" aria-label="切换 API 示例类型">
        {tabs.map((tab) => {
          const selected = tab.id === current.id;
          return (
            <button
              key={tab.id}
              id={`api-tab-${tab.id}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`api-panel-${tab.id}`}
              className={`dev-showcase-tab${selected ? " is-active" : ""}`}
              onClick={() => {
                setActiveId(tab.id);
                setCopyFeedback(null);
              }}
            >
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      <section
        id={`api-panel-${current.id}`}
        role="tabpanel"
        aria-labelledby={`api-tab-${current.id}`}
        className="dev-terminal dev-terminal-clean"
      >
        <div className="dev-terminal-bar">
          <span
            className={
              current.badgeTone === "method"
                ? "dev-terminal-method"
                : current.badgeTone === "warn"
                  ? "dev-terminal-lang dev-terminal-status-warn"
                  : "dev-terminal-lang"
            }
          >
            {current.badge}
          </span>
          <span className="lk-mono dev-terminal-label">{current.title}</span>
          <button
            type="button"
            className="dev-copy-btn"
            data-copied={isCopied ? "true" : isCopyFailed ? "false" : undefined}
            onClick={() => {
              void handleCopy();
            }}
          >
            <Icon name={isCopied ? "copied" : isCopyFailed ? "warning" : "copy"} size={13} />
            <span>{isCopied ? "已复制" : isCopyFailed ? "复制失败" : "复制"}</span>
          </button>
        </div>

        <pre className="dev-terminal-code" tabIndex={0}>
          <code key={current.id}>
            {tokens.map((token, idx) =>
              token.type === "plain" ? (
                token.value
              ) : (
                <span key={`${current.id}-${idx}`} className={`lk-tok-${token.type}`}>
                  {token.value}
                </span>
              ),
            )}
          </code>
        </pre>

        <div className="dev-terminal-foot" aria-live="polite">
          <span>
            {isCopied
              ? "已复制到剪贴板（占位参数请在本地替换为实际值）。"
              : isCopyFailed
                ? "复制失败，请手动选中复制。"
                : current.note}
          </span>
        </div>
      </section>
    </div>
  );
}
