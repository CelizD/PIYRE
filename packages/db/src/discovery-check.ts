import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import pg from 'pg';
import { sandboxDatabaseUrl } from './migrations';
import {
  discoveryParameters,
  searchDiscovery,
  readDiscoveryImage,
  revalidatedResponse,
  verifyDiscoveryReader,
} from './discovery';
import { GET as getDiscovery } from '../../../apps/api/app/discovery/route';
import { GET as getImage } from '../../../apps/api/app/discovery/image/route';

const target = sandboxDatabaseUrl();
const admin = new pg.Pool({ connectionString: target });
const role = 'piyre_discovery_' + randomBytes(6).toString('hex');
const secret = randomBytes(24).toString('hex');
let reader: pg.Pool | undefined;
const insert = async (sql: string, values: unknown[] = []) =>
  String((await admin.query(sql + ' RETURNING id', values)).rows[0].id);
const ref = async (table: string, id: string) =>
  String(
    (await admin.query(`SELECT public_ref FROM piyre.${table} WHERE id=$1`, [id])).rows[0]
      .public_ref,
  );
const request = (query: string, etag?: string) =>
  new Request('http://localhost/discovery' + query, {
    headers: etag ? { 'If-None-Match': etag } : {},
  });
try {
  await admin.query(
    `CREATE ROLE "${role}" LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${secret}'`,
  );
  await admin.query(`GRANT piyre_catalog_reader TO "${role}"`);
  const url = new URL(target);
  url.username = role;
  url.password = secret;
  reader = new pg.Pool({ connectionString: url.toString() });
  process.env.DISCOVERY_DATABASE_URL = url.toString();
  const user = await insert('INSERT INTO piyre.users(auth_subject) VALUES($1)', [randomUUID()]);
  const merchant = await insert(
    "INSERT INTO piyre.tenants(name,status,legal_profile_ref) VALUES('Discovery fixture','ACTIVE','PRIVATE_LEGAL')",
  );
  await admin.query(
    "INSERT INTO piyre.merchant_onboarding(tenant_id,applicant_id,registration_key,display_name,status) VALUES($1,$2,$3,'Discovery fixture','APPROVED')",
    [merchant, user, randomUUID()],
  );
  const branch = await insert(
    "INSERT INTO piyre.branches(tenant_id,name,status) VALUES($1,'Branch fixture','ACTIVE')",
    [merchant],
  );
  const weekly = JSON.stringify(
    Array.from({ length: 7 }, (_, i) => ({ day: i + 1, start: 0, end: 1440 })),
  );
  await admin.query(
    "INSERT INTO piyre.branch_configuration(tenant_id,branch_id,registration_key,initial_name,initial_timezone,weekly) VALUES($1,$2,$3,'Branch fixture','America/Tijuana',$4)",
    [merchant, branch, randomUUID(), weekly],
  );
  const category = randomUUID();
  await admin.query(
    "INSERT INTO piyre.catalog_categories(tenant_id,id,name) VALUES($1,$2,'Drinks')",
    [merchant, category],
  );
  const product = async (name: string, price: string, status: string, enabled = true) => {
    const id = await insert(
      "INSERT INTO piyre.products(tenant_id,name,description,category_id,status) VALUES($1,$2,'Discovery test',$3,$4)",
      [merchant, name, category, status],
    );
    const variant = await insert(
      "INSERT INTO piyre.variants(tenant_id,product_id,sku,label) VALUES($1,$2,$3,'Size')",
      [merchant, id, randomUUID()],
    );
    await admin.query(
      'INSERT INTO piyre.catalog_offers(tenant_id,branch_id,variant_id,enabled) VALUES($1,$2,$3,$4)',
      [merchant, branch, variant, enabled],
    );
    await admin.query(
      "INSERT INTO piyre.prices(tenant_id,branch_id,variant_id,amount_minor,currency,valid_from) VALUES($1,$2,$3,$4,'MXN',now()-interval '1 second')",
      [merchant, branch, variant, price],
    );
    await admin.query(
      'INSERT INTO piyre.stock_balances(tenant_id,branch_id,variant_id,on_hand) VALUES($1,$2,$3,5)',
      [merchant, branch, variant],
    );
    return { id, variant };
  };
  const first = await product('Cafe', '5000', 'PUBLISHED');
  const second = await product('Tea', '3000', 'PUBLISHED');
  await product('Draft', '1000', 'DRAFT');
  await product('Disabled', '1000', 'PUBLISHED', false);
  const image = await insert(
    "INSERT INTO piyre.media_assets(tenant_id,product_id,object_ref,published) VALUES($1,$2,'PRIVATE_OBJECT',true)",
    [merchant, first.id],
  );
  await admin.query(
    'INSERT INTO piyre.catalog_image_pixels(tenant_id,asset_id,width,height,rgb) VALUES($1,$2,1,1,$3)',
    [merchant, image, Buffer.from([255, 0, 0])],
  );
  const privateImage = await insert(
    "INSERT INTO piyre.media_assets(tenant_id,product_id,object_ref,published) VALUES($1,$2,'PRIVATE_HIDDEN',false)",
    [merchant, first.id],
  );
  await admin.query(
    'INSERT INTO piyre.catalog_image_pixels(tenant_id,asset_id,width,height,rgb) VALUES($1,$2,1,1,$3)',
    [merchant, privateImage, Buffer.from([0, 0, 0])],
  );
  const merchantRef = await ref('tenants', merchant),
    branchRef = await ref('branches', branch),
    categoryRef = await ref('catalog_categories', category),
    imageRef = await ref('media_assets', image);
  const query = '?merchant=' + merchantRef;
  const get = async (q: string) =>
    searchDiscovery(reader!, discoveryParameters(new URL('http://localhost/discovery' + q)));
  const rows = await get(query + '&sort=price_asc');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].amount_minor, '3000');
  assert.equal(rows[1].amount_minor, '5000');
  assert.equal(rows[1].image_ref, imageRef);
  assert.equal(rows[1].available, true);
  assert.equal((await get(query + '&q=cAfE')).length, 1);
  assert.equal(
    (await get(query + '&branch=' + branchRef + '&category=' + categoryRef + '&min=3500&max=6000'))
      .length,
    1,
  );
  assert.equal((await get(query + '&limit=1&offset=1&sort=price_desc'))[0].product_name, 'Tea');
  assert.equal((await get('?merchant=' + merchant)).length, 0);
  assert.equal((await get(query + '&q=%27%20OR%201%3D1')).length, 0);
  assert.ok(!JSON.stringify(rows).includes(merchant));
  assert.ok(!JSON.stringify(rows).includes('PRIVATE_'));
  assert.deepEqual(
    Object.keys(rows[0]).sort(),
    [
      'merchant_ref',
      'merchant_name',
      'branch_ref',
      'branch_name',
      'product_ref',
      'product_name',
      'description',
      'variant_ref',
      'variant_name',
      'category_ref',
      'category_name',
      'amount_minor',
      'currency',
      'available',
      'image_ref',
    ].sort(),
  );
  await assert.rejects(reader.query('SELECT * FROM piyre.discovery_rows'));
  await assert.rejects(reader.query('SELECT * FROM piyre.published_catalog'));
  await assert.rejects(reader.query('SELECT * FROM piyre.catalog_image_pixels'));
  await assert.rejects(verifyDiscoveryReader(admin));
  assert.throws(() => discoveryParameters(new URL('http://localhost/?limit=51')));
  assert.throws(() => discoveryParameters(new URL('http://localhost/?q=a&q=b')));
  assert.throws(() => discoveryParameters(new URL('http://localhost/?min=3&max=2')));
  assert.equal(await readDiscoveryImage(reader, await ref('media_assets', privateImage)), null);
  const png = await readDiscoveryImage(reader, imageRef);
  assert.ok(png);
  assert.deepEqual(png.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const dataSize = png.readUInt32BE(33);
  assert.deepEqual(inflateSync(png.subarray(41, 41 + dataSize)), Buffer.from([0, 255, 0, 0]));
  const http = await getDiscovery(request(query));
  assert.equal(http.status, 200);
  assert.equal(http.headers.get('cache-control'), 'private, no-cache, max-age=0, must-revalidate');
  const etag = http.headers.get('etag')!;
  assert.ok(etag);
  assert.equal((await getDiscovery(request(query, etag))).status, 304);
  const imageResponse = await getImage(request('?id=' + imageRef));
  assert.equal(imageResponse.status, 200);
  assert.equal(imageResponse.headers.get('content-type'), 'image/png');
  assert.equal((await getDiscovery(request('?limit=100'))).status, 400);
  await admin.query(
    'UPDATE piyre.stock_balances SET on_hand=0 WHERE tenant_id=$1 AND variant_id=$2',
    [merchant, second.variant],
  );
  assert.equal((await get(query + '&available=true')).length, 1);
  assert.equal((await getDiscovery(request(query, etag))).status, 200);
  await admin.query("UPDATE piyre.branches SET status='SUSPENDED' WHERE tenant_id=$1 AND id=$2", [
    merchant,
    branch,
  ]);
  assert.equal((await get(query)).length, 0);
  assert.equal(
    (await getImage(request('?id=' + imageRef, imageResponse.headers.get('etag')!))).status,
    404,
  );
  await admin.query("UPDATE piyre.branches SET status='ACTIVE' WHERE tenant_id=$1 AND id=$2", [
    merchant,
    branch,
  ]);
  await admin.query("UPDATE piyre.tenants SET status='SUSPENDED' WHERE id=$1", [merchant]);
  assert.equal((await get(query)).length, 0);
  assert.equal(await readDiscoveryImage(reader, imageRef), null);
  assert.equal(revalidatedResponse('same', 'application/json', null).status, 200);
  delete process.env.DISCOVERY_DATABASE_URL;
  assert.equal((await getDiscovery(request(query))).status, 503);
  // Bounded workload smoke, not a production SLA.
  const started = Date.now();
  await Promise.all(Array.from({ length: 20 }, () => get(query)));
  assert.ok(Date.now() - started < 15000);
  console.log(
    'PASS F04.04: opaque public IDs, search, filters, paging, role isolation, stock visibility, PNG bytes, HTTP ETag invalidation, suspension, bounded query smoke',
  );
} finally {
  delete process.env.DISCOVERY_DATABASE_URL;
  if (reader) await reader.end();
  await admin.query(`DROP ROLE IF EXISTS "${role}"`);
  await admin.end();
}
