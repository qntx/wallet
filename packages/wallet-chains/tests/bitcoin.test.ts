import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { secp256k1 } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { HDKey } from "@scure/bip32";
import { mnemonicToSeedSync } from "@scure/bip39";
import { Address, OutScript, WIF, p2pkh, p2sh, p2tr, p2wpkh } from "@scure/btc-signer/payment.js";
import { Transaction } from "@scure/btc-signer/transaction.js";
import { NETWORK } from "@scure/btc-signer/utils.js";
import { describe, expect, it } from "vite-plus/test";

import { changeScanReach, decodeBitcoinPsbt, normalizeBitcoin } from "../src/bitcoin/index.ts";
import { bip322ToSign, bip322ToSpendTxid, pushData } from "../src/bitcoin/message.ts";
import { signBitcoinMessage, signBitcoinPsbt } from "../src/bitcoin/sign.ts";
import { verifyBitcoinMessage } from "../src/bitcoin/verify.ts";
import { ChainError } from "../src/index.ts";

const expectedHash = (message: string): Uint8Array => {
  const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
  const push = (d: Uint8Array): Uint8Array => {
    const o = new Uint8Array(1 + d.length);
    o[0] = d.length;
    o.set(d, 1);
    return o;
  };
  const prefix = utf8("Bitcoin Signed Message:\n");
  const msg = utf8(message);
  const data = new Uint8Array(prefix.length + 1 + msg.length + 1);
  data.set(push(prefix), 0);
  data.set(push(msg), prefix.length + 1);
  return sha256(sha256(data));
};

type BtcVectors = {
  mnemonic: string;
  bip84: { path: string; addresses: Record<string, string> };
  bip49: { path: string; addresses: Record<string, string> };
  bip44: { path: string; addresses: Record<string, string> };
  bip86: { path: string; addresses: Record<string, string> };
  bip322: {
    address: string;
    wif: string;
    txHashes: ReadonlyArray<{
      message: string;
      messageHash: string;
      toSpendTxHash: string;
      toSignTxHash: string;
    }>;
    simple: ReadonlyArray<{
      message: string;
      signatures: ReadonlyArray<string>;
      type?: string;
      wif?: string;
      address?: string;
    }>;
  };
  legacyMessage: { wif: string; address: string; message: string; signature: string };
};

const isRec = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isStrMap = (v: unknown): v is Record<string, string> =>
  isRec(v) && Object.values(v).every((x) => typeof x === "string");

const readVectors = (): BtcVectors => {
  const raw: unknown = JSON.parse(
    readFileSync(resolve(import.meta.dirname, "../../../vectors/chains/bitcoin.json"), "utf8"),
  );
  if (
    !isRec(raw) ||
    typeof raw["mnemonic"] !== "string" ||
    !isRec(raw["bip84"]) ||
    !isStrMap(raw["bip84"]["addresses"]) ||
    !isRec(raw["bip49"]) ||
    !isStrMap(raw["bip49"]["addresses"]) ||
    !isRec(raw["bip44"]) ||
    !isStrMap(raw["bip44"]["addresses"]) ||
    !isRec(raw["bip86"]) ||
    !isStrMap(raw["bip86"]["addresses"]) ||
    !isRec(raw["bip322"]) ||
    typeof raw["bip322"]["address"] !== "string" ||
    typeof raw["bip322"]["wif"] !== "string" ||
    !Array.isArray(raw["bip322"]["simple"]) ||
    !isRec(raw["legacyMessage"]) ||
    !isStrMap(raw["legacyMessage"])
  ) {
    throw new Error("malformed bitcoin vectors");
  }
  const v = raw["bip322"];
  const txHashes = (v["txHashes"] as ReadonlyArray<unknown>).map((t) => {
    if (
      !isRec(t) ||
      typeof t["message"] !== "string" ||
      typeof t["toSpendTxHash"] !== "string" ||
      typeof t["toSignTxHash"] !== "string" ||
      typeof t["messageHash"] !== "string"
    ) {
      throw new Error("malformed txHashes");
    }
    return {
      message: t["message"],
      messageHash: t["messageHash"],
      toSpendTxHash: t["toSpendTxHash"],
      toSignTxHash: t["toSignTxHash"],
    };
  });
  const simple = v["simple"] as ReadonlyArray<{
    message: string;
    signatures: ReadonlyArray<string>;
    type?: string;
    wif?: string;
    address?: string;
  }>;
  return {
    mnemonic: raw["mnemonic"],
    bip84: { path: String(raw["bip84"]["path"]), addresses: raw["bip84"]["addresses"] },
    bip49: { path: String(raw["bip49"]["path"]), addresses: raw["bip49"]["addresses"] },
    bip44: { path: String(raw["bip44"]["path"]), addresses: raw["bip44"]["addresses"] },
    bip86: { path: String(raw["bip86"]["path"]), addresses: raw["bip86"]["addresses"] },
    bip322: {
      address: typeof v["address"] === "string" ? v["address"] : "",
      wif: typeof v["wif"] === "string" ? v["wif"] : "",
      txHashes,
      simple,
    },
    legacyMessage: {
      wif: String(raw["legacyMessage"]["wif"]),
      address: String(raw["legacyMessage"]["address"]),
      message: String(raw["legacyMessage"]["message"]),
      signature: String(raw["legacyMessage"]["signature"]),
    },
  };
};

const vectors = readVectors();

const hex = (s: string): Uint8Array =>
  Uint8Array.from(Buffer.from(s.startsWith("0x") ? s.slice(2) : s, "hex"));

const ACCOUNT = { kind: "hd", walletId: "w", groupIndex: 0 } as const;
const MAINNET = "bip122:000000000019d6689c085ae165831e93";
const auxRand = (_n: number): Uint8Array => new Uint8Array(32);

