import pg from 'pg';
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function reference(value: string | null) {
  if (value !== null && !uuid.test(value)) throw new Error('invalid reference');
  return value;
}
function integer(value: string | null, max: number, fallback?: number) {
  if (value === null) return fallback ?? null;
  if (!/^(0|[1-9][0-9]{0,11})$/.test(value) || BigInt(value) > BigInt(max))
    throw new Error('invalid integer');
  return value;
}
export function discoveryParameters(url: URL) {
  if (url.search.length > 4096) throw new Error('query too long');
  const p = url.searchParams;
  const allowed = new Set([
    'q',
    'merchant',
    'branch',
    'category',
    'min',
    'max',
    'available',
    'sort',
    'limit',
    'offset',
  ]);
  for (const k of p.keys())
    if (!allowed.has(k) || p.getAll(k).length !== 1) throw new Error('invalid parameter');
  const q = (p.get('q') ?? '').trim();
  const sort = p.get('sort') ?? 'name';
  const available = p.get('available') ?? 'false';
  if (
    q.length > 100 ||
    Array.from(q).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) ||
    !['name', 'price_asc', 'price_desc'].includes(sort) ||
    !['true', 'false'].includes(available)
  )
    throw new Error('invalid query');
  const lo = integer(p.get('min'), 999999999999),
    hi = integer(p.get('max'), 999999999999);
  if (lo !== null && hi !== null && BigInt(lo) > BigInt(hi)) throw new Error('invalid range');
  const limit = integer(p.get('limit'), 50, 20);
  if (limit === '0') throw new Error('invalid page size');
  return [
    q,
    reference(p.get('merchant')),
    reference(p.get('branch')),
    reference(p.get('category')),
    lo,
    hi,
    available === 'true',
    sort,
    limit,
    integer(p.get('offset'), 5000, 0),
  ];
}
let activeRequests = 0;
export function acquireDiscoverySlot() {
  if (activeRequests >= 8) return null;
  activeRequests++;
  let released = false;
  return () => {
    if (!released) {
      released = true;
      activeRequests--;
    }
  };
}
export function createDiscoveryPool(connectionString: string) {
  return new pg.Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: 1000,
    statement_timeout: 1500,
    query_timeout: 2000,
    idleTimeoutMillis: 1000,
  });
}
export async function verifyDiscoveryReader(pool: pg.Pool) {
  const r = await pool.query(
    "SELECT pg_has_role(session_user,'piyre_catalog_reader','MEMBER') AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolreplication AND NOT EXISTS(SELECT 1 FROM pg_roles other_role WHERE other_role.rolname NOT IN (session_user,'piyre_catalog_reader') AND pg_has_role(session_user,other_role.rolname,'MEMBER')) AND NOT has_table_privilege(session_user,'piyre.products','SELECT') AND NOT has_table_privilege(session_user,'piyre.discovery_rows','SELECT') AND NOT has_table_privilege(session_user,'piyre.catalog_image_pixels','SELECT') AS ok FROM pg_roles WHERE rolname=session_user",
  );
  if (r.rows[0]?.ok !== true) throw new Error('invalid reader role');
}
export async function searchDiscovery(
  pool: pg.Pool,
  params: ReturnType<typeof discoveryParameters>,
) {
  await verifyDiscoveryReader(pool);
  const r = await pool.query(
    'SELECT * FROM piyre.discover($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
    params,
  );
  return r.rows;
}
export function revalidatedResponse(
  body: string | Uint8Array,
  contentType: string,
  ifNoneMatch: string | null,
) {
  const etag = '"' + createHash('sha256').update(body).digest('hex') + '"';
  const headers = {
    'Content-Type': contentType,
    'Cache-Control': 'private, no-cache, max-age=0, must-revalidate',
    ETag: etag,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
  };
  if (ifNoneMatch === etag) return new Response(null, { status: 304, headers });
  return new Response(typeof body === 'string' ? body : new Uint8Array(body), {
    status: 200,
    headers,
  });
}
function crc32(bytes: Buffer) {
  let c = 0xffffffff;
  for (const b of bytes) {
    c ^= b;
    for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(name: string, data: Buffer) {
  const size = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  const block = Buffer.concat([Buffer.from(name, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(block));
  return Buffer.concat([size, block, crc]);
}
// Encode only RGB pixels, never serve an uploaded file/container or metadata.
export function encodeRgbPng(width: number, height: number, rgb: Buffer) {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > 512 ||
    height > 512 ||
    rgb.length !== width * height * 3
  )
    throw new Error('invalid pixels');
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++)
    rgb.copy(raw, y * (width * 3 + 1) + 1, y * width * 3, (y + 1) * width * 3);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
export async function readDiscoveryImage(pool: pg.Pool, ref: string) {
  reference(ref);
  await verifyDiscoveryReader(pool);
  const r = await pool.query<{ width: number; height: number; rgb: Buffer }>(
    'SELECT * FROM piyre.discovery_image($1)',
    [ref],
  );
  const row = r.rows[0];
  return row ? encodeRgbPng(row.width, row.height, row.rgb) : null;
}
