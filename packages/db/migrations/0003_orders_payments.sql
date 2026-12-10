CREATE TABLE piyre.carts (
  tenant_id uuid NOT NULL, branch_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES piyre.users(id), currency text NOT NULL CHECK(currency='MXN'),
  version bigint NOT NULL DEFAULT 1 CHECK(version>0), PRIMARY KEY(tenant_id,branch_id,id),
  FOREIGN KEY(tenant_id,branch_id,currency) REFERENCES piyre.branches(tenant_id,id,currency)
);
CREATE TABLE piyre.cart_lines (
  tenant_id uuid NOT NULL, branch_id uuid NOT NULL, cart_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
  variant_id uuid NOT NULL, qty integer NOT NULL CHECK(qty>0), modifier_snapshot jsonb NOT NULL DEFAULT '[]',
  PRIMARY KEY(tenant_id,branch_id,cart_id,id),
  FOREIGN KEY(tenant_id,branch_id,cart_id) REFERENCES piyre.carts(tenant_id,branch_id,id),
  FOREIGN KEY(tenant_id,variant_id) REFERENCES piyre.variants(tenant_id,id)
);
CREATE TABLE piyre.quotes (
  tenant_id uuid NOT NULL, branch_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), cart_id uuid NOT NULL,
  version bigint NOT NULL CHECK(version>0), expires_at timestamptz NOT NULL, total_minor bigint NOT NULL CHECK(total_minor>=0),
  currency text NOT NULL CHECK(currency='MXN'), PRIMARY KEY(tenant_id,branch_id,id), UNIQUE(tenant_id,branch_id,cart_id,version),
  FOREIGN KEY(tenant_id,branch_id,cart_id) REFERENCES piyre.carts(tenant_id,branch_id,id),
  FOREIGN KEY(tenant_id,branch_id,currency) REFERENCES piyre.branches(tenant_id,id,currency)
);
CREATE TABLE piyre.quote_lines (
  tenant_id uuid NOT NULL, branch_id uuid NOT NULL, quote_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
  snapshot jsonb NOT NULL, qty integer NOT NULL CHECK(qty>0), amount_minor bigint NOT NULL CHECK(amount_minor>=0),
  PRIMARY KEY(tenant_id,branch_id,quote_id,id), FOREIGN KEY(tenant_id,branch_id,quote_id) REFERENCES piyre.quotes(tenant_id,branch_id,id)
);
CREATE TABLE piyre.orders (
  tenant_id uuid NOT NULL, branch_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), quote_id uuid NOT NULL,
  customer_id uuid NOT NULL REFERENCES piyre.users(id), public_code text NOT NULL,
  state text NOT NULL DEFAULT 'PENDING_PAYMENT' CHECK(state IN ('PENDING_PAYMENT','CONFIRMED','PREPARING','READY','COLLECTED','CANCELED','CANCEL_PENDING','NO_SHOW','EXCEPTION')),
  total_minor bigint NOT NULL CHECK(total_minor>=0), currency text NOT NULL CHECK(currency='MXN'),
  version bigint NOT NULL DEFAULT 1 CHECK(version>0), created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(tenant_id,branch_id,id), UNIQUE(tenant_id,branch_id,public_code), UNIQUE(tenant_id,branch_id,quote_id),
  UNIQUE(tenant_id,branch_id,id,currency),
  FOREIGN KEY(tenant_id,branch_id,quote_id) REFERENCES piyre.quotes(tenant_id,branch_id,id),
  FOREIGN KEY(tenant_id,branch_id,currency) REFERENCES piyre.branches(tenant_id,id,currency)
);
CREATE TABLE piyre.order_lines (
  tenant_id uuid NOT NULL, branch_id uuid NOT NULL, order_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
  snapshot jsonb NOT NULL, qty integer NOT NULL CHECK(qty>0), amount_minor bigint NOT NULL CHECK(amount_minor>=0),
  PRIMARY KEY(tenant_id,branch_id,order_id,id), FOREIGN KEY(tenant_id,branch_id,order_id) REFERENCES piyre.orders(tenant_id,branch_id,id)
);
CREATE TABLE piyre.order_transitions (
  tenant_id uuid NOT NULL, branch_id uuid NOT NULL, order_id uuid NOT NULL, version bigint NOT NULL CHECK(version>0),
  from_state text NOT NULL, to_state text NOT NULL, actor_id uuid REFERENCES piyre.users(id), created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(tenant_id,branch_id,order_id,version), FOREIGN KEY(tenant_id,branch_id,order_id) REFERENCES piyre.orders(tenant_id,branch_id,id)
);
CREATE TABLE piyre.payment_attempts (
  tenant_id uuid NOT NULL, branch_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), order_id uuid NOT NULL,
  provider text NOT NULL DEFAULT 'fake', environment text NOT NULL DEFAULT 'sandbox' CHECK(environment='sandbox'),
  provider_account_ref text NOT NULL, provider_ref text, amount_minor bigint NOT NULL CHECK(amount_minor>0),
  currency text NOT NULL CHECK(currency='MXN'), status text NOT NULL CHECK(status IN ('CREATED','PENDING','CAPTURED','FAILED','CANCELED')),
  applicable boolean NOT NULL DEFAULT false CHECK(NOT applicable OR status='CAPTURED'),
  PRIMARY KEY(tenant_id,branch_id,id), UNIQUE(tenant_id,branch_id,id,currency),
  UNIQUE(provider,environment,provider_account_ref,provider_ref),
  FOREIGN KEY(tenant_id,branch_id,order_id,currency) REFERENCES piyre.orders(tenant_id,branch_id,id,currency)
);
CREATE UNIQUE INDEX payment_one_applicable ON piyre.payment_attempts(tenant_id,branch_id,order_id) WHERE applicable;
CREATE TABLE piyre.payment_events (
  tenant_id uuid NOT NULL REFERENCES piyre.tenants(id), provider text NOT NULL, environment text NOT NULL CHECK(environment='sandbox'),
  provider_account_ref text NOT NULL, event_id text NOT NULL, raw_digest text NOT NULL, received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(provider,environment,provider_account_ref,event_id)
);
CREATE TABLE piyre.refunds (
  tenant_id uuid NOT NULL, branch_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), payment_id uuid NOT NULL,
  provider_ref text, amount_minor bigint NOT NULL CHECK(amount_minor>0), currency text NOT NULL CHECK(currency='MXN'),
  state text NOT NULL CHECK(state IN ('REQUESTED','APPROVED','SUBMITTED','SUCCEEDED','FAILED','REVIEW')), reason text NOT NULL,
  PRIMARY KEY(tenant_id,branch_id,id), UNIQUE(tenant_id,branch_id,payment_id,provider_ref),
  FOREIGN KEY(tenant_id,branch_id,payment_id,currency) REFERENCES piyre.payment_attempts(tenant_id,branch_id,id,currency)
);
CREATE TABLE piyre.disputes (
  tenant_id uuid NOT NULL, branch_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), payment_id uuid NOT NULL,
  provider_ref text NOT NULL, amount_minor bigint NOT NULL CHECK(amount_minor>0), currency text NOT NULL CHECK(currency='MXN'), state text NOT NULL,
  PRIMARY KEY(tenant_id,branch_id,id), UNIQUE(tenant_id,branch_id,payment_id,provider_ref),
  FOREIGN KEY(tenant_id,branch_id,payment_id,currency) REFERENCES piyre.payment_attempts(tenant_id,branch_id,id,currency)
);
CREATE TABLE piyre.pickup_tokens (
  tenant_id uuid NOT NULL, branch_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), order_id uuid NOT NULL,
  token_hash text NOT NULL UNIQUE, expires_at timestamptz NOT NULL, consumed_at timestamptz,
  PRIMARY KEY(tenant_id,branch_id,id), FOREIGN KEY(tenant_id,branch_id,order_id) REFERENCES piyre.orders(tenant_id,branch_id,id)
);
CREATE TABLE piyre.pickup_attempts (
  tenant_id uuid NOT NULL, branch_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), order_id uuid NOT NULL,
  result text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(tenant_id,branch_id,id), FOREIGN KEY(tenant_id,branch_id,order_id) REFERENCES piyre.orders(tenant_id,branch_id,id)
);
CREATE TABLE piyre.handover_receipts (
  tenant_id uuid NOT NULL, branch_id uuid NOT NULL, order_id uuid NOT NULL, actor_id uuid NOT NULL REFERENCES piyre.users(id),
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(tenant_id,branch_id,order_id),
  FOREIGN KEY(tenant_id,branch_id,order_id) REFERENCES piyre.orders(tenant_id,branch_id,id)
);
