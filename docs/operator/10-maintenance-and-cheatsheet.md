# 10 · 日常维护与故障速查

> **适用版本**：Linketic v1.2.4  
> **前提条件**：已完成部署  
> **操作账号**：SSH `root`/`sudo` + 后台运维账号  
> **目标机器**：运行中的 Linketic 服务器  
> **是否停机**：常规巡检不停机；重启单服务约 2–5 秒  
> **是否产生外部写入**：否  
> **预计耗时**：每日检查 3 分钟

> 需要打印贴在桌面的一页版命令表，请直接打开 [cheatsheet.md](cheatsheet.md)；遇到具体报错，请查阅完整 18 项 [troubleshooting.md](troubleshooting.md)。

---

## 1. 每日 / 每周 / 每月巡检节奏

| 频率 | 检查项目 | 操作入口 / 命令 | 正常标准 |
| --- | --- | --- | --- |
| **每日** | 运行版本与服务健康 | `linketicctl status` 或 `docker-ctl.sh status` | 全部 4 个 Go 服务与数据库/Redis 均为 `active` / `healthy` |
| **每日** | 后台告警队列 | 后台 → 运营工作台 / 异步任务 / 举报队列 | 待办工单、失败任务、投诉无异常堆积 |
| **每日** | 邮件退信与投诉 | 后台 → 邮件投递 | 退信率 < 5%、投诉率 < 0.1% |
| **每周** | 磁盘空间与日志轮转 | `df -h` + 检查备份目录占用 | 根分区与数据盘可用 ≥ 20% |
| **每周** | 备份完整性核验 | 原生：`sudo linketicctl verify-backup <BACKUP_DIR>`；Docker：`bash ./docker-ctl.sh verify-backup ./backups/linketic-pg-<时间戳>.dump` | 原生核对 `backup-manifest.json` 与 `db.dump`；Docker 核对 `.meta.json` 与 SHA-256（无清单旧档传 `--sha256 <64位哈希>`），摘要不符在写入前中止 |
| **每月** | TLS 证书到期检查 | `curl -vI https://www.example.com` 或面板 SSL 页 | 剩余有效期 > 14 天且自动续期正常 |
| **每月** | 隔离恢复演练 | 参考 [11 · 备份、恢复和迁机](11-backup-restore-migration.md) | 至少在独立空环境恢复验证 1 次 |
| **每月** | 安全更新与镜像版本 | 检查 Release 是否有新安全补丁 | 按 [12 · 升级与回滚](12-upgrade-and-rollback.md) 评估升级 |

---

## 2. 常用运维命令对照（原生 vs Docker）

| 运维目的 | 原生 systemd 路线 | Docker Compose 路线 |
| --- | --- | --- |
| 查看运行状态 | `sudo linketicctl status` | `bash ./docker-ctl.sh status` |
| 运行环境体检 | `sudo linketicctl doctor` | `bash ./docker-ctl.sh check` |
| 查看当前版本 | `sudo linketicctl version --json` | `bash ./docker-ctl.sh version` |
| 查看脱敏日志 | `sudo linketicctl logs core-api --lines 100` | `bash ./docker-ctl.sh logs core-api` |
| 校验配置（不打印秘密） | `sudo linketicctl config-check` | `bash ./docker-ctl.sh check` |
| 重启单个服务 | `sudo linketicctl restart edge-router` | `bash ./docker-ctl.sh restart edge-router` |
| 创建完整备份 | `sudo linketicctl backup`（输出 `<BACKUP_DIR>` 含 `db.dump` + `backup-manifest.json`） | `bash ./docker-ctl.sh backup`（原子输出 `./backups/linketic-pg-<时间戳>.dump` + `.meta.json`） |
| 核验备份可读与摘要 | `sudo linketicctl verify-backup <BACKUP_DIR>` | `bash ./docker-ctl.sh verify-backup ./backups/linketic-pg-<时间戳>.dump`（无清单旧档加 `--sha256 <64位哈希>`；**不可传目录**） |
| 刷新静态域名配置 | `sudo linketicctl apply-domain --env-file /opt/linketic/.env` | `bash ./docker-ctl.sh apply-domain`（已持久化 `GATEWAY_MODE=tls` 时自动保留 `80/443` 与证书卷；模式不一致自动拒绝，刻意切换需 `ALLOW_GATEWAY_MODE_SWITCH=YES`） |

---

## 3. 高频故障快速索引（详见 [troubleshooting.md](troubleshooting.md)）

1. DNS 解析未生效或指向错误 IP
2. HTTPS 证书报错 / 无法签发
3. 接口返回 401（未登录/会话失效）
4. 接口返回 403（CSRF / 权限 / 客户Cookie误访员工端）
5. 页面或短链返回 404
6. 反向代理返回 502 Bad Gateway
7. 登录后立即跳回登录页（Cookie / HTTPS / Origin 不匹配）
8. 注册/重置邮件未收到
9. Google One Tap 不弹出
10. 文件上传失败或一直卡在扫描中
11. 文件扫描队列积压
12. 短链访客不跳转或显示受限
13. 访问统计报表为空
14. 异步任务不执行（outbox 积压）
15. 账单/套餐状态不同步
16. 管理员忘记密码无法登录
17. 服务器磁盘空间已满
18. 升级/部署时 `.env` 未加载或端口被占用
