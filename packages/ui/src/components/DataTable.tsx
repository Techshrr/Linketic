import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronUp, Settings } from "../icons";
import { Button } from "./Button";
import { EmptyState, type EmptyStateKind } from "./EmptyState";
import { cn } from "../utils/cn";

export interface DataTableColumn<T extends { id: string }> {
  key: string;
  header: string;
  /** 是否允许用户在「列设置」中隐藏 */
  hideable?: boolean;
  /** 初始是否隐藏 */
  defaultHidden?: boolean;
  /** 是否支持排序 */
  sortable?: boolean;
  align?: "left" | "right";
  width?: string;
  numeric?: boolean;
  render: (row: T) => ReactNode;
}

export interface DataTableSortState {
  columnKey: string;
  direction: "asc" | "desc";
}

export interface DataTableBulkResult {
  succeeded: number;
  skipped: number;
  failed: number;
  message?: string;
}

export interface DataTableProps<T extends { id: string }> {
  /** 读屏说明表格用途 */
  caption: string;
  rows: readonly T[];
  columns: readonly DataTableColumn<T>[];
  loading?: boolean;
  error?: boolean;
  emptyKind?: EmptyStateKind;
  emptyAction?: ReactNode;
  onRetry?: () => void;

  /** 排序控制（可受控） */
  sort?: DataTableSortState | null;
  onSortChange?: (next: DataTableSortState) => void;
  sortDescription?: string;

  /** 勾选与批量操作（严格限定当前页已勾选 ID，不默认跨页全选） */
  selectable?: boolean;
  selectedIds?: ReadonlySet<string>;
  onSelectedIdsChange?: (next: Set<string>) => void;
  /** 为行勾选框提供可读名称（如资源标题/别名），默认回退行 id */
  getRowLabel?: (row: T) => string;
  renderBulkActions?: (selectedIds: string[], clearSelection: () => void) => ReactNode;
  bulkResult?: DataTableBulkResult | null;

  /** 游标分页 */
  hasPrevPage?: boolean;
  hasNextPage?: boolean;
  onPrevPage?: () => void;
  onNextPage?: () => void;
  pageSummary?: string;

  className?: string;
}

