import { fetchJson, ProviderError } from '../provider-error.js';
import type { IdentityCheckResult, IdType, LivenessCheckResult, VerificationProvider } from './types.js';

/**
 * Dojah adapter (Nigeria): BVN or NIN identity check, then liveness + selfie-to-ID face match.
 * Docs: https://docs.dojah.io. Sandbox base URL https://sandbox.dojah.io.
 * Auth: `AppId` header plus the raw secret key in `Authorization` (no "Bearer").
 */
export class DojahProvider implements VerificationProvider {
  readonly name = 'dojah';
  readonly countries = ['NG'];
  readonly supportedIdTypes: IdType[] = ['BVN', 'NIN'];
  readonly requiresLiveness = true;
  private static readonly FACE_MATCH_THRESHOLD = 80;

  constructor(private readonly opts: { baseUrl: string; appId: string; secretKey: string }) {}

  private async call(method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
    const { status, body: json } = await fetchJson(this.name, `${this.opts.baseUrl}${path}`, {
      method,
      headers: {
        AppId: this.opts.appId,
        Authorization: this.opts.secretKey,
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      timeoutMs: 30_000,
    });
    const parsed = (json ?? {}) as Record<string, unknown>;
    if ([408, 424, 429, 500, 502, 503, 504].includes(status)) {
      throw new ProviderError(this.name, 'transient', `http_${status}`, String(parsed.error ?? `Dojah responded ${status}`), status);
    }
    if (status === 401 || status === 402 || status === 403) {
      // Misconfiguration or billing problem on our side, not the user's fault.
      throw new ProviderError(this.name, 'transient', `http_${status}`, `Dojah rejected our credentials (${status})`, status);
    }
    return { status, body: parsed };
  }

  async verifyIdentity(input: { idType: IdType; idNumber: string; firstName: string; lastName: string }): Promise<IdentityCheckResult> {
    if (input.idType === 'BVN') {
      const q = new URLSearchParams({ bvn: input.idNumber, first_name: input.firstName, last_name: input.lastName });
      const { status, body } = await this.call('GET', `/api/v1/kyc/bvn?${q}`);
      if (status !== 200) return { outcome: 'not_found', reason: String(body.error ?? 'BVN could not be verified') };
      const e = (body.entity ?? {}) as Record<string, { status?: boolean; confidence_value?: number }>;
      if (!e.bvn?.status) return { outcome: 'not_found', reason: 'BVN not found' };
      if (!e.first_name?.status || !e.last_name?.status) {
        return { outcome: 'mismatch', reason: 'The name on your PaySplit profile does not match the BVN record', raw: { entity: e } };
      }
      return { outcome: 'passed', matchedName: `${input.firstName} ${input.lastName}`, photoAvailable: true, raw: { entity: e } };
    }

    const { status, body } = await this.call('GET', `/api/v1/kyc/nin?${new URLSearchParams({ nin: input.idNumber })}`);
    if (status !== 200) return { outcome: 'not_found', reason: String(body.error ?? 'NIN could not be verified') };
    const e = (body.entity ?? {}) as { first_name?: string; last_name?: string; middle_name?: string; photo?: string };
    if (!e.first_name || !e.last_name) return { outcome: 'not_found', reason: 'NIN not found' };
    const recordNames = new Set([e.first_name, e.last_name, e.middle_name].filter(Boolean).map((n) => normalise(n!)));
    const matches = recordNames.has(normalise(input.firstName)) && recordNames.has(normalise(input.lastName));
    // Never keep the government photo or full record: only what the audit trail needs.
    const raw = { recordName: `${e.first_name} ${e.last_name}` };
    if (!matches) return { outcome: 'mismatch', reason: 'The name on your PaySplit profile does not match the NIN record', raw };
    return { outcome: 'passed', matchedName: `${e.first_name} ${e.last_name}`, photoAvailable: Boolean(e.photo), raw };
  }

  async verifyLiveness(input: { idType: IdType; idNumber: string; selfieBase64: string }): Promise<LivenessCheckResult> {
    const image = stripDataUrl(input.selfieBase64);

    const live = await this.call('POST', '/api/v1/ml/liveness', { image });
    const entity = (live.body.entity ?? {}) as {
      liveness?: { liveness_check?: boolean; liveness_probability?: number };
      face?: { face_detected?: boolean; multiface_detected?: boolean };
    };
    const livenessScore = entity.liveness?.liveness_probability ?? null;
    if (live.status !== 200) {
      return { outcome: 'failed', reason: String(live.body.error ?? 'Selfie could not be processed'), retryable: true, livenessScore, faceMatchScore: null };
    }
    if (entity.face && entity.face.face_detected === false) {
      return { outcome: 'failed', reason: 'No face was detected in the selfie', retryable: true, livenessScore, faceMatchScore: null };
    }
    if (entity.face?.multiface_detected) {
      return { outcome: 'failed', reason: 'More than one face was detected', retryable: true, livenessScore, faceMatchScore: null };
    }
    if (!entity.liveness?.liveness_check) {
      return { outcome: 'failed', reason: 'Liveness check did not pass', retryable: true, livenessScore, faceMatchScore: null };
    }

    const path = input.idType === 'BVN' ? '/api/v1/kyc/bvn/verify' : '/api/v1/kyc/nin/verify';
    const idField = input.idType === 'BVN' ? 'bvn' : 'nin';
    const match = await this.call('POST', path, {
      [idField]: input.idNumber,
      selfie_image: image,
      threshold: DojahProvider.FACE_MATCH_THRESHOLD,
    });
    const sv = ((match.body.entity ?? {}) as { selfie_verification?: { match?: boolean; confidence_value?: number } }).selfie_verification;
    const faceMatchScore = sv?.confidence_value ?? null;
    if (match.status !== 200 || !sv) {
      return { outcome: 'failed', reason: String(match.body.error ?? 'Face match could not be completed'), retryable: true, livenessScore, faceMatchScore };
    }
    if (!sv.match) {
      return { outcome: 'failed', reason: 'Selfie does not match the identity record', retryable: true, livenessScore, faceMatchScore };
    }
    return { outcome: 'passed', livenessScore, faceMatchScore };
  }
}

function stripDataUrl(value: string): string {
  const i = value.indexOf('base64,');
  return i >= 0 ? value.slice(i + 'base64,'.length) : value;
}

function normalise(name: string): string {
  return name.trim().toLowerCase().normalize('NFKD').replace(/[^a-z]/g, '');
}
