# Linketic 全量范围与持续验收进度（`qa/scope/`）

本目录是 Linketic 当期全量开发与验收的持续跟踪基线，以简体中文（`zh-CN`）维护。原「M8 为终点」和「V1.1/V2 独立排期」已取消，`docs/01–26`（含第 26 章全部八行）及原案有效需求全部纳入当期总实施计划。

> **发行安全红线**：`qa/scope/`（含本目录所有 CSV、JSON、证据报告与脚本）、任何 `*.patch` 补丁、压缩包（`*.zip` / `*.tar.gz` / `*.tgz`）、临时日志（`*.log`）以及私密测试证据，**严禁打入任何原生发行包、Docker 编排包或生产容器镜像**，也不得包含真实凭证、令牌或个人信息。

## 目录结构

| 路径 | 用途 | 可否修改 |
| --- | --- | --- |
| `baseline.json` | 6 份基线 CSV 的 SHA-256 摘要（规范化 LF 后校验） | 只读，严禁修改 |
| `check.py` | 离线校验脚本（Python 3.9+，不联网、不执行外部命令） | 只读，原样保留 |
| `matrix/features.csv` | 70 项主工作项（`R`/`B`/`W`/`C`/`I`/`E`/`P`/`X`/`F`/`Q`） | 只读，严禁修改 |
| `matrix/api.csv` | 255 项既有 OpenAPI `operationId` 核对行 | 只读，严禁修改 |
| `matrix/acceptance.csv` | 68 项历史验收编号（`AT-001`–`AT-068`）复验行 | 只读，严禁修改 |
| `matrix/chapters.csv` | 26 份正式规范章节（`D01`–`D26`）逐章核对行 | 只读，严禁修改 |
| `matrix/origins.csv` | 31 节原案与历史评审（`O1-01`–`O5-11`）映射核对行 | 只读，严禁修改 |
| `matrix/themes.csv` | 21 套 Bio 主题（`T01`–`T21`）逐套核对行 | 只读，严禁修改 |
| `progress.json` | 全量持续进度账本（`additions` 与 `records`） | 持续更新同一份，严禁覆盖重置 |
| `evidence/` | 脱敏文本证据报告（`.md`/`.txt`/`.log`/`.json`/`.csv`） | 按批次新增，严禁含凭证与真实隐私 |

## 471 项核对行口径

总计 **471 项**（`features.csv=70` + `api.csv=255` + `acceptance.csv=68` + `chapters.csv=26` + `origins.csv=31` + `themes.csv=21`）。多个维度会指向同一业务能力，因此 **471 是核对行总数，不代表 471 项尚未开发的功能**。新增需求、新增 API 或遗漏子任务统一写入 `progress.json` 的 `additions` 字段（编号格式 `N001` 起），绝不修改 6 份只读基线 CSV。

## 检查命令

在仓库根目录执行（Windows 可使用项目虚拟环境 `.venv\Scripts\python.exe` 或 `py -3`）：

```powershell
# 日常检查：校验基线哈希、记录结构与已标“通过”项的证据引用，未结项允许返回 0
.\.venv\Scripts\python.exe qa/scope/check.py

# 列出所有尚未闭环的编号及当前状态
.\.venv\Scripts\python.exe qa/scope/check.py --pending

# 全量总收口检查：存在任何非“通过”项时返回 1，基线或证据错误返回 2
.\.venv\Scripts\python.exe qa/scope/check.py --final
```

退出码约定：
- `0`：本次校验通过（非 `--final` 模式下允许存在未结项）。
- `1`：仅 `--final` 模式下仍有未达“通过”的核对项。
- `2`：基线 CSV 哈希漂移、编号缺失/重复、状态非法、必填字段缺失或证据文件校验失败。

## 状态流转

| 状态 | 含义 | 必填字段与限制 |
| --- | --- | --- |
| `待核` | 尚未开始本轮核对或开发 | 初始默认状态 |
| `开发中` | 正在实现或补齐测试 | 建议填写 `next` 说明当前断点 |
| `待复验` | 执行方已提交实现或报告，等待独立验证者复核 | 建议填写 `next` 说明复验条件；执行方不得自标 `通过` |
| `待实机` | 依赖外部设备、客户端或真实租户环境验证 | **必填 `next`**（最小可执行解除条件）；仅模拟不可标 `通过` |
| `阻塞` | 存在外部依赖、授权或上游阻断 | **必填 `next`**（最小可执行解除条件） |
| `通过` | 经独立复验核准且证据链完整 | **必填 `sha`（40 位提交）、`test`、`result`、`reviewer`、`evidence`**；证据须位于 `qa/scope/` 内且同时包含独立编号与对应 `sha` |

若后续代码变更影响已标记 `通过` 的功能、接口或章节，受影响编号必须退回 `待复验` 并基于新提交重新留证。

## 上下文重启与恢复入口

任何新会话或上下文中断后，按以下顺序恢复工作，严禁重置 `progress.json`：

1. 运行 `.\.venv\Scripts\python.exe qa/scope/check.py --pending`，定位当前未结编号与状态。
2. 阅读根目录 [PROGRESS.md](../../PROGRESS.md)，核对最近已完成批次、提交 SHA、失败项与隔离环境状态。
3. 从首个未完成且无阻塞的批次/编号继续推进，每批结束同步更新 `qa/scope/progress.json`、`qa/scope/evidence/` 与 `PROGRESS.md`。
