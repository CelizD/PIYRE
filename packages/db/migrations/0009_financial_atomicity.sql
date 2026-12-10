-- Private sandbox commands. No API/worker grants until trusted authorization integration.
CREATE FUNCTION piyre_commands.financial_post(t uuid,p uuid,source text,debit_bucket text,credit_bucket text,cents bigint)
RETURNS uuid LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE e uuid; d uuid; c uuid;
BEGIN
 SELECT ledger_account_id INTO STRICT d FROM piyre.balance_accounts WHERE tenant_id=t AND profile_id=p AND currency='MXN' AND bucket=debit_bucket;
 SELECT ledger_account_id INTO STRICT c FROM piyre.balance_accounts WHERE tenant_id=t AND profile_id=p AND currency='MXN' AND bucket=credit_bucket;
 INSERT INTO piyre.journal_entries(tenant_id,currency,source_domain,source_event) VALUES(t,'MXN','financial',source) RETURNING id INTO e;
 INSERT INTO piyre.journal_lines(tenant_id,entry_id,line_no,account_id,currency,debit_minor,credit_minor)
 VALUES(t,e,1,d,'MXN',cents,0),(t,e,2,c,'MXN',0,cents);
 RETURN e;
END $$;
CREATE FUNCTION piyre_commands.finance_emit(t uuid,actor uuid,r uuid,source text,kind text)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 INSERT INTO piyre.outbox(tenant_id,source_ref,event_type,payload,correlation_id)
 VALUES(t,source,kind,jsonb_build_object('reference',r),r);
 INSERT INTO piyre.audit_events(tenant_id,actor_id,action,target_ref,correlation_id)
 VALUES(t,actor,kind,r::text,r);
END $$;
-- One common lock, before request, mandate, destination, lots or hold rows.
CREATE FUNCTION piyre_commands.reserve_payout(t uuid,p uuid,r uuid,expected bigint,body_hash text)
RETURNS uuid LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE b piyre.balance_projection%ROWTYPE; q piyre.payout_requests%ROWTYPE; prof piyre.merchant_payment_profiles%ROWTYPE;
 pol piyre.payout_policies%ROWTYPE; lot record; remaining bigint; take bigint; e uuid; coverage numeric; committed numeric;
