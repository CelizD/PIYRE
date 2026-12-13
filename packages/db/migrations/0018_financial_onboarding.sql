-- F04.05: sandbox-only provider boundary, never stores bank details or documents.
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='piyre_fake_psp_service') THEN
  CREATE ROLE piyre_fake_psp_service NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
 END IF;
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='piyre_fake_psp_service' AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication)) THEN RAISE EXCEPTION 'unsafe provider role'; END IF;
END $$;
GRANT USAGE ON SCHEMA piyre_authz TO piyre_fake_psp_service;
CREATE TABLE piyre.financial_onboarding_cases(
 tenant_id uuid NOT NULL, profile_id uuid NOT NULL, currency text NOT NULL DEFAULT 'MXN' CHECK(currency='MXN'),
 id uuid NOT NULL, version bigint NOT NULL CHECK(version>0), actor_id uuid NOT NULL REFERENCES piyre.users(id),
 kind text NOT NULL CHECK(kind IN ('ACCOUNT','DESTINATION')),
 state text NOT NULL CHECK(state IN ('PREPARED','PENDING','DONE','EXPIRED')),
 outcome text CHECK(outcome IN ('VERIFIED','RESTRICTED','REJECTED','WRONG_OWNER','WRONG_CURRENCY')),
 provider_event uuid UNIQUE, destination_version bigint,
 expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,version),
 FOREIGN KEY(tenant_id,profile_id,currency) REFERENCES piyre.merchant_payment_profiles(tenant_id,id,currency),
 CHECK((state='DONE')=(outcome IS NOT NULL AND provider_event IS NOT NULL))
);
ALTER TABLE piyre.financial_onboarding_cases ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON piyre.financial_onboarding_cases FROM PUBLIC,piyre_actor,piyre_request_broker,piyre_fake_psp_service;
ALTER TABLE piyre.merchant_onboarding DROP CONSTRAINT merchant_onboarding_psp_state_check;
ALTER TABLE piyre.merchant_onboarding ADD CHECK(psp_state IN ('SANDBOX_PENDING','SANDBOX_VERIFIED','SANDBOX_RESTRICTED','SANDBOX_REJECTED'));
ALTER TABLE piyre.financial_stepups DROP CONSTRAINT financial_stepups_purpose_check;
ALTER TABLE piyre.financial_stepups ADD CHECK(purpose IN ('REQUEST','APPROVE','MANDATE','DESTINATION'));
ALTER TABLE piyre.financial_decisions DROP CONSTRAINT financial_decisions_purpose_check;
ALTER TABLE piyre.financial_decisions ADD CHECK(purpose IN ('REQUEST','APPROVE','MANDATE','DESTINATION'));
CREATE FUNCTION piyre_authz.begin_financial_onboarding(t uuid,k uuid,expected bigint,operation text)
RETURNS TABLE(case_id uuid,profile_id uuid,version bigint,state text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a uuid:=piyre_authz.onboarding_actor(); p uuid; cv bigint; previous piyre.financial_onboarding_cases%ROWTYPE; bucket_name text; account uuid;
BEGIN
 IF k IS NULL OR expected IS NULL OR expected<0 OR operation IS NULL OR operation NOT IN ('ACCOUNT','DESTINATION')
 OR NOT piyre_authz.finance_eligible(a,t,ARRAY['OWNER']) THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 PERFORM 1 FROM piyre.tenants WHERE id=t FOR UPDATE;
 PERFORM piyre_authz.branch_owner(t);
 SELECT * INTO previous FROM piyre.financial_onboarding_cases x WHERE x.tenant_id=t AND x.id=k;
 IF FOUND THEN
  IF previous.actor_id<>a OR previous.version<>expected+1 OR previous.kind<>operation THEN RAISE EXCEPTION 'idempotency conflict'; END IF;
  RETURN QUERY SELECT previous.id,previous.profile_id,previous.version,previous.state; RETURN;
 END IF;
 SELECT coalesce(max(x.version),0) INTO cv FROM piyre.financial_onboarding_cases x WHERE x.tenant_id=t;
 IF cv<>expected THEN RAISE EXCEPTION 'stale version'; END IF;
 UPDATE piyre.financial_onboarding_cases x SET state='EXPIRED' WHERE x.tenant_id=t AND x.state IN ('PREPARED','PENDING') AND x.expires_at<=clock_timestamp();
 IF EXISTS(SELECT 1 FROM piyre.financial_onboarding_cases x WHERE x.tenant_id=t AND x.state IN ('PREPARED','PENDING')) THEN RAISE EXCEPTION 'operation pending'; END IF;
 SELECT x.profile_id INTO p FROM piyre.financial_onboarding_cases x WHERE x.tenant_id=t ORDER BY x.version DESC LIMIT 1;
 IF p IS NULL THEN
  IF operation<>'ACCOUNT' OR EXISTS(SELECT 1 FROM piyre.merchant_payment_profiles x WHERE x.tenant_id=t) THEN RAISE EXCEPTION 'profile unavailable'; END IF;
  INSERT INTO piyre.payout_policies(tenant_id,version,currency,scope,minimum_minor,maximum_minor,daily_limit_minor,fee_rule,hold_rule,max_holding_duration,schedule,cutoff,effective_at,approval_ref)
  VALUES(t,1,'MXN','SANDBOX',100,100000,200000,'{}','{}','1 day','{}','12:00',clock_timestamp(),'synthetic-only') ON CONFLICT DO NOTHING;
  INSERT INTO piyre.merchant_payment_profiles(tenant_id,currency,legal_entity_ref,provider,environment,provider_account_ref,verification_status,policy_version)
  VALUES(t,'MXN','fake-legal-'||gen_random_uuid()::text,'fake','sandbox','fake-account-'||gen_random_uuid()::text,'PENDING',1) RETURNING id INTO p;
  INSERT INTO piyre.balance_projection(tenant_id,profile_id,currency) VALUES(t,p,'MXN');
  FOREACH bucket_name IN ARRAY ARRAY['PENDING','AVAILABLE','HELD','PAYOUT_RESERVED','DEBT','PSP_CONTROL','PAYOUT_IN_TRANSIT_CONTROL'] LOOP
   INSERT INTO piyre.ledger_accounts(tenant_id,code,currency) VALUES(t,p::text||':'||bucket_name,'MXN') RETURNING id INTO account;
   INSERT INTO piyre.balance_accounts(tenant_id,profile_id,currency,bucket,ledger_account_id) VALUES(t,p,'MXN',bucket_name,account);
  END LOOP;
 ELSE
  PERFORM 1 FROM piyre.balance_projection x WHERE x.tenant_id=t AND x.profile_id=p AND x.currency='MXN' FOR UPDATE;
  PERFORM 1 FROM piyre.merchant_payment_profiles x WHERE x.tenant_id=t AND x.id=p AND x.currency='MXN' AND x.provider='fake' AND x.environment='sandbox' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'profile unavailable'; END IF;
 END IF;
 IF operation='ACCOUNT' THEN
  UPDATE piyre.merchant_payment_profiles x SET verification_status='PENDING',payouts_enabled=false,capabilities='{}' WHERE x.tenant_id=t AND x.id=p;
  UPDATE piyre.merchant_onboarding x SET psp_state='SANDBOX_PENDING' WHERE x.tenant_id=t;
 ELSE
  IF NOT EXISTS(SELECT 1 FROM piyre.merchant_payment_profiles x WHERE x.tenant_id=t AND x.id=p AND x.verification_status='VERIFIED' AND x.capabilities->>'payouts'='true' AND x.checked_at>clock_timestamp()-interval '7 days') THEN RAISE EXCEPTION 'account not verified'; END IF;
 END IF;
 INSERT INTO piyre.financial_onboarding_cases(tenant_id,profile_id,id,version,actor_id,kind,state,expires_at)
 VALUES(t,p,k,cv+1,a,operation,CASE WHEN operation='ACCOUNT' THEN 'PENDING' ELSE 'PREPARED' END,clock_timestamp()+interval '30 minutes');
 INSERT INTO piyre.audit_events(tenant_id,actor_id,action,target_ref,correlation_id) VALUES(t,a,'finance.onboarding_started',k::text,k);
 RETURN QUERY SELECT k,p,cv+1,CASE WHEN operation='ACCOUNT' THEN 'PENDING'::text ELSE 'PREPARED'::text END;
END $$;
CREATE OR REPLACE FUNCTION piyre_authz.record_financial_stepup(ref text,digest text,t uuid,p uuid,r uuid,v bigint,kind text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a uuid; result uuid;
BEGIN
 IF NOT pg_has_role(session_user,'piyre_session_service','MEMBER') OR kind NOT IN ('REQUEST','APPROVE','MANDATE','DESTINATION') THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 SELECT u.id INTO a FROM piyre.auth_sessions s JOIN piyre.users u ON u.id=s.user_id WHERE s.session_ref=ref AND s.access_digest=digest AND s.assurance='aal2' AND NOT s.rotating AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND u.status='ACTIVE' FOR UPDATE OF u;
 IF a IS NULL OR NOT piyre_authz.finance_eligible(a,t,CASE WHEN kind='APPROVE' THEN ARRAY['FINANCE_APPROVER'] ELSE ARRAY['OWNER','FINANCE_PAYOUT_REQUEST'] END) THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 IF kind='DESTINATION' THEN
  IF NOT piyre_authz.finance_eligible(a,t,ARRAY['OWNER']) OR NOT EXISTS(SELECT 1 FROM piyre.financial_onboarding_cases x WHERE x.tenant_id=t AND x.profile_id=p AND x.id=r AND x.version=v AND x.actor_id=a AND x.kind='DESTINATION' AND x.state='PREPARED' AND x.expires_at>clock_timestamp()) THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 ELSIF kind='MANDATE' THEN
  IF NOT EXISTS(SELECT 1 FROM piyre.payout_mandates m WHERE m.tenant_id=t AND m.profile_id=p AND m.currency='MXN' AND m.id=r AND m.version=v AND m.actor_id=a AND m.status='ACTIVE') THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 ELSE
  IF NOT EXISTS(SELECT 1 FROM piyre.payout_requests q WHERE q.tenant_id=t AND q.profile_id=p AND q.currency='MXN' AND q.id=r AND q.version=v AND q.mode='MANUAL' AND ((kind='REQUEST' AND q.requested_by=a AND q.status='REQUESTED') OR (kind='APPROVE' AND q.requested_by<>a AND q.status='REVIEW_REQUIRED'))) THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 END IF;
 INSERT INTO piyre.financial_stepups(user_id,session_ref,access_digest,tenant_id,profile_id,resource_id,resource_version,purpose) VALUES(a,ref,digest,t,p,r,v,kind) RETURNING id INTO result;
 RETURN result;
END $$;
CREATE FUNCTION piyre_authz.authorize_destination_onboarding(t uuid,p uuid,k uuid,v bigint) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a uuid:=piyre_authz.onboarding_actor(); x piyre.financial_onboarding_cases%ROWTYPE; dv bigint;
BEGIN
 PERFORM piyre_authz.branch_owner(t);
 IF NOT piyre_authz.finance_eligible(a,t,ARRAY['OWNER']) THEN RAISE EXCEPTION 'denied'; END IF;
 PERFORM 1 FROM piyre.balance_projection b WHERE b.tenant_id=t AND b.profile_id=p AND b.currency='MXN' FOR UPDATE;
 PERFORM 1 FROM piyre.merchant_payment_profiles m WHERE m.tenant_id=t AND m.id=p AND m.verification_status='VERIFIED' AND m.capabilities->>'payouts'='true' AND m.checked_at>clock_timestamp()-interval '7 days' FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'account unavailable'; END IF;
 SELECT * INTO STRICT x FROM piyre.financial_onboarding_cases c WHERE c.tenant_id=t AND c.profile_id=p AND c.id=k AND c.version=v AND c.actor_id=a AND c.kind='DESTINATION' FOR UPDATE;
 IF x.state IN ('PENDING','DONE') THEN RETURN x.destination_version; END IF;
 IF x.state<>'PREPARED' OR x.expires_at<=clock_timestamp() THEN RAISE EXCEPTION 'expired'; END IF;
 PERFORM piyre_authz.consume_financial_stepup(t,p,k,v,'DESTINATION');
 SELECT coalesce(max(d.version),0)+1 INTO dv FROM piyre.payout_destinations d WHERE d.tenant_id=t AND d.profile_id=p AND d.currency='MXN' AND d.id=p;
 UPDATE piyre.payout_destinations d SET status='DISABLED' WHERE d.tenant_id=t AND d.profile_id=p AND d.currency='MXN' AND d.status IN ('ACTIVE','PENDING');
 UPDATE piyre.payout_mandates m SET status='REVOKED',revoked_at=clock_timestamp() WHERE m.tenant_id=t AND m.profile_id=p AND m.status='ACTIVE';
 UPDATE piyre.financial_stepups f SET revoked_at=clock_timestamp() WHERE f.tenant_id=t AND f.profile_id=p AND f.purpose<>'DESTINATION' AND f.revoked_at IS NULL;
 INSERT INTO piyre.payout_destinations(tenant_id,profile_id,currency,id,version,provider_destination_ref,bank_label,last4,ownership_status,status)
 VALUES(t,p,'MXN',p,dv,'fake-destination-'||gen_random_uuid()::text,'Sandbox','0000','PENDING','PENDING');
 UPDATE piyre.financial_onboarding_cases c SET state='PENDING',destination_version=dv WHERE c.tenant_id=t AND c.id=k;
 RETURN dv;
END $$;
CREATE FUNCTION piyre_authz.complete_fake_onboarding(t uuid,k uuid,event_key uuid,result text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE x piyre.financial_onboarding_cases%ROWTYPE; p uuid; current_state text;
BEGIN
 IF NOT pg_has_role(session_user,'piyre_fake_psp_service','MEMBER') OR event_key IS NULL OR result IS NULL OR result NOT IN ('VERIFIED','RESTRICTED','REJECTED','WRONG_OWNER','WRONG_CURRENCY') THEN RAISE EXCEPTION 'denied'; END IF;
 SELECT c.profile_id INTO STRICT p FROM piyre.financial_onboarding_cases c WHERE c.tenant_id=t AND c.id=k;
 SELECT status INTO STRICT current_state FROM piyre.tenants WHERE id=t FOR SHARE;
 PERFORM 1 FROM piyre.balance_projection b WHERE b.tenant_id=t AND b.profile_id=p AND b.currency='MXN' FOR UPDATE;
 PERFORM 1 FROM piyre.merchant_payment_profiles m WHERE m.tenant_id=t AND m.id=p AND m.provider='fake' AND m.environment='sandbox' FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'denied'; END IF;
 SELECT * INTO STRICT x FROM piyre.financial_onboarding_cases c WHERE c.tenant_id=t AND c.id=k FOR UPDATE;
 IF x.state='DONE' THEN
  IF x.provider_event=event_key AND x.outcome=result THEN RETURN result; END IF;
  RAISE EXCEPTION 'event conflict';
 END IF;
 IF x.state<>'PENDING' OR x.expires_at<=clock_timestamp() OR current_state<>'ACTIVE' THEN RAISE EXCEPTION 'case unavailable'; END IF;
 IF x.kind='ACCOUNT' THEN
  IF result NOT IN ('VERIFIED','RESTRICTED','REJECTED') THEN RAISE EXCEPTION 'invalid result'; END IF;
  UPDATE piyre.merchant_payment_profiles m SET verification_status=result,checked_at=clock_timestamp(),payouts_enabled=(result='VERIFIED'),
   capabilities=jsonb_build_object('collections',result='VERIFIED','payouts',result='VERIFIED','simulated',true)
   WHERE m.tenant_id=t AND m.id=p;
  UPDATE piyre.merchant_onboarding m SET psp_state='SANDBOX_'||result WHERE m.tenant_id=t;
 ELSE
  IF result NOT IN ('VERIFIED','WRONG_OWNER','WRONG_CURRENCY','REJECTED') THEN RAISE EXCEPTION 'invalid result'; END IF;
  UPDATE piyre.payout_destinations d SET ownership_status=CASE WHEN result='VERIFIED' THEN 'VERIFIED' ELSE 'REJECTED' END,
   status=CASE WHEN result='VERIFIED' THEN 'ACTIVE' ELSE 'REJECTED' END,
   verified_at=CASE WHEN result='VERIFIED' THEN clock_timestamp() ELSE NULL END,
   activation_at=CASE WHEN result='VERIFIED' THEN clock_timestamp()+interval '24 hours' ELSE NULL END
   WHERE d.tenant_id=t AND d.profile_id=p AND d.id=p AND d.version=x.destination_version AND d.status='PENDING';
  IF NOT FOUND THEN RAISE EXCEPTION 'destination unavailable'; END IF;
 END IF;
 UPDATE piyre.financial_onboarding_cases c SET state='DONE',outcome=result,provider_event=event_key WHERE c.tenant_id=t AND c.id=k;
 INSERT INTO piyre.audit_events(tenant_id,actor_id,action,target_ref,correlation_id) VALUES(t,NULL,'finance.fake_provider_result',k::text,event_key);
 RETURN result;
END $$;
-- Read limited state and obligations even on commercial suspension; no private provider or legal references.
CREATE FUNCTION piyre_authz.financial_onboarding_status(t uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a uuid:=piyre_authz.onboarding_actor();
BEGIN
 IF NOT EXISTS(SELECT 1 FROM piyre.memberships m WHERE m.tenant_id=t AND m.user_id=a AND m.role IN ('OWNER','FINANCE_VIEW','FINANCE_PAYOUT_REQUEST','FINANCE_APPROVER') AND m.status='ACTIVE') THEN RAISE EXCEPTION 'denied'; END IF;
 RETURN (SELECT jsonb_build_object('profile',m.id,'verification',m.verification_status,'sandbox',true,'collectionLive',false,'payoutLive',false,
 'simulatedCapabilities',m.capabilities,'version',x.version::text,'case',x.id,'state',x.state,'outcome',x.outcome,
 'pending',b.pending_minor::text,'available',b.available_minor::text,'held',b.held_minor::text,'reserved',b.payout_reserved_minor::text,'debt',b.debt_minor::text,
 'destinations',coalesce((SELECT jsonb_agg(jsonb_build_object('id',d.id,'version',d.version::text,'bank',d.bank_label,'last4',d.last4,'status',d.status,'ownership',d.ownership_status,'activationAt',d.activation_at) ORDER BY d.version DESC) FROM piyre.payout_destinations d WHERE d.tenant_id=t AND d.profile_id=m.id),'[]'))
 FROM piyre.financial_onboarding_cases x JOIN piyre.merchant_payment_profiles m ON (m.tenant_id,m.id,m.currency)=(x.tenant_id,x.profile_id,x.currency)
 JOIN piyre.balance_projection b ON (b.tenant_id,b.profile_id,b.currency)=(m.tenant_id,m.id,m.currency)
 WHERE x.tenant_id=t ORDER BY x.version DESC LIMIT 1);
END $$;
REVOKE ALL ON FUNCTION piyre_authz.begin_financial_onboarding(uuid,uuid,bigint,text),piyre_authz.authorize_destination_onboarding(uuid,uuid,uuid,bigint),piyre_authz.complete_fake_onboarding(uuid,uuid,uuid,text),piyre_authz.financial_onboarding_status(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION piyre_authz.begin_financial_onboarding(uuid,uuid,bigint,text),piyre_authz.authorize_destination_onboarding(uuid,uuid,uuid,bigint),piyre_authz.financial_onboarding_status(uuid) TO piyre_request_broker;
GRANT EXECUTE ON FUNCTION piyre_authz.complete_fake_onboarding(uuid,uuid,uuid,text) TO piyre_fake_psp_service;
CREATE OR REPLACE FUNCTION piyre_authz.finance_destination(t uuid,p uuid,d uuid,v bigint,pol bigint) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 PERFORM 1 FROM piyre.merchant_payment_profiles WHERE tenant_id=t AND id=p AND currency='MXN' AND provider='fake' AND environment='sandbox' AND payouts_enabled AND verification_status='VERIFIED' AND policy_version=pol FOR UPDATE;
 IF NOT FOUND THEN RETURN false; END IF;
 IF EXISTS(SELECT 1 FROM piyre.financial_onboarding_cases x WHERE x.tenant_id=t AND x.profile_id=p) THEN
 PERFORM 1 FROM piyre.tenants z WHERE z.id=t AND z.status='ACTIVE' FOR SHARE NOWAIT;
 IF NOT FOUND THEN RETURN false; END IF;
 IF NOT EXISTS(
 SELECT 1 FROM piyre.merchant_payment_profiles m JOIN piyre.merchant_onboarding o ON o.tenant_id=m.tenant_id JOIN piyre.tenants z ON z.id=m.tenant_id
 WHERE m.tenant_id=t AND m.id=p AND m.capabilities->>'payouts'='true' AND m.checked_at>clock_timestamp()-interval '7 days' AND o.status='APPROVED' AND z.status='ACTIVE') THEN RETURN false; END IF;
 END IF;
 PERFORM 1 FROM piyre.payout_destinations WHERE tenant_id=t AND profile_id=p AND currency='MXN' AND id=d AND version=v AND status='ACTIVE' AND ownership_status='VERIFIED' AND activation_at<=clock_timestamp() AND verified_at<=clock_timestamp()-interval '24 hours' FOR UPDATE;
 RETURN FOUND AND NOT EXISTS(SELECT 1 FROM piyre.payout_destinations WHERE tenant_id=t AND profile_id=p AND currency='MXN' AND id=d AND version>v);
END $$;
CREATE OR REPLACE FUNCTION piyre_commands.reserve_payout(t uuid,p uuid,r uuid,expected bigint,body_hash text)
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
 IF EXISTS(SELECT 1 FROM piyre.financial_onboarding_cases x WHERE x.tenant_id=t AND x.profile_id=p) AND NOT piyre_authz.finance_destination(t,p,q.destination_id,q.destination_version,q.policy_version) THEN RAISE EXCEPTION 'onboarding unavailable' USING ERRCODE='23514'; END IF;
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
