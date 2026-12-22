/** Payments port. The split engine, ledger and scheduler depend only on this interface. */

export type TransferStatus = 'pending' | 'success' | 'failed' | 'reversed';
export type PaymentStatus = 'pending' | 'success' | 'failed';

export type BankAccount = { bankCode: string; bankName: string; accountNumber: string; accountName: string };

export type CollectionAccountResult = {
  providerReference: string;
  status: 'pending' | 'active' | 'failed';
  accounts: BankAccount[];
  failureReason: string | null;
};

export type ProviderTransfer = {
  reference: string;
  status: TransferStatus;
  providerStatus: string;
  amount: number;
  fee: number;
  currency: string;
  failureReason: string | null;
};

export type ProviderPayment = {
  reference: string;
  status: PaymentStatus;
  providerStatus: string;
  amount: number;
  amountPaid: number;
  fee: number;
  currency: string;
  paidAt: Date | null;
  metadata: Record<string, string>;
  sender: Record<string, unknown> | null;
  /** Reference of the collection (virtual) account the money arrived in, if any. */
  collectionAccountReference: string | null;
  failureReason: string | null;
};

export type PaymentWebhookEvent =
  | { kind: 'collection_credited'; eventId: string; type: string; payment: ProviderPayment }
  | { kind: 'payment_updated'; eventId: string; type: string; payment: ProviderPayment }
  | { kind: 'transfer_updated'; eventId: string; type: string; transfer: ProviderTransfer }
  | { kind: 'ignored'; eventId: string; type: string };

export interface PaymentProvider {
  readonly name: string;
  createCollectionAccount(input: {
    reference: string;
    customer: { email: string; name: string; externalId: string };
    accountName: string;
    currency: string;
    identity: { type: 'BVN' | 'NIN'; number: string };
  }): Promise<CollectionAccountResult>;
  getCollectionAccount(reference: string): Promise<CollectionAccountResult>;
  /** Credits received by a collection account (for reconciling missed webhooks). */
  listCollectionCredits(reference: string, page: number, pageSize: number): Promise<{ items: ProviderPayment[]; total: number }>;

  createCheckoutPayment(input: {
    reference: string;
    amount: number;
    currency: string;
    customer: { email: string; name: string };
    description: string;
    callbackUrl?: string;
    metadata: Record<string, string>;
  }): Promise<{ checkoutUrl: string | null; payment: ProviderPayment }>;
  /** Ask the provider for the authoritative state of a payment. */
  verifyPayment(reference: string): Promise<ProviderPayment>;

  listBanks(currency: string): Promise<{ code: string; name: string }[]>;
  resolveAccount(input: { currency: string; bankCode: string; accountNumber: string }): Promise<BankAccount>;

  /** Must be idempotent on `reference`: re-sending the same reference never pays twice. */
  transfer(input: {
    reference: string;
    amount: number;
    currency: string;
    narration: string;
    recipient: BankAccount;
    metadata: Record<string, string>;
  }): Promise<ProviderTransfer>;
  /** Throws ProviderError kind 'not_found' if the provider never received the transfer. */
  getTransfer(reference: string): Promise<ProviderTransfer>;
  getBalances(): Promise<{ currency: string; available: number; inTransit: number }[]>;

  verifyWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): boolean;
  parseWebhook(rawBody: Buffer): PaymentWebhookEvent;
  /** Smallest transfer the rail accepts, in minor units. */
  readonly minTransferAmount: number;
}
