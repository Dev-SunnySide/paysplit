import 'dotenv/config';
import { openDatabase, runMigrations } from './client.js';

const handle = await openDatabase({
  databaseUrl: process.env.DATABASE_URL || undefined,
  pgliteDir: process.env.PGLITE_DIR || '.data/pglite',
});
await runMigrations(handle);
await handle.close();
console.log(`Migrations applied (${handle.driver}).`);
