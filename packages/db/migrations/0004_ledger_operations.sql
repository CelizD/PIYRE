CREATE TABLE piyre.ledger_accounts (
  tenant_id uuid NOT NULL REFERENCES piyre.tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(),
  code text NOT NULL, currency text NOT NULL CHECK(currency='MXN'),
  PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,id,currency), UNIQUE(tenant_id,code,currency)
);
CREATE TABLE piyre.journal_entries (
  tenant_id uuid NOT NULL REFERENCES piyre.tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(),
  currency text NOT NULL CHECK(currency='MXN'), source_domain text NOT NULL, source_event text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(tenant_id,id),
  UNIQUE(tenant_id,id,currency), UNIQUE(tenant_id,source_domain,source_event)
);
CREATE TABLE piyre.journal_lines (
  tenant_id uuid NOT NULL, entry_id uuid NOT NULL, line_no integer NOT NULL CHECK(line_no>0),
  account_id uuid NOT NULL, currency text NOT NULL CHECK(currency='MXN'),
  debit_minor bigint NOT NULL DEFAULT 0 CHECK(debit_minor>=0), credit_minor bigint NOT NULL DEFAULT 0 CHECK(credit_minor>=0),
  CHECK((debit_minor>0) <> (credit_minor>0)),
  PRIMARY KEY(tenant_id,entry_id,line_no),
  FOREIGN KEY(tenant_id,entry_id,currency) REFERENCES piyre.journal_entries(tenant_id,id,currency),
  FOREIGN KEY(tenant_id,account_id,currency) REFERENCES piyre.ledger_accounts(tenant_id,id,currency)
);
-- Deferred balance guard, including entries with no lines. Posting API/immutability is F02.05.
CREATE FUNCTION piyre.assert_journal_balance() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE entry uuid; tenant uuid; deb numeric; cred numeric; n bigint;
BEGIN
  IF TG_TABLE_NAME='journal_entries' THEN entry:=NEW.id; tenant:=NEW.tenant_id;
  ELSE entry:=NEW.entry_id; tenant:=NEW.tenant_id; END IF;
  SELECT count(*),coalesce(sum(debit_minor),0),coalesce(sum(credit_minor),0) INTO n,deb,cred
    FROM piyre.journal_lines WHERE tenant_id=tenant AND entry_id=entry;
  IF n<2 OR deb<>cred THEN RAISE EXCEPTION 'unbalanced journal' USING ERRCODE='23514'; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER journal_entry_balance AFTER INSERT ON piyre.journal_entries DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION piyre.assert_journal_balance();
CREATE CONSTRAINT TRIGGER journal_line_balance AFTER INSERT ON piyre.journal_lines DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION piyre.assert_journal_balance();
CREATE FUNCTION piyre.reject_history_change() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN RAISE EXCEPTION 'immutable history' USING ERRCODE='55000'; END $$;
CREATE TRIGGER journal_entries_immutable BEFORE UPDATE OR DELETE ON piyre.journal_entries
FOR EACH ROW EXECUTE FUNCTION piyre.reject_history_change();
CREATE TRIGGER journal_lines_immutable BEFORE UPDATE OR DELETE ON piyre.journal_lines
FOR EACH ROW EXECUTE FUNCTION piyre.reject_history_change();
CREATE TRIGGER quotes_immutable BEFORE UPDATE OR DELETE ON piyre.quotes
FOR EACH ROW EXECUTE FUNCTION piyre.reject_history_change();
CREATE TRIGGER quote_lines_immutable BEFORE UPDATE OR DELETE ON piyre.quote_lines
FOR EACH ROW EXECUTE FUNCTION piyre.reject_history_change();
CREATE TABLE piyre.settlements (
  tenant_id uuid NOT NULL REFERENCES piyre.tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(),
  currency text NOT NULL CHECK(currency='MXN'), provider_ref text NOT NULL, amount_minor bigint NOT NULL,
  PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,provider_ref), UNIQUE(tenant_id,id,currency)
);
CREATE TABLE piyre.settlement_lines (
  tenant_id uuid NOT NULL, settlement_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
  entry_id uuid NOT NULL, currency text NOT NULL CHECK(currency='MXN'), amount_minor bigint NOT NULL,
  PRIMARY KEY(tenant_id,settlement_id,id),
  FOREIGN KEY(tenant_id,settlement_id,currency) REFERENCES piyre.settlements(tenant_id,id,currency),
  FOREIGN KEY(tenant_id,entry_id,currency) REFERENCES piyre.journal_entries(tenant_id,id,currency)
);
CREATE TABLE piyre.reconciliation_cases (
  tenant_id uuid NOT NULL REFERENCES piyre.tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(),
  currency text NOT NULL CHECK(currency='MXN'), reference text NOT NULL, discrepancy_minor bigint NOT NULL,
  status text NOT NULL CHECK(status IN ('OPEN','REVIEW','RESOLVED')), created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(tenant_id,id)
);
CREATE TABLE piyre.idempotency_keys (
  actor_id uuid NOT NULL REFERENCES piyre.users(id), tenant_id uuid NOT NULL REFERENCES piyre.tenants(id),
  route text NOT NULL, key text NOT NULL, request_hash text NOT NULL, response_ref text, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(tenant_id,actor_id,route,key)
);
CREATE TABLE piyre.outbox (
  tenant_id uuid NOT NULL REFERENCES piyre.tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(),
  source_ref text NOT NULL, event_type text NOT NULL, payload jsonb NOT NULL, correlation_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), available_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','LEASED','PUBLISHED','DEAD')),
  attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0), lease_until timestamptz,
  PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,source_ref,event_type)
);
CREATE TABLE piyre.inbox (
  tenant_id uuid NOT NULL REFERENCES piyre.tenants(id), consumer text NOT NULL, event_id uuid NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(), processed_at timestamptz,
  PRIMARY KEY(tenant_id,consumer,event_id)
);
CREATE TABLE piyre.audit_events (
  tenant_id uuid NOT NULL REFERENCES piyre.tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(),
  actor_id uuid REFERENCES piyre.users(id), action text NOT NULL, target_ref text NOT NULL, correlation_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(tenant_id,id)
);
CREATE TRIGGER audit_events_immutable BEFORE UPDATE OR DELETE ON piyre.audit_events FOR EACH ROW EXECUTE FUNCTION piyre.reject_history_change();
CREATE INDEX orders_customer_created ON piyre.orders(customer_id,created_at);
CREATE INDEX orders_branch_state ON piyre.orders(tenant_id,branch_id,state,created_at);
CREATE INDEX reservation_expiry ON piyre.inventory_reservations(tenant_id,branch_id,status,expires_at);
CREATE INDEX outbox_due ON piyre.outbox(status,available_at);
-- No runtime grants/policies in F02.01. Deny access to non-owners pending F02.02.
DO $$ DECLARE t record; BEGIN
  FOR t IN SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname='piyre' LOOP
    EXECUTE format('ALTER TABLE piyre.%I ENABLE ROW LEVEL SECURITY', t.tablename);
  END LOOP;
END $$;
REVOKE ALL ON ALL TABLES IN SCHEMA piyre FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA piyre FROM PUBLIC;
