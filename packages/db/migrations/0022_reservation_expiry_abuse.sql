-- F05.04: durable expiry queue and bounded admission, sandbox only.
CREATE TABLE piyre.reservation_expiry_jobs (
 tenant_id uuid NOT NULL, branch_id uuid NOT NULL, reservation_id uuid NOT NULL,
 due_at timestamptz NOT NULL, available_at timestamptz NOT NULL,
 state text NOT NULL DEFAULT 'PENDING' CHECK(state IN ('PENDING','LEASED','DONE','DEAD')),
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
 lease_token uuid, lease_owner name, lease_until timestamptz,
 last_attempt_at timestamptz, last_worker name,
 last_error text CHECK(last_error IN ('TRANSIENT','LEASE_EXHAUSTED','HANDLER_FAILED')),
 finished_at timestamptz,
 PRIMARY KEY(tenant_id,branch_id,reservation_id),
 FOREIGN KEY(tenant_id,branch_id,reservation_id) REFERENCES piyre.inventory_reservations(tenant_id,branch_id,id),
 CHECK((state='LEASED' AND lease_token IS NOT NULL AND lease_owner IS NOT NULL AND lease_until IS NOT NULL)
 OR (state<>'LEASED' AND lease_token IS NULL AND lease_owner IS NULL AND lease_until IS NULL)),
 CHECK((state IN ('DONE','DEAD'))=(finished_at IS NOT NULL))
);
ALTER TABLE piyre.reservation_expiry_jobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON piyre.reservation_expiry_jobs FROM PUBLIC,piyre_actor,piyre_request_broker,piyre_reservation_worker,piyre_event_worker;
CREATE INDEX expiry_job_pending ON piyre.reservation_expiry_jobs(available_at,due_at,tenant_id,branch_id,reservation_id) WHERE state='PENDING';
CREATE INDEX expiry_job_reclaim ON piyre.reservation_expiry_jobs(lease_until,tenant_id,branch_id,reservation_id) WHERE state='LEASED';
INSERT INTO piyre.reservation_expiry_jobs(tenant_id,branch_id,reservation_id,due_at,available_at)
 SELECT tenant_id,branch_id,id,expires_at,expires_at FROM piyre.inventory_reservations WHERE status='ACTIVE' AND request_key IS NOT NULL;

CREATE FUNCTION piyre_commands.sync_expiry_job() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF NEW.request_key IS NULL THEN RETURN NEW; END IF;
 IF TG_OP='INSERT' THEN
  IF NEW.status='ACTIVE' THEN
   INSERT INTO piyre.reservation_expiry_jobs(tenant_id,branch_id,reservation_id,due_at,available_at)
    VALUES(NEW.tenant_id,NEW.branch_id,NEW.id,NEW.expires_at,NEW.expires_at);
  END IF;
 ELSIF NEW.status<>'ACTIVE' THEN
  UPDATE piyre.reservation_expiry_jobs SET state='DONE',finished_at=clock_timestamp(),
   lease_token=NULL,lease_owner=NULL,lease_until=NULL WHERE (tenant_id,branch_id,reservation_id)=(NEW.tenant_id,NEW.branch_id,NEW.id) AND state<>'DONE';
 ELSIF NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
  -- Only trusted migration owner can edit expiry; re-fence if repaired.
  UPDATE piyre.reservation_expiry_jobs SET due_at=NEW.expires_at,available_at=NEW.expires_at,
   state='PENDING',attempts=0,finished_at=NULL,last_error=NULL,lease_token=NULL,lease_owner=NULL,lease_until=NULL
   WHERE (tenant_id,branch_id,reservation_id)=(NEW.tenant_id,NEW.branch_id,NEW.id);
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER reservation_expiry_queue AFTER INSERT OR UPDATE OF status,expires_at ON piyre.inventory_reservations
 FOR EACH ROW EXECUTE FUNCTION piyre_commands.sync_expiry_job();

