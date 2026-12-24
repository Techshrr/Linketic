# contracts/generated · Go OpenAPI 代码生成兼容实测结论

- 源契约：`contracts/openapi.yaml`（OpenAPI `3.1.0`，保持只读未改动）。
- 实测工具：`github.com/oapi-codegen/oapi-codegen/v2 v2.4.1`
- 实测命令：`oapi-codegen -generate types -package oapi contracts/openapi.yaml`
- 退出码：`1`（失败）

## 实测结果摘要

`oapi-codegen v2.4.1` 尚不原生支持 OpenAPI 3.1.x 的 `anyOf: [{type: ...}, {type: "null"}]` 等联合空值语义：

```text
WARNING: You are using an OpenAPI 3.1.x specification, which is not yet supported by oapi-codegen (https://github.com/oapi-codegen/oapi-codegen/issues/373) and so some functionality may not be available. Until oapi-codegen supports OpenAPI 3.1, it is recommended to downgrade your spec to 3.0.x
error generating code: error generating type definitions: error generating Go types for component schemas: error converting Schema AuditPage to Go type: error generating Go schema for property 'next_cursor': error generating type for anyOf: error resolving primitive type: unhandled Schema type: &[null]
```

## 遵循 `docs/16-api.md` 的工程决策

1. **禁止修改源契约**：`contracts/openapi.yaml` 保持为 HTTP 数据模型唯一源（OpenAPI `3.1.0`），绝不降级至 3.0 或删除联合空值 / `if/then` / `oneOf` 语义。
2. **TypeScript 端**：`openapi-typescript 7.13.0` 完整支持 OpenAPI `3.1.0`，已生成 `packages/api-client/src/schema.d.ts` 并通过 `tsc --noEmit --strict` 校验，搭配 `openapi-fetch 0.13.8` 使用。
3. **Go 服务端**：
   - 使用手写显式 DTO（绝不直接序列化数据库行）。
   - 使用 `internal/platform/jsonx.DecodeStrict` 拒绝未知字段（`DisallowUnknownFields`）、重复对象键（递归扫描）及超限请求体（默认 1 MiB）。
   - 使用 `internal/platform/jsonx.OptionalNullable[T]` 精确表达 PATCH 三态语义（未传 / 显式 `null` / 具体值），已通过往返单测（AT-003）。
   - 后续按阶段针对关键 operationId 编写契约往返测试验证与 `contracts/openapi.yaml` 及 `contracts/schemas/*.json` 的一致性。
4. 完整探针输出见本目录 [oapi-probe.txt](oapi-probe.txt)。