BEGIN
 SELECT * INTO STRICT b FROM piyre.balance_projection WHERE tenant_id=t AND profile_id=p AND currency='MXN' FOR UPDATE;
 SELECT * INTO STRICT q FROM piyre.payout_requests WHERE tenant_id=t AND profile_id=p AND currency='MXN' AND id=r FOR UPDATE;
 IF q.request_hash IS DISTINCT FROM body_hash THEN RAISE EXCEPTION 'idempotency conflict' USING ERRCODE='23505'; END IF;
 IF q.status IN ('RESERVED','REVIEW_REQUIRED') THEN RETURN r; END IF;
 IF q.status<>'REQUESTED' OR q.version<>expected THEN RAISE EXCEPTION 'state/version conflict' USING ERRCODE='40001'; END IF;
 SELECT * INTO STRICT prof FROM piyre.merchant_payment_profiles WHERE tenant_id=t AND id=p AND currency='MXN' FOR UPDATE;
 SELECT * INTO STRICT pol FROM piyre.payout_policies WHERE tenant_id=t AND currency='MXN' AND version=q.policy_version;
 IF prof.provider<>'fake' OR prof.environment<>'sandbox' OR NOT prof.payouts_enabled OR prof.verification_status<>'VERIFIED' OR prof.policy_version<>q.policy_version OR b.debt_minor>0 OR q.amount_minor NOT BETWEEN pol.minimum_minor AND pol.maximum_minor
 OR NOT EXISTS(SELECT 1 FROM piyre.memberships WHERE tenant_id=t AND user_id=q.requested_by AND status='ACTIVE' AND role IN ('OWNER','FINANCE_PAYOUT_REQUEST'))
 THEN RAISE EXCEPTION 'not eligible' USING ERRCODE='23514'; END IF;
 IF NOT EXISTS(SELECT 1 FROM piyre.payout_destinations WHERE tenant_id=t AND profile_id=p AND currency='MXN' AND id=q.destination_id AND version=q.destination_version AND status='ACTIVE' AND ownership_status='VERIFIED' AND activation_at<=clock_timestamp()) THEN RAISE EXCEPTION 'destination unavailable' USING ERRCODE='23514'; END IF;
 IF q.mode='SCHEDULED' AND NOT EXISTS(SELECT 1 FROM piyre.payout_mandates m WHERE m.tenant_id=t AND m.profile_id=p AND m.currency='MXN' AND m.id=q.mandate_id AND m.version=q.mandate_version AND m.status='ACTIVE' AND m.valid_until>clock_timestamp() AND m.amount_cap_minor>=q.debit_minor) THEN RAISE EXCEPTION 'mandate unavailable' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM piyre.payout_cases WHERE tenant_id=t AND profile_id=p AND currency='MXN' AND severity='CRITICAL' AND status<>'RESOLVED') THEN RAISE EXCEPTION 'critical reconciliation' USING ERRCODE='23514'; END IF;
 SELECT available_minor INTO coverage FROM piyre.provider_balance_snapshots WHERE tenant_id=t AND profile_id=p AND currency='MXN' AND source_type='FAKE' AND captured_at BETWEEN clock_timestamp()-interval '5 minutes' AND clock_timestamp() ORDER BY captured_at DESC,id DESC LIMIT 1;
 SELECT coalesce(sum(amount_minor),0) INTO committed FROM piyre.payout_commitments WHERE tenant_id=t AND profile_id=p AND currency='MXN' AND status='OPEN';
 IF coverage IS NULL OR q.debit_minor>least(b.available_minor,greatest(0,coverage-committed)) THEN RAISE EXCEPTION 'insufficient coverage' USING ERRCODE='23514'; END IF;
 IF q.debit_minor+(SELECT coalesce(sum(debit_minor),0) FROM piyre.payout_requests WHERE tenant_id=t AND profile_id=p AND currency='MXN' AND status NOT IN ('REQUESTED','REJECTED','CANCELED','FAILED_FINAL') AND created_at>=date_trunc('day',clock_timestamp(),'UTC'))>pol.daily_limit_minor THEN RAISE EXCEPTION 'daily limit' USING ERRCODE='23514'; END IF;
 remaining:=q.debit_minor;
 FOR lot IN SELECT id,remainder_minor FROM piyre.fund_lots WHERE tenant_id=t AND profile_id=p AND currency='MXN' AND remainder_minor>0 AND available_at<=clock_timestamp() ORDER BY mandatory_payout_by,captured_at,id FOR UPDATE LOOP
  take:=least(remaining,lot.remainder_minor);
  INSERT INTO piyre.payout_allocations(tenant_id,profile_id,currency,request_id,fund_lot_id,amount_minor) VALUES(t,p,'MXN',r,lot.id,take);
  UPDATE piyre.fund_lots SET remainder_minor=remainder_minor-take WHERE tenant_id=t AND profile_id=p AND currency='MXN' AND id=lot.id;
  remaining:=remaining-take; EXIT WHEN remaining=0;
 END LOOP;
 IF remaining<>0 THEN RAISE EXCEPTION 'insufficient eligible lots' USING ERRCODE='23514'; END IF;
 e:=piyre_commands.financial_post(t,p,r::text||':reserve','AVAILABLE','PAYOUT_RESERVED',q.debit_minor);
 UPDATE piyre.balance_projection SET available_minor=available_minor-q.debit_minor,payout_reserved_minor=payout_reserved_minor+q.debit_minor,version=version+1,ledger_cursor=e,updated_at=clock_timestamp() WHERE tenant_id=t AND profile_id=p AND currency='MXN';
 INSERT INTO piyre.payout_commitments(tenant_id,profile_id,currency,source_type,request_id,amount_minor,status) VALUES(t,p,'MXN','LOCAL',r,q.debit_minor,'OPEN');
 -- Fail closed: every accepted sandbox payout remains in review; no dispatch.
 UPDATE piyre.payout_requests SET status='REVIEW_REQUIRED',version=version+1 WHERE tenant_id=t AND profile_id=p AND currency='MXN' AND id=r;
 PERFORM piyre_commands.finance_emit(t,q.requested_by,r,r::text||':reserve','payout.review_required');
 RETURN r;
