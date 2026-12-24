from __future__ import annotations

from typing import Annotated, Any
from uuid import UUID

from fastapi import APIRouter, Depends, Request
from pydantic import AfterValidator, Field

from app.api.common import COMMON_ERRORS, BeneficiaryCategory, PageParams, StrictBody, paged_body
from app.api.deps import Ctx, User, limited, user_actor
from app.api.dto import BeneficiaryDto, RuleDto, TransactionDto, to_beneficiary_dto, to_rule_dto, to_transaction_dto
from app.api.routes.kyc import bank_cache
from app.api.routes.wallets import DeletedDto, TransactionPage
from app.context import AppContext, require_payments
from app.errors import bad_request, not_found, unprocessable
from app.providers.errors import ProviderError
from app.services.audit import audit

router = APIRouter(tags=["Beneficiaries"], responses=COMMON_ERRORS)

Label = Annotated[str, AfterValidator(str.strip), Field(min_length=1, max_length=80, description='Your label, e.g. "Mum"')]
BankCode = Annotated[str, Field(min_length=2, max_length=20)]
AccountNumber = Annotated[str, Field(pattern=r"^\d{10}$", description="NUBAN account numbers have 10 digits")]
Narration = Annotated[str, AfterValidator(str.strip), Field(max_length=100)]


class BeneficiaryBody(StrictBody):
    name: Label
    category: BeneficiaryCategory
    bank_code: BankCode
    account_number: AccountNumber
    narration: Narration | None = None


class BeneficiaryPatch(StrictBody):
    name: Label | None = None
    category: BeneficiaryCategory | None = None
    bank_code: BankCode | None = None
    account_number: AccountNumber | None = None
    narration: Narration | None = None


class BeneficiaryDetailDto(BeneficiaryDto):
    split_rule: RuleDto | None
    recent_transfers: list[TransactionDto]


def load_beneficiary(ctx: AppContext, user: dict[str, Any], bid: UUID | str) -> dict[str, Any]:
    b = ctx.db.one("select * from beneficiaries where id=%s and user_id=%s and deleted_at is null", (str(bid), user["id"]))
    if not b:
        raise not_found("Beneficiary")
    return b


def resolve_recipient(ctx: AppContext, currency: str, bank_code: str, account_number: str) -> dict[str, str]:
    """Server-side account validation: the stored account name always comes from the provider's name enquiry."""
    bank = next((b for b in bank_cache.get(ctx, currency) if b["code"] == bank_code), None)
    if not bank:
        raise bad_request("unknown_bank", "Unknown bank code. Use GET /v1/banks.")
    try:
        res = require_payments(ctx).resolve_account(currency=currency, bank_code=bank_code, account_number=account_number)
    except ProviderError as err:
        if err.kind != "transient":
            raise unprocessable("invalid_account", "We could not find that account at the selected bank. Check the number and bank.") from err
        raise
    return {"bank_code": bank_code, "bank_name": res.bank_name or bank["name"], "account_number": account_number, "account_name": res.account_name}


def _rule_id(ctx: AppContext, bid: str) -> str | None:
    return ctx.db.scalar("select id from split_rules where beneficiary_id=%s and deleted_at is null", (bid,))


@router.get("/beneficiaries", response_model=list[BeneficiaryDto], summary="List beneficiaries")
def list_beneficiaries(user: User, ctx: Ctx):
    rows = ctx.db.all("select * from beneficiaries where user_id=%s and deleted_at is null order by created_at", (user["id"],))
    rules = {r["beneficiary_id"]: r["id"] for r in ctx.db.all("select id, beneficiary_id from split_rules where user_id=%s and deleted_at is null", (user["id"],))}
    return [to_beneficiary_dto(b, rules.get(b["id"])) for b in rows]


@router.post(
    "/beneficiaries",
    status_code=201,
    response_model=BeneficiaryDto,
    summary="Save a beneficiary",
    description="The account is validated with the provider and the official account name is stored. Saving never sends money. "
    'For "Save and Create Split Rule", follow with POST /v1/split-rules.',
    dependencies=[limited("beneficiary-create", 20, 60)],
)
def create_beneficiary(body: BeneficiaryBody, user: User, request: Request, ctx: Ctx):
    rec = resolve_recipient(ctx, user["currency"], body.bank_code, body.account_number)
    b = ctx.db.one(
        """insert into beneficiaries (user_id, name, category, bank_code, bank_name, account_number, account_name, narration, currency)
           values (%s,%s,%s,%s,%s,%s,%s,%s,%s) returning *""",
        (user["id"], body.name, body.category, rec["bank_code"], rec["bank_name"], rec["account_number"], rec["account_name"], body.narration, user["currency"]),
    )
    assert b is not None
    audit(ctx.db, user_actor(request, user), "beneficiary.created", ("beneficiary", b["id"]), {"bankCode": rec["bank_code"]})
    return to_beneficiary_dto(b, None)


