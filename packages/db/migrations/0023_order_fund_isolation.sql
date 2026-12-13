-- F05.05: sandbox bridge only. No live PSP, checkout or financial release authority.
CREATE TABLE piyre.order_reservation_links (
 tenant_id uuid NOT NULL, branch_id uuid NOT NULL, order_id uuid NOT NULL, reservation_id uuid NOT NULL,
 pickup_end_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,branch_id,order_id), UNIQUE(tenant_id,branch_id,reservation_id),
 FOREIGN KEY(tenant_id,branch_id,order_id) REFERENCES piyre.orders(tenant_id,branch_id,id),
 FOREIGN KEY(tenant_id,branch_id,reservation_id) REFERENCES piyre.inventory_reservations(tenant_id,branch_id,id)
);
CREATE TABLE piyre.order_capture_funding (
 tenant_id uuid NOT NULL, branch_id uuid NOT NULL, payment_id uuid NOT NULL, order_id uuid NOT NULL,
 profile_id uuid NOT NULL, currency text NOT NULL CHECK(currency='MXN'), lot_id uuid NOT NULL,
 journal_id uuid NOT NULL, net_minor bigint NOT NULL CHECK(net_minor>0),
 disposition text NOT NULL CHECK(disposition IN ('TIMELY','LATE_REVIEW','DUPLICATE_REVIEW')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,branch_id,payment_id), UNIQUE(tenant_id,profile_id,currency,lot_id),
 UNIQUE(tenant_id,journal_id),
 FOREIGN KEY(tenant_id,branch_id,payment_id,currency) REFERENCES piyre.payment_attempts(tenant_id,branch_id,id,currency),
 FOREIGN KEY(tenant_id,branch_id,order_id) REFERENCES piyre.order_reservation_links(tenant_id,branch_id,order_id),
 FOREIGN KEY(tenant_id,profile_id,currency,lot_id) REFERENCES piyre.fund_lots(tenant_id,profile_id,currency,id),
 FOREIGN KEY(tenant_id,journal_id,currency) REFERENCES piyre.journal_entries(tenant_id,id,currency)
);
CREATE UNIQUE INDEX order_single_timely ON piyre.order_capture_funding(tenant_id,branch_id,order_id) WHERE disposition='TIMELY';
ALTER TABLE piyre.order_reservation_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE piyre.order_capture_funding ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON piyre.order_reservation_links,piyre.order_capture_funding FROM PUBLIC,piyre_actor,piyre_catalog_reader;
CREATE TRIGGER order_reservation_link_immutable BEFORE UPDATE OR DELETE ON piyre.order_reservation_links
 FOR EACH ROW EXECUTE FUNCTION piyre.reject_history_change();
CREATE TRIGGER order_capture_funding_immutable BEFORE UPDATE OR DELETE ON piyre.order_capture_funding
 FOR EACH ROW EXECUTE FUNCTION piyre.reject_history_change();
-- Capture terms and pending lots are frozen until a separately authorized F09 migration.
CREATE FUNCTION piyre.guard_f05_pending_lot() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM piyre.order_capture_funding WHERE (tenant_id,profile_id,currency,lot_id)=(OLD.tenant_id,OLD.profile_id,OLD.currency,OLD.id))
 AND (NEW.available_at IS DISTINCT FROM OLD.available_at OR NEW.remainder_minor IS DISTINCT FROM OLD.remainder_minor)
 THEN RAISE EXCEPTION 'F05 pending lot cannot be released or consumed' USING ERRCODE='55000'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER f05_pending_lot_guard BEFORE UPDATE ON piyre.fund_lots FOR EACH ROW EXECUTE FUNCTION piyre.guard_f05_pending_lot();
CREATE FUNCTION piyre.guard_f05_capture() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM piyre.order_capture_funding WHERE (tenant_id,branch_id,payment_id)=(OLD.tenant_id,OLD.branch_id,OLD.id))
 AND NEW IS DISTINCT FROM OLD THEN RAISE EXCEPTION 'captured payment immutable' USING ERRCODE='55000'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER f05_capture_guard BEFORE UPDATE ON piyre.payment_attempts FOR EACH ROW EXECUTE FUNCTION piyre.guard_f05_capture();
