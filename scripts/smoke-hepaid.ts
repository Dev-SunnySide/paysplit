/**
 * Read-only smoke test against the HePaid sandbox using HEPAID_SECRET_KEY from .env.
 * Checks the key works and prints the bank count and wallet balances. Never prints the key.
 *   npm run smoke:hepaid
 */
import { loadConfig } from '../src/config.js';
import { HePaidProvider } from '../src/providers/payments/hepaid.js';

const config = loadConfig();
if (!config.HEPAID_SECRET_KEY) {
  console.error('HEPAID_SECRET_KEY is not set');
  process.exit(1);
}
const hepaid = new HePaidProvider({ baseUrl: config.HEPAID_BASE_URL, secretKey: config.HEPAID_SECRET_KEY, webhookSecret: config.HEPAID_WEBHOOK_SECRET });

const banks = await hepaid.listBanks('NGN');
console.log(`banks: ${banks.length} (e.g. ${banks.slice(0, 3).map((b) => `${b.code} ${b.name}`).join('; ')})`);
const balances = await hepaid.getBalances();
console.log('balances:', JSON.stringify(balances));
console.log('webhook secret configured:', Boolean(config.HEPAID_WEBHOOK_SECRET));
