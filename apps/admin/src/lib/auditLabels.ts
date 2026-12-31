/**
 * 平台运营后台统一中文映射词典：
 * 覆盖后端全部审计事件、对象类型、操作者来源、员工角色、区域、域名用途/类型、
 * 资源类型、套餐档位、异步任务类型与 49 套邮件模板，确保前台界面零裸露英文系统码。
 */

export const STAFF_ROLE_ZH: Record<string, string> = {
  super_admin: "超级管理员",
  security: "安全岗",
  review: "审核岗",
  support: "客服岗",
  finance: "财务岗",
  ops: "运维岗",
  owner: "空间所有者",
  admin: "空间管理员",
  member: "普通成员",
  viewer: "只读成员",
};

export function formatStaffRole(role: string | undefined): string {
  if (!role) return "授权员工";
  const key = role.trim().toLowerCase();
  return STAFF_ROLE_ZH[key] ?? role;
}

export const ACTOR_KIND_ZH: Record<string, string> = {
  staff: "员工",
  user: "客户",
  system: "系统",
  api_key: "API 密钥",
  anonymous: "匿名访客",
};

export function formatActorKind(kind: string | undefined): string {
  if (!kind) return "系统";
  const key = kind.trim().toLowerCase();
  return ACTOR_KIND_ZH[key] ?? kind;
}

export const OBJECT_KIND_ZH: Record<string, string> = {
  staff: "员工账号",
  user: "客户账号",
  session: "登录会话",
  workspace: "工作空间",
  resource: "内容资源",
  domain: "域名",
  file: "文件",
  upload: "上传任务",
  api_key: "API 密钥",
  privacy_export: "个人数据导出",
  privacy_request: "隐私权利请求",
  ticket: "工单",
  report: "举报工单",
  appeal: "申诉记录",
  invoice: "账单发票",
  subscription: "订阅",
  entitlement: "权益授权",
  mail: "邮件记录",
  mail_template: "邮件模板",
  job: "异步任务",
  flag: "功能开关",
  plan: "套餐方案",
  legal_doc: "法律文档",
  legal: "法律文档",
  system_settings: "系统设置",
  settings: "系统设置",
  brand_asset: "品牌资产",
  brand_assets: "品牌资产",
  seo: "SEO 与 GEO 设置",
  seo_settings: "SEO 与 GEO 设置",
  moderation: "内容审核",
  captcha_settings: "安全校验设置",
  captcha: "安全校验设置",
  upgrade_package: "系统升级包",
  upgrade_run: "系统升级任务",
  upgrade: "系统升级",
  invitation: "空间邀请",
  system: "平台系统",
};

export function formatObjectKind(kind: string | undefined): string {
  if (!kind) return "平台系统";
  const key = kind.trim().toLowerCase();
  return OBJECT_KIND_ZH[key] ?? "其他对象";
}

