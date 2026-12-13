import pg from 'pg';
export function createPool(connectionString: string) {
  return new pg.Pool({
    connectionString,
    max: 3,
    connectionTimeoutMillis: 1000,
    query_timeout: 1000,
    idleTimeoutMillis: 5000,
  });
}
export async function databaseReady(connectionString: string | undefined): Promise<boolean> {
  if (!connectionString) return false;
  const pool = createPool(connectionString);
  try {
    await pool.query('select 1');
    return true;
  } catch {
    return false;
  } finally {
    await pool.end();
  }
}

export {
  acquireDiscoverySlot,
  createDiscoveryPool,
  discoveryParameters,
  searchDiscovery,
  revalidatedResponse,
  readDiscoveryImage,
} from './discovery.ts';

export { FinancialOnboarding, FakePspOnboarding } from './financial-onboarding.ts';
