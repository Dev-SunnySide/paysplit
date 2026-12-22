/**
 * Create an admin (or reset an existing admin's password). Admins cannot self-register.
 *   npm run admin:create -- --email ops@example.com --first Ada --last Okafor
 * The password is read from the ADMIN_PASSWORD environment variable so it never lands in shell history.
 */
import { loadConfig } from '../src/config.js';
import { openDatabase, runMigrations } from '../src/db/client.js';
import { upsertAdmin } from '../src/services/admins.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const email = arg('email');
const password = process.env.ADMIN_PASSWORD;
if (!email || !password) {
  console.error('Usage: ADMIN_PASSWORD=... npm run admin:create -- --email <email> [--first <name>] [--last <name>]');
  process.exit(1);
}
const config = loadConfig();
const handle = await openDatabase({ databaseUrl: config.DATABASE_URL, pgliteDir: config.PGLITE_DIR });
await runMigrations(handle);
const res = await upsertAdmin(handle.db, { email, password, firstName: arg('first') ?? 'Admin', lastName: arg('last') ?? 'User' });
console.log(res.created ? `Admin created (${res.id})` : `Admin password reset (${res.id})`);
await handle.close();