export const AUDIT_EVENT_ZH: Record<string, string> = {
  // 员工登录与账号管理
  "staff.login_succeeded": "员工登录成功",
  "staff.captcha_updated": "更新安全校验策略",
  "staff.account_created": "新建员工账号",
  "staff.account_enable": "启用员工账号",
  "staff.account_disable": "禁用员工账号",
  "staff.account_set_role": "调整员工角色",
  "staff.account_reset_password": "重置员工密码",
  "staff.account_delete": "删除员工账号",

  // 员工客户/空间/资源/域名处置
  "staff.user_freeze": "冻结客户账号",
  "staff.user_suspend": "暂停客户账号",
  "staff.user_restore": "恢复客户账号",
  "staff.user_verify_email": "人工验证客户邮箱",
  "staff.user_update": "修改客户显示名称",
  "staff.user_delete": "注销并删除客户账号",
  "staff.credit_adjusted": "手动调整客户余额",
  "staff.workspace_suspend": "暂停工作空间",
  "staff.workspace_release": "解除工作空间限制",
  "staff.workspace_restore": "恢复工作空间",
  "staff.workspace_set_plan": "调整工作空间套餐",
  "staff.workspace_plan_assigned": "开通/调整工作空间套餐",
  "staff.workspace_set_slug": "修改工作空间 Slug 后缀",
  "staff.workspace_update": "重命名工作空间",
  "staff.workspace_delete": "归档停发工作空间",
  "staff.resource_suspend": "暂停资源分发",
  "staff.resource_reject": "驳回违规资源",
  "staff.resource_restore": "恢复资源分发",
  "staff.resource_approve": "审核通过资源",
  "staff.resource_delete": "强制删除资源",
  "staff.domain_created": "添加平台共享域名",
  "staff.domain_retry": "重新触发域名核验",
  "staff.domain_suspend": "暂停域名解析",
  "staff.domain_restore": "恢复域名解析",
  "staff.domain_force_activate": "强制激活域名",
  "staff.domain_release": "释放域名",
  "staff.domain_delete": "删除自定义域名",

  // 举报、申诉、账单、邮件、任务、开关与隐私处置
  "staff.report_assign": "分派举报核查",
  "staff.report_suspend": "限制被举报资源",
  "staff.report_approve": "复核通过举报处置",
  "staff.report_request_info": "要求举报补充证据",
  "staff.report_reject": "驳回举报",
  "staff.report_restore": "解除举报封禁限制",
  "staff.report_resolve": "办结举报工单",
  "staff.appeal_approve": "批准申诉",
  "staff.appeal_restore": "批准申诉并恢复访问",
  "staff.appeal_reject": "驳回申诉",
  "staff.appeal_request_info": "要求申诉补充材料",
  "staff.invoice_refunded": "执行账单原路退款",
  "staff.invoice_created": "新建客户账单",
  "staff.invoice_waived": "超级管理员豁免账单",
  "staff.invoice_mark_paid": "手动标记账单已支付",
  "staff.invoice_cancelled": "取消/作废账单",
  "staff.invoice_resend_email": "重发账单通知邮件",
  "staff.mail_retry": "重试发送邮件",
  "staff.mail_send_verification": "重建邮箱验证流程",
  "staff.mail_send_reset": "重建密码重置流程",
  "staff.job_retry": "重试异步任务",
  "staff.job_cancel": "取消异步任务",
  "staff.flag_created": "新建功能开关",
  "staff.flag_deleted": "删除功能开关",
  "staff.flag_enable": "启用功能开关",
  "staff.flag_disable": "关闭功能开关",
  "staff.privacy_complete": "办结隐私权利请求",
  "staff.privacy_resolve": "解决隐私权利请求",
  "staff.privacy_retry": "重试隐私权利任务",
  "staff.privacy_reject": "驳回隐私权利请求",
  "staff.privacy_blocked": "隐私注销校验受阻",
  "staff.privacy_not_due": "隐私注销尚在冷静期",
  "staff.privacy_cancelled": "隐私请求已撤销",
  "staff.privacy_rejected": "隐私请求已驳回",
  "staff.privacy_already_completed": "隐私请求重复办结拦截",

  // 系统设置与升级
  "settings.brand_asset_updated": "更新品牌资产",
  "settings.brand_asset_deleted": "删除品牌资产",
  "settings.seo_updated": "更新 SEO 与 GEO 设置",
  "settings.general_updated": "更新基础与品牌设置",
  "settings.storage_updated": "更新存储与分发设置",
  "settings.domains_updated": "更新域名与证书设置",
  "settings.security_updated": "更新安全与风控设置",
  "settings.operations_updated": "更新工单与数据设置",
  "settings.mail_updated": "更新邮件服务配置",
  "settings.payments_updated": "更新支付渠道设置",
  "settings.legal_updated": "更新法律主体参数",
  "staff.settings_general_updated": "更新基础与品牌设置",
  "staff.settings_appearance_updated": "更新站点外观设置",
  "staff.settings_appearance_reset": "恢复默认站点外观",
  "staff.settings_seo_updated": "更新 SEO 与推广设置",
  "staff.settings_storage_updated": "更新存储与分发设置",
  "staff.settings_domains_updated": "更新域名与证书设置",
  "staff.settings_security_updated": "更新安全与风控设置",
  "staff.settings_operations_updated": "更新工单与数据设置",
  "staff.settings_mail_updated": "更新邮件服务配置",
  "staff.settings_mail_tested": "发送测试邮件",
  "staff.settings_payments_updated": "更新支付渠道设置",
  "staff.settings_legal_updated": "更新法律主体参数",
  "staff.mail_template_updated": "更新事务邮件模板",
  "staff.mail_template_reset": "恢复默认邮件模板",
  "staff.plan_updated": "更新套餐与定价配置",
  "staff.settings_billing_config_updated": "更新汇率、年付折扣与账单编号配置",
  "staff.settings_promos_updated": "更新年度节日营销活动配置",
  "staff.promo_header_nav_toggled": "切换活动页眉导航入口",
  "staff.settings_navigation_updated": "更新全站导航配置",
  "staff.settings_navigation_reset": "恢复默认全站导航",
  "staff.legal_doc_updated": "更新并保存法律文档",
  "staff.upgrade_config_updated": "更新系统升级源配置",
  "staff.upgrade_package_uploaded": "上传离线系统升级包",
  "staff.upgrade_executed": "发起系统版本升级",
  "staff.upgrade_rollback": "发起系统版本回滚",

  // 员工工单操作
  "staff.ticket_created": "发起内部工单",
  "staff.ticket_updated": "编辑工单内容",
  "staff.ticket_deleted": "删除工单",
  "staff.ticket_assigned": "指派工单负责人",
  "staff.ticket_comment": "公开回复工单",
  "staff.ticket_internal_note": "添加工单内部备注",
  "staff.ticket_start": "开始处理工单",
  "staff.ticket_submit_approval": "提交工单审批",
  "staff.ticket_approve": "审批通过工单",
  "staff.ticket_reject": "驳回工单审批",
  "staff.ticket_resolve": "标记工单已解决",
  "staff.ticket_close": "关闭工单",
  "staff.ticket_reopen": "重新打开工单",

  // 客户认证与 API 密钥
  "auth.register_requested": "客户提交账号注册",
  "auth.email_verified": "客户完成邮箱验证",
  "auth.email_changed": "客户更改绑定邮箱",
  "auth.login_succeeded": "客户登录成功",
  "auth.password_reset": "客户重置登录密码",
  "api_key.issued": "签发 API 密钥",
  "api_key.revoked": "吊销 API 密钥",

  // 客户隐私与数据导出
  "privacy.export_requested": "申请个人数据导出",
  "privacy.export_retried": "重试个人数据导出",
  "privacy.export_ready": "个人数据导出已就绪",
  "privacy.export_downloaded": "下载个人数据导出包",
  "privacy.export_failed": "个人数据导出失败",
  "privacy.export_expired": "个人数据导出已过期",
  "privacy.export_deleted": "清理个人数据导出包",
  "privacy.account_close_blocked": "账号注销前置校验未通过",
  "privacy.account_closed": "账号注销已办结",

  // 资源、文件、个人主页与上传
  "resource.created": "创建短链接资源",
  "resource.updated": "更新资源配置",
  "resource.deleted": "删除内容资源",
  "resource.pause": "暂停资源分发",
  "resource.resume": "恢复资源分发",
  "resource.delete": "批量删除资源",
  "resource.batch_pause": "批量暂停资源",
  "resource.batch_resume": "批量恢复资源",
  "resource.batch_delete": "批量删除资源",
  "resource.csv_imported": "批量导入 CSV 资源",
  "resource.file_created": "创建文件分享资源",
  "resource.text_created": "创建文本分享资源",
  "bio.created": "创建个人主页",
  "bio.published": "发布个人主页",
  "bio.publish_blocked": "个人主页发布被拦截",
  "file.uploaded": "完成文件上传",
  "file.scanned": "完成文件安全扫描",
  "upload.expired": "未完成上传会话已过期清理",

  // 域名与证书生命周期
  "domain.created": "添加自定义域名",
  "domain.edited": "更新域名配置",
  "domain.verified": "域名归属验证通过",
  "domain.issuing": "开始签发域名证书",
  "domain.verify_failed": "域名解析核验失败",
  "domain.verify_blocked": "域名核验被风控拦截",
  "domain.cert_expiring": "域名证书即将到期提醒",
  "domain.detached": "自定义域名已解绑",
  "domain.detach_failed": "域名解绑失败",
  "domain.detach_blocked": "域名解绑被拦截",

  // 工作空间与团队成员
  "workspace.created": "创建工作空间",
  "workspace.converted_to_team": "空间升级为团队空间",
  "workspace.closing": "提交工作空间关闭申请",
  "workspace.ownership_transferred": "转移工作空间所有权",
  "member.role_updated": "变更团队成员角色",
  "member.removed": "移除团队成员",
  "invitation.created": "发送团队成员邀请",

  // 计费与订阅
  "billing.checkout_created": "发起套餐结账订单",
  "billing.cancel_scheduled": "预约期末取消续费",
  "billing.cancel_resumed": "恢复订阅自动续费",
  "billing.refund_requested": "提交账单退款申请",
  "billing.stale_paid_ignored": "忽略过期支付回调",
  "billing.invoice_paid": "账单支付成功",
  "billing.payment_failed": "订阅扣款失败",
  "billing.charge_refunded": "账单退款已到账",
  "billing.downgraded_assets_preserved": "套餐降级并保留存量资产",
  "billing.entitlement_expired": "人工授权权益已到期",
  "billing.renewal_upcoming": "发送订阅续费提醒",
  "billing.downgrade_grace_notice": "发送降级宽限期提醒",
  "billing.manual_renew": "发送服务到期续费提醒",

  // 内容安全审核
  "moderation.auto_approved": "系统自动审核通过",
  "moderation.auto_rejected": "系统自动审核拦截",
  "moderation.auto_flagged": "系统标记待人工复核",
  "moderation.pending_review": "进入人工审核队列",
  "moderation.approved": "人工审核通过",
  "moderation.rejected": "人工审核驳回",
  "moderation.suspended": "审核暂停分发",
  "moderation.restored": "审核恢复分发",
  "moderation.scanned": "完成内容安全扫描",
  "moderation.scan_failed": "内容安全扫描失败",

  // 客户工单与统计导出
  "ticket.created": "客户提交支持工单",
  "ticket.customer_replied": "客户回复支持工单",
  "ticket.reply_reminder_sent": "已发送未回复提醒",
  "ticket.auto_closed": "工单超时自动关闭",
  "ticket.updated": "更新工单内容",
  "ticket.assigned": "指派工单负责人",
  "ticket.resolved": "工单已解决",
  "ticket.closed": "工单已关闭",
  "ticket.reopened": "工单重新打开",
  "analytics.exported": "导出访问统计报表",
};

