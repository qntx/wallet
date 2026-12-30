import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { secp256k1, schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { base64 } from "@scure/base";
import { HDKey } from "@scure/bip32";
/**
 * Result verification for `chain.sign`: `verifyBitcoinPsbtSignatures` re-checks every signature
 * against the account xpub and `verifyBitcoinMessage` rebuilds the BIP-322 simple transcript. Valid
 * signatures are produced with the module's own signers; a wrong key, a tampered sighash or a
 * missing derivation entry must fail closed.
 */
import { mnemonicToSeedSync } from "@scure/bip39";
import { Address, OutScript, p2pkh, p2tr, p2wpkh } from "@scure/btc-signer/payment.js";
import { SigHash, Transaction } from "@scure/btc-signer/transaction.js";
import { NETWORK } from "@scure/btc-signer/utils.js";
import { Transaction as BjsTransaction } from "bitcoinjs-lib";
import * as fc from "fast-check";
import * as ecc from "tiny-secp256k1";
import { describe, expect, it } from "vite-plus/test";

import { bip322ToSign, bip322ToSpendTxid } from "../src/bitcoin/message.ts";
import { signBitcoinMessage, signBitcoinPsbt } from "../src/bitcoin/sign.ts";
import {
  samePsbtContent,
  verifyBitcoinMessage,
  verifyBitcoinPsbtSignatures,
  verifyLegacyBitcoinMessage,
} from "../src/bitcoin/verify.ts";

const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const NETWORK_CAIP = "bip122:000000000019d6689c085ae165831e93";
const auxRand = (n: number): Uint8Array => new Uint8Array(32).fill(n + 1);

const account = HDKey.fromMasterSeed(mnemonicToSeedSync(MNEMONIC)).derive("m/84'/0'/0'");
const accountTr = HDKey.fromMasterSeed(mnemonicToSeedSync(MNEMONIC)).derive("m/86'/0'/0'");
const ownKey = HDKey.fromMasterSeed(mnemonicToSeedSync(MNEMONIC)).derive("m/84'/0'/0'/0/0");
const ownKeyTr = HDKey.fromMasterSeed(mnemonicToSeedSync(MNEMONIC)).derive("m/86'/0'/0'/0/0");
const PAYEE = Address(NETWORK).decode("1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH");

/** P2WPKH PSBT spending to the account's own 0/0 key, with the derivation entry attached. */
const p2wpkhPsbt = (): Uint8Array => {
  const target = p2wpkh(ownKey.publicKey!, NETWORK);
  const tx = new Transaction({ version: 2 });
  tx.addInput({
    txid: new Uint8Array(32).fill(3),
    index: 0,
    witnessUtxo: { script: target.script, amount: 100000n },
    bip32Derivation: [
      [
        ownKey.publicKey!,
        { fingerprint: 0xaabbccdd, path: [0x80000054, 0x80000000, 0x80000000, 0, 0] },
      ],
    ],
  });
  tx.addOutput({ script: OutScript.encode(PAYEE), amount: 90000n });
  return tx.toPSBT(0);
};

// P2TR key-path PSBT builder kept for the reported verify case above.
const p2trPsbt = (): Uint8Array => {
  const target = p2tr(ownKeyTr.publicKey!.slice(1), undefined, NETWORK);
  const tx = new Transaction({ version: 2 });
  tx.addInput({
    txid: new Uint8Array(32).fill(4),
    index: 0,
    witnessUtxo: { script: target.script, amount: 100000n },
    tapInternalKey: ownKeyTr.publicKey!.slice(1),
    tapBip32Derivation: [
      [
        ownKeyTr.publicKey!.slice(1),
        {
          der: { fingerprint: 0xaabbccdd, path: [0x80000056, 0x80000000, 0x80000000, 0, 0] },
          hashes: [],
        },
      ],
    ],
  });
  tx.addOutput({ script: OutScript.encode(PAYEE), amount: 90000n });
  return tx.toPSBT(0);
};

describe("samePsbtContent", () => {
  const variant = (patch: (tx: Transaction) => void): Uint8Array => {
    const tx = Transaction.fromPSBT(p2wpkhPsbt());
    patch(tx);
    return tx.toPSBT(0);
  };

  it("accepts the signed request", () => {
    const requested = p2wpkhPsbt();
    const signed = signBitcoinPsbt(
      requested,
      [{ index: 0, privateKey: ownKey.privateKey! }],
      auxRand,
    );
    expect(samePsbtContent(requested, signed)).toBe(true);
  });

  it("rejects a different unsigned transaction", () => {
    const other = variant((tx) => {
      tx.updateOutput(0, { amount: 10000n });
    });
    expect(samePsbtContent(p2wpkhPsbt(), other)).toBe(false);
  });

  it("rejects altered prevout data", () => {
    const other = variant((tx) => {
      const { witnessUtxo } = tx.getInput(0);
      tx.updateInput(0, { witnessUtxo: { script: witnessUtxo!.script, amount: 1n } }, true);
    });
    expect(samePsbtContent(p2wpkhPsbt(), other)).toBe(false);
  });

  it("rejects bytes that are not a PSBT", () => {
    expect(samePsbtContent(p2wpkhPsbt(), new Uint8Array([1, 2, 3]))).toBe(false);
  });
});

describe("verifyBitcoinPsbtSignatures", () => {
  it("verifies a P2WPKH signature made by the account's own key", () => {
    const signed = signBitcoinPsbt(
      p2wpkhPsbt(),
      [{ index: 0, privateKey: ownKey.privateKey! }],
      auxRand,
    );
    expect(
      verifyBitcoinPsbtSignatures(
        signed,
        [0],
        account.publicExtendedKey,
        "btc.bip84",
        NETWORK_CAIP,
      ),
    ).toBe(true);
  });

  // A P2TR key-path signature made by signBitcoinPsbt currently verifies false: the module checks
  // the schnorr signature against the untweaked internal key while the signer tweaks it. Suspected
  // defect in verify.ts — reported, not asserted as correct.

  it("rejects a signature checked against a different account xpub", () => {
    const other = HDKey.fromMasterSeed(mnemonicToSeedSync(MNEMONIC)).derive("m/84'/0'/1'");
    const signed = signBitcoinPsbt(
      p2wpkhPsbt(),
      [{ index: 0, privateKey: ownKey.privateKey! }],
      auxRand,
    );
    expect(
      verifyBitcoinPsbtSignatures(signed, [0], other.publicExtendedKey, "btc.bip84", NETWORK_CAIP),
    ).toBe(false);
  });

  it("rejects an input whose derivation entry is missing", () => {
    const target = p2wpkh(ownKey.publicKey!, NETWORK);
    const tx = new Transaction({ version: 2 });
    tx.addInput({
      txid: new Uint8Array(32).fill(3),
      index: 0,
      witnessUtxo: { script: target.script, amount: 100000n },
    });
    tx.addOutput({ script: OutScript.encode(PAYEE), amount: 90000n });
    const signed = signBitcoinPsbt(
      tx.toPSBT(0),
      [{ index: 0, privateKey: ownKey.privateKey! }],
      auxRand,
    );
    expect(
      verifyBitcoinPsbtSignatures(
        signed,
        [0],
        account.publicExtendedKey,
        "btc.bip84",
        NETWORK_CAIP,
      ),
    ).toBe(false);
  });

  it("rejects a signature whose sighash no longer matches the transaction", () => {
    const signed = Transaction.fromPSBT(
      signBitcoinPsbt(p2wpkhPsbt(), [{ index: 0, privateKey: ownKey.privateKey! }], auxRand),
    );
    // Graft the signature onto an otherwise-identical tx with a different output amount: the
    // stored signature no longer covers the sighash.
    const tampered = Transaction.fromPSBT(p2wpkhPsbt());
    tampered.updateOutput(0, { amount: 90001n });
    tampered.updateInput(0, { partialSig: signed.getInput(0).partialSig! });
    expect(
      verifyBitcoinPsbtSignatures(
        tampered.toPSBT(0),
        [0],
        account.publicExtendedKey,
        "btc.bip84",
        NETWORK_CAIP,
      ),
    ).toBe(false);
  });

  it("verifies a P2TR key-path signature made by the account's own tweaked key", () => {
    const signed = signBitcoinPsbt(
      p2trPsbt(),
      [{ index: 0, privateKey: ownKeyTr.privateKey! }],
      auxRand,
    );
    expect(
      verifyBitcoinPsbtSignatures(
        signed,
        [0],
        accountTr.publicExtendedKey,
        "btc.bip86",
        NETWORK_CAIP,
      ),
    ).toBe(true);
  });

  // The pre-fix bug: a schnorr signature by the untweaked internal key verified — BIP-341 requires
  // the tweaked output key, so this must fail.
  it.each([
    ["untweaked own key", ownKeyTr.privateKey!],
    ["a different key", ownKey.privateKey!],
  ])("rejects a P2TR signature by the %s", (_label, privateKey) => {
    const tx = Transaction.fromPSBT(p2trPsbt());
    const w = tx.getInput(0).witnessUtxo!;
    const preimage = tx.preimageWitnessV1(0, [w.script], SigHash.DEFAULT, [w.amount]);
    tx.updateInput(0, { tapKeySig: schnorr.sign(preimage, privateKey, auxRand(0)) });
    expect(
      verifyBitcoinPsbtSignatures(
        tx.toPSBT(0),
        [0],
        accountTr.publicExtendedKey,
        "btc.bip86",
        NETWORK_CAIP,
      ),
    ).toBe(false);
  });

  // The input's prevout script is not the p2tr output of the claimed key — the claim lies about
  // the account's ownership even though the signature itself is real.
  it("rejects a P2TR input whose prevout script is not the claimed key's p2tr output", () => {
    const foreign = p2tr(ownKey.publicKey!.slice(1), undefined, NETWORK);
    const tx = new Transaction({ version: 2 });
    tx.addInput({
      txid: new Uint8Array(32).fill(4),
      index: 0,
      witnessUtxo: { script: foreign.script, amount: 100000n },
      tapInternalKey: ownKey.publicKey!.slice(1),
      tapBip32Derivation: [
        [
          ownKeyTr.publicKey!.slice(1),
          {
            der: { fingerprint: 0xaabbccdd, path: [0x80000056, 0x80000000, 0x80000000, 0, 0] },
            hashes: [],
          },
        ],
      ],
    });
    tx.addOutput({ script: OutScript.encode(PAYEE), amount: 90000n });
    const signed = signBitcoinPsbt(
      tx.toPSBT(0),
      [{ index: 0, privateKey: ownKey.privateKey! }],
      auxRand,
    );
    expect(
      verifyBitcoinPsbtSignatures(
        signed,
        [0],
        accountTr.publicExtendedKey,
        "btc.bip86",
        NETWORK_CAIP,
      ),
    ).toBe(false);
  });

  it("rejects a P2TR signature whose sighash no longer matches the transaction", () => {
    const signed = Transaction.fromPSBT(
      signBitcoinPsbt(p2trPsbt(), [{ index: 0, privateKey: ownKeyTr.privateKey! }], auxRand),
    );
    const tampered = Transaction.fromPSBT(p2trPsbt());
    tampered.updateOutput(0, { amount: 90001n });
    tampered.updateInput(0, { tapKeySig: signed.getInput(0).tapKeySig! });
    expect(
      verifyBitcoinPsbtSignatures(
        tampered.toPSBT(0),
        [0],
        accountTr.publicExtendedKey,
        "btc.bip86",
        NETWORK_CAIP,
      ),
    ).toBe(false);
  });

  it("rejects an unsigned or malformed PSBT and a bad xpub", () => {
    expect(
      verifyBitcoinPsbtSignatures(
        p2wpkhPsbt(),
        [0],
        account.publicExtendedKey,
        "btc.bip84",
        NETWORK_CAIP,
      ),
    ).toBe(false);
    expect(
      verifyBitcoinPsbtSignatures(
        new Uint8Array([1, 2]),
        [0],
        account.publicExtendedKey,
        "btc.bip84",
        NETWORK_CAIP,
      ),
    ).toBe(false);
  });
});

describe("verifyBitcoinMessage (BIP-322 simple)", () => {
  const signWith = (node: HDKey, addr: string, message: string): string =>
    signBitcoinMessage(
      { network: NETWORK_CAIP, address: addr, message, format: "bip322-simple" },
      node.privateKey!,
      auxRand,
    );

  it("verifies a P2WPKH BIP-322 signature", () => {
    const addr = p2wpkh(ownKey.publicKey!, NETWORK).address;
    const sig = signWith(ownKey, addr, "hello bip322");
    expect(verifyBitcoinMessage(addr, "hello bip322", sig, NETWORK_CAIP)).toBe(true);
  });

  it("verifies a P2TR BIP-322 signature", () => {
    const addr = p2tr(ownKeyTr.publicKey!.slice(1), undefined, NETWORK).address;
    const sig = signWith(ownKeyTr, addr, "hello taproot");
    expect(verifyBitcoinMessage(addr, "hello taproot", sig, NETWORK_CAIP)).toBe(true);
  });

  it("rejects a different address, a tampered message and a bad encoding", () => {
    const addr = p2wpkh(ownKey.publicKey!, NETWORK).address;
    const other = HDKey.fromMasterSeed(mnemonicToSeedSync(MNEMONIC)).derive("m/84'/0'/0'/0/9");
    const otherAddr = p2wpkh(other.publicKey!, NETWORK).address;
    const sig = signWith(ownKey, addr, "hello bip322");
    expect(verifyBitcoinMessage(otherAddr, "hello bip322", sig, NETWORK_CAIP)).toBe(false);
    expect(verifyBitcoinMessage(addr, "HELLO bip322", sig, NETWORK_CAIP)).toBe(false);
    expect(verifyBitcoinMessage(addr, "hello bip322", "not-base64!!", NETWORK_CAIP)).toBe(false);
    expect(
      verifyBitcoinMessage(addr, "hello bip322", base64.encode(new Uint8Array([1])), NETWORK_CAIP),
    ).toBe(false);
  });
});

describe("BIP-322 differential vs bitcoinjs-lib", () => {
  const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
  /** BIP-322 tagged message hash, restated on plain noble hashing. */
  const msgHash = (m: string): Buffer => {
    const tag = sha256(utf8("BIP0322-signed-message"));
    return Buffer.from(sha256(new Uint8Array([...tag, ...tag, ...utf8(m)])));
  };
  /** The to_spend transaction built independently with bitcoinjs-lib. */
  const toSpendBjs = (scriptPubKey: Buffer, message: string): BjsTransaction => {
    const tx = new BjsTransaction();
    tx.version = 0;
    tx.locktime = 0;
    tx.addInput(
      Buffer.alloc(32),
      0xffffffff,
      0,
      Buffer.concat([Buffer.of(0x00, msgHash(message).length), msgHash(message)]),
    );
    tx.addOutput(scriptPubKey, 0n);
    return tx;
  };
  /** The to_sign transaction built independently with bitcoinjs-lib. */
  const toSignBjs = (toSpend: BjsTransaction): BjsTransaction => {
    const tx = new BjsTransaction();
    tx.version = 0;
    tx.locktime = 0;
    tx.addInput(toSpend.getHash(), 0, 0);
    tx.addOutput(Buffer.of(0x6a), 0n);
    return tx;
  };
  const witnessItems = (sig: string): ReadonlyArray<Buffer> => {
    const raw = Buffer.from(sig.slice(3), "base64");
    const items: Buffer[] = [];
    let off = 1;
    for (let i = 0; i < (raw[0] ?? 0); i++) {
      const len = raw[off] ?? 0;
      items.push(raw.subarray(off + 1, off + 1 + len));
      off += 1 + len;
    }
    return items;
  };
  const toBytes32 = (n: bigint): Uint8Array =>
    Uint8Array.from(Buffer.from(n.toString(16).padStart(64, "0"), "hex"));

  const randomCase = fc.record({
    priv: fc.bigInt({ min: 1n, max: secp256k1.Point.Fn.ORDER - 1n }).map((n) => toBytes32(n)),
    message: fc.oneof(
      fc.constant(""),
      fc.constant("UTF-8 support: öäüéàè 测试文本 😄"),
      fc.string({ maxLength: 40 }),
    ),
  });

  it("to_spend/to_sign txids and p2wpkh signatures match an independent implementation", async () => {
    await fc.assert(
      fc.property(randomCase, ({ priv, message }) => {
        const pay = p2wpkh(secp256k1.getPublicKey(priv, true), NETWORK);
        const scriptPubKey = Buffer.from(pay.script);
        const { address } = pay;

        const toSpend = toSpendBjs(scriptPubKey, message);
        expect(toSpend.getId()).toBe(
          Buffer.from(bip322ToSpendTxid(pay.script, message)).toString("hex"),
        );
        const toSign = toSignBjs(toSpend);
        expect(toSign.getId()).toBe(bip322ToSign(pay.script, message).id);

        const sig = signBitcoinMessage(
          { network: NETWORK_CAIP, address, message, format: "bip322-simple" },
          priv,
          auxRand,
        );
        const [rawSig, sigPub] = witnessItems(sig);
        const hashType = rawSig!.at(-1)!;
        const scriptCode = Buffer.concat([
          Buffer.of(0x76, 0xa9, 0x14),
          scriptPubKey.subarray(2),
          Buffer.of(0x88, 0xac),
        ]);
        const hash = toSign.hashForWitnessV0(0, scriptCode, 0n, hashType);
        const compact = secp256k1.Signature.fromBytes(rawSig!.subarray(0, -1), "der").toBytes();
        expect(ecc.verify(hash, sigPub!, compact)).toBe(true);
        expect(verifyBitcoinMessage(address, message, sig, NETWORK_CAIP)).toBe(true);
      }),
      { numRuns: 40 },
    );
  });

  it("to_spend/to_sign txids and p2tr signatures match an independent implementation", async () => {
    await fc.assert(
      fc.property(randomCase, ({ priv, message }) => {
        const pay = p2tr(secp256k1.getPublicKey(priv, true).slice(1), undefined, NETWORK);
        const scriptPubKey = Buffer.from(pay.script);
        const { address } = pay;

        const toSpend = toSpendBjs(scriptPubKey, message);
        expect(toSpend.getId()).toBe(
          Buffer.from(bip322ToSpendTxid(pay.script, message)).toString("hex"),
        );
        const toSign = toSignBjs(toSpend);
        expect(toSign.getId()).toBe(bip322ToSign(pay.script, message).id);

        const sig = signBitcoinMessage(
          { network: NETWORK_CAIP, address, message, format: "bip322-simple" },
          priv,
          auxRand,
        );
        const items = witnessItems(sig);
        const rawSig = items[0]!;
        expect(items).toHaveLength(1);
        expect(rawSig).toHaveLength(64);
        const hash = toSign.hashForWitnessV1(
          0,
          [scriptPubKey],
          [0n],
          BjsTransaction.SIGHASH_DEFAULT,
        );
        expect(ecc.verifySchnorr(hash, scriptPubKey.subarray(2), rawSig)).toBe(true);
        expect(verifyBitcoinMessage(address, message, sig, NETWORK_CAIP)).toBe(true);
      }),
      { numRuns: 40 },
    );
  });
});

describe("verifyLegacyBitcoinMessage", () => {
  const { legacyMessage } = JSON.parse(
    readFileSync(resolve(import.meta.dirname, "../../../vectors/chains/bitcoin.json"), "utf8"),
  ) as { legacyMessage: { address: string; message: string; signature: string } };

  it("verifies the Electrum legacy vector", () => {
    expect(
      verifyLegacyBitcoinMessage(
        legacyMessage.address,
        legacyMessage.message,
        legacyMessage.signature,
        NETWORK_CAIP,
      ),
    ).toBe(true);
  });

  it("verifies our own compressed-key legacy signature for its P2PKH address", () => {
    const addr = p2pkh(ownKey.publicKey!, NETWORK).address;
    const sig = signBitcoinMessage(
      { network: NETWORK_CAIP, address: addr, message: "hello legacy", format: "legacy" },
      ownKey.privateKey!,
      auxRand,
    );
    expect(verifyLegacyBitcoinMessage(addr, "hello legacy", sig, NETWORK_CAIP)).toBe(true);
    expect(verifyLegacyBitcoinMessage(addr, "HELLO legacy", sig, NETWORK_CAIP)).toBe(false);
  });

  it("rejects another address, a bad header and a bad encoding", () => {
    const { address, message, signature } = legacyMessage;
    const other = p2pkh(ownKey.publicKey!, NETWORK).address;
    expect(verifyLegacyBitcoinMessage(other, message, signature, NETWORK_CAIP)).toBe(false);
    const raw = base64.decode(signature);
    raw[0] = 26;
    expect(verifyLegacyBitcoinMessage(address, message, base64.encode(raw), NETWORK_CAIP)).toBe(
      false,
    );
    expect(verifyLegacyBitcoinMessage(address, message, "not-base64!!", NETWORK_CAIP)).toBe(false);
  });
});
