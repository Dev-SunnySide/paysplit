from __future__ import annotations

from typing import Annotated, Any
from uuid import UUID

from fastapi import APIRouter, Depends, Request
from pydantic import AfterValidator, BaseModel, Field

from app.api.common import COMMON_ERRORS, IdempotencyKey, PageParams, PositiveMoney, StrictBody, WalletCategory, paged_body, respond
from app.api.deps import Ctx, User, assert_kyc_approved, user_actor
from app.api.dto import RuleDto, TransactionDto, WalletDto, page_model, to_rule_dto, to_transaction_dto, to_wallet_dto
from app.context import AppContext
from app.errors import conflict, not_found, unprocessable
from app.references import new_reference
from app.services.audit import audit
from app.services.idempotency import with_idempotency
from app.services.ledger import Posting, balance_of, balances_of, get_user_account, get_wallet_account, lock_user, post_entry

router = APIRouter(tags=["Wallets"], responses=COMMON_ERRORS)

WalletName = Annotated[str, AfterValidator(str.strip), Field(min_length=1, max_length=60)]
Description = Annotated[str, AfterValidator(str.strip), Field(max_length=280)]


class WalletBody(StrictBody):
    name: WalletName
    category: WalletCategory
    target_amount: PositiveMoney | None = Field(default=None, description="Optional savings target. Informational: it never locks funds or changes splits.")
    description: Description | None = None


class WalletPatch(StrictBody):
    name: WalletName | None = None
    category: WalletCategory | None = None
    target_amount: PositiveMoney | None = None
    description: Description | None = None


class MoveBody(StrictBody):
    amount: PositiveMoney


class WalletDetailDto(WalletDto):
    total_allocated: int = Field(description="All successful split allocations into this wallet")
    total_moved_to_salary: int = Field(description="All successful moves back to the salary account")
    pending_amount: int
    split_rule: RuleDto | None
    recent_activity: list[TransactionDto]


class DeletedDto(BaseModel):
    ok: bool = True
    deletedRuleId: str | None


TransactionPage = page_model(TransactionDto, "TransactionPage")


def load_wallet(ctx: AppContext, user: dict[str, Any], wallet_id: UUID | str) -> dict[str, Any]:
    w = ctx.db.one("select * from wallets where id=%s and user_id=%s and deleted_at is null", (str(wallet_id), user["id"]))
    if not w:
        raise not_found("Wallet")  # also what another user's wallet looks like: no ownership leak
    return w


def _rule_for(ctx: AppContext, wallet_id: str) -> dict[str, Any] | None:
    return ctx.db.one("select * from split_rules where wallet_id=%s and deleted_at is null", (wallet_id,))


@router.get("/wallets", response_model=list[WalletDto], summary="List wallets with balances")
def list_wallets(user: User, ctx: Ctx):
    ws = ctx.db.all("select * from wallets where user_id=%s and deleted_at is null order by created_at", (user["id"],))
    accts = [get_wallet_account(ctx.db, user["id"], w["id"], w["currency"]) for w in ws]
    balances = balances_of(ctx.db, accts)
    rules = {r["wallet_id"]: r["id"] for r in ctx.db.all("select id, wallet_id from split_rules where user_id=%s and deleted_at is null", (user["id"],))}
    return [to_wallet_dto(w, balances.get(a, 0), rules.get(w["id"])) for w, a in zip(ws, accts)]


@router.post(
    "/wallets",
    status_code=201,
    response_model=WalletDto,
    summary="Create a wallet",
    description='Starts at a zero balance. For "Save Wallet and Create Split Rule", follow with POST /v1/split-rules using this wallet id.',
)
def create_wallet(body: WalletBody, user: User, request: Request, ctx: Ctx):
    with ctx.db.tx() as tx:
        w = tx.one(
            "insert into wallets (user_id, name, category, target_amount, description, currency) values (%s,%s,%s,%s,%s,%s) returning *",
            (user["id"], body.name, body.category, body.target_amount, body.description, user["currency"]),
        )
        assert w is not None
        get_wallet_account(tx, user["id"], w["id"], w["currency"])
        audit(tx, user_actor(request, user), "wallet.created", ("wallet", w["id"]))
    return to_wallet_dto(w, 0, None)


@router.get("/wallets/{id}", response_model=WalletDetailDto, summary="Wallet detail, target progress, linked rule and activity")
def get_wallet(id: UUID, user: User, ctx: Ctx):
    w = load_wallet(ctx, user, id)
    balance = balance_of(ctx.db, get_wallet_account(ctx.db, user["id"], w["id"], w["currency"]))
    rule = _rule_for(ctx, w["id"])
    totals = ctx.db.one(
        """select coalesce(sum(case when type='wallet_allocation' and status='success' then amount else 0 end),0) as allocated,
                  coalesce(sum(case when type='wallet_to_salary' and status='success' then amount else 0 end),0) as moved,
                  coalesce(sum(case when status in ('pending','retrying') then amount else 0 end),0) as pending
             from transactions where wallet_id=%s""",
        (w["id"],),
    ) or {}
    recent = ctx.db.all("select * from transactions where wallet_id=%s order by created_at desc limit 10", (w["id"],))
    return {
        **to_wallet_dto(w, balance, rule["id"] if rule else None),
        "totalAllocated": int(totals.get("allocated", 0)),
        "totalMovedToSalary": int(totals.get("moved", 0)),
        "pendingAmount": int(totals.get("pending", 0)),
        "splitRule": to_rule_dto(rule, w, user["kyc_status"] == "approved") if rule else None,
        "recentActivity": [to_transaction_dto(t) for t in recent],
    }


