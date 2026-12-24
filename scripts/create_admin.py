"""
Create an admin (or reset an existing admin's password). Admins cannot self-register.

    ADMIN_PASSWORD=... python -m scripts.create_admin --email ops@example.com --first Ada --last Okafor

The password comes from the ADMIN_PASSWORD environment variable so it never lands in shell history.
"""

from __future__ import annotations

import argparse
import os
import sys

from app.config import load_settings
from app.db import Database, run_migrations
from app.services.admins import upsert_admin


def main() -> int:
    p = argparse.ArgumentParser(description="Create or reset a PaySplit admin")
    p.add_argument("--email", required=True)
    p.add_argument("--first", default="Admin")
    p.add_argument("--last", default="User")
    args = p.parse_args()
    password = os.environ.get("ADMIN_PASSWORD")
    if not password:
        print("Set ADMIN_PASSWORD in the environment.", file=sys.stderr)
        return 1
    settings = load_settings()
    run_migrations(settings.DATABASE_URL)
    db = Database(settings.DATABASE_URL, 2)
    try:
        admin_id, created = upsert_admin(db, email=args.email, password=password, first_name=args.first, last_name=args.last)
    except ValueError as err:
        print(err, file=sys.stderr)
        return 1
    finally:
        db.close()
    print(f"Admin created ({admin_id})" if created else f"Admin password reset ({admin_id})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
