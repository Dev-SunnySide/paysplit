"""Errors with a stable machine-readable code, rendered as {"error": {"code", "message", "details"}}."""

from __future__ import annotations

from typing import Any


class AppError(Exception):
    def __init__(self, status_code: int, code: str, message: str, details: dict[str, Any] | None = None):
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message
        self.details = details


def bad_request(code: str, message: str, details: dict[str, Any] | None = None) -> AppError:
    return AppError(400, code, message, details)


def unauthorized(message: str = "Authentication required", code: str = "unauthorized") -> AppError:
    return AppError(401, code, message)


def forbidden(code: str, message: str, details: dict[str, Any] | None = None) -> AppError:
    return AppError(403, code, message, details)


def not_found(what: str = "Resource") -> AppError:
    return AppError(404, "not_found", f"{what} not found")


def conflict(code: str, message: str, details: dict[str, Any] | None = None) -> AppError:
    return AppError(409, code, message, details)


def unprocessable(code: str, message: str, details: dict[str, Any] | None = None) -> AppError:
    return AppError(422, code, message, details)


def too_many(message: str = "Too many attempts, try again later") -> AppError:
    return AppError(429, "rate_limited", message)


def provider_unavailable(message: str = "A provider is temporarily unavailable. Please try again shortly.") -> AppError:
    return AppError(503, "provider_unavailable", message)
