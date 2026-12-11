-- F04.03: tenant catalog CAS, append-only versions and branch offers.
CREATE TABLE piyre.catalog_categories(
 tenant_id uuid NOT NULL REFERENCES piyre.tenants(id), id uuid NOT NULL,
 parent_id uuid, name text NOT NULL, archived boolean NOT NULL DEFAULT false,
 PRIMARY KEY(tenant_id,id), FOREIGN KEY(tenant_id,parent_id) REFERENCES piyre.catalog_categories(tenant_id,id),
 CHECK(parent_id IS DISTINCT FROM id)
);
CREATE TABLE piyre.catalog_offers(
 tenant_id uuid NOT NULL, branch_id uuid NOT NULL, variant_id uuid NOT NULL, enabled boolean NOT NULL,
 PRIMARY KEY(tenant_id,branch_id,variant_id),
 FOREIGN KEY(tenant_id,branch_id) REFERENCES piyre.branches(tenant_id,id),
 FOREIGN KEY(tenant_id,variant_id) REFERENCES piyre.variants(tenant_id,id)
);
ALTER TABLE piyre.catalog_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE piyre.catalog_offers ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON piyre.catalog_categories,piyre.catalog_offers FROM PUBLIC,piyre_actor,piyre_request_broker;
ALTER TABLE piyre.products ADD COLUMN category_id uuid, ADD COLUMN description text NOT NULL DEFAULT '',
 ADD FOREIGN KEY(tenant_id,category_id) REFERENCES piyre.catalog_categories(tenant_id,id);
ALTER TABLE piyre.variants ADD COLUMN label text NOT NULL DEFAULT '', ADD COLUMN barcode text;
CREATE UNIQUE INDEX variant_barcode_unique ON piyre.variants(tenant_id,barcode) WHERE barcode IS NOT NULL;
ALTER TABLE piyre.modifiers ADD COLUMN archived boolean NOT NULL DEFAULT false, ADD COLUMN max_qty integer NOT NULL DEFAULT 1 CHECK(max_qty BETWEEN 1 AND 100);
ALTER TABLE piyre.media_assets ADD COLUMN published boolean NOT NULL DEFAULT false;
ALTER TABLE piyre.catalog_versions ADD COLUMN request_key uuid, ADD COLUMN actor_id uuid REFERENCES piyre.users(id), ADD COLUMN fingerprint jsonb;
CREATE UNIQUE INDEX catalog_request_unique ON piyre.catalog_versions(tenant_id,request_key) WHERE request_key IS NOT NULL;
ALTER POLICY owner_product_update ON piyre.products USING(piyre_authz.tenant_role(tenant_id,ARRAY['OWNER']) AND status='DRAFT' AND category_id IS NULL) WITH CHECK(piyre_authz.tenant_role(tenant_id,ARRAY['OWNER']) AND status='DRAFT' AND category_id IS NULL);
ALTER POLICY owner_product_delete ON piyre.products USING(piyre_authz.tenant_role(tenant_id,ARRAY['OWNER']) AND status='DRAFT' AND category_id IS NULL);
CREATE FUNCTION piyre_authz.catalog_text(s text,lim integer) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
 SELECT s IS NOT NULL AND s=btrim(s) AND length(s) BETWEEN 1 AND lim AND s !~ '[[:cntrl:]<>]'
$$;
CREATE FUNCTION piyre_authz.catalog_amount(s text) RETURNS bigint LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog AS $$
BEGIN
 IF s IS NULL OR s !~ '^(0|[1-9][0-9]{0,11})$' THEN RAISE EXCEPTION 'invalid amount' USING ERRCODE='22023'; END IF;
 RETURN s::bigint;
