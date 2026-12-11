import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
if (existsSync('.env')) process.loadEnvFile('.env');
const names = ['customer', 'merchant', 'admin', 'api', 'worker'];
const children = names.map((app, i) =>
  app === 'worker'
    ? spawn(process.execPath, [resolve('apps/worker/dist/index.mjs')], {
        stdio: 'inherit',
        env: process.env,
      })
    : spawn(
        process.execPath,
        [
          resolve('apps', app, 'node_modules/next/dist/bin/next'),
          'start',
          '--hostname',
          '127.0.0.1',
          '--port',
          String(3100 + i),
        ],
        { cwd: resolve('apps', app), stdio: 'inherit', env: process.env },
      ),
);
try {
  for (let i = 0; i < names.length; i++) {
    let last;
    for (let attempt = 0; attempt < 60; attempt++) {
      try {
        const health = await fetch('http://127.0.0.1:' + (3100 + i) + '/health');
        const ready = await fetch('http://127.0.0.1:' + (3100 + i) + '/ready');
        const h = await health.json();
        const r = await ready.json();
        if (!health.ok || !ready.ok || h.mode !== 'sandbox' || r.status !== 'ready')
          throw Error('not ready');
        if (i < 4) {
          const page = await fetch('http://127.0.0.1:' + (3100 + i) + '/');
          const csp = page.headers.get('content-security-policy') ?? '';
          if (
            !page.ok ||
            !csp.includes("'strict-dynamic'") ||
            csp.includes("'unsafe-inline'") ||
            !csp.includes("'nonce-") ||
            page.headers.get('x-content-type-options') !== 'nosniff'
          )
            throw Error('security headers missing');
        }
        if (i === 3) {
          const denied = await fetch('http://127.0.0.1:3103/api/access', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          });
          if (denied.status !== 503) throw Error('HTTP auth must default disabled');
        }
        console.log('OK', names[i]);
        last = undefined;
        break;
      } catch (e) {
        last = e;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
    if (last) throw last;
  }
} finally {
  await Promise.all(
    children.map(
      (c) =>
        new Promise((resolve) => {
          if (c.exitCode !== null || c.signalCode !== null) {
            resolve();
            return;
          }
          c.once('exit', resolve);
          c.kill();
        }),
    ),
  );
}
