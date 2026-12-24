"""Shared request/response building blocks. Models here drive validation AND the OpenAPI document."""

from __future__ import annotations

import re
from datetime import datetime
from typing import Annotated, Any, Literal

from fastapi import Header, Query
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse
from pydantic import AfterValidator, BaseModel, ConfigDict, EmailStr, Field
from pydantic.alias_generators import to_camel

from app.services.auth import password_problem


class CamelModel(BaseModel):
    """JSON uses camelCase; Python uses snake_case."""

    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="ignore")


class StrictBody(CamelModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid", str_strip_whitespace=False)


def _lower(v: str) -> str:
    return v.strip().lower()


def _password(v: str) -> str:
    problem = password_problem(v)
    if problem:
        raise ValueError(problem)
    return v


Email = Annotated[EmailStr, AfterValidator(_lower), Field(max_length=254)]
Password = Annotated[str, AfterValidator(_password), Field(description="At least 10 characters with an uppercase letter, a lowercase letter and a number.")]
Money = Annotated[int, Field(ge=0, description="Integer amount in minor units (kobo for NGN). 100 = ₦1.00")]
PositiveMoney = Annotated[int, Field(gt=0, le=10_000_000_000, description="Integer amount in minor units (kobo for NGN), > 0")]
Currency = Annotated[str, Field(min_length=3, max_length=3, description="ISO 4217 currency code")]
Name = Annotated[str, AfterValidator(lambda s: s.strip()), Field(min_length=1, max_length=80)]

WALLET_CATEGORIES = ("savings", "emergency", "rent", "bills", "education", "travel", "investment", "other")
BENEFICIARY_CATEGORIES = ("family", "personal", "rent", "utilities", "education", "bills", "other")
WalletCategory = Literal["savings", "emergency", "rent", "bills", "education", "travel", "investment", "other"]
BeneficiaryCategory = Literal["family", "personal", "rent", "utilities", "education", "bills", "other"]
KycStatus = Literal["not_started", "in_progress", "pending_review", "action_required", "approved", "rejected", "reverification_required"]


class ErrorBody(BaseModel):
    code: str = Field(description="Stable machine-readable error code")
    message: str
    details: dict[str, Any] | None = None


class ErrorResponse(BaseModel):
    """Error envelope used by every non-2xx response."""

    error: ErrorBody


COMMON_ERRORS: dict[int | str, dict[str, Any]] = {
    code: {"model": ErrorResponse, "description": desc}
    for code, desc in [
        (400, "Validation failed or bad request"),
        (401, "Missing or invalid credentials"),
        (403, "Not allowed (e.g. email or KYC not verified)"),
        (404, "Not found"),
        (409, "Conflict with the current state"),
        (422, "Rejected by a business rule"),
        (429, "Rate limited"),
        (503, "A provider is temporarily unavailable"),
    ]
}


class Ok(BaseModel):
    ok: Literal[True] = True


class Accepted(BaseModel):
    message: str


def paged_body(items: list[Any], page: int, page_size: int, total: int) -> dict[str, Any]:
    return {"items": items, "page": page, "pageSize": page_size, "total": int(total)}


class PageParams:
    def __init__(self, page: Annotated[int, Query(ge=1)] = 1, page_size: Annotated[int, Query(alias="pageSize", ge=1, le=100)] = 20):
        self.page = page
        self.page_size = page_size

    @property
    def offset(self) -> int:
        return (self.page - 1) * self.page_size


IdempotencyKey = Annotated[
    str,
    Header(
        alias="Idempotency-Key",
        min_length=8,
        max_length=200,
        description="Unique client-generated key (e.g. a UUID). Replaying the same key returns the original result and never moves money twice.",
    ),
]


def respond(status: int, body: Any, headers: dict[str, str] | None = None) -> JSONResponse:
    return JSONResponse(status_code=status, content=jsonable_encoder(body), headers=headers)


def iso(d: datetime | None) -> str | None:
    return d.isoformat().replace("+00:00", "Z") if d else None


UUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
