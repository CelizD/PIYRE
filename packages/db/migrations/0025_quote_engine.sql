-- F06.02: sandbox-only, server-priced quotes; historical quotes remain unchanged.
CREATE TABLE piyre.quote_policies(
 tenant_id uuid NOT NULL, branch_id uuid NOT NULL, version bigint NOT NULL CHECK(version>0),
 ttl_minutes integer NOT NULL CHECK(ttl_minutes BETWEEN 1 AND 15),
 discount_bps integer NOT NULL CHECK(discount_bps BETWEEN 0 AND 10000),
 tax_bps integer NOT NULL CHECK(tax_bps BETWEEN 0 AND 10000),
 tax_mode text NOT NULL CHECK(tax_mode IN ('INCLUDED','EXCLUSIVE')),
 approval_ref text NOT NULL CHECK(length(approval_ref) BETWEEN 1 AND 120),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,branch_id,version),
 FOREIGN KEY(tenant_id,branch_id) REFERENCES piyre.branches(tenant_id,id)
);
ALTER TABLE piyre.quote_policies ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON piyre.quote_policies FROM PUBLIC,piyre_actor,piyre_request_broker;
CREATE TRIGGER quote_policy_immutable BEFORE UPDATE OR DELETE ON piyre.quote_policies
 FOR EACH ROW EXECUTE FUNCTION piyre.reject_history_change();
CREATE FUNCTION piyre.guard_quote_policy() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 PERFORM 1 FROM piyre.branches WHERE (tenant_id,id)=(NEW.tenant_id,NEW.branch_id) FOR UPDATE;
 IF NEW.version<>coalesce((SELECT max(version) FROM piyre.quote_policies WHERE (tenant_id,branch_id)=(NEW.tenant_id,NEW.branch_id)),0)+1
 THEN RAISE EXCEPTION 'nonsequential policy' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER quote_policy_sequence BEFORE INSERT ON piyre.quote_policies FOR EACH ROW EXECUTE FUNCTION piyre.guard_quote_policy();
ALTER TABLE piyre.quotes ADD COLUMN customer_id uuid REFERENCES piyre.users(id),
 ADD COLUMN request_key uuid, ADD COLUMN cart_version bigint, ADD COLUMN slot_id uuid,
 ADD COLUMN policy_version bigint, ADD COLUMN created_at timestamptz, ADD COLUMN created_xid bigint,
 ADD COLUMN subtotal_minor bigint, ADD COLUMN discount_minor bigint, ADD COLUMN tax_minor bigint,
 ADD COLUMN tax_included boolean, ADD COLUMN policy_snapshot jsonb, ADD COLUMN line_count integer,
 ADD FOREIGN KEY(tenant_id,branch_id,slot_id) REFERENCES piyre.pickup_slots(tenant_id,branch_id,id),
 ADD FOREIGN KEY(tenant_id,branch_id,policy_version) REFERENCES piyre.quote_policies(tenant_id,branch_id,version),
 ADD CHECK(request_key IS NULL OR (customer_id IS NOT NULL AND cart_version IS NOT NULL AND cart_version>0
 AND slot_id IS NOT NULL AND policy_version IS NOT NULL AND created_at IS NOT NULL AND created_xid IS NOT NULL
 AND expires_at>created_at AND subtotal_minor IS NOT NULL AND subtotal_minor>=0 AND discount_minor IS NOT NULL
 AND discount_minor BETWEEN 0 AND subtotal_minor AND tax_minor IS NOT NULL AND tax_minor>=0
 AND tax_included IS NOT NULL AND policy_snapshot IS NOT NULL AND line_count IS NOT NULL AND line_count BETWEEN 1 AND 50
 AND total_minor::numeric=subtotal_minor::numeric-discount_minor+CASE WHEN tax_included THEN 0 ELSE tax_minor END
 AND (NOT tax_included OR tax_minor<=total_minor)));
