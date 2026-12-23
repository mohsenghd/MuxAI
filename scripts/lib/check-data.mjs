// Direct PostgreSQL and Redis reachability check for verify.ps1. Reads DATABASE_URL/REDIS_URL
// from the environment and never prints them.
import { createRequire } from 'node:module';

const require = createRequire(new URL('../../package.json', import.meta.url));
const { Client } = require('pg');
const { Redis } = require('ioredis');
let failed = false;

async function check(name, fn) {
  const started = performance.now();
  try {
    const detail = await fn();
    console.log(`${name} ok ${Math.round(performance.now() - started)}ms ${detail}`);
  } catch (error) {
    failed = true;
    console.log(`${name} FAIL ${error.code ?? error.name}`);
  }
}

await check('postgresql', async () => {
  const client = new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 5000 });
  await client.connect();
  try {
    const { rows } = await client.query('SHOW server_version');
    return `server ${rows[0].server_version}`;
  } finally {
    await client.end();
  }
});

await check('redis', async () => {
  const redis = new Redis(process.env.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null });
  redis.on('error', () => {});
  try {
    await redis.connect();
    return await redis.ping();
  } finally {
    redis.disconnect();
  }
});

process.exitCode = failed ? 1 : 0;
