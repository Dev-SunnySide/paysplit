/**
 * Writes the OpenAPI document to openapi.json.
 *   npm run openapi
 * Boots the app against an in-memory database with throwaway keys; no network calls are made.
 */
import { writeFileSync } from 'node:fs';
import { loadConfig } from '../src/config.js';
import { openDatabase, runMigrations } from '../src/db/client.js';
import { VerificationRouter } from '../src/providers/kyc/router.js';
import { buildApp } from '../src/server.js';

const config = loadConfig({
  JWT_SECRET: 'x'.repeat(48),
  DATA_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'),
  HASH_PEPPER: 'x'.repeat(24),
  PUBLIC_BASE_URL: process.env.OPENAPI_SERVER_URL ?? process.env.PUBLIC_BASE_URL ?? 'http://localhost:3000',
  DATABASE_URL: '',
});
const handle = await openDatabase({ inMemory: true });
await runMigrations(handle);
const { app } = await buildApp({ config, db: handle.db, payments: null, verification: new VerificationRouter([]), logger: false });
await app.ready();
const spec = app.swagger();
writeFileSync('openapi.json', `${JSON.stringify(spec, null, 2)}\n`);
console.log(`openapi.json written: ${Object.keys(spec.paths ?? {}).length} paths`);
await app.close();
await handle.close();
