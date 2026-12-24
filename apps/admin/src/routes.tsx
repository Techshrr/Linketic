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

function WorkbenchPage() {
  const { staff, role } = useStaffAuth();

  return (
    <AdminShell
      title="运营工作台"
      subtitle="Linketic 独立管理面（M3 举报处置已接入）"
    >
      <div className="space-y-6">
        <Alert tone="warn" title="隔离边界说明">
          本应用仅代理员工专用接口（<code>/api/v1/staff</code> 与 <code>/staff/auth</code> →{" "}
          <code>http://127.0.0.1:18082</code>），其他 <code>/api/*</code> 路径在开发与预览代理层均直接返回{" "}
          <code>404</code>。所有管理操作须在后端完成员工身份校验、强制 MFA 与审计记录。
        </Alert>

        <div className="grid gap-4 md:grid-cols-3">
          <div className="adm-panel p-5">
            <p className="text-xs font-medium text-[var(--muted)]">会话策略</p>
            <p className="lk-mono mt-1.5 text-sm font-semibold text-[var(--fg)]">
              __Host-lk-staff
            </p>
            <p className="mt-1 text-xs text-[var(--muted)]">
              闲置 15 分钟 / 绝对 8 小时 / 敏感操作 5 分钟内再验证
            </p>
          </div>

          <div className="adm-panel p-5">
            <p className="text-xs font-medium text-[var(--muted)]">入口隔离</p>
            <div className="mt-2">
              <StatusBadge tone="ok" label="仅限员工端口" reason="127.0.0.1:18082" />
            </div>
            <p className="mt-2 text-xs text-[var(--muted)]">
              不接收普通客户会话 Cookie，不挂载客户管理 API
            </p>
          </div>

          <div className="adm-panel p-5">
            <p className="text-xs font-medium text-[var(--muted)]">高危动作复核</p>
            <div className="mt-2">
              <StatusBadge tone="brand" label="双人复核约束" reason="reviewed_by ≠ agent_id" />
            </div>
            <p className="mt-2 text-xs text-[var(--muted)]">
              误封恢复仅移除本次平台封禁限制，保留原暂停、过期与访问密码
            </p>
          </div>
        </div>

        <section className="adm-panel p-6 sm:p-8">
          {staff ? (
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="space-y-1">
                <h2 className="text-lg font-semibold text-[var(--fg)]">
                  已登录员工身份：{staff.display_name || staff.email || role}
                </h2>
                <p className="text-sm text-[var(--muted)]">
                  当前角色：<code>{role}</code>。可点击右侧进入举报审核与处置队列。
                </p>
              </div>
              <Link to="/reports" className="lk-btn lk-btn-primary lk-btn-md no-underline">
                进入资源与举报队列
              </Link>
            </div>
          ) : (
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
          )}
        </section>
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
      await navigate({ to: selectedRole === "review" ? "/reports" : "/" });
    } catch (err) {
      setError(err instanceof Error ? err.message : "模拟登录失败，请确认 core-api 已在 development 模式启动。");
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
        <section className="adm-panel w-full max-w-md space-y-5 p-6 sm:p-8">
          <header className="space-y-1.5">
            <StatusBadge tone="warn" icon="danger" label="仅限开发环境测试使用" />
            <h1 className="pt-1 text-2xl font-semibold text-[var(--fg)]">员工身份登录</h1>
            <p className="text-sm text-[var(--muted)]">
              生产环境仅支持员工专用 OIDC SSO + 强制 MFA；普通客户账号将被服务端拒绝。
            </p>
          </header>

          {error ? <Alert tone="danger">{error}</Alert> : null}

          <Alert tone="warn" title="本地模拟登录警告">
            下方模拟入口仅调用 <code>POST /staff/auth/dev-login</code>（生产构建与后端 <code>APP_ENV=production</code> 均严禁启用）。不包含任何硬编码管理员密码。
          </Alert>

          <Field label="选择测试员工角色">
            {(props) => (
              <Select
                {...props}
                value={selectedRole}
                onChange={(e) => setSelectedRole(e.target.value as StaffRole)}
              >
                <option value="review">review（审核与举报处置）</option>
                <option value="support">support（客服与账号检索）</option>
                <option value="finance">finance（财务与退款）</option>
                <option value="ops">ops（域名与任务运维）</option>
                <option value="security">security（安全、员工与审计）</option>
              </Select>
            )}
          </Field>

          <div className="space-y-2.5">
            <Button
              variant="primary"
              fullWidth
              pending={pending}
              loadingLabel="登录中…"
              onClick={() => void handleDevLogin()}
            >
              本地开发员工模拟登录（{selectedRole}）
            </Button>
            <Button variant="secondary" fullWidth disabled>
              通过企业 OIDC SSO 登录（生产接入）
            </Button>
          </div>
        </section>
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
          description="请确认访问路径正确，或返回平台运营工作台。"
          action={
            <Link to="/" className="lk-btn lk-btn-primary lk-btn-md no-underline">
              返回运营工作台
            </Link>
          }
          secondaryAction={
            <Link to="/login" className="lk-btn lk-btn-secondary lk-btn-md no-underline">
              员工登录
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

const routeTree = rootRoute.addChildren([
  indexRoute,
  loginRoute,
  reportsRoute,
  reportDetailRoute,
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
