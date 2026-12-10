-- Sandbox only. No PSP calls, seeded funds, or runtime mutation grants.
CREATE TABLE piyre.payout_policies (
 tenant_id uuid NOT NULL REFERENCES piyre.tenants(id), version bigint NOT NULL CHECK(version>0),
 currency text NOT NULL CHECK(currency='MXN'), scope text NOT NULL CHECK(scope='SANDBOX'),
 minimum_minor bigint NOT NULL CHECK(minimum_minor>0), maximum_minor bigint NOT NULL,
 daily_limit_minor bigint NOT NULL, fee_rule jsonb NOT NULL, hold_rule jsonb NOT NULL,
 max_holding_duration interval NOT NULL CHECK(max_holding_duration>interval '0'),
 schedule jsonb NOT NULL, cutoff time NOT NULL, effective_at timestamptz NOT NULL,
 approval_ref text NOT NULL, PRIMARY KEY(tenant_id,currency,version),
 CHECK(minimum_minor<=maximum_minor AND maximum_minor<=daily_limit_minor)
);
CREATE TABLE piyre.merchant_payment_profiles (
 tenant_id uuid NOT NULL REFERENCES piyre.tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(),
 currency text NOT NULL CHECK(currency='MXN'), legal_entity_ref text NOT NULL,
 provider text NOT NULL, environment text NOT NULL CHECK(environment='sandbox'), provider_account_ref text NOT NULL,
 capabilities jsonb NOT NULL DEFAULT '{}', verification_status text NOT NULL CHECK(verification_status IN ('PENDING','VERIFIED','RESTRICTED','REJECTED')),
 payouts_enabled boolean NOT NULL DEFAULT false, checked_at timestamptz, policy_version bigint NOT NULL,
 PRIMARY KEY(tenant_id,id,currency), UNIQUE(provider,environment,provider_account_ref),
 UNIQUE(tenant_id,id,currency,provider,environment,provider_account_ref),
 FOREIGN KEY(tenant_id,currency,policy_version) REFERENCES piyre.payout_policies(tenant_id,currency,version)
);
CREATE TABLE piyre.payout_destinations (
 tenant_id uuid NOT NULL, profile_id uuid NOT NULL, currency text NOT NULL,
 id uuid NOT NULL DEFAULT gen_random_uuid(), version bigint NOT NULL CHECK(version>0),
 provider_destination_ref text NOT NULL, fingerprint text, bank_label text NOT NULL, last4 text NOT NULL CHECK(last4 ~ '^[0-9]{4}$'),
 ownership_status text NOT NULL CHECK(ownership_status IN ('PENDING','VERIFIED','REJECTED')),
 status text NOT NULL CHECK(status IN ('PENDING','ACTIVE','DISABLED','REJECTED')),
 verified_at timestamptz, activation_at timestamptz,
 PRIMARY KEY(tenant_id,profile_id,currency,id,version),
 FOREIGN KEY(tenant_id,profile_id,currency) REFERENCES piyre.merchant_payment_profiles(tenant_id,id,currency),
 CHECK(status<>'ACTIVE' OR (ownership_status='VERIFIED' AND verified_at IS NOT NULL AND activation_at IS NOT NULL AND activation_at>=verified_at))
);
CREATE TABLE piyre.balance_accounts (
 tenant_id uuid NOT NULL, profile_id uuid NOT NULL, currency text NOT NULL,
 id uuid NOT NULL DEFAULT gen_random_uuid(), bucket text NOT NULL CHECK(bucket IN ('PENDING','AVAILABLE','HELD','PAYOUT_RESERVED','DEBT','PSP_CONTROL','PAYOUT_IN_TRANSIT_CONTROL')),
 ledger_account_id uuid NOT NULL,
 PRIMARY KEY(tenant_id,profile_id,currency,id), UNIQUE(tenant_id,profile_id,currency,bucket), UNIQUE(tenant_id,ledger_account_id,currency),
 FOREIGN KEY(tenant_id,profile_id,currency) REFERENCES piyre.merchant_payment_profiles(tenant_id,id,currency),
 FOREIGN KEY(tenant_id,ledger_account_id,currency) REFERENCES piyre.ledger_accounts(tenant_id,id,currency)
);
CREATE TABLE piyre.balance_projection (
 tenant_id uuid NOT NULL, profile_id uuid NOT NULL, currency text NOT NULL,
 version bigint NOT NULL DEFAULT 1 CHECK(version>0),
 pending_minor bigint NOT NULL DEFAULT 0 CHECK(pending_minor>=0),
 available_minor bigint NOT NULL DEFAULT 0 CHECK(available_minor>=0),
 held_minor bigint NOT NULL DEFAULT 0 CHECK(held_minor>=0),
 payout_reserved_minor bigint NOT NULL DEFAULT 0 CHECK(payout_reserved_minor>=0),
 debt_minor bigint NOT NULL DEFAULT 0 CHECK(debt_minor>=0),
 ledger_cursor uuid, updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,profile_id,currency),
 FOREIGN KEY(tenant_id,profile_id,currency) REFERENCES piyre.merchant_payment_profiles(tenant_id,id,currency),
 FOREIGN KEY(tenant_id,ledger_cursor,currency) REFERENCES piyre.journal_entries(tenant_id,id,currency)
);
CREATE TABLE piyre.provider_balance_snapshots (
 tenant_id uuid NOT NULL, profile_id uuid NOT NULL, currency text NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
 source_type text NOT NULL, pending_minor bigint NOT NULL, available_minor bigint NOT NULL,
 captured_at timestamptz NOT NULL, provider_cursor text NOT NULL, integrity_hash text NOT NULL CHECK(integrity_hash ~ '^[a-f0-9]{64}$'),
 PRIMARY KEY(tenant_id,profile_id,currency,id), UNIQUE(tenant_id,profile_id,currency,source_type,provider_cursor),
 FOREIGN KEY(tenant_id,profile_id,currency) REFERENCES piyre.merchant_payment_profiles(tenant_id,id,currency)
);
CREATE TABLE piyre.fund_lots (
 tenant_id uuid NOT NULL, profile_id uuid NOT NULL, currency text NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
 branch_id uuid NOT NULL, order_id uuid NOT NULL, capture_ref text NOT NULL,
 net_minor bigint NOT NULL CHECK(net_minor>0), remainder_minor bigint NOT NULL CHECK(remainder_minor>=0 AND remainder_minor<=net_minor),
 captured_at timestamptz NOT NULL, available_at timestamptz, mandatory_payout_by timestamptz NOT NULL CHECK(mandatory_payout_by>captured_at),
 policy_version bigint NOT NULL,
 PRIMARY KEY(tenant_id,profile_id,currency,id), UNIQUE(tenant_id,profile_id,currency,capture_ref),
 FOREIGN KEY(tenant_id,profile_id,currency) REFERENCES piyre.merchant_payment_profiles(tenant_id,id,currency),
 FOREIGN KEY(tenant_id,branch_id,order_id,currency) REFERENCES piyre.orders(tenant_id,branch_id,id,currency),
 FOREIGN KEY(tenant_id,currency,policy_version) REFERENCES piyre.payout_policies(tenant_id,currency,version),
 CHECK(available_at IS NULL OR available_at>=captured_at)
);
CREATE TABLE piyre.payout_mandates (
 tenant_id uuid NOT NULL, profile_id uuid NOT NULL, currency text NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
 version bigint NOT NULL CHECK(version>0), destination_id uuid NOT NULL, destination_version bigint NOT NULL,
 policy_version bigint NOT NULL, actor_id uuid NOT NULL REFERENCES piyre.users(id), authorized_at timestamptz NOT NULL,
 authorization_ref text NOT NULL, amount_cap_minor bigint NOT NULL CHECK(amount_cap_minor>0), schedule jsonb NOT NULL,
 valid_until timestamptz NOT NULL CHECK(valid_until>authorized_at), revoked_at timestamptz,
 status text NOT NULL CHECK(status IN ('ACTIVE','REVOKED','EXPIRED')),
 PRIMARY KEY(tenant_id,profile_id,currency,id,version),
 UNIQUE(tenant_id,profile_id,currency,id,version,destination_id,destination_version,policy_version),
 FOREIGN KEY(tenant_id,profile_id,currency,destination_id,destination_version) REFERENCES piyre.payout_destinations(tenant_id,profile_id,currency,id,version),
 FOREIGN KEY(tenant_id,currency,policy_version) REFERENCES piyre.payout_policies(tenant_id,currency,version),
 CHECK((status='REVOKED')=(revoked_at IS NOT NULL))
);
CREATE TABLE piyre.payout_requests (
 tenant_id uuid NOT NULL, profile_id uuid NOT NULL, currency text NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
 destination_id uuid NOT NULL, destination_version bigint NOT NULL, policy_version bigint NOT NULL,
 amount_minor bigint NOT NULL CHECK(amount_minor>0), fee_minor bigint NOT NULL CHECK(fee_minor>=0),
 debit_minor bigint NOT NULL CHECK(debit_minor::numeric=amount_minor::numeric+fee_minor::numeric),
 net_minor bigint NOT NULL CHECK(net_minor=amount_minor),
 mode text NOT NULL CHECK(mode IN ('MANUAL','SCHEDULED','MANDATORY')),
 status text NOT NULL CHECK(status IN ('REQUESTED','REVIEW_REQUIRED','RESERVED','SUBMITTING','SUBMITTED','IN_TRANSIT','PAID','REJECTED','CANCELED','FAILED_FINAL','UNKNOWN','RETURNED')),
 idempotency_key text NOT NULL, request_hash text NOT NULL CHECK(request_hash ~ '^[a-f0-9]{64}$'),
 requested_by uuid NOT NULL REFERENCES piyre.users(id), authorized_at timestamptz NOT NULL,
 mandate_id uuid, mandate_version bigint, schedule_window timestamptz,
 provider_ref text, version bigint NOT NULL DEFAULT 1 CHECK(version>0), due_at timestamptz NOT NULL,
 next_check_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,profile_id,currency,id), UNIQUE(tenant_id,requested_by,idempotency_key),
 UNIQUE(tenant_id,profile_id,currency,provider_ref),
 UNIQUE(tenant_id,profile_id,currency,mandate_id,mandate_version,schedule_window),
 FOREIGN KEY(tenant_id,profile_id,currency,destination_id,destination_version) REFERENCES piyre.payout_destinations(tenant_id,profile_id,currency,id,version),
 FOREIGN KEY(tenant_id,currency,policy_version) REFERENCES piyre.payout_policies(tenant_id,currency,version),
 FOREIGN KEY(tenant_id,profile_id,currency,mandate_id,mandate_version,destination_id,destination_version,policy_version) REFERENCES piyre.payout_mandates(tenant_id,profile_id,currency,id,version,destination_id,destination_version,policy_version),
 CHECK((mode='SCHEDULED' AND mandate_id IS NOT NULL AND mandate_version IS NOT NULL AND schedule_window IS NOT NULL)
 OR (mode<>'SCHEDULED' AND mandate_id IS NULL AND mandate_version IS NULL AND schedule_window IS NULL))
);
CREATE TABLE piyre.payout_attempts (
 tenant_id uuid NOT NULL, profile_id uuid NOT NULL, currency text NOT NULL, request_id uuid NOT NULL,
 attempt_no integer NOT NULL CHECK(attempt_no>0), provider_idempotency_key text NOT NULL, provider_ref text,
 request_hash text NOT NULL CHECK(request_hash ~ '^[a-f0-9]{64}$'),
 status text NOT NULL CHECK(status IN ('CREATED','SUBMITTED','IN_TRANSIT','PAID','UNKNOWN','FAILED_FINAL','RETURNED','CANCELED')),
 submitted_at timestamptz, checked_at timestamptz, response_code text,
 provider_debited_at timestamptz, provider_paid_at timestamptz, returned_at timestamptz,
 PRIMARY KEY(tenant_id,profile_id,currency,request_id,attempt_no),
 UNIQUE(tenant_id,profile_id,currency,provider_idempotency_key), UNIQUE(tenant_id,profile_id,currency,provider_ref),
 FOREIGN KEY(tenant_id,profile_id,currency,request_id) REFERENCES piyre.payout_requests(tenant_id,profile_id,currency,id)
);
CREATE TABLE piyre.payout_allocations (
 tenant_id uuid NOT NULL, profile_id uuid NOT NULL, currency text NOT NULL, request_id uuid NOT NULL, fund_lot_id uuid NOT NULL,
 amount_minor bigint NOT NULL CHECK(amount_minor>0),
 PRIMARY KEY(tenant_id,profile_id,currency,request_id,fund_lot_id),
 FOREIGN KEY(tenant_id,profile_id,currency,request_id) REFERENCES piyre.payout_requests(tenant_id,profile_id,currency,id),
 FOREIGN KEY(tenant_id,profile_id,currency,fund_lot_id) REFERENCES piyre.fund_lots(tenant_id,profile_id,currency,id)
);
CREATE TABLE piyre.payout_events (
 tenant_id uuid NOT NULL, profile_id uuid NOT NULL, currency text NOT NULL,
 provider text NOT NULL, environment text NOT NULL CHECK(environment='sandbox'), account_ref text NOT NULL,
 event_id text NOT NULL, payout_ref text NOT NULL, raw_digest text NOT NULL CHECK(raw_digest ~ '^[a-f0-9]{64}$'),
 received_at timestamptz NOT NULL DEFAULT now(), occurred_at timestamptz NOT NULL, version bigint NOT NULL CHECK(version>0), processed_at timestamptz,
 PRIMARY KEY(provider,environment,account_ref,event_id),
 FOREIGN KEY(tenant_id,profile_id,currency,provider,environment,account_ref) REFERENCES piyre.merchant_payment_profiles(tenant_id,id,currency,provider,environment,provider_account_ref)
);
CREATE TABLE piyre.payout_cases (
 tenant_id uuid NOT NULL, profile_id uuid NOT NULL, currency text NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
 request_id uuid, type text NOT NULL, severity text NOT NULL CHECK(severity IN ('LOW','MEDIUM','HIGH','CRITICAL')),
 owner_id uuid REFERENCES piyre.users(id), status text NOT NULL CHECK(status IN ('OPEN','REVIEW','RESOLVED')),
 resolution_ref text, PRIMARY KEY(tenant_id,profile_id,currency,id),
 FOREIGN KEY(tenant_id,profile_id,currency) REFERENCES piyre.merchant_payment_profiles(tenant_id,id,currency),
 FOREIGN KEY(tenant_id,profile_id,currency,request_id) REFERENCES piyre.payout_requests(tenant_id,profile_id,currency,id),
 CHECK(status<>'RESOLVED' OR resolution_ref IS NOT NULL)
);
CREATE TABLE piyre.risk_holds (
 tenant_id uuid NOT NULL, profile_id uuid NOT NULL, currency text NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
 scope text NOT NULL, amount_minor bigint NOT NULL CHECK(amount_minor>0), reason_code text NOT NULL,
 opened_by uuid NOT NULL REFERENCES piyre.users(id), approved_by uuid REFERENCES piyre.users(id),
 expires_at timestamptz, review_at timestamptz NOT NULL, status text NOT NULL CHECK(status IN ('OPEN','HELD','RELEASED','REVIEW')),
 case_id uuid, PRIMARY KEY(tenant_id,profile_id,currency,id),
 FOREIGN KEY(tenant_id,profile_id,currency) REFERENCES piyre.merchant_payment_profiles(tenant_id,id,currency),
 FOREIGN KEY(tenant_id,profile_id,currency,case_id) REFERENCES piyre.payout_cases(tenant_id,profile_id,currency,id),
 CHECK(approved_by IS NULL OR approved_by<>opened_by)
);
CREATE TABLE piyre.payout_commitments (
 tenant_id uuid NOT NULL, profile_id uuid NOT NULL, currency text NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
 source_type text NOT NULL CHECK(source_type IN ('LOCAL','EXTERNAL')), request_id uuid, external_ref text,
 amount_minor bigint NOT NULL CHECK(amount_minor>0), provider_ref text, reflected_at timestamptz, provider_cursor text,
 status text NOT NULL CHECK(status IN ('OPEN','REFLECTED','CANCELED','RESOLVED')),
 PRIMARY KEY(tenant_id,profile_id,currency,id), UNIQUE(tenant_id,profile_id,currency,request_id),
 UNIQUE(tenant_id,profile_id,currency,external_ref), UNIQUE(tenant_id,profile_id,currency,provider_ref),
 FOREIGN KEY(tenant_id,profile_id,currency) REFERENCES piyre.merchant_payment_profiles(tenant_id,id,currency),
 FOREIGN KEY(tenant_id,profile_id,currency,request_id) REFERENCES piyre.payout_requests(tenant_id,profile_id,currency,id),
 CHECK((source_type='LOCAL' AND request_id IS NOT NULL AND external_ref IS NULL) OR (source_type='EXTERNAL' AND request_id IS NULL AND external_ref IS NOT NULL)),
 CHECK(status<>'REFLECTED' OR (reflected_at IS NOT NULL AND provider_cursor IS NOT NULL))
);
CREATE TABLE piyre.reconciliation_runs (
 tenant_id uuid NOT NULL, profile_id uuid NOT NULL, currency text NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
 scope text NOT NULL, provider_cursor text NOT NULL, window_start timestamptz NOT NULL, window_end timestamptz NOT NULL,
 status text NOT NULL CHECK(status IN ('OPEN','MATCHED','REVIEW','FAILED')),
 evidence_ref text NOT NULL, PRIMARY KEY(tenant_id,profile_id,currency,id),
 UNIQUE(tenant_id,profile_id,currency,scope,provider_cursor),
 FOREIGN KEY(tenant_id,profile_id,currency) REFERENCES piyre.merchant_payment_profiles(tenant_id,id,currency),
 CHECK(window_end>window_start)
);
CREATE TABLE piyre.reconciliation_lines (
 tenant_id uuid NOT NULL, profile_id uuid NOT NULL, currency text NOT NULL, run_id uuid NOT NULL,
 type text NOT NULL, reference text NOT NULL, internal_minor bigint NOT NULL, external_minor bigint NOT NULL,
 discrepancy_minor numeric GENERATED ALWAYS AS (internal_minor::numeric-external_minor::numeric) STORED,
 status text NOT NULL CHECK(status IN ('MATCHED','REVIEW','RESOLVED')), evidence_ref text NOT NULL,
 PRIMARY KEY(tenant_id,profile_id,currency,run_id,type,reference),
 FOREIGN KEY(tenant_id,profile_id,currency,run_id) REFERENCES piyre.reconciliation_runs(tenant_id,profile_id,currency,id),
 CHECK(status<>'MATCHED' OR internal_minor=external_minor)
);
CREATE INDEX fund_lots_priority ON piyre.fund_lots(tenant_id,profile_id,currency,mandatory_payout_by,captured_at,id) WHERE remainder_minor>0;
CREATE INDEX payout_due ON piyre.payout_requests(status,next_check_at);
CREATE INDEX payout_tenant_history ON piyre.payout_requests(tenant_id,created_at);
CREATE INDEX payout_destination_version ON piyre.payout_requests(tenant_id,profile_id,currency,destination_id,destination_version);
CREATE INDEX risk_holds_review ON piyre.risk_holds(status,review_at);