const AUDIT_DOMAIN_FALLBACK_ZH: Record<string, string> = {
  staff: "员工后台",
  settings: "系统设置",
  brand_asset: "品牌资产",
  seo: "SEO 与 GEO",
  moderation: "内容审核",
  legal: "法律合规",
  upgrade: "系统升级",
  plan: "套餐方案",
  flag: "功能开关",
  job: "异步任务",
  mail: "邮件服务",
  report: "举报核查",
  appeal: "申诉复审",
  auth: "身份认证",
  api_key: "API 密钥",
  privacy: "隐私合规",
  resource: "内容资源",
  bio: "个人主页",
  file: "文件存储",
  upload: "文件上传",
  domain: "域名与证书",
  workspace: "工作空间",
  member: "团队成员",
  invitation: "团队邀请",
  billing: "计费与订阅",
  ticket: "工单系统",
  analytics: "统计分析",
};

const AUDIT_ACTION_FALLBACK_ZH: Record<string, string> = {
  created: "创建操作",
  updated: "更新操作",
  deleted: "删除操作",
  enabled: "启用操作",
  disabled: "禁用操作",
  suspended: "暂停限制",
  restored: "恢复操作",
  approved: "审核通过",
  rejected: "审核驳回",
  auto_approved: "自动审核通过",
  auto_rejected: "自动审核拦截",
  flagged: "标记复核",
  reviewed: "完成复核",
  scanned: "完成扫描",
  uploaded: "上传操作",
  assigned: "指派操作",
  comment: "回复记录",
  resolved: "已解决",
  closed: "已关闭",
  reopened: "重新打开",
  verified: "验证通过",
  exported: "数据导出",
  requested: "发起请求",
  completed: "处理完成",
  failed: "执行失败",
};