@router.patch("/wallets/{id}", response_model=WalletDto, summary="Edit a wallet (set targetAmount to null to remove the target)")
def patch_wallet(id: UUID, body: WalletPatch, user: User, request: Request, ctx: Ctx):
    w = load_wallet(ctx, user, id)
    given = body.model_fields_set
    sets = {f: getattr(body, f) for f in ("name", "category", "target_amount", "description") if f in given}
    if ("name" in sets and sets["name"] is None) or ("category" in sets and sets["category"] is None):
        raise unprocessable("invalid_field", "name and category cannot be null.")
    cols = "".join(f"{k}=%s, " for k in sets)
    updated = ctx.db.one(f"update wallets set {cols}updated_at=%s where id=%s returning *", (*sets.values(), ctx.now(), w["id"]))
    audit(ctx.db, user_actor(request, user), "wallet.updated", ("wallet", w["id"]), {"fields": sorted(body.model_dump(by_alias=True, include=given))})
    balance = balance_of(ctx.db, get_wallet_account(ctx.db, user["id"], w["id"], w["currency"]))
    rule = _rule_for(ctx, w["id"])
    return to_wallet_dto(updated or w, balance, rule["id"] if rule else None)


@router.delete(
    "/wallets/{id}",
    response_model=DeletedDto,
    summary="Remove a wallet",
    description="Only an empty wallet can be removed. Its split rule is removed too (never redirected). History is kept.",
)
def delete_wallet(id: UUID, user: User, request: Request, ctx: Ctx):
    w = load_wallet(ctx, user, id)
    with ctx.db.tx() as tx:
        lock_user(tx, user["id"])
        balance = balance_of(tx, get_wallet_account(tx, user["id"], w["id"], w["currency"]))
        if balance != 0:
            raise conflict("wallet_not_empty", "Move the balance to your salary account before removing this wallet.", {"balance": balance})
        now = ctx.now()
        rule_id = tx.scalar("update split_rules set deleted_at=%s, updated_at=%s where wallet_id=%s and deleted_at is null returning id", (now, now, w["id"]))
        tx.execute("update wallets set deleted_at=%s, updated_at=%s where id=%s", (now, now, w["id"]))
        audit(tx, user_actor(request, user), "wallet.deleted", ("wallet", w["id"]), {"deletedRuleId": rule_id})
    return {"ok": True, "deletedRuleId": rule_id}


@router.post(
    "/wallets/{id}/move-to-salary",
    status_code=201,
    response_model=TransactionDto,
    summary="Move to Salary Account",
    description="Internal movement from this wallet back to your salary account (no fee). Requires approved KYC and an Idempotency-Key header; "
    "replaying the key returns the original result.",
)
def move_to_salary(id: UUID, body: MoveBody, idempotency_key: IdempotencyKey, user: User, request: Request, ctx: Ctx):
    assert_kyc_approved(user)
    w = load_wallet(ctx, user, id)

    def run() -> tuple[int, Any]:
        with ctx.db.tx() as tx:
            lock_user(tx, user["id"])
            wallet_acct = get_wallet_account(tx, user["id"], w["id"], w["currency"])
            available = balance_of(tx, wallet_acct)
            if body.amount > available:
                raise unprocessable("insufficient_funds", "Amount exceeds the wallet balance.", {"available": available, "requested": body.amount})
            now = ctx.now()
            txn_id = tx.scalar(
                """insert into transactions (user_id, reference, type, status, amount, currency, description, source_label, destination_label,
                       category, wallet_id, completed_at)
                   values (%s,%s,'wallet_to_salary','success',%s,%s,%s,%s,'Salary account',%s,%s,%s) returning id""",
                (user["id"], new_reference("W2S", now), body.amount, w["currency"], f"Moved from {w['name']} to salary account", w["name"],
                 w["category"], w["id"], now),
            )
            post_entry(
                tx,
                reference=f"w2s:{txn_id}",
                kind="wallet_to_salary",
                description=f"Wallet {w['name']} -> salary account",
                currency=w["currency"],
                postings=[Posting(wallet_acct, "debit", body.amount), Posting(get_user_account(tx, user["id"], "salary", w["currency"]), "credit", body.amount)],
            )
            audit(tx, user_actor(request, user), "wallet.moved_to_salary", ("wallet", w["id"]), {"amount": body.amount})
        return 201, {"transactionId": txn_id}

    _, result, replayed = with_idempotency(ctx, f"user:{user['id']}:move-to-salary", idempotency_key, {"walletId": w["id"], "amount": body.amount}, run)
    txn = ctx.db.one("select * from transactions where id=%s", (result["transactionId"],))
    return respond(201, to_transaction_dto(txn), {"Idempotent-Replayed": str(replayed).lower()})  # type: ignore[arg-type]


@router.get("/wallets/{id}/transactions", response_model=TransactionPage, summary="Wallet transaction history")
def wallet_transactions(id: UUID, user: User, ctx: Ctx, page: Annotated[PageParams, Depends()]):
    w = load_wallet(ctx, user, id)
    items = ctx.db.all(
        "select * from transactions where wallet_id=%s and user_id=%s order by created_at desc limit %s offset %s",
        (w["id"], user["id"], page.page_size, page.offset),
    )
    total = ctx.db.scalar("select count(*) from transactions where wallet_id=%s and user_id=%s", (w["id"], user["id"]))
    return paged_body([to_transaction_dto(t) for t in items], page.page, page.page_size, total)