CREATE UNIQUE INDEX quote_request_unique ON piyre.quotes(customer_id,request_key) WHERE request_key IS NOT NULL;
CREATE FUNCTION piyre.guard_quote_line_insert() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM piyre.quotes q WHERE (q.tenant_id,q.branch_id,q.id)=(NEW.tenant_id,NEW.branch_id,NEW.quote_id)
  AND q.request_key IS NOT NULL AND q.created_xid<>txid_current())
 THEN RAISE EXCEPTION 'quote sealed' USING ERRCODE='55000'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER quote_line_seal BEFORE INSERT ON piyre.quote_lines FOR EACH ROW EXECUTE FUNCTION piyre.guard_quote_line_insert();
CREATE FUNCTION piyre.check_managed_quote() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE n bigint; total numeric;
BEGIN
 IF NEW.request_key IS NOT NULL THEN
  SELECT count(*),sum(amount_minor) INTO n,total FROM piyre.quote_lines WHERE (tenant_id,branch_id,quote_id)=(NEW.tenant_id,NEW.branch_id,NEW.id);
  IF n<>NEW.line_count OR total IS DISTINCT FROM NEW.total_minor::numeric THEN RAISE EXCEPTION 'incomplete quote' USING ERRCODE='23514'; END IF;
 END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER quote_integrity AFTER INSERT ON piyre.quotes DEFERRABLE INITIALLY DEFERRED
 FOR EACH ROW EXECUTE FUNCTION piyre.check_managed_quote();
