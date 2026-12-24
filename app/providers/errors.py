from __future__ import annotations

from typing import Literal

import httpx

Kind = Literal["definitive", "transient", "not_found"]


class ProviderError(Exception):
    """A provider call failed. 'transient': outcome unknown or temporary, safe to retry later.
    'definitive': the provider refused. 'not_found': the provider has no such object."""

    def __init__(self, provider: str, kind: Kind, code: str, message: str, http_status: int = 0):
        super().__init__(message)
        self.provider = provider
        self.kind = kind
        self.code = code
        self.message = message
        self.http_status = http_status


def request_json(client: httpx.Client, provider: str, method: str, url: str, **kwargs) -> tuple[int, dict]:
    """HTTP call where network failures and timeouts become transient ProviderErrors."""
    try:
        res = client.request(method, url, **kwargs)
    except httpx.TimeoutException as exc:
        raise ProviderError(provider, "transient", "timeout", f"{provider} timed out") from exc
    except httpx.HTTPError as exc:
        raise ProviderError(provider, "transient", "network", f"{provider} unreachable: {exc.__class__.__name__}") from exc
    try:
        body = res.json()
    except ValueError:
        body = {}
    return res.status_code, body if isinstance(body, dict) else {"data": body}
