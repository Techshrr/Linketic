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
      "只需在域名解析控制台添加一条验证记录和一条子域名 CNAME 记录（例如 go.yourbrand.com），全程只需几分钟，且完全不改动您的主站或企业邮箱解析。验证通过后系统自动签发 HTTPS 证书并持续跟踪续期提醒。",
  },
  {
    id: "dynamic-qr",
    question: "已经印在海报或包装上的二维码，后期还能修改跳转链接吗？",
    answer:
      "完全可以。Linketic 的短链与二维码采用动态跳转机制，活动变更、落地页升级或链接到期时，在控制台修改目标地址即可立即生效（通过安全检测后自动恢复），已印刷的物料和二维码无需重印。",
  },
  {
    id: "file-sharing",
    question: "上传和分享大文件给客户下载方便吗？能设访问密码和有效期吗？",
    answer:
      "非常方便。大文件支持分片直传与中断续传，单文件最高支持 5 GB。您可以为公开下载链接设置访问密码、有效期与下载次数上限，并可随时一键暂停外链而不必删除原始文件，确保客户资料可控安全。",
  },
  {
    id: "burn-security",
    question: "敏感资料、口令或内部交接文本用「阅后即焚」有多安全？",
    answer:
      "所有文本内容加密保存。开启「阅后即焚」后，访客需先通过确认页面点击一次查看，避免聊天工具或邮件自动抓取误毁内容；首次阅读后服务端立即永久抹除密文，链接随之失效，适合交付一次性口令或交接说明。",
  },
  {
    id: "payment-renewal",
    question: "支持支付宝和微信支付吗？升级套餐或提前续费怎么计算？",
    answer:
      "我们支持支付宝、微信支付等便捷方式按月或按年订阅，年付最高立省 20%。升级套餐会即刻生效并解锁更高配额；同档位提前续费将从当前到期日自动顺延剩余有效期，不会浪费已购时长。",
  },
  {
    id: "team-collab",
    question: "多人团队协作如何分工？成员变动会影响已有链接和文件吗？",
    answer:
      "空间支持所有者、管理员、成员与只读四种角色，您可以按项目或部门精细授权。所有短链、文件、主页与域名均归属团队空间而非个人账号；成员离职移出后，其访问权限与密钥同步失效，团队资产完整保留。",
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
