import crypto from 'node:crypto';
import { fetchJson, ProviderError } from '../provider-error.js';
import type {
  BankAccount,
  CollectionAccountResult,
  PaymentProvider,
  PaymentWebhookEvent,
  ProviderPayment,
  ProviderTransfer,
} from './types.js';

/**
 * HePaid adapter (https://hepaid-docs.tobee.dev). Amounts are already integer minor units on
 * both sides. Every write sends an Idempotency-Key equal to our own stable reference, so a
 * retried request can never create a second payout.
 */

type Envelope<T> = { success: boolean; data: T; error: null | { code: string; message: string; details?: unknown } };

type HePaidTransaction = {
  reference: string;
  status: string;
  amount: number;
  amountPaid?: number;
  fee?: number;
  currency: string;
  metadata?: Record<string, string> | null;
  paidAt?: string | null;
  failureReason?: string | null;
  sender?: Record<string, unknown> | null;
  virtualAccountId?: string | null;
  checkoutUrl?: string | null;
};

type HePaidVirtualAccount = {
  id: string;
  reference: string;
  status: string;
  accounts?: { bankCode: string; bankName: string; accountNumber: string; accountName: string }[];
  failureReason?: string | null;
};

type HePaidTransfer = {
  reference: string;
  status: string;
  amount: number;
  fee?: number;
  currency: string;
  failureReason?: string | null;
};

const SIGNATURE_TOLERANCE_SECONDS = 300;

export class HePaidProvider implements PaymentProvider {
  readonly name = 'hepaid';
  readonly minTransferAmount = 100;

  constructor(
    private readonly opts: { baseUrl: string; secretKey: string; webhookSecret?: string },
    private readonly now: () => Date = () => new Date(),
  ) {}

