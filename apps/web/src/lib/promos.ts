export interface PromoPresetMeta {
  slug: string;
  name: string;
  season: string;
  theme: string;
  motifLabel: string;
  accentNote: string;
  tagline: string;
  defaultHeadline: string;
  defaultSubheadline: string;
  defaultHighlights: string[];
  defaultRules: string[];
}

export const PROMO_PRESETS: readonly PromoPresetMeta[] = [
  {
    slug: "new-year",
    name: "元旦启新季",
    season: "1 月",
    theme: "new-year",
    motifLabel: "新年启程 · 焕新出发",
    accentNote: "晨曦蔚蓝 · 清新序章",
    tagline: "新岁启程，换一个更利落的链接与内容分发工作台。",
    defaultHeadline: "新岁启程，换一个更利落的链接工作台",
    defaultSubheadline: "元旦活动期间，新购与续费指定方案可享限时优惠，把新一年的短链、文件与域名理得清清楚楚。",
    defaultHighlights: [
      "短链、受控文件、文本与主页集中在一处管理",
      "活动价由服务端实时核验，结账金额透明清晰",
      "老用户提前续费自动顺延现有到期时间",
    ],
    defaultRules: [
      "活动仅在开启且处于有效起止时间内生效。",
      "实际结算金额以控制台下单生成账单为准。",
      "企业定制合同不适用本活动。",
    ],
  },
  {
    slug: "spring-festival",
    name: "新春礼遇",
    season: "1–2 月",
    theme: "spring-festival",
    motifLabel: "岁序更新 · 贺岁特惠",
    accentNote: "朱砂鎏金 · 喜庆雅致",
    tagline: "辞旧迎新，开年分发更稳一步。",
    defaultHeadline: "辞旧迎新，开年分发更稳一步",
    defaultSubheadline: "新春活动期间，升级专业版与商业版享节日专属折扣，从容承接假期活动与开年发布。",
    defaultHighlights: [
      "自定义域名自动签发 HTTPS，品牌访问更安心",
      "更高月创建额度与文件下载流量上限",
      "支持与账户 CNY / USD 双币余额组合抵扣",
    ],
    defaultRules: [
      "活动仅在开启且处于有效起止时间内生效。",
      "微信支付与支付宝单次预付续费自动顺延。",
      "已支付账单退款按计费与退款政策执行。",
    ],
  },
  {
    slug: "618",
    name: "618 年中特惠",
    season: "6 月",
    theme: "618",
    motifLabel: "盛夏提速 · 年中扩容",
    accentNote: "琥珀炽橙 · 轻快势能",
    tagline: "年中冲刺，给推广链接、物料与团队席位留足余量。",
    defaultHeadline: "年中冲刺，给推广链接与素材扩容",
    defaultSubheadline: "618 活动期间，精选套餐限时直降，轻松扛住大促短链跳转、活动物料下载与多渠道归因。",
    defaultHighlights: [
      "高速短链跳转与实时状态监测",
      "自定义域名与团队成员角色权限清晰分工",
      "年付方案叠加节日折扣更具性价比",
    ],
    defaultRules: [
      "活动仅在开启且处于有效起止时间内生效。",
      "未在有效期内支付的逾期账单不保留活动价。",
      "禁止恶意刷单或滥用活动权益。",
    ],
  },
  {
    slug: "national-day",
    name: "国庆黄金周",
    season: "10 月",
    theme: "national-day",
    motifLabel: "金秋华彩 · 礼遇山河",
    accentNote: "绛红流金 · 庄重大气",
    tagline: "金秋国庆，品牌短链与文件分发稳稳在线。",
    defaultHeadline: "金秋国庆，品牌分发稳稳在线",
    defaultSubheadline: "国庆黄金周期间，新购与续费指定套餐享限时优惠，安心守护假期活动与金秋发布。",
    defaultHighlights: [
      "多档方案同步支持月付与年付节日优惠",
      "官方与自定义分发域名实时探测状态透明可查",
      "账户余额可灵活抵扣，账单收据随时打印",
    ],
    defaultRules: [
      "活动仅在开启且处于有效起止时间内生效。",
      "优惠金额以结账页服务端核定账单为准。",
      "企业定制版不参与自助折扣活动。",
    ],
  },
  {
    slug: "double-11",
    name: "双十一年度盛典",
    season: "11 月",
    theme: "double-11",
    motifLabel: "年度盛典 · 重磅窗口",
    accentNote: "绯红曜紫 · 锐利焦点",
    tagline: "全年重磅，一次锁定更省心的年度订阅。",
    defaultHeadline: "全年重磅，一次锁定更省心的订阅",
    defaultSubheadline: "双十一活动期间，多档套餐限时优惠，为下一年的推广投放与文件分享提前备好充足额度。",
    defaultHighlights: [
      "提前续费自动在当前到期日之后无缝顺延",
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
    motifLabel: "Black Friday · 全球同步",
    accentNote: "曜石钛金 · 克制锋芒",
    tagline: "全球同步开启的年度黑五直降，双币种价格一眼看清。",
    defaultHeadline: "黑五限时，克制定价与实力同步到位",
    defaultSubheadline: "Black Friday 期间，人民币与美元双币种同步开放限时直降，适合出海团队与全球分发场景。",
    defaultHighlights: [
      "CNY / USD 双币种同步结算，汇率规则公开",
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
    motifLabel: "Cyber Monday · 开发者返场",
    accentNote: "极光青绿 · 精密秩序",
    tagline: "返场加码，为自动化工作流与 API 升级。",
    defaultHeadline: "返场加码，为自动化与 API 升级",
    defaultSubheadline: "Cyber Monday 返场优惠开启，轻松解锁更高 API 速率、更多自定义域名与更长访问统计留存。",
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
    name: "圣诞冬日礼遇",
    season: "12 月",
    theme: "christmas",
    motifLabel: "冬日暖礼 · 岁末致谢",
    accentNote: "松针常青 · 暖金微光",
    tagline: "岁末致谢，给常用工作空间续一份从容。",
    defaultHeadline: "岁末致谢，给常用空间续一份从容",
    defaultSubheadline: "圣诞季暖心回馈期间，为你的个人或团队工作空间续费锁定优惠，安心完成年终盘点与跨年切换。",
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
    name: "周年庆典",
    season: "品牌周年",
    theme: "anniversary",
    motifLabel: "品牌周年 · 感恩回馈",
    accentNote: "鸢尾紫金 · 典藏星环",
    tagline: "感恩同行，共赴下一程稳健分发。",
    defaultHeadline: "感恩同行，共赴下一程稳健分发",
    defaultSubheadline: "值此品牌周年庆典，向一直信赖 Linketic 的新老用户开放限时回馈折扣，续费顺延不浪费时长。",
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
    motifLabel: "限时专场 · 特别礼遇",
    accentNote: "珍珠香槟 · 旗舰礼遇",
    tagline: "不挑时节的特别优惠专场，随时上线、随心配置。",
    defaultHeadline: "限时专场开启，按需升级更从容",
    defaultSubheadline: "本期临时专场活动期间，新购与续费指定套餐享专属限时优惠，适合团队快速扩容与项目上线。",
    defaultHighlights: [
      "支持按需自定义标题、角标、时间与各档活动价",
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