const wifKey = (wif: string): Uint8Array => WIF(NETWORK).decode(wif);

describe("derivation", () => {
  it.each(Object.entries(vectors.bip84.addresses))("BIP-84 %s → address", (path, expected) => {
    const derived = HDKey.fromMasterSeed(mnemonicToSeedSync(vectors.mnemonic)).derive(path);
    expect(derived.publicKey).toBeDefined();
    expect(p2wpkh(derived.publicKey!, NETWORK).address).toBe(expected);
  });

  it.each(Object.entries(vectors.bip49.addresses))("BIP-49 %s → P2SH-P2WPKH", (path, expected) => {
    const derived = HDKey.fromMasterSeed(mnemonicToSeedSync(vectors.mnemonic)).derive(path);
    const wrapped = p2sh(p2wpkh(derived.publicKey!, NETWORK), NETWORK);
    expect(wrapped.address).toBe(expected);
  });

  it.each(Object.entries(vectors.bip44.addresses))("BIP-44 %s → P2PKH", (path, expected) => {
    const derived = HDKey.fromMasterSeed(mnemonicToSeedSync(vectors.mnemonic)).derive(path);
    expect(p2pkh(derived.publicKey!, NETWORK).address).toBe(expected);
  });

  it.each(Object.entries(vectors.bip86.addresses))("BIP-86 %s → address", (path, expected) => {
    const derived = HDKey.fromMasterSeed(mnemonicToSeedSync(vectors.mnemonic)).derive(path);
    const internal = derived.publicKey!.slice(1);
    expect(p2tr(internal, undefined, NETWORK).address).toBe(expected);
  });
});

describe("bip322 + legacy message", () => {
  const simpleEntry = (e: (typeof vectors.bip322.simple)[number]) => ({
    wif: e.wif ?? vectors.bip322.wif,
    address: e.address ?? vectors.bip322.address,
  });

  it.each(vectors.bip322.txHashes)(
    "BIP-322 to_spend/to_sign txids for message $message match the official vectors",
    ({ message, toSpendTxHash, toSignTxHash }) => {
      const scriptPubKey = OutScript.encode(Address(NETWORK).decode(vectors.bip322.address));
      expect(Buffer.from(bip322ToSpendTxid(scriptPubKey, message)).toString("hex")).toBe(
        toSpendTxHash,
      );
      expect(bip322ToSign(scriptPubKey, message).id).toBe(toSignTxHash);
    },
  );

  it.each(vectors.bip322.simple.filter((e) => e.type === "p2tr"))(
    "BIP-322 simple p2tr signature for message $message has the spec structure",
    (entry) => {
      const { wif, address } = simpleEntry(entry);
      const sig = signBitcoinMessage(
        { network: MAINNET, address, message: entry.message, format: "bip322-simple" },
        wifKey(wif),
        auxRand,
      );
      const witness = Buffer.from(sig.slice(3), "base64");
      expect(sig.startsWith("smp")).toBe(true);
      expect(witness[0]).toBe(1);
      expect(witness[1]).toBe(64);
      expect(witness).toHaveLength(66);
    },
  );

  it.each(vectors.bip322.simple.filter((e) => e.type !== "p2tr"))(
    "BIP-322 simple p2wpkh signature for message $message has the spec structure",
    (entry) => {
      const { wif, address } = simpleEntry(entry);
      const key = wifKey(wif);
      const sig = signBitcoinMessage(
        { network: MAINNET, address, message: entry.message, format: "bip322-simple" },
        key,
        auxRand,
      );
      const witness = Buffer.from(sig.slice(3), "base64");
      expect(sig.startsWith("smp")).toBe(true);
      expect(witness[0]).toBe(2);
      const sigLen = Number(witness[1]);
      expect(sigLen).toBeGreaterThan(70);
      expect(sigLen).toBeLessThan(74);
      expect(witness[2 + sigLen]).toBe(0x21);
      expect(
        Buffer.from(witness.subarray(3 + sigLen, 36 + sigLen)).equals(
          Buffer.from(secp256k1.getPublicKey(key, true)),
        ),
      ).toBe(true);
      const der = witness.subarray(2, 2 + sigLen);
      expect(der[sigLen - 1]).toBe(1);
    },
  );

  it.each(vectors.bip322.simple)(
    "every official BIP-322 simple signature for message $message verifies",
    (entry) => {
      const { address } = simpleEntry(entry);
      for (const sig of entry.signatures) {
        expect(verifyBitcoinMessage(address, entry.message, sig, MAINNET)).toBe(true);
      }
    },
  );

  it.each(vectors.bip322.simple)(
    "a one-bit-flipped official signature for message $message fails",
    (entry) => {
      const { address } = simpleEntry(entry);
      for (const sig of entry.signatures) {
        const raw = Buffer.from(sig.slice(3), "base64");
        // Byte 3 lands inside the first witness item's signature for both p2wpkh (DER) and
        // p2tr (64-byte schnorr); adding 0x40 changes it (mod 256), so the witness still
        // parses but no longer verifies.
        const b3 = Number(raw.at(3));
        raw[3] = (b3 + 0x40) % 256;
        expect(
          verifyBitcoinMessage(address, entry.message, `smp${raw.toString("base64")}`, MAINNET),
        ).toBe(false);
      }
    },
  );

  it.each(vectors.bip322.simple.filter((e) => e.type !== "p2tr"))(
    "our deterministic p2wpkh signature for message $message byte-matches an official one",
    (entry) => {
      const { wif, address } = simpleEntry(entry);
      const sig = signBitcoinMessage(
        { network: MAINNET, address, message: entry.message, format: "bip322-simple" },
        wifKey(wif),
        auxRand,
      );
      expect(entry.signatures).toContain(sig);
    },
  );

  it("legacy message signature: compact base64, header 31-34, recovers the key", () => {
    const priv = wifKey(vectors.legacyMessage.wif);
    const sig = signBitcoinMessage(
      {
        network: MAINNET,
        address: vectors.legacyMessage.address,
        message: vectors.legacyMessage.message,
        format: "legacy",
      },
      priv,
      auxRand,
    );
    const raw = Buffer.from(sig, "base64");
    expect(raw).toHaveLength(65);
    const header = Number(raw[0]);
    expect(header).toBeGreaterThanOrEqual(31);
    expect(header).toBeLessThanOrEqual(34);
    // The compact signature is over the double-SHA256 digest itself (no further prehash), which is
    // what Bitcoin Core and Electrum verify.
    expect(
      secp256k1.verify(
        raw.subarray(1),
        expectedHash(vectors.legacyMessage.message),
        secp256k1.getPublicKey(priv, true),
        { prehash: false },
      ),
    ).toBe(true);
  });
});

