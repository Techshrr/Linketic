# 16　HTTP 契约与开发者接口

contracts/openapi.yaml 为管理 API 的 3.1 源，operations.csv 可按权限、阶段、operationId 查找。服务器路径 /api/v1，各区域由同源反代或开发者 API 域提供。员工路由仅通过独立受保护的员工入口。访客 HTTP 见 15，支付、邮件入站见 18、19。公共域绝不挂管理 API。

## 请求

- 内容 application/json，UTF-8，常规上限 1 MiB。上传走对象存储。路径 UUID，workspace 用 /workspaces/{wid}，不再依赖 X-Workspace-Id。时间 RFC 3339 UTC。金额整型最小货币单位，字节整数。游标为与权限、筛选及排序绑定的不透明字符串。默认 20，最大 100，按 updated_at DESC,id DESC 稳定翻页，末页 next_cursor 为 null。
- 普通浏览器请求依赖同源会话，所有写入包括匿名认证需从 bootstrap 拿到预会话 CSRF。文档中 CSRF 标为可选是为独立 Bearer 客户端留出通道，浏览器写入必须传。Authorization: Bearer 仅适用于显式 scope 操作，禁止混用。公共 social/start 的 link 意图另需登录与提权。所有非 GET 操作用 Idempotency-Key，建议 UUID。按主体含区域和空间、操作含对象、键及规范请求摘要处理，同键异体 409；窗口 24 小时，关键账务按业务键长久唯一。不得缓存可重放的口令、会话、一次性凭证或密钥。一次性响应重试显示已完成，密钥丢失须轮换。
- 资源、草稿、域名读取同时返回强 ETag，例如 "7"。变更携带 If-Match，缺失 428，不匹配 412，并返回可安全刷新的最新版本。生成器支持 PATCH 的缺省和 null 三态必须实测。服务端拒绝多余字段和重复的安全敏感键；Zod 仅做体验层。
- 200 为已处理，201 为创建成功，202 返回 Job 并按 1、2、4 秒退避后每 10 秒查询。任务状态 queued、running、succeeded、failed、cancelled；导出链接短时授权，完成时仍需鉴权。每次返回 X-Request-Id，受保护内容 no-store。

| HTTP | code 示例 | 客户端处理 |
|---|---|---|
| 400 / 422 | malformed_request、validation_error、invalid_window、invalid_variant | 定位到字段并保留输入 |
| 401 / 403 | session_expired、step_up_required、forbidden、feature_disabled | 安全回跳、再验证或显示权限说明 |
| 404 / 410 | not_found、ticket_expired、already_consumed | 不越权说明，允许重新申请 |
| 409 | slug_taken、idempotency_conflict、last_owner、quota_exceeded、domain_in_use | 展示可执行的替代方案 |
| 412 / 428 | version_conflict、version_required | 重读版本并对比 |
| 413 / 429 | file_too_large、rate_limited | 告知上限或 Retry-After |
| 503 | temporarily_unavailable、policy_stale | 显示中断原因，仅幂等请求自动退避 |

错误码保持稳定，面向用户的标题、详情和字段错误统一输出简体中文。第三方错误转换为安全中文提示。Problem Details 响应包含 type、title、status、code、request_id，errors 按字段路径映射安全文案，不拼 SQL、第三方原始错误或敏感值。API 配额按空间所有密钥共享的每分钟桶，另加每密钥上限。密钥随机生成，显示前缀与末次使用，限制有效期、最小权限、可撤销与轮换。默认只读。开发者文档用 contracts/examples 的合成数据。

## 同步与演进

M0 固定 openapi-typescript 与 openapi-fetch。Go 端以兼容 3.1 的 oapi-codegen 版本试生成 Chi 路由和模型，先验证 oneOf、联合空值和 if/then。若生成器不保留业务语义，保留源契约并补服务端独立校验和对应反例；必要时只对生成器生成兼容副本，禁止修改源来迁就代码生成。每次在 CI 运行 qa/validate.py、SDK 编译、服务端请求响应往返和 breaking diff。增量字段可选，移除或修改已有语义需 /v2 与迁移期。standalone JSON Schema 由组件及其可达引用导出，保留 $defs。修改后运行 qa/export.py 再校验。
