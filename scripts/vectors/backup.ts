/// <reference types="node" />
// oxlint-disable eslint/no-bitwise -- the fixed backup payload is byte/bit-level binary format code
/**
 * Regenerates vectors/backup.json with fixed byte constants — no kernel imports. Layout
 * (design/backup.mdx + wallet-spark.mdx E1-d-3b):
 *
 * Payload = version(0x02) ‖ entry…; walletEntry = 0x01 ‖ origin(1) ‖ len(1) ‖ body, where body is
 * entropy for passkey/mnemonic or identifier u16be ‖ extendable u8 ‖ iterationExponent u8 ‖ EMS for
 * SLIP-39; keyEntry = 0x02 ‖ family(1) ‖ len(1) ‖ secret. sealed(X) = 0x01 ‖ nonce(24) ‖
 * XChaCha20-Poly1305(key, nonce, aad).encrypt(plaintext) aad = 0x01 ‖ u16be(len(UTF-8(context))) ‖
 * UTF-8(context) ‖ UTF-8(header) payload.context = "qntx-wallet/backup/v1/payload/" +
 * hex(SHA-256(headerText)) + "/" + hex(SHA-256(UTF-8(canonicalFactors))) — canonicalFactors
 * re-serializes each factor with fixed key order (passkey: kind, credentialId, sealedBek; password:
 * kind, kdf, memoryKiB, passes, lanes, salt, sealedBek). factor.context =
 * "qntx-wallet/backup/v1/factor/" + kind password KEK = Argon2id(NFKC(password), salt16, m=65536
 * KiB, t=3, p=4, 32) passkey KEK = HKDF-SHA256(prfBackup, salt=credentialId,
 * info="qntx-wallet/kek/backup/v1") backup-key id = hex(HKDF-SHA256(BEK, salt=empty,
 * info="qntx-wallet/backup/v1/id", 16)) backup-key header text = {"id","factors","createdAt"} in
 * that key order passkey wallet : entropy = prfWallet[0..16), origin byte 0x02
 *
 * The `passphrase` section is a restore input, not a kernel replay: two mnemonic wallets (origin
 * byte 0x01), the first with a BIP-39 passphrase. The header flags it with `passphrase: true` (key
 * order walletId, origin, words, passphrase); the payload carries entropy only — the passphrase is
 * never part of the envelope.
 *
 * `backup.enable` draws deterministically: BEK, every password salt in factor order, every
 * sealedBek nonce in factor order — no draw follows an await — then the `backup-key` record's seal
 * nonce and the vault manifest's seal nonce (every structural commit reseals the manifest).
 * `backup.update` draws exactly once: the payload seal nonce. The kernel-side test replays `draws`
 * through the injected random source; the enable-time factors and id plus each update envelope must
 * match byte for byte.
 *
 * Run from the repo root: bun scripts/vectors/backup.ts
 */
import { argon2Sync } from "node:crypto";
import { writeFileSync } from "node:fs";

