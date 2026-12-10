import { existsSync } from 'node:fs';
import { migrate, sandboxDatabaseUrl } from './migrations';
if (existsSync('.env')) process.loadEnvFile('.env');
console.log('Migrations applied:', await migrate(sandboxDatabaseUrl()));
