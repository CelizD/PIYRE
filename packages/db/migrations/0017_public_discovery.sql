-- F04.04: public aliases are independent of tenant/storage/internal keys.
ALTER TABLE piyre.tenants ADD COLUMN public_ref uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE;
ALTER TABLE piyre.branches ADD COLUMN public_ref uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE;
ALTER TABLE piyre.products ADD COLUMN public_ref uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE;
ALTER TABLE piyre.variants ADD COLUMN public_ref uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE;
ALTER TABLE piyre.catalog_categories ADD COLUMN public_ref uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE;
ALTER TABLE piyre.media_assets ADD COLUMN public_ref uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE;
-- Do not expose the historical internal projection to any runtime reader.
REVOKE SELECT ON piyre.published_catalog FROM piyre_catalog_reader,piyre_actor;
CREATE TABLE piyre.catalog_image_pixels(
 tenant_id uuid NOT NULL, asset_id uuid NOT NULL,
 width integer NOT NULL CHECK(width BETWEEN 1 AND 512),
 height integer NOT NULL CHECK(height BETWEEN 1 AND 512),
 rgb bytea NOT NULL CHECK(octet_length(rgb)=width*height*3),
 PRIMARY KEY(tenant_id,asset_id),
 FOREIGN KEY(tenant_id,asset_id) REFERENCES piyre.media_assets(tenant_id,id)
);
ALTER TABLE piyre.catalog_image_pixels ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON piyre.catalog_image_pixels FROM PUBLIC,piyre_actor,piyre_catalog_reader,piyre_request_broker;
CREATE INDEX discovery_offer_enabled ON piyre.catalog_offers(tenant_id,variant_id,branch_id) WHERE enabled;
CREATE INDEX discovery_price_current ON piyre.prices(tenant_id,branch_id,variant_id,valid_from DESC) WHERE valid_until IS NULL;
CREATE INDEX discovery_product_category ON piyre.products(tenant_id,category_id,id) WHERE status='PUBLISHED';
-- Private projection, read in a single DB statement. No stock quantities, SKU, internal IDs or storage paths.
CREATE VIEW piyre.discovery_rows WITH (security_barrier=true) AS
 SELECT t.public_ref AS merchant_ref,t.name AS merchant_name,b.public_ref AS branch_ref,b.name AS branch_name,
 p.public_ref AS product_ref,p.name AS product_name,p.description,v.public_ref AS variant_ref,v.label AS variant_name,
 c.public_ref AS category_ref,c.name AS category_name,pc.public_ref AS parent_ref,
 pr.amount_minor,pr.currency,
 (coalesce(sb.on_hand>sb.reserved,false) AND piyre_authz.branch_open_at(t.id,b.id,statement_timestamp())) AS available,
 (SELECT m.public_ref FROM piyre.media_assets m JOIN piyre.catalog_image_pixels px ON (px.tenant_id,px.asset_id)=(m.tenant_id,m.id)
  WHERE m.tenant_id=t.id AND m.product_id=p.id AND m.published ORDER BY m.public_ref LIMIT 1) AS image_ref
 FROM piyre.tenants t JOIN piyre.merchant_onboarding mo ON mo.tenant_id=t.id AND mo.status='APPROVED'
 JOIN piyre.products p ON p.tenant_id=t.id AND p.status='PUBLISHED'
 JOIN piyre.catalog_categories c ON (c.tenant_id,c.id)=(p.tenant_id,p.category_id) AND NOT c.archived
 LEFT JOIN piyre.catalog_categories pc ON (pc.tenant_id,pc.id)=(c.tenant_id,c.parent_id)
 JOIN piyre.variants v ON (v.tenant_id,v.product_id)=(p.tenant_id,p.id) AND v.status='ACTIVE'
 JOIN piyre.catalog_offers o ON (o.tenant_id,o.variant_id)=(v.tenant_id,v.id) AND o.enabled
 JOIN piyre.branches b ON (b.tenant_id,b.id)=(o.tenant_id,o.branch_id) AND b.status='ACTIVE'
 JOIN piyre.branch_configuration bc ON (bc.tenant_id,bc.branch_id)=(b.tenant_id,b.id)
 JOIN LATERAL (SELECT x.amount_minor,x.currency FROM piyre.prices x WHERE (x.tenant_id,x.branch_id,x.variant_id)=(o.tenant_id,o.branch_id,o.variant_id)
  AND x.valid_from<=statement_timestamp() AND x.valid_until IS NULL ORDER BY x.valid_from DESC LIMIT 1) pr ON true
 LEFT JOIN piyre.stock_balances sb ON (sb.tenant_id,sb.branch_id,sb.variant_id)=(o.tenant_id,o.branch_id,o.variant_id)
 WHERE t.status='ACTIVE' AND (pc.id IS NULL OR NOT pc.archived);
