import { useState } from "react";
import { Icon } from "@linketic/ui";

type RoleKey = "owner" | "admin" | "member" | "viewer";

const ROLES: ReadonlyArray<{
  key: RoleKey;
  label: string;
  summary: string;
  perms: readonly string[];
}> = [
  {
    key: "owner",
    label: "所有者",
    summary: "持有空间归属权与账单管理权，负责转让所有权与高敏变更。",
    perms: ["账单、套餐与发票", "域名与全部成员", "短链、文件与主页", "完整审计与统计导出"],
  },
  {
    key: "admin",
    label: "管理员",
    summary: "负责日常品牌域名接入、成员邀请移出及资产目录规范。",
    perms: ["域名校验与证书跟踪", "成员邀请与角色调整", "短链、文件与主页", "审计查询与统计导出"],
  },
  {
    key: "member",
    label: "成员",
    summary: "面向运营与研发执行同事，专注创建与维护业务链接和资料。",
    perms: ["创建与编辑短链/文本", "上传文件与启停外链", "编辑主页草稿", "不可管理账单或成员"],
  },
  {
    key: "viewer",
    label: "只读",
    summary: "面向数据分析或法务协同，仅开放查询与复盘，杜绝误改误发。",
    perms: ["查阅链接与状态", "查看访问统计趋势", "导出权限内报表", "不可创建或修改资产"],
  },
];

/**
 * 团队协作方案首屏右侧的「成员交接前后」对比蓝图与角色权限切换视图
 */
export function TeamHandoverDemo() {
  const [stage, setStage] = useState<"before" | "after">("after");
  const [activeRole, setActiveRole] = useState<RoleKey>("admin");
  const roleInfo = ROLES.find((item) => item.key === activeRole) ?? ROLES[0]!;

  return (
    <aside className="team-blueprint" aria-label="成员交接前后与角色权限演示">
      <div className="ph-demo-head">
        <span className="ph-demo-title">空间成员交接 · 资产归属演示</span>
        <div className="ph-seg ph-seg-compact" role="group" aria-label="切换交接状态">
          <button
            type="button"
            className="ph-seg-btn"
            aria-pressed={stage === "before"}
            onClick={() => setStage("before")}
          >
            交接前
          </button>
          <button
            type="button"
            className="ph-seg-btn"
            aria-pressed={stage === "after"}
            onClick={() => setStage("after")}
          >
            移出后
          </button>
        </div>
      </div>

      <div className="team-handover-grid" key={stage}>
        <div className="team-handover-col">
          <span className="ph-meta-label">成员访问权限</span>
          <div className="team-member-row">
            <strong>陈岚（原执行成员）</strong>
            <span className={`site-tag ${stage === "before" ? "site-tag-ok" : "site-tag-danger"}`}>
              {stage === "before" ? "活跃成员" : "已移出空间"}
            </span>
          </div>
          <p className="team-handover-note">
            {stage === "before"
              ? "可创建与维护市场活动短链，使用个人作用域密钥调用 API。"
              : "登录会话与个人 API 密钥立即失效，无法再改动或查看空间资源。"}
          </p>
        </div>

        <div className="team-handover-col is-preserved">
          <span className="ph-meta-label">团队空间资产</span>
          <div className="team-asset-list">
            <span><Icon name="domain" size={14} /> <code className="lk-mono">go.yourbrand.com</code></span>
            <span><Icon name="url" size={14} /> 活动短链与动态二维码</span>
            <span><Icon name="file" size={14} /> 客户交付包与审计日志</span>
          </div>
          <p className="team-handover-note is-ok">
            {stage === "before"
              ? "所有资产归属团队工作空间，不挂靠在个人账号名下。"
              : "公开短链、二维码与文件链接照常可用，历史审计记录完整保留。"}
          </p>
        </div>
      </div>

      <div className="team-role-strip">
        <div className="team-role-tabs" role="tablist" aria-label="查看角色权限边界">
          {ROLES.map((item) => (
            <button
              key={item.key}
              type="button"
              role="tab"
              aria-selected={activeRole === item.key}
              className={`team-role-tab${activeRole === item.key ? " is-active" : ""}`}
              onClick={() => setActiveRole(item.key)}
            >
              {item.label}
            </button>
          ))}
        </div>
        <div className="team-role-detail" key={roleInfo.key}>
          <p>{roleInfo.summary}</p>
          <ul>
            {roleInfo.perms.map((perm) => (
              <li key={perm}>{perm}</li>
            ))}
          </ul>
        </div>
      </div>
    </aside>
  );
}
