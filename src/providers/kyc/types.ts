/** Verification port: one interface, one normalised result, whatever the region or vendor. */

export type IdType = 'BVN' | 'NIN';

export type IdentityCheckResult =
  | { outcome: 'passed'; matchedName: string; photoAvailable: boolean; raw: Record<string, unknown> }
  | { outcome: 'mismatch'; reason: string; raw: Record<string, unknown> }
  | { outcome: 'not_found'; reason: string };

export type LivenessCheckResult =
  | { outcome: 'passed'; livenessScore: number | null; faceMatchScore: number | null }
  | { outcome: 'failed'; reason: string; retryable: boolean; livenessScore: number | null; faceMatchScore: number | null };

export interface VerificationProvider {
  readonly name: string;
  /** Countries (ISO 3166-1 alpha-2) this adapter serves. */
  readonly countries: string[];
  readonly supportedIdTypes: IdType[];
  readonly requiresLiveness: boolean;
  verifyIdentity(input: { idType: IdType; idNumber: string; firstName: string; lastName: string }): Promise<IdentityCheckResult>;
  /** Liveness on the selfie, then match it against the photo held for the identity number. */
  verifyLiveness(input: { idType: IdType; idNumber: string; selfieBase64: string }): Promise<LivenessCheckResult>;
}