const PAYEE = "bc1qnjg0jd8228aq7egyzacy8cys3knf9xvrerkf9g";
const ownPub = HDKey.fromMasterSeed(mnemonicToSeedSync(vectors.mnemonic)).derive(
  "m/84'/0'/0'/0/0",
).publicKey!;
const ownScript = p2wpkh(ownPub, NETWORK).script;

/**
 * Rewrite input 0's witnessUtxo amount inside a serialized PSBT. btc-signer rejects a disagreeing
 * witness/nonWitness pair at construction, so the lie a hostile dApp sends exists only on the
 * wire.
 */
const lieWitness = (psbt: Uint8Array, amount: bigint): Uint8Array => {
  const out = new Uint8Array(psbt);
  // witnessUtxo KV: keyLen 0x01, key 0x01, valueLen 0x1f, then LE64 amount before the script.
  const mark = [0x01, 0x01, 0x1f, 0xa0, 0x86, 0x01];
  outer: for (let i = 0; i + mark.length + 8 <= out.length; i++) {
    for (let j = 0; j < mark.length; j++) {
      if (out[i + j] !== mark[j]) {
        continue outer;
      }
    }
    new DataView(out.buffer, out.byteOffset).setBigUint64(i + 3, amount, true);
    return out;
  }
  throw new Error("witnessUtxo field not found");
};

/** A real previous transaction paying `script` `amount` — its txid validates as a prevout. */
const funding = (script: Uint8Array, amount: bigint): { txid: string; raw: Uint8Array } => {
  const prev = new Transaction({ version: 2, allowUnknownOutputs: true });
  prev.addInput({ txid: hex("1111".repeat(16)), index: 0, sequence: 0xffffffff });
  prev.addOutput({ script, amount });
  return { txid: prev.id, raw: prev.toBytes(true, false) };
};

const buildPsbt = (opts: {
  sighash?: number;
  noWitnessUtxo?: boolean;
  witnessOnly?: boolean;
  opReturn?: boolean;
  extraInput?: boolean;
  extraPrev?: boolean;
  weirdScript?: boolean;
  scriptLen?: number;
  coinType?: number;
}): Uint8Array => {
  const coinType = opts.coinType ?? 0x80000000;
  const tx = new Transaction({ version: 2, allowUnknownOutputs: true });
  const prev = funding(ownScript, 100000n);
  const input: Record<string, unknown> = {
    txid: hex(prev.txid),
    index: 0,
    sequence: 0xfffffffd,
    bip32Derivation: [
      [ownPub, { fingerprint: 0x73c5da0a, path: [0x80000054, coinType, 0x80000000, 0, 0] }],
    ],
    ...(opts.noWitnessUtxo === true
      ? {}
      : {
          witnessUtxo: {
            script: ownScript,
            amount: 100000n,
          },
        }),
    ...(opts.witnessOnly === true || opts.noWitnessUtxo === true
      ? {}
      : { nonWitnessUtxo: prev.raw }),
  };
  if (opts.sighash !== undefined) {
    input["sighashType"] = opts.sighash;
  }
  tx.addInput(input);
  if (opts.extraInput === true) {
    const extraPrev = funding(ownScript, 5000n);
    tx.addInput({
      txid: hex(extraPrev.txid),
      index: 0,
      sequence: 0xfffffffd,
      witnessUtxo: { script: ownScript, amount: 5000n },
      ...(opts.extraPrev === true ? { nonWitnessUtxo: extraPrev.raw } : {}),
      bip32Derivation: [
        [ownPub, { fingerprint: 0x73c5da0a, path: [0x80000054, 0x80000000, 0x80000000, 0, 1] }],
      ],
    });
  }
  if (opts.scriptLen !== undefined) {
    tx.addOutput({ script: new Uint8Array(opts.scriptLen), amount: 5000n });
  } else if (opts.weirdScript === true) {
    tx.addOutput({ script: Uint8Array.of(0x50, 0x21, ...new Uint8Array(33)), amount: 5000n });
  } else {
    tx.addOutput({ script: OutScript.encode(Address(NETWORK).decode(PAYEE)), amount: 90000n });
  }
  if (opts.opReturn === true) {
    tx.addOutput({ script: Uint8Array.of(0x6a, 4, 1, 2, 3, 4), amount: 0n });
  }
  return tx.toPSBT(0);
};

const P2A_ANCHOR_SCRIPT = Uint8Array.of(0x51, 0x02, 0x4e, 0x73);

