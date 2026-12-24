import {
  Link,
  Outlet,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import {
  Alert,
  BrandMark,
  Button,
  EmptyState,
  StatusBadge,
  ThemeToggle,
} from "@linketic/ui";
import { AdminShell, IsolationBanner } from "./components/AdminShell";

function WorkbenchPage() {
  return (
    <AdminShell
      title="运营工作台"
      subtitle="Linketic 独立管理面（M0 安全骨架）"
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
              <StatusBadge tone="brand" label="默认关闭直执" reason="需第二位有权员工通过" />
            </div>
            <p className="mt-2 text-xs text-[var(--muted)]">
              默认禁用员工模拟登录客户、批量导出原文与明文密钥查看
            </p>
          </div>
        </div>

        <section className="adm-panel p-6 sm:p-8">
          <EmptyState
            kind="forbidden"
            title="请先完成授权员工身份认证"
            description="当前为 M0 骨架阶段，各岗位队列（举报审核、申诉、域名、财务、隐私与审计）将在 M3 / M7 接入独立员工 API 后开放。"
            action={
              <Link to="/login" className="lk-btn lk-btn-primary lk-btn-md no-underline">
                前往员工登录占位页
              </Link>
            }
          />
        </section>
      </div>
    </AdminShell>
  );
}

function StaffLoginPage() {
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
            <StatusBadge tone="warn" icon="danger" label="仅限授权员工" />
            <h1 className="pt-1 text-2xl font-semibold text-[var(--fg)]">员工身份登录</h1>
            <p className="text-sm text-[var(--muted)]">
              生产环境仅支持员工专用 OIDC SSO + 强制 MFA；普通客户账号将被服务端拒绝。
            </p>
          </header>

          <Alert tone="info" title="开发环境说明（M0 占位）">
            本地开发与测试将通过 <code>/staff/auth</code> 使用隔离员工模拟身份（
            <code>support</code> / <code>review</code> / <code>finance</code> / <code>ops</code> /{" "}
            <code>security</code>），禁止在生产环境启用任何回退。本页不包含硬编码管理员密码。
          </Alert>

          <div className="space-y-2.5">
            <Button variant="primary" fullWidth disabled>
              通过企业 SSO 登录（待接入）
            </Button>
            <Button variant="secondary" fullWidth disabled>
              本地开发员工模拟登录（M1/M3 接入）
            </Button>
          </div>

          <p className="text-center text-xs text-[var(--muted)]">
            严禁使用客户控制台 Cookie 登录本系统。如需返回用户产品，请直接访问用户控制台独立域名。
          </p>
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

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: WorkbenchPage,
});

const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/login",
  component: StaffLoginPage,
});

const routeTree = rootRoute.addChildren([indexRoute, loginRoute]);

export const router = createRouter({
  routeTree,
  defaultPreload: "intent",
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
