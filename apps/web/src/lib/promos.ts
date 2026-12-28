export interface PromoPresetMeta {
  slug: string;
  name: string;
  season: string;
  theme: string;
  tagline: string;
  defaultHeadline: string;
  defaultSubheadline: string;
  defaultRules: string[];
}

export const PROMO_PRESETS: readonly PromoPresetMeta[] = [
  {
    slug: "new-year",
    name: "元旦焕新季",
    season: "1 月",
    theme: "new-year",
    tagline: "新年启程，升级品牌短链与文件分发效率。",
    defaultHeadline: "元旦焕新限时优惠",
    defaultSubheadline: "为新一年的营销活动、文档分享与团队协作做好准备。",
    defaultRules: [
      "活动仅在指定时间内有效，最终折扣金额以控制台下单核定为准。",
      "活动价适用于新购与升级，同档位提前续费自动顺延有效期。",
    ],
  },
  {
    slug: "spring-festival",
    name: "新春特惠",
    season: "1–2 月",
    theme: "spring-festival",
    tagline: "岁序更替，为全年增长锁住更优订阅成本。",
    defaultHeadline: "新春年付礼遇",
    defaultSubheadline: "稳定承载节日活动流量高峰，安心托管自定义品牌域名。",
    defaultRules: [
      "新春活动开启期间，下单自动应用专属优惠，不可与其他券叠加。",
      "支持支付宝、微信支付及账户余额组合抵扣结算。",
    ],
  },
  {
    slug: "618",
    name: "618 年中大促",
    season: "6 月",
    theme: "618",
    tagline: "年中业务提速，扩容存储、流量与团队席位。",
    defaultHeadline: "618 年中特惠开启",
    defaultSubheadline: "轻松支撑大促推广短链、物料分发与多域名协同运营。",
    defaultRules: [
      "优惠仅限活动有效期内创建的订单，逾期未支付账单不保留活动价。",
      "升级即刻生效，按新套餐解锁全部配额与访问统计天数。",
    ],
  },
  {
    slug: "national-day",
    name: "国庆黄金周",
    season: "10 月",
    theme: "national-day",
    tagline: "金秋启航，升级品牌短链、文件分发与团队协作。",
    defaultHeadline: "国庆黄金周限时特惠",
    defaultSubheadline: "助力金秋营销与项目交付，稳定承载假期流量高峰。",
    defaultRules: [
      "活动仅在指定时间内有效，最终折扣金额以控制台下单核定为准。",
      "活动价适用于新购与升级，同档位提前续费自动顺延有效期。",
    ],
  },
  {
    slug: "double-11",
    name: "双十一年度大促",
    season: "11 月",
    theme: "double-11",
    tagline: "年度诚意回馈，长周期订阅更省心。",
    defaultHeadline: "双十一年度特惠",
    defaultSubheadline: "面向个人创作者与成长团队的年度扩容黄金窗口。",
    defaultRules: [
      "活动期间可于控制台直接选择人民币或美元币种结算。",
      "若需对公账单或企业定制方案，欢迎通过联系页面沟通。",
    ],
  },
  {
    slug: "black-friday",
    name: "黑色星期五",
    season: "11 月底",
    theme: "black-friday",
    tagline: "全球同步特惠，极致克制的年度直降。",
    defaultHeadline: "黑色星期五限时直降",
    defaultSubheadline: "专业版与商业版年度优惠，助力全球化链接与内容分发。",
    defaultRules: [
      "活动价格由服务端实时校验，任何客户端修改均不会生效。",
      "取消续费或降级不会擅自删除已有文件或自定义域名。",
    ],
  },
  {
    slug: "cyber-monday",
    name: "网络星期一",
    season: "12 月初",
    theme: "cyber-monday",
    tagline: "为开发者与效率团队准备的返场福利。",
    defaultHeadline: "网络星期一返场特惠",
    defaultSubheadline: "提升 API 调用速率、自定义域名上限与长期访问统计保留。",
    defaultRules: [
      "返场优惠结束后自动恢复标准定价，未支付活动账单将按规则到期作废。",
      "支持查看并打印完整电子账单与付款收据。",
    ],
  },
  {
    slug: "christmas",
    name: "圣诞季礼遇",
    season: "12 月",
    theme: "christmas",
    tagline: "温暖年末，为团队协作与知识共享加配。",
    defaultHeadline: "圣诞季限时礼遇",
    defaultSubheadline: "年终复盘报告、活动资料包与品牌主页一站式安心分发。",
    defaultRules: [
      "活动开启期间在定价与活动页同步展示真实折扣，透明无隐藏收费。",
      "所有订单均支持在控制台申请财务复核退款。",
    ],
  },
  {
    slug: "anniversary",
    name: "周年庆典",
    season: "品牌周年",
    theme: "anniversary",
    tagline: "感谢同行，回馈长期信任 Linketic 的每一位用户。",
    defaultHeadline: "Linketic 周年庆回馈",
    defaultSubheadline: "携手迈向更高可用、更透明可控的链接与内容分发体验。",
    defaultRules: [
      "老用户提前续费可无缝顺延现有到期时间，不浪费已购时长。",
      "活动时间、适用档位与折扣规则均以活动页实时公示为准。",
    ],
  },
] as const;

export function findPromoPreset(slug: string): PromoPresetMeta | undefined {
  return PROMO_PRESETS.find((item) => item.slug === slug);
}
