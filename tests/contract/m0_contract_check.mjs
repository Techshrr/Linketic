// M0 契约生成物一致性检查脚本（零外部依赖）
// 检查：contracts/openapi.yaml、contracts/operations.csv、packages/api-client/src/schema.d.ts、contracts/generated/

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..', '..');

const checks = [
  { label: '源契约 OpenAPI', rel: 'contracts/openapi.yaml', required: true },
  { label: '操作索引 CSV', rel: 'contracts/operations.csv', required: true },
  { label: 'TS 生成类型声明', rel: 'packages/api-client/src/schema.d.ts', required: true },
  { label: 'Go 契约生成目录', rel: 'contracts/generated', required: true, isDir: true },
  { label: '严格 JSON 工具目录', rel: 'internal/platform/jsonx', required: true, isDir: true },
];

let failed = 0;
console.log('=== M0 契约与生成物检查 ===');
for (const c of checks) {
  const full = path.join(root, c.rel);
  if (!fs.existsSync(full)) {
    console.error(`FAIL  缺少 ${c.label}: ${c.rel}`);
    failed++;
    continue;
  }
  const stat = fs.statSync(full);
  if (c.isDir) {
    if (!stat.isDirectory()) {
      console.error(`FAIL  预期目录但不是目录: ${c.rel}`);
      failed++;
      continue;
    }
    const items = fs.readdirSync(full);
    if (items.length === 0) {
      console.error(`FAIL  目录为空: ${c.rel}`);
      failed++;
      continue;
    }
    console.log(`PASS  ${c.label}: ${c.rel} (${items.length} 项: ${items.slice(0, 6).join(', ')})`);
  } else {
    if (stat.size === 0) {
      console.error(`FAIL  文件为空: ${c.rel}`);
      failed++;
      continue;
    }
    console.log(`PASS  ${c.label}: ${c.rel} (${stat.size} bytes)`);
  }
}

if (failed > 0) {
  process.exit(1);
}
console.log('PASS  全部契约生成物检查通过');
