export const LEGAL_DOCS = [
  { slug: "terms", label: "服务条款" },
  { slug: "privacy", label: "隐私政策" },
  { slug: "aup", label: "可接受使用政策" },
  { slug: "abuse", label: "举报、侵权与申诉" },
  { slug: "billing", label: "订阅、取消与退款" },
  { slug: "cookies", label: "Cookie 与偏好" },
  { slug: "dpa", label: "企业数据处理附件（DPA）" },
  { slug: "retention", label: "数据保存与删除" },
  { slug: "sla", label: "企业服务等级附件（SLA）" },
] as const;

export type LegalDocSlug = (typeof LEGAL_DOCS)[number]["slug"];