@router.get("/beneficiaries/{id}", response_model=BeneficiaryDetailDto, summary="Beneficiary detail, linked rule and recent transfers")
def get_beneficiary(id: UUID, user: User, ctx: Ctx):
    b = load_beneficiary(ctx, user, id)
    rule = ctx.db.one("select * from split_rules where beneficiary_id=%s and deleted_at is null", (b["id"],))
    recent = ctx.db.all("select * from transactions where beneficiary_id=%s order by created_at desc limit 10", (b["id"],))
    return {
        **to_beneficiary_dto(b, rule["id"] if rule else None),
        "splitRule": to_rule_dto(rule, b, user["kyc_status"] == "approved") if rule else None,
        "recentTransfers": [to_transaction_dto(t) for t in recent],
    }


@router.patch(
    "/beneficiaries/{id}",
    response_model=BeneficiaryDto,
    summary="Edit a beneficiary",
    description="Changing the bank or account number re-validates the account with the provider. In-flight transfers keep the details they were created with.",
)
def patch_beneficiary(id: UUID, body: BeneficiaryPatch, user: User, request: Request, ctx: Ctx):
    b = load_beneficiary(ctx, user, id)
    given = body.model_fields_set
    bank_changed = (body.bank_code is not None and body.bank_code != b["bank_code"]) or (
        body.account_number is not None and body.account_number != b["account_number"]
    )
    sets: dict[str, Any] = {}
    if body.name is not None:
        sets["name"] = body.name
    if body.category is not None:
        sets["category"] = body.category
    if "narration" in given:
        sets["narration"] = body.narration
    if bank_changed:
        sets.update(resolve_recipient(ctx, b["currency"], body.bank_code or b["bank_code"], body.account_number or b["account_number"]))
    cols = "".join(f"{k}=%s, " for k in sets)
    updated = ctx.db.one(f"update beneficiaries set {cols}updated_at=%s where id=%s returning *", (*sets.values(), ctx.now(), b["id"]))
    audit(
        ctx.db,
        user_actor(request, user),
        "beneficiary.updated",
        ("beneficiary", b["id"]),
        {"fields": sorted(body.model_dump(by_alias=True, include=given)), "revalidated": bank_changed},
    )
    return to_beneficiary_dto(updated or b, _rule_id(ctx, b["id"]))


@router.delete(
    "/beneficiaries/{id}",
    response_model=DeletedDto,
    summary="Remove a beneficiary",
    description="Its split rule is removed too (never redirected). Transfer history is kept.",
)
def delete_beneficiary(id: UUID, user: User, request: Request, ctx: Ctx):
    b = load_beneficiary(ctx, user, id)
    now = ctx.now()
    with ctx.db.tx() as tx:
        rule_id = tx.scalar("update split_rules set deleted_at=%s, updated_at=%s where beneficiary_id=%s and deleted_at is null returning id", (now, now, b["id"]))
        tx.execute("update beneficiaries set deleted_at=%s, updated_at=%s where id=%s", (now, now, b["id"]))
        audit(tx, user_actor(request, user), "beneficiary.deleted", ("beneficiary", b["id"]), {"deletedRuleId": rule_id})
    return {"ok": True, "deletedRuleId": rule_id}


@router.get("/beneficiaries/{id}/transfers", response_model=TransactionPage, summary="Full transfer history")
def beneficiary_transfers(id: UUID, user: User, ctx: Ctx, page: Annotated[PageParams, Depends()]):
    b = load_beneficiary(ctx, user, id)
    items = ctx.db.all(
        "select * from transactions where beneficiary_id=%s and user_id=%s order by created_at desc limit %s offset %s",
        (b["id"], user["id"], page.page_size, page.offset),
    )
    total = ctx.db.scalar("select count(*) from transactions where beneficiary_id=%s and user_id=%s", (b["id"], user["id"]))
    return paged_body([to_transaction_dto(t) for t in items], page.page, page.page_size, total)
