# Linketic 自动化测试与质量验证套件

本目录由 `qa-verifier` 维护，遵循 `docs/23-ci.md`、`docs/24-acceptance.md` 与根目录 `AGENTS.md`。

## 目录结构

| 目录 / 文件 | 用途 | 对应验收 |
|---|---|---|
| `tests/integration/m0_health_isolation_test.go` | Go 黑盒集成测试：健康检查 `/livez`、`/readyz` 与双端口隔离（18080 拒 `/api/v1/staff/*`，18082 拒客户路径，18081 拒管理 API） | AT-001 |
| `tests/integration/m0_env_guard_test.go` | Go 黑盒集成测试：`APP_ENV=production` 配 fixture 或空密钥时，核心服务必须拒绝启动 | AT-004 |
| `tests/e2e/playwright.config.ts` | Playwright 多视口配置（1440×900、768×1024、390×844、320×720），默认自动检测本机 Chrome / Chromium | M0+ UI |
| `tests/e2e/m0.smoke.spec.ts` | M0 烟雾测试：官网/控制台/后台简体中文、`lang="zh-CN"`、无语言前缀、前端代理隔离、无控制台错误、截图落盘 `artifacts/e2e/` | AT-001 |
| `tests/security/m0_static_audit.mjs` | 零依赖静态安全与规范审查脚本（硬编码密钥、生产 fake 风险、语言切换/前缀、`archive/` 引用、`contracts/openapi.yaml` 检查） | M0 审查 |
| `tests/contract/m0_contract_check.mjs` | 零依赖契约生成物与隔离检查脚本 | AT-003 |

## 运行方式（Windows PowerShell 5.1 兼容）

1. 静态安全与契约审查（无需启动服务）：
   ```powershell
   node tests/security/m0_static_audit.mjs
   node tests/contract/m0_contract_check.mjs
   ```

2. Go 集成测试（需先启动本地服务并构建二进制，或设置对应环境变量）：
   ```powershell
   # AT-001（服务已在 18080-18084 监听时）
   go test -v -tags=integration ./tests/integration -run TestM0HealthAndIsolation

   # AT-004（需先构建或通过 LINKETIC_BIN_* 指定可执行文件）
   go test -v -tags=integration ./tests/integration -run TestM0ProductionGuard
   ```

3. Playwright E2E（需由 `arch-db` 安装 `@playwright/test` 到根 devDependencies，或使用已安装的 Playwright，并启动 4321/5173/5174）：
   ```powershell
   pnpm exec playwright test -c tests/e2e/playwright.config.ts
   ```
   浏览器说明：本机已检测存在 Google Chrome（`C:\Program Files\Google\Chrome\Application\chrome.exe`）与 Microsoft Edge；默认优先使用本机 Chrome 通道（`PLAYWRIGHT_CHANNEL=chrome`），无需额外下载大体积浏览器；如需标准 Chromium，可执行 `pnpm exec playwright install chromium`。

## 约束

- 测试只使用合成数据与本地隔离端口，严禁使用真实密钥或外发真实邮件/请求。
- 截图、trace、日志统一写入 `artifacts/`（不入 Git 提交）。
- 已知失败严禁跳过或弱化断言；缺陷退回对应模块负责人修复后复验。
