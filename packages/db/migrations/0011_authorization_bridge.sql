-- Dedicated NOLOGIN group roles; deployment provisions independent LOGIN credentials.
DO $$ DECLARE r text; BEGIN
  FOREACH r IN ARRAY ARRAY['piyre_identity_service','piyre_session_service','piyre_request_broker'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=r) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',r);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname=r AND (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)) THEN
      RAISE EXCEPTION 'unsafe service group';
    END IF;
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA piyre TO piyre_identity_service,piyre_session_service;
GRANT SELECT(id,auth_subject,status),INSERT(auth_subject),UPDATE(updated_at) ON piyre.users TO piyre_identity_service;
GRANT SELECT,INSERT(user_id,kind,contact_ref,verified_at),UPDATE(verified_at) ON piyre.contacts TO piyre_identity_service;
CREATE POLICY identity_user_read ON piyre.users FOR SELECT TO piyre_identity_service USING(true);
CREATE POLICY identity_user_insert ON piyre.users FOR INSERT TO piyre_identity_service WITH CHECK(status='ACTIVE');
CREATE POLICY identity_user_lock ON piyre.users FOR UPDATE TO piyre_identity_service USING(status='ACTIVE') WITH CHECK(status='ACTIVE');
CREATE POLICY identity_contact_access ON piyre.contacts FOR ALL TO piyre_identity_service USING(true) WITH CHECK(true);
GRANT SELECT(id,auth_subject,status),UPDATE(updated_at) ON piyre.users TO piyre_session_service;
CREATE POLICY session_user_read ON piyre.users FOR SELECT TO piyre_session_service USING(true);
CREATE POLICY session_user_lock ON piyre.users FOR UPDATE TO piyre_session_service USING(status='ACTIVE') WITH CHECK(status='ACTIVE');
GRANT SELECT,INSERT,UPDATE(access_digest,refresh_digest,assurance,expires_at,rotating,revoked_at) ON piyre.auth_sessions TO piyre_session_service;
GRANT INSERT(user_id,kind) ON piyre.auth_security_events TO piyre_session_service;
CREATE POLICY session_private_access ON piyre.auth_sessions FOR ALL TO piyre_session_service USING(true) WITH CHECK(true);
CREATE POLICY session_event_insert ON piyre.auth_security_events FOR INSERT TO piyre_session_service WITH CHECK(true);
-- Broker identity derives from a private transaction context, never a caller GUC.
GRANT piyre_actor TO piyre_request_broker;
CREATE TABLE piyre_authz.request_context (
  backend integer NOT NULL, transaction_id bigint NOT NULL,
  user_id uuid NOT NULL REFERENCES piyre.users(id),
  session_ref text NOT NULL REFERENCES piyre.auth_sessions(session_ref),
  PRIMARY KEY(backend,transaction_id)
);
ALTER TABLE piyre_authz.request_context ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON piyre_authz.request_context FROM PUBLIC,piyre_actor,piyre_request_broker;
CREATE FUNCTION piyre_authz.bind_request(subject text, ref text, digest text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE actor uuid; BEGIN
  IF NOT pg_has_role(session_user,'piyre_request_broker','MEMBER') THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
  SELECT u.id INTO actor FROM piyre.users u WHERE u.auth_subject=subject AND u.status='ACTIVE' FOR UPDATE;
  IF actor IS NULL OR NOT EXISTS(SELECT 1 FROM piyre.auth_sessions s WHERE s.user_id=actor AND s.session_ref=ref AND s.access_digest=digest AND NOT s.rotating AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()) THEN
    RAISE EXCEPTION 'denied' USING ERRCODE='42501';
  END IF;
  INSERT INTO piyre_authz.request_context VALUES(pg_backend_pid(),txid_current(),actor,ref);
  RETURN actor;
END $$;
CREATE FUNCTION piyre_authz.clear_request() RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  DELETE FROM piyre_authz.request_context WHERE backend=pg_backend_pid() AND transaction_id=txid_current()
$$;
CREATE OR REPLACE FUNCTION piyre_authz.actor_id() RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT u.id FROM piyre.users u WHERE u.status='ACTIVE' AND (
    (pg_has_role(session_user,'piyre_request_broker','MEMBER') AND EXISTS(
      SELECT 1 FROM piyre_authz.request_context c JOIN piyre.auth_sessions s ON s.session_ref=c.session_ref AND s.user_id=c.user_id
      WHERE c.backend=pg_backend_pid() AND c.transaction_id=txid_current() AND c.user_id=u.id AND s.revoked_at IS NULL AND NOT s.rotating AND s.expires_at>statement_timestamp()))
    OR (NOT pg_has_role(session_user,'piyre_request_broker','MEMBER') AND EXISTS(
      SELECT 1 FROM piyre_authz.principals p WHERE p.user_id=u.id AND p.login_name=session_user AND p.login_oid=(session_user::regrole)::oid))
  )
$$;
CREATE FUNCTION piyre_authz.privileged_session() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT NOT pg_has_role(session_user,'piyre_request_broker','MEMBER') OR EXISTS(
    SELECT 1 FROM piyre_authz.request_context c JOIN piyre.auth_sessions s ON s.session_ref=c.session_ref
    WHERE c.backend=pg_backend_pid() AND c.transaction_id=txid_current() AND c.user_id=piyre_authz.actor_id() AND s.assurance='aal2')
$$;
CREATE OR REPLACE FUNCTION piyre_authz.tenant_role(t uuid, allowed text[]) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT piyre_authz.privileged_session() AND EXISTS(SELECT 1 FROM piyre.memberships m JOIN piyre.tenants x ON x.id=m.tenant_id WHERE m.tenant_id=t AND m.user_id=piyre_authz.actor_id() AND m.status='ACTIVE' AND x.status='ACTIVE' AND m.role=ANY(allowed))
$$;
CREATE OR REPLACE FUNCTION piyre_authz.branch_role(t uuid,b uuid,allowed text[]) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT piyre_authz.privileged_session() AND EXISTS(SELECT 1 FROM piyre.branches x JOIN piyre.tenants y ON y.id=x.tenant_id WHERE x.tenant_id=t AND x.id=b AND x.status='ACTIVE' AND y.status='ACTIVE') AND (
    (('OWNER'=ANY(allowed)) AND piyre_authz.tenant_role(t,ARRAY['OWNER'])) OR EXISTS(
      SELECT 1 FROM piyre.branch_grants g JOIN piyre.memberships m ON (m.tenant_id,m.user_id,m.role)=(g.tenant_id,g.user_id,g.role)
      WHERE g.tenant_id=t AND g.branch_id=b AND g.user_id=piyre_authz.actor_id() AND m.status='ACTIVE' AND g.role=ANY(allowed)))
$$;
-- Platform roles are independent of merchant memberships. No API may self-grant.
CREATE TABLE piyre.platform_roles (
  user_id uuid NOT NULL REFERENCES piyre.users(id), role text NOT NULL CHECK(role IN ('SUPPORT','SECURITY_REVIEWER')),
  active boolean NOT NULL DEFAULT true, PRIMARY KEY(user_id,role)
);
CREATE TABLE piyre.support_access (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES piyre.users(id), approved_by uuid NOT NULL REFERENCES piyre.users(id),
  tenant_id uuid NOT NULL, branch_id uuid NOT NULL,
  reason_ref text NOT NULL CHECK(reason_ref ~ '^[A-Za-z0-9_-]{8,80}$'),
  starts_at timestamptz NOT NULL DEFAULT clock_timestamp(), expires_at timestamptz NOT NULL, revoked_at timestamptz,
  FOREIGN KEY(tenant_id,branch_id) REFERENCES piyre.branches(tenant_id,id),
  CHECK(user_id<>approved_by), CHECK(expires_at>starts_at AND expires_at<=starts_at+interval '1 hour')
);
CREATE TABLE piyre.support_access_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), grant_id uuid NOT NULL REFERENCES piyre.support_access(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE piyre.platform_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE piyre.support_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE piyre.support_access_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON piyre.platform_roles,piyre.support_access,piyre.support_access_events FROM PUBLIC,piyre_actor,piyre_request_broker;
-- Deliberately narrow support projection: order counts only, no PII/financial access.
CREATE FUNCTION piyre_authz.support_summary(grant_id uuid,t uuid,b uuid) RETURNS TABLE(order_state text,total bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF NOT pg_has_role(session_user,'piyre_request_broker','MEMBER') OR NOT piyre_authz.privileged_session() OR NOT EXISTS(
    SELECT 1 FROM piyre.support_access g
    JOIN piyre.platform_roles p ON p.user_id=g.user_id AND p.role='SUPPORT' AND p.active
    JOIN piyre.platform_roles a ON a.user_id=g.approved_by AND a.role='SECURITY_REVIEWER' AND a.active
    JOIN piyre.users u ON u.id=g.approved_by AND u.status='ACTIVE'
    JOIN piyre.branches br ON (br.tenant_id,br.id)=(g.tenant_id,g.branch_id) AND br.status='ACTIVE'
    JOIN piyre.tenants te ON te.id=g.tenant_id AND te.status='ACTIVE'
    WHERE g.id=$1 AND g.user_id=piyre_authz.actor_id() AND g.tenant_id=t AND g.branch_id=b AND g.revoked_at IS NULL AND g.starts_at<=clock_timestamp() AND g.expires_at>clock_timestamp()
  ) THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
  INSERT INTO piyre.support_access_events(grant_id) VALUES($1);
  RETURN QUERY SELECT o.state,count(*) FROM piyre.orders o WHERE o.tenant_id=t AND o.branch_id=b GROUP BY o.state;
END $$;
REVOKE ALL ON FUNCTION piyre_authz.bind_request(text,text,text),piyre_authz.clear_request(),piyre_authz.privileged_session(),piyre_authz.support_summary(uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION piyre_authz.bind_request(text,text,text),piyre_authz.clear_request(),piyre_authz.support_summary(uuid,uuid,uuid) TO piyre_request_broker;
GRANT EXECUTE ON FUNCTION piyre_authz.privileged_session() TO piyre_actor;
