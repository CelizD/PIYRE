-- Financial authority is separate from ordinary AAL2. Only the isolated session service
-- records a verified TOTP operation; broker can consume it but cannot issue it.
CREATE TABLE piyre.financial_stepups (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 user_id uuid NOT NULL REFERENCES piyre.users(id),
 session_ref text NOT NULL REFERENCES piyre.auth_sessions(session_ref),
 access_digest text NOT NULL CHECK(access_digest ~ '^[a-f0-9]{64}$'),
 tenant_id uuid NOT NULL REFERENCES piyre.tenants(id), profile_id uuid NOT NULL, currency text NOT NULL DEFAULT 'MXN' CHECK(currency='MXN'),
 resource_id uuid NOT NULL, resource_version bigint NOT NULL CHECK(resource_version>0),
 purpose text NOT NULL CHECK(purpose IN ('REQUEST','APPROVE','MANDATE')),
 issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 consumed_at timestamptz, revoked_at timestamptz,
 FOREIGN KEY(tenant_id,profile_id,currency) REFERENCES piyre.merchant_payment_profiles(tenant_id,id,currency),
 UNIQUE(session_ref,access_digest)
);
CREATE TABLE piyre.financial_decisions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, profile_id uuid NOT NULL,
 currency text NOT NULL DEFAULT 'MXN' CHECK(currency='MXN'), resource_id uuid NOT NULL, resource_version bigint NOT NULL,
 actor_id uuid NOT NULL REFERENCES piyre.users(id), stepup_id uuid NOT NULL UNIQUE REFERENCES piyre.financial_stepups(id),
 purpose text NOT NULL CHECK(purpose IN ('REQUEST','APPROVE','MANDATE')), decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY(tenant_id,profile_id,currency) REFERENCES piyre.merchant_payment_profiles(tenant_id,id,currency),
 UNIQUE(tenant_id,profile_id,resource_id,resource_version,purpose)
);
ALTER TABLE piyre.financial_stepups ENABLE ROW LEVEL SECURITY;
ALTER TABLE piyre.financial_decisions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON piyre.financial_stepups,piyre.financial_decisions FROM PUBLIC,piyre_actor,piyre_request_broker,piyre_session_service;
CREATE TRIGGER financial_decision_immutable BEFORE UPDATE OR DELETE ON piyre.financial_decisions FOR EACH ROW EXECUTE FUNCTION piyre.reject_history_change();
CREATE FUNCTION piyre_authz.finance_eligible(actor uuid,t uuid,roles text[]) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT EXISTS(SELECT 1 FROM piyre.users u JOIN piyre.memberships m ON m.user_id=u.id JOIN piyre.tenants te ON te.id=m.tenant_id
 WHERE u.id=actor AND u.status='ACTIVE' AND m.tenant_id=t AND m.status='ACTIVE' AND m.role=ANY(roles) AND te.status='ACTIVE')
 AND NOT EXISTS(SELECT 1 FROM piyre.auth_security_events e WHERE e.user_id=actor AND e.kind='RECOVERY_REVOKED' AND e.created_at>statement_timestamp()-interval '24 hours')
$$;
CREATE FUNCTION piyre_authz.finance_destination(t uuid,p uuid,d uuid,v bigint,pol bigint) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 PERFORM 1 FROM piyre.merchant_payment_profiles WHERE tenant_id=t AND id=p AND currency='MXN' AND provider='fake' AND environment='sandbox' AND payouts_enabled AND verification_status='VERIFIED' AND policy_version=pol FOR UPDATE;
 IF NOT FOUND THEN RETURN false; END IF;
 PERFORM 1 FROM piyre.payout_destinations WHERE tenant_id=t AND profile_id=p AND currency='MXN' AND id=d AND version=v AND status='ACTIVE' AND ownership_status='VERIFIED' AND activation_at<=clock_timestamp() AND verified_at<=clock_timestamp()-interval '24 hours' FOR UPDATE;
 RETURN FOUND AND NOT EXISTS(SELECT 1 FROM piyre.payout_destinations WHERE tenant_id=t AND profile_id=p AND currency='MXN' AND id=d AND version>v);
