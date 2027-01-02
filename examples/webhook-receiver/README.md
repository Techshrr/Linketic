# Linketic Webhook 零依赖接收端验签示例

本目录提供零外部依赖的 Node.js 与 Go 接收端验签实现与自动化测试，完整对齐 `docs/developer/webhook-integration-v1.md`：

- 严格针对原始请求体字节（raw bytes）计算 HMAC-SHA256
- 支持轮换过渡期双签解析（`t=<unix>,v1=<newHex>,v1=<oldHex>`）
- 恒定时间比对（`timingSafeEqual` / `hmac.Equal`）
- 默认 `±300s` 时间戳容差防重放
- 按 `X-Linketic-Delivery`（载荷顶层 `id`）幂等去重

## 运行自动化测试

```bash
# Node.js 示例与自测（Node >= 20）
node --test examples/webhook-receiver/node/verify.test.mjs

# Go 示例与自测（复用仓库根目录 go.mod，无新增依赖）
go test -count=1 -v ./examples/webhook-receiver/...
```

## 启动本地 Node.js 示例接收端

```bash
LINKETIC_WEBHOOK_SECRETS="whsec_new,whsec_old" PORT=8099 node examples/webhook-receiver/node/verify.mjs --serve
```
