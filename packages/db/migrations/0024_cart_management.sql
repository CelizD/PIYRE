-- F06.01 managed drafts. Historical carts/quotes stay intact; no stock or money writes.
ALTER TABLE piyre.carts ADD COLUMN managed boolean NOT NULL DEFAULT false,
 ADD COLUMN updated_at timestamptz, ADD COLUMN archived_at timestamptz,
 ADD CHECK(NOT managed OR updated_at IS NOT NULL);
CREATE UNIQUE INDEX cart_one_open_branch ON piyre.carts(customer_id,tenant_id,branch_id) WHERE managed AND archived_at IS NULL;
CREATE UNIQUE INDEX cart_managed_id ON piyre.carts(id) WHERE managed;
CREATE TABLE piyre.cart_commands(
 customer_id uuid NOT NULL REFERENCES piyre.users(id), request_key uuid NOT NULL,
 tenant_id uuid NOT NULL, branch_id uuid NOT NULL, cart_id uuid NOT NULL,
 fingerprint jsonb NOT NULL, result jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(customer_id,request_key),
 FOREIGN KEY(tenant_id,branch_id,cart_id) REFERENCES piyre.carts(tenant_id,branch_id,id)
);
ALTER TABLE piyre.cart_commands ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON piyre.cart_commands FROM PUBLIC,piyre_actor,piyre_request_broker;
CREATE TRIGGER cart_commands_immutable BEFORE UPDATE OR DELETE ON piyre.cart_commands
 FOR EACH ROW EXECUTE FUNCTION piyre.reject_history_change();
CREATE FUNCTION piyre_authz.cart_actor() RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a uuid:=piyre_authz.actor_id();
BEGIN
 IF a IS NULL OR NOT pg_has_role(session_user,'piyre_request_broker','MEMBER') THEN
  RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 RETURN a;
END $$;
CREATE FUNCTION piyre_authz.cart_snapshot(t uuid,b uuid,c uuid) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT jsonb_build_object('id',x.id,'tenant',x.tenant_id,'branch',x.branch_id,'currency',x.currency,
 'version',x.version::text,'archived',x.archived_at IS NOT NULL,'updatedAt',x.updated_at,
 'lines',coalesce((SELECT jsonb_agg(jsonb_build_object('id',l.id,'variant',l.variant_id,'quantity',l.qty,
 'modifiers',l.modifier_snapshot) ORDER BY l.id) FROM piyre.cart_lines l WHERE (l.tenant_id,l.branch_id,l.cart_id)=(t,b,c)),'[]'::jsonb))
 FROM piyre.carts x WHERE (x.tenant_id,x.branch_id,x.id)=(t,b,c) AND x.managed
