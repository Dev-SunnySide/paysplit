import crypto from 'node:crypto';

/** Human-friendly unique references, e.g. SPL-20261222-7F3A9C2E4B1D. Safe for provider reference patterns. */
export function newReference(prefix: string, at: Date = new Date()): string {
  const day = at.toISOString().slice(0, 10).replace(/-/g, '');
  return `${prefix}-${day}-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
}
