import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..", "..");
const LINT_SCRIPT = path.join(ROOT, "scripts", "frontend-lint.mjs");

function runLint(targets) {
  return spawnSync(process.execPath, [LINT_SCRIPT, ...targets], {
    cwd: ROOT,
    encoding: "utf8",
  });
}

function makeTempWorkspace(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `lk-lint-${name}-`));
  return dir;
}

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
  return full;
}

test("5 个工作区 package.json 均已接入真实 frontend-lint.mjs（无 stub console.log）", () => {
  const workspaces = [
    "apps/web",
    "apps/dashboard",
    "apps/admin",
    "packages/api-client",
    "packages/ui",
  ];
  for (const ws of workspaces) {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, ws, "package.json"), "utf8"));
    const lintScript = pkg?.scripts?.lint || "";
    assert.ok(
      lintScript.includes("scripts/frontend-lint.mjs"),
      `${ws}/package.json 的 lint 脚本未接入 frontend-lint.mjs：${lintScript}`,
    );
    assert.ok(
      !lintScript.includes("console.log"),
      `${ws}/package.json 的 lint 脚本仍为 stub：${lintScript}`,
    );
  }
});

test("合法样本与忽略目录（dist/.astro/node_modules/schema.d.ts）应通过且返回 0", () => {
  const dir = makeTempWorkspace("valid");
  try {
    writeFile(dir, "src/ok.ts", "export const answer: number = 42;\n");
    writeFile(dir, "src/Ok.tsx", "export const Ok = () => <div>ok</div>;\n");
    writeFile(dir, "src/ok.js", "export const sum = (a, b) => a + b;\n");
    writeFile(dir, "src/ok.mjs", "export default { ready: true };\n");
    writeFile(
      dir,
      "src/page.astro",
      "---\nconst title: string = 'hello';\n---\n<html><body><h1>{title}</h1><script>const x: number = 1; console.log(x);</script><script type=\"application/ld+json\">{\"ok\":true}</script></body></html>\n",
    );
    // 故意在应跳过的位置放入非法语法
    writeFile(dir, "dist/broken.js", "export const = ;;;");
    writeFile(dir, ".astro/types.d.ts", "const =");
    writeFile(dir, "node_modules/pkg/bad.ts", "function ( {");
    writeFile(dir, "src/schema.d.ts", "export type Broken = {{{");

    const res = runLint([dir]);
    assert.equal(res.status, 0, `预期通过，实际 stderr=${res.stderr} stdout=${res.stdout}`);
    assert.match(res.stdout, /frontend-lint 通过/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const WORKSPACE_MUTATIONS = [
  {
    workspace: "apps/web",
    rel: "src/broken.astro",
    content: "---\nconst title: string = ;\n---\n<div>{title}</div>\n",
    expectedPattern: /astro-frontmatter|TS\d+/,
  },
  {
    workspace: "apps/dashboard",
    rel: "src/Broken.tsx",
    content: "export function Broken() { return <div><span>unclosed</div>; }\n",
    expectedPattern: /ts-ast|TS\d+/,
  },
  {
    workspace: "apps/admin",
    rel: "src/broken.ts",
    content: "export function adminBroken(: string { return 'oops'; }\n",
    expectedPattern: /ts-ast|TS\d+/,
  },
  {
    workspace: "packages/api-client",
    rel: "src/broken.mjs",
    content: "export const bad = { key: ;\n",
    expectedPattern: /ts-ast|TS\d+/,
  },
  {
    workspace: "packages/ui",
    rel: "src/broken.js",
    content: "export function uiBad( { return 1; }\n",
    expectedPattern: /ts-ast|TS\d+/,
  },
];

for (const item of WORKSPACE_MUTATIONS) {
  test(`突变测试 [${item.workspace}]：注入语法错误 (${item.rel}) 必须返回非零退出码`, () => {
    const dir = makeTempWorkspace(item.workspace.replaceAll("/", "-"));
    try {
      const target = writeFile(dir, item.rel, item.content);
      const res = runLint([dir]);
      assert.notEqual(
        res.status,
        0,
        `${item.workspace} 突变测试未拦截语法错误！stdout=${res.stdout}`,
      );
      assert.ok(
        res.stderr.includes(path.basename(target)),
        `stderr 应包含错误文件名 ${path.basename(target)}，实际 stderr=${res.stderr}`,
      );
      assert.match(res.stderr, item.expectedPattern);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("Astro 模板编译器错误与非法内联 JSON-LD script 必须返回非零退出码", () => {
  const dir = makeTempWorkspace("astro-compiler");
  try {
    writeFile(
      dir,
      "src/bad-ld.astro",
      "---\nconst ok = true;\n---\n<script type=\"application/ld+json\">{invalid json</script>\n",
    );
    const res1 = runLint([dir]);
    assert.notEqual(res1.status, 0);
    assert.match(res1.stderr, /astro-script-json|JSON_SYNTAX/);

    fs.rmSync(path.join(dir, "src/bad-ld.astro"), { force: true });
    writeFile(
      dir,
      "src/bad-comment.astro",
      "---\nconst a = 1; /* unterminated\n---\n<div>{a}</div>\n",
    );
    const res2 = runLint([dir]);
    assert.notEqual(res2.status, 0);
    assert.match(res2.stderr, /astro-compiler|astro-frontmatter/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
