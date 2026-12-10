-- Group roles are cluster-wide; the same migration runs on both sandbox databases.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='piyre_actor') THEN
    CREATE ROLE piyre_actor NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='piyre_catalog_reader') THEN
    CREATE ROLE piyre_catalog_reader NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN ('piyre_actor','piyre_catalog_reader')
    AND (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)) THEN
    RAISE EXCEPTION 'unsafe preexisting PIYRE role';
  END IF;
END $$;
CREATE SCHEMA piyre_authz;
REVOKE ALL ON SCHEMA piyre_authz FROM PUBLIC;
CREATE TABLE piyre_authz.principals (
  login_oid oid PRIMARY KEY, login_name name NOT NULL UNIQUE, user_id uuid NOT NULL UNIQUE REFERENCES piyre.users(id)
);
ALTER TABLE piyre_authz.principals ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON piyre_authz.principals FROM PUBLIC;
-- No GUC/JWT/body-derived identity: session_user is the authenticated PostgreSQL login.
-- F03 must establish a trusted IdP-to-principal bridge before application use.
CREATE FUNCTION piyre_authz.actor_id() RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog AS $$
  SELECT p.user_id FROM piyre_authz.principals p JOIN piyre.users u ON u.id=p.user_id
    WHERE p.login_name=session_user AND p.login_oid=(session_user::regrole)::oid AND u.status='ACTIVE'
$$;
CREATE FUNCTION piyre_authz.tenant_role(t uuid, allowed text[]) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog AS $$
  SELECT EXISTS(SELECT 1 FROM piyre.memberships m WHERE m.tenant_id=t AND m.user_id=piyre_authz.actor_id()
    AND m.status='ACTIVE' AND m.role=ANY(allowed))
$$;
CREATE FUNCTION piyre_authz.branch_role(t uuid,b uuid,allowed text[]) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog AS $$
  SELECT (('OWNER'=ANY(allowed)) AND piyre_authz.tenant_role(t,ARRAY['OWNER']))
    OR EXISTS(SELECT 1 FROM piyre.branch_grants g JOIN piyre.memberships m
      ON (m.tenant_id,m.user_id,m.role)=(g.tenant_id,g.user_id,g.role)
      WHERE g.tenant_id=t AND g.branch_id=b AND g.user_id=piyre_authz.actor_id()
        AND m.status='ACTIVE' AND g.role=ANY(allowed))
