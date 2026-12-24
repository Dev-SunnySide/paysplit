"""Response shapes: Pydantic models for the OpenAPI document, and functions that build them from rows."""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import Field

from app.api.common import CamelModel, KycStatus
from app.dates import next_expected_salary_date
from app.security import mask_account_number
from app.services.splits import skip_message

# ------------------------------------------------------------------ users


class UserDto(CamelModel):
    id: str
    first_name: str
    last_name: str
    email: str
    email_verified: bool
    country: str | None
    phone: str | None
    timezone: str
    currency: str
    expected_salary_day: int | None = Field(description="Day of month (1-31) salary normally arrives. An estimate, never a trigger.")
    expected_salary_amount: int | None
    next_expected_salary_date: str | None = Field(description='YYYY-MM-DD in the user timezone; labelled "expected", not confirmed')
    kyc_status: KycStatus
    created_at: datetime


def to_user_dto(u: dict[str, Any], now: datetime) -> dict[str, Any]:
    day = u["expected_salary_day"]
    return {
        "id": u["id"],
        "firstName": u["first_name"],
        "lastName": u["last_name"],
        "email": u["email"],
        "emailVerified": bool(u["email_verified_at"]),
        "country": u["country"],
        "phone": u["phone"],
        "timezone": u["timezone"],
        "currency": u["currency"],
        "expectedSalaryDay": day,
        "expectedSalaryAmount": u["expected_salary_amount"],
        "nextExpectedSalaryDate": next_expected_salary_date(day, u["timezone"], now).isoformat() if day else None,
        "kycStatus": u["kyc_status"],
        "createdAt": u["created_at"],
    }


class TokenPairDto(CamelModel):
    access_token: str
    refresh_token: str
    token_type: Literal["Bearer"]
    expires_in: int = Field(description="Access token lifetime in seconds")


class SessionDto(CamelModel):
    user: UserDto
    tokens: TokenPairDto


# ------------------------------------------------------------------ salary account


class CollectionAccountDto(CamelModel):
    status: Literal["not_provisioned", "pending", "active", "failed"]
    account_number: str | None
    account_name: str | None
    bank_name: str | None
    bank_code: str | None
    currency: str
    balance: int = Field(description="Salary remaining in the collection account (from the ledger)")
    failure_reason: str | None
    next_step: str | None


def to_collection_account_dto(acct: dict[str, Any] | None, balance: int, currency: str, kyc_approved: bool) -> dict[str, Any]:
    status = acct["status"] if acct else "not_provisioned"
    if not kyc_approved:
        next_step = "Complete identity verification to get your salary account."
    elif status in ("pending", "not_provisioned"):
        next_step = "Your salary account is being created. This usually takes a moment."
    elif status == "failed":
        next_step = "Provisioning failed. Retry with POST /v1/salary-account/provision or contact support."
    else:
        next_step = None
    a = acct or {}
    return {
        "status": status,
        "accountNumber": a.get("account_number"),
        "accountName": a.get("account_name"),
        "bankName": a.get("bank_name"),
        "bankCode": a.get("bank_code"),
        "currency": currency,
        "balance": balance,
        "failureReason": a.get("failure_reason"),
        "nextStep": next_step,
    }


# ------------------------------------------------------------------ KYC


class NextStep(CamelModel):
    action: str
    description: str


class KycDto(CamelModel):
    status: KycStatus
    country: str | None
    provider: str | None
    supported_id_types: list[Literal["BVN", "NIN"]]
    liveness_required: bool
    id_type: Literal["BVN", "NIN"] | None
    id_number_masked: str | None
    identity_status: Literal["not_started", "passed", "failed"]
    liveness_status: Literal["not_started", "passed", "failed"]
    identity_attempts_remaining: int
    liveness_attempts_remaining: int
    failure_reason: str | None
    approved_at: datetime | None
    next_step: NextStep | None


# ------------------------------------------------------------------ split rules


