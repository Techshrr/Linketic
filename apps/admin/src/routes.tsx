import { useState } from "react";
import {
  Link,
  Outlet,
  createRootRoute,
  createRoute,
  createRouter,
  useNavigate,
} from "@tanstack/react-router";
import {
  Alert,
  BrandMark,
  Button,
  EmptyState,
  Field,
  Select,
  StatusBadge,
  ThemeToggle,
} from "@linketic/ui";
import { AdminShell, IsolationBanner } from "./components/AdminShell";
import { useStaffAuth, type StaffRole } from "./lib/staffAuth";
import { ReportDetailPage, ReportsQueuePage } from "./pages/ReportsPages";
import { StaffModulePage } from "./pages/StaffModulePage";

function WorkbenchPage() {
  const { staff, role } = useStaffAuth();
  const shortcuts: Array<{ label: string; desc: string; to: "/users" | "/reports" | "/appeals" | "/domains" | "/invoices" | "/mail" | "/jobs" | "/flags" | "/privacy" | "/staff" | "/audit"; role: string }> = [
    { label: "账号与空间", desc: "support 检索 · security 冻结解冻", to: "/users", role: "support / security" },
    { label: "举报队列", desc: "审核处置与双人复核", to: "/reports", role: "review / security" },
    { label: "申诉复审", desc: "禁原处置人自审", to: "/appeals", role: "review / security" },
    { label: "域名与证书", desc: "重查与暂停风险域名", to: "/domains", role: "ops" },
    { label: "发票与退款", desc: "仅 finance 原路退款", to: "/invoices", role: "finance" },
    { label: "邮件投递", desc: "不暴露令牌明文", to: "/mail", role: "support" },
    { label: "任务与开关", desc: "幂等重试与乐观锁切换", to: "/flags", role: "ops" },
    { label: "员工与审计", desc: "禁自提权与自禁用", to: "/audit", role: "security" },
  ];

  return (
    <AdminShell title="运营工作台" subtitle="Linketic 独立管理面 · 14 个受控模块">
      <div className="space-y-6">
        <Alert tone="warn" title="隔离边界说明">
          本应用仅代理 <code>/api/v1/staff</code> 与 <code>/staff/auth</code> →{" "}
          <code>http://127.0.0.1:18082</code>，其余 <code>/api/*</code> 一律返回 404；严格拒绝客户会话 Cookie。
        </Alert>

        <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {shortcuts.map((s) => (
            <Link
              key={s.to}
              to={s.to}
              className="adm-panel adm-shortcut flex flex-col gap-1.5 p-4 text-[var(--fg)] no-underline transition-colors"
            >
              <span className="font-semibold">{s.label}</span>
              <span className="text-xs text-[var(--muted)]">{s.desc}</span>
              <span className="lk-mono text-xs text-[var(--brand)]">{s.role}</span>
            </Link>
          ))}
        </section>

        {!staff ? (
          <section className="adm-panel p-8">
            <EmptyState
              kind="forbidden"
              title="请先完成授权员工身份认证"
              description="本地开发可使用测试员工角色模拟登录（仅限开发环境，生产禁用）。"
              action={
                <Link to="/login" className="lk-btn lk-btn-primary lk-btn-md no-underline">
                  前往员工登录
                </Link>
              }
            />
          </section>
        ) : (
          <Alert tone="ok">
            当前已登录身份：<strong>{staff.label || role}</strong>（角色：<code>{role}</code>）。
          </Alert>
        )}
      </div>
    </AdminShell>
  );
}

