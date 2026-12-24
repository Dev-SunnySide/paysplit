"""Payments port. The split engine, ledger and scheduler depend only on this interface."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Literal, Protocol

TransferStatus = Literal["pending", "success", "failed", "reversed"]
PaymentStatus = Literal["pending", "success", "failed"]


@dataclass
class BankAccount:
    bank_code: str
    bank_name: str
    account_number: str
    account_name: str

    def as_dict(self) -> dict[str, str]:
        return {"bankCode": self.bank_code, "bankName": self.bank_name, "accountNumber": self.account_number, "accountName": self.account_name}


@dataclass
class CollectionAccountResult:
    provider_reference: str
    status: Literal["pending", "active", "failed"]
    accounts: list[BankAccount]
    failure_reason: str | None


@dataclass
class ProviderTransfer:
    reference: str
    status: TransferStatus
    provider_status: str
    amount: int
    fee: int
    currency: str
    failure_reason: str | None


@dataclass
class ProviderPayment:
    reference: str
    status: PaymentStatus
    provider_status: str
    amount: int
    amount_paid: int
    fee: int
    currency: str
    paid_at: datetime | None
    metadata: dict[str, str] = field(default_factory=dict)
    sender: dict[str, Any] | None = None
    collection_account_reference: str | None = None
    failure_reason: str | None = None


@dataclass
class WebhookEvent:
    kind: Literal["collection_credited", "payment_updated", "transfer_updated", "ignored"]
    event_id: str
    type: str
    payment: ProviderPayment | None = None
    transfer: ProviderTransfer | None = None


class PaymentProvider(Protocol):
    name: str
    min_transfer_amount: int

    def create_collection_account(
        self, *, reference: str, customer: dict[str, str], account_name: str, currency: str, identity: dict[str, str]
    ) -> CollectionAccountResult: ...
    def get_collection_account(self, reference: str) -> CollectionAccountResult: ...
    def list_collection_credits(self, reference: str, page: int, page_size: int) -> tuple[list[ProviderPayment], int]: ...
    def create_checkout_payment(
        self, *, reference: str, amount: int, currency: str, customer: dict[str, str], description: str, callback_url: str | None, metadata: dict[str, str]
    ) -> tuple[str | None, ProviderPayment]: ...
    def verify_payment(self, reference: str) -> ProviderPayment: ...
    def list_banks(self, currency: str) -> list[dict[str, str]]: ...
    def resolve_account(self, *, currency: str, bank_code: str, account_number: str) -> BankAccount: ...
    def transfer(
        self, *, reference: str, amount: int, currency: str, narration: str, recipient: BankAccount, metadata: dict[str, str]
    ) -> ProviderTransfer: ...
    def get_transfer(self, reference: str) -> ProviderTransfer: ...
    def get_balances(self) -> list[dict[str, Any]]: ...
    def verify_webhook(self, raw_body: bytes, headers: dict[str, str]) -> bool: ...
    def parse_webhook(self, raw_body: bytes) -> WebhookEvent: ...
