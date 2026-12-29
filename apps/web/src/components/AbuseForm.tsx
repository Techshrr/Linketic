import { useEffect, useState } from "react";
import {
  Alert,
  Button,
  CopyField,
  Field,
  Icon,
  Select,
  StatusBadge,
  TextArea,
  TextInput,
  type StatusTone,
} from "@linketic/ui";
import { getRuntimeConfig } from "../lib/runtimeConfig";

type AbuseTab = "submit" | "status";

type ReportCategory =
  | "phishing"
  | "malware"
  | "copyright"
  | "spam"
  | "privacy"
  | "other";

const CATEGORY_OPTIONS: readonly { value: ReportCategory; label: string }[] = [
  { value: "phishing", label: "钓鱼诈骗" },
  { value: "malware", label: "恶意软件或木马" },
  { value: "copyright", label: "版权或商标侵权" },
  { value: "spam", label: "垃圾信息或恶意推广" },
  { value: "privacy", label: "隐私泄露" },
  { value: "other", label: "其他违规内容" },
];

interface ProblemLike {
  title?: string;
  detail?: string;
  request_id?: string;
}

interface ReceiptResult {
  id: string;
  receipt: string;
}

interface StatusResult {
  state: string;
  reason?: string;
}

function generateIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `lk-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

async function fetchBootstrapCsrf(): Promise<{ csrf?: string; error?: string }> {
  const res = await fetch("/api/v1/auth/bootstrap", {
    method: "GET",
    credentials: "include",
    headers: { Accept: "application/json" },
  });
  if (!res.ok) {
    return {
      error: await parseProblem(
        res,
        "暂时无法连接举报服务，请稍后重试。",
      ),
    };
  }
  const data = (await res.json()) as { csrf?: string };
  if (!data.csrf) {
    return { error: "未获取到安全验证信息，请刷新页面后重试。" };
  }
  return { csrf: data.csrf };
}

async function parseProblem(res: Response, fallback: string): Promise<string> {
  try {
    const data = (await res.json()) as ProblemLike;
    const parts: string[] = [];
    if (data.detail) parts.push(data.detail);
    else if (data.title) parts.push(data.title);
    if (data.request_id) parts.push(`（请求编号：${data.request_id}）`);
    if (parts.length > 0) return parts.join("");
  } catch {
    // 非 JSON 响应回退默认提示
  }
  return fallback;
}

function mapReportState(state: string): {
  label: string;
  tone: StatusTone;
  icon: "ok" | "warn" | "danger" | "pending" | "paused" | "info";
} {
  switch (state.toLowerCase()) {
    case "open":
    case "pending":
    case "queued":
      return { label: "已受理 · 待核查", tone: "warn", icon: "pending" };
    case "assigned":
    case "triaged":
    case "in_review":
    case "reviewing":
      return { label: "审核处理中", tone: "brand", icon: "info" };
    case "escalated":
      return { label: "已升级复核", tone: "warn", icon: "warn" };
    case "actioned":
    case "restricted":
    case "paused":
    case "removed":
    case "resolved":
      return { label: "已处置", tone: "ok", icon: "ok" };
    case "dismissed":
    case "rejected":
    case "closed":
      return { label: "已办结（未见违规）", tone: "neutral", icon: "info" };
    case "restored":
      return { label: "已复核恢复", tone: "ok", icon: "ok" };
    default:
      return { label: `处理中（${state}）`, tone: "neutral", icon: "pending" };
  }
}

export function AbuseForm() {
  const [activeTab, setActiveTab] = useState<AbuseTab>("submit");
  const [shortHost, setShortHost] = useState("go.example.com");

  useEffect(() => {
    const host = getRuntimeConfig().shortHost;
    if (host) setShortHost(host);
  }, []);

  // 提交举报状态（纯内存持有，不写入 URL 或 localStorage）
  const [url, setUrl] = useState("");
  const [category, setCategory] = useState<ReportCategory>("phishing");
  const [detail, setDetail] = useState("");
  const [email, setEmail] = useState("");
  const [fieldErrors, setFieldErrors] = useState<{
    url?: string;
    detail?: string;
    email?: string;
  }>({});
  const [submitPending, setSubmitPending] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [receiptResult, setReceiptResult] = useState<ReceiptResult | null>(null);

  // 查询回执状态
  const [receiptInput, setReceiptInput] = useState("");
  const [receiptError, setReceiptError] = useState<string | undefined>(undefined);
  const [statusPending, setStatusPending] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [statusResult, setStatusResult] = useState<StatusResult | null>(null);

  const validateReportForm = (): { normalizedUrl?: string; ok: boolean } => {
    const errors: { url?: string; detail?: string; email?: string } = {};
    const trimmedUrl = url.trim();
    let normalizedUrl: string | undefined;

    if (!trimmedUrl) {
      errors.url = "请填写需要举报的完整网址。";
    } else if (/\s/.test(trimmedUrl)) {
      errors.url = "网址中不能包含空格或换行符。";
    } else {
      try {
        const parsed = new URL(trimmedUrl);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          errors.url = "仅支持 http:// 或 https:// 开头的网址。";
        } else if (parsed.href.length > 4096) {
          errors.url = "网址长度不能超过 4096 个字符。";
        } else {
          normalizedUrl = parsed.href;
        }
      } catch {
        errors.url = "网址格式不正确，请包含 http:// 或 https:// 前缀。";
      }
    }

    const trimmedDetail = detail.trim();
    if (!trimmedDetail) {
      errors.detail = "请简要说明违规情况或核查线索。";
    } else if (trimmedDetail.length > 2000) {
      errors.detail = "详情描述不能超过 2000 字。";
    }

    const trimmedEmail = email.trim();
    if (trimmedEmail) {
      if (trimmedEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
        errors.email = "联系邮箱格式不正确，或留空以匿名提交。";
      }
    }

    setFieldErrors(errors);
    return { normalizedUrl, ok: Object.keys(errors).length === 0 };
  };

  const handleSubmit = async () => {
    if (submitPending) return;
    setSubmitError(null);
    setReceiptResult(null);

    const { normalizedUrl, ok } = validateReportForm();
    if (!ok || !normalizedUrl) return;

    const payload: {
      url: string;
      category: ReportCategory;
      detail: string;
      email?: string;
    } = {
      url: normalizedUrl,
      category,
      detail: detail.trim(),
    };
    const trimmedEmail = email.trim();
    if (trimmedEmail) {
      payload.email = trimmedEmail;
    }

    setSubmitPending(true);
    try {
      const boot = await fetchBootstrapCsrf();
      if (!boot.csrf) {
        setSubmitError(boot.error ?? "暂时无法连接举报服务。");
        return;
      }

      const res = await fetch("/api/v1/reports", {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "X-CSRF-Token": boot.csrf,
          "Idempotency-Key": generateIdempotencyKey(),
        },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        setSubmitError(await parseProblem(res, "提交举报失败，请稍后重试。"));
        return;
      }

      const data = (await res.json()) as Partial<ReceiptResult>;
      if (!data.id || !data.receipt) {
        setSubmitError("服务端未返回有效回执编号，请稍后重试或记录请求时间联系支持。");
        return;
      }

      setReceiptResult({ id: data.id, receipt: data.receipt });
      // 清空表单防止误重复提交；回执仅在当前页面内存展示一次
      setUrl("");
      setDetail("");
      setEmail("");
      setFieldErrors({});
    } catch {
      setSubmitError("网络异常，举报尚未确认送达。请检查连接后重试。");
    } finally {
      setSubmitPending(false);
    }
  };

  const handleQueryStatus = async () => {
    if (statusPending) return;
    setStatusError(null);
    setStatusResult(null);

    const trimmed = receiptInput.trim();
    if (!trimmed) {
      setReceiptError("请输入提交举报时获得的回执编号。");
      return;
    }
    if (trimmed.length > 256) {
      setReceiptError("回执编号长度超出限制。");
      return;
    }
    setReceiptError(undefined);

    setStatusPending(true);
    try {
      const boot = await fetchBootstrapCsrf();
      if (!boot.csrf) {
        setStatusError(boot.error ?? "暂时无法连接查询服务。");
        return;
      }

      const res = await fetch("/api/v1/reports/status", {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "X-CSRF-Token": boot.csrf,
          "Idempotency-Key": generateIdempotencyKey(),
        },
        body: JSON.stringify({ receipt: trimmed }),
      });

      if (res.status === 404) {
        setStatusError("未找到对应的举报记录，请核对回执编号是否复制完整。");
        return;
      }

      if (!res.ok) {
        setStatusError(await parseProblem(res, "查询进度失败，请稍后重试。"));
        return;
      }

      const data = (await res.json()) as Partial<StatusResult>;
      if (!data.state) {
        setStatusError("查询结果格式异常，请稍后重试。");
        return;
      }

      setStatusResult({ state: data.state, reason: data.reason });
    } catch {
      setStatusError("网络异常，无法查询举报进度，请稍后重试。");
    } finally {
      setStatusPending(false);
    }
  };

  const statusMeta = statusResult ? mapReportState(statusResult.state) : null;

  return (
    <div className="composer-card" style={{ maxWidth: "100%" }}>
      <div className="composer-tabs" role="tablist" aria-label="举报与进度查询">
        <button
          id="abuse-tab-submit"
          type="button"
          role="tab"
          aria-selected={activeTab === "submit"}
          aria-controls="abuse-panel-submit"
          className="composer-tab"
          onClick={() => setActiveTab("submit")}
        >
          <Icon name="report" size="inline" />
          <span>提交举报</span>
        </button>
        <button
          id="abuse-tab-status"
          type="button"
          role="tab"
          aria-selected={activeTab === "status"}
          aria-controls="abuse-panel-status"
          className="composer-tab"
          onClick={() => setActiveTab("status")}
        >
          <Icon name="search" size="inline" />
          <span>查询回执</span>
        </button>
      </div>

      {/* 提交举报面板 */}
      <div
        id="abuse-panel-submit"
        role="tabpanel"
        aria-labelledby="abuse-tab-submit"
        hidden={activeTab !== "submit"}
        className="composer-body"
      >
        {receiptResult ? (
          <div className="composer-preview" aria-live="polite">
            <Alert tone="ok" title="举报已受理，请立即保存回执编号">
              出于隐私与防泄露要求，<strong>此回执编号仅显示一次</strong>，关闭或刷新页面后无法再次查看，请妥善保管以便查询处理进度。
            </Alert>

            <CopyField
              label="举报回执编号（仅显示一次）"
              value={receiptResult.receipt}
              helperText="不会将此回执放入网址栏或本地存储，请复制保存到安全位置。"
            />

            <div className="composer-actions-row">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  setReceiptInput(receiptResult.receipt);
                  setStatusResult(null);
                  setStatusError(null);
                  setActiveTab("status");
                }}
              >
                用此回执查询进度
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setReceiptResult(null)}
              >
                提交另一条举报
              </Button>
            </div>
          </div>
        ) : null}

        <form
          onSubmit={(event) => {
            event.preventDefault();
            void handleSubmit();
          }}
          noValidate
          style={{ display: "flex", flexDirection: "column", gap: 16 }}
        >
          <Field
            label="违规链接地址"
            required
            error={fieldErrors.url}
            help="请粘贴完整的短链或公开分享地址（包含 http:// 或 https://）。"
          >
            {(controlProps) => (
              <TextInput
                {...controlProps}
                type="url"
                inputMode="url"
                placeholder={`https://${shortHost}/example`}
                value={url}
                onChange={(event) => {
                  setUrl(event.target.value);
                  if (fieldErrors.url) {
                    setFieldErrors((prev) => ({ ...prev, url: undefined }));
                  }
                }}
              />
            )}
          </Field>

          <Field label="举报类别" required>
            {(controlProps) => (
              <Select
                {...controlProps}
                value={category}
                onChange={(event) => setCategory(event.target.value as ReportCategory)}
              >
                {CATEGORY_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </Select>
            )}
          </Field>

          <Field
            label="详情描述"
            required
            error={fieldErrors.detail}
            help={`请描述风险特征、出现页面或侵权依据（当前 ${detail.length} / 2000 字），勿粘贴个人密码或敏感证件原件。`}
          >
            {(controlProps) => (
              <TextArea
                {...controlProps}
                rows={4}
                maxLength={2000}
                placeholder="例如：该短链跳转至冒充银行登录页，诱导用户输入银行卡信息…"
                value={detail}
                onChange={(event) => {
                  setDetail(event.target.value);
                  if (fieldErrors.detail) {
                    setFieldErrors((prev) => ({ ...prev, detail: undefined }));
                  }
                }}
              />
            )}
          </Field>

          <Field
            label="联系邮箱（可选）"
            error={fieldErrors.email}
            help="仅用于审核团队在必要时补充核实；绝不会向被举报方披露您的邮箱或身份。"
          >
            {(controlProps) => (
              <TextInput
                {...controlProps}
                type="email"
                inputMode="email"
                autoComplete="email"
                placeholder="留空可匿名提交"
                value={email}
                onChange={(event) => {
                  setEmail(event.target.value);
                  if (fieldErrors.email) {
                    setFieldErrors((prev) => ({ ...prev, email: undefined }));
                  }
                }}
              />
            )}
          </Field>

          {submitError ? (
            <Alert tone="danger" title="举报提交未成功">
              {submitError}
            </Alert>
          ) : null}

          <div className="composer-actions-row">
            <p className="composer-privacy-note">
              免登录即可提交；内容与回执不会出现在浏览器地址栏中。
            </p>
            <Button
              type="submit"
              variant="primary"
              pending={submitPending}
              loadingLabel="正在提交…"
              leadingIcon="report"
            >
              提交举报
            </Button>
          </div>
        </form>
      </div>

      {/* 查询回执面板 */}
      <div
        id="abuse-panel-status"
        role="tabpanel"
        aria-labelledby="abuse-tab-status"
        hidden={activeTab !== "status"}
        className="composer-body"
      >
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void handleQueryStatus();
          }}
          noValidate
          style={{ display: "flex", flexDirection: "column", gap: 16 }}
        >
          <div className="composer-input-row">
            <Field
              label="举报回执编号"
              required
              error={receiptError}
              help="仅返回当前处理状态与公开说明，不披露内部审核记录或举报人信息。"
            >
              {(controlProps) => (
                <TextInput
                  {...controlProps}
                  placeholder="粘贴提交举报时保存的回执编号"
                  value={receiptInput}
                  onChange={(event) => {
                    setReceiptInput(event.target.value);
                    if (receiptError) setReceiptError(undefined);
                    if (statusError) setStatusError(null);
                  }}
                />
              )}
            </Field>
            <Button
              type="submit"
              size="lg"
              pending={statusPending}
              loadingLabel="正在查询…"
              leadingIcon="search"
              className="composer-input-row-btn"
            >
              查询进度
            </Button>
          </div>
        </form>

        {statusError ? (
          <Alert tone="danger" title="无法查询进度">
            {statusError}
          </Alert>
        ) : null}

        {statusResult && statusMeta ? (
          <div className="composer-preview" aria-live="polite">
            <div className="composer-preview-head">
              <StatusBadge
                tone={statusMeta.tone}
                icon={statusMeta.icon}
                label={statusMeta.label}
              />
            </div>
            {statusResult.reason ? (
              <p style={{ margin: 0, fontSize: 14, lineHeight: 1.6, color: "var(--fg)" }}>
                处理说明：{statusResult.reason}
              </p>
            ) : (
              <p style={{ margin: 0, fontSize: 14, lineHeight: 1.6, color: "var(--muted)" }}>
                审核团队正在按优先级核查线索，请稍后再次使用同一回执编号查询更新。
              </p>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}