/** The buildCpfpChild shape: confirmed funding input first, then the parent's P2A anchor. */
const cpfpChildPsbt = (
  anchor: "proven" | "unproven" | "nonzero" | "non-p2a" = "proven",
): Uint8Array => {
  const anchorScript = anchor === "non-p2a" ? ownScript : P2A_ANCHOR_SCRIPT;
  const anchorAmount = anchor === "nonzero" ? 1n : 0n;
  const parent = new Transaction({ version: 3, allowUnknownOutputs: true });
  parent.addInput({ txid: hex("2222".repeat(16)), index: 0, sequence: 0xfffffffd });
  parent.addOutput({ script: ownScript, amount: 5000n });
  parent.addOutput({ script: anchorScript, amount: anchorAmount });
  const parentRaw = parent.toBytes(true, false);

  const prev = funding(ownScript, 10_000n);
  const child = new Transaction({
    version: 3,
    allowUnknownInputs: true,
    allowUnknownOutputs: true,
    disableScriptCheck: true,
  });
  child.addInput({
    txid: hex(prev.txid),
    index: 0,
    sequence: 0xfffffffd,
    witnessUtxo: { script: ownScript, amount: 10_000n },
    nonWitnessUtxo: prev.raw,
    bip32Derivation: [
      [ownPub, { fingerprint: 0x73c5da0a, path: [0x80000054, 0x80000000, 0x80000000, 0, 0] }],
    ],
  });
  child.addInput({
    txid: hex(parent.id),
    index: 1,
    witnessUtxo: { script: anchorScript, amount: anchorAmount },
    ...(anchor === "unproven" ? {} : { nonWitnessUtxo: parentRaw }),
  });
  child.addOutput({ script: OutScript.encode(Address(NETWORK).decode(PAYEE)), amount: 9000n });
  return child.toPSBT();
};

const req = (
  psbt: Uint8Array,
  sign: ReadonlyArray<{ index: number; template: string }> = [{ index: 0, template: "btc.bip84" }],
) => ({
  kind: "bitcoin.psbt",
  origin: "internal",
  network: MAINNET,
  account: ACCOUNT,
  psbt,
  sign,
});

describe("normalizeBitcoin", () => {
  it("accepts a valid P2WPKH PSBT", () => {
    const n = normalizeBitcoin(req(buildPsbt({})));
    expect(n.kind).toBe("bitcoin.psbt");
  });

  it("rejects an empty or garbage PSBT in decode and normalize", () => {
    for (const psbt of [new Uint8Array([]), new Uint8Array([0xde, 0xad]), new Uint8Array(64)]) {
      expect(() => decodeBitcoinPsbt(req(psbt) as never)).toThrow(ChainError);
      expect(() => decodeBitcoinPsbt(req(psbt) as never)).toThrow("malformed PSBT");
      expect(() => normalizeBitcoin(req(psbt))).toThrow(ChainError);
    }
  });

  it("rejects missing prevouts, non-default sighash, malformed sign, bad network", () => {
    const entry = (index: number) => ({ index, template: "btc.bip84" });
    expect(() => normalizeBitcoin(req(buildPsbt({ noWitnessUtxo: true })))).toThrow(ChainError);
    // Segwit v0 sign entries must carry the full previous transaction: the witnessUtxo amount
    // alone is unverifiable, and a witnessUtxo that disagrees with it fails validation.
    expect(() => normalizeBitcoin(req(buildPsbt({ witnessOnly: true })))).toThrow(
      /must carry nonWitnessUtxo/,
    );
    expect(() => normalizeBitcoin(req(lieWitness(buildPsbt({}), 99999n)))).toThrow(ChainError);
    expect(() =>
      normalizeBitcoin(
        req(buildPsbt({ witnessOnly: true }), [{ index: 0, template: "btc.bip49" }]),
      ),
    ).toThrow(/must carry nonWitnessUtxo/);
    expect(() => normalizeBitcoin(req(buildPsbt({ sighash: 2 })))).toThrow(ChainError);
    expect(() => normalizeBitcoin(req(buildPsbt({ sighash: 0x41 })))).toThrow(ChainError);
    expect(() => normalizeBitcoin(req(buildPsbt({}), []))).toThrow(ChainError);
    expect(() => normalizeBitcoin(req(buildPsbt({}), [entry(1)]))).toThrow(ChainError);
    expect(() => normalizeBitcoin(req(buildPsbt({}), [entry(0), entry(0)]))).toThrow(ChainError);
    expect(() => normalizeBitcoin({ ...req(buildPsbt({})), network: "bip122:deadbeef" })).toThrow(
      ChainError,
    );
    expect(() => normalizeBitcoin({ ...req(buildPsbt({})), psbt: new Uint8Array(4) })).toThrow(
      ChainError,
    );
  });

  it("validates the sign entries and the group account", () => {
    const entry = (index: number, template = "btc.bip84") => ({ index, template });
    const psbt = buildPsbt({ extraInput: true, extraPrev: true });
    // Unsorted entries normalize to ascending order.
    const n = normalizeBitcoin(req(psbt, [entry(1), entry(0)]));
    expect(asPsbt(n).sign.map((s) => s.index)).toStrictEqual([0, 1]);
    // Unknown templates, malformed entries and malformed accounts are refused.
    expect(() => normalizeBitcoin(req(psbt, [entry(0, "btc.bip100")]))).toThrow(ChainError);
    expect(() => normalizeBitcoin(req(psbt, [entry(0, "evm.bip44")]))).toThrow(ChainError);
    expect(() => normalizeBitcoin({ ...req(psbt), sign: [0] })).toThrow(ChainError);
    expect(() =>
      normalizeBitcoin({ ...req(psbt), sign: [{ index: -1, template: "btc.bip84" }] }),
    ).toThrow(ChainError);
    expect(() =>
      normalizeBitcoin({ ...req(psbt), account: { kind: "hd", walletId: "w" } }),
    ).toThrow(ChainError);
    expect(() =>
      normalizeBitcoin({ ...req(psbt), account: { kind: "hd", walletId: "w", groupIndex: -1 } }),
    ).toThrow(ChainError);
    expect(() =>
      normalizeBitcoin({
        ...req(psbt),
        account: { kind: "imported", keyId: "0123456789abcdef", family: "bitcoin" },
      }),
    ).toThrow(ChainError);
  });

  it("requires the derivation kind the entry's template signs under", () => {
    const tr = new Transaction({ version: 2 });
    const xonly = ownPub.slice(1);
    tr.addInput({
      txid: hex("0707".repeat(16)),
      index: 0,
      sequence: 0xfffffffd,
      witnessUtxo: { script: p2tr(xonly, undefined, NETWORK).script, amount: 100000n },
      tapInternalKey: xonly,
      tapBip32Derivation: [
        [
          xonly,
          {
            hashes: [],
            der: {
              fingerprint: 0x73c5da0a,
              path: [0x80000056, 0x80000000, 0x80000000, 0, 0],
            },
          },
        ],
      ],
    });
    tr.addOutput({
      script: OutScript.encode(Address(NETWORK).decode(PAYEE)),
      amount: 90000n,
    });
    // A bip86 entry needs tapBip32Derivation — the p2wpkh input only has bip32Derivation.
    expect(() =>
      normalizeBitcoin(req(buildPsbt({}), [{ index: 0, template: "btc.bip86" }])),
    ).toThrow(ChainError);
    // A bip84 entry needs bip32Derivation — the taproot input only has tapBip32Derivation.
    expect(() =>
      normalizeBitcoin(req(tr.toPSBT(0), [{ index: 0, template: "btc.bip84" }])),
    ).toThrow(ChainError);
    expect(() =>
      normalizeBitcoin(req(tr.toPSBT(0), [{ index: 0, template: "btc.bip86" }])),
    ).not.toThrow();
  });

  it("is idempotent", () => {
    const once = asPsbt(normalizeBitcoin(req(buildPsbt({}))));
    const twice = asPsbt(normalizeBitcoin({ ...req(buildPsbt({})), psbt: once.psbt }));
    expect(Buffer.from(twice.psbt).equals(Buffer.from(once.psbt))).toBe(true);
  });

  it("rejects a derivation-path coin-type mismatch", () => {
    expect(() => normalizeBitcoin(req(buildPsbt({ coinType: 0x80000001 })))).toThrow(ChainError);
  });

  it("refuses an origin that is neither internal nor external", () => {
    /* The origin decides whether the signed change inputs may raise the wallet's change mark —
       anything outside the two known values is refused, not defaulted. */
    expect(() => normalizeBitcoin({ ...req(buildPsbt({})), origin: "app" })).toThrow(ChainError);
    expect(() => normalizeBitcoin({ ...req(buildPsbt({})), origin: "external" })).not.toThrow();
  });
});

