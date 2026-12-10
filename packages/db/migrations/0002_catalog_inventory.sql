CREATE TABLE piyre.products (
  tenant_id uuid NOT NULL REFERENCES piyre.tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL, status text NOT NULL DEFAULT 'DRAFT' CHECK(status IN ('DRAFT','PUBLISHED','ARCHIVED')),
  version bigint NOT NULL DEFAULT 1 CHECK(version>0), created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(tenant_id,id)
);
CREATE TABLE piyre.variants (
  tenant_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), product_id uuid NOT NULL,
  sku text NOT NULL, status text NOT NULL DEFAULT 'ACTIVE' CHECK(status IN ('ACTIVE','ARCHIVED')),
  PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,sku), FOREIGN KEY(tenant_id,product_id) REFERENCES piyre.products(tenant_id,id)
);
CREATE TABLE piyre.modifiers (
  tenant_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), product_id uuid NOT NULL,
  name text NOT NULL, amount_minor bigint NOT NULL CHECK(amount_minor>=0), PRIMARY KEY(tenant_id,id),
  FOREIGN KEY(tenant_id,product_id) REFERENCES piyre.products(tenant_id,id)
);
CREATE TABLE piyre.prices (
  tenant_id uuid NOT NULL, branch_id uuid NOT NULL, variant_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
  amount_minor bigint NOT NULL CHECK(amount_minor>=0), currency text NOT NULL CHECK(currency='MXN'),
  valid_from timestamptz NOT NULL, valid_until timestamptz CHECK(valid_until>valid_from),
  PRIMARY KEY(tenant_id,branch_id,id), UNIQUE(tenant_id,branch_id,variant_id,valid_from),
  FOREIGN KEY(tenant_id,branch_id,currency) REFERENCES piyre.branches(tenant_id,id,currency),
  FOREIGN KEY(tenant_id,variant_id) REFERENCES piyre.variants(tenant_id,id)
);
CREATE TABLE piyre.media_assets (
  tenant_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), product_id uuid NOT NULL, object_ref text NOT NULL,
  PRIMARY KEY(tenant_id,id), FOREIGN KEY(tenant_id,product_id) REFERENCES piyre.products(tenant_id,id)
);
CREATE TABLE piyre.catalog_versions (
  tenant_id uuid NOT NULL REFERENCES piyre.tenants(id), version bigint NOT NULL CHECK(version>0),
  snapshot jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(tenant_id,version)
);
CREATE TABLE piyre.stock_balances (
  tenant_id uuid NOT NULL, branch_id uuid NOT NULL, variant_id uuid NOT NULL,
  on_hand integer NOT NULL DEFAULT 0, reserved integer NOT NULL DEFAULT 0,
  version bigint NOT NULL DEFAULT 1 CHECK(version>0), CHECK(on_hand>=reserved AND reserved>=0),
  PRIMARY KEY(tenant_id,branch_id,variant_id),
  FOREIGN KEY(tenant_id,branch_id) REFERENCES piyre.branches(tenant_id,id),
  FOREIGN KEY(tenant_id,variant_id) REFERENCES piyre.variants(tenant_id,id)
);
CREATE TABLE piyre.stock_movements (
  tenant_id uuid NOT NULL, branch_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), variant_id uuid NOT NULL,
  delta integer NOT NULL, reserved_delta integer NOT NULL DEFAULT 0, reason text NOT NULL, source_ref text NOT NULL,
  CHECK(delta<>0 OR reserved_delta<>0), created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(tenant_id,branch_id,id), UNIQUE(tenant_id,branch_id,variant_id,source_ref),
  FOREIGN KEY(tenant_id,branch_id,variant_id) REFERENCES piyre.stock_balances(tenant_id,branch_id,variant_id)
);
CREATE TABLE piyre.inventory_reservations (
  tenant_id uuid NOT NULL, branch_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES piyre.users(id), expires_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK(status IN ('ACTIVE','CONSUMED','EXPIRED','RELEASED')),
  version bigint NOT NULL DEFAULT 1 CHECK(version>0), PRIMARY KEY(tenant_id,branch_id,id),
  FOREIGN KEY(tenant_id,branch_id) REFERENCES piyre.branches(tenant_id,id)
);
CREATE TABLE piyre.reservation_lines (
  tenant_id uuid NOT NULL, branch_id uuid NOT NULL, reservation_id uuid NOT NULL, variant_id uuid NOT NULL, qty integer NOT NULL CHECK(qty>0),
  PRIMARY KEY(tenant_id,branch_id,reservation_id,variant_id),
  FOREIGN KEY(tenant_id,branch_id,reservation_id) REFERENCES piyre.inventory_reservations(tenant_id,branch_id,id),
  FOREIGN KEY(tenant_id,branch_id,variant_id) REFERENCES piyre.stock_balances(tenant_id,branch_id,variant_id)
);
CREATE TABLE piyre.business_hours (
  tenant_id uuid NOT NULL, branch_id uuid NOT NULL, weekday smallint NOT NULL CHECK(weekday BETWEEN 0 AND 6),
  opens_at time NOT NULL, closes_at time NOT NULL CHECK(closes_at>opens_at),
  PRIMARY KEY(tenant_id,branch_id,weekday,opens_at), FOREIGN KEY(tenant_id,branch_id) REFERENCES piyre.branches(tenant_id,id)
);
CREATE TABLE piyre.closures (
  tenant_id uuid NOT NULL, branch_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
  start_at timestamptz NOT NULL, end_at timestamptz NOT NULL CHECK(end_at>start_at), reason text NOT NULL,
  PRIMARY KEY(tenant_id,branch_id,id), FOREIGN KEY(tenant_id,branch_id) REFERENCES piyre.branches(tenant_id,id)
);
CREATE TABLE piyre.pickup_slots (
  tenant_id uuid NOT NULL, branch_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
  start_at timestamptz NOT NULL, end_at timestamptz NOT NULL CHECK(end_at>start_at),
  capacity integer NOT NULL CHECK(capacity>=0), reserved integer NOT NULL DEFAULT 0 CHECK(reserved>=0),
  booked integer NOT NULL DEFAULT 0 CHECK(booked>=0), version bigint NOT NULL DEFAULT 1 CHECK(version>0),
  CHECK(reserved::bigint+booked::bigint<=capacity), PRIMARY KEY(tenant_id,branch_id,id),
  UNIQUE(tenant_id,branch_id,start_at,end_at), FOREIGN KEY(tenant_id,branch_id) REFERENCES piyre.branches(tenant_id,id)
);
CREATE TABLE piyre.slot_reservations (
  tenant_id uuid NOT NULL, branch_id uuid NOT NULL, reservation_id uuid NOT NULL, slot_id uuid NOT NULL,
  status text NOT NULL CHECK(status IN ('ACTIVE','CONSUMED','EXPIRED','RELEASED')),
  PRIMARY KEY(tenant_id,branch_id,reservation_id),
  FOREIGN KEY(tenant_id,branch_id,reservation_id) REFERENCES piyre.inventory_reservations(tenant_id,branch_id,id),
  FOREIGN KEY(tenant_id,branch_id,slot_id) REFERENCES piyre.pickup_slots(tenant_id,branch_id,id)
);
