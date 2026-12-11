-- F04.02: schedules use local wall-clock minutes, half-open intervals.
CREATE TABLE piyre.branch_configuration (
 tenant_id uuid NOT NULL, branch_id uuid NOT NULL, registration_key uuid NOT NULL, initial_name text NOT NULL, initial_timezone text NOT NULL,
 version bigint NOT NULL DEFAULT 1 CHECK(version>0),
 weekly jsonb NOT NULL DEFAULT '[]', exceptions jsonb NOT NULL DEFAULT '{}',
 pickup_lead_minutes integer NOT NULL DEFAULT 15 CHECK(pickup_lead_minutes BETWEEN 0 AND 1440),
 max_advance_days integer NOT NULL DEFAULT 7 CHECK(max_advance_days BETWEEN 1 AND 90),
 contact_ref text CHECK(contact_ref ~ '^[A-Za-z0-9_-]{8,80}$'),
 PRIMARY KEY(tenant_id,branch_id), UNIQUE(tenant_id,registration_key),
 FOREIGN KEY(tenant_id,branch_id) REFERENCES piyre.branches(tenant_id,id)
);
ALTER TABLE piyre.branch_configuration ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON piyre.branch_configuration FROM PUBLIC,piyre_actor,piyre_request_broker;
CREATE FUNCTION piyre_authz.valid_branch_timezone(z text) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT z IS NOT NULL AND z ~ '^[A-Za-z_]+(/[A-Za-z0-9_+.-]+)+$' AND z NOT LIKE 'posix/%' AND z NOT LIKE 'right/%'
 AND EXISTS(SELECT 1 FROM pg_timezone_names p WHERE p.name=z)
$$;
CREATE FUNCTION piyre_authz.valid_branch_windows(w jsonb,weekly boolean) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog AS $$
DECLARE x jsonb; y jsonb; a integer; b integer; d integer;
BEGIN
 IF jsonb_typeof(w) IS DISTINCT FROM 'array' OR jsonb_array_length(w)>28 THEN RETURN false; END IF;
 FOR x IN SELECT value FROM jsonb_array_elements(w) LOOP
  IF jsonb_typeof(x)<>'object' OR NOT (x ? 'start' AND x ? 'end')
   OR (weekly AND NOT (x ? 'day')) OR (SELECT count(*) FROM jsonb_object_keys(x))<>(CASE WHEN weekly THEN 3 ELSE 2 END)
   OR jsonb_typeof(x->'start')<>'number' OR jsonb_typeof(x->'end')<>'number'
   OR (x->>'start') !~ '^[0-9]{1,4}$' OR (x->>'end') !~ '^[0-9]{1,4}$'
  THEN RETURN false; END IF;
  a:=(x->>'start')::integer; b:=(x->>'end')::integer;
  IF a<0 OR b>1440 OR a>=b THEN RETURN false; END IF;
  IF weekly THEN
   IF jsonb_typeof(x->'day')<>'number' OR (x->>'day') !~ '^[1-7]$' THEN RETURN false; END IF;
   d:=(x->>'day')::integer;
  END IF;
 END LOOP;
 FOR x IN SELECT value FROM jsonb_array_elements(w) LOOP
  FOR y IN SELECT value FROM jsonb_array_elements(w) LOOP
   IF (NOT weekly OR x->>'day'=y->>'day') AND (x->>'start')::integer<(y->>'end')::integer AND (y->>'start')::integer<(x->>'end')::integer
   AND (x<>y OR (SELECT count(*) FROM jsonb_array_elements(w) q WHERE q.value=x)>1) THEN RETURN false; END IF;
  END LOOP;
 END LOOP;
 RETURN true;
END $$;
CREATE FUNCTION piyre_authz.valid_branch_exceptions(e jsonb) RETURNS boolean LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog AS $$
DECLARE x record; parsed date;
BEGIN
 IF jsonb_typeof(e) IS DISTINCT FROM 'object' OR (SELECT count(*) FROM jsonb_object_keys(e))>366 THEN RETURN false; END IF;
 FOR x IN SELECT * FROM jsonb_each(e) LOOP
  IF x.key !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN RETURN false; END IF;
  BEGIN parsed:=x.key::date; EXCEPTION WHEN others THEN RETURN false; END;
  IF to_char(parsed,'YYYY-MM-DD')<>x.key OR NOT piyre_authz.valid_branch_windows(x.value,false) THEN RETURN false; END IF;
 END LOOP;
 RETURN true;
