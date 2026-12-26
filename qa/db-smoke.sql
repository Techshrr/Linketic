-- Only on isolated migrated test database. Fixtures always roll back.
BEGIN;
INSERT INTO users(id,display_name,state) VALUES
 ('10000000-0000-4000-8000-000000000001','Owner A','active'),
 ('10000000-0000-4000-8000-000000000002','Owner B','active');
INSERT INTO plan_versions(id,tier,revision,limits,prices) VALUES ('20000000-0000-4000-8000-000000000001','fixture',1,'{}','{}');
INSERT INTO workspaces(id,name,slug,plan_id,region)
 SELECT id,display_name,replace(lower(display_name),' ','-'),'20000000-0000-4000-8000-000000000001','global'
 FROM users WHERE display_name IN ('Owner A','Owner B');
INSERT INTO members SELECT id,id,'owner',now() FROM workspaces WHERE slug IN ('owner-a','owner-b');
INSERT INTO domains(id,workspace_id,hostname,purpose,region,provider,state) SELECT id,id,slug||'.example.test','short','global','cloudflare','active' FROM workspaces WHERE slug IN ('owner-a','owner-b');
INSERT INTO resources(id,workspace_id,created_by,kind,target_url,state,review,max_clicks)
 SELECT id,id,id,'url','https://example.org','active','approved',1 FROM workspaces WHERE slug IN ('owner-a','owner-b');
INSERT INTO addresses(id,workspace_id,resource_id,domain_id,slug,status)
 SELECT id,id,id,id,'demo','primary' FROM workspaces WHERE slug IN ('owner-a','owner-b');
DO $test$
DECLARE a uuid := '10000000-0000-4000-8000-000000000001'; b uuid := '10000000-0000-4000-8000-000000000002';
BEGIN
 BEGIN INSERT INTO members(workspace_id,user_id,role) VALUES (a,b,'owner'); RAISE EXCEPTION 'second owner'; EXCEPTION WHEN unique_violation THEN NULL; END;
 BEGIN INSERT INTO addresses VALUES(gen_random_uuid(),a,a,b,'other','alias'); RAISE EXCEPTION 'domain scope'; EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN INSERT INTO addresses VALUES(gen_random_uuid(),a,a,a,'demo','alias'); RAISE EXCEPTION 'slug collision'; EXCEPTION WHEN unique_violation THEN NULL; END;
 BEGIN UPDATE resources SET target_url=NULL WHERE id=a; RAISE EXCEPTION 'required target'; EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN UPDATE resources SET expires_at=now(),active_from=now() WHERE id=a; RAISE EXCEPTION 'invalid window'; EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN UPDATE resources SET file_id=b,kind='file',target_url=NULL,payload='{}' WHERE id=a; RAISE EXCEPTION 'invalid file'; EXCEPTION WHEN foreign_key_violation THEN NULL; END;
 UPDATE resources SET used_count=used_count+1 WHERE id=a AND used_count<max_clicks;
 IF NOT FOUND THEN RAISE EXCEPTION 'first claim lost'; END IF;
 UPDATE resources SET used_count=used_count+1 WHERE id=a AND used_count<max_clicks;
 IF FOUND THEN RAISE EXCEPTION 'duplicate claim'; END IF;
 -- 008 privacy_exports constraints smoke check
 INSERT INTO privacy_exports(id,user_id,state,storage_backend) VALUES('30000000-0000-4000-8000-000000000001',a,'queued','local');
 BEGIN INSERT INTO privacy_exports(id,user_id,state,storage_backend) VALUES('30000000-0000-4000-8000-000000000002',a,'running','local'); RAISE EXCEPTION 'duplicate active export'; EXCEPTION WHEN unique_violation THEN NULL; END;
 BEGIN INSERT INTO privacy_exports(id,user_id,state,storage_backend) VALUES('30000000-0000-4000-8000-000000000003',b,'invalid_state','local'); RAISE EXCEPTION 'invalid export state'; EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN INSERT INTO privacy_exports(id,user_id,state,storage_backend,sha256) VALUES('30000000-0000-4000-8000-000000000004',b,'ready','s3','not-hex'); RAISE EXCEPTION 'invalid export sha256'; EXCEPTION WHEN check_violation THEN NULL; END;
END $test$;
ROLLBACK;