REVOKE ALL ON piyre.discovery_rows FROM PUBLIC,piyre_actor,piyre_catalog_reader,piyre_request_broker;
CREATE FUNCTION piyre.discover(q text,merchant uuid,branch uuid,category uuid,minimum bigint,maximum bigint,only_available boolean,sort_mode text,page_size integer,page_offset integer)
RETURNS TABLE(merchant_ref uuid,merchant_name text,branch_ref uuid,branch_name text,product_ref uuid,product_name text,description text,variant_ref uuid,variant_name text,category_ref uuid,category_name text,amount_minor text,currency text,available boolean,image_ref uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF q IS NULL OR length(q)>100 OR q ~ '[[:cntrl:]]' OR sort_mode IS NULL OR sort_mode NOT IN ('name','price_asc','price_desc')
 OR page_size IS NULL OR page_size NOT BETWEEN 1 AND 50 OR page_offset IS NULL OR page_offset NOT BETWEEN 0 AND 5000
 OR only_available IS NULL OR (minimum IS NOT NULL AND minimum NOT BETWEEN 0 AND 999999999999)
 OR (maximum IS NOT NULL AND maximum NOT BETWEEN 0 AND 999999999999) OR (minimum IS NOT NULL AND maximum IS NOT NULL AND minimum>maximum)
 THEN RAISE EXCEPTION 'invalid discovery query' USING ERRCODE='22023'; END IF;
 RETURN QUERY SELECT r.merchant_ref,r.merchant_name,r.branch_ref,r.branch_name,r.product_ref,r.product_name,r.description,r.variant_ref,r.variant_name,r.category_ref,r.category_name,r.amount_minor::text,r.currency,r.available,r.image_ref
 FROM piyre.discovery_rows r
 WHERE (q='' OR strpos(lower(concat_ws(' ',r.product_name,r.description,r.variant_name,r.merchant_name,r.branch_name,r.category_name)),lower(q))>0)
 AND (merchant IS NULL OR r.merchant_ref=merchant) AND (branch IS NULL OR r.branch_ref=branch)
 AND (category IS NULL OR r.category_ref=category OR r.parent_ref=category) AND (minimum IS NULL OR r.amount_minor>=minimum)
 AND (maximum IS NULL OR r.amount_minor<=maximum) AND (NOT only_available OR r.available)
 ORDER BY CASE WHEN sort_mode='price_asc' THEN r.amount_minor END ASC,
 CASE WHEN sort_mode='price_desc' THEN r.amount_minor END DESC,
 lower(r.product_name) COLLATE "C",r.product_ref,r.variant_ref,r.branch_ref
 LIMIT page_size OFFSET page_offset;
END $$;
-- Only owner can attach bounded raw RGB pixels to an existing media record. Immutable bytes; replace by a new asset.
CREATE FUNCTION piyre_authz.store_catalog_pixels(t uuid,m uuid,w integer,h integer,pixels bytea) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a uuid:=piyre_authz.branch_owner(t); inserted integer;
BEGIN
 IF w IS NULL OR h IS NULL OR w NOT BETWEEN 1 AND 512 OR h NOT BETWEEN 1 AND 512 OR pixels IS NULL OR octet_length(pixels)<>w*h*3
 OR NOT EXISTS(SELECT 1 FROM piyre.media_assets x JOIN piyre.products p ON (p.tenant_id,p.id)=(x.tenant_id,x.product_id) WHERE x.tenant_id=t AND x.id=m AND p.status<>'ARCHIVED' AND p.category_id IS NOT NULL)
 THEN RAISE EXCEPTION 'invalid image'; END IF;
 INSERT INTO piyre.catalog_image_pixels(tenant_id,asset_id,width,height,rgb) VALUES(t,m,w,h,pixels)
 ON CONFLICT(tenant_id,asset_id) DO NOTHING;
 GET DIAGNOSTICS inserted=ROW_COUNT;
 IF NOT EXISTS(SELECT 1 FROM piyre.catalog_image_pixels x WHERE x.tenant_id=t AND x.asset_id=m AND x.width=w AND x.height=h AND x.rgb=pixels)
 THEN RAISE EXCEPTION 'immutable image'; END IF;
 IF inserted=1 THEN
  INSERT INTO piyre.audit_events(tenant_id,actor_id,action,target_ref,correlation_id) VALUES(t,a,'catalog.image_stored',m::text,gen_random_uuid());
 END IF;
END $$;
CREATE FUNCTION piyre.discovery_image(ref uuid) RETURNS TABLE(width integer,height integer,rgb bytea)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT px.width,px.height,px.rgb FROM piyre.catalog_image_pixels px
 JOIN piyre.media_assets m ON (m.tenant_id,m.id)=(px.tenant_id,px.asset_id)
 JOIN piyre.products p ON (p.tenant_id,p.id)=(m.tenant_id,m.product_id)
 WHERE m.public_ref=ref AND m.published AND EXISTS(SELECT 1 FROM piyre.discovery_rows r WHERE r.product_ref=p.public_ref)
$$;
REVOKE ALL ON FUNCTION piyre.discover(text,uuid,uuid,uuid,bigint,bigint,boolean,text,integer,integer),piyre.discovery_image(uuid),piyre_authz.store_catalog_pixels(uuid,uuid,integer,integer,bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION piyre.discover(text,uuid,uuid,uuid,bigint,bigint,boolean,text,integer,integer),piyre.discovery_image(uuid) TO piyre_catalog_reader,piyre_actor;
GRANT EXECUTE ON FUNCTION piyre_authz.store_catalog_pixels(uuid,uuid,integer,integer,bytea) TO piyre_request_broker;
