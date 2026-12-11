-- F04.01: managed onboarding. Existing synthetic fixtures are not automatically approved.
ALTER TABLE piyre.platform_roles DROP CONSTRAINT platform_roles_role_check;
ALTER TABLE piyre.platform_roles ADD CONSTRAINT platform_roles_role_check CHECK(role IN ('SUPPORT','SECURITY_REVIEWER','MERCHANT_REVIEWER'));
CREATE TABLE piyre.merchant_onboarding (
 tenant_id uuid PRIMARY KEY REFERENCES piyre.tenants(id),
 applicant_id uuid NOT NULL REFERENCES piyre.users(id),
 registration_key uuid NOT NULL,
 display_name text NOT NULL CHECK(length(display_name) BETWEEN 2 AND 120),
 status text NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','APPROVED','REJECTED','SUSPENDED')),
 version bigint NOT NULL DEFAULT 1 CHECK(version>0),
 psp_state text NOT NULL DEFAULT 'SANDBOX_PENDING' CHECK(psp_state='SANDBOX_PENDING'),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(applicant_id,registration_key)
);
ALTER TABLE piyre.merchant_onboarding ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON piyre.merchant_onboarding FROM PUBLIC,piyre_actor,piyre_request_broker;
CREATE FUNCTION piyre_authz.onboarding_actor() RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a uuid:=piyre_authz.actor_id();
BEGIN
 IF a IS NULL OR NOT pg_has_role(session_user,'piyre_request_broker','MEMBER') OR NOT piyre_authz.privileged_session()
 THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 RETURN a;
END $$;
CREATE FUNCTION piyre_authz.register_merchant(k uuid,n text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a uuid:=piyre_authz.onboarding_actor(); rowdata piyre.merchant_onboarding%ROWTYPE; t uuid;
BEGIN
 IF k IS NULL OR n IS NULL OR n<>btrim(n) OR length(n) NOT BETWEEN 2 AND 120 OR n ~ '[[:cntrl:]]' THEN RAISE EXCEPTION 'invalid' USING ERRCODE='22023'; END IF;
 SELECT * INTO rowdata FROM piyre.merchant_onboarding WHERE applicant_id=a AND registration_key=k;
 IF FOUND THEN
  IF rowdata.display_name<>n THEN RAISE EXCEPTION 'conflict' USING ERRCODE='23505'; END IF;
  RETURN rowdata.tenant_id;
 END IF;
 INSERT INTO piyre.tenants(name,status) VALUES(n,'DRAFT') RETURNING id INTO t;
 INSERT INTO piyre.memberships(tenant_id,user_id,role) VALUES(t,a,'OWNER');
 INSERT INTO piyre.merchant_onboarding(tenant_id,applicant_id,registration_key,display_name) VALUES(t,a,k,n);
 INSERT INTO piyre.merchant_reviews(tenant_id,status) VALUES(t,'PENDING');
 INSERT INTO piyre.audit_events(tenant_id,actor_id,action,target_ref,correlation_id) VALUES(t,a,'merchant.registered',t::text,k);
 RETURN t;
END $$;
CREATE FUNCTION piyre_authz.review_merchant(t uuid,v bigint,decision text,evidence text) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a uuid:=piyre_authz.onboarding_actor(); rowdata piyre.merchant_onboarding%ROWTYPE; newstatus text;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM piyre.platform_roles WHERE user_id=a AND role='MERCHANT_REVIEWER' AND active)
 OR decision IS NULL OR decision NOT IN ('APPROVED','REJECTED','SUSPENDED') OR evidence IS NULL OR evidence !~ '^[a-zA-Z0-9_-]{8,80}$'
 THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 PERFORM 1 FROM piyre.tenants WHERE id=t FOR UPDATE;
 SELECT * INTO STRICT rowdata FROM piyre.merchant_onboarding WHERE tenant_id=t FOR UPDATE;
 IF rowdata.applicant_id=a OR EXISTS(SELECT 1 FROM piyre.memberships WHERE tenant_id=t AND user_id=a AND status='ACTIVE')
 OR rowdata.version IS DISTINCT FROM v
 OR NOT ((rowdata.status='PENDING' AND decision IN ('APPROVED','REJECTED')) OR (rowdata.status='APPROVED' AND decision='SUSPENDED'))
 THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 newstatus:=CASE decision WHEN 'APPROVED' THEN 'ACTIVE' WHEN 'SUSPENDED' THEN 'SUSPENDED' ELSE 'DRAFT' END;
 UPDATE piyre.tenants SET status=newstatus,updated_at=clock_timestamp() WHERE id=t;
 UPDATE piyre.merchant_onboarding SET status=decision,version=version+1 WHERE tenant_id=t;
 IF decision IN ('APPROVED','REJECTED') THEN
  INSERT INTO piyre.merchant_reviews(tenant_id,reviewer_id,status,evidence_ref) VALUES(t,a,decision,evidence);
 END IF;
 INSERT INTO piyre.audit_events(tenant_id,actor_id,action,target_ref,correlation_id) VALUES(t,a,'merchant.'||lower(decision),t::text||':'||evidence,gen_random_uuid());
 RETURN v+1;