$$;
CREATE FUNCTION piyre_authz.cart_read(t uuid,b uuid,c uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a uuid:=piyre_authz.cart_actor(); cid uuid;
BEGIN
 IF t IS NULL OR b IS NULL THEN RAISE EXCEPTION 'invalid scope' USING ERRCODE='22023'; END IF;
 SELECT id INTO cid FROM piyre.carts x WHERE x.tenant_id=t AND x.branch_id=b AND x.customer_id=a AND x.managed
 AND ((c IS NULL AND x.archived_at IS NULL) OR x.id=c);
 IF NOT FOUND AND c IS NOT NULL THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 RETURN piyre_authz.cart_snapshot(t,b,cid);
END $$;
CREATE FUNCTION piyre_authz.cart_mutate(t uuid,b uuid,c uuid,k uuid,expected bigint,op text,d jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a uuid:=piyre_authz.cart_actor(); old piyre.cart_commands%ROWTYPE; cart piyre.carts%ROWTYPE;
 fp jsonb; result jsonb; l jsonb; m jsonb; mid uuid; vid uuid; lid uuid; pid uuid; q integer; mq integer; maxq integer;
 normalized jsonb; ids uuid[]:=ARRAY[]::uuid[]; mids uuid[];
BEGIN
 IF t IS NULL OR b IS NULL OR c IS NULL OR k IS NULL OR expected IS NULL OR expected<0 OR expected>=9223372036854775807
 OR op IS NULL OR op NOT IN ('OPEN','REPLACE','ARCHIVE') OR jsonb_typeof(d) IS DISTINCT FROM 'array' OR octet_length(d::text)>65536
 OR jsonb_array_length(d)>50 OR (op<>'REPLACE' AND d<>'[]'::jsonb) THEN RAISE EXCEPTION 'invalid cart command' USING ERRCODE='22023'; END IF;
 fp:=jsonb_build_object('tenant',t,'branch',b,'cart',c,'version',expected::text,'op',op,'lines',d);
 -- Serializes caller-scoped replay before resources; same key different body always conflicts.
 PERFORM pg_advisory_xact_lock(hashtextextended('cart:'||a::text||':'||k::text,0));
 SELECT * INTO old FROM piyre.cart_commands WHERE customer_id=a AND request_key=k;
 IF FOUND THEN
  IF old.fingerprint IS DISTINCT FROM fp THEN RAISE EXCEPTION 'cart replay conflict' USING ERRCODE='23505'; END IF;
  RETURN old.result;
 END IF;
 IF op<>'ARCHIVE' THEN
  -- Shared tenant and branch locks serialize scope/catalog validation with F04 changes.
  PERFORM 1 FROM piyre.tenants x JOIN piyre.merchant_onboarding m ON m.tenant_id=x.id
   WHERE x.id=t AND x.status='ACTIVE' AND m.status='APPROVED' FOR SHARE OF x;
  IF NOT FOUND THEN RAISE EXCEPTION 'cart scope unavailable' USING ERRCODE='P0001'; END IF;
  PERFORM 1 FROM piyre.branches x WHERE x.tenant_id=t AND x.id=b AND x.status='ACTIVE' AND x.currency='MXN' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'cart scope unavailable' USING ERRCODE='P0001'; END IF;
 END IF;
 IF op='OPEN' THEN
  IF expected<>0 THEN RAISE EXCEPTION 'invalid initial version' USING ERRCODE='22023'; END IF;
  INSERT INTO piyre.carts(tenant_id,branch_id,id,customer_id,currency,managed,updated_at)
   VALUES(t,b,c,a,'MXN',true,clock_timestamp());
 ELSE
  SELECT * INTO cart FROM piyre.carts x WHERE (x.tenant_id,x.branch_id,x.id)=(t,b,c) AND x.customer_id=a AND x.managed FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
  IF cart.archived_at IS NOT NULL OR cart.version<>expected THEN RAISE EXCEPTION 'stale cart' USING ERRCODE='40001'; END IF;
  IF op='ARCHIVE' THEN
   UPDATE piyre.carts SET archived_at=clock_timestamp(),updated_at=clock_timestamp(),version=version+1 WHERE (tenant_id,branch_id,id)=(t,b,c);
  ELSE
   -- Full replacement, validated transactionally. Any failure rolls back even after earlier lines were written.
   DELETE FROM piyre.cart_lines WHERE (tenant_id,branch_id,cart_id)=(t,b,c);
   FOR l IN SELECT value FROM jsonb_array_elements(d) LOOP
    IF jsonb_typeof(l) IS DISTINCT FROM 'object' OR l-ARRAY['id','variant','quantity','modifiers']<>'{}'::jsonb
     OR jsonb_typeof(l->'id') IS DISTINCT FROM 'string' OR jsonb_typeof(l->'variant') IS DISTINCT FROM 'string'
     OR jsonb_typeof(l->'quantity') IS DISTINCT FROM 'number' OR (l->>'quantity') !~ '^[1-9][0-9]{0,3}$'
     OR jsonb_typeof(l->'modifiers') IS DISTINCT FROM 'array' OR jsonb_array_length(l->'modifiers')>20
     THEN RAISE EXCEPTION 'invalid cart line' USING ERRCODE='22023'; END IF;
    lid:=(l->>'id')::uuid; vid:=(l->>'variant')::uuid; q:=(l->>'quantity')::integer;
    IF q>1000 OR lid=ANY(ids) THEN RAISE EXCEPTION 'invalid line quantity or duplicate' USING ERRCODE='22023'; END IF;
    ids:=array_append(ids,lid);
    SELECT v.product_id INTO pid FROM piyre.variants v JOIN piyre.products pr ON (pr.tenant_id,pr.id)=(v.tenant_id,v.product_id)
    JOIN piyre.catalog_categories cat ON (cat.tenant_id,cat.id)=(pr.tenant_id,pr.category_id)
    JOIN piyre.catalog_offers o ON (o.tenant_id,o.variant_id)=(v.tenant_id,v.id)
    WHERE v.tenant_id=t AND v.id=vid AND v.status='ACTIVE' AND pr.status='PUBLISHED' AND NOT cat.archived
    AND o.branch_id=b AND o.enabled AND EXISTS(SELECT 1 FROM piyre.prices x WHERE (x.tenant_id,x.branch_id,x.variant_id)=(t,b,vid)
      AND x.currency='MXN' AND x.valid_from<=statement_timestamp() AND x.valid_until IS NULL);
    IF NOT FOUND THEN RAISE EXCEPTION 'variant unavailable' USING ERRCODE='P0001'; END IF;
    normalized:='[]'::jsonb; mids:=ARRAY[]::uuid[];
    FOR m IN SELECT value FROM jsonb_array_elements(l->'modifiers') LOOP
     IF jsonb_typeof(m) IS DISTINCT FROM 'object' OR m-ARRAY['id','quantity']<>'{}'::jsonb
      OR jsonb_typeof(m->'id') IS DISTINCT FROM 'string' OR jsonb_typeof(m->'quantity') IS DISTINCT FROM 'number'
      OR (m->>'quantity') !~ '^[1-9][0-9]{0,2}$' THEN RAISE EXCEPTION 'invalid modifier' USING ERRCODE='22023'; END IF;
     mid:=(m->>'id')::uuid; mq:=(m->>'quantity')::integer;
     SELECT max_qty INTO maxq FROM piyre.modifiers x WHERE x.tenant_id=t AND x.id=mid AND x.product_id=pid AND NOT x.archived;
     IF NOT FOUND OR mq>maxq OR mid=ANY(mids) THEN RAISE EXCEPTION 'modifier unavailable' USING ERRCODE='P0001'; END IF;
     mids:=array_append(mids,mid);
     normalized:=normalized||jsonb_build_array(jsonb_build_object('id',mid,'quantity',mq));
    END LOOP;
    SELECT coalesce(jsonb_agg(value ORDER BY value->>'id'),'[]'::jsonb) INTO normalized FROM jsonb_array_elements(normalized);
    INSERT INTO piyre.cart_lines(tenant_id,branch_id,cart_id,id,variant_id,qty,modifier_snapshot) VALUES(t,b,c,lid,vid,q,normalized);
   END LOOP;
   -- Aggregate across different modifier combinations for the same SKU.
   IF EXISTS(SELECT 1 FROM piyre.cart_lines WHERE (tenant_id,branch_id,cart_id)=(t,b,c) GROUP BY variant_id HAVING sum(qty)>1000)
   THEN RAISE EXCEPTION 'aggregate quantity limit' USING ERRCODE='22023'; END IF;
   UPDATE piyre.carts SET updated_at=clock_timestamp(),version=version+1 WHERE (tenant_id,branch_id,id)=(t,b,c);
  END IF;
 END IF;
 result:=piyre_authz.cart_snapshot(t,b,c);
 INSERT INTO piyre.cart_commands(customer_id,request_key,tenant_id,branch_id,cart_id,fingerprint,result) VALUES(a,k,t,b,c,fp,result);
 INSERT INTO piyre.audit_events(tenant_id,actor_id,action,target_ref,correlation_id) VALUES(t,a,'cart.'||lower(op),c::text,k);
 RETURN result;
END $$;
REVOKE ALL ON FUNCTION piyre_authz.cart_actor(),piyre_authz.cart_snapshot(uuid,uuid,uuid),
 piyre_authz.cart_read(uuid,uuid,uuid),piyre_authz.cart_mutate(uuid,uuid,uuid,uuid,bigint,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION piyre_authz.cart_read(uuid,uuid,uuid),
 piyre_authz.cart_mutate(uuid,uuid,uuid,uuid,bigint,text,jsonb) TO piyre_request_broker;