END $$;
ALTER TABLE piyre.branch_configuration ADD CONSTRAINT branch_weekly_valid CHECK(piyre_authz.valid_branch_windows(weekly,true)), ADD CONSTRAINT branch_exceptions_valid CHECK(piyre_authz.valid_branch_exceptions(exceptions));
-- All writes lock the tenant first, then the branch, and use an expected version.
CREATE FUNCTION piyre_authz.branch_owner(t uuid) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a uuid:=piyre_authz.onboarding_actor();
BEGIN
 PERFORM 1 FROM piyre.tenants x JOIN piyre.merchant_onboarding m ON m.tenant_id=x.id WHERE x.id=t AND x.status='ACTIVE' AND m.status='APPROVED' FOR SHARE OF x;
 IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM piyre.memberships WHERE tenant_id=t AND user_id=a AND role='OWNER' AND status='ACTIVE') THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 RETURN a;
END $$;
CREATE FUNCTION piyre_authz.create_branch(t uuid,k uuid,n text,z text) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a uuid:=piyre_authz.branch_owner(t); b uuid; oldname text; oldzone text;
BEGIN
 IF k IS NULL OR n IS NULL OR n<>btrim(n) OR length(n) NOT BETWEEN 2 AND 120 OR n ~ '[[:cntrl:]]' OR NOT piyre_authz.valid_branch_timezone(z) THEN RAISE EXCEPTION 'invalid' USING ERRCODE='22023'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(t::text||':'||k::text,0));
 SELECT c.branch_id,c.initial_name,c.initial_timezone INTO b,oldname,oldzone FROM piyre.branch_configuration c WHERE c.tenant_id=t AND c.registration_key=k;
 IF FOUND THEN
  IF oldname<>n OR oldzone<>z THEN RAISE EXCEPTION 'conflict' USING ERRCODE='23505'; END IF;
  RETURN b;
 END IF;
 INSERT INTO piyre.branches(tenant_id,name,timezone,status) VALUES(t,n,z,'DRAFT') RETURNING id INTO b;
 INSERT INTO piyre.branch_configuration(tenant_id,branch_id,registration_key,initial_name,initial_timezone) VALUES(t,b,k,n,z);
 INSERT INTO piyre.audit_events(tenant_id,actor_id,action,target_ref,correlation_id) VALUES(t,a,'branch.created',b::text,k);
 RETURN b;
END $$;
CREATE FUNCTION piyre_authz.configure_branch(t uuid,b uuid,v bigint,n text,z text,s text,w jsonb,e jsonb,lead integer,advance integer,contact text) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a uuid:=piyre_authz.branch_owner(t); oldstatus text; oldversion bigint;
BEGIN
 SELECT status INTO STRICT oldstatus FROM piyre.branches WHERE tenant_id=t AND id=b FOR UPDATE;
 SELECT version INTO STRICT oldversion FROM piyre.branch_configuration WHERE tenant_id=t AND branch_id=b FOR UPDATE;
 IF oldversion IS DISTINCT FROM v OR oldstatus='CLOSED' OR s IS NULL OR s NOT IN ('DRAFT','ACTIVE','SUSPENDED','CLOSED') OR (oldstatus<>'DRAFT' AND s='DRAFT')
 OR n IS NULL OR n<>btrim(n) OR length(n) NOT BETWEEN 2 AND 120 OR n ~ '[[:cntrl:]]' OR NOT piyre_authz.valid_branch_timezone(z)
 OR NOT piyre_authz.valid_branch_windows(w,true) OR NOT piyre_authz.valid_branch_exceptions(e)
 OR lead IS NULL OR lead NOT BETWEEN 0 AND 1440 OR advance IS NULL OR advance NOT BETWEEN 1 AND 90
 OR (contact IS NOT NULL AND contact !~ '^[A-Za-z0-9_-]{8,80}$') OR (s='ACTIVE' AND jsonb_array_length(w)=0)
 THEN RAISE EXCEPTION 'invalid or stale' USING ERRCODE='42501'; END IF;
 UPDATE piyre.branches SET name=n,timezone=z,status=s,updated_at=clock_timestamp() WHERE tenant_id=t AND id=b;
 UPDATE piyre.branch_configuration SET version=version+1,weekly=w,exceptions=e,pickup_lead_minutes=lead,max_advance_days=advance,contact_ref=contact WHERE tenant_id=t AND branch_id=b;
 INSERT INTO piyre.audit_events(tenant_id,actor_id,action,target_ref,correlation_id) VALUES(t,a,'branch.configured',b::text,gen_random_uuid());
 RETURN v+1;
