import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Alert,
  Button,
  ConfirmDialog,
  EmptyState,
  Field,
  Select,
  StatusBadge,
  TableSkeleton,
  TextArea,
  TextInput,
  useFeedback,
  writeClipboard,
} from "@linketic/ui";
import { AdminShell } from "../components/AdminShell";
import { MetaNote } from "../components/MetaNote";
import {
  formatActorKind,
  formatAuditEvent,
  formatDomainPurpose,
  formatDomainScope,
  formatJobKind,
  formatMailTemplate,
  formatObjectKind,
  formatPlanTier,
  formatRegion,
  formatResourceKind,
  formatStaffRole,
} from "../lib/auditLabels";
import { useStaffAuth } from "../lib/staffAuth";
import { StaffApiError, staffFetch } from "../lib/staffClient";

export interface StaffRow {
  id: string;
  label: string;
  state: string;
  updated_at: string;
  facts: Record<string, string>;
  key?: string;
  rawEvent?: string;
}

export interface StaffActionOption {
  value: string;
  label: string;
  tone?: "primary" | "danger";
  superAdminOnly?: boolean;
}

const STATE_LABEL_MAP: Record<string, { label: string; tone: "ok" | "warn" | "danger" | "neutral" | "brand" }> = {
  active: { label: "正常", tone: "ok" },
  paid: { label: "已支付", tone: "ok" },
  succeeded: { label: "已完成", tone: "ok" },
  enabled: { label: "已启用", tone: "ok" },
  approved: { label: "已通过", tone: "ok" },
  clean: { label: "扫描通过", tone: "ok" },
  restored: { label: "已恢复", tone: "ok" },
  completed: { label: "已办结", tone: "ok" },
  sent: { label: "已发送", tone: "ok" },
  delivered: { label: "已送达", tone: "ok" },
  verified: { label: "已验证", tone: "ok" },
  draft: { label: "草稿", tone: "neutral" },
  pending: { label: "待处理", tone: "warn" },
  pending_review: { label: "待审核", tone: "warn" },
  flagged: { label: "待复核", tone: "warn" },
  deleted: { label: "已清理", tone: "neutral" },
  queued: { label: "排队中", tone: "warn" },
  running: { label: "执行中", tone: "brand" },
  exporting: { label: "生成中", tone: "brand" },
  ready: { label: "可下载", tone: "ok" },
  expired: { label: "已过期", tone: "neutral" },
  on_hold: { label: "已挂起", tone: "warn" },
  received: { label: "待分派", tone: "warn" },
  triaged: { label: "已分派", tone: "brand" },
  investigating: { label: "核查中", tone: "brand" },
  needs_info: { label: "待补材料", tone: "warn" },
  appealed: { label: "申诉中", tone: "warn" },
  open: { label: "待处理", tone: "warn" },
  issuing: { label: "签发中", tone: "brand" },
  detaching: { label: "解绑中", tone: "warn" },
  closing: { label: "注销冷静期", tone: "warn" },
  partially_refunded: { label: "部分退款", tone: "warn" },
  refunded: { label: "已退款", tone: "warn" },
  cancelling: { label: "期末取消", tone: "warn" },
  suspended: { label: "已暂停", tone: "danger" },
  restricted: { label: "已限制", tone: "danger" },
  upheld: { label: "维持限制", tone: "danger" },
  failed: { label: "失败", tone: "danger" },
  error: { label: "异常", tone: "danger" },
  blocked: { label: "已拦截", tone: "danger" },
  rejected: { label: "已拒绝", tone: "danger" },
  suppressed: { label: "已抑制", tone: "danger" },
  dismissed: { label: "已驳回", tone: "neutral" },
  disabled: { label: "已禁用", tone: "neutral" },
  paused: { label: "已暂停", tone: "neutral" },
  closed: { label: "已关闭", tone: "neutral" },
  canceled: { label: "已取消", tone: "neutral" },
  cancelled: { label: "已取消", tone: "neutral" },
  released: { label: "已释放", tone: "neutral" },
  recorded: { label: "已记录", tone: "brand" },
  staff: { label: "员工操作", tone: "brand" },
  user: { label: "客户操作", tone: "neutral" },
  system: { label: "系统操作", tone: "neutral" },
  api_key: { label: "API 密钥", tone: "brand" },
  anonymous: { label: "匿名访客", tone: "neutral" },
};

const FACT_LABEL_MAP: Record<string, string> = {
  email: "完整邮箱",
  email_masked: "掩码邮箱",
  display_name: "显示名称",
  name: "名称",
  auth_epoch: "会话版本",
  mfa: "两步验证",
  role: "角色",
  new_role: "目标角色",
  tier: "套餐档位",
  plan_tier: "套餐档位",
  kind: "类型",
  resource_type: "资源类型",
  region: "区域",
  scope: "域名类型",
  provider: "接入服务商",
  owner_id: "所有者 ID",
  owner_state: "业务状态",
  workspace: "所属空间",
  workspace_id: "空间 ID",
  slug: "空间标识",
  time_zone: "时区",
  hostname: "域名",
  purpose: "用途",
  default_url: "默认跳转地址",
  not_found_url: "404 跳转地址",
  verified_at: "验证时间",
  review: "审核状态",
  status: "状态",
  state: "状态",
  action: "操作动作",
  reason: "操作事由",
  amount_minor: "应付金额",
  refunded_minor: "累计已退",
  currency: "币种",
  recipient_masked: "收件人（掩码）",
  template: "邮件模板",
  template_key: "邮件模板",
  token_redacted: "敏感令牌保护",
  attempts: "重试次数",
  error_code: "错误码",
  progress: "进度",
  version: "版本",
  key: "开关键名",
  category: "分类",
  subject_id: "关联对象",
  actor: "操作者",
  actor_id: "操作者 ID",
  actor_kind: "操作来源",
  object_kind: "对象类型",
  object_id: "对象 ID",
  request_id: "请求编号",
  requested_at: "申请时间",
  created_at: "创建时间",
  expires_at: "过期时间",
  finished_at: "完成时间",
  export_state: "导出状态",
  size_bytes: "导出包大小",
  sha256: "SHA-256 摘要",
  job_id: "关联任务 ID",
  download_count: "下载次数",
  error_message: "失败原因",
  storage_backend: "存储状态",
  progress_pct: "导出进度",
  ticket_no: "工单编号",
  priority: "优先级",
  created_ip: "来源 IP",
  internal: "内部备注",
  super_admin_override: "管理员执行",
};

const PROVIDER_LABEL_MAP: Record<string, string> = {
  platform: "平台共享域",
  caddy: "Caddy 自动签发",
  cloudflare: "Cloudflare SaaS",
};

const CATEGORY_LABEL_MAP: Record<string, string> = {
  phishing: "钓鱼欺诈",
  malware: "恶意软件",
  copyright: "侵权内容",
  spam: "垃圾信息",
  privacy: "侵犯隐私",
  other: "其他违规",
  support: "技术支持",
  approval: "内部审批",
  abuse: "风控与举报",
  billing: "账单与退款",
  domain: "域名与证书",
  ops: "运维协同",
};

const PRIORITY_LABEL_MAP: Record<string, string> = {
  low: "低",
  normal: "普通",
  high: "高",
  urgent: "紧急",
};

type ModuleKind =
  | "users"
  | "workspaces"
  | "resources"
  | "domains"
  | "invoices"
  | "mail"
  | "jobs"
  | "flags"
  | "privacy"
  | "audit"
  | "appeals"
  | "other";