class RuleDto(CamelModel):
    id: str
    name: str
    destination_type: Literal["wallet", "beneficiary"]
    destination_id: str
    destination_name: str
    destination_category: str
    method: Literal["fixed", "percentage"]
    fixed_amount: int | None
    percentage_bps: int | None = Field(description="Basis points: 1000 = 10.00%")
    priority: int = Field(ge=1, le=10, description="1 = highest, executes first")
    status: Literal["draft", "active", "paused"]
    operational: bool = Field(description="False when the rule cannot execute right now (e.g. KYC not approved, destination removed)")
    blocked_reason: str | None
    created_at: datetime
    updated_at: datetime


def to_rule_dto(r: dict[str, Any], dest: dict[str, Any] | None, kyc_approved: bool) -> dict[str, Any]:
    if r["status"] != "active":
        blocked = None
    elif not dest or dest.get("deleted_at"):
        blocked = "Destination no longer exists"
    elif not kyc_approved:
        blocked = "Identity verification required before rules can execute"
    else:
        blocked = None
    return {
        "id": r["id"],
        "name": r["name"],
        "destinationType": r["destination_type"],
        "destinationId": r["wallet_id"] or r["beneficiary_id"],
        "destinationName": dest["name"] if dest else "(removed)",
        "destinationCategory": dest["category"] if dest else "other",
        "method": r["method"],
        "fixedAmount": r["fixed_amount"],
        "percentageBps": r["percentage_bps"],
        "priority": r["priority"],
        "status": r["status"],
        "operational": r["status"] == "active" and blocked is None,
        "blockedReason": blocked,
        "createdAt": r["created_at"],
        "updatedAt": r["updated_at"],
    }


# ------------------------------------------------------------------ wallets & beneficiaries


class WalletDto(CamelModel):
    id: str
    name: str
    category: str
    description: str | None
    currency: str
    balance: int
    target_amount: int | None
    target_progress_bps: int | None = Field(description="balance / target in basis points (10000 = 100%). Informational only; never locks funds.")
    split_rule_id: str | None
    created_at: datetime
    updated_at: datetime


def to_wallet_dto(w: dict[str, Any], balance: int, rule_id: str | None) -> dict[str, Any]:
    target = w["target_amount"]
    return {
        "id": w["id"],
        "name": w["name"],
        "category": w["category"],
        "description": w["description"],
        "currency": w["currency"],
        "balance": balance,
        "targetAmount": target,
        "targetProgressBps": (balance * 10_000) // target if target else None,
        "splitRuleId": rule_id,
        "createdAt": w["created_at"],
        "updatedAt": w["updated_at"],
    }


class BeneficiaryDto(CamelModel):
    id: str
    name: str
    category: str
    bank_code: str
    bank_name: str
    account_number_masked: str
    account_name: str
    narration: str | None
    currency: str
    split_rule_id: str | None
    created_at: datetime
    updated_at: datetime


def to_beneficiary_dto(b: dict[str, Any], rule_id: str | None) -> dict[str, Any]:
    return {
        "id": b["id"],
        "name": b["name"],
        "category": b["category"],
        "bankCode": b["bank_code"],
        "bankName": b["bank_name"],
        "accountNumberMasked": mask_account_number(b["account_number"]),
        "accountName": b["account_name"],
        "narration": b["narration"],
        "currency": b["currency"],
        "splitRuleId": rule_id,
        "createdAt": b["created_at"],
        "updatedAt": b["updated_at"],
    }


# ------------------------------------------------------------------ transactions

TRANSACTION_TYPES = ("salary_credit", "wallet_allocation", "beneficiary_transfer", "wallet_to_salary", "reversal")
TRANSACTION_STATUSES = ("pending", "retrying", "success", "failed", "reversed")


class TransactionDto(CamelModel):
    id: str
    reference: str
    type: Literal["salary_credit", "wallet_allocation", "beneficiary_transfer", "wallet_to_salary", "reversal"]
    status: Literal["pending", "retrying", "success", "failed", "reversed"]
    amount: int
    fee: int = Field(description="Fee charged to the user (PaySplit absorbs provider fees in v1, so this is 0)")
    currency: str
    description: str
    source: str
    destination: str
    category: str | None
    wallet_id: str | None
    beneficiary_id: str | None
    execution_id: str | None
    rule_id: str | None
    provider_reference: str | None
    failure_reason: str | None
    is_test: bool
    receipt_available: bool
    created_at: datetime
    completed_at: datetime | None


