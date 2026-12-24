from __future__ import annotations

import secrets
from datetime import datetime


def new_reference(prefix: str, at: datetime) -> str:
    """Human-friendly unique references, e.g. SPL-20261222-7F3A9C2E4B1D."""
    return f"{prefix}-{at.strftime('%Y%m%d')}-{secrets.token_hex(6).upper()}"
