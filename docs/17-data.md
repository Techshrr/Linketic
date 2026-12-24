# 17　存储关系、事务与清理

db/postgres/001_core.sql 是新区域首个 Goose 迁移，002_plans.sql 导入草案版套餐，禁用于已有业务库。所有领域 ID 由应用生成 UUIDv7，固定测试与套餐 ID 也是合法 UUID。不启用依赖云厂商的扩展。主库 UTC。表级字段字典见 db/catalog.md。

~~~mermaid
erDiagram
 USERS ||--o{ MEMBERS : joins
 WORKSPACES ||--|{ MEMBERS : includes
 WORKSPACES ||--o{ RESOURCES : owns
 RESOURCES ||--o{ ADDRESSES : resolves
 DOMAINS ||--o{ ADDRESSES : hosts
 WORKSPACES ||--o{ UPLOADS : starts
 UPLOADS ||--o| FILES : yields
 FILES o|--o{ RESOURCES : serves
 RESOURCES ||--o{ REVISIONS : records
 WORKSPACES ||--o{ SUBSCRIPTIONS : pays
~~~

### 关键事务

| 行为 | 锁与原子写入 | 外部动作 |
|---|---|---|
| 激活 | 验证 token、邮箱与主体，唯一激活、用户、个人空间、owner、政策记录、outbox | 发一次欢迎邮件 |
| 分配短码 | 锁空间额度、查域状态、写资源与 addresses、预占、扫描事件 | 扫描返回校验版本，旧结果丢弃 |
| 核销与停用 | 以资源行锁与条件更新裁决顺序，写 claim 或 policy_version，禁止跨租户 | 失效事件、告警、访客反馈 |
| 完成上传 | 锁 upload、比对分片、文件引用、结算、扫描事件 | 对象存储操作带唯一键，失败补偿 |
| 支付 | 先插入唯一 provider_events，按对应工作空间串行重算订阅、发票、权益与流水 | 对账与通知 |
| 移交和降级 | 锁 workspace、当前成员与额度，处理超额清单、权限、事件 | 旧授权撤销、变更通知 |

应用固定锁序为 workspace → domain → resource → usage_bucket，涉及多个同类对象按 UUID 排序。死锁或序列化失败只重试有幂等保护的短事务，最多三次加抖动。外网请求不持锁。outbox 采用 FOR UPDATE SKIP LOCKED 短租约，过期可重接管。下游以 topic+business_key 去重，非可重试送人工队列。

数据库、API 和网关名称映射要显式写在 DTO 中。resources.kind 对应 resource_type，state 对应 status，payload 对应 file_meta 或 content_payload，routing 对应 routing_rules，access_hash 只输出 has_password。short_url、effective_status 和角色由服务端派生。addresses 维护短码与域名，公共域 workspace_id 为空。禁止把 DB 整行直接序列化给浏览器。

**约束分层。** 组合外键防跨空间文件、资源与标签，触发器验证写入时域用途。每次服务调用还要重查成员、授权、域状态和当前归属。唯一索引最多一位 owner，恰有一位由移交与关闭事务保证。folders 要防祖先环。订阅与发票关联、任务归属、access_grants 和审计对象由用例层联表验证。租户表仅对应用受限角色开放，运维、迁移、统计写入独立角色。生产前补权限脚本并实施双租户集成测试。

**迁移。** M0 先在空库应用 Up，加载 seed，再运行 qa/db-smoke.sql。基线 Down 故意报错保护数据。后续增量采用新增兼容列 → 双读与回填 → 切写 → 验证 → 经批准清理，禁止自动破坏性回滚。表和索引名稳定，迁移工具记录版本。只有在空库或隔离副本验证后才可提升级别。
