-- New columns nullable for pre-existing reservations; the new command always writes both.
ALTER TABLE piyre.inventory_reservations ADD COLUMN request_key uuid, ADD COLUMN request_fingerprint jsonb;
ALTER TABLE piyre.inventory_reservations ADD CONSTRAINT reservation_request_pair CHECK ((request_key IS NULL)=(request_fingerprint IS NULL));
ALTER TABLE piyre.inventory_reservations ADD CONSTRAINT reservation_request_unique UNIQUE(tenant_id,customer_id,request_key);
CREATE INDEX reservation_active_expiry ON piyre.inventory_reservations(expires_at,tenant_id,branch_id,id) WHERE status='ACTIVE';
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='piyre_reservation_worker') THEN
    CREATE ROLE piyre_reservation_worker NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='piyre_reservation_worker'
    AND (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)) THEN
    RAISE EXCEPTION 'unsafe preexisting reservation worker role';
  END IF;
END $$;
CREATE SCHEMA piyre_commands;
REVOKE ALL ON SCHEMA piyre_commands FROM PUBLIC;
-- No actor id, price or expiry is accepted from callers. A scoped PostgreSQL login is mandatory.
CREATE FUNCTION piyre_commands.reserve(t uuid,b uuid,s uuid,k uuid,variants uuid[],quantities integer[])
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
-- Internal transition: entry only via the restricted wrappers below.
CREATE FUNCTION piyre_commands.transition_reservation(t uuid,b uuid,r uuid,next_state text,expected_version bigint)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE reservation piyre.inventory_reservations%ROWTYPE; line record; sid uuid; changed integer;
BEGIN
  IF next_state IS NULL OR next_state NOT IN ('RELEASED','EXPIRED','CONSUMED') OR expected_version IS NULL OR expected_version<1
    THEN RAISE EXCEPTION 'invalid transition' USING ERRCODE='22023'; END IF;
  SELECT * INTO reservation FROM piyre.inventory_reservations WHERE (tenant_id,branch_id,id)=(t,b,r) FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'reservation unavailable' USING ERRCODE='P0001'; END IF;
  -- Replay of any terminal state is a no-op; no second stock or slot movement.
  IF reservation.status<>'ACTIVE' THEN RETURN reservation.status; END IF;
  IF reservation.version<>expected_version THEN RAISE EXCEPTION 'version conflict' USING ERRCODE='40001'; END IF;
  IF reservation.request_key IS NULL THEN RAISE EXCEPTION 'legacy reservation requires reconciliation' USING ERRCODE='P0001'; END IF;
  IF next_state='EXPIRED' AND reservation.expires_at>clock_timestamp() THEN RAISE EXCEPTION 'not expired' USING ERRCODE='P0001'; END IF;
  IF next_state='CONSUMED' AND reservation.expires_at<=clock_timestamp() THEN RAISE EXCEPTION 'expired reservation' USING ERRCODE='P0001'; END IF;
  SELECT slot_id INTO sid FROM piyre.slot_reservations WHERE (tenant_id,branch_id,reservation_id)=(t,b,r) AND status='ACTIVE';
  IF NOT FOUND THEN RAISE EXCEPTION 'reservation slot inconsistent' USING ERRCODE='P0001'; END IF;
  FOR line IN SELECT variant_id,qty FROM piyre.reservation_lines WHERE (tenant_id,branch_id,reservation_id)=(t,b,r) ORDER BY variant_id LOOP
    UPDATE piyre.stock_balances SET
      on_hand=on_hand-CASE WHEN next_state='CONSUMED' THEN line.qty ELSE 0 END,
      reserved=reserved-line.qty,version=version+1
      WHERE (tenant_id,branch_id,variant_id)=(t,b,line.variant_id) AND reserved>=line.qty;
    GET DIAGNOSTICS changed=ROW_COUNT;
    IF changed<>1 THEN RAISE EXCEPTION 'reservation stock inconsistent' USING ERRCODE='P0001'; END IF;
    INSERT INTO piyre.stock_movements(tenant_id,branch_id,variant_id,delta,reserved_delta,reason,source_ref)
      VALUES(t,b,line.variant_id,CASE WHEN next_state='CONSUMED' THEN -line.qty ELSE 0 END,-line.qty,next_state,r::text||':TERMINAL');
  END LOOP;
  UPDATE piyre.pickup_slots SET reserved=reserved-1,
    booked=booked+CASE WHEN next_state='CONSUMED' THEN 1 ELSE 0 END,version=version+1
    WHERE (tenant_id,branch_id,id)=(t,b,sid) AND reserved>0;
  IF NOT FOUND THEN RAISE EXCEPTION 'reservation slot inconsistent' USING ERRCODE='P0001'; END IF;
  IF next_state='CONSUMED' AND reservation.expires_at<=clock_timestamp() THEN RAISE EXCEPTION 'expired reservation' USING ERRCODE='P0001'; END IF;
  UPDATE piyre.slot_reservations SET status=next_state WHERE (tenant_id,branch_id,reservation_id)=(t,b,r);
  UPDATE piyre.inventory_reservations SET status=next_state,version=version+1 WHERE (tenant_id,branch_id,id)=(t,b,r);
  RETURN next_state;
END $$;
CREATE FUNCTION piyre_commands.release_own_reservation(t uuid,b uuid,r uuid,expected_version bigint)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF NOT piyre_authz.owns_reservation(t,b,r) THEN RAISE EXCEPTION 'unauthorized' USING ERRCODE='42501'; END IF;
  RETURN piyre_commands.transition_reservation(t,b,r,'RELEASED',expected_version);
END $$;
CREATE FUNCTION piyre_commands.expire_reservation(t uuid,b uuid,r uuid,expected_version bigint)
RETURNS text LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT piyre_commands.transition_reservation(t,b,r,'EXPIRED',expected_version)
$$;
-- Consumption is internal only; the future payment domain must establish captured-payment authority.
-- No worker login is provisioned by migration. Do not grant consumption to actors or public.
CREATE FUNCTION piyre_commands.consume_reservation(t uuid,b uuid,r uuid,expected_version bigint)
RETURNS text LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT piyre_commands.transition_reservation(t,b,r,'CONSUMED',expected_version)
$$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA piyre_commands FROM PUBLIC;
GRANT USAGE ON SCHEMA piyre_commands TO piyre_actor,piyre_reservation_worker;
GRANT EXECUTE ON FUNCTION piyre_commands.reserve(uuid,uuid,uuid,uuid,uuid[],integer[]) TO piyre_actor;
GRANT EXECUTE ON FUNCTION piyre_commands.release_own_reservation(uuid,uuid,uuid,bigint) TO piyre_actor;
GRANT EXECUTE ON FUNCTION piyre_commands.expire_reservation(uuid,uuid,uuid,bigint) TO piyre_reservation_worker;
-- Consumption intentionally remains migration-owner-only pending F07 payment authorization.