function resolveModuleKind(endpoint: string): ModuleKind {
  if (endpoint.endsWith("/users")) return "users";
  if (endpoint.endsWith("/workspaces")) return "workspaces";
  if (endpoint.endsWith("/resources")) return "resources";
  if (endpoint.endsWith("/domains")) return "domains";
  if (endpoint.endsWith("/invoices")) return "invoices";
  if (endpoint.endsWith("/mail")) return "mail";
  if (endpoint.endsWith("/jobs")) return "jobs";
  if (endpoint.endsWith("/flags")) return "flags";
  if (endpoint.endsWith("/privacy")) return "privacy";
  if (endpoint.endsWith("/audit")) return "audit";
  if (endpoint.endsWith("/appeals")) return "appeals";
  return "other";
}

function getStateMeta(raw: string | undefined, moduleKind: ModuleKind = "other") {
  if (!raw) return { label: "已记录", tone: "neutral" as const };
  const key = raw.toLowerCase();
  if (key === "pending" && (moduleKind === "users" || moduleKind === "domains")) {
    return { label: "待验证", tone: "warn" as const };
  }
  return STATE_LABEL_MAP[key] ?? { label: raw, tone: "neutral" as const };
}

function formatBytesReadable(raw: string): string {
  const bytes = Number(raw);
  if (!Number.isFinite(bytes) || bytes < 0) return raw;
  if (bytes === 0) return "0 B";
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function formatRowLabel(row: StaffRow, moduleKind: ModuleKind): string {
  if (moduleKind === "audit") {
    return formatAuditEvent(row.rawEvent ?? row.label);
  }
  if (moduleKind === "privacy") {
    return formatResourceKind(row.label);
  }
  if (moduleKind === "jobs") {
    return formatJobKind(row.label);
  }
  if (moduleKind === "mail") {
    return formatMailTemplate(row.label);
  }
  if (moduleKind === "resources") {
    const trimmed = row.label.trim();
    if (trimmed === "url 资源") return "短链接资源";
    if (trimmed === "file 资源") return "文件分享资源";
    if (trimmed === "text 资源") return "文本分享资源";
    if (trimmed === "bio 资源") return "个人主页资源";
  }
  return row.label;
}

function formatFactLabel(key: string): string {
  const FACT_KEY_EXTRA: Record<string, string> = {
    target_changed: "目标地址是否变更",
  };
  return FACT_LABEL_MAP[key] ?? FACT_KEY_EXTRA[key] ?? key;
}

function formatFactValue(key: string, val: string, allFacts?: Record<string, string>): string {
  if (!val) return "—";
  const low = val.trim().toLowerCase();
  if (key === "mfa") return low === "true" ? "已启用" : low === "false" ? "未启用" : val;
  if (key === "token_redacted") return low === "true" ? "已脱敏隐藏" : val;
  if (key === "super_admin_override" || key === "internal") {
    return low === "true" ? "是" : low === "false" ? "否" : val;
  }
  if (key === "actor_kind") return formatActorKind(val);
  if (key === "object_kind") return formatObjectKind(val);
  if (key === "role" || key === "new_role") return formatStaffRole(val);
  if (key === "tier" || key === "plan_tier") return formatPlanTier(val);
  if (key === "region") return formatRegion(val);
  if (key === "scope") return formatDomainScope(val, allFacts?.provider);
  if (key === "purpose") return formatDomainPurpose(val);
  if (key === "provider") return PROVIDER_LABEL_MAP[low] ?? val;
  if (key === "kind" || key === "resource_type") return formatResourceKind(val);
  if (key === "template_key" || key === "template") return formatMailTemplate(val);
  if (key === "category") return CATEGORY_LABEL_MAP[low] ?? val;
  if (key === "priority") return PRIORITY_LABEL_MAP[low] ?? val;
  if (key === "review" || key === "status" || key === "owner_state" || key === "state" || key === "export_state") {
    return getStateMeta(val).label;
  }
  if (key === "size_bytes") return formatBytesReadable(val);
  if (key === "progress" || key === "progress_pct") {
    return /^\d+$/.test(val.trim()) ? `${val.trim()}%` : val;
  }
  if (key === "amount_minor" || key === "refunded_minor") {
    const n = Number(val);
    if (Number.isFinite(n)) {
      return formatMinorMoney(n, allFacts?.currency ?? "CNY");
    }
  }
  if (
    key === "requested_at" ||
    key === "expires_at" ||
    key === "finished_at" ||
    key === "verified_at"
  ) {
    return formatTime(val);
  }
  return val;
}

function getDisplayFactsEntries(row: StaffRow, moduleKind: ModuleKind): Array<[string, string]> {
  const rawFacts = row.facts ?? {};
  const entries: Array<[string, string]> = [];
  if (moduleKind === "domains") {
    const scopeVal = rawFacts.scope || (rawFacts.provider === "platform" ? "platform" : rawFacts.provider ? "custom" : "");
    if (scopeVal) entries.push(["scope", scopeVal]);
    if (rawFacts.purpose) entries.push(["purpose", rawFacts.purpose]);
    if (rawFacts.region) entries.push(["region", rawFacts.region]);
    if (rawFacts.provider) entries.push(["provider", rawFacts.provider]);
    for (const [k, v] of Object.entries(rawFacts)) {
      if (k === "scope" || k === "purpose" || k === "region" || k === "provider") continue;
      if (v) entries.push([k, v]);
    }
    return entries;
  }
  for (const [k, v] of Object.entries(rawFacts)) {
    if (v !== undefined && v !== "") {
      entries.push([k, v]);
    }
  }
  return entries;
}

function formatMinorMoney(minor: number, currency: string): string {
  const cur = (currency || "CNY").trim().toUpperCase();
  const sym = cur === "CNY" ? "¥" : cur === "USD" ? "$" : `${cur} `;
  return `${sym}${(minor / 100).toFixed(2)}`;
}

function createIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `rf-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

/**
 * 兼容后端 StaffRow、AuditPage 与申诉 Case 三种行格式，
 * 避免审计页或申诉页丢失摘要、分类、关联对象或时间列。
 */
function normalizeRow(raw: Record<string, unknown>): StaffRow {
  if (typeof raw.label === "string" && typeof raw.state === "string" && typeof raw.updated_at === "string") {
    return {
      id: String(raw.id ?? ""),
      label: raw.label,
      state: raw.state,
      updated_at: raw.updated_at,
      facts: (raw.facts && typeof raw.facts === "object" ? raw.facts : {}) as Record<string, string>,
      ...(typeof raw.key === "string" ? { key: raw.key } : {}),
    };
  }
  // 申诉队列 Case 格式：{ id, category, state, summary, subject_id, created_at }
  if (typeof raw.summary === "string" && typeof raw.created_at === "string") {
    const facts: Record<string, string> = {};
    if (typeof raw.category === "string" && raw.category) facts.category = raw.category;
    if (typeof raw.subject_id === "string" && raw.subject_id) facts.subject_id = raw.subject_id;
    facts.created_at = formatTime(raw.created_at);
    return {
      id: String(raw.id ?? ""),
      label: raw.summary || String(raw.id ?? ""),
      state: typeof raw.state === "string" ? raw.state : "pending",
      updated_at: raw.created_at,
      facts,
    };
  }
  // 审计列表 AuditPage 格式
  const event = typeof raw.event === "string" ? raw.event : typeof raw.label === "string" ? raw.label : String(raw.id ?? "");
  const actorKind = typeof raw.actor_kind === "string" ? raw.actor_kind : typeof raw.actor === "string" ? raw.actor : "recorded";
  const createdAt = typeof raw.created_at === "string" ? raw.created_at : typeof raw.updated_at === "string" ? raw.updated_at : "";
  const facts: Record<string, string> = {};
  if (typeof raw.actor_kind === "string" && raw.actor_kind) facts.actor_kind = raw.actor_kind;
  if (typeof raw.object_kind === "string" && raw.object_kind) facts.object_kind = raw.object_kind;
  if (typeof raw.object_id === "string" && raw.object_id) facts.object_id = raw.object_id;
  if (typeof raw.actor === "string" && raw.actor) facts.actor = raw.actor;
  if (typeof raw.actor_id === "string" && raw.actor_id) facts.actor_id = raw.actor_id;
  if (typeof raw.request_id === "string" && raw.request_id) facts.request_id = raw.request_id;
  if (raw.facts && typeof raw.facts === "object") {
    for (const [fk, fv] of Object.entries(raw.facts as Record<string, unknown>)) {
      if (fv !== null && fv !== undefined && String(fv).trim() !== "" && !(fk in facts)) {
        facts[fk] = String(fv);
      }
    }
  }
  return {
    id: String(raw.id ?? ""),
    label: event,
    rawEvent: event,
    state: actorKind || "recorded",
    updated_at: createdAt,
    facts,
  };
}

function formatTime(iso: string | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(d);
}

/**
 * 通用员工管理模块页（严格对接 StaffRow、Case 与 AuditPage 脱敏字段）。
 * 权限放行永远以后端 18082 RBAC 为准，前端仅展示岗位提示与受控白名单动作。
 */
export function StaffModulePage({
  title,
  subtitle,
  endpoint,
  requiredRoles: _requiredRoles,
  actionRoles,
  actions,
  notice,
  superAdminNotice,
  extraRefundMode = false,
  supportsReviewOf = false,
  actionSuffix = "/actions",
  supportsDetail = true,
}: {
  title: string;
  subtitle: string;
  endpoint: string;
  requiredRoles: string[];
  /** 可选：执行受控写操作的角色白名单（超级管理员始终放行）；缺省时与列表可读权限一致 */
  actionRoles?: string[];
  actions: StaffActionOption[];
  notice?: string;
  superAdminNotice?: string;
  extraRefundMode?: boolean;
  /** 仅在后端支持 review_of 双人复核字段的模块开启 */
  supportsReviewOf?: boolean;
  actionSuffix?: "/actions" | "/decisions";
  supportsDetail?: boolean;
}) {
  const { staff, role } = useStaffAuth();
  const isSuperAdmin = role === "super_admin";
  const moduleKind = resolveModuleKind(endpoint);
  const isFlagsModule = moduleKind === "flags";
  const isUsersModule = moduleKind === "users";
  const isWorkspacesModule = moduleKind === "workspaces";
  const isDomainsModule = moduleKind === "domains";
  const isPrivacyModule = moduleKind === "privacy";
  const isAuditModule = moduleKind === "audit";

  const canWriteAction =
    isSuperAdmin || (Boolean(actionRoles && role) && (actionRoles ?? []).includes(role ?? ""));

  const visibleActions = useMemo(
    () =>
      canWriteAction
        ? actions.filter((opt) => isSuperAdmin || !opt.superAdminOnly)
        : [],
    [actions, isSuperAdmin, canWriteAction],
  );

  const [selected, setSelected] = useState<StaffRow | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [action, setAction] = useState(visibleActions[0]?.value ?? "");
  const [reason, setReason] = useState("");
  const [reviewOf, setReviewOf] = useState("");
  const [expectedVersion, setExpectedVersion] = useState("");
  const [editDisplayName, setEditDisplayName] = useState("");
  const [editWorkspaceName, setEditWorkspaceName] = useState("");
  const [editWorkspaceSlug, setEditWorkspaceSlug] = useState("");
  const [planTier, setPlanTier] = useState("pro");
  const [refundAmount, setRefundAmount] = useState("");
  const [refundRequestId, setRefundRequestId] = useState<string>(() => createIdempotencyKey());
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [keyword, setKeyword] = useState("");
  const [debouncedKeyword, setDebouncedKeyword] = useState("");
  const [stateFilter, setStateFilter] = useState("");
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [cursorStack, setCursorStack] = useState<string[]>([]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const next = keyword.trim();
      setDebouncedKeyword((prev) => {
        if (prev !== next) {
          setCursor(undefined);
          setCursorStack([]);
        }
        return next;
      });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [keyword]);
  const [busy, setBusy] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [confirmRefundOpen, setConfirmRefundOpen] = useState(false);
  const [confirmFlagDeleteOpen, setConfirmFlagDeleteOpen] = useState(false);
  const [seenStates, setSeenStates] = useState<string[]>([]);
  const [showCreateFlag, setShowCreateFlag] = useState(false);
  const [newFlagKey, setNewFlagKey] = useState("");
  const [newFlagEnabled, setNewFlagEnabled] = useState(false);
  const [newFlagReason, setNewFlagReason] = useState("");
  const [creatingFlag, setCreatingFlag] = useState(false);
  // 超级管理员：新增平台共享域名表单状态
  const [showCreateDomain, setShowCreateDomain] = useState(false);
  const [newDomainHost, setNewDomainHost] = useState("");
  const [newDomainPurpose, setNewDomainPurpose] = useState<"short" | "file" | "bio">("short");
  const [newDomainRegion, setNewDomainRegion] = useState<"global" | "cn">("global");
  const [newDomainState, setNewDomainState] = useState<"active" | "pending">("active");
  const [newDomainDefaultUrl, setNewDomainDefaultUrl] = useState("");
  const [newDomainNotFoundUrl, setNewDomainNotFoundUrl] = useState("");
  const [newDomainReason, setNewDomainReason] = useState("");
  const [creatingDomain, setCreatingDomain] = useState(false);
  const [feedback, setFeedback] = useFeedback<{ tone: "ok" | "warn" | "danger"; text: string }>();

  useEffect(() => {
    const first = visibleActions[0];
    if (first && !visibleActions.some((a) => a.value === action)) {
      setAction(first.value);
    }
  }, [visibleActions, action]);

  const listQuery = useQuery({
    queryKey: ["staff", role ?? "anon", endpoint, cursor ?? "", stateFilter, debouncedKeyword],
    queryFn: async () => {
      const qs = new URLSearchParams();
      if (cursor) qs.set("cursor", cursor);
      if (stateFilter) qs.set("state", stateFilter);
      if (debouncedKeyword) qs.set("q", debouncedKeyword);
      const url = qs.toString() ? `${endpoint}?${qs.toString()}` : endpoint;
      const res = await staffFetch<{ items: Record<string, unknown>[]; next_cursor: string | null }>(url);
      return {
        items: (res.items ?? []).map(normalizeRow),
        next_cursor: res.next_cursor ?? null,
      };
    },
    enabled: Boolean(staff),
  });

  const allItems = listQuery.data?.items ?? [];
  const nextCursor = listQuery.data?.next_cursor ?? null;

  const filteredItems = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    return allItems.filter((row) => {
      if (stateFilter && row.state.toLowerCase() !== stateFilter.toLowerCase()) return false;
      if (!q) return true;
      const displayLabel = formatRowLabel(row, moduleKind).toLowerCase();
      if (
        row.id.toLowerCase().includes(q) ||
        row.label.toLowerCase().includes(q) ||
        displayLabel.includes(q)
      ) {
        return true;
      }
      return getDisplayFactsEntries(row, moduleKind).some(([k, v]) => {
        const formatted = formatFactValue(k, v, row.facts).toLowerCase();
        return String(v).toLowerCase().includes(q) || formatted.includes(q);
      });
    });
  }, [allItems, keyword, stateFilter, moduleKind]);

  useEffect(() => {
    if (allItems.length === 0) return;
    setSeenStates((prev) => {
      const next = new Set(prev);
      let changed = false;
      for (const row of allItems) {
        if (row.state && !next.has(row.state)) {
          next.add(row.state);
          changed = true;
        }
      }
      return changed ? Array.from(next) : prev;
    });
  }, [allItems]);

  const availableStates = useMemo(() => {
    const set = new Set<string>(seenStates);
    for (const row of allItems) {
      if (row.state) set.add(row.state);
    }
    if (stateFilter) set.add(stateFilter);
    return Array.from(set);
  }, [allItems, seenStates, stateFilter]);

  if (!staff) {
    return (
      <AdminShell title={title}>
        <div className="adm-ledger p-8">
          <EmptyState
            kind="forbidden"
            title="请先完成员工身份认证"
            action={
              <Link to="/login" className="lk-btn lk-btn-primary no-underline">
                前往员工登录
              </Link>
            }
          />
        </div>
      </AdminShell>
    );
  }

  const handleSelectRow = (row: StaffRow) => {
    setSelected(row);
    setReason("");
    setReviewOf("");
    const safeDefault =
      visibleActions.find((opt) => opt.tone !== "danger")?.value ??
      visibleActions[0]?.value ??
      "";
    setAction(safeDefault);
    setExpectedVersion(row.facts?.version ?? "");
    setEditDisplayName(isUsersModule ? row.label : "");
    setEditWorkspaceName(isWorkspacesModule ? row.label : "");
    setEditWorkspaceSlug(isWorkspacesModule ? (row.facts?.slug ?? "") : "");
    if (isWorkspacesModule && row.facts?.tier) {
      setPlanTier(row.facts.tier);
    }
    setFeedback(null);
    if (extraRefundMode) {
      // 切换发票时重置幂等请求 ID，重试提交同一笔退款时保持不变
      setRefundRequestId(createIdempotencyKey());
      setRefundAmount("");
    }
    if (supportsDetail) {
      setDetailLoading(true);
      void staffFetch<Record<string, unknown>>(`${endpoint}/${encodeURIComponent(row.id)}`)
        .then((fresh) => {
          const normalized = normalizeRow(fresh);
          setSelected((prev) => (prev?.id === row.id ? normalized : prev));
          if (normalized.facts?.version) setExpectedVersion(normalized.facts.version);
        })
        .catch((err) => {
          // 保留列表行脱敏快照，但显式提醒详情同步失败避免版本号陈旧
          setFeedback({
            tone: "warn",
            text: `详情同步失败，当前展示列表快照（${err instanceof Error ? err.message : "请稍后重试"}）。`,
          });
        })
        .finally(() => setDetailLoading(false));
    }
  };

  const handleCopyId = (id: string) => {
    void writeClipboard(id).then((ok) => {
      if (!ok) {
        setFeedback({ tone: "warn", text: "复制失败，请手动选中复制编号。" });
        return;
      }
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1500);
    });
  };

  const invoiceCurrency = selected?.facts?.currency ?? "CNY";
  const invoiceAmountMinor = Number(selected?.facts?.amount_minor ?? 0);
  const invoiceRefundedMinor = Number(selected?.facts?.refunded_minor ?? 0);
  const invoiceRemainingMinor = Math.max(0, invoiceAmountMinor - invoiceRefundedMinor);

  const executeSubmit = async () => {
    if (!selected) return;
    setBusy(true);
    setFeedback(null);
    try {
      if (extraRefundMode) {
        const amount = Number(refundAmount);
        if (!Number.isFinite(amount) || amount <= 0 || !Number.isInteger(amount)) {
          setFeedback({ tone: "warn", text: "请输入大于 0 的整数退款金额（最小货币单位，如分/美分）。" });
          setConfirmRefundOpen(false);
          setBusy(false);
          return;
        }
        if (!Number.isFinite(invoiceAmountMinor) || invoiceAmountMinor <= 0) {
          setFeedback({ tone: "warn", text: "未获取到账单总额信息，请刷新详情后重试。" });
          setConfirmRefundOpen(false);
          setBusy(false);
          return;
        }
        if (amount > invoiceRemainingMinor) {
          setFeedback({
            tone: "warn",
            text: `退款金额超出剩余可退上限（${formatMinorMoney(invoiceRemainingMinor, invoiceCurrency)} / ${invoiceRemainingMinor} 最小单位）。`,
          });
          setConfirmRefundOpen(false);
          setBusy(false);
          return;
        }
        await staffFetch(`/api/v1/staff/invoices/${encodeURIComponent(selected.id)}/refund`, {
          method: "POST",
          body: JSON.stringify({
            amount_minor: amount,
            request_id: refundRequestId,
            reason: reason.trim(),
            ...(supportsReviewOf && !isSuperAdmin && reviewOf.trim()
              ? { review_of: reviewOf.trim() }
              : {}),
          }),
        });
        setRefundAmount("");
        setRefundRequestId(createIdempotencyKey());
      } else {
        const body: Record<string, unknown> = {
          action,
          reason: reason.trim(),
        };
        if (supportsReviewOf && !isSuperAdmin && reviewOf.trim()) {
          body.review_of = reviewOf.trim();
        }
        if (!isSuperAdmin && expectedVersion.trim()) {
          body.expected_version = Number(expectedVersion);
        }
        if (isUsersModule && action === "update") {
          body.display_name = editDisplayName.trim();
        }
        if (isWorkspacesModule && action === "update") {
          body.name = editWorkspaceName.trim();
        }
        if (isWorkspacesModule && action === "set_slug") {
          body.slug = editWorkspaceSlug.trim().toLowerCase();
        }
        if (isWorkspacesModule && action === "set_plan") {
          body.plan_tier = planTier;
        }
        await staffFetch(`${endpoint}/${encodeURIComponent(selected.id)}${actionSuffix}`, {
          method: "POST",
          body: JSON.stringify(body),
        });
      }
      setReason("");
      setReviewOf("");
      setConfirmDeleteOpen(false);
      setConfirmRefundOpen(false);
      await listQuery.refetch();
      if (supportsDetail) {
        const fresh = await staffFetch<Record<string, unknown>>(`${endpoint}/${encodeURIComponent(selected.id)}`).catch(() => null);
        if (fresh) setSelected(normalizeRow(fresh));
      }
      setFeedback({ tone: "ok", text: "操作已提交并记录审计。" });
    } catch (err) {
      setConfirmDeleteOpen(false);
      setConfirmRefundOpen(false);
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "操作失败，请稍后重试。" });
    } finally {
      setBusy(false);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!selected) return;
    if (!reason.trim()) {
      setFeedback({ tone: "warn", text: "请填写操作事由。" });
      return;
    }
    if (!extraRefundMode && isUsersModule && action === "update" && !editDisplayName.trim()) {
      setFeedback({ tone: "warn", text: "请输入 1–80 个字符的新显示名称。" });
      return;
    }
    if (!extraRefundMode && isWorkspacesModule && action === "update" && !editWorkspaceName.trim()) {
      setFeedback({ tone: "warn", text: "请输入 1–100 个字符的新工作空间名称。" });
      return;
    }
    if (!extraRefundMode && isWorkspacesModule && action === "set_slug") {
      const normalizedSlug = editWorkspaceSlug.trim().toLowerCase();
      if (!/^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$/.test(normalizedSlug)) {
        setFeedback({ tone: "warn", text: "Slug 格式不正确：需为 3–50 位小写字母、数字和连字符，且不能以连字符开头或结尾。" });
        return;
      }
    }
    if (extraRefundMode) {
      const amount = Number(refundAmount);
      if (!Number.isFinite(amount) || amount <= 0 || !Number.isInteger(amount)) {
        setFeedback({ tone: "warn", text: "请输入大于 0 的整数退款金额（最小货币单位，如分/美分）。" });
        return;
      }
      if (!Number.isFinite(invoiceAmountMinor) || invoiceAmountMinor <= 0) {
        setFeedback({ tone: "warn", text: "未获取到账单总额信息，请刷新详情后重试。" });
        return;
      }
      if (amount > invoiceRemainingMinor) {
        setFeedback({
          tone: "warn",
          text: `退款金额超出剩余可退上限（${formatMinorMoney(invoiceRemainingMinor, invoiceCurrency)} / ${invoiceRemainingMinor} 最小单位）。`,
        });
        return;
      }
      setConfirmRefundOpen(true);
      return;
    }
    if (!extraRefundMode && action === "delete") {
      setConfirmDeleteOpen(true);
      return;
    }
    await executeSubmit();
  };

  const handleCreateFlag = async (e: FormEvent) => {
    e.preventDefault();
    if (!newFlagKey.trim()) {
      setFeedback({ tone: "warn", text: "请填写功能开关键名（如 feature.demo）。" });
      return;
    }
    if (!newFlagReason.trim()) {
      setFeedback({ tone: "warn", text: "请填写新建开关的原因。" });
      return;
    }
    setCreatingFlag(true);
    setFeedback(null);
    try {
      await staffFetch("/api/v1/staff/flags", {
        method: "POST",
        body: JSON.stringify({
          key: newFlagKey.trim(),
          enabled: newFlagEnabled,
          reason: newFlagReason.trim(),
        }),
      });
      setNewFlagKey("");
      setNewFlagEnabled(false);
      setNewFlagReason("");
      setShowCreateFlag(false);
      await listQuery.refetch();
      setFeedback({ tone: "ok", text: "已创建功能开关并记录审计日志。" });
    } catch (err) {
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "创建功能开关失败。" });
    } finally {
      setCreatingFlag(false);
    }
  };

  const handleDeleteFlag = async () => {
    if (!selected) return;
    setBusy(true);
    setFeedback(null);
    try {
      await staffFetch(`/api/v1/staff/flags/${encodeURIComponent(selected.id)}`, {
        method: "DELETE",
      });
      setConfirmFlagDeleteOpen(false);
      setSelected(null);
      await listQuery.refetch();
      setFeedback({ tone: "ok", text: "功能开关已删除并记录审计日志。" });
    } catch (err) {
      setConfirmFlagDeleteOpen(false);
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "删除功能开关失败。" });
    } finally {
      setBusy(false);
    }
  };

  const handleCreateDomain = async (e: FormEvent) => {
    e.preventDefault();
    const rawHost = newDomainHost.trim().toLowerCase();
    const host = rawHost.replace(/\.+$/, "");
    const isIpv4 = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);
    const isValidFqdn =
      Boolean(host) &&
      !host.includes("/") &&
      !host.includes(":") &&
      !host.includes("*") &&
      !host.includes("?") &&
      !host.includes("#") &&
      !host.includes("\\") &&
      !/\s/.test(host) &&
      host !== "localhost" &&
      !host.endsWith(".localhost") &&
      !isIpv4 &&
      host.length <= 253 &&
      /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/i.test(host);
    if (!isValidFqdn) {
      setFeedback({
        tone: "warn",
        text: "请输入合法的完整域名（例如 go.example.com），禁止协议、路径、端口、IP、localhost 或通配符。",
      });
      return;
    }
    setCreatingDomain(true);
    setFeedback(null);
    try {
      const payload: Record<string, unknown> = {
        hostname: host,
        purpose: newDomainPurpose,
        region: newDomainRegion,
        state: newDomainState,
      };
      if (newDomainDefaultUrl.trim()) payload.default_url = newDomainDefaultUrl.trim();
      if (newDomainNotFoundUrl.trim()) payload.not_found_url = newDomainNotFoundUrl.trim();
      if (newDomainReason.trim()) payload.reason = newDomainReason.trim();

      const created = await staffFetch<Record<string, unknown>>("/api/v1/staff/domains", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      setNewDomainHost("");
      setNewDomainDefaultUrl("");
      setNewDomainNotFoundUrl("");
      setNewDomainReason("");
      setShowCreateDomain(false);
      await listQuery.refetch();
      if (created && typeof created.id === "string" && created.id) {
        setSelected(normalizeRow(created));
      }
      setFeedback({
        tone: "ok",
        text: `平台共享域名「${host}」已添加并同步至服务状态页，请确认 DNS 与 SSL 证书已生效。`,
      });
    } catch (err) {
      setFeedback({
        tone: "danger",
        text: err instanceof Error ? err.message : "添加平台共享域名失败，请稍后重试。",
      });
    } finally {
      setCreatingDomain(false);
    }
  };

  const activeNotice = isSuperAdmin && superAdminNotice ? superAdminNotice : notice;
  const activeActionOption = visibleActions.find((opt) => opt.value === action);
  const showDetailColumn = !listQuery.isError && filteredItems.length > 0;

  return (
    <AdminShell title={title} subtitle={subtitle}>
      <div className="space-y-5">
        {activeNotice ? <MetaNote>{activeNotice}</MetaNote> : null}
        {feedback ? <Alert tone={feedback.tone}>{feedback.text}</Alert> : null}

        <div className="adm-toolbar">
          <div className="adm-filter-bar">
            <div className="adm-filter-group">
              <div className="w-full max-w-[280px]">
                <TextInput
                  type="search"
                  aria-label="筛选记录"
                  placeholder="按名称、ID 或摘要搜索…"
                  value={keyword}
                  onChange={(e) => setKeyword(e.target.value)}
                />
              </div>
              {availableStates.length > 1 || stateFilter ? (
                <div className="w-full max-w-[200px]">
                  <Select
                    aria-label="按状态筛选"
                    value={stateFilter}
                    onChange={(e) => {
                      setStateFilter(e.target.value);
                      setCursor(undefined);
                      setCursorStack([]);
                    }}
                  >
                    <option value="">全部状态</option>
                    {availableStates.map((st) => (
                      <option key={st} value={st}>
                        {getStateMeta(st, moduleKind).label}
                      </option>
                    ))}
                  </Select>
                </div>
              ) : null}
            </div>
            <div className="adm-filter-actions">
              <Button size="sm" variant="secondary" onClick={() => void listQuery.refetch()}>
                刷新
              </Button>
              {isDomainsModule && isSuperAdmin ? (
                <Button
                  size="sm"
                  variant={showCreateDomain ? "secondary" : "primary"}
                  onClick={() => {
                    setShowCreateDomain((v) => !v);
                    setFeedback(null);
                  }}
                >
                  {showCreateDomain ? "收起表单" : "添加平台共享域名"}
                </Button>
              ) : null}
              {isFlagsModule && isSuperAdmin ? (
                <Button
                  size="sm"
                  variant={showCreateFlag ? "secondary" : "primary"}
                  onClick={() => {
                    setShowCreateFlag((v) => !v);
                    setFeedback(null);
                  }}
                >
                  {showCreateFlag ? "收起新建" : "新建功能开关"}
                </Button>
              ) : null}
            </div>
          </div>
        </div>

        {isDomainsModule && isSuperAdmin && showCreateDomain ? (
          <section className="adm-split-section border-b border-[var(--line)]" aria-label="添加平台共享域名">
            <div className="adm-split-aside">
              <h2 className="adm-split-title">添加平台共享域名</h2>
              <p className="adm-split-desc">
                创建后全体工作空间即可按用途选择该共享域名分发链接或文件，并自动同步至官网服务状态页（/status）与边缘网关缓存。
              </p>
            </div>
            <form className="adm-split-body grid gap-4 sm:grid-cols-2 lg:grid-cols-3" onSubmit={handleCreateDomain} noValidate>
              <Field label="共享域名（FQDN）" required help="小写完整域名，禁止 IP、localhost 或通配符">
                {(props) => (
                  <TextInput
                    {...props}
                    placeholder="例如：go2.example.com"
                    value={newDomainHost}
                    onChange={(e) => setNewDomainHost(e.target.value)}
                  />
                )}
              </Field>
              <Field label="分发用途" required>
                {(props) => (
                  <Select
                    {...props}
                    value={newDomainPurpose}
                    onChange={(e) => setNewDomainPurpose(e.target.value as "short" | "file" | "bio")}
                  >
                    <option value="short">短链域</option>
                    <option value="file">文件域</option>
                    <option value="bio">个人主页域</option>
                  </Select>
                )}
              </Field>
              <Field label="部署区域" required>
                {(props) => (
                  <Select
                    {...props}
                    value={newDomainRegion}
                    onChange={(e) => setNewDomainRegion(e.target.value as "global" | "cn")}
                  >
                    <option value="global">全球区域</option>
                    <option value="cn">中国内地</option>
                  </Select>
                )}
              </Field>
              <Field label="初始状态">
                {(props) => (
                  <Select
                    {...props}
                    value={newDomainState}
                    onChange={(e) => setNewDomainState(e.target.value as "active" | "pending")}
                  >
                    <option value="active">立即启用分发</option>
                    <option value="pending">待验证</option>
                  </Select>
                )}
              </Field>
              <Field label="根路径默认跳转地址" optional help="访问域名根路径 / 时跳转的目标网址">
                {(props) => (
                  <TextInput
                    {...props}
                    type="url"
                    placeholder="https://www.example.com"
                    value={newDomainDefaultUrl}
                    onChange={(e) => setNewDomainDefaultUrl(e.target.value)}
                  />
                )}
              </Field>
              <Field label="404 未命中跳转地址" optional help="访问不存在短码时跳转的目标网址">
                {(props) => (
                  <TextInput
                    {...props}
                    type="url"
                    placeholder="https://www.example.com/404"
                    value={newDomainNotFoundUrl}
                    onChange={(e) => setNewDomainNotFoundUrl(e.target.value)}
                  />
                )}
              </Field>
              <div className="sm:col-span-2 lg:col-span-3">
                <Field label="变更事由（记入审计）" optional>
                  {(props) => (
                    <TextInput
                      {...props}
                      placeholder="例如：新增亚太区公共短链域名"
                      value={newDomainReason}
                      onChange={(e) => setNewDomainReason(e.target.value)}
                    />
                  )}
                </Field>
              </div>
              <div className="flex flex-wrap items-center justify-end gap-2 sm:col-span-2 lg:col-span-3">
                <Button size="sm" variant="secondary" onClick={() => setShowCreateDomain(false)}>
                  取消
                </Button>
                <Button
                  size="sm"
                  type="submit"
                  variant="primary"
                  pending={creatingDomain}
                  loadingLabel="添加中…"
                >
                  确认添加平台共享域名
                </Button>
              </div>
            </form>
          </section>
        ) : null}

        {isFlagsModule && isSuperAdmin && showCreateFlag ? (
          <section className="adm-split-section border-b border-[var(--line)]" aria-label="新建功能开关">
            <div className="adm-split-aside">
              <h2 className="adm-split-title">新建功能开关</h2>
              <p className="adm-split-desc">创建自定义扩展开关或灰度控制键。</p>
            </div>
            <form className="adm-split-body grid gap-3 sm:grid-cols-2" onSubmit={handleCreateFlag} noValidate>
              <Field label="开关键名" required>
                {(props) => (
                  <TextInput
                    {...props}
                    placeholder="例如：feature.custom_domain_beta"
                    value={newFlagKey}
                    onChange={(e) => setNewFlagKey(e.target.value)}
                  />
                )}
              </Field>
              <Field label="变更原因" required>
                {(props) => (
                  <TextInput
                    {...props}
                    placeholder="说明创建用途…"
                    value={newFlagReason}
                    onChange={(e) => setNewFlagReason(e.target.value)}
                  />
                )}
              </Field>
              <div className="flex flex-wrap items-center justify-between gap-3 sm:col-span-2">
                <label className="flex cursor-pointer items-center gap-2 text-sm text-[var(--fg)]">
                  <input
                    type="checkbox"
                    checked={newFlagEnabled}
                    onChange={(e) => setNewFlagEnabled(e.target.checked)}
                    className="h-4 w-4 accent-[var(--brand)]"
                  />
                  <span>创建后立即启用</span>
                </label>
                <div className="flex items-center gap-2">
                  <Button size="sm" variant="secondary" onClick={() => setShowCreateFlag(false)}>
                    取消
                  </Button>
                  <Button size="sm" type="submit" variant="primary" pending={creatingFlag}>
                    确认创建
                  </Button>
                </div>
              </div>
            </form>
          </section>
        ) : null}

        <div className={showDetailColumn ? "grid items-start gap-6 xl:grid-cols-[minmax(0,1.7fr)_minmax(320px,1fr)]" : ""}>
          <section className="adm-ledger self-start">
            <div className="flex items-center justify-between border-b border-[var(--line)] px-4 py-3">
              <h2 className="text-sm font-semibold text-[var(--fg)]">
                记录列表{filteredItems.length > 0 ? `（本页 ${filteredItems.length} 条）` : ""}
              </h2>
              {listQuery.isFetching && !listQuery.isLoading ? (
                <span className="text-xs text-[var(--muted)]">同步中…</span>
              ) : null}
            </div>
            {listQuery.isError ? (
              <div className="p-8">
                <EmptyState
                  kind={listQuery.error instanceof StaffApiError && listQuery.error.status === 403 ? "forbidden" : "error"}
                  title={listQuery.error instanceof StaffApiError && listQuery.error.status === 403 ? "当前员工角色无权访问此模块" : "加载失败"}
                  description={listQuery.error instanceof Error ? listQuery.error.message : "请重试。"}
                />
              </div>
            ) : listQuery.isLoading ? (
              <div className="p-4" role="status" aria-label="正在加载记录列表">
                <span className="sr-only">正在加载…</span>
                <TableSkeleton rows={5} cols={4} />
              </div>
            ) : filteredItems.length === 0 ? (
              <div className="p-8">
                <EmptyState
                  kind={keyword || stateFilter ? "no-match" : "empty"}
                  title={keyword || stateFilter ? "未找到匹配记录" : "当前无记录"}
                  description={
                    keyword
                      ? "请尝试调整搜索关键词或清空筛选条件后重试。"
                      : stateFilter
                        ? "请尝试切换其他状态筛选条件。"
                        : "当前筛选条件下暂无记录，有新记录时将自动展示。"
                  }
                />
              </div>
            ) : (
              <>
                <div className="adm-table-wrap">
                  <table className="lk-table adm-table w-full border-collapse text-sm">
                    <thead>
                      <tr className="text-left text-xs text-[var(--muted)]">
                        <th className="whitespace-nowrap px-3.5 py-2.5 font-semibold">名称 / ID</th>
                        <th className="whitespace-nowrap px-3 py-2.5 font-semibold">
                          {isAuditModule ? "操作来源" : "状态"}
                        </th>
                        <th className="whitespace-nowrap px-3 py-2.5 font-semibold">摘要</th>
                        <th className="whitespace-nowrap px-3.5 py-2.5 font-semibold">更新时间</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--line)]">
                      {filteredItems.map((row) => {
                        const active = selected?.id === row.id;
                        const sm = getStateMeta(row.state, moduleKind);
                        const displayEntries = getDisplayFactsEntries(row, moduleKind).filter(
                          ([k]) => k !== "created_at" && k !== "actor_kind",
                        );
                        const summaryLimit = isDomainsModule ? 3 : 2;
                        const summaryText = displayEntries
                          .slice(0, summaryLimit)
                          .map(([k, v]) => `${formatFactLabel(k)}：${formatFactValue(k, v, row.facts)}`)
                          .join(" · ");
                        const displayLabel = formatRowLabel(row, moduleKind);
                        return (
                          <tr
                            key={row.id}
                            onClick={() => handleSelectRow(row)}
                            aria-selected={active}
                            data-selected={active ? "true" : undefined}
                            className={`cursor-pointer ${active ? "adm-row-selected" : "adm-row-hover"}`}
                          >
                            <td className="min-w-[168px] max-w-[260px] px-3.5 py-3 align-top">
                              <div className="line-clamp-2 break-words font-medium text-[var(--fg)]" title={displayLabel}>
                                {displayLabel}
                              </div>
                              <div className="mt-1 flex items-center gap-1.5">
                                <span className="lk-mono max-w-[120px] truncate text-xs text-[var(--muted)]" title={row.id}>
                                  {row.id}
                                </span>
                                <button
                                  type="button"
                                  className="shrink-0 whitespace-nowrap rounded px-1 py-0.5 text-xs text-[var(--muted)] transition-colors hover:bg-[var(--surface-subtle)] hover:text-[var(--fg)]"
                                  aria-label={`复制 ID ${row.id}`}
                                  onClick={(ev) => {
                                    ev.stopPropagation();
                                    handleCopyId(row.id);
                                  }}
                                >
                                  {copiedId === row.id ? "已复制" : "复制"}
                                </button>
                              </div>
                            </td>
                            <td className="whitespace-nowrap px-3 py-3 align-top">
                              <StatusBadge tone={sm.tone} label={sm.label} dot={!isAuditModule} />
                            </td>
                            <td className="min-w-[160px] max-w-[300px] px-3 py-3 align-top text-xs leading-relaxed text-[var(--muted)]">
                              <div className="line-clamp-2 break-words" title={summaryText}>
                                {summaryText || "—"}
                              </div>
                            </td>
                            <td className="lk-tabular whitespace-nowrap px-3.5 py-3 align-top text-xs text-[var(--muted)]">
                              {formatTime(row.updated_at)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {cursorStack.length > 0 || nextCursor ? (
                  <div className="flex items-center justify-end gap-2 border-t border-[var(--line)] px-4 py-3">
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={cursorStack.length === 0}
                      onClick={() => {
                        const prev = cursorStack[cursorStack.length - 1];
                        setCursorStack((s) => s.slice(0, -1));
                        setCursor(prev || undefined);
                      }}
                    >
                      上一页
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={!nextCursor}
                      onClick={() => {
                        if (!nextCursor) return;
                        setCursorStack((s) => [...s, cursor ?? ""]);
                        setCursor(nextCursor);
                      }}
                    >
                      下一页
                    </Button>
                  </div>
                ) : null}
              </>
            )}
          </section>

          {showDetailColumn ? (
            <aside className="adm-detail-pane adm-detail-sticky self-start">
              <div className="flex items-center justify-between gap-2 border-b border-[var(--line)] pb-3">
                <h2 className="truncate text-sm font-semibold text-[var(--fg)]">
                  {selected
                    ? `${isAuditModule ? "审计记录详情" : "详情与操作"}：${formatRowLabel(selected, moduleKind)}`
                    : isAuditModule
                      ? "审计记录详情"
                      : "详情与受控处置"}
                </h2>
                {detailLoading ? (
                  <span className="shrink-0 whitespace-nowrap text-xs text-[var(--muted)]">同步详情…</span>
                ) : null}
              </div>

              {!selected ? (
                <p className="py-4 text-xs leading-relaxed text-[var(--muted)]">
                  {isAuditModule
                    ? "点击左侧任意审计记录查看操作明细。"
                    : "点击左侧任意记录行可查看脱敏详情并执行受控操作，所有操作均记录至安全审计。"}
                </p>
              ) : (
                <div className="space-y-5">
                  <dl className="adm-kv-list text-xs">
                    {!isAuditModule ? (
                      <div className="adm-kv-row text-xs">
                        <dt className="shrink-0 text-[var(--muted)]">当前状态</dt>
                        <dd className="text-right font-medium text-[var(--fg)]">
                          {getStateMeta(selected.state, moduleKind).label}
                        </dd>
                      </div>
                    ) : null}
                    {getDisplayFactsEntries(selected, moduleKind).map(([k, v]) => (
                      <div key={k} className="adm-kv-row text-xs">
                        <dt className="shrink-0 text-[var(--muted)]">{formatFactLabel(k)}</dt>
                        <dd className="break-all text-right font-medium text-[var(--fg)]">
                          {formatFactValue(k, v, selected.facts)}
                        </dd>
                      </div>
                    ))}
                  </dl>

                  {isAuditModule && selected.rawEvent ? (
                    <details className="border-b border-[var(--line)] pb-3 text-xs text-[var(--muted)]">
                      <summary className="cursor-pointer select-none font-medium text-[var(--fg)]">
                        查看原始事件编码（排查参考）
                      </summary>
                      <div className="lk-mono mt-2 break-all text-[11px] text-[var(--muted)]">
                        {selected.rawEvent}
                      </div>
                    </details>
                  ) : null}

                  {isPrivacyModule && (selected.facts?.kind ?? selected.label ?? "").toLowerCase() === "export" ? (
                    <div>
                      <MetaNote badge="个人数据导出受隐私隔离保护">
                        导出任务由系统异步生成并加密存储，后台仅查看进度，不支持手工标记完成或下载导出包。
                      </MetaNote>
                    </div>
                  ) : visibleActions.length > 0 || (extraRefundMode && canWriteAction) ? (
                    <form className="space-y-3" onSubmit={handleSubmit} noValidate>
                      {extraRefundMode && canWriteAction ? (
                        <div className="space-y-2.5">
                          <div className="border-l-2 border-[var(--line-strong)] pl-3 py-0.5 text-xs leading-relaxed text-[var(--muted)]">
                            币种：<strong className="text-[var(--fg)]">{invoiceCurrency}</strong>
                            {" · "}实付：<strong className="lk-tabular text-[var(--fg)]">{formatMinorMoney(invoiceAmountMinor, invoiceCurrency)}</strong>
                            {" · "}剩余可退：<strong className="lk-tabular text-[var(--fg)]">{formatMinorMoney(invoiceRemainingMinor, invoiceCurrency)}</strong>（{invoiceRemainingMinor} 最小单位）
                          </div>
                          <Field
                            label={`退款金额（${invoiceCurrency} 最小单位，如分/美分）`}
                            help="本次弹窗已固定幂等请求号，重复提交不会产生重复退款"
                            required
                          >
                            {(props) => (
                              <TextInput
                                {...props}
                                type="number"
                                min="1"
                                max={invoiceRemainingMinor > 0 ? invoiceRemainingMinor : undefined}
                                step="1"
                                value={refundAmount}
                                onChange={(e) => setRefundAmount(e.target.value)}
                              />
                            )}
                          </Field>
                        </div>
                      ) : (
                        <Field label="执行动作" required>
                          {(props) => (
                            <Select {...props} value={action} onChange={(e) => setAction(e.target.value)}>
                              {visibleActions.map((opt) => (
                                <option key={opt.value} value={opt.value}>{opt.label}</option>
                              ))}
                            </Select>
                          )}
                        </Field>
                      )}

                      {!extraRefundMode && isUsersModule && action === "update" ? (
                        <Field label="新显示名称（1–80 字）" required>
                          {(props) => (
                            <TextInput
                              {...props}
                              maxLength={80}
                              value={editDisplayName}
                              onChange={(e) => setEditDisplayName(e.target.value)}
                              placeholder="输入新的用户显示名称"
                            />
                          )}
                        </Field>
                      ) : null}

                      {!extraRefundMode && isWorkspacesModule && action === "update" ? (
                        <Field label="新工作空间名称（1–100 字）" required>
                          {(props) => (
                            <TextInput
                              {...props}
                              maxLength={100}
                              value={editWorkspaceName}
                              onChange={(e) => setEditWorkspaceName(e.target.value)}
                              placeholder="输入新的空间名称"
                            />
                          )}
                        </Field>
                      ) : null}

                      {!extraRefundMode && isWorkspacesModule && action === "set_slug" ? (
                        <Field
                          label="新空间后缀（Slug）"
                          help="小写字母/数字/连字符，全局唯一（3–50 位，不可首尾为连字符）"
                          required
                        >
                          {(props) => (
                            <TextInput
                              {...props}
                              maxLength={50}
                              className="font-mono"
                              value={editWorkspaceSlug}
                              onChange={(e) => setEditWorkspaceSlug(e.target.value.toLowerCase())}
                              placeholder="例如：acme-team"
                            />
                          )}
                        </Field>
                      ) : null}

                      {!extraRefundMode && isWorkspacesModule && action === "set_plan" ? (
                        <Field label="目标套餐档位" required>
                          {(props) => (
                            <Select {...props} value={planTier} onChange={(e) => setPlanTier(e.target.value)}>
                              <option value="free">免费版</option>
                              <option value="lite">轻量版</option>
                              <option value="pro">专业版</option>
                              <option value="business">商业版</option>
                              <option value="enterprise">企业定制版</option>
                            </Select>
                          )}
                        </Field>
                      ) : null}

                      <Field label="操作事由（必填，记入审计）" required>
                        {(props) => (
                          <TextArea
                            {...props}
                            rows={2}
                            value={reason}
                            onChange={(e) => setReason(e.target.value)}
                            placeholder="说明操作原因…"
                          />
                        )}
                      </Field>

                      {!extraRefundMode && isFlagsModule && !isSuperAdmin ? (
                        <Field label="期望版本（防止并发覆盖）">
                          {(props) => (
                            <TextInput
                              {...props}
                              type="number"
                              value={expectedVersion}
                              onChange={(e) => setExpectedVersion(e.target.value)}
                            />
                          )}
                        </Field>
                      ) : null}

                      {supportsReviewOf && !isSuperAdmin ? (
                        <Field label="原决策 ID（双人复核时填写）">
                          {(props) => (
                            <TextInput
                              {...props}
                              placeholder="可选 UUID"
                              value={reviewOf}
                              onChange={(e) => setReviewOf(e.target.value)}
                            />
                          )}
                        </Field>
                      ) : null}

                      <Button
                        type="submit"
                        variant={extraRefundMode || activeActionOption?.tone === "danger" ? "danger" : "primary"}
                        fullWidth
                        pending={busy}
                      >
                        {extraRefundMode
                          ? "执行原路退款"
                          : action === "delete"
                            ? "确认删除（二次校验）"
                            : "提交受控操作"}
                      </Button>

                      {isFlagsModule && isSuperAdmin ? (
                        <Button
                          type="button"
                          variant="danger"
                          fullWidth
                          disabled={busy}
                          onClick={() => setConfirmFlagDeleteOpen(true)}
                        >
                          删除此功能开关
                        </Button>
                      ) : null}
                    </form>
                  ) : (
                    <p className="text-xs text-[var(--muted)]">
                      {actions.length > 0 && !canWriteAction
                        ? "当前角色仅拥有只读查看权限，处置操作需对应授权岗位或超级管理员。"
                        : "本模块当前为只读视图。"}
                    </p>
                  )}
                </div>
              )}
            </aside>
          ) : null}
        </div>
      </div>

      <ConfirmDialog
        open={confirmRefundOpen}
        onOpenChange={(open) => {
          if (!open && !busy) setConfirmRefundOpen(false);
        }}
        title="确认执行原路退款"
        targetName={selected ? `${selected.label}（${formatMinorMoney(Number(refundAmount) || 0, invoiceCurrency)}）` : undefined}
        description="即将向支付渠道发起真实原路退款并扣减可退余额，资金退回后不可撤销；本次操作已绑定幂等请求号并全量记入财务审计。"
        reversible={false}
        confirmLabel="确认发起退款"
        tone="danger"
        pending={busy}
        onConfirm={() => void executeSubmit()}
      />

      <ConfirmDialog
        open={confirmDeleteOpen}
        onOpenChange={(open) => {
          if (!open && !busy) setConfirmDeleteOpen(false);
        }}
        title="确认执行删除 / 注销操作"
        targetName={selected?.label}
        description="将对该对象执行不可逆的高危处置，并立即吊销或失效相关会话与边缘分发；操作全量记入安全审计。"
        reversible={false}
        confirmLabel="确认执行"
        tone="danger"
        pending={busy}
        onConfirm={() => void executeSubmit()}
      />

      <ConfirmDialog
        open={confirmFlagDeleteOpen}
        onOpenChange={(open) => {
          if (!open && !busy) setConfirmFlagDeleteOpen(false);
        }}
        title="确认删除功能开关"
        targetName={selected?.key ?? selected?.label}
        description="将删除该功能开关，操作不可恢复并记入安全审计。"
        reversible={false}
        confirmLabel="确认删除"
        tone="danger"
        pending={busy}
        onConfirm={() => void handleDeleteFlag()}
      />
    </AdminShell>
  );
}
