import { useState } from "react";
import { Icon, type IconName } from "@linketic/ui";
import {
  BurnAndBioDemo,
  DynamicLinkDemo,
  FileDecoupleDemo,
} from "./HomeFeatureDemos";

type FeatureKey = "links" | "files" | "text_bio";

interface FeatureItem {
  key: FeatureKey;
  title: string;
  summary: string;
  detail: string;
  points: readonly string[];
  icon: IconName;
  primaryHref: string;
  primaryLabel: string;
  secondaryHref?: string;
  secondaryLabel?: string;
}

const FEATURES: readonly FeatureItem[] = [
  {
    key: "links",
    title: "短网址与动态二维码",
    summary: "改目标不换码，已印刷海报与物料长期有效。",
    detail:
      "支持自定义短后缀、访问密码、生效/到期时间窗、点击次数上限与一键暂停恢复。大促换场或落地页迭代时只需修改目标地址，通过安全检测后自动生效，变更全程写入审计日志。",
    points: [
      "导出高清 SVG / PNG 二维码前自动解码核验，杜绝印错链路造成的返工损失",
      "链接到期自动切至备用引导页，告别广告位与印刷物上的失效死链",
      "按渠道与目录归因真实点击趋势与地域分布，最长可查 1,095 天访问统计",
    ],
    icon: "url",
    primaryHref: "/products/links",
    primaryLabel: "了解短网址",
  },
  {
    key: "files",
    title: "受控文件分发",
    summary: "撤回公开外链，完整保留空间内的原始文件。",
    detail:
      "文件保存在隔离私有对象存储中，经 SHA-256 完整性校验与安全扫描后对外生成受控下载链接。支持密码与到期保护，已用存储与月度出口流量实时可见，耗尽自动暂停分发，绝无意外扣费。",
    points: [
      "单文件最高支持 5 GB 分片直传与客户端断点续传，弱网交付同样稳定",
      "对象本体与分享外链解耦管理，项目结项或临时风控时一键撤回链接不丢原档",
      "上传一次即可复制直链、Markdown 与 HTML 嵌入片段，适配官网与客户邮件",
    ],
    icon: "file",
    primaryHref: "/products/files",
    primaryLabel: "了解文件分发",
  },
  {
    key: "text_bio",
    title: "加密文本与个人主页",
    summary: "防误触阅后即焚，主页改版草稿隔离随心回滚。",
    detail:
      "单条文本支持最高 100,000 字符的纯文本、Markdown 与 JSON 语法检查，敏感口令可启用防网关预取的单次阅读销毁；个人主页提供 6 类模块与明暗双主题，草稿未发布前绝不影响线上访客。",
    points: [
      "访客须在确认页主动点击后才解锁密文，有效阻断聊天工具与邮件网关误消费",
      "个人主页支持最多 60 个自由排序模块，付费版本可直绑品牌自有域名并隐藏平台标识",
      "草稿自动保存并保留线上版本快照，改版失误时可随时一键回退历史版本",
    ],
    icon: "bio",
    primaryHref: "/products/text",
    primaryLabel: "了解文本与密文",
    secondaryHref: "/products/bio",
    secondaryLabel: "了解个人主页",
  },
];

/**
 * Dub.co 风格三栏联动特性切换区：
 * - 点击切换左侧特性项，激活项亮起 2px 品牌蓝竖线指示器
 * - 右侧凹槽舞台托盘通过 Crossfade 平滑切换对应实时微演示面板
 */
export function HomeFeatureShowcase() {
  const [activeKey, setActiveKey] = useState<FeatureKey>("links");
  const current = FEATURES.find((f) => f.key === activeKey) ?? FEATURES[0]!;

  return (
    <div className="dub-showcase-grid">
      <div className="dub-showcase-nav" role="tablist" aria-label="核心能力联动演示">
        {FEATURES.map((item) => {
          const isActive = item.key === activeKey;
          return (
            <div
              key={item.key}
              className={`dub-showcase-tab${isActive ? " is-active" : ""}`}
            >
              <span className="dub-showcase-indicator" aria-hidden="true" />
              <button
                id={`showcase-tab-${item.key}`}
                type="button"
                role="tab"
                aria-selected={isActive}
                aria-controls={`showcase-panel-${item.key}`}
                className="dub-showcase-tab-trigger"
                onClick={() => setActiveKey(item.key)}
              >
                <div className="dub-showcase-tab-head">
                  <span className="dub-showcase-icon" aria-hidden="true">
                    <Icon name={item.icon} size="inline" />
                  </span>
                  <h3 className="dub-showcase-tab-title">{item.title}</h3>
                </div>
                <p className="dub-showcase-tab-sum">{item.summary}</p>
              </button>
              <div className="dub-showcase-tab-expand" data-open={isActive ? "true" : "false"}>
                <div className="dub-showcase-tab-expand-inner">
                  <p className="dub-showcase-tab-detail">{item.detail}</p>
                  <ul className="dub-showcase-points">
                    {item.points.map((pt) => (
                      <li key={pt}>{pt}</li>
                    ))}
                  </ul>
                  <div className="dub-showcase-links">
                    <a
                      href={item.primaryHref}
                      className="lk-btn lk-btn-secondary lk-btn-sm"
                      tabIndex={isActive ? 0 : -1}
                    >
                      <span className="lk-btn-label">{item.primaryLabel}</span>
                    </a>
                    {item.secondaryHref && item.secondaryLabel ? (
                      <a
                        href={item.secondaryHref}
                        className="lk-btn lk-btn-ghost lk-btn-sm"
                        tabIndex={isActive ? 0 : -1}
                      >
                        <span className="lk-btn-label">{item.secondaryLabel}</span>
                      </a>
                    ) : null}
                  </div>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      <div
        id={`showcase-panel-${current.key}`}
        role="tabpanel"
        aria-labelledby={`showcase-tab-${current.key}`}
        className="dub-showcase-stage"
      >
        <div key={current.key} className="dub-showcase-panel-fade">
          {current.key === "links" ? <DynamicLinkDemo /> : null}
          {current.key === "files" ? <FileDecoupleDemo /> : null}
          {current.key === "text_bio" ? <BurnAndBioDemo /> : null}
        </div>
      </div>
    </div>
  );
}
