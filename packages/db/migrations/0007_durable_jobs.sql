-- Lease credentials are never exposed to public/actor roles.
ALTER TABLE piyre.outbox ADD COLUMN lease_token uuid, ADD COLUMN lease_owner name,
  ADD COLUMN last_error_code text, ADD COLUMN published_at timestamptz, ADD COLUMN dead_at timestamptz;
-- Pre-existing leased events have no fencing token: recover them without sending.
UPDATE piyre.outbox SET status='PENDING',lease_until=NULL WHERE status='LEASED';
ALTER TABLE piyre.outbox ADD CONSTRAINT outbox_lease_shape CHECK (
  (status='LEASED' AND lease_token IS NOT NULL AND lease_owner IS NOT NULL AND lease_until IS NOT NULL)
  OR (status<>'LEASED' AND lease_token IS NULL AND lease_owner IS NULL AND lease_until IS NULL)
);
CREATE INDEX outbox_claim_due ON piyre.outbox(available_at,created_at,tenant_id,id) WHERE status='PENDING';
CREATE INDEX outbox_reclaim_due ON piyre.outbox(lease_until,tenant_id,id) WHERE status='LEASED';
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='piyre_event_worker') THEN
    CREATE ROLE piyre_event_worker NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='piyre_event_worker'
    AND (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)) THEN
    RAISE EXCEPTION 'unsafe preexisting event worker role';
  END IF;
END $$;
-- Reservation state changes emit the event and audit in the same transaction, never from an HTTP caller.
CREATE FUNCTION piyre_commands.emit_reservation_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE correlation uuid; event_name text; source text;
BEGIN
  IF TG_OP='UPDATE' THEN
    IF OLD.status=NEW.status THEN RETURN NEW; END IF;
  END IF;
  correlation:=coalesce(NEW.request_key,NEW.id);
  event_name:='reservation.'||lower(NEW.status);
  source:=NEW.id::text||':'||NEW.version::text;
  INSERT INTO piyre.outbox(tenant_id,source_ref,event_type,payload,correlation_id)
    VALUES(NEW.tenant_id,source,event_name,
      jsonb_build_object('reservation_id',NEW.id,'branch_id',NEW.branch_id,'status',NEW.status,'version',NEW.version::text),
      correlation);
  INSERT INTO piyre.audit_events(tenant_id,actor_id,action,target_ref,correlation_id)
    VALUES(NEW.tenant_id,piyre_authz.actor_id(),event_name,NEW.id::text,correlation);
  RETURN NEW;
