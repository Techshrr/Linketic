# 09 · 小范围验收与正式开放清单

> **适用版本**：Linketic v1.6.1\
> **前提条件**：已完成安装、首位管理员登录与基础烟雾验证  
> **操作账号**：站长本人 + 法务/业务负责人  
> **目标机器**：浏览器 + 服务器（执行 `release-gate`）  
> **是否停机**：否  
> **是否产生外部写入**：否（清单核对阶段）  
> **预计耗时**：20–30 分钟

> **放行红线**：法律页返回 HTTP 200 或显示「审签准备中」**不等于**已完成法务审签！**严禁**填入假主体、假价格、虚假凭据或修改门禁脚本骗取通过。

---

## 1. 三档开放清单（完整版见 [go-live-checklist.md](go-live-checklist.md)）

系统发布门禁（`linketic-cli release-gate`）按**三个阶段**给出独立判定：
1. **仅自用验收**：仅限站长自己或内部小范围验证，关闭真实邮件、真实收款与外部发布。
2. **对外开放免费服务**：须补齐真实域名与 HTTPS、真实发信、扫描风控、正式品牌标识及审签发布的 9 份法律文本。
3. **对外开放付费营业**：在前两档全通过的基础上，额外补齐定价正式审批、Stripe 正式账号/Webhook/税务/退款流程及压测灾备证明。

---

## 2. 九份法律文本逐项核对（位于 `product/legal/*.md` 与后台 `/settings/legal`）

当前默认均为**简体中文审阅草案**（含 `{{变量}}` 占位符）。**正式对外开放前，必须逐份填写主体信息、由法务审签并通过后台「正式发布」生成不可变快照**；含 `{{...}}` 未解析变量时系统强制拦截 `400` 拒绝发布。

| # | 文档标识 | 中文标题 | 必确认关键字段 | 验证访问路径 |
| --- | --- | --- | --- | --- |
| 1 | `terms` | 服务条款 | `operator`、`address`、`eligibility`、`jurisdiction_terms`、`support`、`effective_date`、`version` | `/legal/terms` |
| 2 | `privacy` | 隐私政策 | `operator`、`address`、`privacy_contact`、`purpose_basis_table`、`rights_process`、`vendor_register`、`children_terms`、`effective_date`、`version` | `/legal/privacy` |
| 3 | `aup` | 可接受使用政策 | `operator`、`abuse_url`、`appeal_url`、`limits_url`、`effective_date`、`version` | `/legal/aup` |
| 4 | `abuse` | 滥用与违规举报政策 | `operator`、`abuse_contact`、`abuse_url`、`appeal_url`、`regional_notice`、`effective_date`、`version` | `/legal/abuse` |
| 5 | `billing` | 计费与退款政策 | `operator`、`billing_contact`、`pricing_url`、`refund_rules`、`refund_window`、`downgrade_terms`、`effective_date`、`version` | `/legal/billing` |
| 6 | `cookies` | Cookie 与存储说明 | `operator`、`privacy_contact`、`cookie_inventory`、`preferences_url`、`effective_date`、`version` | `/legal/cookies` |
| 7 | `dpa` | 数据处理协议（DPA） | `operator`、`customer`、`contract_reference`、`processing_schedule`、`vendor_register`、`incident_terms`、`audit_terms`、`effective_date`、`version` | `/legal/dpa` |
| 8 | `retention` | 数据保留与删除政策 | `operator`、`privacy_contact`、`privacy_url`、`retention_table`、`effective_date`、`version` | `/legal/retention` |
| 9 | `sla` | 服务可用性说明（SLA） | `operator`、`customer`、`contract_reference`、`service_scope`、`service_targets`、`measurement_rules`、`credit_rules`、`effective_date`、`version` | `/legal/sla` |

![官网法律中心审签准备中脱敏截图](../assets/previews/www-legal-terms-1440.png)

---

## 3. 五档套餐默认权益参考（来源：`product/plans.json`）

> 正式开售前必须由业务负责人确认价格并完成审批（置 `published_at`）。以下金额均为草案参考值，后台 `/settings/plans` 可查看或调整。

| 档位 | 短链/资源上限 | 总存储 | 单文件上限 | 月流量 | 自定义域 | Bio 主页 | 统计保留 | 席位 | API RPM | 智能路由 | 去品牌 | CSV 批量 | 草案参考价（月） |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `free` | 50 | 1 GB | 25 MB | 10 GB | 0 | 1 | 30 天 | 1 | 10 | 否 | 否 | 否 | ¥0 / $0 |
| `lite` | 1,000 | 20 GB | 200 MB | 200 GB | 2 | 3 | 365 天 | 1 | 60 | 否 | 是 | 否 | ¥39 / $6 |
| `pro` | 10,000 | 200 GB | 2 GB | 2 TB | 10 | 20 | 1,095 天 | 5 | 300 | 是 | 是 | 否 | ¥129 / $19 |
| `business` | 100,000 | 1 TB | 5 GB | 10 TB | 50 | 不限 | 1,095 天 | 20 | 1,200 | 是 | 是 | 是 | ¥499 / $69 |
| `enterprise` | 定制 | 定制 | 定制 | 定制 | 定制 | 定制 | 定制 | 定制 | 定制 | 是 | 是 | 是 | 联系定制 |

---

## 4. 生产切换验证窗口与撤回步骤（演练模板）

1. **切换前**：确认完成完整备份并校验 `backup-manifest.json` 与 `db.dump` 可读；确认旧 DNS 记录 TTL 已提前调低（如 300 秒）。
2. **受控切换**：放行目标域名 → 执行 `linketicctl release-gate`（Docker 部署执行 `bash ./docker-ctl.sh release-gate --mode all`，自动传入 `--root /app --deploy-mode docker`；加 `--json` 时 stdout 保持纯 JSON、阻断摘要走 stderr） → 启动并核对 `/livez`、`/readyz`、`/api/v1/meta`。
3. **验证窗口（建议 30 分钟）**：走完官网加载、注册/登录、建空间、短链创建/302/暂停、文件上传/下载、导出申请、后台登录与邮件/统计检查。
4. **撤回条件与动作**：若出现 5xx 持续 > 1%、核心登录/跳转故障或数据异常，立即将 DNS 切回原目标或执行 [12 · 回滚步骤](12-upgrade-and-rollback.md)，并保留现场脱敏日志供排查。