CREATE FUNCTION piyre_commands.claim_expiry() RETURNS TABLE(tenant_id uuid,branch_id uuid,reservation_id uuid,lease_token uuid,attempts integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE j record;
BEGIN
 -- Bound crash exhaustion cleanup to avoid a global unbounded write.
 WITH exhausted AS (
  SELECT x.tenant_id,x.branch_id,x.reservation_id FROM piyre.reservation_expiry_jobs x
  WHERE x.state='LEASED' AND x.lease_until<=clock_timestamp() AND x.attempts>=5
  ORDER BY x.lease_until,x.tenant_id,x.branch_id,x.reservation_id FOR UPDATE SKIP LOCKED LIMIT 50
 )
 UPDATE piyre.reservation_expiry_jobs x SET state='DEAD',finished_at=clock_timestamp(),last_error='LEASE_EXHAUSTED',
 lease_token=NULL,lease_owner=NULL,lease_until=NULL FROM exhausted e
 WHERE (x.tenant_id,x.branch_id,x.reservation_id)=(e.tenant_id,e.branch_id,e.reservation_id);
 SELECT x.tenant_id,x.branch_id,x.reservation_id INTO j FROM piyre.reservation_expiry_jobs x
 WHERE x.attempts<5 AND ((x.state='PENDING' AND x.available_at<=clock_timestamp()) OR (x.state='LEASED' AND x.lease_until<=clock_timestamp()))
 ORDER BY x.due_at,x.tenant_id,x.branch_id,x.reservation_id FOR UPDATE SKIP LOCKED LIMIT 1;
 IF NOT FOUND THEN RETURN; END IF;
 RETURN QUERY UPDATE piyre.reservation_expiry_jobs x SET state='LEASED',attempts=x.attempts+1,
 lease_token=gen_random_uuid(),lease_owner=session_user,lease_until=clock_timestamp()+interval '60 seconds',
 last_attempt_at=clock_timestamp(),last_worker=session_user
 WHERE (x.tenant_id,x.branch_id,x.reservation_id)=(j.tenant_id,j.branch_id,j.reservation_id)
 RETURNING x.tenant_id,x.branch_id,x.reservation_id,x.lease_token,x.attempts;
END $$;

CREATE FUNCTION piyre_commands.finish_expiry(t uuid,b uuid,r uuid,token uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE hold piyre.inventory_reservations%ROWTYPE; j piyre.reservation_expiry_jobs%ROWTYPE;
BEGIN
 -- Same order as terminal transitions: reservation before job; claim never locks a reservation.
 SELECT * INTO hold FROM piyre.inventory_reservations WHERE (tenant_id,branch_id,id)=(t,b,r) FOR UPDATE;
 IF NOT FOUND THEN RETURN false; END IF;
 SELECT * INTO j FROM piyre.reservation_expiry_jobs WHERE (tenant_id,branch_id,reservation_id)=(t,b,r) FOR UPDATE;
 IF NOT FOUND OR j.state<>'LEASED' OR j.lease_token IS DISTINCT FROM token OR j.lease_owner IS DISTINCT FROM session_user
 OR j.lease_until<=clock_timestamp() OR hold.status<>'ACTIVE' OR hold.expires_at>clock_timestamp() THEN RETURN false; END IF;
 PERFORM piyre_commands.transition_reservation(t,b,r,'EXPIRED',hold.version);
 -- Sync trigger marks job DONE in same transaction as stock, slot, event and audit.
 RETURN true;
END $$;

CREATE FUNCTION piyre_commands.fail_expiry(t uuid,b uuid,r uuid,token uuid,reason text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF reason IS NULL OR reason NOT IN ('TRANSIENT','HANDLER_FAILED') THEN RAISE EXCEPTION 'invalid failure' USING ERRCODE='22023'; END IF;
 UPDATE piyre.reservation_expiry_jobs j SET state=CASE WHEN j.attempts>=5 THEN 'DEAD' ELSE 'PENDING' END,
 available_at=clock_timestamp()+make_interval(secs=>least(300,2^j.attempts)::integer),last_error=reason,
 finished_at=CASE WHEN j.attempts>=5 THEN clock_timestamp() ELSE NULL END,lease_token=NULL,lease_owner=NULL,lease_until=NULL
 WHERE (j.tenant_id,j.branch_id,j.reservation_id)=(t,b,r) AND j.state='LEASED'
 AND j.lease_token=token AND j.lease_owner=session_user AND j.lease_until>clock_timestamp();
 RETURN FOUND;
END $$;

-- Compatibility for old sandbox regression/CLI: atomic single tick using the same queue.
-- Uses reservation-first order and rechecks job state to coexist with leased workers.
-- Lock reservation first, then job, and recheck due/state. Existing explicit expiry remains a guarded compatibility command.
CREATE OR REPLACE FUNCTION piyre_commands.expire_next_reservation() RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE r record; j piyre.reservation_expiry_jobs%ROWTYPE;
BEGIN
 SELECT h.tenant_id,h.branch_id,h.id,h.version INTO r FROM piyre.inventory_reservations h
 JOIN piyre.reservation_expiry_jobs x ON (x.tenant_id,x.branch_id,x.reservation_id)=(h.tenant_id,h.branch_id,h.id)
 WHERE h.status='ACTIVE' AND h.expires_at<=clock_timestamp() AND x.state='PENDING' AND x.available_at<=clock_timestamp()
 ORDER BY h.expires_at,h.tenant_id,h.branch_id,h.id FOR UPDATE OF h SKIP LOCKED LIMIT 1;
 IF NOT FOUND THEN RETURN NULL; END IF;
 SELECT * INTO j FROM piyre.reservation_expiry_jobs WHERE (tenant_id,branch_id,reservation_id)=(r.tenant_id,r.branch_id,r.id) FOR UPDATE;
 IF NOT FOUND OR j.state<>'PENDING' OR j.available_at>clock_timestamp() THEN RETURN NULL; END IF;
 PERFORM piyre_commands.transition_reservation(r.tenant_id,r.branch_id,r.id,'EXPIRED',r.version);
 RETURN r.id;
END $$;
CREATE OR REPLACE FUNCTION piyre_commands.expire_reservation(t uuid,b uuid,r uuid,expected_version bigint) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE hold piyre.inventory_reservations%ROWTYPE; j piyre.reservation_expiry_jobs%ROWTYPE;
BEGIN
 SELECT * INTO hold FROM piyre.inventory_reservations WHERE (tenant_id,branch_id,id)=(t,b,r) FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'reservation unavailable' USING ERRCODE='P0001'; END IF;
 IF hold.status<>'ACTIVE' THEN RETURN hold.status; END IF;
 SELECT * INTO j FROM piyre.reservation_expiry_jobs WHERE (tenant_id,branch_id,reservation_id)=(t,b,r) FOR UPDATE;
 IF NOT FOUND OR j.state<>'PENDING' OR j.available_at>clock_timestamp() THEN RAISE EXCEPTION 'not due or leased' USING ERRCODE='P0001'; END IF;
 RETURN piyre_commands.transition_reservation(t,b,r,'EXPIRED',expected_version);
END $$;
-- Manual sandbox recovery after investigation: migration owner only, never worker/actor.
CREATE FUNCTION piyre_commands.requeue_dead_expiry(t uuid,b uuid,r uuid,evidence uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE hold piyre.inventory_reservations%ROWTYPE;
BEGIN
 IF evidence IS NULL THEN RAISE EXCEPTION 'evidence required' USING ERRCODE='22023'; END IF;
 SELECT * INTO hold FROM piyre.inventory_reservations WHERE (tenant_id,branch_id,id)=(t,b,r) FOR UPDATE;
 IF NOT FOUND OR hold.status<>'ACTIVE' OR hold.expires_at>clock_timestamp() THEN RETURN false; END IF;
 UPDATE piyre.reservation_expiry_jobs j SET state='PENDING',attempts=0,available_at=clock_timestamp(),finished_at=NULL
 WHERE (j.tenant_id,j.branch_id,j.reservation_id)=(t,b,r) AND j.state='DEAD';
 IF NOT FOUND THEN RETURN false; END IF;
 INSERT INTO piyre.audit_events(tenant_id,actor_id,action,target_ref,correlation_id)
 VALUES(t,NULL,'reservation.expiry_requeued',r::text,evidence);
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION piyre_commands.requeue_dead_expiry(uuid,uuid,uuid,uuid) FROM PUBLIC;
CREATE FUNCTION piyre_commands.expiry_metrics() RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT jsonb_build_object('due',count(*) FILTER(WHERE state='PENDING' AND available_at<=statement_timestamp()),
 'leased',count(*) FILTER(WHERE state='LEASED'),'dead',count(*) FILTER(WHERE state='DEAD'),
 'done',count(*) FILTER(WHERE state='DONE'),'retrying',count(*) FILTER(WHERE state='PENDING' AND attempts>0),
 'oldestLagSeconds',coalesce(greatest(0,extract(epoch FROM statement_timestamp()-min(due_at) FILTER(WHERE state IN ('PENDING','LEASED','DEAD') AND due_at<=statement_timestamp())))::bigint,0))
 FROM piyre.reservation_expiry_jobs
$$;
REVOKE ALL ON FUNCTION piyre_commands.sync_expiry_job(),piyre_commands.claim_expiry(),piyre_commands.finish_expiry(uuid,uuid,uuid,uuid),
 piyre_commands.fail_expiry(uuid,uuid,uuid,uuid,text),piyre_commands.expiry_metrics() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION piyre_commands.claim_expiry(),piyre_commands.finish_expiry(uuid,uuid,uuid,uuid),
 piyre_commands.fail_expiry(uuid,uuid,uuid,uuid,text),piyre_commands.expiry_metrics() TO piyre_reservation_worker;

-- Admission is committed separately so a rejected stock mutation cannot undo the attempt counter.
-- UUID zero is a branch-wide bucket, never a real consumer scope (separate kind).
CREATE TABLE piyre.reservation_admission_windows (
 tenant_id uuid NOT NULL,branch_id uuid NOT NULL,kind text NOT NULL CHECK(kind IN ('ACTOR','BRANCH')),
 subject uuid NOT NULL,window_start timestamptz NOT NULL,hits integer NOT NULL CHECK(hits BETWEEN 1 AND 301),
 PRIMARY KEY(tenant_id,branch_id,kind,subject,window_start),
 FOREIGN KEY(tenant_id,branch_id) REFERENCES piyre.branches(tenant_id,id),
 CHECK(kind='ACTOR' OR subject='00000000-0000-0000-0000-000000000000')
);
ALTER TABLE piyre.reservation_admission_windows ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON piyre.reservation_admission_windows FROM PUBLIC,piyre_actor,piyre_request_broker;
CREATE INDEX reservation_admission_cleanup ON piyre.reservation_admission_windows(window_start);
CREATE FUNCTION piyre_authz.admit_reservation(t uuid,b uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a uuid:=piyre_authz.actor_id(); stamp timestamptz:=date_trunc('minute',clock_timestamp()); n integer; branch_n integer;
BEGIN
 IF a IS NULL OR NOT pg_has_role(session_user,'piyre_request_broker','MEMBER') THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 -- Invalid scopes proceed to normal unavailable response, without creating arbitrary buckets.
 IF NOT EXISTS(SELECT 1 FROM piyre.branches br JOIN piyre.tenants tn ON tn.id=br.tenant_id
 JOIN piyre.merchant_onboarding m ON m.tenant_id=tn.id
 WHERE (br.tenant_id,br.id)=(t,b) AND br.status='ACTIVE' AND tn.status='ACTIVE' AND m.status='APPROVED') THEN RETURN true; END IF;
 -- Actor bucket first; rejected actor attempts never consume shared branch budget.
 INSERT INTO piyre.reservation_admission_windows VALUES(t,b,'ACTOR',a,stamp,1) ON CONFLICT(tenant_id,branch_id,kind,subject,window_start)
 DO UPDATE SET hits=least(piyre.reservation_admission_windows.hits+1,31) RETURNING hits INTO n;
 IF n>30 THEN RETURN false; END IF;
 INSERT INTO piyre.reservation_admission_windows VALUES(t,b,'BRANCH','00000000-0000-0000-0000-000000000000',stamp,1) ON CONFLICT(tenant_id,branch_id,kind,subject,window_start)
 DO UPDATE SET hits=least(piyre.reservation_admission_windows.hits+1,301) RETURNING hits INTO branch_n;
 RETURN branch_n<=300;
END $$;
CREATE FUNCTION piyre_commands.prune_reservation_admission() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE n integer;
BEGIN
 WITH old AS (SELECT tenant_id,branch_id,kind,subject,window_start FROM piyre.reservation_admission_windows
  WHERE window_start<clock_timestamp()-interval '24 hours' ORDER BY window_start FOR UPDATE SKIP LOCKED LIMIT 1000)
 DELETE FROM piyre.reservation_admission_windows w USING old
 WHERE (w.tenant_id,w.branch_id,w.kind,w.subject,w.window_start)=(old.tenant_id,old.branch_id,old.kind,old.subject,old.window_start);
 GET DIAGNOSTICS n=ROW_COUNT; RETURN n;
END $$;
REVOKE ALL ON FUNCTION piyre_authz.admit_reservation(uuid,uuid),piyre_commands.prune_reservation_admission() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION piyre_authz.admit_reservation(uuid,uuid) TO piyre_request_broker;
GRANT EXECUTE ON FUNCTION piyre_commands.prune_reservation_admission() TO piyre_reservation_worker;
CREATE FUNCTION piyre_commands.reservation_admission_metrics() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT jsonb_build_object('limitedActorBuckets',count(*) FILTER(WHERE kind='ACTOR' AND hits>30),
 'limitedBranches',count(*) FILTER(WHERE kind='BRANCH' AND hits>300))
 FROM piyre.reservation_admission_windows WHERE window_start=date_trunc('minute',statement_timestamp())
$$;
REVOKE ALL ON FUNCTION piyre_commands.reservation_admission_metrics() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION piyre_commands.reservation_admission_metrics() TO piyre_reservation_worker;
CREATE INDEX reservation_recent_customer ON piyre.inventory_reservations(tenant_id,branch_id,customer_id,reserved_at DESC) WHERE reserved_at IS NOT NULL;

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
  IF (SELECT count(*) FROM piyre.inventory_reservations r WHERE r.tenant_id=t AND r.branch_id=b AND r.customer_id=actor
      AND r.reserved_at>clock_timestamp()-interval '1 minute')>=15 THEN
    RAISE EXCEPTION 'reservation creation rate exceeded' USING ERRCODE='P0001'; END IF;
  IF EXISTS(SELECT 1 FROM unnest(variants,quantities) AS x(v,q)
    WHERE x.q+coalesce((SELECT sum(l.qty) FROM piyre.reservation_lines l JOIN piyre.inventory_reservations r
      ON (r.tenant_id,r.branch_id,r.id)=(l.tenant_id,l.branch_id,l.reservation_id)
      WHERE r.tenant_id=t AND r.branch_id=b AND r.customer_id=actor AND r.status='ACTIVE' AND l.variant_id=x.v),0)>20)
  THEN RAISE EXCEPTION 'active SKU limit reached' USING ERRCODE='P0001'; END IF;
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
