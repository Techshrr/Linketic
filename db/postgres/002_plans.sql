-- +goose Up
-- Draft pricing only. No provider IDs. Published by explicit release decision.
INSERT INTO plan_versions(id,tier,revision,limits,prices) VALUES
('00000000-0000-4000-8000-000000000051','free',1,'{"creations": 50, "bytes_stored": 1000000000, "bytes_file": 25000000, "bytes_egress": 10000000000, "domains": 0, "bio": 1, "days": 30, "seats": 1, "rpm": 10, "smart": false, "hide_brand": false, "csv": false}','{"USD": {"month": 0, "year": 0}, "CNY": {"month": 0, "year": 0}}'),
('00000000-0000-4000-8000-000000000052','lite',1,'{"creations": 1000, "bytes_stored": 20000000000, "bytes_file": 200000000, "bytes_egress": 200000000000, "domains": 2, "bio": 3, "days": 365, "seats": 1, "rpm": 60, "smart": false, "hide_brand": true, "csv": false}','{"USD": {"month": 600, "year": 5760}, "CNY": {"month": 3900, "year": 37440}}'),
('00000000-0000-4000-8000-000000000053','pro',1,'{"creations": 10000, "bytes_stored": 200000000000, "bytes_file": 2000000000, "bytes_egress": 2000000000000, "domains": 10, "bio": 20, "days": 1095, "seats": 5, "rpm": 300, "smart": true, "hide_brand": true, "csv": false}','{"USD": {"month": 1900, "year": 18240}, "CNY": {"month": 12900, "year": 123840}}'),
('00000000-0000-4000-8000-000000000054','business',1,'{"creations": 100000, "bytes_stored": 1000000000000, "bytes_file": 5000000000, "bytes_egress": 10000000000000, "domains": 50, "bio": null, "days": 1095, "seats": 20, "rpm": 1200, "smart": true, "hide_brand": true, "csv": true}','{"USD": {"month": 6900, "year": 66240}, "CNY": {"month": 49900, "year": 479040}}'),
('00000000-0000-4000-8000-000000000055','enterprise',1,'{"creations": null, "bytes_stored": null, "bytes_file": null, "bytes_egress": null, "domains": null, "bio": null, "days": null, "seats": null, "rpm": null, "smart": true, "hide_brand": true, "csv": true}','{}');
-- +goose Down
-- +goose StatementBegin
DO $$ BEGIN RAISE EXCEPTION 'Plan history is immutable. Issue a corrective revision.'; END $$;
-- +goose StatementEnd