END $$;
CREATE FUNCTION piyre_authz.onboarding_status(t uuid) RETURNS TABLE(tenant_id uuid,display_name text,status text,version bigint,psp_state text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a uuid:=piyre_authz.onboarding_actor();
BEGIN
 IF NOT EXISTS(SELECT 1 FROM piyre.memberships m WHERE m.tenant_id=t AND m.user_id=a AND m.role='OWNER' AND m.status='ACTIVE')
 AND NOT EXISTS(SELECT 1 FROM piyre.platform_roles p WHERE p.user_id=a AND p.role='MERCHANT_REVIEWER' AND p.active)
 THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 RETURN QUERY SELECT o.tenant_id,o.display_name,o.status,o.version,o.psp_state FROM piyre.merchant_onboarding o WHERE o.tenant_id=t;
END $$;
-- Limited obligations view; no financial mutation, PII, or new sales.
CREATE FUNCTION piyre_authz.suspended_orders(t uuid,b uuid) RETURNS TABLE(id uuid,public_code text,state text,version bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a uuid:=piyre_authz.onboarding_actor();
BEGIN
 IF NOT EXISTS(SELECT 1 FROM piyre.memberships m JOIN piyre.tenants x ON x.id=m.tenant_id WHERE m.tenant_id=t AND m.user_id=a AND m.role='OWNER' AND m.status='ACTIVE' AND x.status='SUSPENDED')
 OR NOT EXISTS(SELECT 1 FROM piyre.branches x WHERE x.tenant_id=t AND x.id=b)
 THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 RETURN QUERY SELECT o.id,o.public_code,o.state,o.version FROM piyre.orders o WHERE o.tenant_id=t AND o.branch_id=b AND o.state NOT IN ('COLLECTED','CANCELED') ORDER BY o.id LIMIT 100;
END $$;
REVOKE ALL ON FUNCTION piyre_authz.onboarding_actor(),piyre_authz.register_merchant(uuid,text),piyre_authz.review_merchant(uuid,bigint,text,text),piyre_authz.onboarding_status(uuid),piyre_authz.suspended_orders(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION piyre_authz.register_merchant(uuid,text),piyre_authz.review_merchant(uuid,bigint,text,text),piyre_authz.onboarding_status(uuid),piyre_authz.suspended_orders(uuid,uuid) TO piyre_request_broker;
CREATE OR REPLACE VIEW piyre.published_catalog WITH (security_barrier=true) AS
 SELECT p.tenant_id,p.id AS product_id,p.name,v.id AS variant_id
 FROM piyre.products p JOIN piyre.tenants t ON t.id=p.tenant_id
 JOIN piyre.variants v ON (v.tenant_id,v.product_id)=(p.tenant_id,p.id)
 JOIN piyre.merchant_onboarding m ON m.tenant_id=t.id AND m.status='APPROVED'
 WHERE p.status='PUBLISHED' AND t.status='ACTIVE' AND v.status='ACTIVE'
 AND EXISTS(SELECT 1 FROM piyre.branches b WHERE b.tenant_id=t.id AND b.status='ACTIVE');
-- Lock tenant before a new reservation/order can commit. Synthetic legacy rows without
-- onboarding remain available only to offline fixtures; publication still denies them.
CREATE FUNCTION piyre.guard_managed_sale() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE s text;
BEGIN
 SELECT status INTO s FROM piyre.tenants WHERE id=NEW.tenant_id FOR SHARE;
 IF s IS DISTINCT FROM 'ACTIVE' AND EXISTS(SELECT 1 FROM piyre.merchant_onboarding m WHERE m.tenant_id=NEW.tenant_id)
 THEN RAISE EXCEPTION 'merchant unavailable' USING ERRCODE='42501'; END IF;
 IF EXISTS(SELECT 1 FROM piyre.merchant_onboarding m WHERE m.tenant_id=NEW.tenant_id AND m.status<>'APPROVED')
 THEN RAISE EXCEPTION 'merchant unavailable' USING ERRCODE='42501'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER managed_reservation_guard BEFORE INSERT ON piyre.inventory_reservations FOR EACH ROW EXECUTE FUNCTION piyre.guard_managed_sale();
CREATE TRIGGER managed_order_guard BEFORE INSERT ON piyre.orders FOR EACH ROW EXECUTE FUNCTION piyre.guard_managed_sale();
REVOKE ALL ON FUNCTION piyre.guard_managed_sale() FROM PUBLIC;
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
    OR EXISTS(SELECT 1 FROM unnest(variants,quantities) AS x(v,q) WHERE v IS NULL OR q IS NULL OR q NOT BETWEEN 1 AND 1000)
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
  IF NOT EXISTS(SELECT 1 FROM piyre.branches br JOIN piyre.tenants tn ON tn.id=br.tenant_id
    WHERE (br.tenant_id,br.id)=(t,b) AND br.status='ACTIVE' AND tn.status='ACTIVE')
    THEN RAISE EXCEPTION 'reservation unavailable' USING ERRCODE='P0001'; END IF;
  -- One lock order for reserve/release/consume: stock rows in UUID order, then pickup slot.
  FOR line IN SELECT v,q FROM unnest(variants,quantities) AS x(v,q) ORDER BY v LOOP
    UPDATE piyre.stock_balances sb SET reserved=sb.reserved+line.q, version=sb.version+1
      WHERE (sb.tenant_id,sb.branch_id,sb.variant_id)=(t,b,line.v)
      AND sb.on_hand-sb.reserved>=line.q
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
  IF NOT FOUND OR slot.start_at<=clock_timestamp() THEN RAISE EXCEPTION 'reservation unavailable' USING ERRCODE='P0001'; END IF;
  INSERT INTO piyre.inventory_reservations(tenant_id,branch_id,customer_id,expires_at,request_key,request_fingerprint)
    VALUES(t,b,actor,LEAST(clock_timestamp()+interval '10 minutes',slot.start_at),k,fingerprint) RETURNING id INTO rid;
  INSERT INTO piyre.reservation_lines(tenant_id,branch_id,reservation_id,variant_id,qty)
    SELECT t,b,rid,v,q FROM unnest(variants,quantities) x(v,q);
  INSERT INTO piyre.slot_reservations(tenant_id,branch_id,reservation_id,slot_id,status) VALUES(t,b,rid,s,'ACTIVE');
  INSERT INTO piyre.stock_movements(tenant_id,branch_id,variant_id,delta,reserved_delta,reason,source_ref)
    SELECT t,b,v,0,q,'RESERVED',rid::text||':RESERVED' FROM unnest(variants,quantities) x(v,q);
  RETURN rid;
END $$;
