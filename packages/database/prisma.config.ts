// Prisma configuration. Owner: ORION.
import path from 'node:path';
import { existsSync } from 'node:fs';
import { defineConfig } from 'prisma/config';

const rootEnv = path.resolve(import.meta.dirname, '..', '..', '.env');
if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);

export default defineConfig({
  schema: path.join('prisma', 'schema'),
  migrations: { path: path.join('prisma', 'migrations') },
  datasource: { url: process.env.DATABASE_URL ?? '' },
});
