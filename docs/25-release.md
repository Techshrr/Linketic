# 25　上线前决策与放行清单

以下变量不阻塞本地开发。默认使用虚构域、服务替身、无外发、无真实收款，所有生产决策不代用户确认。

| 批次 | 需负责人提供或审批 | 未确认时 |
|---|---|---|
| 品牌 | 正式产品名、Logo/图标源文件、域名所有权、哪些旧主机永不重用、历史路由处置 | 保留文字标和 .test 示例 |
| 经营与条款 | 签约主体、地址、适用地区、年龄、联系方式、保留周期、退款条件、跨境与企业合同 | 法律草案仅开发环境可见 |
| 账号 | 分环境 Google client ID 与授权来源、GitHub 回调与密钥、员工 IdP、恢复流程 | 测试提供方且真实入口关闭 |
| 风控 | 商业 URL 检测授权、内容扫描、举报响应人、人工复核流程 | 禁开放外部真实发布 |
| 基础设施 | 区域、CDN、托管、主从、对象私有桶、备份、DNS、TLS、密钥轮换 | 不开客户自定义域或跨区 |
| 通知 | 已验证发件身份、退信、投诉、回复地址、抑制和中文邮件签样 | 只允许本地测试邮箱 |
| 商业 | 生效套餐、价格、币种、税务、获批支付方式、合同与退款权限 | 不展示购买按钮，不收款 |
| 运维 | 监控值班、演练记录、恢复证明、事故联络人、回滚版本 | 停留在测试环境 |

## 发布申请表

每次候选版本填写提交和镜像摘要、变更范围、地区、迁移、禁用能力、已通过证据、未测事项、剩余风险、影响用户、恢复步骤和负责人。必须注明 staging 实测结果、真实沙箱与模拟差异、灰度时间、停止信号和下一次检查。上线由用户单独批准，本包不授予上线或修改真实账户权限。

## Linketic 长期分支规则（每批必做）

1. **唯一长期分支是 `main`**。开发分支仅在当前批次临时使用。所有发布、打 Tag 和部署均以已合并且通过验证的 `main` 提交为准。
2. **每批合并后全量清理非 `main` 分支**：切回并同步 `main`，枚举本项目全部本地分支和 GitHub 远端分支。清理所有非 `main` 分支，不限创建者、名称、用途、年份或是否属于本批 PR。不得保留开发、修复、发布、备份或归档分支。保留历史 Tag、Release 与提交历史。
3. **删除前核对与安全保护**：删除前核对分支最新提交及工作区，确认工作已合入或有等效合并证据。若发现未合并的独有改动、未提交文件或仍在使用的工作树，先保护工作并解决冲突，不得以强删丢失成果。清理受阻时明确列出剩余分支及原因，标记本批尚未收尾，不得默认豁免。
4. **清理后命令核验与硬收尾标准**：清理后运行 `git fetch origin --prune`，使用 `git branch --show-current`、`git for-each-ref --format='%(refname:short)' refs/heads/` 和 `git ls-remote --heads origin` 核验。当前分支、本地分支列表、远端分支列表必须分别为 `main`、仅 `main`、仅 `refs/heads/main`。确认本地与远端 `main` 完整 SHA 一致，将结果写进交付报告。任何额外分支都算未完成。

## 参考依据

- [Google 凭证验证](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token)、[FedCM](https://developers.google.com/identity/gsi/web/guides/fedcm-migration)、[退出](https://developers.google.com/identity/gsi/web/guides/automatic-sign-in-sign-out)、[Google 按钮](https://developers.google.com/identity/branding-guidelines)
- [GitHub OAuth](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps)、[邮箱](https://docs.github.com/en/rest/users/emails)、[用户身份](https://docs.github.com/en/rest/users/users)
- [OWASP 认证](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html)、[重置密码](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html)、[多租户](https://cheatsheetseries.owasp.org/cheatsheets/Multi_Tenant_Security_Cheat_Sheet.html)、[文件](https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html)
- [WCAG](https://www.w3.org/TR/WCAG22/)、[OpenAPI](https://spec.openapis.org/oas/v3.1.0.html)、[Go 代码生成](https://github.com/oapi-codegen/oapi-codegen)、[Redis](https://redis.io/docs/latest/develop/pubsub/)
- [商业网址检测](https://developers.google.com/safe-browsing)、[R2 预签名](https://developers.cloudflare.com/r2/api/s3/presigned-urls/)、[Cloudflare 主机](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/domain-support/hostname-validation/)、[Caddy](https://caddyserver.com/docs/modules/caddy.storage.redis)
- [Stripe 微信](https://docs.stripe.com/payments/wechat-pay)、[支付宝](https://docs.stripe.com/payments/alipay)、[回调](https://docs.stripe.com/webhooks)、[SES 事件](https://docs.aws.amazon.com/ses/latest/dg/monitor-using-event-publishing.html)
- [个人信息保护法](https://www.cac.gov.cn/2021-08/20/c_1631050028355286.htm)、[数据跨境流动规定](https://www.cac.gov.cn/2024-03/22/c_1712776611775634.htm)、[GDPR](https://eur-lex.europa.eu/eli/reg/2016/679/oj/eng)
