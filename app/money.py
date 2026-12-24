"""
Money helpers. Every amount is an integer count of minor units (kobo for NGN). Python ints are
exact, and percentages always round DOWN, so allocations can never exceed their base.
"""

from __future__ import annotations

MINOR_UNITS = {"NGN": 2, "USD": 2, "GHS": 2, "KES": 2, "ZAR": 2}
SYMBOLS = {"NGN": "₦", "USD": "$", "GHS": "GH₵", "KES": "KSh", "ZAR": "R"}


def assert_minor(amount: int, field: str = "amount") -> int:
    if not isinstance(amount, int) or isinstance(amount, bool) or amount < 0:
        raise ValueError(f"{field} must be a non-negative integer number of minor units")
    return amount


def percentage_of(base: int, bps: int) -> int:
    """floor(base * bps / 10000). 10000 bps = 100%."""
    assert_minor(base, "base")
    if not isinstance(bps, int) or not 0 <= bps <= 10_000:
        raise ValueError("bps must be 0..10000")
    return base * bps // 10_000


def format_money(amount: int, currency: str = "NGN") -> str:
    """60000000 NGN -> '₦600,000.00'."""
    digits = MINOR_UNITS.get(currency, 2)
    sign = "-" if amount < 0 else ""
    major, minor = divmod(abs(amount), 10**digits)
    symbol = SYMBOLS.get(currency, f"{currency} ")
    return f"{sign}{symbol}{major:,}.{minor:0{digits}d}"