-- Owner-only fixture boundary. F06 must replace this with trusted checkout snapshot validation.
CREATE FUNCTION piyre_commands.link_sandbox_order(t uuid,b uuid,o uuid,r uuid) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE ord piyre.orders%ROWTYPE; res piyre.inventory_reservations%ROWTYPE; existing uuid; cutoff timestamptz;
BEGIN
 SELECT * INTO STRICT ord FROM piyre.orders WHERE (tenant_id,branch_id,id)=(t,b,o) FOR UPDATE;
 SELECT reservation_id INTO existing FROM piyre.order_reservation_links WHERE (tenant_id,branch_id,order_id)=(t,b,o);
 IF FOUND THEN
  IF existing<>r THEN RAISE EXCEPTION 'order already linked' USING ERRCODE='23505'; END IF;
  RETURN;
 END IF;
 SELECT * INTO STRICT res FROM piyre.inventory_reservations WHERE (tenant_id,branch_id,id)=(t,b,r) FOR UPDATE;
 IF ord.state<>'PENDING_PAYMENT' OR ord.customer_id<>res.customer_id OR res.status<>'ACTIVE'
 OR res.expires_at<=clock_timestamp() OR res.request_key IS NULL OR NOT EXISTS(
  SELECT 1 FROM piyre.quotes q JOIN piyre.carts c ON (c.tenant_id,c.branch_id,c.id)=(q.tenant_id,q.branch_id,q.cart_id)
  WHERE (q.tenant_id,q.branch_id,q.id)=(t,b,ord.quote_id) AND q.total_minor=ord.total_minor
  AND q.currency=ord.currency AND c.customer_id=ord.customer_id AND q.expires_at>clock_timestamp()
 ) THEN RAISE EXCEPTION 'invalid order reservation link' USING ERRCODE='22023'; END IF;
 SELECT s.end_at INTO STRICT cutoff FROM piyre.slot_reservations sr JOIN piyre.pickup_slots s
 ON (s.tenant_id,s.branch_id,s.id)=(sr.tenant_id,sr.branch_id,sr.slot_id)
 WHERE (sr.tenant_id,sr.branch_id,sr.reservation_id)=(t,b,r) AND sr.status='ACTIVE';
 INSERT INTO piyre.order_reservation_links VALUES(t,b,o,r,cutoff,clock_timestamp());
 INSERT INTO piyre.audit_events(tenant_id,action,target_ref,correlation_id) VALUES(t,'order.reservation_linked',o::text,r);
END $$;
-- Financial lock first; then order, payment and reservation; same order as payout balance lock.
-- Caller is migration owner only, using an already verified synthetic CAPTURED attempt.
CREATE FUNCTION piyre_commands.register_sandbox_capture(t uuid,b uuid,o uuid,p uuid,payment uuid,net bigint)
RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE ord piyre.orders%ROWTYPE; pay piyre.payment_attempts%ROWTYPE; res piyre.inventory_reservations%ROWTYPE;
 old piyre.order_capture_funding%ROWTYPE; profile piyre.merchant_payment_profiles%ROWTYPE;
 policy piyre.payout_policies%ROWTYPE; rid uuid; lot uuid; entry uuid; disposition text; observed timestamptz; next_state text;