  private async call<T>(method: string, path: string, opts: { body?: unknown; idempotencyKey?: string } = {}): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.opts.secretKey}`,
      Accept: 'application/json',
    };
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    if (method !== 'GET') headers['Idempotency-Key'] = opts.idempotencyKey ?? crypto.randomUUID();

    const { status, body } = await fetchJson(this.name, `${this.opts.baseUrl}${path}`, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const env = body as Envelope<T> | undefined;
    if (status >= 200 && status < 300 && env?.success) return env.data;

    const code = env?.error?.code ?? `http_${status}`;
    const message = env?.error?.message ?? `HePaid responded ${status}`;
    if (status === 404) throw new ProviderError(this.name, 'not_found', code, message, status);
    // 409 idempotency_in_progress means "first attempt still running": outcome unknown, not a refusal.
    const transient = status >= 500 || status === 429 || code === 'idempotency_in_progress';
    throw new ProviderError(this.name, transient ? 'transient' : 'definitive', code, message, status);
  }

  // ------------------------------------------------------------- collection accounts

  async createCollectionAccount(input: Parameters<PaymentProvider['createCollectionAccount']>[0]): Promise<CollectionAccountResult> {
    const va = await this.call<HePaidVirtualAccount>('POST', '/virtual-accounts', {
      idempotencyKey: `va:${input.reference}`,
      body: {
        reference: input.reference,
        customer: { email: input.customer.email, name: input.customer.name, externalId: input.customer.externalId },
        accountName: input.accountName.slice(0, 100),
        currency: input.currency,
        identity: { type: input.identity.type === 'BVN' ? 'Bvn' : 'Nin', number: input.identity.number },
        metadata: { userId: input.customer.externalId },
      },
    });
    return mapVirtualAccount(va);
  }

  async getCollectionAccount(reference: string): Promise<CollectionAccountResult> {
    return mapVirtualAccount(await this.call<HePaidVirtualAccount>('GET', `/virtual-accounts/${encodeURIComponent(reference)}`));
  }

  async listCollectionCredits(reference: string, page: number, pageSize: number) {
    const data = await this.call<{ items: HePaidTransaction[]; totalCount: number }>(
      'GET',
      `/virtual-accounts/${encodeURIComponent(reference)}/transactions?page=${page}&pageSize=${pageSize}`,
    );
    return { items: data.items.map((t) => mapTransaction(t, reference)), total: data.totalCount };
  }

  // ------------------------------------------------------------- pay-ins (checkout)

  async createCheckoutPayment(input: Parameters<PaymentProvider['createCheckoutPayment']>[0]) {
    const tx = await this.call<HePaidTransaction>('POST', '/transactions', {
      idempotencyKey: `checkout:${input.reference}`,
      body: {
        reference: input.reference,
        amount: input.amount,
        currency: input.currency,
        customer: { email: input.customer.email, name: input.customer.name.slice(0, 200) },
        description: input.description.slice(0, 500),
        ...(input.callbackUrl ? { callbackUrl: input.callbackUrl } : {}),
        metadata: input.metadata,
      },
    });
    return { checkoutUrl: tx.checkoutUrl ?? null, payment: mapTransaction(tx, null) };
  }

  async verifyPayment(reference: string): Promise<ProviderPayment> {
    // HePaid asks for a fresh Idempotency-Key on every verify call.
    const tx = await this.call<HePaidTransaction>('POST', `/transactions/${encodeURIComponent(reference)}/verify`, {
      idempotencyKey: crypto.randomUUID(),
    });
    return mapTransaction(tx, null);
  }

  // ------------------------------------------------------------- banks & transfers

  async listBanks(currency: string) {
    const banks = await this.call<{ code: string; name: string }[]>('GET', `/banks?currency=${encodeURIComponent(currency)}`);
    return banks.map((b) => ({ code: b.code, name: b.name }));
  }

  async resolveAccount(input: { currency: string; bankCode: string; accountNumber: string }): Promise<BankAccount> {
    const q = new URLSearchParams({ currency: input.currency, bankCode: input.bankCode, accountNumber: input.accountNumber });
    const r = await this.call<{ bankCode: string; accountNumber: string; accountName: string; bankName: string | null }>(
      'GET',
      `/banks/resolve?${q}`,
    );
    return { bankCode: r.bankCode, accountNumber: r.accountNumber, accountName: r.accountName, bankName: r.bankName ?? '' };
  }

  async transfer(input: Parameters<PaymentProvider['transfer']>[0]): Promise<ProviderTransfer> {
    const t = await this.call<HePaidTransfer>('POST', '/transfers', {
      idempotencyKey: input.reference,
      body: {
        reference: input.reference,
        narration: input.narration.slice(0, 100),
        amount: input.amount,
        currency: input.currency,
        recipient: {
          bankCode: input.recipient.bankCode,
          accountNumber: input.recipient.accountNumber,
          accountName: input.recipient.accountName,
          ...(input.recipient.bankName ? { bankName: input.recipient.bankName.slice(0, 100) } : {}),
        },
        metadata: input.metadata,
      },
    });
    return mapTransfer(t);
  }

  async getTransfer(reference: string): Promise<ProviderTransfer> {
    return mapTransfer(await this.call<HePaidTransfer>('GET', `/transfers/${encodeURIComponent(reference)}`));
  }

  async getBalances() {
    return this.call<{ currency: string; available: number; inTransit: number }[]>('GET', '/balances');
  }

  // ------------------------------------------------------------- webhooks

  /** HePaid-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, `${t}.${rawBody}`)>. */
  verifyWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): boolean {
    const secret = this.opts.webhookSecret;
    if (!secret) return false;
    const header = headers['hepaid-signature'];
    const value = Array.isArray(header) ? header[0] : header;
    if (!value) return false;
    const parts = Object.fromEntries(
      value.split(',').map((kv) => {
        const i = kv.indexOf('=');
        return [kv.slice(0, i).trim(), kv.slice(i + 1).trim()];
      }),
    );
    const t = Number(parts.t);
    const v1 = parts.v1;
    if (!Number.isFinite(t) || !v1 || !/^[0-9a-f]+$/i.test(v1)) return false;
    if (Math.abs(this.now().getTime() / 1000 - t) > SIGNATURE_TOLERANCE_SECONDS) return false;
    const expected = crypto
      .createHmac('sha256', secret)
      .update(Buffer.concat([Buffer.from(`${t}.`), rawBody]))
      .digest();
    const given = Buffer.from(v1, 'hex');
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  }

  parseWebhook(rawBody: Buffer): PaymentWebhookEvent {
    const evt = JSON.parse(rawBody.toString('utf8')) as { id: string; type: string; data: Record<string, unknown> };
    const base = { eventId: String(evt.id), type: String(evt.type) };
    switch (evt.type) {
      case 'virtual_account.credited': {
        const data = evt.data as { transaction: HePaidTransaction; virtualAccount: HePaidVirtualAccount };
        return { ...base, kind: 'collection_credited', payment: mapTransaction(data.transaction, data.virtualAccount.reference) };
      }
      case 'payment.succeeded':
      case 'payment.failed':
        return { ...base, kind: 'payment_updated', payment: mapTransaction(evt.data as unknown as HePaidTransaction, null) };
      case 'transfer.succeeded':
      case 'transfer.failed':
      case 'transfer.reversed':
        return { ...base, kind: 'transfer_updated', transfer: mapTransfer(evt.data as unknown as HePaidTransfer) };
      default:
        return { ...base, kind: 'ignored' };
    }
  }
}

function mapVirtualAccount(va: HePaidVirtualAccount): CollectionAccountResult {
  const status = va.status === 'Active' ? 'active' : va.status === 'Pending' ? 'pending' : 'failed';
  return {
    providerReference: va.reference,
    status,
    accounts: (va.accounts ?? []).map((a) => ({ ...a })),
    failureReason: va.failureReason ?? (status === 'failed' ? `Provider status ${va.status}` : null),
  };
}

function mapTransaction(t: HePaidTransaction, collectionRef: string | null): ProviderPayment {
  // Only an explicit success credits money; anything unrecognised stays pending until verified.
  const status: ProviderPayment['status'] =
    t.status === 'Succeeded' ? 'success' : t.status === 'Failed' || t.status === 'Abandoned' || t.status === 'Expired' ? 'failed' : 'pending';
  return {
    reference: t.reference,
    status,
    providerStatus: t.status,
    amount: t.amount,
    amountPaid: t.amountPaid ?? t.amount,
    fee: t.fee ?? 0,
    currency: t.currency,
    paidAt: t.paidAt ? new Date(t.paidAt) : null,
    metadata: t.metadata ?? {},
    sender: t.sender ?? null,
    collectionAccountReference: collectionRef,
    failureReason: t.failureReason ?? null,
  };
}

function mapTransfer(t: HePaidTransfer): ProviderTransfer {
  const map: Record<string, ProviderTransfer['status']> = {
    Pending: 'pending',
    Processing: 'pending',
    Succeeded: 'success',
    Failed: 'failed',
    Reversed: 'reversed',
  };
  return {
    reference: t.reference,
    status: map[t.status] ?? 'pending',
    providerStatus: t.status,
    amount: t.amount,
    fee: t.fee ?? 0,
    currency: t.currency,
    failureReason: t.failureReason ?? null,
  };
}
