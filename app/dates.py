"""
Timezone-aware calendar helpers. Pay cycles and expected salary dates are computed in the user's
own timezone (default Africa/Lagos), never in server time.
"""

from __future__ import annotations

import calendar
from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


def utcnow() -> datetime:
    return datetime.now(UTC)


def local_date_in(timezone: str, at: datetime) -> date:
    return at.astimezone(ZoneInfo(timezone)).date()


def days_in_month(year: int, month: int) -> int:
    return calendar.monthrange(year, month)[1]


def pay_cycle_of(timezone: str, at: datetime) -> str:
    """Pay cycle key 'YYYY-MM' for an instant, in the user's timezone."""
    d = local_date_in(timezone, at)
    return f"{d.year}-{d.month:02d}"


def expected_date_in_month(year: int, month: int, salary_day: int) -> date:
    """A salary day that does not exist in the month falls on the month's last day."""
    return date(year, month, min(salary_day, days_in_month(year, month)))


def next_expected_salary_date(salary_day: int, timezone: str, now: datetime) -> date:
    today = local_date_in(timezone, now)
    this_month = expected_date_in_month(today.year, today.month, salary_day)
    if this_month >= today:
        return this_month
    y, m = (today.year + 1, 1) if today.month == 12 else (today.year, today.month + 1)
    return expected_date_in_month(y, m, salary_day)


def start_of_local_day(d: date, timezone: str) -> datetime:
    """UTC instant of local midnight."""
    return datetime(d.year, d.month, d.day, tzinfo=ZoneInfo(timezone)).astimezone(UTC)


def add_days(d: date, days: int) -> date:
    return d + timedelta(days=days)


def is_valid_timezone(tz: str) -> bool:
    try:
        ZoneInfo(tz)
        return True
    except (ZoneInfoNotFoundError, ValueError):
        return False
