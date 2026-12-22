import type { VerificationProvider } from './types.js';

/**
 * Region router: picks the verification adapter for a user's country. Adding an international
 * provider (Stripe Identity, Persona, ...) means registering one more adapter here. Nothing
 * else in the codebase changes.
 */
export class VerificationRouter {
  constructor(private readonly adapters: VerificationProvider[]) {}

  forCountry(country: string): VerificationProvider | undefined {
    return this.adapters.find((a) => a.countries.includes(country.toUpperCase()));
  }

  supportedCountries(): string[] {
    return [...new Set(this.adapters.flatMap((a) => a.countries))];
  }
}
