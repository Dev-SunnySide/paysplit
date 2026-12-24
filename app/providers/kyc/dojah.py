"""
Dojah adapter (Nigeria): BVN or NIN identity check, then liveness + selfie-to-ID face match.
Docs: https://docs.dojah.io. Sandbox base URL https://sandbox.dojah.io.
Auth: `AppId` header plus the raw secret key in `Authorization` (no "Bearer").
"""

from __future__ import annotations

import re
import unicodedata
from typing import Any
from urllib.parse import urlencode

import httpx

from app.providers.errors import ProviderError, request_json
from app.providers.kyc.types import IdentityResult, IdType, LivenessResult

FACE_MATCH_THRESHOLD = 80


def _normalise(name: str) -> str:
    return re.sub(r"[^a-z]", "", unicodedata.normalize("NFKD", name.strip().lower()))


def _strip_data_url(value: str) -> str:
    i = value.find("base64,")
    return value[i + len("base64,") :] if i >= 0 else value


class DojahProvider:
    name = "dojah"
    countries = ["NG"]
    supported_id_types: list[IdType] = ["BVN", "NIN"]
    requires_liveness = True

    def __init__(self, *, base_url: str, app_id: str, secret_key: str):
        self.base_url = base_url.rstrip("/")
        self.app_id = app_id
        self.secret_key = secret_key
        self._client = httpx.Client(timeout=30.0)

    def _call(self, method: str, path: str, body: Any = None) -> tuple[int, dict]:
        headers = {"AppId": self.app_id, "Authorization": self.secret_key, "Accept": "application/json"}
        status, data = request_json(self._client, self.name, method, f"{self.base_url}{path}", headers=headers, json=body)
        if status in (408, 424, 429, 500, 502, 503, 504):
            raise ProviderError(self.name, "transient", f"http_{status}", str(data.get("error") or f"Dojah responded {status}"), status)
        if status in (401, 402, 403):
            # Misconfiguration or billing problem on our side, not the user's fault.
            raise ProviderError(self.name, "transient", f"http_{status}", f"Dojah rejected our credentials ({status})", status)
        return status, data

    def verify_identity(self, *, id_type: IdType, id_number: str, first_name: str, last_name: str) -> IdentityResult:
        if id_type == "BVN":
            q = urlencode({"bvn": id_number, "first_name": first_name, "last_name": last_name})
            status, body = self._call("GET", f"/api/v1/kyc/bvn?{q}")
            if status != 200:
                return IdentityResult("not_found", str(body.get("error") or "BVN could not be verified"))
            e = body.get("entity") or {}
            if not (e.get("bvn") or {}).get("status"):
                return IdentityResult("not_found", "BVN not found")
            if not (e.get("first_name") or {}).get("status") or not (e.get("last_name") or {}).get("status"):
                return IdentityResult("mismatch", "The name on your PaySplit profile does not match the BVN record")
            return IdentityResult("passed", matched_name=f"{first_name} {last_name}", photo_available=True, raw={"bvnMatch": True})

        status, body = self._call("GET", f"/api/v1/kyc/nin?{urlencode({'nin': id_number})}")
        if status != 200:
            return IdentityResult("not_found", str(body.get("error") or "NIN could not be verified"))
        e = body.get("entity") or {}
        if not e.get("first_name") or not e.get("last_name"):
            return IdentityResult("not_found", "NIN not found")
        record = {_normalise(n) for n in (e.get("first_name"), e.get("last_name"), e.get("middle_name")) if n}
        # Never keep the government photo or full record: only what the audit trail needs.
        raw = {"recordName": f"{e['first_name']} {e['last_name']}"}
        if _normalise(first_name) not in record or _normalise(last_name) not in record:
            return IdentityResult("mismatch", "The name on your PaySplit profile does not match the NIN record", raw=raw)
        return IdentityResult("passed", matched_name=raw["recordName"], photo_available=bool(e.get("photo")), raw=raw)

    def verify_liveness(self, *, id_type: IdType, id_number: str, selfie_base64: str) -> LivenessResult:
        image = _strip_data_url(selfie_base64)
        status, body = self._call("POST", "/api/v1/ml/liveness", {"image": image})
        entity = body.get("entity") or {}
        liveness = entity.get("liveness") or {}
        face = entity.get("face") or {}
        score = liveness.get("liveness_probability")
        if status != 200:
            return LivenessResult("failed", str(body.get("error") or "Selfie could not be processed"), liveness_score=score)
        if face and face.get("face_detected") is False:
            return LivenessResult("failed", "No face was detected in the selfie", liveness_score=score)
        if face.get("multiface_detected"):
            return LivenessResult("failed", "More than one face was detected", liveness_score=score)
        if not liveness.get("liveness_check"):
            return LivenessResult("failed", "Liveness check did not pass", liveness_score=score)

        path, field = ("/api/v1/kyc/bvn/verify", "bvn") if id_type == "BVN" else ("/api/v1/kyc/nin/verify", "nin")
        status, body = self._call("POST", path, {field: id_number, "selfie_image": image, "threshold": FACE_MATCH_THRESHOLD})
        sv = (body.get("entity") or {}).get("selfie_verification")
        match_score = (sv or {}).get("confidence_value")
        if status != 200 or not sv:
            return LivenessResult("failed", str(body.get("error") or "Face match could not be completed"), liveness_score=score, face_match_score=match_score)
        if not sv.get("match"):
            return LivenessResult("failed", "Selfie does not match the identity record", liveness_score=score, face_match_score=match_score)
        return LivenessResult("passed", liveness_score=score, face_match_score=match_score)
