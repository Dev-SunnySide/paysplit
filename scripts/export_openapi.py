"""
Write the OpenAPI document to openapi.json without a database or provider keys.

    python -m scripts.export_openapi [output-path]
"""

from __future__ import annotations

import base64
import json
import sys
from pathlib import Path
from unittest.mock import MagicMock

from app.config import load_settings
from app.context import AppContext
from app.main import create_app
from app.providers.email import LogEmailSender
from app.providers.kyc.router import VerificationRouter
from app.security import FieldCipher


def main() -> int:
    out = Path(sys.argv[1] if len(sys.argv) > 1 else "openapi.json")
    settings = load_settings(
        _env_file=None,
        DATABASE_URL="postgresql://unused/unused",
        JWT_SECRET="x" * 40,
        DATA_ENCRYPTION_KEY=base64.b64encode(bytes(32)).decode(),
        HASH_PEPPER="x" * 20,
        PUBLIC_BASE_URL="https://paysplit-api.onrender.com",
    )
    ctx = AppContext(
        settings=settings,
        db=MagicMock(),  # never touched: the schema is built from the route definitions
        payments=None,
        verification=VerificationRouter([]),
        email=LogEmailSender(),
        cipher=FieldCipher(settings.DATA_ENCRYPTION_KEY),
    )
    spec = create_app(ctx).openapi()
    out.write_text(json.dumps(spec, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    ops = sum(1 for p in spec["paths"].values() for m in p if m in ("get", "post", "put", "patch", "delete"))
    print(f"wrote {out} ({len(spec['paths'])} paths, {ops} operations)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
