import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type ReactNode,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  Alert,
  Button,
  EmptyState,
  Eye,
  EyeOff,
  Field,
  Icon,
  InlineCopyLink,
  Select,
  Skeleton,
  StatusBadge,
  TextArea,
  TextInput,
  toast,
  useFeedback,
} from "@linketic/ui";
import { DashboardShell } from "../components/DashboardShell";
import {
  ApiError,
  fetchResourceDetail,
  fetchWorkspaceDomains,
  formatApiError,
  type ResourceItem,
} from "../lib/api";
import { queryWorkspaceResources } from "../lib/apiM3";
import {
  BIO_THEMES,
  createBioResource,
  getBioDraft,
  makeDefaultBioDoc,
  publishBioDraft,
  saveBioDraft,
  type BioBlock,
  type BioDoc,
  type BioDraftWithETag,
} from "../lib/apiM5";
import { useAuth } from "../lib/auth";
import { buildScopePrefix, useScope } from "../lib/scope";
import { getResourceStatusMeta } from "../lib/resourceStatus";

const BLOCK_TYPE_LABEL: Record<BioBlock["type"], string> = {
  link: "链接按钮",
  heading: "分区标题",
  divider: "分隔线",
  social_bar: "社交图标栏",
  file_card: "文件卡片",
  embed_media: "媒体卡片",
};

function cloneBlockData<T>(data: T): T {
  if (typeof structuredClone === "function") {
    return structuredClone(data);
  }
  return JSON.parse(JSON.stringify(data)) as T;
}

/** 按 WCAG 相对亮度为品牌主色自动选择高对比深/浅前景文字色 */
function pickContrastTextColor(hex: string | undefined): string {
  const raw = (hex ?? "#1649c6").trim().replace(/^#/, "");
  const full =
    raw.length === 3
      ? raw
          .split("")
          .map((ch) => ch + ch)
          .join("")
      : raw;
  if (!/^[0-9a-f]{6}$/i.test(full)) return "#ffffff";
  const r = parseInt(full.slice(0, 2), 16) / 255;
  const g = parseInt(full.slice(2, 4), 16) / 255;
  const b = parseInt(full.slice(4, 6), 16) / 255;
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  const luminance = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  return luminance > 0.45 ? "#09090b" : "#ffffff";
}

function makeUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}

function makeBlock(type: BioBlock["type"]): BioBlock {
  const id = makeUuid();
  switch (type) {
    case "link":
      return { id, type: "link", visible: true, data: { label: "我的网站", url: "https://example.com" } };
    case "heading":
      return { id, type: "heading", visible: true, data: { text: "精选内容" } };
    case "divider":
      return { id, type: "divider", visible: true, data: { label: "更多" } };
    case "social_bar":
      return {
        id,
        type: "social_bar",
        visible: true,
        data: { links: [{ label: "GitHub", network: "github", url: "https://github.com" }] },
      };
    case "file_card":
      return {
        id,
        type: "file_card",
        visible: true,
        data: { resource_id: "", label: "下载资料" },
      };
    case "embed_media":
      return {
        id,
        type: "embed_media",
        visible: true,
        data: { provider: "youtube", video_id: "" },
      };
  }
}

