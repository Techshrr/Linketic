// pnpm infra:stop：仅停止本项目 linketic 容器，严禁删除数据卷
import { COMPOSE_ENV_PATH, ensureComposeEnv, run } from "./_env.mjs";

ensureComposeEnv();
console.log("正在停止 linketic 项目容器（保留所有数据卷）...");
run("docker", [
  "compose",
  "-p",
  "linketic",
  "--env-file",
  COMPOSE_ENV_PATH,
  "--profile",
  "storage",
  "--profile",
  "analytics",
  "stop",
]);
console.log("已停止本项目容器，数据卷已完整保留。");
