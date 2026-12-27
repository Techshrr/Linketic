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
      "支持自定义别名、访问密码、过期时间与一键暂停恢复。修改目标网址后自动重新触发安全审核，通过即恢复跳转，全程完整记录空间审计日志。",
    points: [
      "导出前本地解码核验，防止错印错链",
      "到期自动切换说明页，杜绝死链报错",
    ],
    icon: "url",
    primaryHref: "/products/links",
    primaryLabel: "了解短网址",
  },
  {
    key: "files",
    title: "受控文件对象解耦",
    summary: "撤回公开外链，不丢私有原文件。",
    detail:
      "文件托管于私有对象存储，经分片直传、SHA-256 校验与安全扫描后方可生成公开链接。已用容量与上传预占额度分离显示，防止误删与超额扣费。",
    points: [
      "支持大文件分片续传，降低弱网失败成本",
      "月度出口流量按 UTC 统计，耗尽自动停发",
    ],
    icon: "file",
    primaryHref: "/products/files",
    primaryLabel: "了解文件分发",
  },
  {
    key: "text_bio",
    title: "加密文本与个人主页",
    summary: "单次确认防误毁，草稿与线上严格隔离。",
    detail:
      "文本支持纯文本、Markdown 与 JSON 校验，并启用确认页防止邮件预取误毁密文；个人主页内置浅色/深色双主题，发布前不影响线上访客。",
    points: [
      "阅后即焚仅首次主动确认解密一次即抹除",
      "支持键盘排序、私有域名与隐藏平台标识",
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