describe("change scan reach", () => {
  it("walks the gap limit past the mark and caps at the scan limit minus one", () => {
    expect(changeScanReach(0)).toBe(20);
    expect(changeScanReach(100)).toBe(120);
    // The last reachable index is 1999 — never 1998 or 2000.
    expect(changeScanReach(1980)).toBe(1999);
    expect(changeScanReach(2000)).toBe(1999);
  });
});

describe("bitcoin.message normalize", () => {
  const msg = (format: string, address: string, network = MAINNET) => ({
    kind: "bitcoin.message",
    network,
    account: { ...ACCOUNT, template: "btc.bip84" },
    address,
    message: "hi",
    format,
    change: 0,
    index: 0,
  });

  it("accepts bip322-simple for P2WPKH/P2TR, legacy for P2PKH", () => {
    expect(normalizeBitcoin(msg("bip322-simple", vectors.bip322.address)).kind).toBe(
      "bitcoin.message",
    );
    expect(
      normalizeBitcoin(msg("bip322-simple", vectors.bip86.addresses["m/86'/0'/0'/0/0"]!)).kind,
    ).toBe("bitcoin.message");
    expect(normalizeBitcoin(msg("legacy", vectors.legacyMessage.address)).kind).toBe(
      "bitcoin.message",
    );
  });

  it("rejects mismatched formats and wrong-network addresses", () => {
    expect(() => normalizeBitcoin(msg("bip322-simple", vectors.legacyMessage.address))).toThrow(
      ChainError,
    );
    expect(() => normalizeBitcoin(msg("legacy", vectors.bip322.address))).toThrow(ChainError);
    expect(() => normalizeBitcoin(msg("offchain", vectors.bip322.address))).toThrow(ChainError);
    expect(() =>
      normalizeBitcoin(msg("bip322-simple", "tb1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu")),
    ).toThrow(ChainError);
    expect(() => normalizeBitcoin(msg("bip322-simple", "not an address"))).toThrow(ChainError);
  });
});

type PsbtRequest = Extract<ReturnType<typeof normalizeBitcoin>, { kind: "bitcoin.psbt" }>;
const asPsbt = (n: ReturnType<typeof normalizeBitcoin>): PsbtRequest => {
  if (n.kind !== "bitcoin.psbt") {
    throw new Error("unexpected kind");
  }
  return n;
};

