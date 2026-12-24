from __future__ import annotations

import threading
import time
from typing import Annotated, Literal

from fastapi import APIRouter, Query, Request
from pydantic import BaseModel, Field

from app.api.common import COMMON_ERRORS, CamelModel, StrictBody
from app.api.deps import Ctx, User, assert_kyc_approved, limited, user_actor
from app.api.dto import CollectionAccountDto, KycDto, to_collection_account_dto
from app.context import AppContext, require_payments
from app.errors import bad_request
from app.services.collection_accounts import provision_collection_account
from app.services.kyc import get_kyc, kyc_view, submit_identity, submit_liveness
from app.services.ledger import balance_of, get_user_account

router = APIRouter(responses=COMMON_ERRORS)


class IdentityBody(StrictBody):
    id_type: Literal["BVN", "NIN"]
    id_number: Annotated[str, Field(pattern=r"^\d{11}$", description="11 digits")]


class LivenessBody(StrictBody):
    selfie_image: Annotated[str, Field(min_length=1000, max_length=6_000_000, description="Base64 JPEG/PNG; a data: URL prefix is accepted")]


class Bank(BaseModel):
    code: str
    name: str


class ResolvedAccount(CamelModel):
    bank_code: str
    bank_name: str
    account_number: str
    account_name: str


@router.get("/kyc", tags=["KYC"], response_model=KycDto, summary="Verification status and next step")
def get_status(user: User, ctx: Ctx):
    return kyc_view(ctx, user, get_kyc(ctx, user["id"]))


@router.post(
    "/kyc/identity",
    tags=["KYC"],
    response_model=KycDto,
    summary="Step 1: verify BVN or NIN",
    description="Nigeria: choose BVN or NIN (only one is needed). The name on the record must match your profile name. "
    "Sandbox test values: BVN 22222222222, NIN 70123456789.",
    dependencies=[limited("kyc", 10, 3600)],
)
def post_identity(body: IdentityBody, user: User, request: Request, ctx: Ctx):
    return submit_identity(ctx, user, id_type=body.id_type, id_number=body.id_number, actor=user_actor(request, user))


@router.post(
    "/kyc/liveness",
    tags=["KYC"],
    response_model=KycDto,
    summary="Step 2: liveness selfie",
    description="Send a JPEG/PNG selfie as base64 (a data: URL prefix is accepted). Checks liveness and matches the face against the BVN/NIN photo. "
    "Approval unlocks financial features and creates your salary account.",
    dependencies=[limited("kyc", 10, 3600)],
)
def post_liveness(body: LivenessBody, user: User, request: Request, ctx: Ctx):
    return submit_liveness(ctx, user, selfie_image=body.selfie_image, actor=user_actor(request, user))


# ------------------------------------------------------------- salary collection account


def _salary_balance(ctx: AppContext, user: dict) -> int:
    return balance_of(ctx.db, get_user_account(ctx.db, user["id"], "salary", user["currency"]))


@router.get(
    "/salary-account",
    tags=["Salary account"],
    response_model=CollectionAccountDto,
    summary="Dedicated salary account details and balance",
    description="Share accountNumber/bankName/accountName with your employer. Balance is the salary remaining after splits.",
)
def get_salary_account(user: User, ctx: Ctx):
    acct = ctx.db.one("select * from collection_accounts where user_id=%s", (user["id"],))
    return to_collection_account_dto(acct, _salary_balance(ctx, user), user["currency"], user["kyc_status"] == "approved")


@router.post(
    "/salary-account/provision",
    tags=["Salary account"],
    response_model=CollectionAccountDto,
    summary="Create (or retry creating) the salary account",
    description="Normally automatic after KYC approval. Safe to call repeatedly.",
    dependencies=[limited("provision", 5, 15 * 60)],
)
def provision(user: User, ctx: Ctx):
    assert_kyc_approved(user)
    require_payments(ctx)
    acct = provision_collection_account(ctx, user["id"])
    return to_collection_account_dto(acct, _salary_balance(ctx, user), user["currency"], True)


# ------------------------------------------------------------- banks


class BankCache:
    """Banks change rarely; cache for an hour to avoid hammering the provider."""

    def __init__(self) -> None:
        self._data: dict[str, tuple[float, list[dict[str, str]]]] = {}
        self._lock = threading.Lock()

    def get(self, ctx: AppContext, currency: str) -> list[dict[str, str]]:
        with self._lock:
            hit = self._data.get(currency)
        if hit and time.monotonic() - hit[0] < 3600:
            return hit[1]
        banks = require_payments(ctx).list_banks(currency)
        with self._lock:
            self._data[currency] = (time.monotonic(), banks)
        return banks

    def clear(self) -> None:
        with self._lock:
            self._data.clear()


bank_cache = BankCache()
CurrencyQ = Annotated[str, Query(min_length=3, max_length=3)]


@router.get("/banks", tags=["Banks"], response_model=list[Bank], summary="Supported banks")
def list_banks(user: User, ctx: Ctx, currency: CurrencyQ = "NGN"):
    return bank_cache.get(ctx, currency)


@router.get(
    "/banks/resolve",
    tags=["Banks"],
    response_model=ResolvedAccount,
    summary="Look up the account name for a bank account",
    description="Show the returned accountName to the user for confirmation before saving a beneficiary.",
    dependencies=[limited("resolve", 20, 60)],
)
def resolve(
    user: User,
    ctx: Ctx,
    bank_code: Annotated[str, Query(alias="bankCode", min_length=2, max_length=20)],
    account_number: Annotated[str, Query(alias="accountNumber", pattern=r"^\d{10}$")],
    currency: CurrencyQ = "NGN",
):
    bank = next((b for b in bank_cache.get(ctx, currency) if b["code"] == bank_code), None)
    if not bank:
        raise bad_request("unknown_bank", "Unknown bank code.")
    res = require_payments(ctx).resolve_account(currency=currency, bank_code=bank_code, account_number=account_number)
    d = res.as_dict()
    d["bankName"] = d["bankName"] or bank["name"]
    return d
