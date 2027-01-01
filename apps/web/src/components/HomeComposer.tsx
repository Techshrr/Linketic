import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import {
  Alert,
  Button,
  ChevronDown,
  ChevronUp,
  Field,
  Icon,
  QrCodeSvg,
  Select,
  TextArea,
  TextInput,
  writeClipboard,
  type IconName,
} from "@linketic/ui";

import { getRuntimeConfig } from "../lib/runtimeConfig";
import { readBootPublicMeta, resolveSafeAppOrigin } from "../lib/meta";
import { getDashboardHref, useAuthSession } from "../lib/session";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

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

interface ScenarioPreset {
  id: string;
  label: string;
  tab: ComposerTab;
  apply: () => void;
}

const DRAFT_STORAGE_KEY = "linketic-home-draft-v1";
const DEFAULT_BIO_NAME = "林越 · 产品笔记";
const DEFAULT_BIO_DESC = "整理工具评测、接口规范与公开文档，欢迎按主题查阅。";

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

function hashString(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash >>> 0;
}

function buildSampleCode(url: string): string {
  return hashString(url).toString(36).slice(0, 6).padStart(6, "k");
}

function buildPseudoSha256(seed: string): string {
  const parts: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    parts.push(hashString(`${seed}:${i}`).toString(16).padStart(8, "0"));
  }
  const p0 = parts[0] ?? "00000000";
  const p1 = parts[1] ?? "00000000";
  const p2 = parts[2] ?? "00000000";
  const p3 = parts[3] ?? "00000000";
  return `${p0}${p1}…${p2.slice(0, 4)}${p3.slice(0, 4)}`;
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
    const hasBioChange =
      (draft.bioName !== undefined && draft.bioName !== DEFAULT_BIO_NAME) ||
      (draft.bioDesc !== undefined && draft.bioDesc !== DEFAULT_BIO_DESC);
    const hasValue = Boolean(draft.urlInput?.trim() || draft.aliasInput?.trim() || hasBioChange);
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
  previewDomain = "s.example.com",
}: HomeComposerProps) {
  const [activeTab, setActiveTab] = useState<ComposerTab>("url");
  const [hydrated, setHydrated] = useState(false);

  // 短网址状态
  const [urlInput, setUrlInput] = useState("");
  const [urlError, setUrlError] = useState<string | undefined>(undefined);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [aliasInput, setAliasInput] = useState("");
  const [expiry, setExpiry] = useState("never");
  const [preview, setPreview] = useState<UrlPreview | null>(null);
  const [restoredNotice, setRestoredNotice] = useState(false);
  const [copiedShort, setCopiedShort] = useState<"idle" | "copied" | "failed">("idle");

  // 交接状态
  const [handoffPending, setHandoffPending] = useState(false);
  const [handoffError, setHandoffError] = useState<string | null>(null);

  // 文件状态（本地元数据 + 公开外链模拟开关）
  const [fileMeta, setFileMeta] = useState<LocalFileMeta | null>(null);
  const [fileShareEnabled, setFileShareEnabled] = useState(true);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // 文本状态（内存草稿 + 阅后即焚演示状态）
  const [textContent, setTextContent] = useState("");
  const [burnState, setBurnState] = useState<"sealed" | "revealed" | "destroyed">("sealed");

  // 主页（Bio）实时联动 + 3D 倾斜手机预览
  const [bioName, setBioName] = useState(DEFAULT_BIO_NAME);
  const [bioDesc, setBioDesc] = useState(DEFAULT_BIO_DESC);
  const [bioPreviewTheme, setBioPreviewTheme] = useState<"light" | "dark">("light");
  const [tilt, setTilt] = useState<{ rx: number; ry: number; gx: number; gy: number }>({
    rx: 0,
    ry: 0,
    gx: 50,
    gy: 30,
  });

  const [effectiveAppOrigin, setEffectiveAppOrigin] = useState(appOrigin);
  const [effectivePreviewDomain, setEffectivePreviewDomain] = useState(previewDomain);
  const [effectiveWebOrigin, setEffectiveWebOrigin] = useState("https://example.com");

  useIsomorphicLayoutEffect(() => {
    const rc = getRuntimeConfig();
    const boot = readBootPublicMeta();
    setEffectiveAppOrigin(resolveSafeAppOrigin(boot?.app_origin || appOrigin));
    const shortHost =
      rc.shortHost || (typeof boot?.short_host === "string" ? boot.short_host.trim() : "");
    if (shortHost) setEffectivePreviewDomain(shortHost);
    const webOrigin =
      rc.webOrigin ||
      (typeof boot?.web_origin === "string" ? boot.web_origin.trim() : "") ||
      (typeof window !== "undefined" && window.location?.origin && window.location.origin !== "null"
        ? window.location.origin
        : "");
    if (webOrigin) setEffectiveWebOrigin(webOrigin.replace(/\/+$/, ""));
  }, [appOrigin]);

  const { session, loaded, hinted } = useAuthSession(effectiveAppOrigin);
  const normalizedOrigin = effectiveAppOrigin.replace(/\/+$/, "");
  const loginHref = `${normalizedOrigin}/login`;
  const dashboardHref = getDashboardHref(normalizedOrigin, session.default_workspace_slug);
  const isAuthenticated = session.authenticated || (hinted && !loaded);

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
      if (saved.urlInput?.trim()) setRestoredNotice(true);
    }
    setHydrated(true);
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    writeDraft({ urlInput, aliasInput, expiry, bioName, bioDesc });
  }, [hydrated, urlInput, aliasInput, expiry, bioName, bioDesc]);

  useEffect(() => {
    if (copiedShort === "idle") return;
    const timer = window.setTimeout(() => setCopiedShort("idle"), 1800);
    return () => window.clearTimeout(timer);
  }, [copiedShort]);

  const activeIndex = Math.max(0, TABS.findIndex((t) => t.id === activeTab));
  const normalizedAlias = sanitizeAlias(aliasInput);
  const aliasHasInvalidChars = aliasInput.trim().length > 0 && normalizedAlias !== aliasInput.trim();
  const expiryLabel =
    EXPIRY_OPTIONS.find((item) => item.value === expiry)?.label ?? "长期有效";

  // 实时计算右栏短链预览（纯本地哈希，零网络请求）
  const liveUrlSeed = urlInput.trim() || "https://example.com/campaign/spring";
  const liveShortCode = normalizedAlias || buildSampleCode(liveUrlSeed);
  const liveShortUrl = preview?.sampleShortUrl || `https://${effectivePreviewDomain}/${liveShortCode}`;
  const liveTargetHost = useMemo(() => {
    if (preview?.targetHost) return preview.targetHost;
    try {
      const parsed = new URL(urlInput.trim());
      if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.host;
    } catch {
      // 未输入合法 URL 时使用示例域名
    }
    return "example.com";
  }, [preview?.targetHost, urlInput]);

  // 真二维码编码当前输入的合法 http(s) URL（空/无效时兜底当前站点根地址）
  const qrValue = useMemo(() => {
    if (preview?.normalizedUrl) return preview.normalizedUrl;
    const candidate = urlInput.trim();
    if (!candidate) return effectiveWebOrigin;
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return parsed.href;
      }
    } catch {
      // 无效 URL 兜底品牌官网地址，保证随时可真码扫描
    }
    return effectiveWebOrigin;
  }, [preview?.normalizedUrl, urlInput, effectiveWebOrigin]);

  const effectiveFile = fileMeta ?? {
    name: "linketic-release-v1.0.zip",
    size: 12_845_056,
    type: "application/zip",
  };
  const fileShaPreview = useMemo(
    () => buildPseudoSha256(`${effectiveFile.name}:${effectiveFile.size}`),
    [effectiveFile.name, effectiveFile.size],
  );

  const displayMemoText =
    textContent.trim() ||
    "维护窗口：周六 02:00–02:30 (UTC)。请仅在确认接收后查阅本次临时配置说明。";

  const buildPreview = (parsed: URL, overrideAlias?: string, overrideExpiry?: string): UrlPreview => {
    const cleanAlias = sanitizeAlias(overrideAlias ?? aliasInput);
    const chosenExpiry = overrideExpiry ?? expiry;
    const code = cleanAlias || buildSampleCode(parsed.href);
    const chosenOption = EXPIRY_OPTIONS.find((item) => item.value === chosenExpiry);
    return {
      normalizedUrl: parsed.href,
      targetHost: parsed.host,
      sampleShortUrl: `https://${effectivePreviewDomain}/${code}`,
      cleanAlias,
      expiryLabel: chosenOption?.label ?? "长期有效",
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

  const handleCopyShort = async () => {
    const ok = await writeClipboard(liveShortUrl);
    setCopiedShort(ok ? "copied" : "failed");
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
      const bootRes = await fetch("/api/v1/auth/bootstrap", {
        method: "GET",
        credentials: "include",
        headers: { Accept: "application/json" },
      });

      if (!bootRes.ok) {
        const msg = await parseProblemMessage(
          bootRes,
          "暂时无法连接登录服务，请稍后重试，或复制目标网址后手动前往登录。",
        );
        setHandoffError(msg);
        return;
      }

      const bootData = (await bootRes.json()) as { csrf?: string };
      if (!bootData.csrf) {
        setHandoffError("未获取到安全验证信息，已保留您的草稿，请稍后重试。");
        return;
      }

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

      const handoffData = (await handoffRes.json()) as { ticket?: string };
      if (!handoffData.ticket) {
        setHandoffError("交接响应缺少一次性票据，已保留您的草稿，请稍后重试。");
        return;
      }

      window.location.assign(`${loginHref}?handoff=${encodeURIComponent(handoffData.ticket)}`);
    } catch {
      setHandoffError(
        "网络异常，无法创建安全交接。您的输入已保留在本页，可稍后重试或复制网址后手动前往登录。",
      );
    } finally {
      setHandoffPending(false);
    }
  };

  const handlePhoneMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "touch") return;
    if (!window.matchMedia("(hover: hover) and (pointer: fine)").matches) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const px = (event.clientX - rect.left) / Math.max(1, rect.width);
    const py = (event.clientY - rect.top) / Math.max(1, rect.height);
    setTilt({
      rx: Number(((0.5 - py) * 14).toFixed(2)),
      ry: Number(((px - 0.5) * 16).toFixed(2)),
      gx: Math.round(px * 100),
      gy: Math.round(py * 100),
    });
  };

  const handlePhoneLeave = () => {
    setTilt({ rx: 0, ry: 0, gx: 50, gy: 30 });
  };

  const scenarios: readonly ScenarioPreset[] = [
    {
      id: "campaign",
      label: "活动短链",
      tab: "url",
      apply: () => {
        const demoUrl = "https://example.com/campaign/spring?utm_source=newsletter";
        setActiveTab("url");
        setUrlInput(demoUrl);
        setAliasInput("spring-launch");
        setExpiry("30d");
        setAdvancedOpen(true);
        setUrlError(undefined);
        setHandoffError(null);
        setPreview(buildPreview(new URL(demoUrl), "spring-launch", "30d"));
      },
    },
    {
      id: "release",
      label: "发布包直链",
      tab: "file",
      apply: () => {
        setActiveTab("file");
        setFileMeta({
          name: "linketic-release-notes-example.pdf",
          size: 2_480_128,
          type: "application/pdf",
        });
        setFileShareEnabled(true);
      },
    },
    {
      id: "memo",
      label: "阅后即焚",
      tab: "text",
      apply: () => {
        setActiveTab("text");
        setBurnState("sealed");
        setTextContent("本次维护窗口：周六 02:00–02:30（UTC）。\n变更期间短链跳转保持只读，完成后自动恢复。");
      },
    },
    {
      id: "profile",
      label: "3D 主页卡",
      tab: "bio",
      apply: () => {
        setActiveTab("bio");
        setBioName(DEFAULT_BIO_NAME);
        setBioDesc(DEFAULT_BIO_DESC);
      },
    },
  ];

  return (
    <div className="composer-stage composer-stage-duo" data-active-tab={activeTab}>
      <div className="composer-beam-wrap">
        <div className="composer-duo-grid">
          {/* 左栏：输入与配置工作台 */}
          <div className="composer-card composer-glass composer-left-pane">
            <div className="composer-tabs-bar">
              <div
                className="composer-tabs"
                role="tablist"
                aria-label="选择要分享的内容类型"
                style={{ ["--tab-idx" as string]: activeIndex }}
              >
                <span className="composer-tab-indicator" aria-hidden="true" />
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
            </div>

            {/* 短网址输入面板 */}
            <div
              id="composer-panel-url"
              role="tabpanel"
              aria-labelledby="composer-tab-url"
              hidden={activeTab !== "url"}
              data-panel-active={activeTab === "url" ? "true" : "false"}
              className="composer-body"
            >
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  handlePreviewUrl();
                }}
                noValidate
                className="composer-form"
              >
                <div className="composer-input-stack">
                  <Field
                    label="目标网址"
                    required
                    error={urlError}
                    help="仅在浏览器本地预览，未点击「登录并继续」前不向服务器发送数据。"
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

                  <div className="composer-primary-row">
                    <Button type="submit" variant="primary" size="lg" className="composer-submit-btn">
                      预览短链
                    </Button>
                    <button
                      type="button"
                      className="composer-advanced-toggle"
                      aria-expanded={advancedOpen}
                      onClick={() => setAdvancedOpen((prev) => !prev)}
                    >
                      {advancedOpen ? (
                        <ChevronUp size={15} strokeWidth={2} aria-hidden="true" />
                      ) : (
                        <ChevronDown size={15} strokeWidth={2} aria-hidden="true" />
                      )}
                      <span>自定义别名与有效期</span>
                    </button>
                  </div>
                  <p className="composer-privacy-note">
                    支持动态 302 跳转、访问密码、生效时间窗与过期备用页，变更目标地址无需重印二维码。
                  </p>
                </div>

                {advancedOpen ? (
                  <div className="composer-advanced-grid">
                    <Field
                      label="自定义别名"
                      optional
                      help={
                        aliasInput.trim()
                          ? aliasHasInvalidChars
                            ? `自动规范化为：${normalizedAlias || "（无有效字符）"}`
                            : `实时生效：${normalizedAlias}`
                          : "仅允许小写字母、数字、下划线与连字符。"
                      }
                    >
                      {(controlProps) => (
                        <TextInput
                          {...controlProps}
                          placeholder="spring-launch"
                          value={aliasInput}
                          onChange={(event) => setAliasInput(event.target.value)}
                        />
                      )}
                    </Field>
                    <Field label="有效期预设" optional help="右侧预览卡实时同步。">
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

                {restoredNotice ? (
                  <div className="composer-meta-bar">
                    <span className="composer-draft-pill">
                      <span>已恢复上次草稿</span>
                      <button type="button" className="composer-inline-link" onClick={handleResetDraft}>
                        清空
                      </button>
                    </span>
                  </div>
                ) : null}
              </form>

              {handoffError ? (
                <div className="composer-handoff-fallback">
                  <Alert tone="danger" title="未能自动交接至登录页">
                    {handoffError}
                  </Alert>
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
                    <a href={isAuthenticated ? dashboardHref : loginHref} className="lk-btn lk-btn-ghost lk-btn-sm">
                      <span className="lk-btn-label">{isAuthenticated ? "进入控制台" : "直接前往登录"}</span>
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
              data-panel-active={activeTab === "file" ? "true" : "false"}
              className="composer-body"
            >
              <div className="file-dropzone file-dropzone-v6">
                <Icon name="upload" size="prominent" />
                <p className="file-dropzone-title">选择本地文件，右侧实时生成交付卡</p>
                <p className="composer-privacy-note">
                  仅读取文件名、体积与 MIME 类型用于本地演练，不会上传文件本体；正式空间支持单文件最高 5 GB 分片续传。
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
                      type: file.type || "application/octet-stream",
                    });
                    setFileShareEnabled(true);
                  }}
                />
                <Button
                  variant="secondary"
                  leadingIcon="file"
                  onClick={() => fileInputRef.current?.click()}
                >
                  选择本地文件
                </Button>
              </div>
              <div className="composer-actions-row">
                <p className="composer-privacy-note">对象与外链独立启停，撤回不丢原文件。</p>
                <a href={isAuthenticated ? dashboardHref : loginHref} className="lk-btn lk-btn-primary lk-btn-sm">
                  <span className="lk-btn-label">{isAuthenticated ? "前往控制台" : "登录并继续"}</span>
                </a>
              </div>
            </div>

            {/* 文本面板 */}
            <div
              id="composer-panel-text"
              role="tabpanel"
              aria-labelledby="composer-tab-text"
              hidden={activeTab !== "text"}
              data-panel-active={activeTab === "text" ? "true" : "false"}
              className="composer-body"
            >
              <p className="composer-privacy-note">
                仅在本地内存中演示，请勿粘贴真实密码或私钥；右侧可直接体验防误触确认页与单次销毁流程。
              </p>
              <Field
                label="临时文本草稿"
                help={`当前 ${textContent.length} 字 · 切换标签保留内容，不写入本地存储。`}
              >
                {(controlProps) => (
                  <TextArea
                    {...controlProps}
                    rows={4}
                    placeholder="输入会议纪要、维护说明或代码片段…"
                    value={textContent}
                    onChange={(event) => {
                      setTextContent(event.target.value);
                      if (burnState === "destroyed") setBurnState("sealed");
                    }}
                  />
                )}
              </Field>
              <div className="composer-actions-row">
                <p className="composer-privacy-note">支持单次确认消费，防止邮件网关预取误毁。</p>
                <a href={isAuthenticated ? dashboardHref : loginHref} className="lk-btn lk-btn-primary lk-btn-sm">
                  <span className="lk-btn-label">{isAuthenticated ? "前往控制台" : "登录并继续"}</span>
                </a>
              </div>
            </div>

            {/* 主页（Bio）面板 */}
            <div
              id="composer-panel-bio"
              role="tabpanel"
              aria-labelledby="composer-tab-bio"
              hidden={activeTab !== "bio"}
              data-panel-active={activeTab === "bio" ? "true" : "false"}
              className="composer-body"
            >
              <Field label="主页标题" help="左侧输入，右侧 3D 手机一字不差实时同步。">
                {(controlProps) => (
                  <TextInput
                    {...controlProps}
                    maxLength={40}
                    value={bioName}
                    onChange={(event) => setBioName(event.target.value)}
                  />
                )}
              </Field>
              <Field label="主页简介" help="最多 120 字，支持自由切换浅色 / 深色主题预览。">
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
              <div className="composer-actions-row">
                <div
                  className="live-bio-theme-switch"
                  role="group"
                  aria-label="切换手机预览主题"
                  style={{ ["--seg-idx" as string]: bioPreviewTheme === "light" ? 0 : 1 }}
                >
                  <span className="live-bio-theme-thumb" aria-hidden="true" />
                  <button
                    type="button"
                    className="micro-demo-seg-btn"
                    aria-pressed={bioPreviewTheme === "light"}
                    onClick={() => setBioPreviewTheme("light")}
                  >
                    浅色预览
                  </button>
                  <button
                    type="button"
                    className="micro-demo-seg-btn"
                    aria-pressed={bioPreviewTheme === "dark"}
                    onClick={() => setBioPreviewTheme("dark")}
                  >
                    深色预览
                  </button>
                </div>
                <a href={isAuthenticated ? dashboardHref : loginHref} className="lk-btn lk-btn-primary lk-btn-sm">
                  <span className="lk-btn-label">{isAuthenticated ? "前往控制台" : "登录并继续"}</span>
                </a>
              </div>
            </div>
          </div>

          {/* 右栏：实时交付预览舞台 */}
          <aside className="live-preview-pane" aria-label="实时交付预览">
            <div className="live-pane-bar">
              <span className="live-pane-bar-title">
                <span className="live-pane-status-dot" aria-hidden="true" />
                <span>
                  {activeTab === "url"
                    ? "动态短链预览"
                    : activeTab === "file"
                      ? "受控文件预览"
                      : activeTab === "text"
                        ? "阅后即焚预览"
                        : "个人主页预览"}
                </span>
              </span>
              {activeTab === "url" ? (
                <span className="live-route-tag lk-mono">302</span>
              ) : activeTab === "file" ? (
                <span className="live-route-tag lk-mono">
                  {fileShareEnabled ? "可下载" : "已暂停"}
                </span>
              ) : activeTab === "text" ? (
                <span className="live-route-tag lk-mono">AES-256</span>
              ) : (
                <span className="live-route-tag lk-mono">
                  {bioPreviewTheme === "dark" ? "暗色主题" : "亮色主题"}
                </span>
              )}
            </div>
            {activeTab === "url" ? (
              <div className="live-card live-card-url" key="pane-url" aria-live="polite">
                {preview ? (
                  <div className="live-card-head">
                    <span
                      className="site-tag site-tag-warn"
                      title="登录后提交安全审核"
                    >
                      尚未公开 · 待审核
                    </span>
                  </div>
                ) : null}

                <div className="live-short-bar">
                  <span className="live-short-url lk-mono">{liveShortUrl}</span>
                  <button
                    type="button"
                    className="live-copy-btn"
                    aria-label={
                      copiedShort === "copied"
                        ? "已复制示例短链"
                        : copiedShort === "failed"
                          ? "复制失败，请手动选中复制"
                          : "复制示例短链"
                    }
                    onClick={() => {
                      void handleCopyShort();
                    }}
                  >
                    {copiedShort === "copied" ? (
                      <>
                        <Icon name="copied" size="inline" />
                        <span>已复制</span>
                      </>
                    ) : copiedShort === "failed" ? (
                      <>
                        <Icon name="warning" size="inline" />
                        <span>复制失败</span>
                      </>
                    ) : (
                      <>
                        <Icon name="copy" size="inline" />
                        <span>复制</span>
                      </>
                    )}
                  </button>
                </div>

                <div className="live-qr-stage">
                  <div className="live-qr-frame">
                    <QrCodeSvg
                      value={qrValue}
                      size={108}
                      quietZone={4}
                      fgColor="#0b1224"
                      bgColor="transparent"
                      className="live-qr-svg"
                      ariaLabel={`实时可扫描二维码，编码内容：${qrValue}`}
                    />
                  </div>
                  <div className="live-meta-list">
                    <div className="live-meta-row">
                      <span>二维码状态</span>
                      <strong className="live-meta-ok">真码可扫 · 实时生成</strong>
                    </div>
                    <div className="live-meta-row">
                      <span>目标主机</span>
                      <strong className="lk-mono">{liveTargetHost}</strong>
                    </div>
                    <div className="live-meta-row">
                      <span>有效期</span>
                      <strong>{preview?.expiryLabel ?? expiryLabel}</strong>
                    </div>
                    <div className="live-meta-row">
                      <span>路由策略</span>
                      <strong>改目标不换码</strong>
                    </div>
                  </div>
                </div>

                <div className="live-card-foot">
                  {preview ? (
                    isAuthenticated ? (
                      <a href={dashboardHref} className="lk-btn lk-btn-primary lk-btn-sm lk-btn-full">
                        <span className="lk-btn-label">前往控制台创建此短链</span>
                      </a>
                    ) : (
                      <Button
                        variant="primary"
                        size="sm"
                        fullWidth
                        pending={handoffPending}
                        loadingLabel="正在创建安全交接…"
                        onClick={() => {
                          void handleHandoff();
                        }}
                      >
                        登录并继续
                      </Button>
                    )
                  ) : isAuthenticated ? (
                    <div className="live-foot-authed">
                      <span className="live-foot-hint">您已登录，可直达控制台正式创建与管理。</span>
                      <a href={dashboardHref} className="lk-btn lk-btn-secondary lk-btn-sm">
                        <span className="lk-btn-label">进入控制台</span>
                      </a>
                    </div>
                  ) : (
                    <p className="live-foot-hint">
                      输入目标网址并点击「预览短链」即可锁定参数，或切换上方标签即时体验文件直链、阅后即焚与 3D 主页。
                    </p>
                  )}
                </div>
              </div>
            ) : null}

            {activeTab === "file" ? (
              <div className="live-card live-card-file" key="pane-file">
                <div className="live-card-head">
                  <span className={`site-tag ${fileShareEnabled ? "site-tag-ok" : "site-tag-warn"}`}>
                    {fileShareEnabled ? "外链已开启 · 允许下载" : "外链已撤回 · 原文件保留"}
                  </span>
                  <span className="live-route-tag lk-mono">对象解耦</span>
                </div>

                <div className="live-file-hero">
                  <span className="live-file-icon" aria-hidden="true">
                    <Icon name="file" size="prominent" />
                  </span>
                  <div className="live-file-copy">
                    <p className="live-file-name">{effectiveFile.name}</p>
                    <p className="live-file-sub lk-mono">
                      {formatBytes(effectiveFile.size)} · {effectiveFile.type}
                    </p>
                  </div>
                </div>

                <div className="live-sha-box">
                  <div className="live-sha-head">
                    <span>SHA-256 完整性校验</span>
                    <span className="lk-mono">{fileShaPreview}</span>
                  </div>
                  <div className="live-sha-track" aria-hidden="true">
                    <span className="live-sha-bar" />
                  </div>
                </div>

                <div className="live-toggle-row">
                  <span className="live-toggle-copy">
                    <strong>公开分享外链</strong>
                    <span>{fileShareEnabled ? "访客可凭独立地址下载" : "立即拦截返回说明页"}</span>
                  </span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={fileShareEnabled}
                    className={`live-switch ${fileShareEnabled ? "is-on" : ""}`}
                    onClick={() => setFileShareEnabled((prev) => !prev)}
                  >
                    <span className="live-switch-thumb" />
                    <span className="lk-sr-only">切换公开分享外链状态</span>
                  </button>
                </div>
              </div>
            ) : null}

            {activeTab === "text" ? (
              <div className="live-card live-card-text" key="pane-text">
                <div className="live-card-head">
                  <span
                    className={`site-tag ${
                      burnState === "destroyed"
                        ? "site-tag-danger"
                        : burnState === "revealed"
                          ? "site-tag-ok"
                          : "site-tag-warn"
                    }`}
                  >
                    {burnState === "sealed"
                      ? "已加密封存 · 待确认"
                      : burnState === "revealed"
                        ? "已解密展示 · 仅此一次"
                        : "已消融销毁 · 不可恢复"}
                  </span>
                  <span className="live-route-tag lk-mono">单次核销</span>
                </div>

                <div className={`live-cipher-box is-${burnState}`}>
                  <p className="live-cipher-text lk-mono">
                    {burnState === "destroyed"
                      ? "密文已在服务端原子抹除；再次访问将显示「内容已不存在」。"
                      : displayMemoText}
                  </p>
                  {burnState === "sealed" ? (
                    <span className="live-cipher-shield">点击下方按钮体验解锁解密</span>
                  ) : null}
                </div>

                <div className="live-card-foot">
                  {burnState === "sealed" ? (
                    <Button variant="primary" size="sm" fullWidth onClick={() => setBurnState("revealed")}>
                      模拟阅后即焚解密
                    </Button>
                  ) : burnState === "revealed" ? (
                    <Button variant="danger" size="sm" fullWidth onClick={() => setBurnState("destroyed")}>
                      阅读完毕 · 立即销毁密文
                    </Button>
                  ) : (
                    <Button variant="secondary" size="sm" fullWidth onClick={() => setBurnState("sealed")}>
                      重新演示
                    </Button>
                  )}
                </div>
              </div>
            ) : null}

            {activeTab === "bio" ? (
              <div className="live-card live-card-bio" key="pane-bio">
                <div className="live-card-head">
                  <span className="site-tag site-tag-neutral">3D 手机预览 · 移动光标倾斜</span>
                  <span className="live-route-tag lk-mono">{bioPreviewTheme === "dark" ? "暗色主题" : "亮色主题"}</span>
                </div>

                <div
                  className="live-phone-stage"
                  onPointerMove={handlePhoneMove}
                  onPointerLeave={handlePhoneLeave}
                >
                  <div
                    className={`live-phone-3d ${bioPreviewTheme === "dark" ? "is-dark" : "is-light"}`}
                    style={{
                      transform: `perspective(900px) rotateX(${tilt.rx}deg) rotateY(${tilt.ry}deg)`,
                      ["--glare-x" as string]: `${tilt.gx}%`,
                      ["--glare-y" as string]: `${tilt.gy}%`,
                    }}
                  >
                    <span className="live-phone-glare" aria-hidden="true" />
                    <span className="live-phone-notch" aria-hidden="true" />
                    <div className="live-phone-avatar" aria-hidden="true">
                      {(bioName.trim().charAt(0) || "L").toUpperCase()}
                    </div>
                    <p className="live-phone-name">{bioName.trim() || "未命名主页"}</p>
                    <p className="live-phone-desc">{bioDesc.trim() || "在此实时展示主页简介。"}</p>
                  <div className="live-phone-links">
                    <span>精选作品目录</span>
                    <span>开发者文档</span>
                    <span>商务与合作联系</span>
                  </div>
                  </div>
                </div>
              </div>
            ) : null}
          </aside>
        </div>
      </div>

      {/* 示例场景快捷填入（零网络请求，点击立即联动右栏） */}
      <div className="composer-scenarios" aria-label="快速体验示例场景">
        <span className="composer-scenarios-label">试试示例：</span>
        {scenarios.map((item) => (
          <button
            key={item.id}
            type="button"
            className="composer-scenario-pill"
            data-active={activeTab === item.tab ? "true" : undefined}
            onClick={item.apply}
          >
            {item.label}
          </button>
        ))}
      </div>
    </div>
  );
}