BEGIN
 PERFORM 1 FROM piyre.balance_projection WHERE (tenant_id,profile_id,currency)=(t,p,'MXN') FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'financial projection missing' USING ERRCODE='22023'; END IF;
 SELECT * INTO STRICT ord FROM piyre.orders WHERE (tenant_id,branch_id,id)=(t,b,o) FOR UPDATE;
 SELECT * INTO old FROM piyre.order_capture_funding WHERE (tenant_id,branch_id,payment_id)=(t,b,payment);
 IF FOUND THEN
  IF (old.order_id,old.profile_id,old.net_minor) IS DISTINCT FROM (o,p,net) THEN RAISE EXCEPTION 'capture replay conflict' USING ERRCODE='22023'; END IF;
  RETURN old.disposition;
 END IF;
 SELECT * INTO STRICT profile FROM piyre.merchant_payment_profiles WHERE (tenant_id,id,currency)=(t,p,'MXN');
 SELECT * INTO STRICT policy FROM piyre.payout_policies WHERE (tenant_id,currency,version)=(t,'MXN',profile.policy_version);
 SELECT * INTO STRICT pay FROM piyre.payment_attempts WHERE (tenant_id,branch_id,id)=(t,b,payment) FOR UPDATE;
 IF pay.order_id<>o OR pay.currency<>ord.currency OR pay.status<>'CAPTURED' OR pay.applicable
 OR pay.provider<>'fake' OR pay.environment<>'sandbox' OR profile.provider<>'fake' OR profile.environment<>'sandbox'
 OR pay.provider_account_ref<>profile.provider_account_ref OR coalesce(pay.provider_ref,'')=''
 OR pay.amount_minor<>ord.total_minor OR net IS NULL OR net<=0 OR net>pay.amount_minor
 THEN RAISE EXCEPTION 'invalid synthetic capture' USING ERRCODE='22023'; END IF;
 SELECT reservation_id INTO STRICT rid FROM piyre.order_reservation_links WHERE (tenant_id,branch_id,order_id)=(t,b,o);
 SELECT * INTO STRICT res FROM piyre.inventory_reservations WHERE (tenant_id,branch_id,id)=(t,b,rid) FOR UPDATE;
 disposition:='LATE_REVIEW';
 IF EXISTS(SELECT 1 FROM piyre.payment_attempts WHERE (tenant_id,branch_id,order_id)=(t,b,o) AND applicable)
 THEN disposition:='DUPLICATE_REVIEW';
 ELSIF ord.state='PENDING_PAYMENT' AND res.status='ACTIVE' AND res.expires_at>clock_timestamp() THEN
  -- Time may pass while waiting on stock locks. Only the specific expiration error is classified late.
  BEGIN
   IF piyre_commands.consume_reservation(t,b,rid,res.version)<>'CONSUMED' THEN RAISE EXCEPTION 'unexpected consumption'; END IF;
   disposition:='TIMELY';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
   IF SQLERRM<>'expired reservation' THEN RAISE; END IF;
  END;
 END IF;
 IF disposition='TIMELY' THEN
  UPDATE piyre.payment_attempts SET applicable=true WHERE (tenant_id,branch_id,id)=(t,b,payment);
  next_state:='CONFIRMED';
 ELSIF ord.state='PENDING_PAYMENT' THEN next_state:='EXCEPTION';
 END IF;
 IF next_state IS NOT NULL THEN
  UPDATE piyre.orders SET state=next_state,version=version+1 WHERE (tenant_id,branch_id,id)=(t,b,o);
  INSERT INTO piyre.order_transitions(tenant_id,branch_id,order_id,version,from_state,to_state)
  VALUES(t,b,o,ord.version+1,ord.state,next_state);
 END IF;
 observed:=clock_timestamp();
 INSERT INTO piyre.fund_lots(tenant_id,profile_id,currency,branch_id,order_id,capture_ref,net_minor,remainder_minor,captured_at,mandatory_payout_by,policy_version)
 VALUES(t,p,'MXN',b,o,'sandbox-payment:'||payment,net,net,observed,observed+policy.max_holding_duration,policy.version)
 RETURNING id INTO lot;
 entry:=piyre_commands.financial_post(t,p,'sandbox-payment:'||payment,'PSP_CONTROL','PENDING',net);
 UPDATE piyre.balance_projection SET pending_minor=pending_minor+net,version=version+1,ledger_cursor=entry,updated_at=clock_timestamp()
 WHERE (tenant_id,profile_id,currency)=(t,p,'MXN');
 INSERT INTO piyre.order_capture_funding(tenant_id,branch_id,payment_id,order_id,profile_id,currency,lot_id,journal_id,net_minor,disposition)
 VALUES(t,b,payment,o,p,'MXN',lot,entry,net,disposition);
 INSERT INTO piyre.audit_events(tenant_id,action,target_ref,correlation_id) VALUES(t,'order.capture.'||lower(disposition),o::text,payment);
 RETURN disposition;
