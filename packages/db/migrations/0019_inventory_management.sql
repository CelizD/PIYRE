-- F05.01: audited local / synthetic exclusive allocations. No monetary writes.
ALTER TABLE piyre.stock_balances ADD COLUMN source_mode text NOT NULL DEFAULT 'LOCAL',
 ADD COLUMN assignment_ref uuid,
 ADD CONSTRAINT stock_source_mode_check CHECK ((source_mode='LOCAL' AND assignment_ref IS NULL)
 OR (source_mode='ASSIGNED' AND assignment_ref IS NOT NULL));
CREATE UNIQUE INDEX stock_assignment_unique ON piyre.stock_balances(tenant_id,assignment_ref) WHERE assignment_ref IS NOT NULL;

CREATE FUNCTION piyre.guard_stock_source() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF (NEW.tenant_id,NEW.branch_id,NEW.variant_id,NEW.source_mode,NEW.assignment_ref)
 IS DISTINCT FROM (OLD.tenant_id,OLD.branch_id,OLD.variant_id,OLD.source_mode,OLD.assignment_ref)
 THEN RAISE EXCEPTION 'stock source immutable' USING ERRCODE='55000'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER stock_source_immutable BEFORE UPDATE ON piyre.stock_balances
 FOR EACH ROW EXECUTE FUNCTION piyre.guard_stock_source();
CREATE TRIGGER stock_movements_immutable BEFORE UPDATE OR DELETE ON piyre.stock_movements
 FOR EACH ROW EXECUTE FUNCTION piyre.reject_history_change();
REVOKE ALL ON FUNCTION piyre.guard_stock_source() FROM PUBLIC;

CREATE TABLE piyre.inventory_adjustments (
 tenant_id uuid NOT NULL, actor_id uuid NOT NULL REFERENCES piyre.users(id), request_key uuid NOT NULL,
 branch_id uuid NOT NULL, variant_id uuid NOT NULL, movement_id uuid NOT NULL,
 expected_version bigint NOT NULL CHECK(expected_version>=0),
 result_version bigint NOT NULL CHECK(result_version>0),
 delta integer NOT NULL CHECK(delta<>0),
 reason text NOT NULL CHECK(reason IN ('RECEIPT','DAMAGE','COUNT_CORRECTION','ASSIGNMENT_INCREASE','ASSIGNMENT_DECREASE')),
 evidence_ref uuid NOT NULL, source_mode text NOT NULL, assignment_ref uuid,
 previous_on_hand integer NOT NULL, result_on_hand integer NOT NULL, result_reserved integer NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,actor_id,request_key),
 UNIQUE(tenant_id,branch_id,movement_id),
 UNIQUE(tenant_id,branch_id,variant_id,result_version),
 FOREIGN KEY(tenant_id,branch_id,variant_id) REFERENCES piyre.stock_balances(tenant_id,branch_id,variant_id),
 FOREIGN KEY(tenant_id,branch_id,movement_id) REFERENCES piyre.stock_movements(tenant_id,branch_id,id),
 CHECK(result_version=expected_version+1),
 CHECK(previous_on_hand>=0 AND result_on_hand>=result_reserved AND result_reserved>=0 AND previous_on_hand>=result_reserved),
 CHECK(result_on_hand::bigint=previous_on_hand::bigint+delta::bigint),
 CHECK((source_mode='LOCAL' AND assignment_ref IS NULL) OR (source_mode='ASSIGNED' AND assignment_ref IS NOT NULL))
);
ALTER TABLE piyre.inventory_adjustments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON piyre.inventory_adjustments FROM PUBLIC,piyre_actor,piyre_request_broker,
 piyre_catalog_reader,piyre_identity_service,piyre_session_service,piyre_fake_psp_service;
CREATE TRIGGER inventory_adjustments_immutable BEFORE UPDATE OR DELETE ON piyre.inventory_adjustments
 FOR EACH ROW EXECUTE FUNCTION piyre.reject_history_change();
CREATE INDEX stock_history_page ON piyre.stock_movements(tenant_id,branch_id,variant_id,created_at DESC,id DESC);