END $$;
CREATE FUNCTION piyre_authz.branch_open_at(t uuid,b uuid,stamp timestamptz) RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE x record; local_stamp timestamp; local_minute integer; windows jsonb; special boolean;
BEGIN
 SELECT br.timezone,c.weekly,c.exceptions INTO x FROM piyre.branches br JOIN piyre.branch_configuration c ON (c.tenant_id,c.branch_id)=(br.tenant_id,br.id)
 JOIN piyre.tenants tn ON tn.id=br.tenant_id JOIN piyre.merchant_onboarding m ON m.tenant_id=tn.id
 WHERE br.tenant_id=t AND br.id=b AND br.status='ACTIVE' AND tn.status='ACTIVE' AND m.status='APPROVED';
 IF NOT FOUND OR stamp IS NULL OR NOT isfinite(stamp) THEN RETURN false; END IF;
 local_stamp:=stamp AT TIME ZONE x.timezone;
 local_minute:=extract(hour FROM local_stamp)::integer*60+extract(minute FROM local_stamp)::integer;
 special:=x.exceptions ? to_char(local_stamp,'YYYY-MM-DD');
 windows:=CASE WHEN special THEN x.exceptions->to_char(local_stamp,'YYYY-MM-DD') ELSE x.weekly END;
 RETURN EXISTS(SELECT 1 FROM jsonb_array_elements(windows) j WHERE (special OR (j->>'day')::integer=extract(isodow FROM local_stamp)::integer) AND local_minute >= (j->>'start')::integer AND local_minute < (j->>'end')::integer);