import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { pbkdf2 } from "@noble/hashes/pbkdf2.js";
import { sha256, sha512 } from "@noble/hashes/sha2.js";
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { base64urlnopad } from "@scure/base";
import { HDKey } from "@scure/bip32";
import { entropyToMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";

const CREDENTIAL_ID = utf8ToBytes("backup-vector-credential");
const PRF_VAULT = hexToBytes("11".repeat(32));
const PRF_WALLET = hexToBytes("22".repeat(32));
const PRF_BACKUP = hexToBytes("33".repeat(32));
const PASSWORD = "backup vector password";
const START = 1_700_000_000_000;

// walletId = hex(SHA-256("qntx-wallet/wallet-id/v1" ‖ master.compressedPublicKey)[0..8)) —
// the same independent derivation as vectors/wallet-id.json.
function walletIdOfEntropy(entropy: Uint8Array, passphrase = ""): string {
  const mnemonic = entropyToMnemonic(entropy, wordlist);
  const seed = pbkdf2(
    sha512,
    new TextEncoder().encode(mnemonic.normalize("NFKD")),
    new TextEncoder().encode(`mnemonic${passphrase}`.normalize("NFKD")),
    { c: 2048, dkLen: 64 },
  );
  const { publicKey } = HDKey.fromMasterSeed(seed);
  if (publicKey === null) {
    throw new Error("master key has no public key");
  }
  return bytesToHex(
    sha256(concatBytes(utf8ToBytes("qntx-wallet/wallet-id/v1"), publicKey)).slice(0, 8),
  );
}

/**
 * Every `platform.random` call the kernel makes through `wallet.createWithPasskey`,
 * `backup.enable`, and two `backup.update` calls, in order. The wallet-create draws are fixed
 * filler; the backup draws below drive every byte the assertions pin.
 */
const DRAWS: ReadonlyArray<readonly [string, string]> = [
  ["01".repeat(32), "vault DEK"],
  ["02".repeat(24), "vault factor wrap nonce"],
  ["03".repeat(16), "session id"],
  ["04".repeat(32), "nostr data-key DEK"],
  ["05".repeat(24), "entropy record seal nonce"],
  ["06".repeat(16), "nostr record id"],
  ["0a".repeat(24), "establish: vault manifest seal nonce"],
  ["07".repeat(16), "session id (second)"],
  ["11".repeat(32), "enable: BEK"],
  ["12".repeat(16), "enable: password salt"],
  ["13".repeat(24), "enable: password sealedBek nonce"],
  ["14".repeat(24), "enable: passkey sealedBek nonce"],
  ["15".repeat(24), "enable: backup-key record seal nonce"],
  ["1a".repeat(24), "enable: vault manifest seal nonce"],
  ["16".repeat(24), "update #1: payload nonce"],
  ["17".repeat(24), "update #2: payload nonce"],
];

function draw(index: number): Uint8Array {
  const entry = DRAWS[index];
  if (entry === undefined) {
    throw new Error(`draw ${index} missing`);
  }
  return hexToBytes(entry[0]);
}

function aad(context: string, header: string): Uint8Array {
  const c = utf8ToBytes(context);
  const h = utf8ToBytes(header);
  const out = new Uint8Array(3 + c.length + h.length);
  out[0] = 0x01;
  new DataView(out.buffer).setUint16(1, c.length);
  out.set(c, 3);
  out.set(h, 3 + c.length);
  return out;
}

function seal(
  key: Uint8Array,
  nonce: Uint8Array,
  context: string,
  plaintext: Uint8Array,
): Uint8Array {
  return concatBytes(
    new Uint8Array([0x01]),
    nonce,
    xchacha20poly1305(key, nonce, aad(context, "")).encrypt(plaintext),
  );
}

function walletIdOfSeed(seed: Uint8Array): string {
  const { publicKey } = HDKey.fromMasterSeed(seed);
  if (publicKey === null) {
    throw new Error("master key has no public key");
  }
  return bytesToHex(
    sha256(concatBytes(utf8ToBytes("qntx-wallet/wallet-id/v1"), publicKey)).slice(0, 8),
  );
}

/** Independent SLIP-39 Feistel decrypt for the fixed backup payload below. */
function slip39Decrypt(
  ems: Uint8Array,
  passphrase: Uint8Array,
  iterationExponent: number,
  identifier: number,
  extendable: boolean,
): Uint8Array {
  const half = ems.length / 2;
  let l = ems.slice(0, half);
  let r = ems.slice(half);
  const salt = extendable
    ? new Uint8Array()
    : concatBytes(utf8ToBytes("shamir"), Uint8Array.of(identifier >>> 8, identifier & 0xff));
  for (const round of [3, 2, 1, 0]) {
    const f = pbkdf2(sha256, concatBytes(Uint8Array.of(round), passphrase), concatBytes(salt, r), {
      c: 2500 * 2 ** iterationExponent,
      dkLen: half,
    });
    const next = l.map((byte, index) => byte ^ (f[index] ?? 0));
    l = r;
    r = next;
  }
  return concatBytes(r, l);
}

const entropy = PRF_WALLET.slice(0, 16);
const walletId = walletIdOfEntropy(entropy);

const bek = draw(8);
const passwordSalt = draw(9);
const passwordNonce = draw(10);
const passkeyNonce = draw(11);
const payloadNonce1 = draw(14);
const payloadNonce2 = draw(15);

const id = bytesToHex(
  hkdf(sha256, bek, new Uint8Array(0), utf8ToBytes("qntx-wallet/backup/v1/id"), 16),
);

// The platform's own Argon2id, not the library the Web kernel runs: the kernel-side replay
// then checks one implementation against another.
const passwordKek = new Uint8Array(
  argon2Sync("argon2id", {
    message: new TextEncoder().encode(PASSWORD.normalize("NFKC")),
    nonce: passwordSalt,
    memory: 65_536,
    passes: 3,
    parallelism: 4,
    tagLength: 32,
  }),
);
const passwordSealedBek = seal(
  passwordKek,
  passwordNonce,
  "qntx-wallet/backup/v1/factor/password",
  bek,
);
const passkeyKek = hkdf(
  sha256,
  PRF_BACKUP,
  CREDENTIAL_ID,
  utf8ToBytes("qntx-wallet/kek/backup/v1"),
  32,
);
const passkeySealedBek = seal(
  passkeyKek,
  passkeyNonce,
  "qntx-wallet/backup/v1/factor/passkey",
  bek,
);

const factors = [
  {
    kind: "password",
    kdf: "argon2id",
    memoryKiB: 65_536,
    passes: 3,
    lanes: 4,
    salt: base64urlnopad.encode(passwordSalt),
    sealedBek: base64urlnopad.encode(passwordSealedBek),
  },
  {
    kind: "passkey",
    credentialId: base64urlnopad.encode(CREDENTIAL_ID),
    sealedBek: base64urlnopad.encode(passkeySealedBek),
  },
];

const canonicalFactors = JSON.stringify(
  factors.map((f) =>
    "credentialId" in f
      ? { kind: f.kind, credentialId: f.credentialId, sealedBek: f.sealedBek }
      : {
          kind: f.kind,
          kdf: f.kdf,
          memoryKiB: f.memoryKiB,
          passes: f.passes,
          lanes: f.lanes,
          salt: f.salt,
          sealedBek: f.sealedBek,
        },
  ),
);
const factorsDigest = bytesToHex(sha256(utf8ToBytes(canonicalFactors)));

const backupKeyHeader = JSON.stringify({ id, factors, createdAt: START });

const header = JSON.stringify({
  wallets: [{ walletId, origin: "passkey", words: 12 }],
});
const payload = concatBytes(new Uint8Array([0x02, 0x01, 0x02, 16]), entropy);
const payloadContext = `qntx-wallet/backup/v1/payload/${bytesToHex(sha256(utf8ToBytes(header)))}/${factorsDigest}`;

const envelopeOf = (nonce: Uint8Array): string =>
  JSON.stringify({
    version: 4,
    createdAt: START,
    header,
    factors,
    payload: base64urlnopad.encode(seal(bek, nonce, payloadContext, payload)),
  });

const envelopes = [envelopeOf(payloadNonce1), envelopeOf(payloadNonce2)];

const PASSPHRASE = "p\u00E4ssw\u00F6rd";
const passphraseEntropy = new Uint8Array(16);
const plainEntropy = new Uint8Array(16).fill(0x7f);
const passphraseWalletId = walletIdOfEntropy(passphraseEntropy, PASSPHRASE);
const plainWalletId = walletIdOfEntropy(plainEntropy);
const passphraseHeader = JSON.stringify({
  wallets: [
    { walletId: passphraseWalletId, origin: "mnemonic", words: 12, passphrase: true },
    { walletId: plainWalletId, origin: "mnemonic", words: 12 },
  ],
});
const passphrasePayload = concatBytes(
  new Uint8Array([0x02, 0x01, 0x01, 16]),
  passphraseEntropy,
  new Uint8Array([0x01, 0x01, 16]),
  plainEntropy,
);
const passphraseContext = `qntx-wallet/backup/v1/payload/${bytesToHex(sha256(utf8ToBytes(passphraseHeader)))}/${factorsDigest}`;
const passphraseEnvelope = JSON.stringify({
  version: 4,
  createdAt: START,
  header: passphraseHeader,
  factors,
  payload: base64urlnopad.encode(
    seal(bek, hexToBytes("18".repeat(24)), passphraseContext, passphrasePayload),
  ),
});

// An imported-key envelope: payload carries a key entry after the wallet entry — tag 0x02 ‖
// familyByte(1) ‖ len(1) ‖ secret — and the header lists {keyId, family} so restore can check
// every payload key it materialises. familyByte: 0x01 evm, 0x02 solana, 0x03 bitcoin.
// The SLIP-0010 master private key for seed 0001…0f — its ed25519 public key is the well-known
// a4b2856b… below (also vectors/chains/solana.json's slip10 master), so restore's keyId
// recomputation round-trips.
const IMPORTED_SECRET = hexToBytes(
  "2b4be7f19ee27bbf30c667b642d5f4aa69fd169872f8fc3059c08ebae2eb19e7",
);
const KEY_FAMILY_BYTE: Record<string, number> = { evm: 0x01, solana: 0x02, bitcoin: 0x03 };
const importedFamily = "solana";
const importedPublicKey = hexToBytes(
  "a4b2856bfec510abab89753fac1ac0e1112364e7d250545963f135f2a33188ed",
);
const importedKeyId = bytesToHex(
  sha256(
    concatBytes(
      utf8ToBytes("qntx-wallet/key-id/v1"),
      Uint8Array.of(KEY_FAMILY_BYTE[importedFamily] ?? 0),
      importedPublicKey,
    ),
  ).slice(0, 8),
);
const keysHeader = JSON.stringify({
  wallets: [{ walletId, origin: "passkey", words: 12 }],
  keys: [{ keyId: importedKeyId, family: importedFamily }],
});
const keysPayload = concatBytes(
  new Uint8Array([0x02, 0x01, 0x02, 16]),
  entropy,
  new Uint8Array([0x02, KEY_FAMILY_BYTE[importedFamily] ?? 0, 32]),
  IMPORTED_SECRET,
);
const keysContext = `qntx-wallet/backup/v1/payload/${bytesToHex(sha256(utf8ToBytes(keysHeader)))}/${factorsDigest}`;
const keysEnvelope = JSON.stringify({
  version: 4,
  createdAt: START,
  header: keysHeader,
  factors,
  payload: base64urlnopad.encode(seal(bek, hexToBytes("19".repeat(24)), keysContext, keysPayload)),
});

// A SLIP-39 wallet entry: origin byte 0x03, body identifier u16be ‖ extendable u8 ‖ iteration
// exponent u8 ‖ EMS. The passphrase is only flagged in the header; the payload never carries MS.
const SLIP39_PASSPHRASE = "TREZOR";
const slip39Identifier = 0x1234;
const slip39Ems = hexToBytes("51".repeat(16));
const slip39Ms = slip39Decrypt(
  slip39Ems,
  utf8ToBytes(SLIP39_PASSPHRASE),
  1,
  slip39Identifier,
  true,
);
const slip39WalletId = walletIdOfSeed(slip39Ms);
const slip39Header = JSON.stringify({
  wallets: [{ walletId: slip39WalletId, origin: "slip39", words: 20, passphrase: true }],
});
const slip39Payload = concatBytes(
  new Uint8Array([0x02, 0x01, 0x03, 20]),
  Uint8Array.of(slip39Identifier >>> 8, slip39Identifier & 0xff, 1, 1),
  slip39Ems,
);
const slip39Context = `qntx-wallet/backup/v1/payload/${bytesToHex(sha256(utf8ToBytes(slip39Header)))}/${factorsDigest}`;
const slip39Envelope = JSON.stringify({
  version: 4,
  createdAt: START,
  header: slip39Header,
  factors,
  payload: base64urlnopad.encode(
    seal(bek, hexToBytes("1b".repeat(24)), slip39Context, slip39Payload),
  ),
});

const vector = {
  comment:
    "Fixed-input backup vector generated by scripts/vectors/backup.ts (independent of the " +
    "kernel). `draws` replay through the kernel's injected random source; the enable-time " +
    "backup-key id/factors and both update envelopes must match byte for byte — the second " +
    "envelope differs only in the payload nonce, proving the factor entries are copied verbatim.",
  inputs: {
    credentialIdHex: bytesToHex(CREDENTIAL_ID),
    prfVault: bytesToHex(PRF_VAULT),
    prfWallet: bytesToHex(PRF_WALLET),
    prfBackup: bytesToHex(PRF_BACKUP),
    password: PASSWORD,
    start: START,
  },
  draws: DRAWS.map(([bytes, site]) => ({ length: hexToBytes(bytes).length, bytes, site })),
  walletId,
  id,
  backupKeyHeader,
  enable: { factors },
  envelopes,
  passphrase: {
    passphrase: PASSPHRASE,
    walletId: passphraseWalletId,
    plainWalletId,
    header: passphraseHeader,
    envelope: passphraseEnvelope,
  },
  importedKey: {
    secret: bytesToHex(IMPORTED_SECRET),
    keyId: importedKeyId,
    family: importedFamily,
    header: keysHeader,
    envelope: keysEnvelope,
  },
  slip39: {
    passphrase: SLIP39_PASSPHRASE,
    identifier: slip39Identifier,
    ems: bytesToHex(slip39Ems),
    ms: bytesToHex(slip39Ms),
    walletId: slip39WalletId,
    header: slip39Header,
    envelope: slip39Envelope,
  },
};

writeFileSync("vectors/backup.json", `${JSON.stringify(vector, null, 2)}\n`);
console.log(
  `vectors/backup.json: id ${id}, envelopes ${envelopes.map((e) => e.length).join("/")} chars, ${DRAWS.length} draws`,
);