-- Active merchant and branch, exact membership/grant; no actor IDs supplied by client.
CREATE FUNCTION piyre_authz.inventory_actor(t uuid,b uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a uuid:=piyre_authz.onboarding_actor();
BEGIN
 PERFORM 1 FROM piyre.tenants n JOIN piyre.merchant_onboarding m ON m.tenant_id=n.id
  WHERE n.id=t AND n.status='ACTIVE' AND m.status='APPROVED' FOR SHARE OF n;
 IF NOT FOUND THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 PERFORM 1 FROM piyre.branches WHERE tenant_id=t AND id=b AND status='ACTIVE' FOR SHARE;
 IF NOT FOUND OR NOT piyre_authz.branch_role(t,b,ARRAY['OWNER','MANAGER']) THEN RAISE EXCEPTION 'denied' USING ERRCODE='42501'; END IF;
 RETURN a;
END $$;

CREATE FUNCTION piyre_authz.adjust_inventory(t uuid,b uuid,i uuid,k uuid,expected bigint,change integer,why text,evidence uuid,mode text,assignment uuid)
RETURNS TABLE(movement_id uuid,result_version bigint,on_hand integer,reserved integer,available integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a uuid:=piyre_authz.inventory_actor(t,b); s piyre.stock_balances%ROWTYPE;
 old piyre.inventory_adjustments%ROWTYPE; mid uuid; prior integer; next_qty bigint; v bigint; ref text;
BEGIN
 IF i IS NULL OR k IS NULL OR evidence IS NULL OR expected IS NULL OR expected<0 OR expected>=9223372036854775807
 OR change IS NULL OR change=0 OR mode IS NULL OR mode NOT IN ('LOCAL','ASSIGNED') OR why IS NULL
 OR (mode='LOCAL' AND (assignment IS NOT NULL OR why NOT IN ('RECEIPT','DAMAGE','COUNT_CORRECTION')
 OR (why='RECEIPT' AND change<0) OR (why='DAMAGE' AND change>0)))
 OR (mode='ASSIGNED' AND (assignment IS NULL OR NOT piyre_authz.tenant_role(t,ARRAY['OWNER'])
 OR why NOT IN ('ASSIGNMENT_INCREASE','ASSIGNMENT_DECREASE')
 OR (why='ASSIGNMENT_INCREASE' AND change<0) OR (why='ASSIGNMENT_DECREASE' AND change>0)))
 THEN RAISE EXCEPTION 'invalid adjustment' USING ERRCODE='22023'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('inventory:'||t::text||':'||a::text||':'||k::text,0));
 SELECT * INTO old FROM piyre.inventory_adjustments x WHERE x.tenant_id=t AND x.actor_id=a AND x.request_key=k;
 IF FOUND THEN
  IF (old.branch_id,old.variant_id,old.expected_version,old.delta,old.reason,old.evidence_ref,old.source_mode,old.assignment_ref)
   IS DISTINCT FROM (b,i,expected,change,why,evidence,mode,assignment)
  THEN RAISE EXCEPTION 'idempotency conflict' USING ERRCODE='23505'; END IF;
  RETURN QUERY SELECT old.movement_id,old.result_version,old.result_on_hand,old.result_reserved,old.result_on_hand-old.result_reserved; RETURN;
 END IF;
 -- Catalog mutation locks the tenant FOR UPDATE. The shared tenant lock makes the catalog check stable.
 IF NOT EXISTS(SELECT 1 FROM piyre.variants va JOIN piyre.products p ON (p.tenant_id,p.id)=(va.tenant_id,va.product_id)
  WHERE va.tenant_id=t AND va.id=i AND va.status='ACTIVE' AND p.status<>'ARCHIVED' AND p.category_id IS NOT NULL)
 THEN RAISE EXCEPTION 'variant unavailable' USING ERRCODE='42501'; END IF;
 IF expected=0 THEN
  IF change<1 THEN RAISE EXCEPTION 'invalid opening stock'; END IF;
  INSERT INTO piyre.stock_balances(tenant_id,branch_id,variant_id,on_hand,source_mode,assignment_ref)
   VALUES(t,b,i,change,mode,assignment) ON CONFLICT(tenant_id,branch_id,variant_id) DO NOTHING RETURNING * INTO s;
  IF NOT FOUND THEN RAISE EXCEPTION 'version conflict' USING ERRCODE='40001'; END IF;
  prior:=0;
 ELSE
  SELECT * INTO STRICT s FROM piyre.stock_balances x WHERE x.tenant_id=t AND x.branch_id=b AND x.variant_id=i FOR UPDATE;
  IF s.version<>expected OR (s.source_mode,s.assignment_ref) IS DISTINCT FROM (mode,assignment)
   THEN RAISE EXCEPTION 'version or source conflict' USING ERRCODE='40001'; END IF;
  prior:=s.on_hand;
  next_qty:=prior::bigint+change::bigint;
  IF next_qty<s.reserved OR next_qty>2147483647 THEN RAISE EXCEPTION 'stock bounds' USING ERRCODE='23514'; END IF;
  UPDATE piyre.stock_balances x SET on_hand=next_qty::integer,version=x.version+1
   WHERE x.tenant_id=t AND x.branch_id=b AND x.variant_id=i RETURNING * INTO s;
 END IF;
 v:=s.version;
 ref:='inventory:'||a::text||':'||k::text;
 INSERT INTO piyre.stock_movements(tenant_id,branch_id,variant_id,delta,reserved_delta,reason,source_ref)
 VALUES(t,b,i,change,0,why,ref) RETURNING id INTO mid;
 INSERT INTO piyre.inventory_adjustments(tenant_id,actor_id,request_key,branch_id,variant_id,movement_id,expected_version,result_version,delta,reason,evidence_ref,source_mode,assignment_ref,previous_on_hand,result_on_hand,result_reserved)
 VALUES(t,a,k,b,i,mid,expected,v,change,why,evidence,mode,assignment,prior,s.on_hand,s.reserved);
 INSERT INTO piyre.audit_events(tenant_id,actor_id,action,target_ref,correlation_id) VALUES(t,a,'inventory.adjusted',mid::text,k);
 RETURN QUERY SELECT mid,v,s.on_hand,s.reserved,s.on_hand-s.reserved;
END $$;

-- Bounded keyset history; cursor is a movement UUID scoped to this exact position.
CREATE FUNCTION piyre_authz.read_inventory(t uuid,b uuid,i uuid,lim integer,before_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a uuid:=piyre_authz.inventory_actor(t,b); s piyre.stock_balances%ROWTYPE; cursor_time timestamptz; history jsonb;
BEGIN
 IF i IS NULL OR lim IS NULL OR lim NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION 'invalid request'; END IF;
 SELECT * INTO STRICT s FROM piyre.stock_balances x WHERE x.tenant_id=t AND x.branch_id=b AND x.variant_id=i FOR SHARE;
 IF before_id IS NOT NULL THEN
  SELECT m.created_at INTO STRICT cursor_time FROM piyre.stock_movements m WHERE (m.tenant_id,m.branch_id,m.variant_id,m.id)=(t,b,i,before_id);
 END IF;
 SELECT coalesce(jsonb_agg(to_jsonb(q) ORDER BY q.created_at DESC,q.id DESC),'[]'::jsonb) INTO history
 FROM (SELECT m.id,m.created_at,m.delta,m.reserved_delta,m.reason,a1.actor_id,a1.evidence_ref,
   a1.expected_version::text,a1.result_version::text,a1.previous_on_hand,a1.result_on_hand,a1.result_reserved
 FROM piyre.stock_movements m LEFT JOIN piyre.inventory_adjustments a1 ON (a1.tenant_id,a1.branch_id,a1.movement_id)=(m.tenant_id,m.branch_id,m.id)
 WHERE (m.tenant_id,m.branch_id,m.variant_id)=(t,b,i) AND (before_id IS NULL OR (m.created_at,m.id)<(cursor_time,before_id))
 ORDER BY m.created_at DESC,m.id DESC LIMIT lim) q;
 RETURN jsonb_build_object('variant',i,'branch',b,'onHand',s.on_hand,'reserved',s.reserved,'available',s.on_hand-s.reserved,
 'version',s.version::text,'source',s.source_mode,'assignment',s.assignment_ref,'movements',history,
 'nextCursor',CASE WHEN jsonb_array_length(history)=lim THEN history->(lim-1)->>'id' ELSE NULL END);
END $$;
REVOKE ALL ON FUNCTION piyre_authz.inventory_actor(uuid,uuid),
 piyre_authz.adjust_inventory(uuid,uuid,uuid,uuid,bigint,integer,text,uuid,text,uuid),
 piyre_authz.read_inventory(uuid,uuid,uuid,integer,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION piyre_authz.adjust_inventory(uuid,uuid,uuid,uuid,bigint,integer,text,uuid,text,uuid),
 piyre_authz.read_inventory(uuid,uuid,uuid,integer,uuid) TO piyre_request_broker;