CREATE FUNCTION piyre_authz.quote_policy(t uuid,b uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a uuid:=piyre_authz.cart_actor(); p piyre.quote_policies%ROWTYPE;
BEGIN
 SELECT qp.* INTO p FROM piyre.quote_policies qp JOIN piyre.branches br ON (br.tenant_id,br.id)=(qp.tenant_id,qp.branch_id)
 JOIN piyre.tenants tn ON tn.id=br.tenant_id JOIN piyre.merchant_onboarding mo ON mo.tenant_id=tn.id
 WHERE (qp.tenant_id,qp.branch_id)=(t,b) AND tn.status='ACTIVE' AND br.status='ACTIVE' AND mo.status='APPROVED' ORDER BY qp.version DESC LIMIT 1;
 IF NOT FOUND THEN RAISE EXCEPTION 'quote policy unavailable' USING ERRCODE='P0001'; END IF;
 RETURN jsonb_build_object('version',p.version::text,'ttlMinutes',p.ttl_minutes,'discountBps',p.discount_bps,'taxBps',p.tax_bps,'taxMode',p.tax_mode,'mode','sandbox');
END $$;
CREATE FUNCTION piyre_authz.quote_snapshot(t uuid,b uuid,q uuid) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT jsonb_build_object('id',x.id,'tenant',x.tenant_id,'branch',x.branch_id,'cart',x.cart_id,'cartVersion',x.cart_version::text,
 'version',x.version::text,'slot',x.slot_id,'createdAt',x.created_at,'expiresAt',x.expires_at,'currency',x.currency,
 'subtotalMinor',x.subtotal_minor::text,'discountMinor',x.discount_minor::text,'taxMinor',x.tax_minor::text,
 'totalMinor',x.total_minor::text,'policy',x.policy_snapshot,
 'lines',(SELECT jsonb_agg(l.snapshot ORDER BY l.id) FROM piyre.quote_lines l WHERE (l.tenant_id,l.branch_id,l.quote_id)=(t,b,q)))
 FROM piyre.quotes x WHERE (x.tenant_id,x.branch_id,x.id)=(t,b,q) AND x.request_key IS NOT NULL
$$;
CREATE FUNCTION piyre_authz.quote_read(t uuid,b uuid,q uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a uuid:=piyre_authz.cart_actor();
BEGIN
 IF NOT EXISTS(SELECT 1 FROM piyre.quotes x WHERE (x.tenant_id,x.branch_id,x.id)=(t,b,q) AND x.customer_id=a AND x.request_key IS NOT NULL)
 THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 RETURN piyre_authz.quote_snapshot(t,b,q);
END $$;
CREATE FUNCTION piyre_authz.quote_create(t uuid,b uuid,c uuid,k uuid,expected bigint,s uuid,pv bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a uuid:=piyre_authz.cart_actor(); old piyre.quotes%ROWTYPE; cart piyre.carts%ROWTYPE;
 p piyre.quote_policies%ROWTYPE; slot piyre.pickup_slots%ROWTYPE; l record; price record; m jsonb; modrow piyre.modifiers%ROWTYPE;
 mods jsonb; lines jsonb:='[]'; ids uuid[]; stock record; available bigint; unit_price numeric; gross numeric; disc numeric;
 tax numeric; total numeric; subtotal numeric:=0; discounts numeric:=0; taxes numeric:=0; grand numeric:=0;
 start_ts timestamptz; expiry timestamptz; qid uuid:=gen_random_uuid(); qv bigint; policy jsonb; mq integer;
 lim constant numeric:=9223372036854775807;
BEGIN
 IF t IS NULL OR b IS NULL OR c IS NULL OR k IS NULL OR s IS NULL OR expected IS NULL OR expected<1 OR pv IS NULL OR pv<1
 THEN RAISE EXCEPTION 'invalid quote command' USING ERRCODE='22023'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('quote:'||a::text||':'||k::text,0));
 SELECT * INTO old FROM piyre.quotes WHERE customer_id=a AND request_key=k;
 IF FOUND THEN
  IF (old.tenant_id,old.branch_id,old.cart_id,old.cart_version,old.slot_id,old.policy_version) IS DISTINCT FROM (t,b,c,expected,s,pv)
  THEN RAISE EXCEPTION 'quote replay conflict' USING ERRCODE='23505'; END IF;
  RETURN piyre_authz.quote_snapshot(t,b,old.id);
 END IF;
 PERFORM 1 FROM piyre.tenants x JOIN piyre.merchant_onboarding mo ON mo.tenant_id=x.id
 WHERE x.id=t AND x.status='ACTIVE' AND mo.status='APPROVED' FOR SHARE OF x;
 IF NOT FOUND THEN RAISE EXCEPTION 'scope unavailable' USING ERRCODE='P0001'; END IF;
 PERFORM 1 FROM piyre.branches x WHERE (x.tenant_id,x.id)=(t,b) AND x.status='ACTIVE' AND x.currency='MXN' FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'scope unavailable' USING ERRCODE='P0001'; END IF;
 SELECT * INTO cart FROM piyre.carts x WHERE (x.tenant_id,x.branch_id,x.id)=(t,b,c) AND x.customer_id=a AND x.managed FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 IF cart.archived_at IS NOT NULL OR cart.version<>expected THEN RAISE EXCEPTION 'stale cart' USING ERRCODE='40001'; END IF;
 SELECT * INTO p FROM piyre.quote_policies WHERE (tenant_id,branch_id)=(t,b) ORDER BY version DESC LIMIT 1;
 IF NOT FOUND OR p.version<>pv THEN RAISE EXCEPTION 'stale or missing quote policy' USING ERRCODE='P0001'; END IF;
 start_ts:=clock_timestamp();
 policy:=jsonb_build_object('version',p.version::text,'ttlMinutes',p.ttl_minutes,'discountBps',p.discount_bps,'taxBps',p.tax_bps,'taxMode',p.tax_mode,'mode','sandbox','approvalRef',p.approval_ref);
 FOR l IN SELECT * FROM piyre.cart_lines WHERE (tenant_id,branch_id,cart_id)=(t,b,c) ORDER BY id LOOP
  SELECT pr.id product_id,pr.name product_name,v.label variant_name,v.sku,x.id price_id,x.amount_minor INTO STRICT price
  FROM piyre.variants v JOIN piyre.products pr ON (pr.tenant_id,pr.id)=(v.tenant_id,v.product_id)
  JOIN piyre.catalog_categories cat ON (cat.tenant_id,cat.id)=(pr.tenant_id,pr.category_id)
  JOIN piyre.catalog_offers o ON (o.tenant_id,o.variant_id)=(v.tenant_id,v.id)
  JOIN piyre.prices x ON (x.tenant_id,x.branch_id,x.variant_id)=(o.tenant_id,o.branch_id,o.variant_id)
  WHERE (v.tenant_id,v.id)=(t,l.variant_id) AND v.status='ACTIVE' AND pr.status='PUBLISHED' AND NOT cat.archived
  AND o.branch_id=b AND o.enabled AND x.currency='MXN' AND x.valid_from<=start_ts AND x.valid_until IS NULL;
  unit_price:=price.amount_minor; mods:='[]'; ids:=ARRAY[]::uuid[];
  IF l.qty NOT BETWEEN 1 AND 1000 OR jsonb_typeof(l.modifier_snapshot) IS DISTINCT FROM 'array' OR jsonb_array_length(l.modifier_snapshot)>20
  THEN RAISE EXCEPTION 'invalid cart line' USING ERRCODE='22023'; END IF;
  FOR m IN SELECT value FROM jsonb_array_elements(l.modifier_snapshot) LOOP
   IF jsonb_typeof(m) IS DISTINCT FROM 'object' OR m-ARRAY['id','quantity']<>'{}' OR jsonb_typeof(m->'id') IS DISTINCT FROM 'string'
   OR jsonb_typeof(m->'quantity') IS DISTINCT FROM 'number' OR (m->>'quantity') !~ '^[1-9][0-9]{0,2}$'
   THEN RAISE EXCEPTION 'invalid modifier' USING ERRCODE='22023'; END IF;
   mq:=(m->>'quantity')::int;
   SELECT * INTO modrow FROM piyre.modifiers WHERE (tenant_id,id,product_id)=(t,(m->>'id')::uuid,price.product_id) AND NOT archived;
   IF NOT FOUND OR mq>modrow.max_qty OR modrow.id=ANY(ids) THEN RAISE EXCEPTION 'modifier unavailable' USING ERRCODE='P0001'; END IF;
   ids:=array_append(ids,modrow.id); unit_price:=unit_price+modrow.amount_minor::numeric*mq;
   mods:=mods||jsonb_build_array(jsonb_build_object('id',modrow.id,'name',modrow.name,'quantity',mq,'unitMinor',modrow.amount_minor::text));
  END LOOP;
  gross:=unit_price*l.qty;
  disc:=div(2*gross*p.discount_bps+10000,20000);
  IF p.tax_mode='INCLUDED' THEN
   tax:=div(2*(gross-disc)*p.tax_bps+10000+p.tax_bps,2*(10000+p.tax_bps)); total:=gross-disc;
  ELSE
   tax:=div(2*(gross-disc)*p.tax_bps+10000,20000); total:=gross-disc+tax;
  END IF;
  subtotal:=subtotal+gross; discounts:=discounts+disc; taxes:=taxes+tax; grand:=grand+total;
  IF greatest(unit_price,subtotal,discounts,taxes,grand)>lim THEN RAISE EXCEPTION 'quote amount overflow' USING ERRCODE='22023'; END IF;
  lines:=lines||jsonb_build_array(jsonb_build_object('id',l.id,'product',price.product_id,'productName',price.product_name,
   'variant',l.variant_id,'variantName',price.variant_name,'sku',price.sku,'priceId',price.price_id,'baseUnitMinor',price.amount_minor::text,
   'unitMinor',unit_price::text,'quantity',l.qty,'modifiers',mods,'subtotalMinor',gross::text,'discountMinor',disc::text,'taxMinor',tax::text,'totalMinor',total::text));
 END LOOP;
 IF jsonb_array_length(lines) NOT BETWEEN 1 AND 50 THEN RAISE EXCEPTION 'empty or oversized cart' USING ERRCODE='P0001'; END IF;
 -- Share locks, deterministic SKU order, then slot. No reservation and no financial writes.
 FOR stock IN SELECT variant_id,sum(qty) qty FROM piyre.cart_lines WHERE (tenant_id,branch_id,cart_id)=(t,b,c) GROUP BY variant_id ORDER BY variant_id LOOP
  SELECT on_hand-reserved INTO available FROM piyre.stock_balances WHERE (tenant_id,branch_id,variant_id)=(t,b,stock.variant_id) FOR SHARE;
  IF NOT FOUND OR stock.qty>1000 OR available<stock.qty THEN RAISE EXCEPTION 'insufficient stock' USING ERRCODE='P0001'; END IF;
 END LOOP;
 SELECT * INTO slot FROM piyre.pickup_slots WHERE (tenant_id,branch_id,id)=(t,b,s) FOR SHARE;
 IF NOT FOUND OR NOT slot.enabled OR slot.start_at<=clock_timestamp() OR slot.reserved::bigint+slot.booked>=slot.capacity
 OR NOT piyre_authz.branch_slot_available(t,b,slot.start_at,slot.end_at)
 THEN RAISE EXCEPTION 'slot unavailable' USING ERRCODE='P0001'; END IF;
 expiry:=least(start_ts+make_interval(mins=>p.ttl_minutes),slot.start_at);
 IF expiry<=clock_timestamp() THEN RAISE EXCEPTION 'quote already expired' USING ERRCODE='P0001'; END IF;
 SELECT coalesce(max(version),0)+1 INTO qv FROM piyre.quotes WHERE (tenant_id,branch_id,cart_id)=(t,b,c);
 INSERT INTO piyre.quotes(tenant_id,branch_id,id,cart_id,version,expires_at,total_minor,currency,customer_id,request_key,cart_version,
 slot_id,policy_version,created_at,created_xid,subtotal_minor,discount_minor,tax_minor,tax_included,policy_snapshot,line_count)
 VALUES(t,b,qid,c,qv,expiry,grand::bigint,'MXN',a,k,expected,s,pv,start_ts,txid_current(),subtotal::bigint,discounts::bigint,taxes::bigint,p.tax_mode='INCLUDED',policy,jsonb_array_length(lines));
 INSERT INTO piyre.quote_lines(tenant_id,branch_id,quote_id,id,snapshot,qty,amount_minor)
 SELECT t,b,qid,(value->>'id')::uuid,value,(value->>'quantity')::int,(value->>'totalMinor')::bigint FROM jsonb_array_elements(lines);
 INSERT INTO piyre.audit_events(tenant_id,actor_id,action,target_ref,correlation_id) VALUES(t,a,'quote.created',qid::text,k);
 RETURN piyre_authz.quote_snapshot(t,b,qid);
EXCEPTION WHEN no_data_found OR too_many_rows THEN RAISE EXCEPTION 'price unavailable or ambiguous' USING ERRCODE='P0001';
END $$;
REVOKE ALL ON FUNCTION piyre.guard_quote_policy(),piyre.guard_quote_line_insert(),piyre.check_managed_quote(),
 piyre_authz.quote_snapshot(uuid,uuid,uuid),piyre_authz.quote_policy(uuid,uuid),piyre_authz.quote_read(uuid,uuid,uuid),
 piyre_authz.quote_create(uuid,uuid,uuid,uuid,bigint,uuid,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION piyre_authz.quote_policy(uuid,uuid),piyre_authz.quote_read(uuid,uuid,uuid),
 piyre_authz.quote_create(uuid,uuid,uuid,uuid,bigint,uuid,bigint) TO piyre_request_broker;