END $$;
CREATE FUNCTION piyre_authz.catalog_snapshot(t uuid) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT jsonb_build_object(
 'categories',coalesce((SELECT jsonb_agg(to_jsonb(x) ORDER BY x.id) FROM piyre.catalog_categories x WHERE x.tenant_id=t),'[]'),
 'products',coalesce((SELECT jsonb_agg(to_jsonb(x)||jsonb_build_object('version',x.version::text) ORDER BY x.id) FROM piyre.products x WHERE x.tenant_id=t),'[]'),
 'variants',coalesce((SELECT jsonb_agg(to_jsonb(x) ORDER BY x.id) FROM piyre.variants x WHERE x.tenant_id=t),'[]'),
 'modifiers',coalesce((SELECT jsonb_agg(to_jsonb(x)||jsonb_build_object('amount_minor',x.amount_minor::text) ORDER BY x.id) FROM piyre.modifiers x WHERE x.tenant_id=t),'[]'),
 'media',coalesce((SELECT jsonb_agg(to_jsonb(x) ORDER BY x.id) FROM piyre.media_assets x WHERE x.tenant_id=t),'[]'),
 'offers',coalesce((SELECT jsonb_agg(to_jsonb(x) ORDER BY x.branch_id,x.variant_id) FROM piyre.catalog_offers x WHERE x.tenant_id=t),'[]'),
 'prices',coalesce((SELECT jsonb_agg(to_jsonb(x)||jsonb_build_object('amount_minor',x.amount_minor::text) ORDER BY x.branch_id,x.variant_id,x.valid_from) FROM piyre.prices x WHERE x.tenant_id=t AND x.valid_until IS NULL),'[]'))