function StaffLoginPage() {
  const { devLogin } = useStaffAuth();
  const navigate = useNavigate();
  const [selectedRole, setSelectedRole] = useState<StaffRole>("review");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleDevLogin = async () => {
    setPending(true);
    setError(null);
    try {
      await devLogin(selectedRole);
      const nextMap: Record<StaffRole, "/" | "/reports" | "/invoices" | "/domains" | "/users" | "/audit"> = {
        review: "/reports",
        finance: "/invoices",
        ops: "/domains",
        support: "/users",
        security: "/audit",
      };
      await navigate({ to: nextMap[selectedRole] });
    } catch (err) {
      setError(err instanceof Error ? err.message : "模拟登录失败。");
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="flex min-h-screen flex-col bg-[var(--bg)] text-[var(--fg)]">
      <IsolationBanner />
      <header className="flex h-[var(--topbar-height)] items-center justify-between border-b border-[var(--line)] bg-[var(--surface)] px-4 sm:px-6">
        <BrandMark href="/" suffix="平台运营后台" />
        <div className="flex items-center gap-2">
          <ThemeToggle />
          <Link to="/" className="lk-btn lk-btn-ghost lk-btn-sm no-underline">
            返回工作台
          </Link>
        </div>
      </header>

      <main className="flex flex-1 items-center justify-center p-4 sm:p-8">
        <div className="w-full max-w-md space-y-4">
          <Alert tone="warn" title="本地模拟登录提示">
            仅在开发或测试环境下调用 <code>POST /staff/auth/dev-login</code>，生产环境将完全禁用此入口并强制启用员工 SSO 与两步验证。
          </Alert>

          <section className="adm-panel w-full space-y-5 p-6 sm:p-8">
            <header className="space-y-1.5">
              <StatusBadge tone="warn" icon="danger" label="仅限开发环境测试使用" />
              <h1 className="pt-1 text-2xl font-semibold text-[var(--fg)]">员工身份登录</h1>
              <p className="text-sm text-[var(--muted)]">
                生产环境仅支持员工专用 OIDC SSO + 强制 MFA；普通客户账号将被服务端拒绝。
              </p>
            </header>

            {error ? (
              <p role="alert" className="rounded-[var(--radius-control)] border border-[color-mix(in_srgb,var(--danger)_35%,transparent)] bg-[var(--danger-soft)] px-3 py-2 text-sm text-[var(--danger)]">
                {error}
              </p>
            ) : null}

            <Field label="选择测试员工角色">
              {(props) => (
                <Select
                  {...props}
                  value={selectedRole}
                  onChange={(e) => setSelectedRole(e.target.value as StaffRole)}
                >
                  <option value="review">审核岗（review · 举报与申诉）</option>
                  <option value="support">客服岗（support · 账号与邮件）</option>
                  <option value="finance">财务岗（finance · 发票与退款）</option>
                  <option value="ops">运维岗（ops · 域名、任务与开关）</option>
                  <option value="security">安全岗（security · 员工、隐私与审计）</option>
                </Select>
              )}
            </Field>

            <Button
              variant="primary"
              fullWidth
              pending={pending}
              loadingLabel="登录中…"
              onClick={() => void handleDevLogin()}
            >
              本地开发员工模拟登录（{selectedRole}）
            </Button>
          </section>
        </div>
      </main>
    </div>
  );
}

function NotFoundPage() {
  return (
    <AdminShell title="页面不存在" subtitle="HTTP 404">
      <div className="adm-panel p-8 sm:p-12">
        <EmptyState
          kind="no-match"
          title="未找到请求的后台页面"
          action={
            <Link to="/" className="lk-btn lk-btn-primary lk-btn-md no-underline">
              返回运营工作台
            </Link>
          }
        />
      </div>
    </AdminShell>
  );
}

const rootRoute = createRootRoute({
  component: () => <Outlet />,
  notFoundComponent: NotFoundPage,
});

const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: "/", component: WorkbenchPage });
const loginRoute = createRoute({ getParentRoute: () => rootRoute, path: "/login", component: StaffLoginPage });
const reportsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/reports", component: ReportsQueuePage });
const reportDetailRoute = createRoute({ getParentRoute: () => rootRoute, path: "/reports/$id", component: ReportDetailPage });

const usersRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/users",
  component: () => (
    <StaffModulePage
      title="账号管理"
      subtitle="掩码邮箱与状态查看"
      endpoint="/api/v1/staff/users"
      requiredRoles={["support", "security"]}
      actions={[
        { value: "freeze", label: "冻结账号（security）", tone: "danger" },
        { value: "restore", label: "解冻恢复（security）" },
      ]}
      notice="客服岗位（support）默认仅只读；冻结/解冻账号由安全岗位（security）执行。"
    />
  ),
});

const workspacesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/workspaces",
  component: () => (
    <StaffModulePage
      title="工作空间管理"
      subtitle="空间状态与配额摘要"
      endpoint="/api/v1/staff/workspaces"
      requiredRoles={["support", "security"]}
      actions={[
        { value: "suspend", label: "暂停空间（security）", tone: "danger" },
        { value: "release", label: "解除限制（security）" },
      ]}
    />
  ),
});

const resourcesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/resources",
  component: () => (
    <StaffModulePage
      title="资源审核管理"
      subtitle="全局资源风控摘要"
      endpoint="/api/v1/staff/resources"
      requiredRoles={["review", "security"]}
      actions={[
        { value: "suspend", label: "限制/暂停分发（suspend）", tone: "danger" },
        { value: "restore", label: "恢复分发（保留原暂停态）" },
      ]}
    />
  ),
});

const appealsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/appeals",
  component: () => (
    <StaffModulePage
      title="申诉复审"
      subtitle="须由非原处置员工复核"
      endpoint="/api/v1/staff/appeals"
      actionSuffix="/decisions"
      supportsDetail={false}
      requiredRoles={["review", "security"]}
      actions={[
        { value: "approve", label: "批准申诉" },
        { value: "reject", label: "驳回申诉", tone: "danger" },
        { value: "request_info", label: "要求补充材料" },
      ]}
      notice="服务端强制禁止原处置员工自审，须由另一位有权员工完成复核。"
    />
  ),
});

const domainsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/domains",
  component: () => (
    <StaffModulePage
      title="域名与证书"
      subtitle="主机验证状态与异常处置"
      endpoint="/api/v1/staff/domains"
      requiredRoles={["ops", "security"]}
      actions={[
        { value: "retry", label: "重新触发核验（retry）" },
        { value: "suspend", label: "暂停域名（suspend）", tone: "danger" },
        { value: "release", label: "恢复域名（release）" },
      ]}
    />
  ),
});

const invoicesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/invoices",
  component: () => (
    <StaffModulePage
      title="发票与退款"
      subtitle="订单对账与受控原路退款"
      endpoint="/api/v1/staff/invoices"
      requiredRoles={["finance"]}
      actions={[]}
      extraRefundMode={true}
      notice="仅财务岗位（finance）可执行退款；累计已退不得超过实付金额，不可手改已支付记录。"
    />
  ),
});

const mailRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/mail",
  component: () => (
    <StaffModulePage
      title="邮件投递与抑制"
      subtitle="退信/投诉状态查看（绝不展示明文令牌）"
      endpoint="/api/v1/staff/mail"
      requiredRoles={["support", "security"]}
      actions={[
        { value: "send_verification", label: "重建验证流程" },
        { value: "send_reset", label: "重建重置流程" },
      ]}
      notice="严格隐私保护：任何岗位均不可查看验证链接或密码重置令牌明文。"
    />
  ),
});

const jobsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/jobs",
  component: () => (
    <StaffModulePage
      title="异步任务队列"
      subtitle="失败任务幂等重试与取消"
      endpoint="/api/v1/staff/jobs"
      requiredRoles={["ops"]}
      actions={[
        { value: "retry", label: "幂等重试（retry）" },
        { value: "cancel", label: "取消任务（cancel）", tone: "danger" },
      ]}
    />
  ),
});

const flagsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/flags",
  component: () => (
    <StaffModulePage
      title="功能开关"
      subtitle="受控开关状态与并发版本保护"
      endpoint="/api/v1/staff/flags"
      requiredRoles={["ops"]}
      actions={[
        { value: "enable", label: "启用开关" },
        { value: "disable", label: "关闭开关", tone: "danger" },
      ]}
      notice="生产环境功能开关变更须另获授权；服务端采用乐观锁防止并发覆盖。"
    />
  ),
});

const privacyRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/privacy",
  component: () => (
    <StaffModulePage
      title="隐私权利请求"
      subtitle="导出/更正/注销审核办结"
      endpoint="/api/v1/staff/privacy"
      requiredRoles={["security"]}
      actions={[{ value: "complete", label: "标记已办结（complete）" }]}
    />
  ),
});

const staffRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/staff",
  component: () => (
    <StaffModulePage
      title="员工管理"
      subtitle="账号启停与角色核查（禁自提权）"
      endpoint="/api/v1/staff/staff"
      requiredRoles={["security"]}
      actions={[
        { value: "disable", label: "禁用员工（disable）", tone: "danger" },
        { value: "enable", label: "启用员工（enable）" },
      ]}
      notice="服务端强制禁止员工自行提权或禁用自身账号。"
    />
  ),
});

const auditRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/audit",
  component: () => (
    <StaffModulePage
      title="平台安全审计"
      subtitle="只读不可篡改操作流水"
      endpoint="/api/v1/staff/audit"
      supportsDetail={false}
      requiredRoles={["security"]}
      actions={[]}
    />
  ),
});

const routeTree = rootRoute.addChildren([
  indexRoute,
  loginRoute,
  reportsRoute,
  reportDetailRoute,
  usersRoute,
  workspacesRoute,
  resourcesRoute,
  appealsRoute,
  domainsRoute,
  invoicesRoute,
  mailRoute,
  jobsRoute,
  flagsRoute,
  privacyRoute,
  staffRoute,
  auditRoute,
]);

export const router = createRouter({
  routeTree,
  defaultPreload: "intent",
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
