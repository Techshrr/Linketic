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
    summary: "改目标不换码，已印刷海报永远有效。",
    detail:
      "支持自定义短后缀、访问密码、过期时间与一键暂停恢复。需要调整落地页时只需修改目标地址，通过安全检测后自动生效，全程留有操作记录。",
    points: [
      "导出二维码时自动核验，避免印错网址",
      "活动到期自动切至提示页，告别失效死链",
    ],
    icon: "url",
    primaryHref: "/products/links",
    primaryLabel: "了解短网址",
  },
  {
    key: "files",
    title: "受控文件分享",
    summary: "撤回公开外链，不丢原始文件备份。",
    detail:
      "文件安全加密保存，经完整性校验与安全检测后生成下载链接。支持密码与有效期保护，已用空间和剩余额度一目了然，杜绝误删与意外超额费用。",
    points: [
      "支持大文件分片续传，弱网环境也能稳妥上传",
      "月度流量透明可控，耗尽自动暂停不乱扣费",
    ],
    icon: "file",
    primaryHref: "/products/files",
    primaryLabel: "了解文件分发",
  },
  {
    key: "text_bio",
    title: "加密文本与个人主页",
    summary: "防误触阅后即焚，主页改版随时预览。",
    detail:
      "文本支持纯文本、Markdown 与 JSON 检查，敏感凭据可开启单次阅读销毁；个人主页提供明暗两套主题，未发布前不影响线上访客浏览。",
    points: [
      "先确认后查看，避免聊天与邮件自动抓取误毁",
      "一键调整模块顺序，支持绑定个人品牌域名",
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
            <button
              key={item.key}
              id={`showcase-tab-${item.key}`}
              type="button"
              role="tab"
              aria-selected={isActive}
              aria-controls={`showcase-panel-${item.key}`}
              className={`dub-showcase-tab${isActive ? " is-active" : ""}`}
              onClick={() => setActiveKey(item.key)}
            >
              <span className="dub-showcase-indicator" aria-hidden="true" />
              <div className="dub-showcase-tab-head">
                <span className="dub-showcase-icon" aria-hidden="true">
                  <Icon name={item.icon} size="inline" />
                </span>
                <h3 className="dub-showcase-tab-title">{item.title}</h3>
              </div>
              <p className="dub-showcase-tab-sum">{item.summary}</p>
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
                      onClick={(e) => e.stopPropagation()}
                    >
                      <span className="lk-btn-label">{item.primaryLabel}</span>
                    </a>
                    {item.secondaryHref && item.secondaryLabel ? (
                      <a
                        href={item.secondaryHref}
                        className="lk-btn lk-btn-ghost lk-btn-sm"
                        tabIndex={isActive ? 0 : -1}
                        onClick={(e) => e.stopPropagation()}
                      >
                        <span className="lk-btn-label">{item.secondaryLabel}</span>
                      </a>
                    ) : null}
                  </div>
                </div>
              </div>
            </button>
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