END $$;
-- Stamp only after successful server-side TOTP verification and rotation (not ordinary login/refresh).
CREATE FUNCTION piyre_authz.record_financial_stepup(ref text,digest text,t uuid,p uuid,r uuid,v bigint,kind text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a uuid; result uuid;
BEGIN
 IF NOT pg_has_role(session_user,'piyre_session_service','MEMBER') OR kind NOT IN ('REQUEST','APPROVE','MANDATE') THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 SELECT u.id INTO a FROM piyre.auth_sessions s JOIN piyre.users u ON u.id=s.user_id WHERE s.session_ref=ref AND s.access_digest=digest AND s.assurance='aal2' AND NOT s.rotating AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND u.status='ACTIVE' FOR UPDATE OF u;
 IF a IS NULL OR NOT piyre_authz.finance_eligible(a,t,CASE WHEN kind='APPROVE' THEN ARRAY['FINANCE_APPROVER'] ELSE ARRAY['OWNER','FINANCE_PAYOUT_REQUEST'] END) THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 IF kind='MANDATE' THEN
  IF NOT EXISTS(SELECT 1 FROM piyre.payout_mandates m WHERE m.tenant_id=t AND m.profile_id=p AND m.currency='MXN' AND m.id=r AND m.version=v AND m.actor_id=a AND m.status='ACTIVE') THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 ELSE
  IF NOT EXISTS(SELECT 1 FROM piyre.payout_requests q WHERE q.tenant_id=t AND q.profile_id=p AND q.currency='MXN' AND q.id=r AND q.version=v AND q.mode='MANUAL' AND ((kind='REQUEST' AND q.requested_by=a AND q.status='REQUESTED') OR (kind='APPROVE' AND q.requested_by<>a AND q.status='REVIEW_REQUIRED'))) THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 END IF;
 INSERT INTO piyre.financial_stepups(user_id,session_ref,access_digest,tenant_id,profile_id,resource_id,resource_version,purpose) VALUES(a,ref,digest,t,p,r,v,kind) RETURNING id INTO result;
 RETURN result;
END $$;
CREATE FUNCTION piyre_authz.consume_financial_stepup(t uuid,p uuid,r uuid,v bigint,kind text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a uuid:=piyre_authz.actor_id(); proof uuid;
BEGIN
 IF NOT pg_has_role(session_user,'piyre_request_broker','MEMBER') OR a IS NULL OR NOT piyre_authz.finance_eligible(a,t,CASE WHEN kind='APPROVE' THEN ARRAY['FINANCE_APPROVER'] ELSE ARRAY['OWNER','FINANCE_PAYOUT_REQUEST'] END) THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 UPDATE piyre.financial_stepups f SET consumed_at=clock_timestamp()
 FROM piyre_authz.request_context c,piyre.auth_sessions s
 WHERE c.backend=pg_backend_pid() AND c.transaction_id=txid_current() AND c.user_id=a AND s.session_ref=c.session_ref AND s.user_id=a AND s.assurance='aal2' AND NOT s.rotating AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
 AND f.user_id=a AND f.session_ref=s.session_ref AND f.access_digest=s.access_digest AND f.tenant_id=t AND f.profile_id=p AND f.resource_id=r AND f.resource_version=v AND f.purpose=kind AND f.consumed_at IS NULL AND f.revoked_at IS NULL AND f.issued_at>clock_timestamp()-interval '5 minutes'
 RETURNING f.id INTO proof;
 IF proof IS NULL THEN RAISE EXCEPTION 'step-up required' USING ERRCODE='42501'; END IF;
 INSERT INTO piyre.financial_decisions(tenant_id,profile_id,resource_id,resource_version,actor_id,stepup_id,purpose) VALUES(t,p,r,v,a,proof,kind);
 INSERT INTO piyre.audit_events(tenant_id,actor_id,action,target_ref,correlation_id) VALUES(t,a,'finance.'||lower(kind),r::text,r);
 RETURN proof;
END $$;
CREATE FUNCTION piyre_authz.request_financial_payout(t uuid,p uuid,r uuid,v bigint,body_hash text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE q piyre.payout_requests%ROWTYPE;
BEGIN
 PERFORM 1 FROM piyre.balance_projection WHERE tenant_id=t AND profile_id=p AND currency='MXN' FOR UPDATE;
 SELECT * INTO STRICT q FROM piyre.payout_requests WHERE tenant_id=t AND profile_id=p AND currency='MXN' AND id=r FOR UPDATE;
 IF q.requested_by IS DISTINCT FROM piyre_authz.actor_id() OR q.status<>'REQUESTED' OR q.mode<>'MANUAL' OR q.version<>v OR q.request_hash<>body_hash OR NOT piyre_authz.finance_destination(t,p,q.destination_id,q.destination_version,q.policy_version) THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 PERFORM piyre_authz.consume_financial_stepup(t,p,r,v,'REQUEST');
 PERFORM piyre_commands.reserve_payout(t,p,r,v,body_hash);
 -- Evaluate deferred ledger checks inside this restricted definer boundary.
 SET CONSTRAINTS ALL IMMEDIATE;
 RETURN r;
END $$;
CREATE FUNCTION piyre_authz.approve_financial_payout(t uuid,p uuid,r uuid,v bigint) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE q piyre.payout_requests%ROWTYPE; a uuid:=piyre_authz.actor_id();
BEGIN
 PERFORM 1 FROM piyre.balance_projection WHERE tenant_id=t AND profile_id=p AND currency='MXN' FOR UPDATE;
 SELECT * INTO STRICT q FROM piyre.payout_requests WHERE tenant_id=t AND profile_id=p AND currency='MXN' AND id=r FOR UPDATE;
 IF a IS NULL OR q.requested_by=a OR q.status<>'REVIEW_REQUIRED' OR q.version<>v OR q.mode<>'MANUAL' OR NOT piyre_authz.finance_eligible(q.requested_by,t,ARRAY['OWNER','FINANCE_PAYOUT_REQUEST']) OR NOT piyre_authz.finance_destination(t,p,q.destination_id,q.destination_version,q.policy_version)
 OR NOT EXISTS(SELECT 1 FROM piyre.financial_decisions d JOIN piyre.financial_stepups f ON f.id=d.stepup_id JOIN piyre.auth_sessions s ON s.session_ref=f.session_ref WHERE d.tenant_id=t AND d.profile_id=p AND d.resource_id=r AND d.resource_version=v-1 AND d.purpose='REQUEST' AND d.actor_id=q.requested_by AND f.revoked_at IS NULL AND s.revoked_at IS NULL AND NOT s.rotating AND s.expires_at>clock_timestamp() AND d.decided_at>clock_timestamp()-interval '15 minutes' FOR UPDATE OF s)
 THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 PERFORM piyre_authz.consume_financial_stepup(t,p,r,v,'APPROVE');
 UPDATE piyre.payout_requests SET status='RESERVED',version=version+1 WHERE tenant_id=t AND profile_id=p AND currency='MXN' AND id=r;
 PERFORM piyre_commands.finance_emit(t,a,r,r::text||':approve','payout.approved');
 RETURN r;
END $$;
CREATE FUNCTION piyre_authz.revoke_financial_stepups(t uuid,p uuid,r uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a uuid:=piyre_authz.actor_id();
BEGIN
 IF a IS NULL OR NOT pg_has_role(session_user,'piyre_request_broker','MEMBER') THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 UPDATE piyre.financial_stepups SET revoked_at=clock_timestamp() WHERE user_id=a AND tenant_id=t AND profile_id=p AND resource_id=r AND revoked_at IS NULL;
 IF FOUND THEN INSERT INTO piyre.audit_events(tenant_id,actor_id,action,target_ref,correlation_id) VALUES(t,a,'finance.revoked',r::text,r); END IF;
END $$;
-- Scheduled execution stays disabled; this is the authorization gate for F09 worker.
CREATE FUNCTION piyre_authz.authorize_financial_mandate(t uuid,p uuid,r uuid,v bigint) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE m piyre.payout_mandates%ROWTYPE;
BEGIN
 SELECT * INTO STRICT m FROM piyre.payout_mandates WHERE tenant_id=t AND profile_id=p AND currency='MXN' AND id=r AND version=v FOR UPDATE;
 IF m.actor_id IS DISTINCT FROM piyre_authz.actor_id() OR m.status<>'ACTIVE' OR m.valid_until<=clock_timestamp() OR NOT piyre_authz.finance_destination(t,p,m.destination_id,m.destination_version,m.policy_version) THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 PERFORM piyre_authz.consume_financial_stepup(t,p,r,v,'MANDATE');
 RETURN r;
END $$;
CREATE FUNCTION piyre_authz.financial_mandate_valid(t uuid,p uuid,r uuid,v bigint,cents bigint) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE m piyre.payout_mandates%ROWTYPE;
BEGIN
 SELECT * INTO m FROM piyre.payout_mandates WHERE tenant_id=t AND profile_id=p AND currency='MXN' AND id=r AND version=v FOR UPDATE;
 RETURN FOUND AND cents>0 AND cents<=m.amount_cap_minor AND m.status='ACTIVE' AND m.revoked_at IS NULL AND m.valid_until>clock_timestamp()
 AND NOT EXISTS(SELECT 1 FROM piyre.payout_mandates n WHERE n.tenant_id=t AND n.profile_id=p AND n.currency='MXN' AND n.id=r AND n.version>v)
 AND piyre_authz.finance_eligible(m.actor_id,t,ARRAY['OWNER','FINANCE_PAYOUT_REQUEST'])
 AND piyre_authz.finance_destination(t,p,m.destination_id,m.destination_version,m.policy_version)
 AND EXISTS(SELECT 1 FROM piyre.financial_decisions d JOIN piyre.financial_stepups f ON f.id=d.stepup_id WHERE d.tenant_id=t AND d.profile_id=p AND d.resource_id=r AND d.resource_version=v AND d.purpose='MANDATE' AND d.actor_id=m.actor_id AND f.revoked_at IS NULL);
END $$;
REVOKE ALL ON FUNCTION piyre_authz.finance_eligible(uuid,uuid,text[]),piyre_authz.finance_destination(uuid,uuid,uuid,bigint,bigint),piyre_authz.record_financial_stepup(text,text,uuid,uuid,uuid,bigint,text),piyre_authz.consume_financial_stepup(uuid,uuid,uuid,bigint,text),piyre_authz.request_financial_payout(uuid,uuid,uuid,bigint,text),piyre_authz.approve_financial_payout(uuid,uuid,uuid,bigint),piyre_authz.revoke_financial_stepups(uuid,uuid,uuid),piyre_authz.authorize_financial_mandate(uuid,uuid,uuid,bigint),piyre_authz.financial_mandate_valid(uuid,uuid,uuid,bigint,bigint) FROM PUBLIC;
GRANT USAGE ON SCHEMA piyre_authz TO piyre_session_service;
GRANT EXECUTE ON FUNCTION piyre_authz.record_financial_stepup(text,text,uuid,uuid,uuid,bigint,text) TO piyre_session_service;
GRANT EXECUTE ON FUNCTION piyre_authz.request_financial_payout(uuid,uuid,uuid,bigint,text),piyre_authz.approve_financial_payout(uuid,uuid,uuid,bigint),piyre_authz.revoke_financial_stepups(uuid,uuid,uuid),piyre_authz.authorize_financial_mandate(uuid,uuid,uuid,bigint) TO piyre_request_broker;
-- A mandate's scope cannot be mutated after step-up; changing terms requires new version.
CREATE FUNCTION piyre.guard_mandate_terms() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF (NEW.tenant_id,NEW.profile_id,NEW.currency,NEW.id,NEW.version,NEW.destination_id,NEW.destination_version,NEW.policy_version,NEW.actor_id,NEW.authorized_at,NEW.authorization_ref,NEW.amount_cap_minor,NEW.schedule,NEW.valid_until)
 IS DISTINCT FROM (OLD.tenant_id,OLD.profile_id,OLD.currency,OLD.id,OLD.version,OLD.destination_id,OLD.destination_version,OLD.policy_version,OLD.actor_id,OLD.authorized_at,OLD.authorization_ref,OLD.amount_cap_minor,OLD.schedule,OLD.valid_until)
 OR (OLD.status<>'ACTIVE' AND NEW IS DISTINCT FROM OLD) THEN RAISE EXCEPTION 'immutable mandate terms' USING ERRCODE='55000'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER mandate_terms BEFORE UPDATE ON piyre.payout_mandates FOR EACH ROW EXECUTE FUNCTION piyre.guard_mandate_terms();
CREATE TRIGGER mandate_history BEFORE DELETE ON piyre.payout_mandates FOR EACH ROW EXECUTE FUNCTION piyre.reject_history_change();
REVOKE ALL ON FUNCTION piyre.guard_mandate_terms() FROM PUBLIC;
