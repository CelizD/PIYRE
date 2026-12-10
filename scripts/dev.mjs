import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
if (existsSync('.env')) process.loadEnvFile('.env');
const pm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
const children = ['customer', 'merchant', 'admin', 'api', 'worker'].map((app) =>
  spawn(pm, ['--filter', '@piyre/' + app, 'dev'], {
    stdio: 'inherit',
    env: process.env,
    shell: process.platform === 'win32',
  }),
);
let stopping = false;
function stop(code) {
  if (stopping) return;
  stopping = true;
  for (const c of children) c.kill();
  process.exitCode = code;
}
for (const c of children) {
  c.on('exit', (code) => stop(code ?? 1));
  c.on('error', () => stop(1));
}
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
