CREATE SCHEMA piyre;
REVOKE ALL ON SCHEMA piyre FROM PUBLIC;
CREATE TABLE piyre.users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  auth_subject text NOT NULL UNIQUE CHECK (length(auth_subject) > 0),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','SUSPENDED','DELETED')),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE piyre.contacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES piyre.users(id),
  kind text NOT NULL CHECK (kind IN ('EMAIL','PHONE')), contact_ref text NOT NULL,
  verified_at timestamptz, UNIQUE (user_id,kind,contact_ref)
);
CREATE TABLE piyre.consents (
  user_id uuid NOT NULL REFERENCES piyre.users(id), policy text NOT NULL, version integer NOT NULL CHECK(version > 0),
  accepted_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(user_id,policy,version)
);
CREATE TABLE piyre.tenants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL CHECK(length(name)>0),
  status text NOT NULL DEFAULT 'DRAFT' CHECK(status IN ('DRAFT','ACTIVE','SUSPENDED','CLOSED')),
  legal_profile_ref text, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE piyre.branches (
  tenant_id uuid NOT NULL REFERENCES piyre.tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL, timezone text NOT NULL DEFAULT 'America/Tijuana', currency text NOT NULL DEFAULT 'MXN' CHECK(currency='MXN'),
  status text NOT NULL DEFAULT 'DRAFT' CHECK(status IN ('DRAFT','ACTIVE','SUSPENDED','CLOSED')),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,id,currency)
);
CREATE TABLE piyre.memberships (
  tenant_id uuid NOT NULL REFERENCES piyre.tenants(id), user_id uuid NOT NULL REFERENCES piyre.users(id),
  role text NOT NULL CHECK(role IN ('OWNER','MANAGER','PREPARER','FINANCE_VIEW','FINANCE_PAYOUT_REQUEST','FINANCE_APPROVER')),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK(status IN ('ACTIVE','REVOKED')), PRIMARY KEY(tenant_id,user_id,role)
);
CREATE TABLE piyre.branch_grants (
  tenant_id uuid NOT NULL, branch_id uuid NOT NULL, user_id uuid NOT NULL, role text NOT NULL,
  PRIMARY KEY(tenant_id,branch_id,user_id,role),
  FOREIGN KEY(tenant_id,branch_id) REFERENCES piyre.branches(tenant_id,id),
  FOREIGN KEY(tenant_id,user_id,role) REFERENCES piyre.memberships(tenant_id,user_id,role)
);
CREATE TABLE piyre.merchant_reviews (
  tenant_id uuid NOT NULL REFERENCES piyre.tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(),
  reviewer_id uuid REFERENCES piyre.users(id), status text NOT NULL CHECK(status IN ('PENDING','APPROVED','REJECTED')),
  evidence_ref text, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(tenant_id,id)
);