export function formatAuditEvent(event: string | undefined): string {
  if (!event) return "系统审计记录";
  const key = event.trim();
  if (AUDIT_EVENT_ZH[key]) return AUDIT_EVENT_ZH[key];
  const lower = key.toLowerCase();
  if (AUDIT_EVENT_ZH[lower]) return AUDIT_EVENT_ZH[lower];
  const [domain = "", action = ""] = lower.split(".");
  const domainZh = domain ? AUDIT_DOMAIN_FALLBACK_ZH[domain] : undefined;
  if (domainZh) {
    const suffix = action.split("_").pop() ?? "";
    const actionZh = AUDIT_ACTION_FALLBACK_ZH[action] ?? AUDIT_ACTION_FALLBACK_ZH[suffix] ?? "操作记录";
    return `${domainZh} · ${actionZh}`;
  }
  return "平台审计事件";
}

export const REGION_ZH: Record<string, string> = {
  global: "全球区域",
  cn: "中国内地",
  us: "北美区域",
  eu: "欧洲区域",
  ap: "亚太区域",
};

export function formatRegion(region: string | undefined): string {
  if (!region) return "—";
  const key = region.trim().toLowerCase();
  return REGION_ZH[key] ?? region;
}

export const DOMAIN_PURPOSE_ZH: Record<string, string> = {
  short: "短链域",
  short_link: "短链域",
  file: "文件域",
  file_download: "文件域",
  bio: "主页域",
  bio_page: "主页域",
  custom: "自定义域名",
};

