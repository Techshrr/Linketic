import { useState, type ReactNode } from "react";
import { ChevronDown, ChevronUp } from "../icons";
import { Button } from "./Button";
import { InlineCopyLink } from "./CopyField";
import { StatusBadge, type StatusTone } from "./StatusBadge";
import { cn } from "../utils/cn";

export type DomainDnsCategory = "ownership" | "routing" | "dcv";

export type DomainWizardStatus =
  | "pending"
  | "verified"
  | "issuing"
  | "active"
  | "paused"
  | "error"
  | "detaching"
  | "released";

export interface DomainDnsRecord {
  id: string;
  /** 区分平台所有权验证、流量指向与证书签发 DCV 三类记录 */
  category: DomainDnsCategory;
  type: "TXT" | "CNAME" | "A" | "AAAA" | "CAA";
  name: string;
  value: string;
  /** 可选当前核验状态 */
  verified?: boolean;
  /** 未通过时的详细复查原因（例如 CNAME 冲突、TXT 不符、CAA 限制） */
  reason?: string;
}

export interface DomainWizardProps {
  /** 展示用域名（Unicode 写法） */
  domain: string;
  /** 可选 Punycode/ASCII 写法（若与 domain 不同则并列显示） */
  asciiDomain?: string;
  purposeLabel?: string;
  status: DomainWizardStatus;
  /** 整体状态原因或最近一次复查说明 */
  statusReason?: string;
  /** 可选证书到期时间说明 */
  validUntil?: string;
  /** 可选路由配置提示（如支持 CNAME 指向目标或根域 A 记录展平） */
  routingHint?: string;
  /** DNS 记录清单 */
  records: readonly DomainDnsRecord[];
  /** 验证截止时间或下次复查时间说明 */
  scheduleNote?: string;
  /** 默认是否展开 DNS 原值详情 */
  defaultExpanded?: boolean;
  checking?: boolean;
  checkDisabled?: boolean;
  checkLabel?: string;
  onCheckNow?: () => void | Promise<void>;
  footerActions?: ReactNode;
  className?: string;
}

const STATUS_META: Record<
  DomainWizardStatus,
  { label: string; tone: StatusTone; icon: "ok" | "warn" | "danger" | "pending" | "paused" | "info" }
> = {
  pending: { label: "待验证 DNS", tone: "warn", icon: "pending" },
  verified: { label: "所有权已验证", tone: "brand", icon: "ok" },
  issuing: { label: "证书签发中", tone: "brand", icon: "pending" },
  active: { label: "已生效", tone: "ok", icon: "ok" },
  paused: { label: "已暂停", tone: "neutral", icon: "paused" },
  error: { label: "验证异常", tone: "danger", icon: "danger" },
  detaching: { label: "正在解除", tone: "warn", icon: "pending" },
  released: { label: "已释放", tone: "neutral", icon: "info" },
};

const CATEGORY_LABEL: Record<DomainDnsCategory, string> = {
  ownership: "平台所有权验证",
  routing: "流量指向（CNAME）",
  dcv: "证书签发校验（DCV）",
};

export function DomainWizard({
  domain,
  asciiDomain,
  purposeLabel,
  status,
  statusReason,
  validUntil,
  routingHint,
  records,
  scheduleNote,
  defaultExpanded = true,
  checking = false,
  checkDisabled = false,
  checkLabel = "立即复查 DNS",
  onCheckNow,
  footerActions,
  className,
}: DomainWizardProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const meta = STATUS_META[status];
  const showAscii = Boolean(asciiDomain && asciiDomain.toLowerCase() !== domain.toLowerCase());

  return (
    <section className={cn("lk-domain-wizard", className)} aria-label={`域名绑定向导：${domain}`}>
      <header className="lk-dw-head">
        <div className="lk-dw-identity">
          <div className="lk-dw-title-row">
            <h3 className="lk-dw-domain">{domain}</h3>
            {purposeLabel ? <span className="lk-dw-purpose">{purposeLabel}</span> : null}
          </div>
          {showAscii ? (
            <p className="lk-dw-ascii lk-mono">ASCII 写法：{asciiDomain}</p>
          ) : null}
          <div className="lk-dw-status-row">
            <StatusBadge
              tone={meta.tone}
              icon={meta.icon}
              label={meta.label}
              reason={statusReason}
            />
            {validUntil ? (
              <span className="lk-dw-meta-pill lk-tabular">证书到期：{validUntil}</span>
            ) : null}
          </div>
        </div>

        <div className="lk-dw-head-actions">
          {onCheckNow ? (
            <Button
              variant="primary"
              size="sm"
              pending={checking}
              disabled={checkDisabled}
              loadingLabel="正在复查…"
              onClick={() => {
                void onCheckNow();
              }}
            >
              {checkLabel}
            </Button>
          ) : null}
          <button
            type="button"
            className="lk-btn lk-btn-secondary lk-btn-sm"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            <span>{expanded ? "收起 DNS 记录" : "展开 DNS 记录"}</span>
            {expanded ? (
              <ChevronUp size={15} strokeWidth={2} aria-hidden="true" />
            ) : (
              <ChevronDown size={15} strokeWidth={2} aria-hidden="true" />
            )}
          </button>
        </div>
      </header>

      {scheduleNote ? <p className="lk-dw-note">{scheduleNote}</p> : null}

      {expanded ? (
        <div className="lk-dw-body">
          <p className="lk-dw-tip">
            请在 DNS 服务商处添加以下记录，切勿删除现有的邮件 MX 或主站根记录。
            {routingHint ? <span className="lk-dw-routing-hint">{routingHint}</span> : null}
          </p>

          {records.length === 0 ? (
            <p className="lk-dw-empty">当前暂无需要配置的 DNS 记录。</p>
          ) : (
            <div className="lk-dw-table-wrap">
              <table className="lk-dw-table">
                <thead>
                  <tr>
                    <th scope="col">用途 / 类型</th>
                    <th scope="col">主机记录</th>
                    <th scope="col">记录值</th>
                    <th scope="col" className="lk-dw-col-status">状态</th>
                  </tr>
                </thead>
                <tbody>
                  {records.map((rec) => {
                    const badgeTone: StatusTone = rec.verified ? "ok" : rec.reason ? "danger" : "warn";
                    const badgeIcon = rec.verified ? "ok" : rec.reason ? "danger" : "pending";
                    const badgeLabel = rec.verified ? "已通过" : rec.reason ? "需处理" : "待检测";

                    return (
                      <tr key={rec.id} data-verified={rec.verified ? "true" : undefined}>
                        <td>
                          <div className="lk-dw-record-meta">
                            <span className="lk-dw-cat">{CATEGORY_LABEL[rec.category]}</span>
                            <span className="lk-dw-type lk-mono">{rec.type}</span>
                          </div>
                        </td>
                        <td>
                          <InlineCopyLink
                            value={rec.name}
                            ariaLabel={`复制 ${rec.name} 主机记录`}
                          />
                        </td>
                        <td>
                          <InlineCopyLink
                            value={rec.value}
                            ariaLabel={`复制 ${rec.name} 记录值`}
                          />
                          {rec.reason ? (
                            <p className="lk-dw-record-reason" role="status">
                              复查原因：{rec.reason}
                            </p>
                          ) : null}
                        </td>
                        <td className="lk-dw-col-status">
                          <StatusBadge tone={badgeTone} icon={badgeIcon} label={badgeLabel} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {footerActions ? <div className="lk-dw-footer">{footerActions}</div> : null}
        </div>
      ) : null}
    </section>
  );
}
