================================================================================
Linketic Linux 原生发行包 · 站长必读
================================================================================

一、包内结构
  bin/                  5 个预编译 Linux amd64 二进制（零源码 / 零 Node 依赖）：
                        core-api, edge-router, worker, analytics-worker, linketic-cli
  static/               三端静态站点模板（web / dashboard / admin）
  db/postgres/          PostgreSQL 增量迁移 SQL（001..009+）
  db/clickhouse/        ClickHouse 分析表 SQL（001_analytics.sql、002_analytics_status_geo.sql）
  product/              邮件模板、法律条款、套餐草案元数据
  ops/install.sh        首次安装入口（支持 --check / --plan / --install）
  ops/linketicctl       日常运维管理入口
  ops/upgrade/          原子升级与失败自动回滚脚本（使用 0600 临时 PGPASSFILE）
  ops/native/           systemd 4 服务模板、独立 Caddy 片段模板、logrotate 模板
  ops/env.example       完整环境变量占位说明（不含任何真实密钥）
  manifest.json         版本、提交哈希、目标 Schema 版本与组件清单

二、首次安装三步走（建议全新 Debian 13 x86_64 专用机）
  1. 校验压缩包摘要：
     sha256sum -c SHA256SUMS
  2. 只读环境检查与安装计划预览：
     sudo bash ops/install.sh --check
     sudo bash ops/install.sh --plan
  3. 正式首次安装：
     sudo bash ops/install.sh --install
  4. 创建首位超级管理员（仅允许一次，密码不回显、不打印）：
     sudo /opt/linketic/ops/linketicctl admin init --email admin@你的域名
     （install.sh 会自动注册软链 /usr/local/bin/linketicctl；旧机请使用完整路径）

三、日常运维常用命令
  /opt/linketic/ops/linketicctl status              查看服务与健康状态
  /opt/linketic/ops/linketicctl doctor              全量健康诊断
  /opt/linketic/ops/linketicctl logs core-api       查看默认脱敏日志
  /opt/linketic/ops/linketicctl backup              执行备份（PGPASSFILE 零密码暴露）
  /opt/linketic/ops/linketicctl verify-backup <目录> 校验备份完整性与清单
  /opt/linketic/ops/linketicctl apply-domain        改 .env 域名后无编译刷新三端站点
  /opt/linketic/ops/linketicctl release-gate        三栏发布门禁检查
  /opt/linketic/ops/linketicctl upgrade --package <包> [--sha256 <哈希>]
  /opt/linketic/ops/linketicctl rollback <备份目录>

四、重要安全提醒
  - 内部端口 18080/18081/18082/18083/18084 仅监听 127.0.0.1，严禁在防火墙对外放行。
  - 若服务器已有宝塔、1Panel、Nginx、Caddy 或 Docker，install.sh --check 会自动检测并给出共存或独立机建议，绝不接管或覆盖原有站点。
  - 请务必妥善异机备份 /opt/linketic/.env 中的 FIELD_ENCRYPTION_KEY 与 SESSION_SECRET，丢失后无法解密历史加密字段。
  - 生产对外开放前请完成：真实 SMTP/SES、真实扫描、正式法律签审、套餐审批与品牌 Logo 替换。
================================================================================
