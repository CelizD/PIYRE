-- F05.02: deterministic local-date grids, versioned capacity and immutable command receipts.
ALTER TABLE piyre.pickup_slots ADD COLUMN enabled boolean NOT NULL DEFAULT true;
CREATE INDEX pickup_slot_branch_start ON piyre.pickup_slots(tenant_id,branch_id,start_at);
CREATE TABLE piyre.pickup_capacity_commands (
 tenant_id uuid NOT NULL, branch_id uuid NOT NULL, actor_id uuid NOT NULL REFERENCES piyre.users(id),
 request_key uuid NOT NULL, payload jsonb NOT NULL, result jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,actor_id,request_key),
 FOREIGN KEY(tenant_id,branch_id) REFERENCES piyre.branches(tenant_id,id)
);
ALTER TABLE piyre.pickup_capacity_commands ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON piyre.pickup_capacity_commands FROM PUBLIC,piyre_actor,piyre_request_broker,piyre_catalog_reader,piyre_identity_service,piyre_session_service,piyre_fake_psp_service;
CREATE TRIGGER pickup_capacity_history_immutable BEFORE UPDATE OR DELETE ON piyre.pickup_capacity_commands
 FOR EACH ROW EXECUTE FUNCTION piyre.reject_history_change();

-- Tenant then exclusive branch lock: schedule edits, generation, capacity edits and reserve serialize.
CREATE FUNCTION piyre_authz.capacity_actor(t uuid,b uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a uuid:=piyre_authz.onboarding_actor();
BEGIN
 PERFORM 1 FROM piyre.tenants n JOIN piyre.merchant_onboarding m ON m.tenant_id=n.id
  WHERE n.id=t AND n.status='ACTIVE' AND m.status='APPROVED' FOR SHARE OF n;
 IF NOT FOUND THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 PERFORM 1 FROM piyre.branches WHERE tenant_id=t AND id=b AND status='ACTIVE' FOR UPDATE;
 IF NOT FOUND OR NOT piyre_authz.branch_role(t,b,ARRAY['OWNER','MANAGER']) THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 RETURN a;
END $$;

-- Iterate actual UTC instants, not ambiguous local timestamps. Both fold occurrences have distinct UTC
-- IDs; nonexistent wall times are never emitted. Bound grid and check every elapsed minute.
CREATE FUNCTION piyre_authz.pickup_grid(t uuid,b uuid,first_day date,last_day date,duration integer)
RETURNS TABLE(starts timestamptz,ends timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE z text;
BEGIN
 IF first_day IS NULL OR last_day IS NULL OR NOT isfinite(first_day) OR NOT isfinite(last_day)
 OR last_day<first_day OR last_day-first_day>6 OR duration IS NULL OR duration NOT IN (15,30,60)
 THEN RAISE EXCEPTION 'invalid grid' USING ERRCODE='22023'; END IF;
 SELECT br.timezone INTO STRICT z FROM piyre.branches br JOIN piyre.branch_configuration c
 ON (c.tenant_id,c.branch_id)=(br.tenant_id,br.id) WHERE br.tenant_id=t AND br.id=b;
 RETURN QUERY
 SELECT g.stamp,g.stamp+make_interval(mins=>duration)
 FROM generate_series((first_day::timestamp AT TIME ZONE 'UTC')-interval '1 day',
 ((last_day+1)::timestamp AT TIME ZONE 'UTC')+interval '1 day',interval '1 minute') g(stamp)
 WHERE (g.stamp AT TIME ZONE z)::date BETWEEN first_day AND last_day
 AND extract(minute FROM g.stamp AT TIME ZONE z)::integer%duration=0
 AND ((g.stamp+make_interval(mins=>duration)-interval '1 microsecond') AT TIME ZONE z)::date
     =(g.stamp AT TIME ZONE z)::date
 AND ((g.stamp+make_interval(mins=>duration)-interval '1 microsecond') AT TIME ZONE z)
     =(g.stamp AT TIME ZONE z)+make_interval(mins=>duration)-interval '1 microsecond'
 AND piyre_authz.branch_open_at(t,b,g.stamp)
 AND NOT EXISTS(SELECT 1 FROM generate_series(g.stamp,g.stamp+make_interval(mins=>duration-1),interval '1 minute') m(stamp)
 WHERE NOT piyre_authz.branch_open_at(t,b,m.stamp))
 ORDER BY g.stamp;
END $$;

CREATE FUNCTION piyre_authz.manage_pickup_capacity(t uuid,b uuid,k uuid,body jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET TimeZone='UTC' AS $$
DECLARE a uuid:=piyre_authz.capacity_actor(t,b); prior piyre.pickup_capacity_commands%ROWTYPE;
 c piyre.branch_configuration%ROWTYPE; z text; local_today date; first_day date; last_day date;
 duration integer; cap integer; v bigint; s uuid; active boolean; x record; slot piyre.pickup_slots%ROWTYPE;
 result jsonb; created integer:=0; existing integer:=0; slots jsonb:='[]';
BEGIN
 IF k IS NULL OR jsonb_typeof(body) IS DISTINCT FROM 'object' OR body->>'op' IS NULL
 OR jsonb_typeof(body->'capacity') IS DISTINCT FROM 'number' OR body->>'capacity' !~ '^(0|[1-9][0-9]{0,3})$'
 THEN RAISE EXCEPTION 'invalid command' USING ERRCODE='22023'; END IF;
 cap:=(body->>'capacity')::integer;
 IF cap>1000 THEN RAISE EXCEPTION 'invalid capacity' USING ERRCODE='22023'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('pickup:'||t::text||':'||a::text||':'||k::text,0));
 SELECT * INTO prior FROM piyre.pickup_capacity_commands p WHERE p.tenant_id=t AND p.actor_id=a AND p.request_key=k;
 IF FOUND THEN
  IF prior.branch_id<>b OR prior.payload IS DISTINCT FROM body THEN RAISE EXCEPTION 'idempotency conflict' USING ERRCODE='23505'; END IF;
  RETURN prior.result;
 END IF;
 IF body->>'op'='GENERATE' THEN
  IF (SELECT count(*) FROM jsonb_object_keys(body))<>6 OR NOT (body ?& ARRAY['op','capacity','firstDay','lastDay','duration','scheduleVersion'])
  OR body->>'firstDay' IS NULL OR body->>'lastDay' IS NULL OR body->>'firstDay' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
  OR body->>'lastDay' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' OR jsonb_typeof(body->'duration') IS DISTINCT FROM 'number' OR body->>'duration' NOT IN ('15','30','60')
  OR body->>'scheduleVersion' IS NULL OR body->>'scheduleVersion' !~ '^[1-9][0-9]{0,18}$'
  THEN RAISE EXCEPTION 'invalid generation' USING ERRCODE='22023'; END IF;
  first_day:=(body->>'firstDay')::date; last_day:=(body->>'lastDay')::date; duration:=(body->>'duration')::integer;
  SELECT * INTO STRICT c FROM piyre.branch_configuration WHERE tenant_id=t AND branch_id=b;
  SELECT timezone INTO STRICT z FROM piyre.branches WHERE tenant_id=t AND id=b;
  local_today:=(statement_timestamp() AT TIME ZONE z)::date;
  IF c.version<>(body->>'scheduleVersion')::bigint OR first_day<local_today OR last_day>local_today+c.max_advance_days
  OR last_day<first_day OR last_day-first_day>6 THEN RAISE EXCEPTION 'stale or out of range' USING ERRCODE='22023'; END IF;
  FOR x IN SELECT * FROM piyre_authz.pickup_grid(t,b,first_day,last_day,duration) LOOP
   IF x.starts<=clock_timestamp() OR NOT piyre_authz.branch_slot_available(t,b,x.starts,x.ends) THEN CONTINUE; END IF;
   -- Never overwrite a pre-existing interval (including capacity edits or disabled slots).
   SELECT * INTO slot FROM piyre.pickup_slots p WHERE (p.tenant_id,p.branch_id,p.start_at,p.end_at)=(t,b,x.starts,x.ends);
   IF EXISTS(SELECT 1 FROM piyre.pickup_slots p WHERE p.tenant_id=t AND p.branch_id=b
      AND p.start_at<x.ends AND p.end_at>x.starts AND (p.start_at,p.end_at)<>(x.starts,x.ends))
   THEN RAISE EXCEPTION 'overlapping pickup intervals' USING ERRCODE='23505'; END IF;
   IF slot.id IS NULL THEN
    INSERT INTO piyre.pickup_slots(tenant_id,branch_id,start_at,end_at,capacity)
     VALUES(t,b,x.starts,x.ends,cap) RETURNING * INTO slot;
    created:=created+1;
   ELSE existing:=existing+1; END IF;
   slots:=slots||jsonb_build_array(jsonb_build_object('id',slot.id,'startAt',slot.start_at,'endAt',slot.end_at,'version',slot.version::text,'capacity',slot.capacity,'enabled',slot.enabled));
  END LOOP;
  result:=jsonb_build_object('created',created,'existing',existing,'timezone',z,'slots',slots);
 ELSIF body->>'op'='EDIT' THEN
  IF (SELECT count(*) FROM jsonb_object_keys(body))<>5 OR NOT (body ?& ARRAY['op','capacity','slot','version','enabled'])
  OR body->>'slot' IS NULL OR body->>'version' IS NULL OR body->>'version' !~ '^[1-9][0-9]{0,18}$'
  OR jsonb_typeof(body->'enabled') IS DISTINCT FROM 'boolean' THEN RAISE EXCEPTION 'invalid edit' USING ERRCODE='22023'; END IF;
  s:=(body->>'slot')::uuid; v:=(body->>'version')::bigint; active:=(body->>'enabled')::boolean;
  SELECT * INTO slot FROM piyre.pickup_slots p WHERE (p.tenant_id,p.branch_id,p.id)=(t,b,s) FOR UPDATE;
  IF NOT FOUND OR slot.version<>v OR slot.start_at<=clock_timestamp() OR cap<slot.reserved::bigint+slot.booked::bigint
  THEN RAISE EXCEPTION 'stale or committed capacity' USING ERRCODE='P0001'; END IF;
  IF active AND (NOT piyre_authz.branch_slot_available(t,b,slot.start_at,slot.end_at) OR EXISTS(
   SELECT 1 FROM piyre.pickup_slots p WHERE p.tenant_id=t AND p.branch_id=b AND p.id<>s
   AND p.start_at<slot.end_at AND p.end_at>slot.start_at))
  THEN RAISE EXCEPTION 'unavailable interval' USING ERRCODE='P0001'; END IF;
  UPDATE piyre.pickup_slots p SET capacity=cap,enabled=active,version=p.version+1
   WHERE (p.tenant_id,p.branch_id,p.id)=(t,b,s) RETURNING * INTO slot;
  result:=jsonb_build_object('id',s,'version',slot.version::text,'capacity',cap,'enabled',active,'reserved',slot.reserved,'booked',slot.booked);
 ELSE RAISE EXCEPTION 'invalid operation' USING ERRCODE='22023'; END IF;
 INSERT INTO piyre.pickup_capacity_commands(tenant_id,branch_id,actor_id,request_key,payload,result) VALUES(t,b,a,k,body,result);
 INSERT INTO piyre.audit_events(tenant_id,actor_id,action,target_ref,correlation_id)
 VALUES(t,a,CASE WHEN body->>'op'='EDIT' THEN 'pickup.capacity_edited' ELSE 'pickup.generated' END,b::text,k);
 RETURN result;
END $$;

CREATE FUNCTION piyre_authz.read_pickup_capacity(t uuid,b uuid,first_day date,last_day date) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET TimeZone='UTC' AS $$
DECLARE a uuid:=piyre_authz.inventory_actor(t,b); z text; result jsonb;
BEGIN
 IF first_day IS NULL OR last_day IS NULL OR NOT isfinite(first_day) OR NOT isfinite(last_day)
 OR last_day<first_day OR last_day-first_day>6 THEN RAISE EXCEPTION 'invalid range' USING ERRCODE='22023'; END IF;
 SELECT timezone INTO STRICT z FROM piyre.branches WHERE tenant_id=t AND id=b;
 SELECT coalesce(jsonb_agg(jsonb_build_object('id',p.id,'startAt',p.start_at,'endAt',p.end_at,
 'capacity',p.capacity,'reserved',p.reserved,'booked',p.booked,'version',p.version::text,'enabled',p.enabled,
 'available',CASE WHEN p.enabled AND p.start_at>statement_timestamp() AND piyre_authz.branch_slot_available(t,b,p.start_at,p.end_at)
 THEN p.capacity-p.reserved-p.booked ELSE 0 END) ORDER BY p.start_at,p.id),'[]') INTO result
 FROM piyre.pickup_slots p WHERE p.tenant_id=t AND p.branch_id=b
 AND p.start_at>=((first_day::timestamp AT TIME ZONE 'UTC')-interval '1 day')
 AND p.start_at<(((last_day+1)::timestamp AT TIME ZONE 'UTC')+interval '1 day')
 AND (p.start_at AT TIME ZONE z)::date BETWEEN first_day AND last_day;
 RETURN jsonb_build_object('timezone',z,'slots',result);
END $$;
REVOKE ALL ON FUNCTION piyre_authz.read_pickup_capacity(uuid,uuid,date,date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION piyre_authz.read_pickup_capacity(uuid,uuid,date,date) TO piyre_request_broker;

REVOKE ALL ON FUNCTION piyre_authz.capacity_actor(uuid,uuid),piyre_authz.pickup_grid(uuid,uuid,date,date,integer),
 piyre_authz.manage_pickup_capacity(uuid,uuid,uuid,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION piyre_authz.manage_pickup_capacity(uuid,uuid,uuid,jsonb) TO piyre_request_broker;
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
      AND ps.enabled AND ps.reserved::bigint+ps.booked::bigint<ps.capacity AND ps.start_at>clock_timestamp()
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
