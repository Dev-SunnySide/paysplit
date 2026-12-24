from __future__ import annotations

from app.providers.kyc.types import VerificationProvider


class VerificationRouter:
    """Picks the verification adapter for a user's country. Supporting another region means
    registering one more adapter here; nothing else in the codebase changes."""

    def __init__(self, adapters: list[VerificationProvider]):
        self.adapters = adapters

    def for_country(self, country: str) -> VerificationProvider | None:
        return next((a for a in self.adapters if country.upper() in a.countries), None)

    def supported_countries(self) -> list[str]:
        return sorted({c for a in self.adapters for c in a.countries})