END $$;
CREATE FUNCTION piyre_authz.get_branch_configuration(t uuid,b uuid) RETURNS TABLE(name text,timezone text,status text,version bigint,weekly jsonb,exceptions jsonb,pickup_lead_minutes integer,max_advance_days integer,contact_ref text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a uuid:=piyre_authz.onboarding_actor();
BEGIN
 IF NOT EXISTS(SELECT 1 FROM piyre.memberships m WHERE m.tenant_id=t AND m.user_id=a AND m.status='ACTIVE' AND (m.role='OWNER' OR (m.role IN ('MANAGER','PREPARER') AND EXISTS(SELECT 1 FROM piyre.branch_grants g WHERE g.tenant_id=t AND g.branch_id=b AND g.user_id=a AND g.role=m.role))))
 THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 RETURN QUERY SELECT x.name,x.timezone,x.status,c.version,c.weekly,c.exceptions,c.pickup_lead_minutes,c.max_advance_days,c.contact_ref FROM piyre.branches x JOIN piyre.branch_configuration c ON (c.tenant_id,c.branch_id)=(x.tenant_id,x.id) WHERE x.tenant_id=t AND x.id=b;
END $$;
CREATE FUNCTION piyre_authz.set_branch_staff(t uuid,b uuid,v bigint,u uuid,r text,enabled boolean) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a uuid:=piyre_authz.branch_owner(t); oldversion bigint;
BEGIN
 PERFORM 1 FROM piyre.branches WHERE tenant_id=t AND id=b AND status<>'CLOSED' FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 SELECT version INTO STRICT oldversion FROM piyre.branch_configuration WHERE tenant_id=t AND branch_id=b FOR UPDATE;
 IF v IS DISTINCT FROM oldversion OR r IS NULL OR r NOT IN ('MANAGER','PREPARER') OR enabled IS NULL OR u=a OR NOT EXISTS(SELECT 1 FROM piyre.memberships m JOIN piyre.users usr ON usr.id=m.user_id WHERE m.tenant_id=t AND m.user_id=u AND m.role=r AND (NOT enabled OR (m.status='ACTIVE' AND usr.status='ACTIVE')))
 THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 IF enabled THEN INSERT INTO piyre.branch_grants(tenant_id,branch_id,user_id,role) VALUES(t,b,u,r) ON CONFLICT DO NOTHING;
 ELSE DELETE FROM piyre.branch_grants WHERE tenant_id=t AND branch_id=b AND user_id=u AND role=r; END IF;
 UPDATE piyre.branch_configuration SET version=version+1 WHERE tenant_id=t AND branch_id=b;
 INSERT INTO piyre.audit_events(tenant_id,actor_id,action,target_ref,correlation_id) VALUES(t,a,CASE WHEN enabled THEN 'branch.staff_granted' ELSE 'branch.staff_revoked' END,b::text,gen_random_uuid());
 RETURN v+1;
END $$;
REVOKE ALL ON FUNCTION piyre_authz.valid_branch_timezone(text),piyre_authz.valid_branch_windows(jsonb,boolean),piyre_authz.valid_branch_exceptions(jsonb),piyre_authz.branch_owner(uuid),piyre_authz.create_branch(uuid,uuid,text,text),piyre_authz.configure_branch(uuid,uuid,bigint,text,text,text,jsonb,jsonb,integer,integer,text),piyre_authz.branch_open_at(uuid,uuid,timestamptz),piyre_authz.get_branch_configuration(uuid,uuid),piyre_authz.set_branch_staff(uuid,uuid,bigint,uuid,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION piyre_authz.create_branch(uuid,uuid,text,text),piyre_authz.configure_branch(uuid,uuid,bigint,text,text,text,jsonb,jsonb,integer,integer,text),piyre_authz.get_branch_configuration(uuid,uuid),piyre_authz.set_branch_staff(uuid,uuid,bigint,uuid,text,boolean) TO piyre_request_broker;
-- Existing synthetic legacy branches have no config; all new runtime branches do.
-- Validate the entire bounded UTC slot, including each local local_minute across DST.
CREATE FUNCTION piyre_authz.branch_slot_available(t uuid,b uuid,start_at timestamptz,end_at timestamptz) RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE c piyre.branch_configuration%ROWTYPE;
BEGIN
 SELECT * INTO c FROM piyre.branch_configuration WHERE tenant_id=t AND branch_id=b;
 IF NOT FOUND THEN RETURN true; END IF;
 IF start_at IS NULL OR end_at IS NULL OR NOT isfinite(start_at) OR NOT isfinite(end_at) OR end_at<=start_at OR end_at-start_at>interval '24 hours'
 OR start_at<statement_timestamp()+make_interval(mins=>c.pickup_lead_minutes) OR start_at>statement_timestamp()+make_interval(days=>c.max_advance_days) THEN RETURN false; END IF;
 RETURN piyre_authz.branch_open_at(t,b,start_at) AND piyre_authz.branch_open_at(t,b,end_at-interval '1 microsecond')
 AND NOT EXISTS(SELECT 1 FROM generate_series(date_trunc('minute',start_at)+interval '1 minute',end_at-interval '1 microsecond',interval '1 minute') g(stamp) WHERE NOT piyre_authz.branch_open_at(t,b,g.stamp));
END $$;
REVOKE ALL ON FUNCTION piyre_authz.branch_slot_available(uuid,uuid,timestamptz,timestamptz) FROM PUBLIC;
CREATE FUNCTION piyre.guard_branch_order() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE s text;
BEGIN
 SELECT status INTO s FROM piyre.branches WHERE tenant_id=NEW.tenant_id AND id=NEW.branch_id FOR SHARE;
 IF s IS DISTINCT FROM 'ACTIVE' AND EXISTS(SELECT 1 FROM piyre.branch_configuration c WHERE c.tenant_id=NEW.tenant_id AND c.branch_id=NEW.branch_id)
 THEN RAISE EXCEPTION 'branch unavailable' USING ERRCODE='42501'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER branch_order_guard BEFORE INSERT ON piyre.orders FOR EACH ROW EXECUTE FUNCTION piyre.guard_branch_order();
REVOKE ALL ON FUNCTION piyre.guard_branch_order() FROM PUBLIC;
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
