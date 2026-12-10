import { createServer } from 'node:http';
import { loadConfig } from '@piyre/config';
import { databaseReady } from '@piyre/db';
import { health, readiness } from '@piyre/observability';
const config = loadConfig();
const server = createServer(async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') {
    res.statusCode = 405;
    res.end(JSON.stringify({ error: 'METHOD_NOT_ALLOWED' }));
    return;
  }
  if (req.url === '/health') {
    res.end(JSON.stringify(health('worker')));
    return;
  }
  if (req.url === '/ready') {
    const ok = await databaseReady(config.databaseUrl);
    res.statusCode = ok ? 200 : 503;
    res.end(JSON.stringify(readiness('worker', ok)));
    return;
  }
  res.statusCode = 404;
  res.end(JSON.stringify({ error: 'NOT_FOUND' }));
});
server.listen(3104, '127.0.0.1');
for (const signal of ['SIGTERM', 'SIGINT'] as const)
  process.once(signal, () => server.close(() => process.exit(0)));