export function DataTable<T extends { id: string }>({
  caption,
  rows,
  columns,
  loading = false,
  error = false,
  emptyKind = "empty",
  emptyAction,
  onRetry,
  sort = null,
  onSortChange,
  sortDescription,
  selectable = false,
  selectedIds,
  onSelectedIdsChange,
  getRowLabel,
  renderBulkActions,
  bulkResult = null,
  hasPrevPage = false,
  hasNextPage = false,
  onPrevPage,
  onNextPage,
  pageSummary,
  className,
}: DataTableProps<T>) {
  const menuId = useId();
  const colMenuRef = useRef<HTMLDivElement>(null);
  const selectAllRef = useRef<HTMLInputElement>(null);
  const [colMenuOpen, setColMenuOpen] = useState(false);

  const [hiddenCols, setHiddenCols] = useState<Set<string>>(() => {
    const initial = new Set<string>();
    for (const col of columns) {
      if (col.hideable && col.defaultHidden) {
        initial.add(col.key);
      }
    }
    return initial;
  });

  const [internalSelected, setInternalSelected] = useState<Set<string>>(() => new Set());
  const activeSelected = selectedIds ?? internalSelected;

  const updateSelected = (next: Set<string>) => {
    if (onSelectedIdsChange) {
      onSelectedIdsChange(next);
    } else {
      setInternalSelected(next);
    }
  };

  const hideableColumns = columns.filter((col) => col.hideable);
  const visibleColumns = columns.filter((col) => !hiddenCols.has(col.key));

  const currentPageIds = rows.map((row) => row.id);
  const currentSelectedIds = currentPageIds.filter((id) => activeSelected.has(id));
  const allCurrentSelected =
    currentPageIds.length > 0 && currentSelectedIds.length === currentPageIds.length;
  const someCurrentSelected =
    currentSelectedIds.length > 0 && currentSelectedIds.length < currentPageIds.length;

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = someCurrentSelected;
    }
  }, [someCurrentSelected]);

  useEffect(() => {
    if (!colMenuOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setColMenuOpen(false);
    };
    const onClickOutside = (event: MouseEvent) => {
      if (colMenuRef.current && !colMenuRef.current.contains(event.target as Node)) {
        setColMenuOpen(false);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("mousedown", onClickOutside);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("mousedown", onClickOutside);
    };
  }, [colMenuOpen]);

  const toggleAllCurrentPage = () => {
    const next = new Set(activeSelected);
    if (allCurrentSelected) {
      for (const id of currentPageIds) next.delete(id);
    } else {
      for (const id of currentPageIds) next.add(id);
    }
    updateSelected(next);
  };

  const toggleRow = (id: string) => {
    const next = new Set(activeSelected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    updateSelected(next);
  };

  const handleSortClick = (colKey: string) => {
    if (!onSortChange) return;
    if (sort && sort.columnKey === colKey) {
      onSortChange({
        columnKey: colKey,
        direction: sort.direction === "asc" ? "desc" : "asc",
      });
    } else {
      onSortChange({ columnKey: colKey, direction: "desc" });
    }
  };

  const toggleColumnVisibility = (colKey: string) => {
    setHiddenCols((prev) => {
      const next = new Set(prev);
      if (next.has(colKey)) {
        next.delete(colKey);
      } else {
        next.add(colKey);
      }
      return next;
    });
  };

  const showToolbar =
    selectable || hideableColumns.length > 0 || Boolean(sortDescription) || Boolean(bulkResult);
  const showPagination = Boolean(onPrevPage || onNextPage || pageSummary);

  return (
    <div className={cn("lk-table-shell", className)}>
      {showToolbar ? (
        <div className="lk-table-toolbar">
          <div className="lk-table-toolbar-left">
            {currentSelectedIds.length > 0 ? (
              <div className="lk-table-bulk" role="region" aria-label="当前页批量操作栏">
                <span className="lk-table-bulk-count lk-tabular">
                  已选当前页 <strong>{currentSelectedIds.length}</strong> 项（不会默认跨页全选）
                </span>
                {renderBulkActions
                  ? renderBulkActions(currentSelectedIds, () => updateSelected(new Set()))
                  : null}
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => updateSelected(new Set())}
                >
                  取消选择
                </Button>
              </div>
            ) : sortDescription ? (
              <span className="lk-table-sort-note">{sortDescription}</span>
            ) : (
              <span className="lk-table-sort-note">
                {selectable ? "勾选仅作用于当前页已选项。" : ""}
              </span>
            )}
          </div>

          {hideableColumns.length > 0 ? (
            <div className="lk-table-col-wrap" ref={colMenuRef}>
              <button
                type="button"
                className="lk-btn lk-btn-secondary lk-btn-sm"
                aria-expanded={colMenuOpen}
                aria-controls={menuId}
                onClick={() => setColMenuOpen((prev) => !prev)}
              >
                <Settings size={15} strokeWidth={1.8} aria-hidden="true" />
                <span>显示列</span>
              </button>
              {colMenuOpen ? (
                <div id={menuId} className="lk-table-col-menu" role="group" aria-label="选择要显示的列">
                  {hideableColumns.map((col) => {
                    const checked = !hiddenCols.has(col.key);
                    return (
                      <label key={col.key} className="lk-table-col-option">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleColumnVisibility(col.key)}
                        />
                        <span>{col.header}</span>
                      </label>
                    );
                  })}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {bulkResult ? (
        <div className="lk-table-bulk-result" role="status" aria-live="polite">
          <span>
            批量处理结果：成功 <strong className="lk-tabular">{bulkResult.succeeded}</strong> 项，跳过{" "}
            <strong className="lk-tabular">{bulkResult.skipped}</strong> 项，失败{" "}
            <strong className="lk-tabular">{bulkResult.failed}</strong> 项。
          </span>
          {bulkResult.message ? <span>{bulkResult.message}</span> : null}
        </div>
      ) : null}

      {error ? (
        <EmptyState
          kind="error"
          action={
            onRetry ? (
              <Button variant="secondary" onClick={onRetry}>
                重新加载
              </Button>
            ) : undefined
          }
        />
      ) : loading ? (
        <div className="lk-table-loading" role="status" aria-live="polite">
          <span className="lk-spinner" aria-hidden="true" />
          <span>正在加载数据…</span>
        </div>
      ) : rows.length === 0 ? (
        <EmptyState kind={emptyKind} action={emptyAction} />
      ) : (
        <div className="lk-table-scroll">
          <table className="lk-table">
            <caption className="lk-sr-only">{caption}</caption>
            <thead>
              <tr>
                {selectable ? (
                  <th scope="col" className="lk-table-check-col">
                    <input
                      ref={selectAllRef}
                      type="checkbox"
                      checked={allCurrentSelected}
                      onChange={toggleAllCurrentPage}
                      aria-label="全选当前页"
                    />
                  </th>
                ) : null}
                {visibleColumns.map((col) => {
                  const isSorted = sort?.columnKey === col.key;
                  const ariaSort = isSorted
                    ? sort?.direction === "asc"
                      ? "ascending"
                      : "descending"
                    : col.sortable
                      ? "none"
                      : undefined;

                  return (
                    <th
                      key={col.key}
                      scope="col"
                      style={{ width: col.width }}
                      className={cn(col.align === "right" && "lk-table-right")}
                      aria-sort={ariaSort}
                    >
                      {col.sortable && onSortChange ? (
                        <button
                          type="button"
                          className="lk-table-sort-btn"
                          onClick={() => handleSortClick(col.key)}
                        >
                          <span>{col.header}</span>
                          {isSorted ? (
                            sort?.direction === "asc" ? (
                              <ChevronUp size={14} strokeWidth={2} aria-hidden="true" />
                            ) : (
                              <ChevronDown size={14} strokeWidth={2} aria-hidden="true" />
                            )
                          ) : null}
                        </button>
                      ) : (
                        col.header
                      )}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const checked = activeSelected.has(row.id);
                return (
                  <tr key={row.id} data-selected={checked ? "true" : undefined}>
                    {selectable ? (
                      <td className="lk-table-check-col">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleRow(row.id)}
                          aria-label={`选择 ${getRowLabel ? getRowLabel(row) : row.id}`}
                        />
                      </td>
                    ) : null}
                    {visibleColumns.map((col) => (
                      <td
                        key={col.key}
                        className={cn(
                          col.align === "right" && "lk-table-right",
                          col.numeric && "lk-tabular",
                        )}
                      >
                        {col.render(row)}
                      </td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {showPagination ? (
        <nav className="lk-table-pagination" aria-label="表格游标分页">
          <span className="lk-table-page-summary lk-tabular">{pageSummary ?? ""}</span>
          <div className="lk-table-page-actions">
            <Button
              variant="secondary"
              size="sm"
              disabled={!hasPrevPage || loading}
              onClick={onPrevPage}
            >
              上一页
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={!hasNextPage || loading}
              onClick={onNextPage}
            >
              下一页
            </Button>
          </div>
        </nav>
      ) : null}
    </div>
  );
}
