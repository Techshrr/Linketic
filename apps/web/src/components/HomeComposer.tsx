import { useEffect, useRef, useState } from "react";
import {
  Alert,
  Button,
  ChevronDown,
  ChevronUp,
  CopyField,
  Field,
  Icon,
  Select,
  StatusBadge,
  TextArea,
  TextInput,
  type IconName,
} from "@linketic/ui";

type ComposerTab = "url" | "file" | "text" | "bio";

interface TabDef {
  id: ComposerTab;
  label: string;
  icon: IconName;
}

const TABS: readonly TabDef[] = [
  { id: "url", label: "短网址", icon: "url" },
  { id: "file", label: "文件", icon: "file" },
  { id: "text", label: "文本", icon: "text" },
  { id: "bio", label: "主页", icon: "bio" },
];

const DRAFT_STORAGE_KEY = "linketic-home-draft-v1";

interface LocalFileMeta {
  name: string;
  size: number;
  type: string;
}

interface UrlPreview {
  normalizedUrl: string;
  targetHost: string;
  sampleShortUrl: string;
  cleanAlias: string;
  expiryLabel: string;
}

interface PersistedDraft {
  urlInput?: string;
  aliasInput?: string;
  expiry?: string;
  bioName?: string;
  bioDesc?: string;
}

interface ProblemLike {
  title?: string;
  detail?: string;
  request_id?: string;
}

const EXPIRY_OPTIONS = [
  { value: "never", label: "长期有效" },
  { value: "7d", label: "7 天后过期" },
  { value: "30d", label: "30 天后过期" },
  { value: "90d", label: "90 天后过期" },
] as const;

const VALID_EXPIRY_VALUES = new Set<string>(EXPIRY_OPTIONS.map((item) => item.value));

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function sanitizeAlias(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]/g, "")
    .slice(0, 128);
}

function buildSampleCode(url: string): string {
  let hash = 0;
  for (let i = 0; i < url.length; i += 1) {
    hash = (hash * 31 + url.charCodeAt(i)) >>> 0;
  }
  return hash.toString(36).slice(0, 6).padStart(6, "k");
}

function generateIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `lk-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function validateTargetUrl(raw: string): { url?: URL; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { error: "请输入需要缩短的完整网址，例如 https://example.com" };
  }
  if (/\s/.test(trimmed)) {
    return { error: "网址中不能包含空格或换行符。" };
  }
  if (trimmed.length > 4096) {
    return { error: "网址长度不能超过 4096 个字符。" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { error: "网址格式不正确，请包含 http:// 或 https:// 协议前缀。" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { error: "仅支持 http:// 或 https:// 协议的网址。" };
  }
  if (parsed.username || parsed.password) {
    return { error: "出于安全考虑，请勿在目标网址中包含账号或密码信息。" };
  }
  return { url: parsed };
}

function readDraft(): PersistedDraft | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(DRAFT_STORAGE_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw) as unknown;
    if (!data || typeof data !== "object") return null;
    return data as PersistedDraft;
  } catch {
    return null;
  }
}

function writeDraft(draft: PersistedDraft): void {
  if (typeof window === "undefined") return;
  try {
    const hasValue = Boolean(draft.urlInput?.trim() || draft.aliasInput?.trim());
    if (!hasValue && draft.expiry === "never") {
      window.sessionStorage.removeItem(DRAFT_STORAGE_KEY);
      return;
    }
    window.sessionStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(draft));
  } catch {
    // 浏览器禁用 sessionStorage 时静默降级
  }
}

function clearDraftStorage(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(DRAFT_STORAGE_KEY);
  } catch {
    // 忽略存储限制
  }
}

async function parseProblemMessage(res: Response, fallback: string): Promise<string> {
  try {
    const data = (await res.json()) as ProblemLike;
    const parts: string[] = [];
    if (data.detail) parts.push(data.detail);
    else if (data.title) parts.push(data.title);
    if (data.request_id) parts.push(`（请求编号：${data.request_id}）`);
    if (parts.length > 0) return parts.join("");
  } catch {
    // 非 JSON 响应走回退文案
  }
  return fallback;
}

export interface HomeComposerProps {
  appOrigin: string;
  previewDomain?: string;
}

export function HomeComposer({
  appOrigin,
  previewDomain = "s.gojet.test",
}: HomeComposerProps) {
  const [activeTab, setActiveTab] = useState<ComposerTab>("url");
  const [hydrated, setHydrated] = useState(false);

  // 短网址状态（切换标签保留输入，非敏感草稿持久化在 sessionStorage）
  const [urlInput, setUrlInput] = useState("");
  const [urlError, setUrlError] = useState<string | undefined>(undefined);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [aliasInput, setAliasInput] = useState("");
  const [expiry, setExpiry] = useState("never");
  const [preview, setPreview] = useState<UrlPreview | null>(null);
  const [restoredNotice, setRestoredNotice] = useState(false);

  // 交接状态
  const [handoffPending, setHandoffPending] = useState(false);
  const [handoffError, setHandoffError] = useState<string | null>(null);

  // 文件状态（仅读取本地元数据，不上传）
  const [fileMeta, setFileMeta] = useState<LocalFileMeta | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // 文本状态（纯本地内存编辑，不写入 sessionStorage，防止误存敏感内容）
  const [textContent, setTextContent] = useState("");

  // 主页（Bio）本地即时预览
  const [bioName, setBioName] = useState("Linketic 示例主页");
  const [bioDesc, setBioDesc] = useState("集中展示常用链接、文档与联系方式，移动端阅读清晰。");

  const normalizedOrigin = appOrigin.replace(/\/$/, "");
  const loginHref = `${normalizedOrigin}/login`;

  // 恢复非敏感草稿（例如从登录页取消或交接失败返回后）与预选标签 ?tab=url|file|text|bio
  useEffect(() => {
    if (typeof window !== "undefined") {
      const tabParam = new URLSearchParams(window.location.search).get("tab");
      if (tabParam === "url" || tabParam === "file" || tabParam === "text" || tabParam === "bio") {
        setActiveTab(tabParam);
      }
    }
    const saved = readDraft();
    if (saved) {
      if (typeof saved.urlInput === "string") setUrlInput(saved.urlInput);
      if (typeof saved.aliasInput === "string") {
        setAliasInput(saved.aliasInput);
        if (saved.aliasInput.trim()) setAdvancedOpen(true);
      }
      if (typeof saved.expiry === "string" && VALID_EXPIRY_VALUES.has(saved.expiry)) {
        setExpiry(saved.expiry);
      }
      if (typeof saved.bioName === "string" && saved.bioName.trim()) setBioName(saved.bioName);
      if (typeof saved.bioDesc === "string" && saved.bioDesc.trim()) setBioDesc(saved.bioDesc);
      if (saved.urlInput?.trim()) {
        setRestoredNotice(true);
      }
    }
    setHydrated(true);
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    writeDraft({ urlInput, aliasInput, expiry, bioName, bioDesc });
  }, [hydrated, urlInput, aliasInput, expiry, bioName, bioDesc]);

  const normalizedAlias = sanitizeAlias(aliasInput);
  const aliasHasInvalidChars = aliasInput.trim().length > 0 && normalizedAlias !== aliasInput.trim();

  const buildPreview = (parsed: URL): UrlPreview => {
    const cleanAlias = sanitizeAlias(aliasInput);
    const code = cleanAlias || buildSampleCode(parsed.href);
    const expiryOption = EXPIRY_OPTIONS.find((item) => item.value === expiry);

    return {
      normalizedUrl: parsed.href,
      targetHost: parsed.host,
      sampleShortUrl: `https://${previewDomain}/${code}`,
      cleanAlias,
      expiryLabel: expiryOption?.label ?? "长期有效",
    };
  };

  const handlePreviewUrl = () => {
    setHandoffError(null);
    const { url, error } = validateTargetUrl(urlInput);
    if (!url) {
      setUrlError(error);
      setPreview(null);
      return;
    }

    setUrlError(undefined);
    setUrlInput(url.href);
    setPreview(buildPreview(url));
  };

  const handleResetDraft = () => {
    setUrlInput("");
    setAliasInput("");
    setExpiry("never");
    setUrlError(undefined);
    setHandoffError(null);
    setPreview(null);
    setRestoredNotice(false);
    clearDraftStorage();
  };

  const handleHandoff = async () => {
    if (handoffPending) return;
    setHandoffError(null);

    const { url, error } = validateTargetUrl(urlInput);
    if (!url) {
      setUrlError(error);
      setPreview(null);
      return;
    }

    setUrlError(undefined);
    setUrlInput(url.href);
    setPreview(buildPreview(url));
    writeDraft({ urlInput: url.href, aliasInput, expiry, bioName, bioDesc });

    setHandoffPending(true);
    try {
      // 1. 获取同源匿名会话与 CSRF token
      const bootRes = await fetch("/api/v1/auth/bootstrap", {
        method: "GET",
        credentials: "include",
        headers: { Accept: "application/json" },
      });

      if (!bootRes.ok) {
        const msg = await parseProblemMessage(
          bootRes,
          "暂时无法连接认证服务，请确认本地 core-api（18080）已启动，或复制目标网址后手动登录。",
        );
        setHandoffError(msg);
        return;
      }

      const bootData = (await bootRes.json()) as { csrf?: string };
      if (!bootData.csrf) {
        setHandoffError("未获取到安全验证令牌（CSRF），已保留您的草稿，请稍后重试。");
        return;
      }

      // 2. 创建一次性加密交接票据（严格对齐 CreateHandoffInput，仅发送 target_url）
      const handoffRes = await fetch("/api/v1/handoffs", {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "X-CSRF-Token": bootData.csrf,
          "Idempotency-Key": generateIdempotencyKey(),
        },
        body: JSON.stringify({ target_url: url.href }),
      });

      if (!handoffRes.ok) {
        const msg = await parseProblemMessage(
          handoffRes,
          "创建安全交接票据失败，已保留您的草稿，请重试或复制网址后手动登录。",
        );
        setHandoffError(msg);
        return;
      }

      const handoffData = (await handoffRes.json()) as { ticket?: string; expires_at?: string };
      if (!handoffData.ticket) {
        setHandoffError("交接响应缺少一次性票据，已保留您的草稿，请稍后重试。");
        return;
      }

      // 3. URL 中仅携带一次性 ticket，严禁暴露原始 target_url / slug / expires_at
      const nextUrl = `${loginHref}?handoff=${encodeURIComponent(handoffData.ticket)}`;
      window.location.assign(nextUrl);
    } catch {
      setHandoffError(
        "网络异常，无法创建安全交接。您的输入已保留在本页，可稍后重试或复制网址后手动前往登录。",
      );
    } finally {
      setHandoffPending(false);
    }
  };

  return (
    <div className="composer-card">
      <div className="composer-tabs" role="tablist" aria-label="选择要分享的内容类型">
        {TABS.map((tab) => {
          const selected = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              id={`composer-tab-${tab.id}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`composer-panel-${tab.id}`}
              className="composer-tab"
              onClick={() => setActiveTab(tab.id)}
            >
              <Icon name={tab.icon} size="inline" />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {/* 短网址面板 */}
      <div
        id="composer-panel-url"
        role="tabpanel"
        aria-labelledby="composer-tab-url"
        hidden={activeTab !== "url"}
        className="composer-body"
      >
        {restoredNotice ? (
          <Alert tone="info" title="已恢复上次未发布的草稿">
            您的非敏感输入已保存在当前浏览器会话中，确认无误后可继续预览或登录交接。{" "}
            <button
              type="button"
              className="composer-inline-link"
              onClick={handleResetDraft}
            >
              清空草稿
            </button>
          </Alert>
        ) : null}

        <form
          onSubmit={(event) => {
            event.preventDefault();
            handlePreviewUrl();
          }}
          noValidate
          style={{ display: "flex", flexDirection: "column", gap: 16 }}
        >
          <div className="composer-input-row">
            <Field
              label="目标网址"
              required
              error={urlError}
              help="粘贴后自动去除首尾空白；点击「预览短链」仅在浏览器本地运行，不发送网络请求。"
            >
              {(controlProps) => (
                <TextInput
                  {...controlProps}
                  type="url"
                  inputMode="url"
                  placeholder="https://example.com/campaign/launch"
                  value={urlInput}
                  onChange={(event) => {
                    setUrlInput(event.target.value);
                    if (urlError) setUrlError(undefined);
                    if (handoffError) setHandoffError(null);
                  }}
                />
              )}
            </Field>
            <Button
              type="submit"
              size="lg"
              leadingIcon="url"
              className="composer-input-row-btn"
            >
              预览短链
            </Button>
          </div>

          <div className="composer-advanced">
            <button
              type="button"
              className="composer-advanced-toggle"
              aria-expanded={advancedOpen}
              onClick={() => setAdvancedOpen((prev) => !prev)}
            >
              {advancedOpen ? (
                <ChevronUp size={16} strokeWidth={2} aria-hidden="true" />
              ) : (
                <ChevronDown size={16} strokeWidth={2} aria-hidden="true" />
              )}
              <span>自定义别名与过期时间</span>
            </button>

            {advancedOpen ? (
              <div className="composer-advanced-grid">
                <Field
                  label="自定义别名（可选）"
                  help={
                    aliasInput.trim()
                      ? aliasHasInvalidChars
                        ? `将自动规范化为：${normalizedAlias || "（无有效字符）"}（仅允许小写字母、数字、下划线、连字符）`
                        : `规范化结果：${normalizedAlias}`
                      : "仅允许小写字母、数字、下划线和连字符。"
                  }
                >
                  {(controlProps) => (
                    <TextInput
                      {...controlProps}
                      placeholder="launch-2026"
                      value={aliasInput}
                      onChange={(event) => setAliasInput(event.target.value)}
                    />
                  )}
                </Field>
                <Field
                  label="过期时间（可选）"
                  help="仅用于本地预览；交接票据仅传递目标网址，登录后在控制台最终确认。"
                >
                  {(controlProps) => (
                    <Select
                      {...controlProps}
                      value={expiry}
                      onChange={(event) => setExpiry(event.target.value)}
                    >
                      {EXPIRY_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </Select>
                  )}
                </Field>
              </div>
            ) : null}
          </div>
        </form>

        {preview ? (
          <div className="composer-preview" aria-live="polite">
            <div className="composer-preview-head">
              <StatusBadge
                tone="warn"
                icon="pending"
                label="本地预览 · 尚未公开"
                reason="登录后方可提交安全审核并发布"
              />
            </div>

            <CopyField
              label="示例短链地址"
              value={preview.sampleShortUrl}
              helperText="此示例基于开发环境域名本地计算，未写入服务器或外部统计。"
            />

            <div className="composer-preview-meta">
              <span>
                目标主机：<strong>{preview.targetHost}</strong>
              </span>
              <span>有效期预设：{preview.expiryLabel}</span>
              {preview.cleanAlias ? (
                <span>
                  别名预设：<code className="lk-mono">{preview.cleanAlias}</code>
                </span>
              ) : null}
            </div>

            <div className="composer-actions-row">
              <p className="composer-privacy-note">
                点击「登录并继续」才会创建 10 分钟一次性交接票据，URL 不包含原始网址。
              </p>
              <Button
                variant="primary"
                size="sm"
                pending={handoffPending}
                loadingLabel="正在创建安全交接…"
                onClick={() => {
                  void handleHandoff();
                }}
              >
                登录并继续
              </Button>
            </div>
          </div>
        ) : (
          <div className="composer-actions-row" style={{ borderTop: 0, paddingTop: 0 }}>
            <p className="composer-privacy-note">
              提示：未点击「登录并继续」前，不会向任何服务器发送输入内容。
            </p>
            {urlInput.trim() ? (
              <Button
                variant="secondary"
                size="sm"
                pending={handoffPending}
                loadingLabel="正在创建安全交接…"
                onClick={() => {
                  void handleHandoff();
                }}
              >
                登录并继续
              </Button>
            ) : null}
          </div>
        )}

        {handoffError ? (
          <div className="composer-handoff-fallback">
            <Alert tone="danger" title="未能自动交接至登录页">
              {handoffError}
            </Alert>
            {urlInput.trim() ? (
              <CopyField
                label="备选：复制目标网址后前往登录"
                value={urlInput.trim()}
                helperText="您可以复制此网址，直接前往控制台新建短链。"
              />
            ) : null}
            <div className="composer-fallback-actions">
              <Button
                variant="secondary"
                size="sm"
                pending={handoffPending}
                loadingLabel="正在重试…"
                onClick={() => {
                  void handleHandoff();
                }}
              >
                重试交接
              </Button>
              <a href={loginHref} className="lk-btn lk-btn-ghost lk-btn-sm">
                直接前往登录
              </a>
            </div>
          </div>
        ) : null}
      </div>

      {/* 文件面板 */}
      <div
        id="composer-panel-file"
        role="tabpanel"
        aria-labelledby="composer-tab-file"
        hidden={activeTab !== "file"}
        className="composer-body"
      >
        <div className="file-dropzone">
          <Icon name="upload" size="prominent" />
          <p style={{ margin: 0, fontWeight: 600 }}>选择一个本地文件预览元数据</p>
          <p className="composer-privacy-note">
            仅在浏览器本地读取文件名、大小与类型，不会上传文件内容。
          </p>
          <input
            ref={fileInputRef}
            type="file"
            className="lk-sr-only"
            aria-label="选择本地文件"
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (!file) return;
              setFileMeta({
                name: file.name,
                size: file.size,
                type: file.type || "未识别类型",
              });
            }}
          />
          <Button
            variant="secondary"
            leadingIcon="file"
            onClick={() => fileInputRef.current?.click()}
          >
            选择文件
          </Button>
        </div>

        {fileMeta ? (
          <div className="composer-preview">
            <StatusBadge
              tone="brand"
              icon="info"
              label="仅本地读取"
              reason="需登录后上传至私有对象存储"
            />
            <table className="file-meta-table">
              <tbody>
                <tr>
                  <th scope="row">文件名</th>
                  <td style={{ wordBreak: "break-all" }}>{fileMeta.name}</td>
                </tr>
                <tr>
                  <th scope="row">文件大小</th>
                  <td className="lk-tabular">{formatBytes(fileMeta.size)}</td>
                </tr>
                <tr>
                  <th scope="row">MIME 类型</th>
                  <td className="lk-mono">{fileMeta.type}</td>
                </tr>
              </tbody>
            </table>
          </div>
        ) : null}

        <div className="composer-actions-row">
          <p className="composer-privacy-note">文件对象与公开分享状态在控制台内独立管理。</p>
          <a href={loginHref} className="lk-btn lk-btn-primary lk-btn-sm">
            登录并继续
          </a>
        </div>
      </div>

      {/* 文本面板 */}
      <div
        id="composer-panel-text"
        role="tabpanel"
        aria-labelledby="composer-tab-text"
        hidden={activeTab !== "text"}
        className="composer-body"
      >
        <Alert tone="warn" title="请勿输入敏感凭证">
          此输入框仅用于本地草稿预览，请勿粘贴口令、私钥、API 密钥或个人敏感数据。
        </Alert>

        <Field
          label="本地文本草稿"
          help={`切换标签不会丢失当前内容；当前字数：${textContent.length} 字。`}
        >
          {(controlProps) => (
            <TextArea
              {...controlProps}
              rows={5}
              placeholder="输入会议纪要、代码片段或说明文档草稿…"
              value={textContent}
              onChange={(event) => setTextContent(event.target.value)}
            />
          )}
        </Field>

        <div className="composer-actions-row">
          <p className="composer-privacy-note">未点击发布前，内容仅保存在当前浏览器内存中，不写入本地存储。</p>
          <a href={loginHref} className="lk-btn lk-btn-primary lk-btn-sm">
            登录并继续
          </a>
        </div>
      </div>

      {/* 主页（Bio）面板 */}
      <div
        id="composer-panel-bio"
        role="tabpanel"
        aria-labelledby="composer-tab-bio"
        hidden={activeTab !== "bio"}
        className="composer-body"
      >
        <div className="bio-preview-wrap">
          <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <Field label="主页标题" help="实时更新右侧示例卡片。">
              {(controlProps) => (
                <TextInput
                  {...controlProps}
                  maxLength={40}
                  value={bioName}
                  onChange={(event) => setBioName(event.target.value)}
                />
              )}
            </Field>
            <Field label="简介" help="最多 120 字，适合创作者、活动或团队导航页。">
              {(controlProps) => (
                <TextArea
                  {...controlProps}
                  rows={3}
                  maxLength={120}
                  value={bioDesc}
                  onChange={(event) => setBioDesc(event.target.value)}
                />
              )}
            </Field>
          </div>

          <aside className="bio-phone-card" aria-label="主页卡片实时预览">
            <div className="bio-avatar" aria-hidden="true">
              {(bioName.trim().charAt(0) || "L").toUpperCase()}
            </div>
            <p className="bio-name">{bioName.trim() || "未命名主页"}</p>
            <p className="bio-intro">{bioDesc.trim() || "在此显示主页简介内容。"}</p>
            <div className="bio-links-preview">
              <div className="bio-link-pill">产品说明</div>
              <div className="bio-link-pill">帮助文档</div>
              <div className="bio-link-pill">联系我们</div>
            </div>
          </aside>
        </div>

        <div className="composer-actions-row">
          <p className="composer-privacy-note">草稿与线上版本分离，支持键盘排序与移动端预览。</p>
          <a href={loginHref} className="lk-btn lk-btn-primary lk-btn-sm">
            登录并继续
          </a>
        </div>
      </div>
    </div>
  );
}