function SortableBlockItem({
  block,
  index,
  total,
  selected,
  readOnly,
  onSelect,
  onMove,
  onToggleVisible,
  onDuplicate,
  onDelete,
  editorContent,
}: {
  block: BioBlock;
  index: number;
  total: number;
  selected: boolean;
  readOnly?: boolean;
  onSelect: () => void;
  onMove: (delta: number) => void;
  onToggleVisible: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
  editorContent?: ReactNode;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: block.id,
  });

  const style: CSSProperties = {
    ...(transform ? { transform: CSS.Transform.toString(transform) } : {}),
    ...(transition ? { transition } : {}),
    opacity: isDragging ? 0.72 : 1,
  };

  const title =
    block.type === "link"
      ? block.data.label
      : block.type === "heading"
        ? block.data.text
        : block.type === "divider"
          ? block.data.label || "分隔线"
          : block.type === "file_card"
            ? block.data.label
            : block.type === "embed_media"
              ? `${block.data.provider}:${block.data.video_id}`
              : `社交栏（${block.data.links.length} 项）`;

  const highlighted = selected || isDragging;

  return (
    <div
      ref={setNodeRef}
      style={style}
      className={`text-sm transition-colors duration-150 ${
        highlighted
          ? "bg-[var(--brand-soft)]/50"
          : "dash-list-row"
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 px-2 py-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <button
            type="button"
            disabled={readOnly}
            className="cursor-grab rounded px-1.5 py-1 text-xs text-[var(--muted)] hover:bg-[var(--surface-subtle)] disabled:cursor-not-allowed disabled:opacity-35"
            aria-label={`拖动排序 ${title}（支持 Space 和方向键）`}
            {...(readOnly ? {} : attributes)}
            {...(readOnly ? {} : listeners)}
          >
            ⋮⋮
          </button>
          <button
            type="button"
            onClick={onSelect}
            aria-expanded={selected}
            className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-left"
          >
            <span className="truncate font-medium text-[var(--fg)]">{title}</span>
            <span className="shrink-0 text-xs text-[var(--muted)]">
              {BLOCK_TYPE_LABEL[block.type]}
              {!block.visible ? " · 已隐藏" : ""}
            </span>
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-xs text-[var(--muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--fg)] disabled:opacity-35"
            disabled={readOnly || index === 0}
            aria-label="上移"
            title="上移"
            onClick={() => onMove(-1)}
          >
            ↑
          </button>
          <button
            type="button"
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-xs text-[var(--muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--fg)] disabled:opacity-35"
            disabled={readOnly || index === total - 1}
            aria-label="下移"
            title="下移"
            onClick={() => onMove(1)}
          >
            ↓
          </button>
          <button
            type="button"
            disabled={readOnly}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--fg)] disabled:opacity-35"
            aria-label={block.visible ? "隐藏" : "显示"}
            title={block.visible ? "隐藏" : "显示"}
            onClick={onToggleVisible}
          >
            {block.visible ? (
              <Eye size={14} strokeWidth={1.8} aria-hidden="true" />
            ) : (
              <EyeOff size={14} strokeWidth={1.8} aria-hidden="true" />
            )}
          </button>
          <button
            type="button"
            disabled={readOnly}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--fg)] disabled:opacity-35"
            aria-label="复制组件"
            title="复制组件"
            onClick={onDuplicate}
          >
            <Icon name="copy" size="inline" />
          </button>
          <button
            type="button"
            disabled={readOnly}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--tone-red-fg)] hover:bg-[var(--tone-red-bg)] disabled:opacity-35"
            aria-label="删除组件"
            title="删除组件"
            onClick={onDelete}
          >
            <Icon name="trash" size="inline" />
          </button>
        </div>
      </div>

      {selected && editorContent ? (
        <div className="border-t border-[var(--line)] px-3 pb-4 pt-3.5 sm:pl-9">
          {editorContent}
        </div>
      ) : null}
    </div>
  );
}

function PhoneViewportIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
      <rect x="6" y="2" width="12" height="20" rx="2.5" />
      <path d="M12 18h.01" />
    </svg>
  );
}

function DesktopViewportIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
      <rect x="2" y="3" width="20" height="14" rx="2" />
      <path d="M8 21h8" />
      <path d="M12 17v4" />
    </svg>
  );
}

export function BioPage() {
  const { slug } = useParams({ from: "/w/$slug/bio" });
  const { user, workspaces, loading } = useAuth();
  const { scope, setWorkspaceScope } = useScope();
  const queryClient = useQueryClient();

  const currentWs = useMemo(() => workspaces.find((w) => w.slug === slug) ?? null, [workspaces, slug]);
  const wid = currentWs?.id;
  const canWrite = Boolean(currentWs && currentWs.role !== "viewer");
  const basePrefix = buildScopePrefix({ ...scope, workspaceId: wid ?? null });

  const [activeBioId, setActiveBioId] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [createDomainId, setCreateDomainId] = useState("");
  const [createSlug, setCreateSlug] = useState("");
  const [createRoot, setCreateRoot] = useState(false);
  const [createName, setCreateName] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);

  const [doc, setDoc] = useState<BioDoc | null>(null);
  const [draftLoadError, setDraftLoadError] = useState<string | null>(null);
  const [draftReloadTick, setDraftReloadTick] = useState(0);
  const [draftVersion, setDraftVersion] = useState<number>(1);
  const [dirty, setDirty] = useState(false);
  const [savingState, setSavingState] = useState<"idle" | "saving" | "saved" | "error" | "conflict">("idle");
  const [feedback, setFeedback] = useFeedback<{ tone: "ok" | "warn" | "danger"; text: string }>();
  const [selectedBlockId, setSelectedBlockId] = useState<string | null>(null);
  const [mobilePane, setMobilePane] = useState<"edit" | "preview">("edit");
  const [previewDevice, setPreviewDevice] = useState<"mobile" | "desktop">("mobile");
  const [publishing, setPublishing] = useState(false);

  const [past, setPast] = useState<BioDoc[]>([]);
  const [future, setFuture] = useState<BioDoc[]>([]);
  const autosaveTimerRef = useRef<number | null>(null);
  const draftEtagRef = useRef<string>('"1"');
  const draftVersionRef = useRef<number>(1);
  const savePromiseRef = useRef<Promise<BioDraftWithETag | null> | null>(null);
  const latestDocRef = useRef<BioDoc | null>(null);
  const activeBioIdRef = useRef<string | null>(null);

  const clearAutosaveTimer = useCallback(() => {
    if (autosaveTimerRef.current !== null) {
      window.clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    activeBioIdRef.current = activeBioId;
  }, [activeBioId]);

  useEffect(() => {
    latestDocRef.current = doc;
  }, [doc]);

  useEffect(() => {
    setWorkspaceScope({ workspaceId: wid ?? null, workspaceSlug: slug });
  }, [wid, slug, setWorkspaceScope]);

  // 切空间时立即清空旧空间选中的主页与域名，防止触发跨空间 404
  useEffect(() => {
    clearAutosaveTimer();
    activeBioIdRef.current = null;
    latestDocRef.current = null;
    setActiveBioId(null);
    setCreateDomainId("");
    setCreateOpen(false);
    setCreateSlug("");
    setCreateRoot(false);
    setCreateName("");
    setCreateError(null);
    setDoc(null);
    setDraftLoadError(null);
    setDirty(false);
    setSavingState("idle");
    setPast([]);
    setFuture([]);
    setSelectedBlockId(null);
    setFeedback(null);
  }, [wid, clearAutosaveTimer, setFeedback]);

  const domainsQuery = useQuery({
    queryKey: [...basePrefix, "domains"],
    queryFn: ({ signal }) => fetchWorkspaceDomains(wid as string, signal),
    enabled: Boolean(user && wid),
  });

  const bioListQuery = useQuery({
    queryKey: [...basePrefix, "resources", "bio-list"],
    queryFn: ({ signal }) =>
      queryWorkspaceResources(wid as string, { resource_type: "bio", limit: 50 }, signal),
    enabled: Boolean(user && wid),
  });

  const fileResourcesQuery = useQuery({
    queryKey: [...basePrefix, "resources", "file-list-for-bio"],
    queryFn: ({ signal }) =>
      queryWorkspaceResources(wid as string, { resource_type: "file", limit: 50 }, signal),
    enabled: Boolean(user && wid),
  });

  // 前端双重防御过滤，彻底杜绝非 bio / 非 file 资源混入
  const bioItems = useMemo(
    () => (bioListQuery.data?.items ?? []).filter((it) => it.resource_type === "bio"),
    [bioListQuery.data?.items],
  );
  const fileResourceItems = useMemo(
    () => (fileResourcesQuery.data?.items ?? []).filter((it) => it.resource_type === "file"),
    [fileResourcesQuery.data?.items],
  );
  const bioDomains = (domainsQuery.data ?? []).filter(
    (d) => (d.purpose === "bio" || d.purpose === "short") && d.state === "active",
  );

  useEffect(() => {
    if (!createDomainId && bioDomains.length > 0) {
      const preferred = bioDomains.find((d) => d.purpose === "bio" && !d.shared) ?? bioDomains[0];
      if (preferred) setCreateDomainId(preferred.id);
    }
  }, [createDomainId, bioDomains]);

  useEffect(() => {
    if (bioItems.length === 0) {
      if (activeBioId !== null) {
        clearAutosaveTimer();
        setActiveBioId(null);
        setDoc(null);
      }
      return;
    }
    if (!activeBioId || !bioItems.some((item) => item.id === activeBioId)) {
      clearAutosaveTimer();
      setActiveBioId(bioItems[0]!.id);
    }
  }, [activeBioId, bioItems, clearAutosaveTimer]);

  const activeResourceQuery = useQuery({
    queryKey: [...basePrefix, "resource", activeBioId ?? ""],
    queryFn: ({ signal }) => fetchResourceDetail(wid as string, activeBioId as string, signal),
    enabled: Boolean(user && wid && activeBioId),
    refetchInterval: (q) => (q.state.data?.data.review === "pending" ? 2000 : false),
  });

  // 加载选定 Bio 的最新草稿
  useEffect(() => {
    if (!user || !wid || !activeBioId) return;
    let cancelled = false;
    setDraftLoadError(null);
    clearAutosaveTimer();
    void getBioDraft(wid, activeBioId)
      .then((res) => {
        if (cancelled) return;
        draftVersionRef.current = res.data.version;
        draftEtagRef.current = res.etag;
        latestDocRef.current = res.data.draft;
        setDoc(res.data.draft);
        setDraftLoadError(null);
        setDraftVersion(res.data.version);
        setDirty(false);
        setSavingState("saved");
        setPast([]);
        setFuture([]);
        setSelectedBlockId(res.data.draft.blocks[0]?.id ?? null);
      })
      .catch((err) => {
        if (!cancelled) {
          const msg = formatApiError(err);
          setDraftLoadError(msg);
          setFeedback({ tone: "danger", text: msg });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [user, wid, activeBioId, draftReloadTick, clearAutosaveTimer]);

  // 未保存离开拦截（beforeunload）与卸载时清理自动保存定时器
  useEffect(() => {
    return () => {
      clearAutosaveTimer();
    };
  }, [clearAutosaveTimer]);

  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);

  // 串行草稿保存队列：始终清除待触发防抖、等待在途保存完成后取最新 draftEtagRef 提交，根除 412 冲突
  const persistDraft = useCallback(
    async (nextDoc: BioDoc, options?: { manual?: boolean }): Promise<BioDraftWithETag | null> => {
      if (!wid || !activeBioId) return null;
      const targetBioId = activeBioId;
      clearAutosaveTimer();

      const run = async (): Promise<BioDraftWithETag | null> => {
        const previous = savePromiseRef.current;
        if (previous) {
          await previous.catch(() => null);
        }
        if (activeBioIdRef.current !== targetBioId) {
          return null;
        }
        const docToSave = latestDocRef.current ?? nextDoc;
        setSavingState("saving");
        try {
          const res = await saveBioDraft(wid, targetBioId, draftEtagRef.current, docToSave);
          if (activeBioIdRef.current !== targetBioId) {
            return res;
          }
          draftVersionRef.current = res.data.version;
          draftEtagRef.current = res.etag;
          setDraftVersion(res.data.version);
          if (latestDocRef.current === docToSave) {
            setDirty(false);
            setSavingState("saved");
          }
          if (options?.manual) {
            toast.ok(`草稿已保存（v${res.data.version}）`);
          }
          return res;
        } catch (err) {
          if (activeBioIdRef.current !== targetBioId) {
            return null;
          }
          if (err instanceof ApiError && err.status === 412) {
            setSavingState("conflict");
            setFeedback({
              tone: "warn",
              text: "草稿已在其他窗口更新，请刷新核对后重试。",
            });
          } else {
            setSavingState("error");
            setFeedback({ tone: "danger", text: formatApiError(err) });
          }
          return null;
        }
      };

      const task = run();
      savePromiseRef.current = task;
      try {
        return await task;
      } finally {
        if (savePromiseRef.current === task) {
          savePromiseRef.current = null;
        }
      }
    },
    [wid, activeBioId, clearAutosaveTimer],
  );

  const scheduleAutosave = useCallback(
    (nextDoc: BioDoc) => {
      clearAutosaveTimer();
      autosaveTimerRef.current = window.setTimeout(() => {
        autosaveTimerRef.current = null;
        void persistDraft(nextDoc);
      }, 800);
    },
    [clearAutosaveTimer, persistDraft],
  );

  const commitDoc = useCallback(
    (updater: (prev: BioDoc) => BioDoc) => {
      if (!canWrite) return;
      setDoc((prev) => {
        if (!prev) return prev;
        const next = updater(prev);
        latestDocRef.current = next;
        setPast((p) => [...p.slice(-29), prev]);
        setFuture([]);
        setDirty(true);
        setSavingState("idle");
        scheduleAutosave(next);
        return next;
      });
    },
    [canWrite, scheduleAutosave],
  );

  const sensors = useSensors(
    useSensor(PointerSensor),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  if (loading) {
    return (
      <DashboardShell title="个人主页">
        <div className="grid gap-8 xl:grid-cols-[minmax(0,1fr)_380px]">
          <div className="space-y-4"><Skeleton width="35%" height={20} /><Skeleton lines={6} height={20} /></div>
          <div className="space-y-3"><Skeleton lines={6} height={20} /></div>
        </div>
      </DashboardShell>
    );
  }
  if (!user || !currentWs || !wid) {
    return (
      <DashboardShell title="个人主页">
        <div className="py-10 sm:py-14">
          <EmptyState kind="forbidden" title="无权访问个人主页工作台" />
        </div>
      </DashboardShell>
    );
  }

  const selectedBlock = doc?.blocks.find((b) => b.id === selectedBlockId) ?? null;
  const activeRes = activeResourceQuery.data?.data;
  const activeResMeta = activeRes ? getResourceStatusMeta(activeRes) : null;
  const selectedDomainObj = bioDomains.find((d) => d.id === createDomainId);

  const handleCreateBio = async (e: FormEvent) => {
    e.preventDefault();
    setCreateError(null);
    if (!createDomainId) {
      setCreateError("请选择发布域名。");
      return;
    }
    if (!createRoot && !createSlug.trim()) {
      setCreateError("请填写主页别名，或在私有 Bio 域上勾选绑定为根路径 /。");
      return;
    }
    try {
      const payload = makeDefaultBioDoc(createName.trim() || "我的主页");
      const created = await createBioResource(wid, {
        domain_id: createDomainId,
        ...(createRoot ? { root: true } : { slug: createSlug.trim().toLowerCase() }),
        title: createName.trim() || "我的主页",
        content_payload: payload,
      });
      setCreateOpen(false);
      setCreateSlug("");
      setCreateRoot(false);
      setCreateName("");
      await bioListQuery.refetch();
      setActiveBioId(created.data.id);
      setFeedback({ tone: "ok", text: "主页草稿已创建。" });
    } catch (err) {
      setCreateError(formatApiError(err));
    }
  };

  const handlePublish = async () => {
    if (!activeBioId || !doc) return;
    setPublishing(true);
    setFeedback(null);
    clearAutosaveTimer();
    try {
      // 1) 先等待任何在途自动保存完成，避免陈旧 ETag 引发 412
      if (savePromiseRef.current) {
        await savePromiseRef.current.catch(() => null);
      }
      // 2) 若仍有未保存改动，串行保存一次拿到最新 version 与 ETag
      if (dirty) {
        const saved = await persistDraft(latestDocRef.current ?? doc);
        if (!saved) {
          return;
        }
      }
      const targetVersion = draftVersionRef.current;
      const latestEtag = draftEtagRef.current;
      await publishBioDraft(wid, activeBioId, targetVersion, latestEtag);
      void activeResourceQuery.refetch();
      void queryClient.invalidateQueries({ queryKey: [...basePrefix, "resources"] });
      setFeedback({
        tone: "ok",
        text: `草稿 v${targetVersion} 已提交审核，通过前线上版本不受影响。`,
      });
    } catch (err) {
      setFeedback({ tone: "danger", text: formatApiError(err) });
    } finally {
      setPublishing(false);
    }
  };

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id || !doc) return;
    const oldIndex = doc.blocks.findIndex((b) => b.id === active.id);
    const newIndex = doc.blocks.findIndex((b) => b.id === over.id);
    if (oldIndex < 0 || newIndex < 0) return;
    commitDoc((prev) => ({
      ...prev,
      blocks: arrayMove(prev.blocks, oldIndex, newIndex),
    }));
  };

  const isDarkPreview = doc?.theme.preset_id === "carbon_dark";

  return (
    <DashboardShell
      title="个人主页"
      subtitle={`${currentWs.name} · 草稿与线上发布分离`}
      actions={
        <div className="dash-toolbar w-full">
          <div className="flex flex-wrap items-center gap-2">
            {bioItems.length > 0 ? (
              <div className="w-52">
                <Select
                  aria-label="选择要编辑的主页"
                  value={activeBioId ?? ""}
                  onChange={(e) => {
                    clearAutosaveTimer();
                    setActiveBioId(e.target.value);
                  }}
                >
                  {bioItems.map((it: ResourceItem) => (
                    <option key={it.id} value={it.id}>
                      {it.title || it.slug || "根路径主页 /"}
                    </option>
                  ))}
                </Select>
              </div>
            ) : null}

            <Button
              size="sm"
              variant={doc ? "secondary" : "primary"}
              disabled={!canWrite}
              onClick={() => setCreateOpen((v) => !v)}
            >
              新建主页
            </Button>

            {doc ? (
              <>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={past.length === 0}
                  onClick={() => {
                    const prev = past[past.length - 1];
                    if (!prev) return;
                    latestDocRef.current = prev;
                    setPast((p) => p.slice(0, -1));
                    setFuture((f) => [doc, ...f]);
                    setDoc(prev);
                    setDirty(true);
                    setSavingState("idle");
                    scheduleAutosave(prev);
                  }}
                >
                  撤销
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={future.length === 0}
                  onClick={() => {
                    const next = future[0];
                    if (!next) return;
                    latestDocRef.current = next;
                    setFuture((f) => f.slice(1));
                    setPast((p) => [...p, doc]);
                    setDoc(next);
                    setDirty(true);
                    setSavingState("idle");
                    scheduleAutosave(next);
                  }}
                >
                  重做
                </Button>
              </>
            ) : null}
          </div>

          {doc ? (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-[var(--muted)]">
                {savingState === "saving"
                  ? "正在保存草稿…"
                  : savingState === "saved"
                    ? `已保存草稿 v${draftVersion}`
                    : savingState === "conflict"
                      ? "草稿版本冲突"
                      : savingState === "error"
                        ? "保存失败"
                        : dirty
                          ? "待自动保存…"
                          : ""}
              </span>
              <Button
                size="sm"
                variant="secondary"
                disabled={!canWrite || savingState === "saving"}
                onClick={() => void persistDraft(latestDocRef.current ?? doc, { manual: true })}
              >
                保存草稿
              </Button>
              <Button
                size="sm"
                variant="primary"
                disabled={!canWrite}
                pending={publishing}
                loadingLabel="提交审核…"
                onClick={() => void handlePublish()}
              >
                发布草稿
              </Button>
            </div>
          ) : null}
        </div>
      }
    >
      <div className="space-y-6">
        {feedback ? <Alert tone={feedback.tone}>{feedback.text}</Alert> : null}

        {createOpen ? (
          <form className="space-y-4 border-b border-[var(--line)] pb-6" onSubmit={handleCreateBio}>
            <h2 className="text-base font-semibold text-[var(--fg)]">新建个人主页草稿</h2>
            {createError ? <Alert tone="danger">{createError}</Alert> : null}
            <div className="grid max-w-3xl gap-3 sm:grid-cols-2">
              <Field label="显示名称" required>
                {(props) => (
                  <TextInput
                    {...props}
                    placeholder="例如：我的个人主页"
                    value={createName}
                    onChange={(e) => setCreateName(e.target.value)}
                  />
                )}
              </Field>
              <Field label="发布域名" required>
                {(props) => (
                  <Select
                    {...props}
                    value={createDomainId}
                    onChange={(e) => {
                      setCreateDomainId(e.target.value);
                      setCreateRoot(false);
                    }}
                  >
                    {bioDomains.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.hostname}
                        {d.purpose === "bio" && !d.shared ? "（私有主页域）" : ""}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
            </div>

            {selectedDomainObj && selectedDomainObj.purpose === "bio" && !selectedDomainObj.shared ? (
              <label className="flex cursor-pointer items-center gap-2 text-sm text-[var(--fg)]">
                <input
                  type="checkbox"
                  className="h-4 w-4 accent-[var(--brand)]"
                  checked={createRoot}
                  onChange={(e) => {
                    setCreateRoot(e.target.checked);
                    if (e.target.checked) setCreateSlug("");
                  }}
                />
                <span>绑定为该私有域名根路径 <code>/</code>（与路径别名及默认根路径跳转互斥）</span>
              </label>
            ) : null}

            {!createRoot ? (
              <div className="max-w-md">
                <Field label="路径别名" required>
                  {(props) => (
                    <TextInput
                      {...props}
                      placeholder="例如：alice"
                      value={createSlug}
                      onChange={(e) => setCreateSlug(e.target.value)}
                    />
                  )}
                </Field>
              </div>
            ) : null}

            <div className="flex gap-2">
              <Button type="submit" variant="primary" size="sm">创建草稿</Button>
              <Button variant="ghost" size="sm" onClick={() => setCreateOpen(false)}>取消</Button>
            </div>
          </form>
        ) : null}

        {activeRes && activeResMeta ? (
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--line)] pb-4">
            <div className="flex flex-wrap items-center gap-2.5">
              <StatusBadge
                tone={activeResMeta.tone}
                icon={activeResMeta.icon}
                label={activeResMeta.label}
                reason={activeResMeta.reason}
              />
              {activeResMeta.publiclyShareable ? (
                <InlineCopyLink
                  value={activeRes.short_url}
                  href={activeRes.short_url}
                  ariaLabel="复制主页地址"
                  className="min-w-[240px]"
                />
              ) : null}
            </div>
            <div className="flex gap-2">
              <Link
                to="/w/$slug/resources/$id"
                params={{ slug: currentWs.slug, id: activeRes.id }}
                className="lk-btn lk-btn-ghost lk-btn-sm no-underline"
              >
                版本历史与设置
              </Link>
            </div>
          </div>
        ) : null}

        {bioListQuery.isError ? (
          <div className="py-12">
            <EmptyState
              kind="error"
              title="加载个人主页列表失败"
              description={formatApiError(bioListQuery.error)}
              action={
                <Button variant="secondary" onClick={() => void bioListQuery.refetch()}>
                  重试
                </Button>
              }
            />
          </div>
        ) : draftLoadError && !doc ? (
          <div className="py-12">
            <EmptyState
              kind="error"
              title="加载主页草稿失败"
              description={draftLoadError}
              action={
                <Button
                  variant="secondary"
                  onClick={() => {
                    setDraftLoadError(null);
                    setDraftReloadTick((t) => t + 1);
                  }}
                >
                  重试加载
                </Button>
              }
            />
          </div>
        ) : bioListQuery.isLoading || (bioItems.length > 0 && !doc) ? (
          <div className="grid gap-8 xl:grid-cols-[minmax(0,1fr)_380px]" role="status" aria-label="正在加载个人主页工作台">
            <div className="space-y-4"><Skeleton width="38%" height={20} /><Skeleton lines={6} height={28} radius={8} /></div>
            <div className="space-y-3"><Skeleton lines={6} height={24} radius={8} /></div>
          </div>
        ) : !doc ? (
          <div className="py-12">
            <EmptyState
              kind="empty"
              title="还没有个人主页"
              description={
                canWrite
                  ? "点击上方「新建主页」按钮，创建草稿与发布分离的个人主页。"
                  : "当前空间角色为只读，暂无可查看的个人主页；请联系空间所有者或管理员创建。"
              }
            />
          </div>
        ) : (
          <>
            {/* 小于 1280px 视口下的平滑视图切换栏 */}
            <div className="flex flex-wrap items-center justify-between gap-3 xl:hidden">
              <div className="lk-segmented" role="tablist" aria-label="个人主页工作台视图切换">
                <button
                  type="button"
                  role="tab"
                  className="lk-segmented-item"
                  data-standalone="true"
                  aria-selected={mobilePane === "edit"}
                  data-active={mobilePane === "edit" ? "true" : undefined}
                  onClick={() => setMobilePane("edit")}
                >
                  编辑工作台
                </button>
                <button
                  type="button"
                  role="tab"
                  className="lk-segmented-item"
                  data-standalone="true"
                  aria-selected={mobilePane === "preview"}
                  data-active={mobilePane === "preview" ? "true" : undefined}
                  onClick={() => setMobilePane("preview")}
                >
                  实时预览
                </button>
              </div>
            </div>

            {/* 开放主画布双栏：左栏 1px 细线分节配置流与无框模块台账 + 右栏粘性手机实时预览台 */}
            <div className="grid gap-8 xl:grid-cols-[minmax(0,1fr)_384px] 2xl:grid-cols-[minmax(0,1fr)_420px] xl:items-start">
              {/* 左栏：开放式配置流与无框模块台账 */}
              <div
                className={`min-w-0 divide-y divide-[var(--line)] ${
                  mobilePane === "preview" ? "hidden xl:block" : ""
                }`}
              >
                {/* 第一节：主页资料与主题 */}
                <section className="space-y-4 pb-6">
                  <div>
                    <h2 className="text-sm font-semibold text-[var(--fg)]">主页资料与主题</h2>
                    <p className="mt-0.5 text-xs text-[var(--muted)]">
                      自动保存草稿，点击右上角「发布草稿」并经安全审核后才会更新线上页面。
                    </p>
                  </div>

                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label="显示名" required>
                      {(props) => (
                        <TextInput
                          {...props}
                          disabled={!canWrite}
                          value={doc.profile.display_name}
                          onChange={(e) =>
                            commitDoc((prev) => ({
                              ...prev,
                              profile: { ...prev.profile, display_name: e.target.value },
                            }))
                          }
                        />
                      )}
                    </Field>

                    <Field label="主题预设">
                      {(props) => (
                        <Select
                          {...props}
                          disabled={!canWrite}
                          value={doc.theme.preset_id}
                          onChange={(e) => {
                            const val = e.target.value as BioDoc["theme"]["preset_id"];
                            commitDoc((prev) => ({
                              ...prev,
                              theme: { ...prev.theme, preset_id: val },
                            }));
                          }}
                        >
                          {BIO_THEMES.map((t) => (
                            <option key={t.id} value={t.id} disabled={!t.available}>
                              {t.label}
                              {t.available ? "" : "（敬请期待）"}
                            </option>
                          ))}
                        </Select>
                      )}
                    </Field>
                  </div>

                  <Field label="简介">
                    {(props) => (
                      <TextArea
                        {...props}
                        disabled={!canWrite}
                        rows={2}
                        value={doc.profile.bio_text ?? ""}
                        onChange={(e) =>
                          commitDoc((prev) => ({
                            ...prev,
                            profile: {
                              ...prev.profile,
                              ...(e.target.value ? { bio_text: e.target.value } : { bio_text: undefined }),
                            },
                          }))
                        }
                      />
                    )}
                  </Field>

                  <div className="grid gap-3 sm:grid-cols-3">
                    <Field label="布局">
                      {(props) => (
                        <Select
                          {...props}
                          disabled={!canWrite}
                          value={doc.theme.layout}
                          onChange={(e) =>
                            commitDoc((prev) => ({
                              ...prev,
                              theme: { ...prev.theme, layout: e.target.value as BioDoc["theme"]["layout"] },
                            }))
                          }
                        >
                          <option value="list">单列列表</option>
                          <option value="grid_2col">双列网格</option>
                          <option value="bento">错落网格</option>
                        </Select>
                      )}
                    </Field>
                    <Field label="按钮圆角风格">
                      {(props) => (
                        <Select
                          {...props}
                          disabled={!canWrite}
                          value={doc.theme.button_style ?? "rounded"}
                          onChange={(e) =>
                            commitDoc((prev) => ({
                              ...prev,
                              theme: {
                                ...prev.theme,
                                button_style: e.target.value as NonNullable<BioDoc["theme"]["button_style"]>,
                              },
                            }))
                          }
                        >
                          <option value="rounded">柔和圆角</option>
                          <option value="pill">胶囊全圆</option>
                          <option value="sharp">利落直角</option>
                        </Select>
                      )}
                    </Field>
                    <Field label="品牌主色">
                      {(props) => (
                        <div className="flex h-[38px] items-center gap-2 rounded-[var(--radius-control)] border border-[var(--line-strong)] bg-[var(--surface)] px-2.5">
                          <input
                            {...props}
                            type="color"
                            disabled={!canWrite}
                            className="h-5 w-5 shrink-0 cursor-pointer rounded border-0 bg-transparent p-0 disabled:cursor-not-allowed disabled:opacity-50"
                            value={doc.theme.brand_color ?? "#1649c6"}
                            onChange={(e) =>
                              commitDoc((prev) => ({
                                ...prev,
                                theme: { ...prev.theme, brand_color: e.target.value },
                              }))
                            }
                          />
                          <span className="lk-mono text-xs uppercase text-[var(--fg)]">
                            {doc.theme.brand_color ?? "#1649c6"}
                          </span>
                        </div>
                      )}
                    </Field>
                  </div>

                  <label className="flex cursor-pointer items-start gap-2 text-xs text-[var(--fg)]">
                    <input
                      type="checkbox"
                      disabled={!canWrite}
                      className="mt-0.5 h-4 w-4 accent-[var(--brand)] disabled:cursor-not-allowed disabled:opacity-50"
                      checked={Boolean(doc.theme.hide_platform_branding)}
                      onChange={(e) =>
                        commitDoc((prev) => ({
                          ...prev,
                          theme: { ...prev.theme, hide_platform_branding: e.target.checked },
                        }))
                      }
                    />
                    <span>隐藏底部平台标识（需专业版及以上套餐）</span>
                  </label>
                </section>

                {/* 第二节：页面组件添加与 1px 细线无框模块行 */}
                <section className="dash-section-divider space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 className="text-sm font-semibold text-[var(--fg)]">
                      页面组件（{doc.blocks.length} / 60）
                    </h2>
                    <span className="text-xs text-[var(--muted)]">点击模块展开编辑，拖动 ⋮⋮ 调整顺序</span>
                  </div>

                  <div className="flex flex-wrap gap-1.5">
                    {(["link", "heading", "divider", "social_bar", "file_card", "embed_media"] as const).map(
                      (type) => (
                        <Button
                          key={type}
                          size="sm"
                          variant="secondary"
                          disabled={!canWrite || doc.blocks.length >= 60}
                          onClick={() => {
                            const nb = makeBlock(type);
                            commitDoc((prev) => ({ ...prev, blocks: [...prev.blocks, nb] }));
                            setSelectedBlockId(nb.id);
                          }}
                        >
                          + {BLOCK_TYPE_LABEL[type]}
                        </Button>
                      ),
                    )}
                  </div>

                  <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
                    <SortableContext items={doc.blocks.map((b) => b.id)} strategy={verticalListSortingStrategy}>
                      {doc.blocks.length === 0 ? (
                        <div className="dash-ledger py-8 text-center text-xs text-[var(--muted)]">
                          点击上方按钮添加组件（支持拖动与键盘方向键排序）
                        </div>
                      ) : (
                        <div className="dash-ledger divide-y divide-[var(--line)]">
                          {doc.blocks.map((b, idx) => {
                            const isSelected = selectedBlock?.id === b.id;
                            return (
                              <SortableBlockItem
                                key={b.id}
                                block={b}
                                index={idx}
                                total={doc.blocks.length}
                                selected={isSelected}
                                readOnly={!canWrite}
                                onSelect={() =>
                                  setSelectedBlockId((curr) => (curr === b.id ? null : b.id))
                                }
                                onMove={(delta) => {
                                  const nextIdx = idx + delta;
                                  if (nextIdx < 0 || nextIdx >= doc.blocks.length) return;
                                  commitDoc((prev) => ({
                                    ...prev,
                                    blocks: arrayMove(prev.blocks, idx, nextIdx),
                                  }));
                                }}
                                onToggleVisible={() =>
                                  commitDoc((prev) => ({
                                    ...prev,
                                    blocks: prev.blocks.map((x) =>
                                      x.id === b.id ? { ...x, visible: !x.visible } : x,
                                    ),
                                  }))
                                }
                                onDuplicate={() => {
                                  if (doc.blocks.length >= 60) return;
                                  const copy = {
                                    ...b,
                                    id: makeUuid(),
                                    data: cloneBlockData(b.data),
                                  } as BioBlock;
                                  commitDoc((prev) => ({
                                    ...prev,
                                    blocks: [
                                      ...prev.blocks.slice(0, idx + 1),
                                      copy,
                                      ...prev.blocks.slice(idx + 1),
                                    ],
                                  }));
                                }}
                                onDelete={() =>
                                  commitDoc((prev) => ({
                                    ...prev,
                                    blocks: prev.blocks.filter((x) => x.id !== b.id),
                                  }))
                                }
                                editorContent={
                                  isSelected && selectedBlock ? (
                                    <fieldset disabled={!canWrite} className="m-0 min-w-0 space-y-3 border-0 p-0">
                                      <h3 className="text-xs font-semibold text-[var(--muted)]">
                                        编辑：{BLOCK_TYPE_LABEL[selectedBlock.type]}
                                      </h3>
                                      {selectedBlock.type === "link" ? (
                                        <div className="grid gap-3 sm:grid-cols-2">
                                          <Field label="按钮文案">
                                            {(props) => (
                                              <TextInput
                                                {...props}
                                                value={selectedBlock.data.label}
                                                onChange={(e) =>
                                                  commitDoc((prev) => ({
                                                    ...prev,
                                                    blocks: prev.blocks.map((item) =>
                                                      item.id === selectedBlock.id && item.type === "link"
                                                        ? { ...item, data: { ...item.data, label: e.target.value } }
                                                        : item,
                                                    ),
                                                  }))
                                                }
                                              />
                                            )}
                                          </Field>
                                          <Field label="目标网址">
                                            {(props) => (
                                              <TextInput
                                                {...props}
                                                type="url"
                                                value={selectedBlock.data.url}
                                                onChange={(e) =>
                                                  commitDoc((prev) => ({
                                                    ...prev,
                                                    blocks: prev.blocks.map((item) =>
                                                      item.id === selectedBlock.id && item.type === "link"
                                                        ? { ...item, data: { ...item.data, url: e.target.value } }
                                                        : item,
                                                    ),
                                                  }))
                                                }
                                              />
                                            )}
                                          </Field>
                                        </div>
                                      ) : selectedBlock.type === "heading" ? (
                                        <Field label="标题文字">
                                          {(props) => (
                                            <TextInput
                                              {...props}
                                              value={selectedBlock.data.text}
                                              onChange={(e) =>
                                                commitDoc((prev) => ({
                                                  ...prev,
                                                  blocks: prev.blocks.map((item) =>
                                                    item.id === selectedBlock.id && item.type === "heading"
                                                      ? { ...item, data: { text: e.target.value } }
                                                      : item,
                                                  ),
                                                }))
                                              }
                                            />
                                          )}
                                        </Field>
                                      ) : selectedBlock.type === "divider" ? (
                                        <Field label="分隔文字（可选）">
                                          {(props) => (
                                            <TextInput
                                              {...props}
                                              value={selectedBlock.data.label ?? ""}
                                              onChange={(e) =>
                                                commitDoc((prev) => ({
                                                  ...prev,
                                                  blocks: prev.blocks.map((item) =>
                                                    item.id === selectedBlock.id && item.type === "divider"
                                                      ? { ...item, data: e.target.value ? { label: e.target.value } : {} }
                                                      : item,
                                                  ),
                                                }))
                                              }
                                            />
                                          )}
                                        </Field>
                                      ) : selectedBlock.type === "social_bar" ? (
                                        <div className="space-y-3">
                                          <div className="divide-y divide-[var(--line)]">
                                            {selectedBlock.data.links.map((item, sIdx) => (
                                              <div key={sIdx} className="space-y-2 py-3 first:pt-0">
                                                <div className="flex items-center justify-between">
                                                  <span className="text-xs font-medium text-[var(--muted)]">
                                                    社交项 #{sIdx + 1}
                                                  </span>
                                                  <button
                                                    type="button"
                                                    className="text-xs text-[var(--danger)] hover:underline"
                                                    onClick={() =>
                                                      commitDoc((prev) => ({
                                                        ...prev,
                                                        blocks: prev.blocks.map((blk) =>
                                                          blk.id === selectedBlock.id && blk.type === "social_bar"
                                                            ? {
                                                                ...blk,
                                                                data: {
                                                                  links: blk.data.links.filter((_, i) => i !== sIdx),
                                                                },
                                                              }
                                                            : blk,
                                                        ),
                                                      }))
                                                    }
                                                  >
                                                    移除
                                                  </button>
                                                </div>
                                                <div className="grid gap-2 sm:grid-cols-2">
                                                  <TextInput
                                                    aria-label={`社交名称 ${sIdx + 1}`}
                                                    placeholder="显示名称（如 GitHub）"
                                                    value={item.label}
                                                    onChange={(e) =>
                                                      commitDoc((prev) => ({
                                                        ...prev,
                                                        blocks: prev.blocks.map((blk) =>
                                                          blk.id === selectedBlock.id && blk.type === "social_bar"
                                                            ? {
                                                                ...blk,
                                                                data: {
                                                                  links: blk.data.links.map((l, i) =>
                                                                    i === sIdx ? { ...l, label: e.target.value } : l,
                                                                  ),
                                                                },
                                                              }
                                                            : blk,
                                                        ),
                                                      }))
                                                    }
                                                  />
                                                  <Select
                                                    aria-label={`社交平台标识 ${sIdx + 1}`}
                                                    value={item.network}
                                                    onChange={(e) =>
                                                      commitDoc((prev) => ({
                                                        ...prev,
                                                        blocks: prev.blocks.map((blk) =>
                                                          blk.id === selectedBlock.id && blk.type === "social_bar"
                                                            ? {
                                                                ...blk,
                                                                data: {
                                                                  links: blk.data.links.map((l, i) =>
                                                                    i === sIdx
                                                                      ? {
                                                                          ...l,
                                                                          network: e.target.value as
                                                                            | "x"
                                                                            | "github"
                                                                            | "youtube"
                                                                            | "linkedin"
                                                                            | "instagram"
                                                                            | "website",
                                                                        }
                                                                      : l,
                                                                  ),
                                                                },
                                                              }
                                                            : blk,
                                                        ),
                                                      }))
                                                    }
                                                  >
                                                    <option value="github">GitHub</option>
                                                    <option value="x">X / Twitter</option>
                                                    <option value="youtube">YouTube</option>
                                                    <option value="linkedin">LinkedIn</option>
                                                    <option value="instagram">Instagram</option>
                                                    <option value="website">个人网站</option>
                                                  </Select>
                                                </div>
                                                <TextInput
                                                  aria-label={`社交链接 ${sIdx + 1}`}
                                                  type="url"
                                                  placeholder="https://..."
                                                  value={item.url}
                                                  onChange={(e) =>
                                                    commitDoc((prev) => ({
                                                      ...prev,
                                                      blocks: prev.blocks.map((blk) =>
                                                        blk.id === selectedBlock.id && blk.type === "social_bar"
                                                          ? {
                                                              ...blk,
                                                              data: {
                                                                links: blk.data.links.map((l, i) =>
                                                                  i === sIdx ? { ...l, url: e.target.value } : l,
                                                                ),
                                                              },
                                                            }
                                                          : blk,
                                                      ),
                                                    }))
                                                  }
                                                />
                                              </div>
                                            ))}
                                          </div>
                                          <Button
                                            size="sm"
                                            variant="secondary"
                                            onClick={() =>
                                              commitDoc((prev) => ({
                                                ...prev,
                                                blocks: prev.blocks.map((blk) =>
                                                  blk.id === selectedBlock.id && blk.type === "social_bar"
                                                    ? {
                                                        ...blk,
                                                        data: {
                                                          links: [
                                                            ...blk.data.links,
                                                            {
                                                              label: "新社交链接",
                                                              network: "website",
                                                              url: "https://example.com",
                                                            },
                                                          ],
                                                        },
                                                      }
                                                    : blk,
                                                ),
                                              }))
                                            }
                                          >
                                            + 添加社交图标
                                          </Button>
                                        </div>
                                      ) : selectedBlock.type === "file_card" ? (
                                        <div className="space-y-3">
                                          <div className="grid gap-3 sm:grid-cols-2">
                                            <Field label="卡片按钮文案">
                                              {(props) => (
                                                <TextInput
                                                  {...props}
                                                  value={selectedBlock.data.label}
                                                  onChange={(e) =>
                                                    commitDoc((prev) => ({
                                                      ...prev,
                                                      blocks: prev.blocks.map((item) =>
                                                        item.id === selectedBlock.id && item.type === "file_card"
                                                          ? { ...item, data: { ...item.data, label: e.target.value } }
                                                          : item,
                                                      ),
                                                    }))
                                                  }
                                                />
                                              )}
                                            </Field>
                                            <Field label="关联文件分享资源" help="仅可选择当前空间内的文件分享资源">
                                              {(props) => (
                                                <Select
                                                  {...props}
                                                  value={selectedBlock.data.resource_id}
                                                  onChange={(e) =>
                                                    commitDoc((prev) => ({
                                                      ...prev,
                                                      blocks: prev.blocks.map((item) =>
                                                        item.id === selectedBlock.id && item.type === "file_card"
                                                          ? { ...item, data: { ...item.data, resource_id: e.target.value } }
                                                          : item,
                                                      ),
                                                    }))
                                                  }
                                                >
                                                  <option value="">请选择已创建的文件分享…</option>
                                                  {fileResourceItems.map((fr) => (
                                                    <option key={fr.id} value={fr.id}>
                                                      {fr.title || fr.slug}（/{fr.slug}）
                                                    </option>
                                                  ))}
                                                </Select>
                                              )}
                                            </Field>
                                          </div>
                                          {fileResourceItems.length === 0 ? (
                                            <p className="text-xs text-[var(--muted)]">
                                              当前空间暂无文件分享资源，请先在「文件存储」上传文件并创建公开分享。
                                            </p>
                                          ) : null}
                                        </div>
                                      ) : selectedBlock.type === "embed_media" ? (
                                        <div className="grid gap-3 sm:grid-cols-2">
                                          <Field label="媒体平台">
                                            {(props) => (
                                              <Select
                                                {...props}
                                                value={selectedBlock.data.provider}
                                                onChange={(e) =>
                                                  commitDoc((prev) => ({
                                                    ...prev,
                                                    blocks: prev.blocks.map((item) =>
                                                      item.id === selectedBlock.id && item.type === "embed_media"
                                                        ? {
                                                            ...item,
                                                            data: {
                                                              ...item.data,
                                                              provider: e.target.value as "youtube" | "vimeo",
                                                            },
                                                          }
                                                        : item,
                                                    ),
                                                  }))
                                                }
                                              >
                                                <option value="youtube">YouTube</option>
                                                <option value="vimeo">Vimeo</option>
                                              </Select>
                                            )}
                                          </Field>
                                          <Field label="视频 ID" help="仅展示点击跳转卡片，不在访客页自动加载第三方 iframe">
                                            {(props) => (
                                              <TextInput
                                                {...props}
                                                placeholder={
                                                  selectedBlock.data.provider === "vimeo"
                                                    ? "例如：数字视频 ID"
                                                    : "例如：11 位视频 ID"
                                                }
                                                value={selectedBlock.data.video_id}
                                                onChange={(e) =>
                                                  commitDoc((prev) => ({
                                                    ...prev,
                                                    blocks: prev.blocks.map((item) =>
                                                      item.id === selectedBlock.id && item.type === "embed_media"
                                                        ? { ...item, data: { ...item.data, video_id: e.target.value.trim() } }
                                                        : item,
                                                    ),
                                                  }))
                                                }
                                              />
                                            )}
                                          </Field>
                                        </div>
                                      ) : null}
                                    </fieldset>
                                  ) : null
                                }
                              />
                            );
                          })}
                        </div>
                      )}
                    </SortableContext>
                  </DndContext>
                </section>
              </div>

              {/* 右栏：粘性手机实时预览台（保留手机机身外框，无冗余外包父盒） */}
              <aside
                className={`min-w-0 flex-col items-center gap-4 xl:sticky xl:top-[82px] xl:border-l xl:border-[var(--line)] xl:pl-8 ${
                  mobilePane === "edit" ? "hidden xl:flex" : "flex"
                }`}
              >
                <div className="flex w-full flex-wrap items-center justify-between gap-3">
                  <span className="text-xs font-medium text-[var(--muted)]">
                    实时预览 · {isDarkPreview ? "深色碳黑" : "简明白"}
                  </span>
                  <div className="lk-segmented lk-segmented-sm" role="group" aria-label="预览视口切换">
                    <button
                      type="button"
                      className="lk-segmented-item"
                      aria-pressed={previewDevice === "mobile"}
                      data-active={previewDevice === "mobile" ? "true" : undefined}
                      onClick={() => setPreviewDevice("mobile")}
                    >
                      <PhoneViewportIcon />
                      <span>手机预览</span>
                    </button>
                    <button
                      type="button"
                      className="lk-segmented-item"
                      aria-pressed={previewDevice === "desktop"}
                      data-active={previewDevice === "desktop" ? "true" : undefined}
                      onClick={() => setPreviewDevice("desktop")}
                    >
                      <DesktopViewportIcon />
                      <span>桌面预览</span>
                    </button>
                  </div>
                </div>

                {/* 单层手机 / 桌面机身外框 */}
                <div
                  className={`w-full overflow-hidden border border-[var(--line-strong)] px-5 pb-6 pt-4 shadow-sm transition-[max-width,border-radius] duration-200 ${
                    previewDevice === "mobile"
                      ? "max-w-[348px] rounded-[28px]"
                      : "max-w-[540px] rounded-[16px]"
                  }`}
                  style={{
                    background: isDarkPreview ? "#09090b" : "#f7f8fa",
                    color: isDarkPreview ? "#f4f5f7" : "#0a0f1a",
                  }}
                >
                  {previewDevice === "mobile" ? (
                    <div
                      className="mx-auto mb-4 h-1 w-12 rounded-full opacity-20"
                      style={{ backgroundColor: isDarkPreview ? "#ffffff" : "#09090b" }}
                      aria-hidden="true"
                    />
                  ) : null}

                  <div className="mb-4 text-center">
                    <div
                      className="mx-auto mb-2 flex h-14 w-14 items-center justify-center rounded-full text-lg font-bold"
                      style={{
                        backgroundColor: doc.theme.brand_color ?? "#1649c6",
                        color: pickContrastTextColor(doc.theme.brand_color),
                      }}
                    >
                      {(doc.profile.display_name || "L").slice(0, 1).toUpperCase()}
                    </div>
                    <h3 className="text-lg font-semibold">{doc.profile.display_name}</h3>
                    {doc.profile.bio_text ? (
                      <p className="mt-1 text-xs opacity-75">{doc.profile.bio_text}</p>
                    ) : null}
                  </div>

                  <div
                    className={
                      doc.theme.layout === "grid_2col" || doc.theme.layout === "bento"
                        ? "grid grid-cols-2 gap-2.5"
                        : "space-y-2.5"
                    }
                  >
                    {(() => {
                      const brandBg = doc.theme.brand_color ?? "#1649c6";
                      const brandFg = pickContrastTextColor(doc.theme.brand_color);
                      let linkOrdinal = 0;
                      return doc.blocks
                        .filter((b) => b.visible)
                        .map((b) => {
                          if (b.type === "heading") {
                            return (
                              <h4 key={b.id} className="col-span-full pt-2 text-xs font-semibold uppercase opacity-70">
                                {b.data.text}
                              </h4>
                            );
                          }
                          if (b.type === "divider") {
                            return (
                              <div key={b.id} className="col-span-full border-t border-current/15 pt-2 text-center text-xs opacity-60">
                                {b.data.label ?? ""}
                              </div>
                            );
                          }
                          if (b.type === "link") {
                            const currentIdx = linkOrdinal;
                            linkOrdinal += 1;
                            const isBentoWide = doc.theme.layout === "bento" && currentIdx % 3 === 0;
                            return (
                              <div
                                key={b.id}
                                className={`flex items-center justify-center px-3 text-center text-sm font-medium ${
                                  isBentoWide ? "col-span-2 py-3.5" : "py-2.5"
                                }`}
                                style={{
                                  backgroundColor: brandBg,
                                  color: brandFg,
                                  borderRadius:
                                    doc.theme.button_style === "pill"
                                      ? "999px"
                                      : doc.theme.button_style === "sharp"
                                        ? "2px"
                                        : "10px",
                                }}
                              >
                                {b.data.label}
                              </div>
                            );
                          }
                          if (b.type === "embed_media") {
                            return (
                              <div key={b.id} className="col-span-full rounded-lg border border-current/15 p-3 text-center text-xs opacity-80">
                                媒体卡片：{b.data.provider}（{b.data.video_id}）<br />点击前往外部观看，不自动加载 iframe
                              </div>
                            );
                          }
                          if (b.type === "file_card") {
                            return (
                              <div key={b.id} className="col-span-full flex items-center justify-between rounded-lg border border-current/15 px-3 py-2 text-xs">
                                <span className="inline-flex items-center gap-1.5"><Icon name="file" size="inline" />{b.data.label}</span>
                                <span className="opacity-60">下载</span>
                              </div>
                            );
                          }
                          return (
                            <div key={b.id} className="col-span-full flex flex-wrap justify-center gap-2 text-xs">
                              {b.data.links.map((sl, i) => (
                                <span key={i} className="rounded-full border border-current/20 px-2.5 py-1">
                                  {sl.label}
                                </span>
                              ))}
                            </div>
                          );
                        });
                    })()}
                  </div>

                  {!doc.theme.hide_platform_branding ? (
                    <footer className="mt-6 border-t border-current/10 pt-3 text-center text-xs opacity-60">
                      由 Linketic 构建
                    </footer>
                  ) : null}
                </div>
              </aside>
            </div>
          </>
        )}
      </div>
    </DashboardShell>
  );
}