describe("decode + verifiability", () => {
  const psbtReq = (): PsbtRequest => asPsbt(normalizeBitcoin(req(buildPsbt({}))));

  it("decodes the outflow and fee (100000 - 90000 = 10000 sats)", () => {
    const intent = decodeBitcoinPsbt(psbtReq());
    expect(intent.verifiability).toBe("full");
    expect(intent.outflows[0]?.to).toBe(PAYEE);
    expect(intent.outflows[0]?.amount.amount).toBe("90000");
    expect(intent.fee?.max.amount).toBe("10000");
  });

  it("an own change script suppresses the output", () => {
    const payeeScript = OutScript.encode(Address(NETWORK).decode(PAYEE));
    const intent = decodeBitcoinPsbt(psbtReq(), {
      change: new Set([Buffer.from(payeeScript).toString("hex")]),
      unusual: new Map(),
      unconfirmed: new Set(),
    });
    expect(intent.outflows).toHaveLength(0);
  });

  it("an unusual own output shows with its path and a warning", () => {
    const payeeScript = OutScript.encode(Address(NETWORK).decode(PAYEE));
    const intent = decodeBitcoinPsbt(psbtReq(), {
      change: new Set(),
      unusual: new Map([[Buffer.from(payeeScript).toString("hex"), "m/84'/0'/0'/1/999"]]),
      unconfirmed: new Set(),
    });
    expect(intent.outflows).toHaveLength(1);
    expect(intent.outflows[0]?.to).toBe(PAYEE);
    expect(intent.outflows[0]?.ownPath).toBe("m/84'/0'/0'/1/999");
    expect(intent.outflows[0]?.verified).toBe(true);
    expect(intent.warnings).toContainEqual({
      kind: "unusual-own-output",
      message: "m/84'/0'/0'/1/999",
    });
  });

  it("an unconfirmed own output is a plain send with a danger warning, never an own path", () => {
    const payeeScript = OutScript.encode(Address(NETWORK).decode(PAYEE));
    const intent = decodeBitcoinPsbt(psbtReq(), {
      change: new Set(),
      unusual: new Map(),
      unconfirmed: new Set([Buffer.from(payeeScript).toString("hex")]),
    });
    expect(intent.outflows).toHaveLength(1);
    expect(intent.outflows[0]?.to).toBe(PAYEE);
    expect(intent.outflows[0]?.ownPath).toBeUndefined();
    expect(intent.outflows[0]?.verified).toBe(true);
    expect(intent.warnings).toContainEqual({
      kind: "unconfirmed-signer-output",
      message: PAYEE,
      level: "danger",
    });
  });

  it("external input → opaque; a witnessUtxo-only prevout leaves the fee unknown", () => {
    const intent = decodeBitcoinPsbt(
      asPsbt(normalizeBitcoin(req(buildPsbt({ extraInput: true })))),
    );
    expect(intent.verifiability).toBe("opaque");
    expect(intent.fee).toBeUndefined();
    expect(intent.blind).toBeUndefined();
  });

  it("a proven zero-value P2A anchor input is not external and contributes no value", () => {
    const intent = decodeBitcoinPsbt(
      asPsbt(normalizeBitcoin(req(cpfpChildPsbt(), [{ index: 0, template: "btc.bip84" }]))),
    );
    expect(intent.verifiability).toBe("full");
    expect(intent.fee?.max.amount).toBe("1000");
  });

  it.each(["unproven", "nonzero", "non-p2a"] as const)(
    "a %s anchor input stays external",
    (anchor) => {
      const intent = decodeBitcoinPsbt(
        asPsbt(normalizeBitcoin(req(cpfpChildPsbt(anchor), [{ index: 0, template: "btc.bip84" }]))),
      );
      expect(intent.verifiability).toBe("opaque");
    },
  );

  it("signs only the funding input of a v3 CPFP child and extracts an empty anchor witness", () => {
    const normalized = asPsbt(
      normalizeBitcoin(req(cpfpChildPsbt(), [{ index: 0, template: "btc.bip84" }])),
    );
    expect(Transaction.fromPSBT(normalized.psbt).version).toBe(3);
    expect(decodeBitcoinPsbt(normalized).verifiability).toBe("full");
    const privateKey = HDKey.fromMasterSeed(mnemonicToSeedSync(vectors.mnemonic)).derive(
      "m/84'/0'/0'/0/0",
    ).privateKey!;
    const signed = signBitcoinPsbt(normalized.psbt, [{ index: 0, privateKey }], auxRand);
    const tx = Transaction.fromPSBT(signed, {
      allowUnknownInputs: true,
      allowUnknownOutputs: true,
      disableScriptCheck: true,
    });
    // btc-signer's PSBT input validator rejects an empty final witness as a malformed PSBT field,
    // although the extracted transaction's empty witness stack is exactly what P2A needs. Set the
    // already-parsed in-memory input directly; nothing is serialized back to PSBT after this.
    (
      tx as unknown as { inputs: Array<{ finalScriptWitness?: Uint8Array[] }> }
    ).inputs[1]!.finalScriptWitness = [];
    tx.finalizeIdx(0);
    // inputStatus also treats the empty array as unfinalized. Extraction itself serializes it
    // correctly, so the test overrides only the finality probe of this in-memory object.
    const mutable = tx as unknown as { inputStatus: (index: number) => string };
    const inputStatus = mutable.inputStatus.bind(tx);
    // oxlint-disable-next-line vitest/no-conditional-in-test -- the probe override special-cases only the anchor input
    mutable.inputStatus = (index) => (index === 1 ? "finalized" : inputStatus(index));
    const raw = tx.extract();
    const extracted = Transaction.fromRaw(raw, {
      allowUnknownInputs: true,
      allowUnknownOutputs: true,
      disableScriptCheck: true,
    });
    expect(extracted.version).toBe(3);
    expect(extracted.getInput(0).finalScriptWitness).toHaveLength(2);
    expect(extracted.getInput(1).finalScriptWitness).toStrictEqual([]);
  });

  it("legacy input: fee proven by nonWitnessUtxo alone stays full", () => {
    const script44 = p2pkh(ownPub, NETWORK).script;
    const prev = funding(script44, 100_000_000n);
    const tx = new Transaction({ version: 2, allowUnknownOutputs: true });
    tx.addInput({
      txid: hex(prev.txid),
      index: 0,
      sequence: 0xfffffffd,
      nonWitnessUtxo: prev.raw,
      bip32Derivation: [
        [ownPub, { fingerprint: 0x73c5da0a, path: [0x8000002c, 0x80000000, 0x80000000, 0, 0] }],
      ],
    });
    tx.addOutput({ script: OutScript.encode(Address(NETWORK).decode(PAYEE)), amount: 1_000_000n });
    const intent = decodeBitcoinPsbt(
      asPsbt(normalizeBitcoin(req(tx.toPSBT(0), [{ index: 0, template: "btc.bip44" }]))),
    );
    expect(intent.verifiability).toBe("full");
    expect(intent.fee?.max.amount).toBe("99000000");
  });

  it("taproot commits every input amount; a mixed bip84+bip86 spend keeps a full fee", () => {
    const xonly = ownPub.slice(1);
    const prev84 = funding(ownScript, 100000n);
    const tx = new Transaction({ version: 2 });
    tx.addInput({
      txid: hex(prev84.txid),
      index: 0,
      sequence: 0xfffffffd,
      witnessUtxo: { script: ownScript, amount: 100000n },
      nonWitnessUtxo: prev84.raw,
      bip32Derivation: [
        [ownPub, { fingerprint: 0x73c5da0a, path: [0x80000054, 0x80000000, 0x80000000, 0, 0] }],
      ],
    });
    tx.addInput({
      txid: hex("0808".repeat(16)),
      index: 1,
      sequence: 0xfffffffd,
      witnessUtxo: { script: p2tr(xonly, undefined, NETWORK).script, amount: 50000n },
      tapInternalKey: xonly,
      tapBip32Derivation: [
        [
          xonly,
          {
            hashes: [],
            der: { fingerprint: 0x73c5da0a, path: [0x80000056, 0x80000000, 0x80000000, 0, 0] },
          },
        ],
      ],
    });
    tx.addOutput({ script: OutScript.encode(Address(NETWORK).decode(PAYEE)), amount: 140000n });
    const intent = decodeBitcoinPsbt(
      asPsbt(
        normalizeBitcoin(
          req(tx.toPSBT(0), [
            { index: 0, template: "btc.bip84" },
            { index: 1, template: "btc.bip86" },
          ]),
        ),
      ),
    );
    expect(intent.verifiability).toBe("full");
    expect(intent.fee?.max.amount).toBe("10000");
  });

  it("a taproot-only spend keeps a proven fee; a listing sighash makes it partial", () => {
    const xonly = ownPub.slice(1);
    const tr = (sighash: number): Uint8Array => {
      const tx = new Transaction({ version: 2 });
      tx.addInput({
        txid: hex("0707".repeat(16)),
        index: 0,
        sequence: 0xfffffffd,
        witnessUtxo: { script: p2tr(xonly, undefined, NETWORK).script, amount: 100000n },
        tapInternalKey: xonly,
        tapBip32Derivation: [
          [
            xonly,
            {
              hashes: [],
              der: { fingerprint: 0x73c5da0a, path: [0x80000056, 0x80000000, 0x80000000, 0, 0] },
            },
          ],
        ],
        sighashType: sighash,
      });
      tx.addOutput({ script: OutScript.encode(Address(NETWORK).decode(PAYEE)), amount: 90000n });
      return tx.toPSBT(0);
    };
    const full = decodeBitcoinPsbt(
      asPsbt(normalizeBitcoin(req(tr(0x01), [{ index: 0, template: "btc.bip86" }]))),
    );
    expect(full.verifiability).toBe("full");
    expect(full.fee?.max.amount).toBe("10000");
    const listing = decodeBitcoinPsbt(
      asPsbt(normalizeBitcoin(req(tr(0x83), [{ index: 0, template: "btc.bip86" }]))),
    );
    expect(listing.verifiability).toBe("partial");
    expect(listing.fee).toBeUndefined();
  });

  it("a script over MAX_SCRIPT_SIZE is a burn; exactly the limit is not", () => {
    const over = decodeBitcoinPsbt(asPsbt(normalizeBitcoin(req(buildPsbt({ scriptLen: 10_001 })))));
    expect(over.outflows).toContainEqual(expect.objectContaining({ burn: true, verified: true }));

    const at = decodeBitcoinPsbt(asPsbt(normalizeBitcoin(req(buildPsbt({ scriptLen: 10_000 })))));
    expect(at.outflows.every((o) => o.burn !== true)).toBe(true);
  });

  it("OP_RETURN row keeps full class; undecodable output → partial", () => {
    const intent = decodeBitcoinPsbt(asPsbt(normalizeBitcoin(req(buildPsbt({ opReturn: true })))));
    expect(intent.verifiability).toBe("full");
    expect(
      decodeBitcoinPsbt(asPsbt(normalizeBitcoin(req(buildPsbt({ weirdScript: true })))))
        .verifiability,
    ).toBe("partial");
  });
});

