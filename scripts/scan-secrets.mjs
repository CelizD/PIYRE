import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
const files = execFileSync(
  'git',
  ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
  { encoding: 'utf8' },
)
  .split('\0')
  .filter(Boolean);
const patterns = [
  /sk_(live|test)_[a-zA-Z0-9]{16,}/,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /gh[pousr]_[A-Za-z0-9]{30,}/,
];
let failed = false;
for (const file of files) {
  if (file === 'scripts/scan-secrets.mjs' || file.endsWith('.zip')) continue;
  let data;
  try {
    data = readFileSync(file, 'utf8');
  } catch {
    continue;
  }
  if (patterns.some((pattern) => pattern.test(data))) {
    console.error('Potential credential in', file);
    failed = true;
  }
}
if (failed) process.exit(1);
console.log('Basic credential pattern scan passed (not a full secret audit).');