$$;
CREATE FUNCTION piyre_authz.owns_cart(t uuid,b uuid,c uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog AS $$
  SELECT EXISTS(SELECT 1 FROM piyre.carts x WHERE (x.tenant_id,x.branch_id,x.id)=(t,b,c) AND x.customer_id=piyre_authz.actor_id())
$$;
CREATE FUNCTION piyre_authz.owns_quote(t uuid,b uuid,q uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog AS $$
  SELECT EXISTS(SELECT 1 FROM piyre.quotes x WHERE (x.tenant_id,x.branch_id,x.id)=(t,b,q) AND piyre_authz.owns_cart(t,b,x.cart_id))
$$;
CREATE FUNCTION piyre_authz.owns_order(t uuid,b uuid,o uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog AS $$
  SELECT EXISTS(SELECT 1 FROM piyre.orders x WHERE (x.tenant_id,x.branch_id,x.id)=(t,b,o) AND x.customer_id=piyre_authz.actor_id())
$$;
CREATE FUNCTION piyre_authz.owns_reservation(t uuid,b uuid,r uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog AS $$
  SELECT EXISTS(SELECT 1 FROM piyre.inventory_reservations x WHERE (x.tenant_id,x.branch_id,x.id)=(t,b,r) AND x.customer_id=piyre_authz.actor_id())
$$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA piyre_authz FROM PUBLIC;
GRANT USAGE ON SCHEMA piyre,piyre_authz TO piyre_actor;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA piyre_authz TO piyre_actor;
-- Identity: no client can provision a principal, change auth subject, status, membership or roles.
GRANT SELECT(id,status,created_at,updated_at) ON piyre.users TO piyre_actor;
CREATE POLICY self_user ON piyre.users FOR SELECT TO piyre_actor USING(id=piyre_authz.actor_id());
GRANT SELECT ON piyre.contacts,piyre.consents TO piyre_actor;
CREATE POLICY self_contact ON piyre.contacts FOR SELECT TO piyre_actor USING(user_id=piyre_authz.actor_id());
CREATE POLICY self_consent ON piyre.consents FOR SELECT TO piyre_actor USING(user_id=piyre_authz.actor_id());
GRANT SELECT(id,name,status,created_at,updated_at) ON piyre.tenants TO piyre_actor;
CREATE POLICY tenant_read ON piyre.tenants FOR SELECT TO piyre_actor USING(piyre_authz.tenant_role(id,ARRAY['OWNER','MANAGER','PREPARER','FINANCE_VIEW','FINANCE_PAYOUT_REQUEST','FINANCE_APPROVER']));
GRANT SELECT ON piyre.memberships,piyre.branch_grants,piyre.branches TO piyre_actor;
CREATE POLICY membership_read ON piyre.memberships FOR SELECT TO piyre_actor USING(user_id=piyre_authz.actor_id() OR piyre_authz.tenant_role(tenant_id,ARRAY['OWNER']));
CREATE POLICY grant_read ON piyre.branch_grants FOR SELECT TO piyre_actor USING(user_id=piyre_authz.actor_id() OR piyre_authz.tenant_role(tenant_id,ARRAY['OWNER']));
CREATE POLICY branch_read ON piyre.branches FOR SELECT TO piyre_actor USING(piyre_authz.branch_role(tenant_id,id,ARRAY['OWNER','MANAGER','PREPARER','FINANCE_VIEW','FINANCE_PAYOUT_REQUEST','FINANCE_APPROVER']));
-- Tenant-wide catalogue: owner only; branch-scoped workers receive public catalogue projection or specific branch data.
DO $$ DECLARE tbl text; BEGIN
  FOREACH tbl IN ARRAY ARRAY['products','variants','modifiers','media_assets','catalog_versions'] LOOP
    EXECUTE format('GRANT SELECT ON piyre.%I TO piyre_actor',tbl);
    EXECUTE format('CREATE POLICY owner_catalog_read ON piyre.%I FOR SELECT TO piyre_actor USING (piyre_authz.tenant_role(tenant_id,ARRAY[''OWNER'']))',tbl);
  END LOOP;
END $$;
-- Narrow CRUD example: owner's own draft products, no direct publication, identity/tenant rewrite or history deletion.
GRANT INSERT(tenant_id,name), UPDATE(name), DELETE ON piyre.products TO piyre_actor;
CREATE POLICY owner_product_insert ON piyre.products FOR INSERT TO piyre_actor WITH CHECK(piyre_authz.tenant_role(tenant_id,ARRAY['OWNER']) AND status='DRAFT');
CREATE POLICY owner_product_update ON piyre.products FOR UPDATE TO piyre_actor USING(piyre_authz.tenant_role(tenant_id,ARRAY['OWNER']) AND status='DRAFT') WITH CHECK(piyre_authz.tenant_role(tenant_id,ARRAY['OWNER']) AND status='DRAFT');
CREATE POLICY owner_product_delete ON piyre.products FOR DELETE TO piyre_actor USING(piyre_authz.tenant_role(tenant_id,ARRAY['OWNER']) AND status='DRAFT');
-- Stock/capacity are read-only until transactional domain commands arrive in F02.03.
DO $$ DECLARE tbl text; BEGIN
  FOREACH tbl IN ARRAY ARRAY['prices','stock_balances','stock_movements','business_hours','closures','pickup_slots'] LOOP
    EXECUTE format('GRANT SELECT ON piyre.%I TO piyre_actor',tbl);
    EXECUTE format('CREATE POLICY branch_read ON piyre.%I FOR SELECT TO piyre_actor USING (piyre_authz.branch_role(tenant_id,branch_id,ARRAY[''OWNER'',''MANAGER'']))',tbl);
  END LOOP;
END $$;
GRANT SELECT ON piyre.inventory_reservations,piyre.reservation_lines,piyre.slot_reservations TO piyre_actor;
CREATE POLICY reservation_read ON piyre.inventory_reservations FOR SELECT TO piyre_actor USING(customer_id=piyre_authz.actor_id() OR piyre_authz.branch_role(tenant_id,branch_id,ARRAY['OWNER','MANAGER']));
CREATE POLICY reservation_line_read ON piyre.reservation_lines FOR SELECT TO piyre_actor USING(piyre_authz.owns_reservation(tenant_id,branch_id,reservation_id) OR piyre_authz.branch_role(tenant_id,branch_id,ARRAY['OWNER','MANAGER']));
CREATE POLICY slot_reservation_read ON piyre.slot_reservations FOR SELECT TO piyre_actor USING(piyre_authz.owns_reservation(tenant_id,branch_id,reservation_id) OR piyre_authz.branch_role(tenant_id,branch_id,ARRAY['OWNER','MANAGER']));
GRANT SELECT ON piyre.carts,piyre.cart_lines,piyre.quotes,piyre.quote_lines TO piyre_actor;
CREATE POLICY cart_read ON piyre.carts FOR SELECT TO piyre_actor USING(customer_id=piyre_authz.actor_id());
CREATE POLICY cart_line_read ON piyre.cart_lines FOR SELECT TO piyre_actor USING(piyre_authz.owns_cart(tenant_id,branch_id,cart_id));
CREATE POLICY quote_read ON piyre.quotes FOR SELECT TO piyre_actor USING(piyre_authz.owns_cart(tenant_id,branch_id,cart_id));
CREATE POLICY quote_line_read ON piyre.quote_lines FOR SELECT TO piyre_actor USING(piyre_authz.owns_quote(tenant_id,branch_id,quote_id));
-- Staff sees fulfillment columns only (not the customer UUID, total or payment references).
GRANT SELECT(tenant_id,branch_id,id,public_code,state,version,created_at) ON piyre.orders TO piyre_actor;
CREATE POLICY order_read ON piyre.orders FOR SELECT TO piyre_actor USING(customer_id=piyre_authz.actor_id() OR piyre_authz.branch_role(tenant_id,branch_id,ARRAY['OWNER','MANAGER','PREPARER']));
GRANT SELECT(tenant_id,branch_id,order_id,id,qty) ON piyre.order_lines TO piyre_actor;
CREATE POLICY order_line_read ON piyre.order_lines FOR SELECT TO piyre_actor USING(piyre_authz.owns_order(tenant_id,branch_id,order_id) OR piyre_authz.branch_role(tenant_id,branch_id,ARRAY['OWNER','MANAGER','PREPARER']));
GRANT SELECT(tenant_id,branch_id,order_id,version,from_state,to_state,created_at) ON piyre.order_transitions TO piyre_actor;
CREATE POLICY transition_read ON piyre.order_transitions FOR SELECT TO piyre_actor USING(piyre_authz.owns_order(tenant_id,branch_id,order_id) OR piyre_authz.branch_role(tenant_id,branch_id,ARRAY['OWNER','MANAGER','PREPARER']));
-- View with explicit security predicate: owner view executes as migrator; no raw grants for hidden columns.
CREATE VIEW piyre.order_amounts WITH (security_barrier=true) AS
 SELECT tenant_id,branch_id,id,total_minor,currency FROM piyre.orders
 WHERE customer_id=piyre_authz.actor_id() OR piyre_authz.tenant_role(tenant_id,ARRAY['OWNER','FINANCE_VIEW']);
GRANT SELECT ON piyre.order_amounts TO piyre_actor;
-- Finance read only, tenant-level explicit role; no payout/approval side effects.
DO $$ DECLARE tbl text; BEGIN
  FOREACH tbl IN ARRAY ARRAY['ledger_accounts','journal_entries','journal_lines','settlements','settlement_lines','reconciliation_cases'] LOOP
    EXECUTE format('GRANT SELECT ON piyre.%I TO piyre_actor',tbl);
    EXECUTE format('CREATE POLICY finance_read ON piyre.%I FOR SELECT TO piyre_actor USING (piyre_authz.tenant_role(tenant_id,ARRAY[''OWNER'',''FINANCE_VIEW'']))',tbl);
  END LOOP;
END $$;
GRANT SELECT(tenant_id,branch_id,id,order_id,amount_minor,currency,status,applicable) ON piyre.payment_attempts TO piyre_actor;
CREATE POLICY payment_read ON piyre.payment_attempts FOR SELECT TO piyre_actor USING(piyre_authz.owns_order(tenant_id,branch_id,order_id) OR piyre_authz.tenant_role(tenant_id,ARRAY['OWNER','FINANCE_VIEW']));
-- Public read is a filtered view only: never drafts, stock, private refs or financial data.
CREATE VIEW piyre.published_catalog WITH (security_barrier=true) AS
 SELECT p.tenant_id,p.id AS product_id,p.name,v.id AS variant_id
 FROM piyre.products p JOIN piyre.tenants t ON t.id=p.tenant_id
 JOIN piyre.variants v ON (v.tenant_id,v.product_id)=(p.tenant_id,p.id)
 WHERE p.status='PUBLISHED' AND t.status='ACTIVE' AND v.status='ACTIVE'
 AND EXISTS(SELECT 1 FROM piyre.branches b WHERE b.tenant_id=t.id AND b.status='ACTIVE');
REVOKE ALL ON piyre.published_catalog,piyre.order_amounts FROM PUBLIC;
GRANT USAGE ON SCHEMA piyre TO piyre_catalog_reader;
GRANT SELECT ON piyre.published_catalog TO piyre_catalog_reader,piyre_actor;
-- merchant_reviews, refunds, disputes, pickup tokens/attempts, receipts, payment_events,
-- idempotency_keys, inbox/outbox and audit_events remain deny-by-default (no direct grants).
-- No storage bucket exists; do not provision a public bucket or grant object access.
