import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
const pm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
const raw = execFileSync(pm, ['list', '-r', '--depth', 'Infinity', '--json'], {
  encoding: 'utf8',
  maxBuffer: 32 * 1024 * 1024,
  shell: process.platform === 'win32',
});
const roots = JSON.parse(raw);
const components = new Map();
function visit(item) {
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies'])
    for (const [name, dep] of Object.entries(item[field] ?? {})) {
      if (dep.version && !dep.version.startsWith('link:'))
        components.set(name + '@' + dep.version, {
          type: 'library',
          name,
          version: dep.version,
          'bom-ref': name + '@' + dep.version,
        });
      visit(dep);
    }
}
for (const root of roots) visit(root);
mkdirSync('artifacts', { recursive: true });
writeFileSync(
  'artifacts/sbom.cdx.json',
  JSON.stringify(
    {
      bomFormat: 'CycloneDX',
      specVersion: '1.6',
      version: 1,
      metadata: { component: { type: 'application', name: 'PIYRE', version: '0.1.0' } },
      components: [...components.values()].sort((a, b) => a['bom-ref'].localeCompare(b['bom-ref'])),
    },
    null,
    2,
  ) + '\n',
);
writeFileSync('artifacts/dependency-inventory.json', raw);
const licenses = execFileSync(pm, ['licenses', 'list', '--json'], {
  encoding: 'utf8',
  maxBuffer: 32 * 1024 * 1024,
  shell: process.platform === 'win32',
});
JSON.parse(licenses);
writeFileSync('artifacts/licenses.json', licenses);
console.log('SBOM components:', components.size);