END $$;
CREATE TRIGGER reservation_outbox AFTER INSERT OR UPDATE OF status ON piyre.inventory_reservations
FOR EACH ROW EXECUTE FUNCTION piyre_commands.emit_reservation_event();
-- Claim one at a time. Fencing token and authenticated login must match; a stale lease can never acknowledge.
CREATE FUNCTION piyre_commands.claim_event()
RETURNS TABLE(tenant_id uuid,event_id uuid,event_type text,payload jsonb,correlation_id uuid,lease_token uuid,attempts integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE hit record;
BEGIN
  -- Expired exhausted leases move to DLQ without another attempt.
  UPDATE piyre.outbox o SET status='DEAD',dead_at=clock_timestamp(),last_error_code='LEASE_EXHAUSTED',
    lease_token=NULL,lease_owner=NULL,lease_until=NULL
    WHERE (o.status='LEASED' AND o.lease_until<=clock_timestamp() OR o.status='PENDING' AND o.available_at<=clock_timestamp())
    AND o.attempts>=5;
  SELECT o.tenant_id,o.id INTO hit FROM piyre.outbox o
    WHERE o.attempts<5 AND ((o.status='PENDING' AND o.available_at<=clock_timestamp())
      OR (o.status='LEASED' AND o.lease_until<=clock_timestamp()))
    ORDER BY o.available_at,o.created_at,o.tenant_id,o.id FOR UPDATE SKIP LOCKED LIMIT 1;
  IF NOT FOUND THEN RETURN; END IF;
  RETURN QUERY UPDATE piyre.outbox o SET status='LEASED',attempts=o.attempts+1,
    lease_token=gen_random_uuid(),lease_owner=session_user,lease_until=clock_timestamp()+interval '60 seconds'
    WHERE (o.tenant_id,o.id)=(hit.tenant_id,hit.id)
    RETURNING o.tenant_id,o.id,o.event_type,o.payload,o.correlation_id,o.lease_token,o.attempts;
END $$;
CREATE FUNCTION piyre_commands.fail_event(t uuid,e uuid,token uuid,reason text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF reason IS NULL OR reason NOT IN ('TRANSIENT','HANDLER_FAILED','UNSUPPORTED_EVENT') THEN
    RAISE EXCEPTION 'invalid failure code' USING ERRCODE='22023';
  END IF;
  UPDATE piyre.outbox o SET status=CASE WHEN o.attempts>=5 THEN 'DEAD' ELSE 'PENDING' END,
    available_at=clock_timestamp()+make_interval(secs=>least(300,2^o.attempts)::integer),
    last_error_code=reason,dead_at=CASE WHEN o.attempts>=5 THEN clock_timestamp() ELSE NULL END,
    lease_token=NULL,lease_owner=NULL,lease_until=NULL
    WHERE (o.tenant_id,o.id)=(t,e) AND o.status='LEASED' AND o.lease_token=token
      AND o.lease_owner=session_user AND o.lease_until>clock_timestamp();
  RETURN FOUND;
END $$;
-- Sandbox consumer's only effect is the durable inbox receipt. Inbox and publish acknowledgement
-- commit atomically. External I/O handlers must use the same event ID and dedupe; none are configured.
CREATE FUNCTION piyre_commands.deliver_sandbox_event(t uuid,e uuid,token uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE item piyre.outbox%ROWTYPE;
BEGIN
  SELECT * INTO item FROM piyre.outbox o WHERE (o.tenant_id,o.id)=(t,e) FOR UPDATE;
  IF NOT FOUND OR item.status<>'LEASED' OR item.lease_token IS DISTINCT FROM token
    OR item.lease_owner IS DISTINCT FROM session_user OR item.lease_until<=clock_timestamp() THEN RETURN false; END IF;
  IF item.event_type NOT IN ('reservation.active','reservation.released','reservation.expired','reservation.consumed') THEN
    RAISE EXCEPTION 'unsupported event' USING ERRCODE='22023';
  END IF;
  INSERT INTO piyre.inbox(tenant_id,consumer,event_id,processed_at)
    VALUES(t,'sandbox-reservations',e,clock_timestamp()) ON CONFLICT DO NOTHING;
  UPDATE piyre.outbox SET status='PUBLISHED',published_at=clock_timestamp(),
    lease_token=NULL,lease_owner=NULL,lease_until=NULL WHERE (tenant_id,id)=(t,e);
  RETURN true;
END $$;
-- Pick exactly one expiration per transaction; reservation lock precedes stock/slot locks.
CREATE FUNCTION piyre_commands.expire_next_reservation() RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE r record;
BEGIN
  SELECT tenant_id,branch_id,id,version INTO r FROM piyre.inventory_reservations
    WHERE status='ACTIVE' AND request_key IS NOT NULL AND expires_at<=clock_timestamp()
    ORDER BY expires_at,tenant_id,branch_id,id FOR UPDATE SKIP LOCKED LIMIT 1;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM piyre_commands.transition_reservation(r.tenant_id,r.branch_id,r.id,'EXPIRED',r.version);
  RETURN r.id;
END $$;
CREATE VIEW piyre.dead_letter_events WITH (security_barrier=true) AS
 SELECT tenant_id,id,event_type,correlation_id,attempts,last_error_code,dead_at FROM piyre.outbox WHERE status='DEAD';
REVOKE ALL ON piyre.dead_letter_events FROM PUBLIC;
REVOKE ALL ON FUNCTION piyre_commands.emit_reservation_event(),piyre_commands.claim_event(),
  piyre_commands.fail_event(uuid,uuid,uuid,text),piyre_commands.deliver_sandbox_event(uuid,uuid,uuid),
  piyre_commands.expire_next_reservation() FROM PUBLIC;
GRANT USAGE ON SCHEMA piyre,piyre_commands TO piyre_event_worker;
GRANT EXECUTE ON FUNCTION piyre_commands.claim_event(),piyre_commands.fail_event(uuid,uuid,uuid,text),
  piyre_commands.deliver_sandbox_event(uuid,uuid,uuid) TO piyre_event_worker;
GRANT SELECT ON piyre.dead_letter_events TO piyre_event_worker;
GRANT EXECUTE ON FUNCTION piyre_commands.expire_next_reservation() TO piyre_reservation_worker;
-- Audit records are append-only, including TRUNCATE for non-owner operations.
CREATE TRIGGER audit_events_no_truncate BEFORE TRUNCATE ON piyre.audit_events
FOR EACH STATEMENT EXECUTE FUNCTION piyre.reject_history_change();
