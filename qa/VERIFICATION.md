# 交付时验证记录

符合项限于规范与最小夹具，不代表站点已建成。下列运行不使用真实账户或现网。

| 对象 | 实际验证环境与方法 | 结果 |
|---|---|---|
| OpenAPI | Python 3.12，PyYAML，openapi-spec-validator 0.9.0 | 3.1.0 文档通过，132 条路径、155 个操作、159 个组件模型 |
| 契约样例 | jsonschema 4.26.0 Draft 2020-12 + 格式校验及 qa/validate.py 中 5 类示例业务规则 | 19 个独立 Schema 与组件比对，30 组用例和 6 个示例通过。负例按预期拒绝才算通过 |
| TypeScript | openapi-typescript 7.13.0 生成声明，TypeScript 5.9.3 --strict --noEmit --target ES2022 | 通过，尚未运行真实客户端 |
| PostgreSQL | 16.2，独立本地单用户后端。提取 Goose Up，按语句放入一次性事务，注入 db-smoke 夹具后回滚 | 两份 Up 成功，60 张表 444 个字段，含 5 个套餐种子。验证双 Owner 拒绝、跨租户绑定拒绝、短码重复拒绝、URL 必填、时间窗、文件外键、顺序限次核销。未跑真实并发或 Goose CLI |
| ClickHouse | chDB 嵌入引擎，SELECT version() 为 26.12.1.1 | 建表和空表计数通过，未跑独立集群、复制或吞吐 |
| 邮件与法律 | 本地脚本检查简体中文模板，用合成数据做 HTML/纯文本替换及转义，并检查法律文本和待填变量 | 37 个中文模板通过插值检查。无实际发信、客户端截图和法律审签 |
| 产品配置 | 套餐 JSON 对 SQL 种子、CSV 索引、产品 JSON 加载 | 通过 |

## 如何在项目根复查

PowerShell 5.1 下先确认 Python 3.12 已安装，在项目专用虚拟环境中运行。无需激活脚本。

~~~powershell
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r qa\requirements.txt
.\.venv\Scripts\python.exe qa\validate.py
~~~

仅在编辑 OpenAPI 后运行 qa/export.py，它会重写独立模型及操作索引，随后重新验证并人工核对 diff。生成器与 TypeScript 测试示例（M0 安装仓库锁定版本后）如下。

~~~powershell
pnpm exec openapi-typescript contracts/openapi.yaml -o contracts/generated.d.ts
pnpm exec tsc --noEmit --strict --target ES2022 contracts/generated.d.ts
~~~

M0 在隔离测试库使用 Goose 顺序应用 001 与 002，再以 psql 的 ON_ERROR_STOP 模式执行 qa/db-smoke.sql。SQL 夹具只用于空白测试环境。禁止在正式库执行夹具。ClickHouse DDL 独立执行，无任何线上连接信息。

未执行 Go 代码生成、Goose 实际迁移命令、前后端编译联调、浏览器交互、第三方身份、支付、邮件实发、证书、备案、区域网络、压力或恢复测试。qa/acceptance.csv 的 68 行为产品建成后需要验证的任务，初始全部未执行。
