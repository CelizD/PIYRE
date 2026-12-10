import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';
import { loadConfig } from '@piyre/config';

export function sandboxDatabaseUrl(env: Record<string, string | undefined> = process.env): string {
  const url = loadConfig(env).databaseUrl;
  if (!url) throw new Error('DATABASE_URL required');
  const parsed = new URL(url);
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) ||
    !['/piyre_sandbox', '/piyre_sandbox_empty'].includes(parsed.pathname) ||
    parsed.search !== '' ||
    parsed.hash !== ''
  )
    throw new Error('F02 migration runner only permits explicit local sandbox databases');
  return url;
}

export async function migrate(connectionString: string, through?: string): Promise<number> {
  sandboxDatabaseUrl({ ...process.env, DATABASE_URL: connectionString });
  const directory = new URL('../migrations/', import.meta.url);
  const files = (await readdir(directory)).sort();
  if (!files.length || files.some((f) => !/^\d{4}_[a-z_]+\.sql$/.test(f)))
    throw new Error('Unexpected migration filename');
  const cutoff = through === undefined ? files.length : files.indexOf(through) + 1;
  if (cutoff === 0) throw new Error('Unknown migration target');
  const migrations = await Promise.all(
    files.slice(0, cutoff).map(async (name) => {
      const sql = await readFile(new URL(name, directory), 'utf8');
      return { name, sql, digest: createHash('sha256').update(sql).digest('hex') };
    }),
  );
  const pool = new pg.Pool({ connectionString, max: 1, connectionTimeoutMillis: 5000 });
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout = '10s'");
      await client.query('SELECT pg_advisory_xact_lock(82591021)');
      await client.query('CREATE SCHEMA IF NOT EXISTS piyre_meta');
      await client.query('REVOKE ALL ON SCHEMA piyre_meta FROM PUBLIC');
      await client.query(
        'CREATE TABLE IF NOT EXISTS piyre_meta.migrations (name text PRIMARY KEY, digest text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())',
      );
      const { rows } = await client.query<{ name: string; digest: string }>(
        'SELECT name,digest FROM piyre_meta.migrations ORDER BY name',
      );
      for (const [i, row] of rows.entries()) {
        const expected = migrations[i];
        if (!expected || row.name !== expected.name || row.digest !== expected.digest)
          throw new Error('Migration history mismatch; never rewrite applied migrations');
      }
      for (const m of migrations.slice(rows.length)) {
        await client.query(m.sql);
        await client.query('INSERT INTO piyre_meta.migrations(name,digest) VALUES($1,$2)', [
          m.name,
          m.digest,
        ]);
      }
      await client.query('COMMIT');
      return migrations.length - rows.length;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}