-- Seal entries at transaction boundary, including existing historical entries.
ALTER TABLE piyre.journal_entries ADD COLUMN posted_xid xid8 NOT NULL DEFAULT pg_current_xact_id();
CREATE FUNCTION piyre.seal_journal_entry() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN NEW.posted_xid:=pg_current_xact_id(); RETURN NEW; END $$;
CREATE TRIGGER journal_seal BEFORE INSERT ON piyre.journal_entries FOR EACH ROW EXECUTE FUNCTION piyre.seal_journal_entry();
CREATE FUNCTION piyre.guard_journal_line() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM piyre.journal_entries WHERE (tenant_id,id,currency)=(NEW.tenant_id,NEW.entry_id,NEW.currency) AND posted_xid=pg_current_xact_id())
 THEN RAISE EXCEPTION 'journal entry sealed or missing' USING ERRCODE='55000'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER journal_line_seal BEFORE INSERT ON piyre.journal_lines FOR EACH ROW EXECUTE FUNCTION piyre.guard_journal_line();
CREATE TRIGGER journal_entry_truncate BEFORE TRUNCATE ON piyre.journal_entries FOR EACH STATEMENT EXECUTE FUNCTION piyre.reject_history_change();
CREATE TRIGGER journal_line_truncate BEFORE TRUNCATE ON piyre.journal_lines FOR EACH STATEMENT EXECUTE FUNCTION piyre.reject_history_change();
CREATE TRIGGER policies_immutable BEFORE UPDATE OR DELETE ON piyre.payout_policies FOR EACH ROW EXECUTE FUNCTION piyre.reject_history_change();
CREATE TRIGGER balance_accounts_immutable BEFORE UPDATE OR DELETE ON piyre.balance_accounts FOR EACH ROW EXECUTE FUNCTION piyre.reject_history_change();
CREATE FUNCTION piyre.guard_lot_identity() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF (NEW.tenant_id,NEW.profile_id,NEW.currency,NEW.id,NEW.branch_id,NEW.order_id,NEW.capture_ref,NEW.net_minor,NEW.captured_at,NEW.mandatory_payout_by,NEW.policy_version)
 IS DISTINCT FROM (OLD.tenant_id,OLD.profile_id,OLD.currency,OLD.id,OLD.branch_id,OLD.order_id,OLD.capture_ref,OLD.net_minor,OLD.captured_at,OLD.mandatory_payout_by,OLD.policy_version)
 THEN RAISE EXCEPTION 'immutable lot identity and aging' USING ERRCODE='55000'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER lot_identity BEFORE UPDATE ON piyre.fund_lots FOR EACH ROW EXECUTE FUNCTION piyre.guard_lot_identity();
