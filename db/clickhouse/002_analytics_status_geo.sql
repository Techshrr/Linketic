ALTER TABLE analytics_events ADD COLUMN IF NOT EXISTS http_status UInt16 DEFAULT 200;
ALTER TABLE analytics_events ADD COLUMN IF NOT EXISTS outcome LowCardinality(String) DEFAULT 'ok';
