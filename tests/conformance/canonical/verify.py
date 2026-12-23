#!/usr/bin/env python3
"""Independent Python runner for the canonical JSON strict-v2 vectors.

Implements the encoder using json.dumps for strings and an explicit UTF-16
code-unit key sort (RFC 8785 / ES JSON key order), then hashes with Python's
stdlib hashlib.sha3_256. Does not import any Totem package.
"""
from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
FIXTURE = HERE.parents[2] / "packages" / "core" / "test-vectors" / "canonical-json-strict-v1.json"


def canonical_json(value) -> str:
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        return json.dumps(value, allow_nan=False)
    if isinstance(value, list):
        return "[" + ",".join(canonical_json(item) for item in value) + "]"
    if isinstance(value, dict):
        keys = sorted(value.keys(), key=lambda k: k.encode("utf-16-be"))
        parts = [
            json.dumps(k, ensure_ascii=False) + ":" + canonical_json(value[k])
            for k in keys
        ]
        return "{" + ",".join(parts) + "}"
    raise TypeError(f"unsupported value type: {type(value)!r}")


def digest(domain: str, canonical: str) -> str:
    return hashlib.sha3_256((domain + canonical).encode("utf-8")).hexdigest()


def main() -> int:
    fixture = json.loads(FIXTURE.read_text(encoding="utf-8"))
    failures = 0
    for vector in fixture["vectors"]:
        encoded = canonical_json(vector["value"])
        hash_hex = digest(vector["domain"], encoded)
        if encoded != vector["canonicalJson"]:
            failures += 1
            print(f"FAIL {vector['name']}: canonical JSON mismatch", file=sys.stderr)
            print(f"  expected: {vector['canonicalJson']}", file=sys.stderr)
            print(f"  actual:   {encoded}", file=sys.stderr)
        if hash_hex != vector["sha3_256"]:
            failures += 1
            print(f"FAIL {vector['name']}: SHA3-256 mismatch", file=sys.stderr)
            print(f"  expected: {vector['sha3_256']}", file=sys.stderr)
            print(f"  actual:   {hash_hex}", file=sys.stderr)
    if failures:
        print(f"{failures} failure(s) across {len(fixture['vectors'])} vector(s)", file=sys.stderr)
        return 1
    print(f"OK: {len(fixture['vectors'])} canonical JSON vectors (Python)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
