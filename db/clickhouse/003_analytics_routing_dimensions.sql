ALTER TABLE analytics_events ADD COLUMN IF NOT EXISTS route_kind LowCardinality(String) DEFAULT '';
ALTER TABLE analytics_events ADD COLUMN IF NOT EXISTS rule_version UInt64 DEFAULT 0;