def to_transaction_dto(t: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": t["id"],
        "reference": t["reference"],
        "type": t["type"],
        "status": t["status"],
        "amount": t["amount"],
        "fee": 0,
        "currency": t["currency"],
        "description": t["description"],
        "source": t["source_label"],
        "destination": t["destination_label"],
        "category": t["category"],
        "walletId": t["wallet_id"],
        "beneficiaryId": t["beneficiary_id"],
        "executionId": t["execution_id"],
        "ruleId": t["rule_id"],
        "providerReference": t["provider_reference"],
        "failureReason": t["failure_reason"],
        "isTest": t["is_test"],
        "receiptAvailable": t["status"] == "success",
        "createdAt": t["created_at"],
        "completedAt": t["completed_at"],
    }


# ------------------------------------------------------------------ split executions


class AllocationDto(CamelModel):
    id: str
    position: int
    rule_id: str | None
    rule_name: str
    destination_type: Literal["wallet", "beneficiary"]
    destination_name: str
    method: Literal["fixed", "percentage"]
    fixed_amount: int | None
    percentage_bps: int | None
    priority: int
    requested_amount: int
    allocated_amount: int
    available_before: int = Field(description="Funds left when this rule was evaluated")
    status: Literal["success", "pending", "failed", "skipped"]
    skip_reason: str | None
    skip_message: str | None
    transaction_id: str | None


def to_allocation_dto(a: dict[str, Any]) -> dict[str, Any]:
    s = a["rule_snapshot"]
    return {
        "id": a["id"],
        "position": a["position"],
        "ruleId": a["rule_id"],
        "ruleName": s["name"],
        "destinationType": s["destinationType"],
        "destinationName": s["destinationName"],
        "method": s["method"],
        "fixedAmount": s.get("fixedAmount"),
        "percentageBps": s.get("percentageBps"),
        "priority": s["priority"],
        "requestedAmount": a["requested_amount"],
        "allocatedAmount": a["allocated_amount"],
        "availableBefore": a["available_before"],
        "status": a["status"],
        "skipReason": a["skip_reason"],
        "skipMessage": skip_message(a["skip_reason"]),
        "transactionId": a["transaction_id"],
    }


class ExecutionDto(CamelModel):
    id: str
    reference: str
    trigger: Literal["automatic", "manual", "admin_test"]
    pay_cycle: str
    salary_receipt_id: str
    salary_amount: int
    available_amount: int
    total_to_wallets: int
    total_to_beneficiaries: int
    remaining_amount: int
    status: Literal["pending", "successful", "partially_completed", "failed"]
    created_at: datetime
    completed_at: datetime | None


class ExecutionDetailDto(ExecutionDto):
    allocations: list[AllocationDto]


def to_execution_dto(e: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": e["id"],
        "reference": e["reference"],
        "trigger": e["trigger"],
        "payCycle": e["pay_cycle"],
        "salaryReceiptId": e["salary_receipt_id"],
        "salaryAmount": e["salary_amount"],
        "availableAmount": e["available_amount"],
        "totalToWallets": e["total_to_wallets"],
        "totalToBeneficiaries": e["total_to_beneficiaries"],
        "remainingAmount": e["remaining_amount"],
        "status": e["status"],
        "createdAt": e["created_at"],
        "completedAt": e["completed_at"],
    }


# ------------------------------------------------------------------ notifications


class NotificationDto(CamelModel):
    id: str
    type: str
    title: str
    body: str
    data: dict[str, Any]
    read: bool
    created_at: datetime


def to_notification_dto(n: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": n["id"],
        "type": n["type"],
        "title": n["title"],
        "body": n["body"],
        "data": n["data"] or {},
        "read": bool(n["read_at"]),
        "createdAt": n["created_at"],
    }


def page_model(item: type[CamelModel], name: str) -> type[CamelModel]:
    """A paged list model: {items, page, pageSize, total}."""
    from pydantic import create_model

    return create_model(name, __base__=CamelModel, items=(list[item], ...), page=(int, ...), page_size=(int, ...), total=(int, ...))  # type: ignore[valid-type]
