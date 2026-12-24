"""
Read-only smoke test against the HePaid sandbox using HEPAID_SECRET_KEY from .env.
Checks the key works and prints the bank count and wallet balances. Never prints the key.

    python -m scripts.smoke_hepaid
"""

from __future__ import annotations

import json
import sys

from app.config import load_settings
from app.providers.payments.hepaid import HePaidProvider


def main() -> int:
    s = load_settings()
    if not s.HEPAID_SECRET_KEY:
        print("HEPAID_SECRET_KEY is not set", file=sys.stderr)
        return 1
    hepaid = HePaidProvider(base_url=s.HEPAID_BASE_URL, secret_key=s.HEPAID_SECRET_KEY, webhook_secret=s.HEPAID_WEBHOOK_SECRET)
    banks = hepaid.list_banks("NGN")
    print(f"banks: {len(banks)} (e.g. {'; '.join(b['code'] + ' ' + b['name'] for b in banks[:3])})")
    print("balances:", json.dumps(hepaid.get_balances()))
    print("webhook secret configured:", bool(s.HEPAID_WEBHOOK_SECRET))
    return 0


if __name__ == "__main__":
    sys.exit(main())
