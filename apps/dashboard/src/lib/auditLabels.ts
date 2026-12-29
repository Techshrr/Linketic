/**
 * 控制台操作审计事件与操作者简体中文映射表。
 * 覆盖后端全部真实写入的审计事件名，避免向普通用户直接暴露英文系统码。
 */

const AUDIT_EVENT_ZH: Record<string, string> = {
  // 账号与身份认证
  "auth.register_requested": "提交账号注册申请",
  "auth.email_verified": "完成邮箱验证",
  "auth.email_changed": "修改绑定邮箱",
  "auth.login_succeeded": "账号登录成功",
  "auth.password_reset": "重置登录密码",
  "auth.mfa_enabled": "启用两步验证",
  "auth.mfa_disabled": "关闭两步验证",

  // API 密钥
  "api_key.issued": "签发 API 密钥",
  "api_key.revoked": "撤销 API 密钥",

  // 资源与分发
  "resource.created": "创建短链资源",
  "resource.file_created": "创建文件分享",
  "resource.text_created": "创建文本分享",
  "resource.updated": "更新资源配置",
  "resource.deleted": "移入回收站",
  "resource.restored": "从回收站恢复资源",
  "resource.pause": "暂停资源访问",
  "resource.resume": "恢复资源访问",
  "resource.delete": "移入回收站",
  "resource.batch_pause": "批量暂停资源",
  "resource.batch_resume": "批量恢复资源",
  "resource.batch_delete": "批量移入回收站",
  "resource.csv_imported": "执行 CSV 批量导入",

  // 个人主页（Bio）
  "bio.created": "创建个人主页",
  "bio.published": "发布个人主页草稿",
  "bio.publish_blocked": "个人主页发布审核拦截",

  // 文件对象与上传
  "file.uploaded": "完成文件上传",
  "file.scanned": "完成文件安全扫描",
  "upload.expired": "清理过期分片上传",

  // 自定义域名
  "domain.created": "添加自定义域名",
  "domain.edited": "修改域名跳转设置",
  "domain.verified": "通过域名所有权验证",
  "domain.issuing": "签发域名 HTTPS 证书",
  "domain.verify_failed": "域名验证未通过",
  "domain.verify_blocked": "域名验证被拦截",
  "domain.detached": "解除绑定自定义域名",
  "domain.detach_failed": "解除域名绑定失败",
  "domain.detach_blocked": "解除域名绑定被阻断",
  "domain.cert_expiring": "域名证书即将到期提醒",

  // 工作空间与成员治理
  "workspace.created": "创建团队空间",
  "workspace.converted_to_team": "个人空间转为团队空间",
  "workspace.closing": "发起关闭工作空间",
  "workspace.ownership_transferred": "移交空间所有权",
  "member.role_updated": "调整成员角色权限",
  "member.removed": "移除空间成员",
  "invitation.created": "发送成员邀请",

  // 数据分析
  "analytics.exported": "导出访问统计报表",

  // 套餐与计费
  "billing.checkout_created": "创建套餐结账会话",
  "billing.invoice_paid": "账单支付成功",
  "billing.payment_failed": "账单支付失败",
  "billing.cancel_scheduled": "设置期末取消续费",
  "billing.cancel_resumed": "恢复套餐自动续费",
  "billing.refund_requested": "提交账单退款申请",
  "billing.charge_refunded": "账单退款已完成",
  "billing.stale_paid_ignored": "忽略重复支付回调",
  "billing.entitlement_expired": "套餐订阅权益到期",
  "billing.downgraded_assets_preserved": "套餐降级并保留存量资产",

  // 工单与支持
  "ticket.created": "创建支持工单",
  "ticket.customer_replied": "回复支持工单",
  "ticket.reply_reminder_sent": "工单未回复提醒",
  "ticket.auto_closed": "工单超时自动关闭",
  "ticket_reply_reminder": "工单未回复提醒",
  "ticket_auto_closed": "工单自动关闭通知",

  // 隐私与账号注销
  "privacy.export_requested": "申请导出个人数据",
  "privacy.export_retried": "重试个人数据导出",
  "privacy.export_ready": "个人数据导出包已就绪",
  "privacy.export_downloaded": "下载个人数据导出包",
  "privacy.export_failed": "个人数据导出失败",
  "privacy.export_expired": "个人数据导出包已过期",
  "privacy.export_deleted": "清理个人数据导出包",
  "privacy.account_close_blocked": "账号注销前置检查未通过",
  "privacy.account_closed": "完成账号注销",
};

const OBJECT_KIND_ZH: Record<string, string> = {
  resource: "分发资源",
  file: "文件对象",
  upload: "上传任务",
  domain: "域名",
  workspace: "工作空间",
  user: "成员账号",
  invitation: "成员邀请",
  api_key: "API 密钥",
  job: "异步任务",
  subscription: "套餐订阅",
  invoice: "账单发票",
  entitlement: "套餐权益",
  ticket: "支持工单",
  report: "举报记录",
  privacy_export: "个人数据导出",
  session: "登录会话",
  staff: "平台运营人员",
};

export function formatAuditEventLabel(event: string): string {
  const clean = (event || "").trim();
  if (!clean) return "系统操作";
  if (AUDIT_EVENT_ZH[clean]) return AUDIT_EVENT_ZH[clean];

  if (clean.startsWith("billing.")) return "套餐与账单状态变更";
  if (clean.startsWith("staff.report_")) return "平台审核与处置记录";
  if (clean.startsWith("staff.")) return "平台运营维护操作";
  if (clean.startsWith("resource.")) return "资源状态变更";
  if (clean.startsWith("domain.")) return "域名状态变更";
  if (clean.startsWith("workspace.")) return "工作空间变更";
  if (clean.startsWith("member.")) return "成员权限变更";
  if (clean.startsWith("privacy.")) return "隐私数据操作";
  return clean;
}

export function formatAuditObjectKind(kind: string | null | undefined): string {
  const clean = (kind ?? "").trim().toLowerCase();
  if (!clean) return "—";
  return OBJECT_KIND_ZH[clean] ?? clean;
}

export function formatAuditActorLabel(actor: string | null | undefined): string {
  const clean = (actor ?? "").trim();
  if (!clean) return "系统自动任务";
  const lower = clean.toLowerCase();
  if (lower === "system" || lower === "worker" || lower === "scheduler") {
    return "系统自动任务";
  }
  if (lower.startsWith("system:")) {
    const sub = lower.slice(7).trim();
    const map: Record<string, string> = {
      billing: "计费系统",
      domain: "域名与证书服务",
      mail: "邮件服务",
      security: "安全风控",
      cleanup: "定时清理",
      quota: "配额引擎",
      privacy: "隐私任务",
    };
    return map[sub] ? `系统（${map[sub]}）` : "系统自动任务";
  }
  if (lower === "webhook" || lower === "stripe") {
    return "支付网关回调";
  }
  if (lower.startsWith("user:")) {
    const id = clean.slice(5).trim();
    if (!id) return "空间成员";
    if (id.includes("@")) {
      const local = id.split("@")[0] || id;
      return `空间成员（${local}）`;
    }
    return `空间成员（${id.slice(0, 8)}）`;
  }
  if (lower.startsWith("staff:")) {
    return "平台支持团队";
  }
  if (lower.startsWith("api_key:")) {
    const id = clean.slice(8).trim();
    return id ? `API 密钥（${id.slice(0, 8)}）` : "API 密钥";
  }
  // 常见 UUID 直接截短显示，保留可读性
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clean)) {
    return `成员（${clean.slice(0, 8)}）`;
  }
  return clean;
}
