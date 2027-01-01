import type { StaffRole } from "./staffAuth";

/**
 * 判断当前员工角色是否可访问指定受控模块（super_admin 始终放行）。
 * allowedRoles 为空或未传时表示全部已登录员工可见。
 */
export function canAccessRoles(
  role: string | null | undefined,
  allowedRoles?: readonly StaffRole[],
): boolean {
  if (!role) return false;
  if (role === "super_admin") return true;
  if (!allowedRoles || allowedRoles.length === 0) return true;
  return allowedRoles.includes(role as StaffRole);
}
