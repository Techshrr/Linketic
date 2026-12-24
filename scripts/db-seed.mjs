// pnpm db:seed：幂等初始化本地 development/test 合成数据与随机本地密钥（严禁用于生产）
import {
  DEV_SECRETS_PATH,
  assertSafeLocalTarget,
  buildChildEnv,
  getLocalDatabaseDSNs,
  resolveGoToolchain,
  run,
} from "./_env.mjs";

const appEnv = process.env.APP_ENV || "development";
if (appEnv !== "development" && appEnv !== "test") {
  console.error(`安全拦截：db:seed 仅允许在 development 或 test 环境运行，当前 APP_ENV=${appEnv}`);
  process.exit(1);
}

const tc = resolveGoToolchain();
if (!tc.go) {
  console.error("错误：未找到 Go 工具链。");
  process.exit(1);
}

const dsns = getLocalDatabaseDSNs();
const targetDsn = process.env.POSTGRES_DSN || dsns.dev;
const info = assertSafeLocalTarget(targetDsn);

console.log(`正在执行幂等种子初始化 env=${appEnv} host=${info.host} db=${info.dbName} user=${info.user}`);
run(
  tc.go,
  ["run", "./cmd/seed"],
  {
    env: buildChildEnv({
      APP_ENV: appEnv,
      POSTGRES_DSN: targetDsn,
      DEV_SECRETS_PATH,
    }),
  },
);
