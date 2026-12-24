CREATE TABLE IF NOT EXISTS analytics_events (
 event_id UUID, occurred_at DateTime64(3,'UTC'), workspace_id UUID, resource_id UUID, domain_id UUID,
 kind LowCardinality(String), event_type LowCardinality(String), visitor_day FixedString(32),
 country LowCardinality(String), region LowCardinality(String), city LowCardinality(String), device LowCardinality(String),
 os LowCardinality(String), browser LowCardinality(String), referer_host String, utm_source String, utm_medium String,
 utm_campaign String, utm_content String, utm_term String, variant String, is_bot UInt8, is_test UInt8,
 served_bytes UInt64, purge_at DateTime('UTC')
) ENGINE=ReplacingMergeTree
PARTITION BY toYYYYMM(occurred_at)
ORDER BY (workspace_id,resource_id,occurred_at,event_id)
TTL purge_at DELETE;
