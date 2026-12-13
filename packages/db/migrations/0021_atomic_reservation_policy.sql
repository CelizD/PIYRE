-- F05.03: versioned sandbox policy, quota serialized per identity/scope, atomic reservation.
CREATE TABLE piyre.reservation_policies (
 tenant_id uuid NOT NULL, branch_id uuid NOT NULL, version bigint NOT NULL CHECK(version>0),
 actor_id uuid NOT NULL REFERENCES piyre.users(id), request_key uuid NOT NULL,
 ttl_minutes integer NOT NULL CHECK(ttl_minutes BETWEEN 1 AND 30),
 active_limit integer NOT NULL CHECK(active_limit BETWEEN 1 AND 10),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,branch_id,version), UNIQUE(tenant_id,branch_id,request_key),
 FOREIGN KEY(tenant_id,branch_id) REFERENCES piyre.branches(tenant_id,id)
);
ALTER TABLE piyre.reservation_policies ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON piyre.reservation_policies FROM PUBLIC,piyre_actor,piyre_request_broker,piyre_catalog_reader,piyre_identity_service,piyre_session_service,piyre_fake_psp_service;
CREATE TRIGGER reservation_policies_immutable BEFORE UPDATE OR DELETE ON piyre.reservation_policies
 FOR EACH ROW EXECUTE FUNCTION piyre.reject_history_change();

-- NULL on historic reservations: never invent a policy snapshot for old data.
ALTER TABLE piyre.inventory_reservations
 ADD COLUMN reserved_at timestamptz,
 ADD COLUMN policy_version bigint,
 ADD COLUMN policy_ttl_minutes integer,
 ADD COLUMN policy_active_limit integer,
 ADD CONSTRAINT reservation_policy_snapshot CHECK(
  (reserved_at IS NULL AND policy_version IS NULL AND policy_ttl_minutes IS NULL AND policy_active_limit IS NULL)
  OR (reserved_at IS NOT NULL AND policy_version IS NOT NULL AND policy_version>=0
   AND policy_ttl_minutes IS NOT NULL AND policy_ttl_minutes BETWEEN 1 AND 30
   AND policy_active_limit IS NOT NULL AND policy_active_limit BETWEEN 1 AND 10)
 );
CREATE INDEX reservation_active_customer_branch ON piyre.inventory_reservations(tenant_id,branch_id,customer_id) WHERE status='ACTIVE';
CREATE FUNCTION piyre.guard_reservation_snapshot() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF (NEW.tenant_id,NEW.branch_id,NEW.id,NEW.customer_id,NEW.request_key,NEW.request_fingerprint,
 NEW.reserved_at,NEW.policy_version,NEW.policy_ttl_minutes,NEW.policy_active_limit)
 IS DISTINCT FROM (OLD.tenant_id,OLD.branch_id,OLD.id,OLD.customer_id,OLD.request_key,OLD.request_fingerprint,
 OLD.reserved_at,OLD.policy_version,OLD.policy_ttl_minutes,OLD.policy_active_limit)
 THEN RAISE EXCEPTION 'reservation identity and policy immutable' USING ERRCODE='55000'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER reservation_snapshot_immutable BEFORE UPDATE ON piyre.inventory_reservations
 FOR EACH ROW EXECUTE FUNCTION piyre.guard_reservation_snapshot();
REVOKE ALL ON FUNCTION piyre.guard_reservation_snapshot() FROM PUBLIC;