describe("signBitcoinPsbt", () => {
  it("signs the listed inputs", () => {
    const ownPriv = HDKey.fromMasterSeed(mnemonicToSeedSync(vectors.mnemonic)).derive(
      "m/84'/0'/0'/0/0",
    ).privateKey!;
    const signed = signBitcoinPsbt(buildPsbt({}), [{ index: 0, privateKey: ownPriv }], auxRand);
    const tx = Transaction.fromPSBT(signed);
    expect(tx.getInput(0).partialSig).toBeDefined();
  });
});

describe("bitcoinjs oracle", () => {
  const psbtFor = (input: Record<string, unknown>): Uint8Array => {
    const tx = new Transaction({ version: 2, allowUnknownOutputs: true });
    tx.addInput(input);
    tx.addOutput({ script: OutScript.encode(Address(NETWORK).decode(PAYEE)), amount: 90000n });
    return tx.toPSBT(0);
  };
  const ourSig = (psbt: Uint8Array, key: Uint8Array): Uint8Array => {
    const tx = Transaction.fromPSBT(
      signBitcoinPsbt(psbt, [{ index: 0, privateKey: key }], auxRand),
    );
    const partial = tx.getInput(0).partialSig;
    const tap = tx.getInput(0).tapKeySig;
    if (tap !== undefined) {
      return tap;
    }
    if (partial === undefined) {
      throw new Error("no signature produced");
    }
    const [, sig] = partial[0] ?? [];
    if (sig === undefined) {
      throw new Error("no signature produced");
    }
    return sig;
  };
  const theirSig = async (psbt: Uint8Array, key: Uint8Array): Promise<Uint8Array> => {
    const bitcoin = await import("bitcoinjs-lib");
    const ecc = await import("tiny-secp256k1");
    bitcoin.initEccLib(ecc);
    const { ECPairFactory } = await import("ecpair");
    const ECPair = ECPairFactory(ecc);
    const signer = ECPair.fromPrivateKey(key);
    const theirs = bitcoin.Psbt.fromBuffer(Buffer.from(psbt));
    const [tapInput] = theirs.data.inputs;
    if (tapInput?.tapInternalKey === undefined) {
      theirs.signInput(0, signer);
    } else {
      const tweakHash = bitcoin.crypto.taggedHash("TapTweak", signer.publicKey.subarray(1));
      theirs.signInput(0, signer.tweak(tweakHash));
    }
    const partial = theirs.data.inputs[0]?.partialSig;
    if (partial !== undefined) {
      const sig = partial[0]?.signature;
      if (sig !== undefined) {
        return sig;
      }
    }
    const tap = theirs.data.inputs[0]?.tapKeySig;
    if (tap !== undefined) {
      return tap;
    }
    throw new Error("no signature produced");
  };
  const ownNode = HDKey.fromMasterSeed(mnemonicToSeedSync(vectors.mnemonic)).derive(
    "m/84'/0'/0'/0/0",
  );
  const priv = ownNode.privateKey!;
  const pub = p2wpkh(ownNode.publicKey!, NETWORK);

  const baseInput = (): Record<string, unknown> => ({
    txid: hex("0707".repeat(16)),
    index: 0,
    sequence: 0xfffffffd,
  });

  it("P2WPKH partial sig matches bitcoinjs byte-for-byte", async () => {
    const psbt = psbtFor({
      ...baseInput(),
      witnessUtxo: { script: pub.script, amount: 100000n },
      bip32Derivation: [
        [
          ownNode.publicKey!,
          { fingerprint: 0x73c5da0a, path: [0x80000054, 0x80000000, 0x80000000, 0, 0] },
        ],
      ],
    });
    expect(ourSig(psbt, priv)).toStrictEqual(await theirSig(psbt, priv));
  });

  it("P2SH-P2WPKH partial sig matches bitcoinjs byte-for-byte", async () => {
    const { p2sh } = await import("@scure/btc-signer/payment.js");
    const wrapped = p2sh(pub, NETWORK);
    const psbt = psbtFor({
      ...baseInput(),
      witnessUtxo: { script: wrapped.script, amount: 100000n },
      redeemScript: pub.script,
      bip32Derivation: [
        [
          ownNode.publicKey!,
          { fingerprint: 0x73c5da0a, path: [0x80000054, 0x80000000, 0x80000000, 0, 0] },
        ],
      ],
    });
    expect(ourSig(psbt, priv)).toStrictEqual(await theirSig(psbt, priv));
  });

  it("P2PKH partial sig matches bitcoinjs byte-for-byte", async () => {
    const { p2pkh } = await import("@scure/btc-signer/payment.js");
    const pk = p2pkh(ownNode.publicKey!, NETWORK);
    const prev = new Transaction({ version: 2 });
    prev.addInput({ txid: hex("0000".repeat(16)), index: 0, sequence: 0xfffffffd });
    prev.addOutput({ script: pk.script, amount: 100000n });
    const prevBytes = prev.toBytes();
    const prevTxid = hex(prev.id);
    const psbt = psbtFor({
      ...baseInput(),
      txid: prevTxid,
      nonWitnessUtxo: prevBytes,
      witnessUtxo: { script: pk.script, amount: 100000n },
      bip32Derivation: [
        [
          ownNode.publicKey!,
          { fingerprint: 0x73c5da0a, path: [0x80000054, 0x80000000, 0x80000000, 0, 0] },
        ],
      ],
    });
    expect(ourSig(psbt, priv)).toStrictEqual(await theirSig(psbt, priv));
  });

  it("P2TR key-path tapKeySig matches bitcoinjs byte-for-byte", async () => {
    const internal = ownNode.publicKey!.subarray(1);
    const tr = p2tr(internal, undefined, NETWORK);
    const psbt = psbtFor({
      ...baseInput(),
      witnessUtxo: { script: tr.script, amount: 100000n },
      tapInternalKey: internal,
      tapBip32Derivation: [
        [
          internal,
          {
            hashes: [],
            der: { fingerprint: 0x73c5da0a, path: [0x80000056, 0x80000000, 0x80000000, 0, 0] },
          },
        ],
      ],
    });
    expect(ourSig(psbt, priv)).toStrictEqual(await theirSig(psbt, priv));
  });
});

describe("BIP-322 pushData", () => {
  it("encodes up to 252 bytes with a one-byte length and rejects 253", () => {
    expect(pushData(new Uint8Array(252))).toHaveLength(253);
    expect(pushData(new Uint8Array(252))[0]).toBe(252);
    expect(() => pushData(new Uint8Array(253))).toThrow("exceeds 252 bytes");
    expect(pushData(new Uint8Array())).toStrictEqual(Uint8Array.of(0));
  });
});