export function formatDomainPurpose(purpose: string | undefined): string {
  if (!purpose) return "—";
  const key = purpose.trim().toLowerCase();
  return DOMAIN_PURPOSE_ZH[key] ?? purpose;
}

export function formatDomainScope(scope: string | undefined, provider?: string): string {
  const s = (scope ?? "").trim().toLowerCase();
  if (s === "platform") return "平台共享域";
  if (s === "custom") return "客户自定义域";
  const p = (provider ?? "").trim().toLowerCase();
  if (p === "platform") return "平台共享域";
  if (p) return "客户自定义域";
  return "—";
}

export const RESOURCE_KIND_ZH: Record<string, string> = {
  url: "短链接",
  file: "文件分享",
  text: "文本分享",
  bio: "个人主页",
  export: "个人数据导出",
  close: "账号注销",
  correct: "数据更正",
};

export function formatResourceKind(kind: string | undefined): string {
  if (!kind) return "—";
  const key = kind.trim().toLowerCase();
  return RESOURCE_KIND_ZH[key] ?? kind;
}

export const PLAN_TIER_ZH: Record<string, string> = {
  free: "免费版",
  lite: "轻量版",
  pro: "专业版",
  business: "商业版",
  enterprise: "企业定制版",
};

export function formatPlanTier(tier: string | undefined): string {
  if (!tier) return "—";
  const key = tier.trim().toLowerCase();
  return PLAN_TIER_ZH[key] ?? tier;
}