-- Policy zero is the approved design default TTL, with a bounded sandbox active limit.
CREATE FUNCTION piyre_authz.current_reservation_policy(t uuid,b uuid)
RETURNS TABLE(version bigint,ttl_minutes integer,active_limit integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT coalesce(p.version,0),coalesce(p.ttl_minutes,10),coalesce(p.active_limit,5)
 FROM (SELECT 1) x LEFT JOIN LATERAL (
  SELECT r.version,r.ttl_minutes,r.active_limit FROM piyre.reservation_policies r
  WHERE r.tenant_id=t AND r.branch_id=b ORDER BY r.version DESC LIMIT 1
 ) p ON true
$$;

CREATE FUNCTION piyre_authz.configure_reservation_policy(t uuid,b uuid,k uuid,expected bigint,ttl integer,lim integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a uuid:=piyre_authz.branch_owner(t); old piyre.reservation_policies%ROWTYPE; v bigint;
BEGIN
 IF k IS NULL OR expected IS NULL OR expected<0 OR expected>=9223372036854775807
 OR ttl IS NULL OR ttl NOT BETWEEN 1 AND 30 OR lim IS NULL OR lim NOT BETWEEN 1 AND 10
 THEN RAISE EXCEPTION 'invalid policy' USING ERRCODE='22023'; END IF;
 PERFORM 1 FROM piyre.branches WHERE tenant_id=t AND id=b AND status='ACTIVE' FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 SELECT * INTO old FROM piyre.reservation_policies p WHERE p.tenant_id=t AND p.branch_id=b AND p.request_key=k;
 IF FOUND THEN
  IF (old.actor_id,old.version,old.ttl_minutes,old.active_limit) IS DISTINCT FROM (a,expected+1,ttl,lim)
  THEN RAISE EXCEPTION 'idempotency conflict' USING ERRCODE='23505'; END IF;
  RETURN jsonb_build_object('version',old.version::text,'ttlMinutes',old.ttl_minutes,'activeLimit',old.active_limit);
 END IF;
 SELECT p.version INTO v FROM piyre_authz.current_reservation_policy(t,b) p;
 IF v<>expected THEN RAISE EXCEPTION 'stale policy' USING ERRCODE='40001'; END IF;
 INSERT INTO piyre.reservation_policies(tenant_id,branch_id,version,actor_id,request_key,ttl_minutes,active_limit)
 VALUES(t,b,v+1,a,k,ttl,lim);
 INSERT INTO piyre.audit_events(tenant_id,actor_id,action,target_ref,correlation_id)
 VALUES(t,a,'reservation.policy_configured',b::text,k);
 RETURN jsonb_build_object('version',(v+1)::text,'ttlMinutes',ttl,'activeLimit',lim);
END $$;
REVOKE ALL ON FUNCTION piyre_authz.current_reservation_policy(uuid,uuid),piyre_authz.configure_reservation_policy(uuid,uuid,uuid,bigint,integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION piyre_authz.configure_reservation_policy(uuid,uuid,uuid,bigint,integer,integer) TO piyre_request_broker;

CREATE FUNCTION piyre_authz.read_reservation_policy(t uuid,b uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a uuid:=piyre_authz.inventory_actor(t,b); p record;
BEGIN
 SELECT * INTO p FROM piyre_authz.current_reservation_policy(t,b);
 RETURN jsonb_build_object('version',p.version::text,'ttlMinutes',p.ttl_minutes,'activeLimit',p.active_limit);
END $$;
REVOKE ALL ON FUNCTION piyre_authz.read_reservation_policy(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION piyre_authz.read_reservation_policy(uuid,uuid) TO piyre_request_broker;

CREATE OR REPLACE FUNCTION piyre_commands.reserve(t uuid,b uuid,s uuid,k uuid,variants uuid[],quantities integer[])
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE actor uuid; fingerprint jsonb; rid uuid; existing piyre.inventory_reservations%ROWTYPE;
        line record; slot piyre.pickup_slots%ROWTYPE; changed integer; policy record; stamp timestamptz;
BEGIN
  -- The count after acquiring the quota lock must see the latest committed reservations.
  -- Higher isolation callers fail closed rather than admitting from a stale snapshot.
  IF current_setting('transaction_isolation')<>'read committed' THEN
    RAISE EXCEPTION 'reservation requires read committed' USING ERRCODE='25000'; END IF;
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
  PERFORM 1 FROM piyre.branches br WHERE br.tenant_id=t AND br.id=b AND br.status='ACTIVE' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'reservation unavailable' USING ERRCODE='P0001'; END IF;
  -- All creation paths share this lock; terminal transitions only decrease the count.
  -- Expired-but-not-released ACTIVE rows still occupy stock and quota until durable expiry.
  PERFORM pg_advisory_xact_lock(hashtextextended('reservation-quota:'||t::text||':'||b::text||':'||actor::text,0));
  SELECT * INTO policy FROM piyre_authz.current_reservation_policy(t,b);
  IF (SELECT count(*) FROM piyre.inventory_reservations r WHERE r.tenant_id=t AND r.branch_id=b
    AND r.customer_id=actor AND r.status='ACTIVE')>=policy.active_limit THEN
    RAISE EXCEPTION 'reservation limit reached' USING ERRCODE='P0001'; END IF;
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
      AND ps.enabled AND ps.reserved::bigint+ps.booked::bigint<ps.capacity AND ps.start_at>clock_timestamp()
    RETURNING * INTO slot;
  IF NOT FOUND OR slot.start_at<=clock_timestamp() OR NOT piyre_authz.branch_slot_available(t,b,slot.start_at,slot.end_at) THEN RAISE EXCEPTION 'reservation unavailable' USING ERRCODE='P0001'; END IF;
  stamp:=clock_timestamp();
  IF stamp>=slot.start_at THEN RAISE EXCEPTION 'reservation unavailable' USING ERRCODE='P0001'; END IF;
  INSERT INTO piyre.inventory_reservations(tenant_id,branch_id,customer_id,expires_at,request_key,request_fingerprint,
    reserved_at,policy_version,policy_ttl_minutes,policy_active_limit)
    VALUES(t,b,actor,LEAST(stamp+make_interval(mins=>policy.ttl_minutes),slot.start_at),k,fingerprint,
    stamp,policy.version,policy.ttl_minutes,policy.active_limit) RETURNING id INTO rid;
  INSERT INTO piyre.reservation_lines(tenant_id,branch_id,reservation_id,variant_id,qty)
    SELECT t,b,rid,v,q FROM unnest(variants,quantities) x(v,q);
  INSERT INTO piyre.slot_reservations(tenant_id,branch_id,reservation_id,slot_id,status) VALUES(t,b,rid,s,'ACTIVE');
  INSERT INTO piyre.stock_movements(tenant_id,branch_id,variant_id,delta,reserved_delta,reason,source_ref)
    SELECT t,b,v,0,q,'RESERVED',rid::text||':RESERVED' FROM unnest(variants,quantities) x(v,q);
  -- Existing reservation_outbox trigger records the audit and event atomically.
  RETURN rid;
END $$;
