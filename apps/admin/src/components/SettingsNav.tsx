import { useEffect, useRef, type ReactNode } from "react";
import { Link, useRouterState } from "@tanstack/react-router";
import { Icon, type IconName } from "@linketic/ui";
import { useStaffAuth, type StaffRole } from "../lib/staffAuth";
import { canAccessRoles } from "../lib/staffRbac";
import { AdminShell } from "./AdminShell";

export type SettingsPath =
  | "/settings/general"
  | "/settings/appearance"
  | "/settings/seo"
  | "/settings/legal"
  | "/settings/navigation"
  | "/settings/promos"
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
  allowedRoles: readonly StaffRole[];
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
    label: "站点与合规",
    items: [
      { label: "基础与品牌", to: "/settings/general", icon: "settings", allowedRoles: ["security"] },
      { label: "站点外观", to: "/settings/appearance", icon: "sun", allowedRoles: ["ops", "security"] },
      { label: "SEO 与 GEO", to: "/settings/seo", icon: "stats", allowedRoles: ["ops", "security"] },
      { label: "法律与合规", to: "/settings/legal", icon: "file", allowedRoles: ["security"] },
      { label: "导航与页脚", to: "/settings/navigation", icon: "layers", allowedRoles: ["ops", "security"] },
      { label: "营销活动", to: "/settings/promos", icon: "sparkles", allowedRoles: ["finance", "ops"] },
    ],
  },
  {
    id: "engine",
    label: "分发与邮件",
    items: [
      { label: "存储与分发", to: "/settings/storage", icon: "file", allowedRoles: ["ops"] },
      { label: "域名与证书", to: "/settings/domains", icon: "domain", allowedRoles: ["ops"] },
      { label: "邮件服务", to: "/settings/mail", icon: "notification", allowedRoles: ["ops"] },
      { label: "邮件模板", to: "/settings/mail-templates", icon: "text", allowedRoles: ["ops"] },
    ],
  },
  {
    id: "commerce",
    label: "商业与风控",
    items: [
      { label: "套餐与定价", to: "/settings/plans", icon: "billing", allowedRoles: ["finance", "ops"] },
      { label: "支付渠道", to: "/settings/payments", icon: "key", allowedRoles: ["finance"] },
      { label: "安全与风控", to: "/settings/security", icon: "warning", allowedRoles: ["security"] },
      {
        label: "安全校验",
        to: "/settings/captcha",
        icon: "security",
        allowedRoles: ["security"],
        matchPrefixes: ["/settings/captcha", "/security-captcha"],
      },
      { label: "工单与数据", to: "/settings/operations", icon: "report", allowedRoles: ["support", "ops"] },
      { label: "系统升级", to: "/settings/upgrade", icon: "history", allowedRoles: ["ops"] },
    ],
  },
];

export function getFirstAccessibleSettingsPath(
  role: string | null | undefined,
  groupId?: SettingsNavGroup["id"],
): SettingsPath | null {
  const groups = groupId
    ? SETTINGS_GROUPS.filter((g) => g.id === groupId)
    : SETTINGS_GROUPS;
  for (const group of groups) {
    const first = group.items.find((item) => canAccessRoles(role, item.allowedRoles));
    if (first) return first.to;
  }
  return null;
}

export function isSettingsItemActive(pathname: string, item: SettingsNavItem): boolean {
  const prefixes = item.matchPrefixes ?? [item.to];
  return prefixes.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

export function findActiveSettingsGroup(pathname: string): SettingsNavGroup {
  for (const group of SETTINGS_GROUPS) {
    if (group.items.some((item) => isSettingsItemActive(pathname, item))) {
      return group;
    }
  }
  return SETTINGS_GROUPS[0]!;
}

/**
 * 干净单行下划线轻页签：
 * 仅展示当前路由所属分组内的页签（3 / 4 / 6 项），彻底移除旧版双行 13 按钮堆叠盒。
 */
export function SettingsSubNav() {
  const { role } = useStaffAuth();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const group = findActiveSettingsGroup(pathname);
  const visibleItems = group.items.filter((item) => canAccessRoles(role, item.allowedRoles));
  const activeTabRef = useRef<HTMLAnchorElement | null>(null);

  useEffect(() => {
    const el = activeTabRef.current;
    if (!el || typeof el.scrollIntoView !== "function") return;
    el.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, [pathname]);

  if (visibleItems.length === 0) return null;

  return (
    <nav className="lk-subtabs adm-underline-nav" aria-label={`${group.label}设置页签`}>
      <div className="adm-subtabs-scroll">
        <div className="adm-underline-tabs">
          {visibleItems.map((item) => {
            const active = isSettingsItemActive(pathname, item);
            return (
              <Link
                key={item.to}
                ref={active ? activeTabRef : undefined}
                to={item.to}
                className="lk-subtab"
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
      <span className="adm-underline-group-label hidden sm:inline">
        {group.label}
      </span>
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
