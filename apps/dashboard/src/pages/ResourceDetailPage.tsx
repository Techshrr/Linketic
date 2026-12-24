import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import {
  Alert,
  Button,
  ConfirmDialog,
  CopyField,
  EmptyState,
  Field,
  Icon,
  StatusBadge,
  TextInput,
} from "@linketic/ui";
import { DashboardShell } from "../components/DashboardShell";
import {
  ApiError,
  fetchResourceDetail,
  formatApiError,
  patchResource,
} from "../lib/api";
import { useAuth } from "../lib/auth";
import { buildScopePrefix, useScope } from "../lib/scope";
import { formatDateTime, getResourceStatusMeta } from "../lib/resourceStatus";

export function ResourceDetailPage() {
  const { slug, id } = useParams({ from: "/w/$slug/resources/$id" });
  const { user, workspaces, loading: authLoading } = useAuth();
  const { scope, setWorkspaceScope } = useScope();
  const queryClient = useQueryClient();

  const currentWorkspace = useMemo(
    () => workspaces.find((ws) => ws.slug === slug) ?? null,
    [workspaces, slug],
  );
  const wid = currentWorkspace?.id;

  useEffect(() => {
    setWorkspaceScope({ workspaceId: wid ?? null, workspaceSlug: slug });
  }, [wid, slug, setWorkspaceScope]);

  const detailQuery = useQuery({
    queryKey: [...buildScopePrefix({ ...scope, workspaceId: wid ?? null }), "resource", id],
    queryFn: ({ signal }) => fetchResourceDetail(wid as string, id, signal),
    enabled: Boolean(user && wid && id),
    refetchInterval: (query) => (query.state.data?.data.review === "pending" ? 1500 : false),
  });

  const resource = detailQuery.data?.data;
  const etag = detailQuery.data?.etag ?? "";

  const [targetUrlInput, setTargetUrlInput] = useState("");
  const [titleInput, setTitleInput] = useState("");
  const [actionPending, setActionPending] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: "ok" | "warn" | "danger"; text: string } | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const [confirmAction, setConfirmAction] = useState<"pause" | "resume" | null>(null);

  useEffect(() => {
    if (!resource) return;
    setTargetUrlInput(resource.target_url ?? "");
    setTitleInput(resource.title ?? "");
  }, [resource?.id, resource?.version]);

  if (authLoading || detailQuery.isLoading) {
    return (
      <DashboardShell title="资源详情" subtitle={`工作空间：${slug}`}>
        <div className="dash-panel p-8 text-center text-sm text-[var(--muted)]">
          正在加载资源详情…
        </div>
      </DashboardShell>
    );
  }

  if (!user || !currentWorkspace) {
    return (
      <DashboardShell title="资源详情" subtitle={`工作空间：${slug}`}>
        <div className="dash-panel p-8 sm:p-12">
          <EmptyState
            kind="forbidden"
            title="无权访问该资源"
            description="请先登录并确认您是该工作空间的成员。"
            action={
              <Link to="/login" className="lk-btn lk-btn-primary lk-btn-md no-underline">
                前往登录
              </Link>
            }
          />
        </div>
      </DashboardShell>
    );
  }

  if (detailQuery.isError || !resource) {
    const isNotFound =
      detailQuery.error instanceof ApiError && detailQuery.error.status === 404;
    return (
      <DashboardShell title="资源详情" subtitle={`工作空间：${slug}`}>
        <div className="dash-panel p-8 sm:p-12">
          <EmptyState
            kind={isNotFound ? "forbidden" : "error"}
            title={isNotFound ? "资源不存在或无权访问" : "加载资源详情失败"}
            description={
              isNotFound
                ? "跨空间或不存在的资源统一返回 404，不泄露其他租户数据。"
                : formatApiError(detailQuery.error)
            }
            action={
              <Link
                to="/w/$slug/resources"
                params={{ slug: currentWorkspace.slug }}
                className="lk-btn lk-btn-primary lk-btn-md no-underline"
              >
                返回资源库
              </Link>
            }
          />
        </div>
      </DashboardShell>
    );
  }

  const meta = getResourceStatusMeta(resource);
  const canEdit = currentWorkspace.role !== "viewer";

  const applyPatch = async (
    patch: { status?: "active" | "paused"; target_url?: string; title?: string },
    successMessage: string,
  ) => {
    if (!wid) return;
    setActionPending(true);
    setFeedback(null);
    setConflict(null);
    try {
      const updated = await patchResource(wid, resource.id, etag, patch);
      queryClient.setQueryData(
        [...buildScopePrefix({ ...scope, workspaceId: wid }), "resource", id],
        updated,
      );
      void queryClient.invalidateQueries({
        queryKey: [...buildScopePrefix({ ...scope, workspaceId: wid }), "resources"],
      });
      setFeedback({ tone: "ok", text: successMessage });
    } catch (err) {
      if (err instanceof ApiError && (err.status === 412 || err.status === 428)) {
        setConflict(formatApiError(err));
      } else {
        setFeedback({ tone: "danger", text: formatApiError(err) });
      }
    } finally {
      setActionPending(false);
    }
  };

  const handleSaveTarget = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = targetUrlInput.trim();
    if (!trimmed || !/^https?:\/\//i.test(trimmed)) {
      setFeedback({ tone: "warn", text: "请输入以 http:// 或 https:// 开头的有效目标网址。" });
      return;
    }
    const patch: { target_url?: string; title?: string } = {};
    if (trimmed !== (resource.target_url ?? "")) {
      patch.target_url = trimmed;
    }
    if (titleInput.trim() !== (resource.title ?? "")) {
      patch.title = titleInput.trim();
    }
    if (Object.keys(patch).length === 0) {
      setFeedback({ tone: "warn", text: "未检测到变更内容。" });
      return;
    }
    await applyPatch(
      patch,
      patch.target_url
        ? "已更新目标网址：链接已临时停发并重新进入安全审核。"
        : "已保存标题备注。",
    );
  };

  return (
    <DashboardShell
      title={resource.title || resource.slug}
      subtitle={`资源 ID：${resource.id} · 版本 v${resource.version}（ETag ${etag}）`}
      actions={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <Link
            to="/w/$slug/resources"
            params={{ slug: currentWorkspace.slug }}
            className="lk-btn lk-btn-ghost lk-btn-sm no-underline"
          >
            ← 返回资源库
          </Link>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                setConflict(null);
                void detailQuery.refetch();
              }}
            >
              刷新状态
            </Button>

            {canEdit && resource.status === "active" ? (
              <Button
                variant="danger"
                size="sm"
                leadingIcon="pause"
                disabled={actionPending}
                onClick={() => setConfirmAction("pause")}
              >
                暂停分发
              </Button>
            ) : null}

            {canEdit && resource.status === "paused" ? (
              <Button
                variant="primary"
                size="sm"
                leadingIcon="resume"
                disabled={actionPending || resource.review === "blocked"}
                onClick={() => setConfirmAction("resume")}
              >
                恢复分发
              </Button>
            ) : null}
          </div>
        </div>
      }
    >
      <div className="space-y-5">
        {conflict ? (
          <Alert tone="warn" title="检测到版本冲突（412 / 428）">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span>{conflict}</span>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  setConflict(null);
                  void detailQuery.refetch();
                }}
              >
                重新加载最新版本
              </Button>
            </div>
          </Alert>
        ) : null}

        {feedback ? (
          <Alert tone={feedback.tone} title={feedback.tone === "ok" ? "操作成功" : "操作提示"}>
            {feedback.text}
          </Alert>
        ) : null}

        <section className="dash-panel space-y-4 p-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-base font-semibold text-[var(--fg)]">当前分发状态</h2>
            <StatusBadge
              tone={meta.tone}
              icon={meta.icon}
              label={meta.label}
              reason={meta.reason}
            />
          </div>

          {meta.publiclyShareable ? (
            <div className="space-y-3">
              <CopyField
                label="公开短网址"
                value={resource.short_url}
                helperText="状态已通过安全审核且处于启用中"
              />
              <div className="flex flex-wrap gap-2">
                <a
                  href={resource.short_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="lk-btn lk-btn-secondary lk-btn-sm no-underline"
                >
                  <Icon name="external" size="inline" />
                  <span>打开测试</span>
                </a>
                <a
                  href={`http://127.0.0.1:18081/${resource.slug}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="lk-btn lk-btn-ghost lk-btn-sm no-underline"
                >
                  <span>本地网关测试（18081）</span>
                </a>
              </div>
            </div>
          ) : (
            <Alert
              tone={resource.review === "blocked" ? "danger" : "warn"}
              title={meta.label}
            >
              {resource.review === "pending"
                ? "安全审核中，通过前尚不可公开访问，已禁用复制公开短链。"
                : resource.status === "paused"
                  ? "该链接已暂停，访客访问将看到暂停提示页，不再跳转至目标网址。"
                  : meta.reason ?? "当前不可对外分发。"}
            </Alert>
          )}

          <dl className="grid gap-3 border-t border-[var(--line)] pt-4 text-sm sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <dt className="text-xs text-[var(--muted)]">短别名</dt>
              <dd className="lk-mono mt-0.5 font-medium text-[var(--fg)]">/{resource.slug}</dd>
            </div>
            <div>
              <dt className="text-xs text-[var(--muted)]">生效状态（服务端计算）</dt>
              <dd className="lk-mono mt-0.5 font-medium text-[var(--fg)]">
                {resource.effective_status}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-[var(--muted)]">创建时间</dt>
              <dd className="lk-tabular mt-0.5 text-[var(--fg)]">
                {formatDateTime(resource.created_at)}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-[var(--muted)]">最后更新</dt>
              <dd className="lk-tabular mt-0.5 text-[var(--fg)]">
                {formatDateTime(resource.updated_at)}
              </dd>
            </div>
          </dl>
        </section>

        <section className="dash-panel space-y-4 p-6">
          <div className="space-y-1">
            <h2 className="text-base font-semibold text-[var(--fg)]">编辑目标网址与备注</h2>
            <p className="text-xs text-[var(--muted)]">
              修改目标网址后，系统会立即临时停发旧跳转并重新触发安全审核；提交携带强 ETag{" "}
              <code>If-Match: {etag}</code> 防止多标签页覆盖。
            </p>
          </div>

          <form className="max-w-2xl space-y-4" onSubmit={handleSaveTarget} noValidate>
            <Field label="标题备注">
              {(props) => (
                <TextInput
                  {...props}
                  value={titleInput}
                  disabled={!canEdit || actionPending}
                  onChange={(e) => setTitleInput(e.target.value)}
                />
              )}
            </Field>

            <Field
              label="目标网址"
              required
              help="仅允许 http:// 或 https:// 公开地址；变更将触发重新审核"
            >
              {(props) => (
                <TextInput
                  {...props}
                  type="url"
                  inputMode="url"
                  value={targetUrlInput}
                  disabled={!canEdit || actionPending}
                  onChange={(e) => setTargetUrlInput(e.target.value)}
                />
              )}
            </Field>

            <div className="flex flex-wrap gap-2">
              <Button
                type="submit"
                variant="primary"
                disabled={!canEdit}
                pending={actionPending}
                loadingLabel="保存中…"
              >
                保存变更
              </Button>
            </div>
          </form>
        </section>
      </div>

      <ConfirmDialog
        open={confirmAction !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmAction(null);
        }}
        title={confirmAction === "pause" ? "确认暂停分发？" : "确认恢复分发？"}
        targetName={`${resource.title || resource.slug} (/${resource.slug})`}
        description={
          confirmAction === "pause"
            ? "暂停后，边缘网关将立即停止跳转并向访客展示暂停提示页。"
            : "恢复后，若该链接已通过安全审核且仍在有效期内，将重新允许访客访问跳转。"
        }
        impact={
          confirmAction === "pause"
            ? "所有正在使用该短链的访客将暂时无法跳转至目标网址。"
            : "平台安全限制不会被此操作覆盖。"
        }
        reversible={true}
        tone={confirmAction === "pause" ? "danger" : "default"}
        confirmLabel={confirmAction === "pause" ? "确认暂停" : "确认恢复"}
        pending={actionPending}
        onConfirm={async () => {
          const action = confirmAction;
          setConfirmAction(null);
          if (action === "pause") {
            await applyPatch({ status: "paused" }, "已暂停分发，边缘网关缓存已通知失效。");
          } else if (action === "resume") {
            await applyPatch({ status: "active" }, "已恢复分发状态。");
          }
        }}
      />
    </DashboardShell>
  );
}