export const JOB_KIND_ZH: Record<string, string> = {
  "analytics.export": "访问统计报表导出",
  "billing.refund": "账单原路退款处理",
  "domain.detach": "自定义域名解绑",
  "domain.verify": "自定义域名验证",
  "file.purge": "过期文件清理",
  "file.scan": "文件安全扫描",
  "resources.batch": "资源批量操作",
  "csv.import": "CSV 批量导入资源",
  "csv.import.dry_run": "CSV 导入预检演练",
  "privacy.export": "个人数据导出打包",
  "privacy.close": "账号注销办结",
  "privacy.correct": "隐私数据更正",
  "workspace.convert": "工作空间转团队空间",
  "workspace.close": "工作空间关闭归档",
};

export function formatJobKind(kind: string | undefined): string {
  if (!kind) return "异步任务";
  const key = kind.trim().toLowerCase();
  return JOB_KIND_ZH[key] ?? kind;
}

export const MAIL_CATEGORY_ZH: Record<string, string> = {
  account: "账号与工单",
  security: "账号安全",
  team: "团队协作",
  safety: "内容安全",
  domain: "域名与证书",
  billing: "计费与账单",
  privacy: "隐私与合规",
};

export function formatMailCategory(category: string | undefined): string {
  if (!category) return "未分类";
  const key = category.trim().toLowerCase();
  return MAIL_CATEGORY_ZH[key] ?? category;
}

export const MAIL_TEMPLATE_ZH: Record<string, string> = {
  verify: "邮箱验证邮件",
  welcome: "欢迎注册邮件",
  reset: "重置登录密码",
  social_help: "第三方登录指引",
  password_changed: "登录密码已更新",
  email_verify: "确认新邮箱地址",
  email_changed: "绑定邮箱已更改",
  device: "新设备登录提醒",
  identity_linked: "已关联第三方登录",
  identity_removed: "已移除第三方登录",
  mfa_changed: "两步验证设置变更",
  invite: "团队空间邀请",
  invite_cancelled: "团队邀请已撤销",
  role_changed: "成员权限已更新",
  removed: "空间权限已移除",
  transfer: "空间所有权变更",
  scan_rejected: "文件未通过安全审核",
  report_received: "举报已受理回执",
  restricted: "分享资源已暂停",
  appeal_result: "申诉复审结果",
  restored: "资源限制已解除",
  domain_ok: "自定义域名已生效",
  dns_error: "域名解析异常提醒",
  cert_expiring: "域名证书即将到期",
  detached: "自定义域名已解绑",
  paid: "付款成功确认",
  renewal: "订阅即将自动续费",
  manual_renew: "服务即将到期提醒",
  payment_failed: "订阅扣款失败提醒",
  downgrade: "降级保留项目确认",
  cancelled: "自动续费已取消",
  refunded: "退款处理完成通知",
  quota: "配额用量预警",
  policy: "服务政策更新通知",
  export: "个人数据导出已就绪",
  closing: "账号注销申请回执",
  closed: "账号注销办结通知",
  ticket_created: "工单已受理回执",
  ticket_replied: "工单新回复通知",
  ticket_resolved: "工单状态更新通知",
  ticket_reply_reminder: "工单未回复提醒",
  ticket_auto_closed: "工单自动关闭通知",
  invoice_created: "新账单生成通知",
  invoice_payment_reminder: "账单待支付提醒",
  invoice_overdue: "账单逾期提醒",
  invoice_cancelled: "账单作废通知",
  invoice_waived: "账单豁免通知",
  credit_adjusted: "账号余额变动通知",
  plan_assigned: "工作空间套餐更新通知",
};

export function formatMailTemplate(key: string | undefined): string {
  if (!key) return "事务邮件";
  const norm = key.trim().toLowerCase();
  return MAIL_TEMPLATE_ZH[norm] ?? key;
}

export function extractHostname(rawUrl: string | undefined): string | null {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed.includes("://") ? trimmed : `https://${trimmed}`);
    return u.hostname ? u.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}
