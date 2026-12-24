from __future__ import annotations

import base64
from datetime import UTC, date, datetime

import pytest

from app.dates import expected_date_in_month, next_expected_salary_date, pay_cycle_of, start_of_local_day
from app.money import format_money, percentage_of
from app.security import FieldCipher, hash_password, mask_account_number, verify_password


def test_salary_day_clamps_to_short_months():
    assert expected_date_in_month(2027, 2, 31) == date(2027, 2, 28)
    assert expected_date_in_month(2028, 2, 31) == date(2028, 2, 29)
    assert expected_date_in_month(2027, 4, 31) == date(2027, 4, 30)


def test_next_expected_date_uses_user_timezone():
    # 23:30 UTC on 24 Dec is already 25 Dec in Lagos (UTC+1).
    at = datetime(2026, 12, 24, 23, 30, tzinfo=UTC)
    assert next_expected_salary_date(25, "Africa/Lagos", at) == date(2026, 12, 25)
    assert next_expected_salary_date(20, "Africa/Lagos", at) == date(2027, 1, 20)


def test_pay_cycle_by_local_month():
    at = datetime(2026, 12, 31, 23, 30, tzinfo=UTC)
    assert pay_cycle_of("Africa/Lagos", at) == "2027-01"
    assert pay_cycle_of("UTC", at) == "2026-12"


def test_local_midnight():
    assert start_of_local_day(date(2026, 12, 22), "Africa/Lagos") == datetime(2026, 12, 21, 23, 0, tzinfo=UTC)


def test_percentages_in_integer_kobo():
    assert percentage_of(60_000_000, 1000) == 6_000_000
    assert percentage_of(333, 3333) == 110
    big = 2**62
    assert percentage_of(big, 10_000) == big  # exact, no float rounding


def test_format_naira():
    assert format_money(60_000_000, "NGN") == "₦600,000.00"


def test_field_encryption_round_trip_and_tamper():
    c = FieldCipher(base64.b64encode(b"\x01" * 32).decode())
    a = c.encrypt("22222222222")
    assert a != c.encrypt("22222222222")
    assert c.decrypt(a) == "22222222222"
    v, iv, tag, ct = a.split(".")
    tampered = ".".join([v, iv, tag, ("B" if ct[0] == "A" else "A") + ct[1:]])
    with pytest.raises(Exception):
        c.decrypt(tampered)


def test_mask_account_number():
    assert mask_account_number("0123456789") == "******6789"


def test_password_hashing():
    h = hash_password("Str0ngPassw0rd")
    assert h.startswith("scrypt$")
    assert verify_password("Str0ngPassw0rd", h)
    assert not verify_password("wrong", h)


def test_rate_limiter_fixed_window():
    from app.api.deps import RateLimiter

    rl = RateLimiter()
    assert all(rl.hit("auth", "1.2.3.4", 3, 60) is None for _ in range(3))
    assert rl.hit("auth", "1.2.3.4", 3, 60) is not None  # 4th request in the window
    assert rl.hit("auth", "5.6.7.8", 3, 60) is None  # per client
    assert rl.hit("other", "1.2.3.4", 3, 60) is None  # per bucket
