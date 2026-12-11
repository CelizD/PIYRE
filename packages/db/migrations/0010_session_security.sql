-- Private server-owned registry. No client role grants or policies.
CREATE TABLE piyre.auth_sessions (
  session_ref text PRIMARY KEY CHECK(session_ref ~ '^[a-f0-9]{64}$'),
  user_id uuid NOT NULL REFERENCES piyre.users(id),
  access_digest text NOT NULL CHECK(access_digest ~ '^[a-f0-9]{64}$'),
  refresh_digest text NOT NULL CHECK(refresh_digest ~ '^[a-f0-9]{64}$'),
  assurance text NOT NULL CHECK(assurance IN ('aal1','aal2')),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  rotating boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX auth_sessions_user_idx ON piyre.auth_sessions(user_id);
ALTER TABLE piyre.auth_sessions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON piyre.auth_sessions FROM PUBLIC;
CREATE TABLE piyre.auth_security_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES piyre.users(id),
  kind text NOT NULL CHECK(kind IN ('SESSION_REVOKED','ALL_SESSIONS_REVOKED','RECOVERY_REVOKED')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE piyre.auth_security_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON piyre.auth_security_events FROM PUBLIC;
