-- Linketic 本地隔离开发/测试库初始化脚本（仅空卷首次启动执行）
-- 标识：项目 linketic，环境 dev / test，时区统一 UTC
SELECT 'CREATE DATABASE linketic_dev'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'linketic_dev')\gexec

SELECT 'CREATE DATABASE linketic_test'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'linketic_test')\gexec

ALTER DATABASE linketic_dev SET timezone TO 'UTC';
ALTER DATABASE linketic_test SET timezone TO 'UTC';