$$;
CREATE FUNCTION piyre_authz.catalog_mutate(t uuid,k uuid,v bigint,op text,d jsonb) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a uuid; cv bigint; old piyre.catalog_versions%ROWTYPE; i uuid; p uuid; b uuid; parent uuid; nm text; st text; amount bigint; flag boolean; tick timestamptz; fp jsonb; q integer;
BEGIN
 IF k IS NULL OR v IS NULL OR v<0 OR op IS NULL OR jsonb_typeof(d) IS DISTINCT FROM 'object' OR octet_length(d::text)>16384 THEN RAISE EXCEPTION 'invalid' USING ERRCODE='22023'; END IF;
 -- Common tenant lock serializes publication, reservation and suspension.
 a:=piyre_authz.onboarding_actor();
 IF NOT EXISTS(SELECT 1 FROM piyre.memberships x WHERE x.tenant_id=t AND x.user_id=a AND x.role='OWNER' AND x.status='ACTIVE') THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 PERFORM 1 FROM piyre.tenants WHERE id=t FOR UPDATE;
 a:=piyre_authz.branch_owner(t);
 IF EXISTS(SELECT 1 FROM jsonb_object_keys(d) AS x(key) WHERE NOT x.key=ANY(
  CASE op WHEN 'CATEGORY' THEN ARRAY['id','parent','name','archived']
  WHEN 'PRODUCT' THEN ARRAY['id','category','name','description','status']
  WHEN 'VARIANT' THEN ARRAY['id','product','name','sku','barcode','status']
  WHEN 'MODIFIER' THEN ARRAY['id','product','name','amount','maxQty','archived']
  WHEN 'MEDIA' THEN ARRAY['id','product','published']
  WHEN 'OFFER' THEN ARRAY['id','branch','amount','enabled'] ELSE ARRAY[]::text[] END)) THEN RAISE EXCEPTION 'unknown field'; END IF;
 fp:=jsonb_build_object('op',op,'body',d,'version',v);
 SELECT * INTO old FROM piyre.catalog_versions WHERE tenant_id=t AND request_key=k;
 IF FOUND THEN
  IF old.actor_id IS DISTINCT FROM a OR old.fingerprint IS DISTINCT FROM fp THEN RAISE EXCEPTION 'replay conflict' USING ERRCODE='23505'; END IF;
  RETURN old.version;
 END IF;
 SELECT coalesce(max(version),0) INTO cv FROM piyre.catalog_versions WHERE tenant_id=t;
 IF cv<>v THEN RAISE EXCEPTION 'stale' USING ERRCODE='40001'; END IF;
 IF EXISTS(SELECT 1 FROM jsonb_each(d) AS x(key,value) WHERE x.key NOT IN ('archived','published','enabled','maxQty') AND jsonb_typeof(x.value) NOT IN ('string','null')) THEN RAISE EXCEPTION 'invalid type'; END IF;
 i:=(d->>'id')::uuid; nm:=d->>'name'; st:=d->>'status'; p:=(d->>'product')::uuid;
 IF i IS NULL THEN RAISE EXCEPTION 'invalid id'; END IF;
 IF op='CATEGORY' THEN
  parent:=(d->>'parent')::uuid;
  IF NOT piyre_authz.catalog_text(nm,120) OR jsonb_typeof(d->'archived') IS DISTINCT FROM 'boolean' THEN RAISE EXCEPTION 'invalid category'; END IF;
  flag:=(d->>'archived')::boolean;
  IF parent=i OR (parent IS NOT NULL AND NOT EXISTS(SELECT 1 FROM piyre.catalog_categories c WHERE c.tenant_id=t AND c.id=parent AND c.parent_id IS NULL AND NOT c.archived))
  OR (parent IS NOT NULL AND EXISTS(SELECT 1 FROM piyre.catalog_categories c WHERE c.tenant_id=t AND c.parent_id=i))
  OR (flag AND (EXISTS(SELECT 1 FROM piyre.catalog_categories c WHERE c.tenant_id=t AND c.parent_id=i AND NOT c.archived) OR EXISTS(SELECT 1 FROM piyre.products x WHERE x.tenant_id=t AND x.category_id=i AND x.status<>'ARCHIVED')))
  THEN RAISE EXCEPTION 'invalid category tree'; END IF;
  INSERT INTO piyre.catalog_categories(tenant_id,id,parent_id,name,archived) VALUES(t,i,parent,nm,flag)
   ON CONFLICT(tenant_id,id) DO UPDATE SET parent_id=excluded.parent_id,name=excluded.name,archived=excluded.archived;
 ELSIF op='PRODUCT' THEN
  parent:=(d->>'category')::uuid;
  IF NOT piyre_authz.catalog_text(nm,120) OR d->>'description' IS NULL OR length(d->>'description')>2000 OR (d->>'description') ~ '[[:cntrl:]<>]'
   OR st IS NULL OR st NOT IN ('DRAFT','PUBLISHED','ARCHIVED')
   OR NOT EXISTS(SELECT 1 FROM piyre.catalog_categories c WHERE c.tenant_id=t AND c.id=parent AND NOT c.archived)
   OR EXISTS(SELECT 1 FROM piyre.products x WHERE x.tenant_id=t AND x.id=i AND x.status='ARCHIVED')
   THEN RAISE EXCEPTION 'invalid product'; END IF;
  IF NOT EXISTS(SELECT 1 FROM piyre.products x WHERE x.tenant_id=t AND x.id=i) AND st<>'DRAFT' THEN RAISE EXCEPTION 'initial draft required'; END IF;
  IF st='PUBLISHED' AND NOT EXISTS(SELECT 1 FROM piyre.variants x JOIN piyre.catalog_offers o ON (o.tenant_id,o.variant_id)=(x.tenant_id,x.id)
   JOIN piyre.branches br ON (br.tenant_id,br.id)=(o.tenant_id,o.branch_id)
   JOIN piyre.prices pr ON (pr.tenant_id,pr.branch_id,pr.variant_id)=(o.tenant_id,o.branch_id,o.variant_id)
   WHERE x.tenant_id=t AND x.product_id=i AND x.status='ACTIVE' AND o.enabled AND br.status='ACTIVE' AND pr.valid_until IS NULL)
   THEN RAISE EXCEPTION 'publication requires active offer'; END IF;
  INSERT INTO piyre.products(tenant_id,id,name,description,category_id,status) VALUES(t,i,nm,d->>'description',parent,st)
   ON CONFLICT(tenant_id,id) DO UPDATE SET name=excluded.name,description=excluded.description,category_id=excluded.category_id,status=excluded.status,version=piyre.products.version+1;
 ELSIF op='VARIANT' THEN
  IF NOT piyre_authz.catalog_text(nm,120) OR st IS NULL OR st NOT IN ('ACTIVE','ARCHIVED') OR (d->>'sku') IS NULL OR (d->>'sku') !~ '^[A-Z0-9_-]{1,64}$'
   OR (d->>'barcode' IS NOT NULL AND (d->>'barcode') !~ '^[0-9]{8,14}$')
   OR NOT EXISTS(SELECT 1 FROM piyre.products x WHERE x.tenant_id=t AND x.id=p AND x.category_id IS NOT NULL AND x.status<>'ARCHIVED')
   OR EXISTS(SELECT 1 FROM piyre.variants x WHERE x.tenant_id=t AND x.id=i AND (x.product_id<>p OR x.status='ARCHIVED'))
   THEN RAISE EXCEPTION 'invalid variant'; END IF;
  INSERT INTO piyre.variants(tenant_id,id,product_id,sku,label,barcode,status) VALUES(t,i,p,d->>'sku',nm,d->>'barcode',st)
   ON CONFLICT(tenant_id,id) DO UPDATE SET sku=excluded.sku,label=excluded.label,barcode=excluded.barcode,status=excluded.status;
 ELSIF op='MODIFIER' THEN
  IF jsonb_typeof(d->'amount') IS DISTINCT FROM 'string' THEN RAISE EXCEPTION 'amount string required'; END IF; amount:=piyre_authz.catalog_amount(d->>'amount'); q:=(d->>'maxQty')::integer;
  IF NOT piyre_authz.catalog_text(nm,120) OR jsonb_typeof(d->'maxQty') IS DISTINCT FROM 'number' OR q IS NULL OR q NOT BETWEEN 1 AND 100 OR jsonb_typeof(d->'archived') IS DISTINCT FROM 'boolean'
   OR NOT EXISTS(SELECT 1 FROM piyre.products x WHERE x.tenant_id=t AND x.id=p AND x.category_id IS NOT NULL AND x.status<>'ARCHIVED')
   OR EXISTS(SELECT 1 FROM piyre.modifiers x WHERE x.tenant_id=t AND x.id=i AND x.product_id<>p) THEN RAISE EXCEPTION 'invalid modifier'; END IF;
  INSERT INTO piyre.modifiers(tenant_id,id,product_id,name,amount_minor,max_qty,archived) VALUES(t,i,p,nm,amount,q,(d->>'archived')::boolean)
   ON CONFLICT(tenant_id,id) DO UPDATE SET name=excluded.name,amount_minor=excluded.amount_minor,max_qty=excluded.max_qty,archived=excluded.archived;
 ELSIF op='MEDIA' THEN
  IF jsonb_typeof(d->'published') IS DISTINCT FROM 'boolean'
   OR NOT EXISTS(SELECT 1 FROM piyre.products x WHERE x.tenant_id=t AND x.id=p AND x.category_id IS NOT NULL AND x.status<>'ARCHIVED')
   OR EXISTS(SELECT 1 FROM piyre.media_assets x WHERE x.tenant_id=t AND x.id=i AND (x.product_id<>p OR x.object_ref<>t::text||'/'||p::text||'/'||i::text)) THEN RAISE EXCEPTION 'invalid media'; END IF;
  INSERT INTO piyre.media_assets(tenant_id,id,product_id,object_ref,published) VALUES(t,i,p,t::text||'/'||p::text||'/'||i::text,(d->>'published')::boolean)
   ON CONFLICT(tenant_id,id) DO UPDATE SET published=excluded.published;
 ELSIF op='OFFER' THEN
  b:=(d->>'branch')::uuid; IF jsonb_typeof(d->'amount') IS DISTINCT FROM 'string' THEN RAISE EXCEPTION 'amount string required'; END IF; amount:=piyre_authz.catalog_amount(d->>'amount');
  IF jsonb_typeof(d->'enabled') IS DISTINCT FROM 'boolean'
   OR NOT EXISTS(SELECT 1 FROM piyre.branches x WHERE x.tenant_id=t AND x.id=b AND x.status<>'CLOSED')
   OR NOT EXISTS(SELECT 1 FROM piyre.variants x JOIN piyre.products z ON (z.tenant_id,z.id)=(x.tenant_id,x.product_id) WHERE x.tenant_id=t AND x.id=i AND x.status='ACTIVE' AND z.status<>'ARCHIVED' AND z.category_id IS NOT NULL)
   THEN RAISE EXCEPTION 'invalid offer'; END IF;
  tick:=clock_timestamp();
  IF EXISTS(SELECT 1 FROM piyre.prices x WHERE x.tenant_id=t AND x.branch_id=b AND x.variant_id=i AND x.valid_from>=tick) THEN RAISE EXCEPTION 'future price conflict'; END IF;
  UPDATE piyre.prices SET valid_until=tick WHERE tenant_id=t AND branch_id=b AND variant_id=i AND valid_until IS NULL;
  INSERT INTO piyre.prices(tenant_id,branch_id,variant_id,amount_minor,currency,valid_from) VALUES(t,b,i,amount,'MXN',tick);
  INSERT INTO piyre.catalog_offers(tenant_id,branch_id,variant_id,enabled) VALUES(t,b,i,(d->>'enabled')::boolean)
   ON CONFLICT(tenant_id,branch_id,variant_id) DO UPDATE SET enabled=excluded.enabled;
 ELSE RAISE EXCEPTION 'invalid command'; END IF;
 INSERT INTO piyre.catalog_versions(tenant_id,version,snapshot,request_key,actor_id,fingerprint) VALUES(t,cv+1,piyre_authz.catalog_snapshot(t),k,a,fp);
 INSERT INTO piyre.audit_events(tenant_id,actor_id,action,target_ref,correlation_id) VALUES(t,a,'catalog.changed',i::text,k);
 RETURN cv+1;
