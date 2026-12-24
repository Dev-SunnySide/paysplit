"""Password hashing, tokens, keyed hashes and field encryption."""

from __future__ import annotations

import base64
import hashlib
import hmac
import secrets

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

_SCRYPT = {"n": 2**15, "r": 8, "p": 1}
_MAXMEM = 64 * 1024 * 1024


def _b64(b: bytes) -> str:
    return base64.b64encode(b).decode()


def _b64url(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def _unb64url(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def hash_password(password: str) -> str:
    """scrypt, encoded as scrypt$N$r$p$salt$hash."""
    salt = secrets.token_bytes(16)
    digest = hashlib.scrypt(password.encode(), salt=salt, dklen=64, maxmem=_MAXMEM, **_SCRYPT)
    return "$".join(["scrypt", str(_SCRYPT["n"]), str(_SCRYPT["r"]), str(_SCRYPT["p"]), _b64(salt), _b64(digest)])


def verify_password(password: str, encoded: str) -> bool:
    try:
        alg, n, r, p, salt_b64, hash_b64 = encoded.split("$")
    except ValueError:
        return False
    if alg != "scrypt":
        return False
    expected = base64.b64decode(hash_b64)
    actual = hashlib.scrypt(
        password.encode(), salt=base64.b64decode(salt_b64), n=int(n), r=int(r), p=int(p), dklen=len(expected), maxmem=_MAXMEM
    )
    return hmac.compare_digest(actual, expected)


_dummy_hash: str | None = None


def dummy_password_hash() -> str:
    """A real hash of a random password, used to equalise login timing for unknown emails."""
    global _dummy_hash
    if _dummy_hash is None:
        _dummy_hash = hash_password(secrets.token_hex(16))
    return _dummy_hash


def random_token(nbytes: int = 32) -> str:
    return secrets.token_urlsafe(nbytes)


def random_numeric_code(digits: int = 6) -> str:
    return str(secrets.randbelow(10**digits)).zfill(digits)


def sha256(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def keyed_hash(pepper: str, value: str) -> str:
    """HMAC-SHA256 with a server pepper: for one-time codes and identity-number lookups."""
    return hmac.new(pepper.encode(), value.encode(), hashlib.sha256).hexdigest()


def safe_equal(a: str, b: str) -> bool:
    return hmac.compare_digest(a.encode(), b.encode())


class FieldCipher:
    """AES-256-GCM field encryption for PII at rest (BVN/NIN). Output: v1.iv.tag.ciphertext (base64url)."""

    def __init__(self, base64_key: str):
        key = base64.b64decode(base64_key)
        if len(key) != 32:
            raise ValueError("encryption key must be 32 bytes")
        self._aes = AESGCM(key)

    def encrypt(self, plain: str) -> str:
        iv = secrets.token_bytes(12)
        sealed = self._aes.encrypt(iv, plain.encode(), None)
        ct, tag = sealed[:-16], sealed[-16:]
        return ".".join(["v1", _b64url(iv), _b64url(tag), _b64url(ct)])

    def decrypt(self, encoded: str) -> str:
        parts = encoded.split(".")
        if len(parts) != 4 or parts[0] != "v1":
            raise ValueError("unsupported ciphertext")
        _, iv, tag, ct = parts
        return self._aes.decrypt(_unb64url(iv), _unb64url(ct) + _unb64url(tag), None).decode()


def mask_account_number(value: str) -> str:
    return value if len(value) <= 4 else "*" * (len(value) - 4) + value[-4:]


def mask_email(email: str) -> str:
    local, _, domain = email.partition("@")
    return f"{local[:2]}***@{domain}"