-- Independent reconstruction; numeric sums avoid bigint aggregate overflow.
CREATE VIEW piyre.balance_rebuild WITH (security_barrier=true) AS
 SELECT p.tenant_id,p.id AS profile_id,p.currency,
 coalesce(sum(l.credit_minor::numeric-l.debit_minor) FILTER(WHERE a.bucket='PENDING'),0) AS pending_minor,
 coalesce(sum(l.credit_minor::numeric-l.debit_minor) FILTER(WHERE a.bucket='AVAILABLE'),0) AS available_minor,
 coalesce(sum(l.credit_minor::numeric-l.debit_minor) FILTER(WHERE a.bucket='HELD'),0) AS held_minor,
 coalesce(sum(l.credit_minor::numeric-l.debit_minor) FILTER(WHERE a.bucket='PAYOUT_RESERVED'),0) AS payout_reserved_minor,
 coalesce(sum(l.debit_minor::numeric-l.credit_minor) FILTER(WHERE a.bucket='DEBT'),0) AS debt_minor
 FROM piyre.merchant_payment_profiles p
 LEFT JOIN piyre.balance_accounts a ON (a.tenant_id,a.profile_id,a.currency)=(p.tenant_id,p.id,p.currency)
 LEFT JOIN piyre.journal_lines l ON (l.tenant_id,l.account_id,l.currency)=(a.tenant_id,a.ledger_account_id,a.currency)
 GROUP BY p.tenant_id,p.id,p.currency;
