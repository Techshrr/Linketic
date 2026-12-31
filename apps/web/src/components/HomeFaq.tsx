import { useState } from "react";
import { ChevronDown } from "@linketic/ui";

interface FaqItem {
  id: string;
  question: string;
  answer: string;
}

const FAQ_ITEMS: readonly FaqItem[] = [
  {
    id: "brand-domain",
    question: "如何绑定自己的品牌短链域名？配置复杂吗？",
    answer:
      "只需在域名解析控制台添加一条 TXT 验证记录和一条子域名 CNAME 记录（例如 go.yourbrand.com），全程只需几分钟，且完全不改动您的主站解析或企业邮箱 MX 记录。验证通过后系统自动签发 HTTPS 证书并持续跟踪续期提醒。",
  },
  {
    id: "dynamic-qr",
    question: "已经印在海报或包装上的二维码，后期还能修改跳转链接吗？",
    answer:
      "完全可以。Linketic 的短链与二维码采用动态 302 跳转机制，活动换场、落地页升级或链接到期时，在控制台修改目标地址并通过安全检测即可自动生效，已印刷的线下海报、易拉宝与包装物料无需重印。",
  },
  {
    id: "file-sharing",
    question: "上传和分享大文件给客户下载方便吗？能设访问密码和有效期吗？",
    answer:
      "非常方便。大文件支持分片直传与客户端断点续传，单文件最高支持 5 GB。您可以为公开下载链接配置访问密码、有效期与下载上限，并随时一键暂停外链而不必删除原始文件，月度流量耗尽时自动停发绝不产生计划外扣费。",
  },
  {
    id: "burn-security",
    question: "敏感资料、口令或内部交接文本用「阅后即焚」有多安全？",
    answer:
      "所有文本内容均在服务端加密留存。开启「阅后即焚」后，访客需先在确认页面主动点击查看，彻底避免聊天软件或企业邮件安全网关自动预取导致误毁；首次阅读后服务端原子抹除密文，链接随之永久失效，适合交付一次性口令与运维交接说明。",
  },
  {
    id: "payment-renewal",
    question: "支持支付宝和微信支付吗？升级套餐或提前续费怎么计算？",
    answer:
      "支持支付宝、微信支付等便捷方式按月或按年订阅，年付优惠比例以定价页实时显示为准。升级套餐会即刻生效并解锁更高配额与席位；同档位提前续费将从当前到期日自动向后顺延剩余有效期，不会浪费已购时长。",
  },
  {
    id: "team-collab",
    question: "多人团队协作如何分工？成员变动会影响已有链接和文件吗？",
    answer:
      "工作空间内置所有者、管理员、成员与只读四种角色，您可以按项目或部门精细授权。所有短链、文件、主页与品牌域名均归属团队空间而非个人账号；成员离职移出后，其访问权限、会话与个人 API 凭证同步失效，历史资产与最长 3 年审计记录完整保留。",
  },
];

export function HomeFaq() {
  const [openId, setOpenId] = useState<string | null>(FAQ_ITEMS[0]?.id ?? null);

  return (
    <div className="cream-faq-list open-faq-list">
      {FAQ_ITEMS.map((item) => {
        const isOpen = openId === item.id;
        const panelId = `home-faq-panel-${item.id}`;
        const buttonId = `home-faq-btn-${item.id}`;

        return (
          <div key={item.id} className="cream-faq-item open-faq-item" data-open={isOpen ? "true" : "false"}>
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
