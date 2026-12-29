export interface PromoPresetMeta {
  slug: string;
  name: string;
  season: string;
  theme: string;
  tagline: string;
  defaultHeadline: string;
  defaultSubheadline: string;
  defaultHighlights: string[];
  defaultRules: string[];
}

export const PROMO_PRESETS: readonly PromoPresetMeta[] = [
  {
    slug: "new-year",
    name: "元旦优惠",
    season: "1 月",
    theme: "new-year",
    tagline: "元旦期间新购或续费指定套餐享限时折扣。",
    defaultHeadline: "元旦限时订阅优惠",
    defaultSubheadline: "元旦期间新购或续费指定套餐享限时折扣，集中管理短链、文件、文本与自定义域名。",
    defaultHighlights: [
      "短链、受控文件、文本与主页集中在一个工作空间管理",
      "活动价由服务端实时核验，结账账单金额清晰",
      "已有订阅提前续费自动顺延到期时间",
    ],
    defaultRules: [
      "活动仅在开启且处于有效起止时间内生效。",
      "实际结算金额以控制台下单生成账单为准。",
      "企业定制合同不适用本活动。",
    ],
  },
  {
    slug: "spring-festival",
    name: "春节优惠",
    season: "1–2 月",
    theme: "spring-festival",
    tagline: "春节期间升级专业版与商业版享限时折扣。",
    defaultHeadline: "春节订阅优惠",
    defaultSubheadline: "春节期间升级专业版与商业版享限时折扣，支持提前续费自动顺延到期时间。",
    defaultHighlights: [
      "自定义域名自动签发 HTTPS 证书并跟踪续期",
      "更高的月度短链创建额度与文件下载流量上限",
      "支持与账户 CNY / USD 双币余额组合抵扣",
    ],
    defaultRules: [
      "活动仅在开启且处于有效起止时间内生效。",
      "微信支付与支付宝单次预付续费自动顺延。",
      "已支付账单退款按订阅与退款政策执行。",
    ],
  },
  {
    slug: "618",
    name: "618 年中优惠",
    season: "6 月",
    theme: "618",
    tagline: "年中期间精选套餐限时直降，按需扩展配额。",
    defaultHeadline: "618 年中套餐优惠",
    defaultSubheadline: "年中期间精选套餐限时直降，按需扩展月度短链额度、文件存储与团队席位。",
    defaultHighlights: [
      "支持动态短链跳转与实时运行状态监测",
      "自定义域名与 4 级团队成员角色权限分工",
      "年付方案叠加活动折扣可进一步降低月均成本",
    ],
    defaultRules: [
      "活动仅在开启且处于有效起止时间内生效。",
      "未在有效期内支付的逾期账单不保留活动价。",
      "禁止恶意刷单或滥用活动权益。",
    ],
  },
  {
    slug: "national-day",
    name: "国庆优惠",
    season: "10 月",
    theme: "national-day",
    tagline: "国庆期间新购与续费指定套餐享限时折扣。",
    defaultHeadline: "国庆限时套餐优惠",
    defaultSubheadline: "国庆期间新购与续费指定套餐享限时折扣，支持月付、年付及账户余额抵扣。",
    defaultHighlights: [
      "多档自助套餐同步支持月付与年付折扣",
      "官方与自定义分发域名状态透明可查",
      "账户余额可抵扣订单金额，支持打印电子收据",
    ],
    defaultRules: [
      "活动仅在开启且处于有效起止时间内生效。",
      "优惠金额以结账页服务端核定账单为准。",
      "企业定制版不参与自助折扣活动。",
    ],
  },
  {
    slug: "double-11",
    name: "双十一优惠",
    season: "11 月",
    theme: "double-11",
    tagline: "双十一期间多档自助套餐开放限时折扣。",
    defaultHeadline: "双十一年度订阅优惠",
    defaultSubheadline: "双十一期间多档自助套餐开放限时折扣，支持微信支付、支付宝与电子收据。",
    defaultHighlights: [
      "提前续费自动在当前到期日之后顺延时长",
      "支持微信支付、支付宝、Stripe 与余额抵扣",
      "每笔订单生成唯一编号电子账单与收据",
    ],
    defaultRules: [
      "活动仅在开启且处于有效起止时间内生效。",
      "优惠仅适用于在线自助结账指定档位。",
      "同一笔订单仅适用一个有效活动优惠。",
    ],
  },
  {
    slug: "black-friday",
    name: "黑色星期五",
    season: "11 月底",
    theme: "black-friday",
    tagline: "黑五期间人民币与美元双币种同步开放折扣。",
    defaultHeadline: "黑色星期五限时直降",
    defaultSubheadline: "黑五期间人民币与美元双币种同步开放折扣，最终价格由服务端下单核验。",
    defaultHighlights: [
      "CNY / USD 双币种同步结算，汇率口径公开",
      "支持 Stripe 银行卡、支付宝与微信支付",
      "统一账单编号、完整流水与透明退款记录",
    ],
    defaultRules: [
      "活动仅在开启且处于有效起止时间内生效。",
      "最终成交价由服务端按活动配置严格核验。",
      "企业定制合同不适用本活动。",
    ],
  },
  {
    slug: "cyber-monday",
    name: "网络星期一",
    season: "12 月初",
    theme: "cyber-monday",
    tagline: "面向研发与自动化团队的返场折扣。",
    defaultHeadline: "网络星期一返场优惠",
    defaultSubheadline: "面向研发与自动化团队的返场折扣，按需升级更高 API 速率与自定义域名额度。",
    defaultHighlights: [
      "开放 API 密钥管理与完整安全审计日志",
      "多自定义域名接入与 HTTPS 自动签发",
      "支持月付与年付灵活选择，随时升级扩容",
    ],
    defaultRules: [
      "活动仅在开启且处于有效起止时间内生效。",
      "活动结束后恢复标准定价，逾期未付账单自动作废。",
      "实际优惠金额以结账页实时账单为准。",
    ],
  },
  {
    slug: "christmas",
    name: "岁末续费优惠",
    season: "12 月",
    theme: "christmas",
    tagline: "年底期间新购或续费锁定折扣，时长自动顺延。",
    defaultHeadline: "岁末订阅续费优惠",
    defaultSubheadline: "年底期间为您的个人或团队工作空间新购或续费锁定折扣，续费时长自动顺延。",
    defaultHighlights: [
      "个人空间与团队空间独立计费，账目清晰",
      "随时查看历史账单与可打印电子收据",
      "套餐到期或降级不会擅自删除已有文件与域名",
    ],
    defaultRules: [
      "活动仅在开启且处于有效起止时间内生效。",
      "同一订单仅可应用一个有效活动优惠。",
      "退款按实际支付金额与相关政策执行。",
    ],
  },
  {
    slug: "anniversary",
    name: "周年优惠",
    season: "品牌周年",
    theme: "anniversary",
    tagline: "品牌周年期间开放指定套餐限时折扣。",
    defaultHeadline: "周年订阅回馈",
    defaultSubheadline: "品牌周年期间向新老用户开放指定套餐限时折扣，老用户提前续费不浪费已购时长。",
    defaultHighlights: [
      "全线在线自助付费套餐均可参与限时优惠",
      "老用户提前续费无缝顺延现有到期时间",
      "实时服务状态透明公示，关键节点邮件提醒",
    ],
    defaultRules: [
      "活动仅在开启且处于有效起止时间内生效。",
      "折扣以活动页与结账账单最终核验价为准。",
      "平台保留对异常订单的核查权限。",
    ],
  },
  {
    slug: "special",
    name: "限时专场",
    season: "临时活动",
    theme: "special",
    tagline: "本期专场开放指定套餐限时折扣。",
    defaultHeadline: "限时专场优惠",
    defaultSubheadline: "本期专场开放指定套餐限时折扣，支持按需升级工作空间配额与自定义域名。",
    defaultHighlights: [
      "支持按需配置标题、角标、时间与各档活动价",
      "新购与续费均由服务端实时核验，账单透明可查",
      "关闭活动后自动移出官网页眉直达入口",
    ],
    defaultRules: [
      "活动仅在开启且处于有效起止时间内生效。",
      "实际优惠金额以结账页服务端核定账单为准。",
      "企业定制合同不适用本活动。",
    ],
  },
] as const;

export function findPromoPreset(slug: string): PromoPresetMeta | undefined {
  return PROMO_PRESETS.find((item) => item.slug === slug);
}