END $$;
CREATE FUNCTION piyre_commands.cancel_reserved_payout(t uuid,p uuid,r uuid,expected bigint)
RETURNS uuid LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE q piyre.payout_requests%ROWTYPE; e uuid;
BEGIN
 PERFORM 1 FROM piyre.balance_projection WHERE tenant_id=t AND profile_id=p AND currency='MXN' FOR UPDATE;
 SELECT * INTO STRICT q FROM piyre.payout_requests WHERE tenant_id=t AND profile_id=p AND currency='MXN' AND id=r FOR UPDATE;
 IF q.status='CANCELED' THEN RETURN r; END IF;
 IF q.status NOT IN ('REVIEW_REQUIRED','RESERVED') OR q.version<>expected OR EXISTS(SELECT 1 FROM piyre.payout_attempts WHERE tenant_id=t AND profile_id=p AND currency='MXN' AND request_id=r) THEN RAISE EXCEPTION 'not cancellable' USING ERRCODE='40001'; END IF;
 UPDATE piyre.fund_lots l SET remainder_minor=l.remainder_minor+a.amount_minor FROM piyre.payout_allocations a WHERE (l.tenant_id,l.profile_id,l.currency,l.id)=(a.tenant_id,a.profile_id,a.currency,a.fund_lot_id) AND a.tenant_id=t AND a.profile_id=p AND a.currency='MXN' AND a.request_id=r;
 e:=piyre_commands.financial_post(t,p,r::text||':cancel','PAYOUT_RESERVED','AVAILABLE',q.debit_minor);
 UPDATE piyre.balance_projection SET available_minor=available_minor+q.debit_minor,payout_reserved_minor=payout_reserved_minor-q.debit_minor,version=version+1,ledger_cursor=e,updated_at=clock_timestamp() WHERE tenant_id=t AND profile_id=p AND currency='MXN';
 UPDATE piyre.payout_commitments SET status='CANCELED' WHERE tenant_id=t AND profile_id=p AND currency='MXN' AND request_id=r AND status='OPEN';
 IF NOT FOUND THEN RAISE EXCEPTION 'missing open commitment'; END IF;
 UPDATE piyre.payout_requests SET status='CANCELED',version=version+1 WHERE tenant_id=t AND profile_id=p AND currency='MXN' AND id=r;
 PERFORM piyre_commands.finance_emit(t,q.requested_by,r,r::text||':cancel','payout.canceled');
 RETURN r;
