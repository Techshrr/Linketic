import type { ReactNode } from "react";
import { Link, useRouterState } from "@tanstack/react-router";
import { Icon, type IconName } from "@linketic/ui";
import { AdminShell } from "./AdminShell";

export type SettingsPath =
  | "/settings/general"
  | "/settings/seo"
  | "/settings/legal"
  | "/settings/storage"
  | "/settings/domains"
  | "/settings/mail"
  | "/settings/mail-templates"
  | "/settings/plans"
  | "/settings/payments"
  | "/settings/security"
  | "/settings/captcha"
  | "/settings/operations"
  | "/settings/upgrade";

export interface SettingsNavItem {
  label: string;
  to: SettingsPath;
  icon: IconName;
  matchPrefixes?: string[];
}

export interface SettingsNavGroup {
  id: "site" | "engine" | "commerce";
  label: string;
  items: SettingsNavItem[];
}

export const SETTINGS_GROUPS: SettingsNavGroup[] = [
  {
    id: "site",
    label: "站点与增长",
    items: [
      { label: "基础与品牌", to: "/settings/general", icon: "settings" },
      { label: "SEO 与推广", to: "/settings/seo", icon: "stats" },
      { label: "法律与合规", to: "/settings/legal", icon: "file" },
    ],
  },
  {
    id: "engine",
    label: "核心分发引擎",
    items: [
      { label: "存储与分发", to: "/settings/storage", icon: "file" },
      { label: "域名与证书", to: "/settings/domains", icon: "domain" },
      { label: "邮件服务", to: "/settings/mail", icon: "notification" },
      { label: "邮件模板", to: "/settings/mail-templates", icon: "text" },
    ],
  },
  {
    id: "commerce",
    label: "商业、风控与系统",
    items: [
      { label: "套餐与定价", to: "/settings/plans", icon: "billing" },
      { label: "支付渠道", to: "/settings/payments", icon: "key" },
      { label: "安全与风控", to: "/settings/security", icon: "warning" },
      {
        label: "安全校验",
        to: "/settings/captcha",
        icon: "security",
        matchPrefixes: ["/settings/captcha", "/security-captcha"],
      },
      { label: "工单与数据", to: "/settings/operations", icon: "report" },
      { label: "系统升级", to: "/settings/upgrade", icon: "history" },
    ],
  },
];

export function isSettingsItemActive(pathname: string, item: SettingsNavItem): boolean {
  const prefixes = item.matchPrefixes ?? [item.to];
  return prefixes.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

export function SettingsSubNav() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });

  return (
    <nav className="adm-settings-nav" aria-label="系统设置中心导航">
      <div className="adm-settings-nav-scroll">
        {SETTINGS_GROUPS.map((group, groupIndex) => (
          <div key={group.id} className="adm-settings-nav-group">
            {groupIndex > 0 ? <span className="adm-settings-nav-sep" aria-hidden="true" /> : null}
            <span className="adm-settings-nav-label">{group.label}</span>
            <div className="flex items-center gap-1">
              {group.items.map((item) => {
                const active = isSettingsItemActive(pathname, item);
                return (
                  <Link
                    key={item.to}
                    to={item.to}
                    className="adm-settings-tab"
                    data-active={active ? "true" : undefined}
                    aria-current={active ? "page" : undefined}
                  >
                    <Icon name={item.icon} size="inline" />
                    <span>{item.label}</span>
                  </Link>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </nav>
  );
}

export function SettingsLayout({
  title,
  subtitle,
  children,
}: {
  title: string;
  subtitle?: string;
  children: ReactNode;
}) {
  return (
    <AdminShell title={title} subtitle={subtitle}>
      <div className="space-y-5">
        <SettingsSubNav />
        {children}
      </div>
    </AdminShell>
  );
}
