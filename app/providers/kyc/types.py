"""Verification port: one interface, one normalised result, whatever the region or vendor."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal, Protocol

IdType = Literal["BVN", "NIN"]


@dataclass
class IdentityResult:
    outcome: Literal["passed", "mismatch", "not_found"]
    reason: str | None = None
    matched_name: str | None = None
    photo_available: bool = False
    raw: dict[str, Any] = field(default_factory=dict)


@dataclass
class LivenessResult:
    outcome: Literal["passed", "failed"]
    reason: str | None = None
    retryable: bool = True
    liveness_score: float | None = None
    face_match_score: float | None = None


class VerificationProvider(Protocol):
    name: str
    countries: list[str]
    supported_id_types: list[IdType]
    requires_liveness: bool

    def verify_identity(self, *, id_type: IdType, id_number: str, first_name: str, last_name: str) -> IdentityResult: ...
    def verify_liveness(self, *, id_type: IdType, id_number: str, selfie_base64: str) -> LivenessResult: ...