REVOKE ALL ON piyre.balance_rebuild FROM PUBLIC,piyre_actor,piyre_catalog_reader;
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['payout_policies','merchant_payment_profiles','payout_destinations','balance_accounts','balance_projection','provider_balance_snapshots','fund_lots','payout_mandates','payout_requests','payout_attempts','payout_allocations','payout_events','payout_cases','risk_holds','payout_commitments','reconciliation_runs','reconciliation_lines'] LOOP
  EXECUTE format('ALTER TABLE piyre.%I ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('REVOKE ALL ON piyre.%I FROM PUBLIC,piyre_actor,piyre_catalog_reader',t);
 END LOOP;
 FOREACH t IN ARRAY ARRAY['balance_projection','payout_destinations','payout_requests','merchant_payment_profiles','risk_holds'] LOOP
  EXECUTE format('CREATE POLICY finance_read ON piyre.%I FOR SELECT TO piyre_actor USING (piyre_authz.tenant_role(tenant_id,ARRAY[''OWNER'',''FINANCE_VIEW'',''FINANCE_PAYOUT_REQUEST'',''FINANCE_APPROVER'']))',t);
 END LOOP;
END $$;
GRANT SELECT ON piyre.balance_projection TO piyre_actor;
GRANT SELECT(tenant_id,id,currency,verification_status,payouts_enabled,checked_at,policy_version) ON piyre.merchant_payment_profiles TO piyre_actor;
GRANT SELECT(tenant_id,profile_id,currency,id,version,bank_label,last4,ownership_status,status,verified_at,activation_at) ON piyre.payout_destinations TO piyre_actor;
GRANT SELECT(tenant_id,profile_id,currency,id,destination_id,destination_version,amount_minor,fee_minor,debit_minor,net_minor,mode,status,version,due_at,created_at) ON piyre.payout_requests TO piyre_actor;
GRANT SELECT(tenant_id,profile_id,currency,id,scope,amount_minor,reason_code,review_at,status) ON piyre.risk_holds TO piyre_actor;
REVOKE ALL ON FUNCTION piyre.seal_journal_entry(),piyre.guard_journal_line(),piyre.guard_lot_identity() FROM PUBLIC;
-- Private persistence guards: a new destination version is required for material changes.
CREATE FUNCTION piyre.guard_destination_identity() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF (NEW.tenant_id,NEW.profile_id,NEW.currency,NEW.id,NEW.version,NEW.provider_destination_ref,NEW.fingerprint,NEW.bank_label,NEW.last4)
 IS DISTINCT FROM (OLD.tenant_id,OLD.profile_id,OLD.currency,OLD.id,OLD.version,OLD.provider_destination_ref,OLD.fingerprint,OLD.bank_label,OLD.last4)
 THEN RAISE EXCEPTION 'destination version required' USING ERRCODE='55000'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER destination_identity BEFORE UPDATE ON piyre.payout_destinations FOR EACH ROW EXECUTE FUNCTION piyre.guard_destination_identity();
CREATE FUNCTION piyre.guard_payout_terms() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF (NEW.tenant_id,NEW.profile_id,NEW.currency,NEW.id,NEW.destination_id,NEW.destination_version,NEW.policy_version,NEW.amount_minor,NEW.fee_minor,NEW.debit_minor,NEW.net_minor,NEW.mode,NEW.idempotency_key,NEW.request_hash,NEW.requested_by,NEW.authorized_at,NEW.mandate_id,NEW.mandate_version,NEW.schedule_window)
 IS DISTINCT FROM (OLD.tenant_id,OLD.profile_id,OLD.currency,OLD.id,OLD.destination_id,OLD.destination_version,OLD.policy_version,OLD.amount_minor,OLD.fee_minor,OLD.debit_minor,OLD.net_minor,OLD.mode,OLD.idempotency_key,OLD.request_hash,OLD.requested_by,OLD.authorized_at,OLD.mandate_id,OLD.mandate_version,OLD.schedule_window)
 THEN RAISE EXCEPTION 'immutable payout terms' USING ERRCODE='55000'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER payout_terms BEFORE UPDATE ON piyre.payout_requests FOR EACH ROW EXECUTE FUNCTION piyre.guard_payout_terms();
CREATE TRIGGER payout_history BEFORE DELETE ON piyre.payout_requests FOR EACH ROW EXECUTE FUNCTION piyre.reject_history_change();
CREATE TRIGGER lot_history BEFORE DELETE ON piyre.fund_lots FOR EACH ROW EXECUTE FUNCTION piyre.reject_history_change();
REVOKE ALL ON FUNCTION piyre.guard_destination_identity(),piyre.guard_payout_terms() FROM PUBLIC;
