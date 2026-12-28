# 源码留存与发行复核

适用对象为维护人员。开发期仓库按站长计划保持公开。任何脚本或代理都不得据此变更可见性或替站长办理登记。仓库转为私有的时间和决定由站长掌握；此操作不能收回既有公开副本。

## 每批保存两次

使用 Python 3.10 以上、Git 完整克隆和仅操作者可访问的仓库外目录。先从远端正常更新 main 和标签，核对工作树、分支和提交。旧基线可从交接包单独运行同名脚本并通过 --repo 指定根目录。不得把任何快照放在仓库、共享桌面、公开网盘或 CI 产物中。

1. 开工前留存已核对的 main。保全工具拒绝浅克隆、脏工作树、仓库内目标或已存在的目录。遇到未提交内容请先由维护者保留，不要 reset 或清理文件。
2. 发布流程获准并完成后，在最终 main 和对应发布标签就绪时再保存一份。清理临时分支前，单独核对所有独有提交及其他工作树，尤其是 squash 合并。主线快照不会自动备份已脱离主线的工作。

以下为 PowerShell 示例。将目标设为当前仓库上级的私有目录，目录名不可与旧快照重复。Windows 需单独核实目录 ACL。

```powershell
$sha = git rev-parse HEAD
$dest = Join-Path (Split-Path (Get-Location).Path -Parent) ("Linketic-private/" + $sha + "-" + (Get-Date -Format yyyyMMdd-HHmmss))
python scripts/rights-evidence.py --out "$dest"
if ($LASTEXITCODE -ne 0) { throw "保全失败" }
python scripts/rights-evidence.py --verify "$dest"
if ($LASTEXITCODE -ne 0) { throw "恢复复核失败" }
```

- source.bundle 保存当前提交的可达 Git 对象与已合入标签，包含历史提交者信息和历史文件，必须作为私有材料保管。脚本不收集工作区散文件、聊天记录或运行库。Git LFS 只含指针，子模块只含引用，若引入需另存。
- commits.tsv 每行依次为提交、文件树、父提交、作者时间、提交时间；tracked.txt 为对应版本的文件模式、对象类型、对象号及路径；snapshot.json 记录版本、提交树、标签及本机记录时间。
- SHA256SUMS 覆盖上述四份文件。脚本会另建临时裸库，从 bundle 恢复并执行 git fsck，核对提交树、标签和两份索引。即使源仓库丢失，也可在仓库外保留脚本副本后执行 --verify。再次使用时应从受信任的单独渠道比对摘要清单自身的哈希值。
- 把快照和摘要分处保存，至少保留一份加密离线副本。备份介质由站长掌握。摘要和本机时间不能单独证明创作人、首次发表时间或法律权属。

## 补充开发记录

仅归档获准使用的本项目内容。在仓库外另建私有材料目录，按日期和版本建立索引，记录来源、原始文件摘要和保管位置。归档需求变更、设计源稿、实际修改前后差异、人工复核与测试记录、PR 链接、CI 结论、Release 时间和制品校验值。区分人工作业、AI 辅助或生成、外部贡献与第三方内容。署名不同不能据此确定是不同自然人；无法证实的归属写明未核实。不采集口令、密钥、数据库、客户信息、其他项目或完整私人会话。对原件和脱敏副本分别计算摘要。

## 依赖和打包

在项目根目录执行以下命令。第一条只依赖 Python 标准库，验证目录及输入一致性。第二条在 Linux x64、冻结安装 pnpm 依赖、Go 缓存齐备且环境已有 PyYAML 时执行，从模块根目录和包元数据还原候选索引。若安装环境不同，请比较差异，不要直接替换已审核的资料。

```sh
python3 scripts/rights-inventory.py
python3 scripts/rights-inventory.py --generate ../linketic-inventory-new
```

依赖或打包方式变化后，复核所有增删项、实际二进制和前端产物，更新清单及说明；处理上游文本缺失、双许可和镜像组件。不得依据自动检测直接断定允许转售。构建后对原生包、编排包逐项比对，两个 archive 参数也可分开运行。示例路径对应当前版本。

```sh
python3 scripts/rights-inventory.py --archive dist/releases/linketic-v1.2.7-linux-amd64.tar.gz --archive dist/docker/linketic-v1.2.7-docker-bundle.tar.gz
```

独立镜像还应核实 /app/rights 内文本和清单，另核实 Caddy、Go 标准库、操作系统包及外部镜像的实际版本、来源、使用和分发义务。不得上传含历史对象的保全档案。发布报告只列摘要与结论。
