# Linketic 本地工程脚本说明

本目录提供与 `package.json` 对应的 12 个跨平台 Node.js (`.mjs`) 脚本，在 Windows 与 Linux CI 均可运行，无需 `make` 或 `bash`。

> **重要提示（pnpm 10.7.1 内置命令冲突）**：直接运行 `pnpm doctor` 会触发 pnpm 内置检查而静默跳过项目脚本，请使用 **`pnpm run doctor`**（或 `node scripts/doctor.mjs`）执行本项目环境检查。

| 命令 | 作用 |
|---|---|
| `pnpm run doctor` | 检查目录、工具链、Docker 与容器健康状态 |
| `pnpm infra:up` | 自动生成 `.local/compose.env` 并拉起 `postgres`/`redis`/`mailpit`（加 `--storage`/`--analytics` 拉起 MinIO/ClickHouse） |
| `pnpm infra:stop` | 仅停止 `linketic` 项目容器，保留全部数据卷 |
| `pnpm db:migrate` | 使用 Goose 向 `linketic_dev` 与 `linketic_test` 应用迁移（可传 `--target=dev|test|all`） |
| `pnpm db:seed` | 幂等初始化本地 development/test 合成数据与 `.local/dev-secrets.json` |
| `pnpm generate` | 从 `contracts/openapi.yaml` 生成 TS 类型并探测 `sqlc`/`oapi-codegen` |
| `pnpm dev` | 并发启动已实现的 Go 服务与前端开发服务器 |
| `pnpm lint` | `go vet`、`gofmt`、`archive/` 引用检查与前端包 lint |
| `pnpm typecheck` | 全工作区 TypeScript 严格检查与 Go 编译检查 |
| `pnpm test` | Go 单元测试、前端工作区测试与 `qa/validate.py` |
| `pnpm test:e2e` | 运行 Playwright 端到端测试（`tests/e2e/`） |
| `pnpm build` | 构建全部 Go 二进制（`dist/bin/`）与前端包/应用 |
