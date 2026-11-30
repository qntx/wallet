#!/usr/bin/env python3
"""SLIP-39 interop vectors: python-shamir-mnemonic 0.3.0 with a deterministic RANDOM_BYTES tape.

    pip install shamir-mnemonic==0.3.0
    python3 scripts/vectors/slip39-interop.py

The tape is a SHA-256 counter stream seeded per case; each case records the exact bytes consumed
(identifier draw first, then the split draws in the reference implementation's order).
"""
import hashlib
import json
import os

import shamir_mnemonic.shamir as shamir
from shamir_mnemonic import EncryptedMasterSecret
from shamir_mnemonic.shamir import split_ems


class Tape:
    def __init__(self, label: str):
        self.label = label.encode()
        self.counter = 0
        self.buf = b""
        self.consumed = bytearray()

    def __call__(self, n: int) -> bytes:
        while len(self.buf) < n:
            self.buf += hashlib.sha256(self.label + self.counter.to_bytes(4, "big")).digest()
            self.counter += 1
        out, self.buf = self.buf[:n], self.buf[n:]
        self.consumed += out
        return out


CASES = [
    {
        "description": "1-of-1 single group, 128-bit, extendable, no passphrase",
        "groupThreshold": 1,
        "groups": [[1, 1]],
        "masterSecret": "00" * 16,
        "passphrase": "",
        "extendable": True,
        "iterationExponent": 1,
    },
    {
        "description": "single group 2-of-3, 128-bit, extendable, e=1, no passphrase",
        "groupThreshold": 1,
        "groups": [[2, 3]],
        "masterSecret": hashlib.sha256(b"qntx slip39 interop two").hexdigest()[:32],
        "passphrase": "",
        "extendable": True,
        "iterationExponent": 1,
    },
    {
        "description": "single group 3-of-5, 256-bit, not extendable, e=0, passphrase",
        "groupThreshold": 1,
        "groups": [[3, 5]],
        "masterSecret": hashlib.sha256(b"qntx slip39 interop three").hexdigest(),
        "passphrase": "qntx interop",
        "extendable": False,
        "iterationExponent": 0,
    },
    {
        "description": "multi-group GT=2 of [(1,1),(2,3),(3,5)], 128-bit, extendable, e=2, passphrase",
        "groupThreshold": 2,
        "groups": [[1, 1], [2, 3], [3, 5]],
        "masterSecret": hashlib.sha256(b"qntx slip39 interop four").hexdigest()[:32],
        "passphrase": "qntx interop",
        "extendable": True,
        "iterationExponent": 2,
    },
    {
        "description": "multi-group GT=3 of [(2,2),(1,1),(2,4),(3,3)], 256-bit, not extendable, e=1, passphrase",
        "groupThreshold": 3,
        "groups": [[2, 2], [1, 1], [2, 4], [3, 3]],
        "masterSecret": hashlib.sha256(b"qntx slip39 interop five").hexdigest(),
        "passphrase": "qntx interop",
        "extendable": False,
        "iterationExponent": 1,
    },
]


def main() -> None:
    out_cases = []
    for i, case in enumerate(CASES):
        tape = Tape(f"qntx slip39 interop case {i}")
        shamir.RANDOM_BYTES = tape
        identifier = shamir._random_identifier()
        master_secret = bytes.fromhex(case["masterSecret"])
        passphrase = case["passphrase"].encode("ascii")
        ems = EncryptedMasterSecret.from_master_secret(
            master_secret, passphrase, identifier, case["extendable"], case["iterationExponent"]
        )
        grouped = split_ems(
            case["groupThreshold"], [tuple(g) for g in case["groups"]], ems
        )
        mnemonics = [[share.mnemonic() for share in group] for group in grouped]
        out_cases.append(
            {
                "description": case["description"],
                "groupThreshold": case["groupThreshold"],
                "groups": case["groups"],
                "masterSecret": case["masterSecret"],
                "passphrase": case["passphrase"],
                "extendable": case["extendable"],
                "iterationExponent": case["iterationExponent"],
                "identifier": identifier,
                "ems": ems.ciphertext.hex(),
                "tape": bytes(tape.consumed).hex(),
                "mnemonics": mnemonics,
            }
        )
    shamir.RANDOM_BYTES = __import__("secrets").token_bytes
    doc = {
        "comment": "SLIP-39 interop vectors. Deterministic RANDOM_BYTES tape: SHA-256 counter stream of "
        "'qntx slip39 interop case <i>' (u32be counter); consumed in reference order — 2 identifier bytes "
        "first, then per split T-2 random shares of n bytes then the n-4 digest random part, group split "
        "before member splits. Regenerate: pip install shamir-mnemonic==0.3.0 && python3 scripts/vectors/slip39-interop.py",
        "generator": "shamir-mnemonic 0.3.0",
        "cases": out_cases,
    }
    here = os.path.dirname(os.path.abspath(__file__))
    target = os.path.join(here, "..", "..", "vectors", "slip39-interop.json")
    with open(target, "w") as f:
        json.dump(doc, f, indent=2)
        f.write("\n")
    print(f"wrote {target}: {len(out_cases)} cases")


if __name__ == "__main__":
    main()