END $$;
CREATE FUNCTION piyre_authz.catalog_read(t uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 PERFORM piyre_authz.branch_owner(t);
 RETURN jsonb_build_object('version',(SELECT coalesce(max(version),0)::text FROM piyre.catalog_versions WHERE tenant_id=t),'catalog',piyre_authz.catalog_snapshot(t));
END $$;
REVOKE ALL ON FUNCTION piyre_authz.catalog_text(text,integer),piyre_authz.catalog_amount(text),piyre_authz.catalog_snapshot(uuid),piyre_authz.catalog_mutate(uuid,uuid,bigint,text,jsonb),piyre_authz.catalog_read(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION piyre_authz.catalog_mutate(uuid,uuid,bigint,text,jsonb),piyre_authz.catalog_read(uuid) TO piyre_request_broker;
CREATE OR REPLACE VIEW piyre.published_catalog WITH (security_barrier=true) AS
 SELECT p.tenant_id,p.id AS product_id,p.name,v.id AS variant_id
 FROM piyre.products p JOIN piyre.tenants t ON t.id=p.tenant_id
 JOIN piyre.variants v ON (v.tenant_id,v.product_id)=(p.tenant_id,p.id)
 JOIN piyre.merchant_onboarding m ON m.tenant_id=t.id AND m.status='APPROVED'
 WHERE p.status='PUBLISHED' AND t.status='ACTIVE' AND v.status='ACTIVE'
 AND EXISTS(SELECT 1 FROM piyre.branches b WHERE b.tenant_id=t.id AND b.status='ACTIVE' AND
 (p.category_id IS NULL OR EXISTS(SELECT 1 FROM piyre.catalog_offers o WHERE o.tenant_id=t.id AND o.branch_id=b.id AND o.variant_id=v.id AND o.enabled)));
-- Existing reservations are not rewritten. New managed variants require branch offer.
CREATE FUNCTION piyre_authz.catalog_can_reserve(t uuid,b uuid,i uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT EXISTS(SELECT 1 FROM piyre.variants v JOIN piyre.products p ON (p.tenant_id,p.id)=(v.tenant_id,v.product_id)
 WHERE v.tenant_id=t AND v.id=i AND (p.category_id IS NULL OR EXISTS(SELECT 1 FROM piyre.catalog_offers o JOIN piyre.prices pr ON (pr.tenant_id,pr.branch_id,pr.variant_id)=(o.tenant_id,o.branch_id,o.variant_id)
 WHERE o.tenant_id=t AND o.branch_id=b AND o.variant_id=i AND o.enabled AND pr.valid_from<=statement_timestamp() AND pr.valid_until IS NULL)))
$$;
REVOKE ALL ON FUNCTION piyre_authz.catalog_can_reserve(uuid,uuid,uuid) FROM PUBLIC;
CREATE OR REPLACE FUNCTION piyre_commands.reserve(t uuid,b uuid,s uuid,k uuid,variants uuid[],quantities integer[])
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE actor uuid; fingerprint jsonb; rid uuid; existing piyre.inventory_reservations%ROWTYPE;
        line record; slot piyre.pickup_slots%ROWTYPE; changed integer;
BEGIN
  actor:=piyre_authz.actor_id();
  IF actor IS NULL THEN RAISE EXCEPTION 'unauthorized' USING ERRCODE='42501'; END IF;
  IF t IS NULL OR b IS NULL OR s IS NULL OR k IS NULL OR variants IS NULL OR quantities IS NULL
    OR cardinality(variants) NOT BETWEEN 1 AND 50 OR cardinality(variants)<>cardinality(quantities)
    OR array_ndims(variants)<>1 OR array_ndims(quantities)<>1
    OR EXISTS(SELECT 1 FROM unnest(variants,quantities) AS x(v,q) WHERE v IS NULL OR jsonb_typeof(d->'maxQty') IS DISTINCT FROM 'number' OR q IS NULL OR q NOT BETWEEN 1 AND 1000)
    OR (SELECT count(DISTINCT v) FROM unnest(variants) v)<>cardinality(variants)
  THEN RAISE EXCEPTION 'invalid reservation input' USING ERRCODE='22023'; END IF;
  SELECT jsonb_build_object('branch',b,'slot',s,'lines',jsonb_agg(jsonb_build_array(v,q) ORDER BY v))
    INTO fingerprint FROM unnest(variants,quantities) AS x(v,q);
  -- Serialize idempotency replay before resource locks; collisions only cause extra waiting.
  PERFORM pg_advisory_xact_lock(hashtextextended(t::text||':'||actor::text||':'||k::text,0));
  SELECT * INTO existing FROM piyre.inventory_reservations WHERE tenant_id=t AND customer_id=actor AND request_key=k;
  IF FOUND THEN
    IF existing.request_fingerprint IS DISTINCT FROM fingerprint THEN
      RAISE EXCEPTION 'idempotency conflict' USING ERRCODE='23505';
    END IF;
    RETURN existing.id;
  END IF;
  -- Tenant lock serializes new reservations with suspension, before stock locks.
  PERFORM 1 FROM piyre.tenants tn JOIN piyre.merchant_onboarding m ON m.tenant_id=tn.id
    WHERE tn.id=t AND tn.status='ACTIVE' AND m.status='APPROVED' FOR SHARE OF tn;
  IF NOT FOUND THEN RAISE EXCEPTION 'reservation unavailable' USING ERRCODE='P0001'; END IF;
  PERFORM 1 FROM piyre.branches br WHERE br.tenant_id=t AND br.id=b AND br.status='ACTIVE' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'reservation unavailable' USING ERRCODE='P0001'; END IF;
  -- One lock order for reserve/release/consume: stock rows in UUID order, then pickup slot.
  FOR line IN SELECT v,q FROM unnest(variants,quantities) AS x(v,q) ORDER BY v LOOP
    UPDATE piyre.stock_balances sb SET reserved=sb.reserved+line.q, version=sb.version+1
      WHERE (sb.tenant_id,sb.branch_id,sb.variant_id)=(t,b,line.v)
      AND sb.on_hand-sb.reserved>=line.q AND piyre_authz.catalog_can_reserve(t,b,line.v)
      AND EXISTS(SELECT 1 FROM piyre.variants va JOIN piyre.products pr
        ON (pr.tenant_id,pr.id)=(va.tenant_id,va.product_id)
        WHERE (va.tenant_id,va.id)=(t,line.v) AND va.status='ACTIVE' AND pr.status='PUBLISHED');
    GET DIAGNOSTICS changed=ROW_COUNT;
    IF changed<>1 THEN RAISE EXCEPTION 'reservation unavailable' USING ERRCODE='P0001'; END IF;
  END LOOP;
  UPDATE piyre.pickup_slots ps SET reserved=ps.reserved+1,version=ps.version+1
    WHERE (ps.tenant_id,ps.branch_id,ps.id)=(t,b,s)
      AND ps.reserved::bigint+ps.booked::bigint<ps.capacity AND ps.start_at>clock_timestamp()
    RETURNING * INTO slot;
  IF NOT FOUND OR slot.start_at<=clock_timestamp() OR NOT piyre_authz.branch_slot_available(t,b,slot.start_at,slot.end_at) THEN RAISE EXCEPTION 'reservation unavailable' USING ERRCODE='P0001'; END IF;
  INSERT INTO piyre.inventory_reservations(tenant_id,branch_id,customer_id,expires_at,request_key,request_fingerprint)
    VALUES(t,b,actor,LEAST(clock_timestamp()+interval '10 minutes',slot.start_at),k,fingerprint) RETURNING id INTO rid;
  INSERT INTO piyre.reservation_lines(tenant_id,branch_id,reservation_id,variant_id,qty)
    SELECT t,b,rid,v,q FROM unnest(variants,quantities) x(v,q);
  INSERT INTO piyre.slot_reservations(tenant_id,branch_id,reservation_id,slot_id,status) VALUES(t,b,rid,s,'ACTIVE');
  INSERT INTO piyre.stock_movements(tenant_id,branch_id,variant_id,delta,reserved_delta,reason,source_ref)
    SELECT t,b,v,0,q,'RESERVED',rid::text||':RESERVED' FROM unnest(variants,quantities) x(v,q);
  RETURN rid;
END $$;