END $$;
-- Staff only, verified bound session. Hash is server-side input, not a public endpoint.
CREATE FUNCTION piyre_authz.record_sandbox_collection(t uuid,b uuid,o uuid,expected bigint,digest text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a uuid:=piyre_authz.onboarding_actor(); ord piyre.orders%ROWTYPE; tok uuid;
BEGIN
 IF NOT piyre_authz.branch_role(t,b,ARRAY['OWNER','MANAGER','PREPARER']) THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 SELECT * INTO ord FROM piyre.orders WHERE (tenant_id,branch_id,id)=(t,b,o) FOR UPDATE;
 IF NOT FOUND THEN RETURN false; END IF;
 IF ord.state='READY' AND ord.version=expected AND digest ~ '^[a-f0-9]{64}$' AND EXISTS(
  SELECT 1 FROM piyre.order_capture_funding f JOIN piyre.order_reservation_links l USING(tenant_id,branch_id,order_id)
  JOIN piyre.inventory_reservations r ON (r.tenant_id,r.branch_id,r.id)=(l.tenant_id,l.branch_id,l.reservation_id)
  WHERE (f.tenant_id,f.branch_id,f.order_id)=(t,b,o) AND f.disposition='TIMELY' AND r.status='CONSUMED'
 ) THEN
  SELECT id INTO tok FROM piyre.pickup_tokens WHERE (tenant_id,branch_id,order_id)=(t,b,o)
   AND token_hash=digest AND consumed_at IS NULL AND expires_at>clock_timestamp() FOR UPDATE;
 END IF;
 IF tok IS NULL THEN
  INSERT INTO piyre.pickup_attempts(tenant_id,branch_id,order_id,result) VALUES(t,b,o,'DENIED');
  INSERT INTO piyre.audit_events(tenant_id,actor_id,action,target_ref,correlation_id) VALUES(t,a,'order.collection_denied',o::text,gen_random_uuid());
  RETURN false;
 END IF;
 UPDATE piyre.pickup_tokens SET consumed_at=clock_timestamp() WHERE (tenant_id,branch_id,id)=(t,b,tok) AND expires_at>clock_timestamp();
 IF NOT FOUND THEN RETURN false; END IF;
 INSERT INTO piyre.handover_receipts(tenant_id,branch_id,order_id,actor_id) VALUES(t,b,o,a);
 INSERT INTO piyre.pickup_attempts(tenant_id,branch_id,order_id,result) VALUES(t,b,o,'ACCEPTED');
 UPDATE piyre.orders SET state='COLLECTED',version=version+1 WHERE (tenant_id,branch_id,id)=(t,b,o);
 INSERT INTO piyre.order_transitions(tenant_id,branch_id,order_id,version,from_state,to_state,actor_id) VALUES(t,b,o,ord.version+1,ord.state,'COLLECTED',a);
 INSERT INTO piyre.audit_events(tenant_id,actor_id,action,target_ref,correlation_id) VALUES(t,a,'order.collected',o::text,tok);
 RETURN true;
END $$;
-- Manual review only after the snapshot pickup window ends; no commercial forfeiture rule.
CREATE FUNCTION piyre_authz.record_sandbox_no_show(t uuid,b uuid,o uuid,expected bigint,evidence uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a uuid:=piyre_authz.onboarding_actor(); ord piyre.orders%ROWTYPE;
BEGIN
 IF NOT piyre_authz.branch_role(t,b,ARRAY['OWNER','MANAGER']) THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 SELECT * INTO ord FROM piyre.orders WHERE (tenant_id,branch_id,id)=(t,b,o) FOR UPDATE;
 IF NOT FOUND OR ord.state<>'READY' OR expected IS DISTINCT FROM ord.version OR evidence IS NULL OR NOT EXISTS(
 SELECT 1 FROM piyre.order_reservation_links l JOIN piyre.order_capture_funding f USING(tenant_id,branch_id,order_id)
 WHERE (l.tenant_id,l.branch_id,l.order_id)=(t,b,o) AND l.pickup_end_at<=clock_timestamp() AND f.disposition='TIMELY'
 ) OR EXISTS(SELECT 1 FROM piyre.handover_receipts WHERE (tenant_id,branch_id,order_id)=(t,b,o)) THEN RETURN false; END IF;
 UPDATE piyre.orders SET state='NO_SHOW',version=version+1 WHERE (tenant_id,branch_id,id)=(t,b,o);
 INSERT INTO piyre.order_transitions(tenant_id,branch_id,order_id,version,from_state,to_state,actor_id) VALUES(t,b,o,ord.version+1,ord.state,'NO_SHOW',a);
 INSERT INTO piyre.audit_events(tenant_id,actor_id,action,target_ref,correlation_id) VALUES(t,a,'order.no_show_review',o::text,evidence);
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION piyre.guard_f05_pending_lot(),piyre.guard_f05_capture(),
 piyre_commands.link_sandbox_order(uuid,uuid,uuid,uuid),piyre_commands.register_sandbox_capture(uuid,uuid,uuid,uuid,uuid,bigint),
 piyre_authz.record_sandbox_collection(uuid,uuid,uuid,bigint,text),piyre_authz.record_sandbox_no_show(uuid,uuid,uuid,bigint,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION piyre_authz.record_sandbox_collection(uuid,uuid,uuid,bigint,text),
 piyre_authz.record_sandbox_no_show(uuid,uuid,uuid,bigint,uuid) TO piyre_request_broker;
