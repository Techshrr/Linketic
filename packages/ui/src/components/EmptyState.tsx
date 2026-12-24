import type { ReactNode } from "react";
import { Inbox, Lock, SearchX, ServerCrash } from "lucide-react";
import { cn } from "../utils/cn";

/** 严格区分四种空态语义（docs/04-design.md） */
export type EmptyStateKind = "empty" | "no-match" | "forbidden" | "error";

export interface EmptyStateProps {
  kind: EmptyStateKind;
  title?: string;
  description?: string;
  action?: ReactNode;
  secondaryAction?: ReactNode;
  className?: string;
}

const DEFAULTS: Record<EmptyStateKind, { title: string; description: string }> = {
  empty: {
    title: "还没有内容",
    description: "点击下方按钮创建第一条记录，创建后可随时编辑、复制或暂停。",
  },
  "no-match": {
    title: "没有找到匹配项",
    description: "当前搜索或筛选条件未命中任何记录，可以尝试清空筛选条件后重试。",
  },
  forbidden: {
    title: "无权查看此内容",
    description: "当前账号或工作空间角色没有访问权限。如需使用，请联系空间管理员。",
  },
  error: {
    title: "服务暂时不可用",
    description: "加载数据时出现问题，请稍后重试；若持续失败，请记录请求编号联系支持。",
  },
};

function renderEmptyIcon(kind: EmptyStateKind) {
  switch (kind) {
    case "no-match":
      return <SearchX size={24} strokeWidth={1.8} aria-hidden="true" />;
    case "forbidden":
      return <Lock size={24} strokeWidth={1.8} aria-hidden="true" />;
    case "error":
      return <ServerCrash size={24} strokeWidth={1.8} aria-hidden="true" />;
    case "empty":
    default:
      return <Inbox size={24} strokeWidth={1.8} aria-hidden="true" />;
  }
}

export function EmptyState({
  kind,
  title,
  description,
  action,
  secondaryAction,
  className,
}: EmptyStateProps) {
  const defaults = DEFAULTS[kind];
  const resolvedTitle = title ?? defaults.title;
  const resolvedDescription = description ?? defaults.description;

  return (
    <section
      className={cn("lk-empty", className)}
      data-kind={kind}
      role={kind === "error" ? "alert" : "status"}
    >
      <div className="lk-empty-icon">{renderEmptyIcon(kind)}</div>
      <h3 className="lk-empty-title">{resolvedTitle}</h3>
      <p className="lk-empty-desc">{resolvedDescription}</p>
      {action || secondaryAction ? (
        <div className="lk-empty-actions">
          {action}
          {secondaryAction}
        </div>
      ) : null}
    </section>
  );
}