END $$;
REVOKE ALL ON FUNCTION piyre_commands.financial_post(uuid,uuid,text,text,text,bigint),piyre_commands.finance_emit(uuid,uuid,uuid,text,text),piyre_commands.reserve_payout(uuid,uuid,uuid,bigint,text),piyre_commands.cancel_reserved_payout(uuid,uuid,uuid,bigint) FROM PUBLIC,piyre_actor,piyre_event_worker,piyre_reservation_worker;
-- Internal evidence-driven sandbox adjustments. Hold/release use a single hold record;
-- refund consumes eligible unallocated lots, never reserved amounts.
CREATE FUNCTION piyre_commands.adjust_available(t uuid,p uuid,actor uuid,ref uuid,kind text,cents bigint)
RETURNS uuid LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE b piyre.balance_projection%ROWTYPE; h piyre.risk_holds%ROWTYPE; e uuid; source text; lot record; remaining bigint; take bigint;
BEGIN
 SELECT * INTO STRICT b FROM piyre.balance_projection WHERE tenant_id=t AND profile_id=p AND currency='MXN' FOR UPDATE;
 IF cents<=0 OR kind NOT IN ('hold','release','refund') OR NOT EXISTS(SELECT 1 FROM piyre.merchant_payment_profiles WHERE tenant_id=t AND id=p AND currency='MXN' AND provider='fake' AND environment='sandbox') THEN RAISE EXCEPTION 'invalid sandbox adjustment' USING ERRCODE='23514'; END IF;
 source:=ref::text||':'||kind;
 SELECT id INTO e FROM piyre.journal_entries WHERE tenant_id=t AND source_domain='financial' AND source_event=source;
 IF FOUND THEN
  IF NOT EXISTS(SELECT 1 FROM piyre.journal_lines l JOIN piyre.balance_accounts a ON (a.tenant_id,a.ledger_account_id,a.currency)=(l.tenant_id,l.account_id,l.currency) WHERE l.tenant_id=t AND l.entry_id=e AND a.profile_id=p AND l.debit_minor=cents) THEN RAISE EXCEPTION 'adjustment conflict' USING ERRCODE='23505'; END IF;
  RETURN e;
 END IF;
 IF kind='release' THEN
  SELECT * INTO STRICT h FROM piyre.risk_holds WHERE tenant_id=t AND profile_id=p AND currency='MXN' AND id=ref FOR UPDATE;
  IF h.status<>'HELD' OR h.amount_minor<>cents OR h.opened_by=actor OR b.held_minor<cents THEN RAISE EXCEPTION 'invalid hold release' USING ERRCODE='23514'; END IF;
  UPDATE piyre.risk_holds SET status='RELEASED',approved_by=actor WHERE tenant_id=t AND profile_id=p AND currency='MXN' AND id=ref;
  e:=piyre_commands.financial_post(t,p,source,'HELD','AVAILABLE',cents);
  UPDATE piyre.balance_projection SET held_minor=held_minor-cents,available_minor=available_minor+cents,version=version+1,ledger_cursor=e,updated_at=clock_timestamp() WHERE tenant_id=t AND profile_id=p AND currency='MXN';
 ELSE
  IF b.available_minor<cents THEN RAISE EXCEPTION 'insufficient available' USING ERRCODE='23514'; END IF;
  IF kind='hold' THEN
   INSERT INTO piyre.risk_holds(tenant_id,profile_id,currency,id,scope,amount_minor,reason_code,opened_by,review_at,status) VALUES(t,p,'MXN',ref,'PROFILE',cents,'SANDBOX_TEST',actor,clock_timestamp(),'HELD');
   e:=piyre_commands.financial_post(t,p,source,'AVAILABLE','HELD',cents);
  ELSE
   remaining:=cents;
   FOR lot IN SELECT id,remainder_minor FROM piyre.fund_lots WHERE tenant_id=t AND profile_id=p AND currency='MXN' AND remainder_minor>0 AND available_at<=clock_timestamp() ORDER BY mandatory_payout_by,captured_at,id FOR UPDATE LOOP
    take:=least(remaining,lot.remainder_minor);
    UPDATE piyre.fund_lots SET remainder_minor=remainder_minor-take WHERE tenant_id=t AND profile_id=p AND currency='MXN' AND id=lot.id;
    remaining:=remaining-take; EXIT WHEN remaining=0;
   END LOOP;
   IF remaining<>0 THEN RAISE EXCEPTION 'insufficient lots' USING ERRCODE='23514'; END IF;
   e:=piyre_commands.financial_post(t,p,source,'AVAILABLE','PSP_CONTROL',cents);
  END IF;
  UPDATE piyre.balance_projection SET available_minor=available_minor-cents,held_minor=held_minor+CASE WHEN kind='hold' THEN cents ELSE 0 END,version=version+1,ledger_cursor=e,updated_at=clock_timestamp() WHERE tenant_id=t AND profile_id=p AND currency='MXN';
 END IF;
 PERFORM piyre_commands.finance_emit(t,actor,ref,source,'finance.'||kind);
 RETURN e;
END $$;
REVOKE ALL ON FUNCTION piyre_commands.adjust_available(uuid,uuid,uuid,uuid,text,bigint) FROM PUBLIC,piyre_actor,piyre_event_worker,piyre_reservation_worker;
