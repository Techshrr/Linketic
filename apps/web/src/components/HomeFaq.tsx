import { useState } from "react";
import { ChevronDown } from "@linketic/ui";

interface FaqItem {
  id: string;
  question: string;
  answer: string;
}

const FAQ_ITEMS: readonly FaqItem[] = [
  {
    id: "domain-dns",
    question: "绑定自有域名需要哪些 DNS 步骤？会影响原有主站吗？",
    answer:
      "系统为每个空间生成独立的 TXT 所有权验证令牌，并指引将子域名 CNAME 指向区域接入目标。验证通过后再进入证书签发流程；不会要求删除主站根记录或现有邮件 MX 记录，配置变更前可先核对影响预览。",
  },
  {
    id: "scan-pause",
    question: "新建或修改短链后为什么需要先通过安全审核？",
    answer:
      "为防范钓鱼、恶意跳转与滥用传播，所有新建短链以及修改目标网址的变更都会先停发并进入安全审核，通过后再恢复对外跳转；期间可随时在控制台查看状态或暂停访问，无需更换已印刷的二维码。",
  },
  {
    id: "file-separation",
    question: "文件对象与公开分享链接为什么要分开管理？",
    answer:
      "文件托管在私有对象存储中，通过完整性校验与安全扫描后才会允许创建公开分享链接。您可以随时撤回或暂停公开链接而保留原文件对象；未被引用的文件可彻底清理并归还存储额度。",
  },
  {
    id: "burn-password",
    question: "阅后即焚文本和访问密码能阻止内容被保存吗？",
    answer:
      "阅后即焚文本先展示确认页以防邮件预取器误消费，首次主动确认后仅返回一次明文并抹除密文；访问密码授权按资源隔离并随改密或暂停立即失效。但需要说明的是，任何线上交付都无法阻止接收者本地复制或截图留存。",
  },
  {
    id: "analytics-utc",
    question: "访问统计按什么时区口径计算？是否包含机器人流量？",
    answer:
      "月度创建、出口流量与统计汇总窗口均以 UTC 自然月与 RFC 3339 UTC 时间为基准，页面会明确标示更新时间与估算口径，并支持切换是否排除常见机器人与预取请求。",
  },
  {
    id: "team-roles",
    question: "团队成员离职后，之前创建的链接和凭证会怎样？",
    answer:
      "空间区分所有者、管理员、成员与只读四种角色。所有链接、文件与域名归属工作空间而非个人；移除成员后，其旧会话与相应凭证会同步失效，不会丢失团队资产，关键变更均记入空间审计记录。",
  },
];

export function HomeFaq() {
  const [openId, setOpenId] = useState<string | null>(FAQ_ITEMS[0]?.id ?? null);

  return (
    <div className="cream-faq-list">
      {FAQ_ITEMS.map((item) => {
        const isOpen = openId === item.id;
        const panelId = `home-faq-panel-${item.id}`;
        const buttonId = `home-faq-btn-${item.id}`;

        return (
          <div key={item.id} className="cream-faq-item" data-open={isOpen ? "true" : "false"}>
            <h3 className="cream-faq-heading">
              <button
                id={buttonId}
                type="button"
                className="cream-faq-trigger"
                aria-expanded={isOpen}
                aria-controls={panelId}
                onClick={() => setOpenId((prev) => (prev === item.id ? null : item.id))}
              >
                <span>{item.question}</span>
                <ChevronDown
                  size={18}
                  strokeWidth={1.8}
                  className="cream-faq-chevron"
                  aria-hidden="true"
                />
              </button>
            </h3>
            <div
              id={panelId}
              role="region"
              aria-labelledby={buttonId}
              className="cream-faq-panel"
              data-open={isOpen ? "true" : "false"}
            >
              <div className="cream-faq-panel-inner">
                <p>{item.answer}</p>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
