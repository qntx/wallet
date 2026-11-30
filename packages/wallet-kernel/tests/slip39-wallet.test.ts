// oxlint-disable eslint/no-await-in-loop, vitest/no-conditional-in-test, vitest/no-conditional-expect -- incremental share import is sequential and stateful by design
import { hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { HDKey } from "@scure/bip32";
import { describe, expect, it } from "vite-plus/test";

import type { ProtocolValue } from "@qntx/wallet/protocol";
import type { WalletErrorCode } from "@qntx/wallet/types";

import { walletIdOf } from "../src/derive/wallet-id.ts";
import { createHarness } from "./harness.ts";
import type { KernelResponse } from "./harness.ts";
import { loadVectors } from "./helpers.ts";

function ok(response: KernelResponse): ProtocolValue {
  if ("err" in response) {
    throw new Error(`expected ok, got ${JSON.stringify(response.err)}`);
  }
  return response.ok;
}

function errCode(response: KernelResponse): WalletErrorCode {
  if ("err" in response) {
    return response.err.code;
  }
  throw new Error("expected err");
}

function must(value: ProtocolValue | undefined): ProtocolValue {
  if (value === undefined) {
    throw new Error("missing value");
  }
  return value;
}

function field(value: ProtocolValue, key: string): ProtocolValue {
  if (typeof value !== "object" || value === null || !(key in value)) {
    throw new Error(`missing field ${key}`);
  }
  return must((value as Record<string, ProtocolValue>)[key]);
}

function strField(value: ProtocolValue, key: string): string {
  const v = field(value, key);
  if (typeof v !== "string") {
    throw new TypeError(`field ${key} is not a string`);
  }
  return v;
}

function bytesField(value: ProtocolValue, key: string): Uint8Array {
  const v = field(value, key);
  if (!(v instanceof Uint8Array)) {
    throw new TypeError(`field ${key} is not bytes`);
  }
  return v;
}

function listField(value: ProtocolValue, key: string): ProtocolValue[] {
  const v = field(value, key);
  if (!Array.isArray(v)) {
    throw new TypeError(`field ${key} is not a list`);
  }
  return v;
}

function numField(value: ProtocolValue, key: string): number {
  const v = field(value, key);
  if (typeof v !== "number") {
    throw new TypeError(`field ${key} is not a number`);
  }
  return v;
}

type Vectors = Array<[string, string[], string, string]>;

const vectors = loadVectors("slip39.json") as Vectors;
const valid = vectors.filter((vector) => vector[2] !== "");

const PASSWORD = utf8ToBytes("correct horse battery");

function shareBytes(text: string): Uint8Array {
  return utf8ToBytes(text);
}

/** Reads the quiz words of every share out of the wire bytes. */
function answersOf(shares: ProtocolValue[]): Uint8Array[][] {
  return shares.map((share) => {
    const words = new TextDecoder().decode(bytesField(must(share), "words")).split(" ");
    const quiz = listField(must(share), "quiz").map((p) => {
      if (typeof p !== "number") {
        throw new TypeError("quiz position is not a number");
      }
      return p;
    });
    return quiz.map((p) => utf8ToBytes(words[p] ?? ""));
  });
}

async function createSlip39(
  h: ReturnType<typeof createHarness>,
  session?: string,
): Promise<{ draft: string; shares: ProtocolValue[]; result: ProtocolValue }> {
  const result = ok(
    await h.call(
      "wallet.createSlip39",
      {
        words: 20,
        groupThreshold: 1,
        groups: [{ threshold: 2, count: 3 }],
        ...(session === undefined
          ? { factor: { kind: "password", password: new Uint8Array(PASSWORD) } }
          : {}),
      },
      session,
    ),
  );
  return {
    draft: strField(result, "draft"),
    shares: listField(result, "shares"),
    result,
  };
}

describe("slip39 create/confirm", () => {
  it("create on an uninitialized vault establishes it at confirm; status shows slip39/shares", async () => {
    const h = createHarness();
    await h.settle();
    const { draft, shares } = await createSlip39(h);
    expect(shares).toHaveLength(3);
    for (const share of shares) {
      const words = new TextDecoder().decode(bytesField(must(share), "words")).split(" ");
      expect(words).toHaveLength(20);
      expect(numField(must(share), "group")).toBe(0);
    }
    const res = ok(await h.call("wallet.confirmSlip39", { draft, answers: answersOf(shares) }));
    expect(strField(res, "session")).toMatch(/^[0-9a-f]{32}$/);
    const wallet = field(res, "wallet");
    expect(strField(wallet, "origin")).toBe("slip39");
    expect(strField(wallet, "backup")).toBe("shares");
    expect(numField(wallet, "words")).toBe(20);
    expect(strField(wallet, "walletId")).toMatch(/^[0-9a-f]{16}$/);
  });

  it("wrong answers keep the draft; a retry with the right words confirms", async () => {
    const h = createHarness();
    await h.settle();
    const { draft, shares } = await createSlip39(h);
    const wrong = answersOf(shares).map((words) => words.map(() => utf8ToBytes("abandon")));
    expect(errCode(await h.call("wallet.confirmSlip39", { draft, answers: wrong }))).toBe(
      "invalid-input",
    );
    const res = ok(await h.call("wallet.confirmSlip39", { draft, answers: answersOf(shares) }));
    expect(strField(field(res, "wallet"), "origin")).toBe("slip39");
  });

  it("an answer-count mismatch is invalid-input and keeps the draft", async () => {
    const h = createHarness();
    await h.settle();
    const { draft, shares } = await createSlip39(h);
    const short = answersOf(shares).slice(0, 2);
    expect(errCode(await h.call("wallet.confirmSlip39", { draft, answers: short }))).toBe(
      "invalid-input",
    );
    const res = ok(await h.call("wallet.confirmSlip39", { draft, answers: answersOf(shares) }));
    expect(strField(field(res, "wallet"), "origin")).toBe("slip39");
  });

  it("discards the draft", async () => {
    const h = createHarness();
    await h.settle();
    const { draft, shares } = await createSlip39(h);
    expect(ok(await h.call("wallet.discardDraft", { draft }))).toBeNull();
    expect(
      errCode(await h.call("wallet.confirmSlip39", { draft, answers: answersOf(shares) })),
    ).toBe("not-found");
  });

  it("a bad group config is invalid-input before any draw", async () => {
    const h = createHarness();
    await h.settle();
    expect(
      errCode(
        await h.call("wallet.createSlip39", {
          words: 20,
          groupThreshold: 2,
          groups: [{ threshold: 1, count: 1 }],
          factor: { kind: "password", password: new Uint8Array(PASSWORD) },
        }),
      ),
    ).toBe("invalid-input");
    expect(
      errCode(
        await h.call("wallet.createSlip39", {
          words: 20,
          groupThreshold: 1,
          groups: [{ threshold: 1, count: 2 }],
          factor: { kind: "password", password: new Uint8Array(PASSWORD) },
        }),
      ),
    ).toBe("invalid-input"); // T=1 requires N=1
  });

  it("lock wipes slip39 drafts", async () => {
    const h = createHarness();
    await h.settle();
    // Establish the vault with a first wallet so a session exists to lock.
    const first = await createSlip39(h);
    const established = ok(
      await h.call("wallet.confirmSlip39", {
        draft: first.draft,
        answers: answersOf(first.shares),
      }),
    );
    const session = strField(established, "session");
    const { draft, shares } = await createSlip39(h, session);
    h.advance(24 * 60 * 60 * 1000);
    await h.settle();
    // The session expired: unlocking again must not resurrect the draft.
    const unlocked = ok(
      await h.call("vault.unlock", {
        factor: { kind: "password", password: new Uint8Array(PASSWORD) },
      }),
    );
    expect(strField(unlocked, "session")).toMatch(/^[0-9a-f]{32}$/);
    expect(
      errCode(await h.call("wallet.confirmSlip39", { draft, answers: answersOf(shares) })),
    ).toBe("not-found");
  });
});

describe("slip39 import", () => {
  /** The basic sharing 2-of-3 vector (two shares recorded), passphrase "TREZOR". */
  const vector = valid.find(([description]) => description.startsWith("4. Basic sharing 2-of-3"));
  if (vector === undefined) {
    throw new Error("missing the basic sharing vector");
  }
  const [description, mnemonics, msHex] = vector;

  async function openImportDrafts(
    h: ReturnType<typeof createHarness>,
    count: number,
  ): Promise<string[]> {
    const drafts: string[] = [];
    for (let i = 0; i < count; i++) {
      const res = ok(
        await h.call("wallet.addSlip39Share", { share: shareBytes(mnemonics[0] ?? "") }),
      );
      drafts.push(strField(res, "draft"));
    }
    return drafts;
  }

  it("imports official vector shares incrementally with progress, to the vector's walletId", async () => {
    const h = createHarness();
    await h.settle();
    const master = HDKey.fromMasterSeed(hexToBytes(msHex));
    const expectedWalletId = walletIdOf(musterPublicKey(master));
    let draft: string | undefined;
    let lastOutcome: ProtocolValue | undefined;
    for (const [i, mnemonic] of mnemonics.entries()) {
      const res = ok(
        await h.call("wallet.addSlip39Share", {
          ...(draft === undefined ? {} : { draft }),
          share: shareBytes(mnemonic),
        }),
      );
      draft = strField(res, "draft");
      lastOutcome = field(res, "outcome");
      const progress = field(lastOutcome, "progress");
      if (i < mnemonics.length - 1) {
        expect(strField(lastOutcome, "status")).toBe("accepted");
        expect(field(progress, "complete")).toBe(false);
      }
      void description;
    }
    expect(strField(must(lastOutcome), "status")).toBe("accepted");
    expect(field(field(must(lastOutcome), "progress"), "complete")).toBe(true);

    // Not complete → invalid-input survives only before completion; here it IS complete.
    const imported = ok(
      await h.call("wallet.importSlip39", {
        draft,
        passphrase: shareBytes("TREZOR"),
        factor: { kind: "password", password: new Uint8Array(PASSWORD) },
      }),
    );
    expect(strField(field(imported, "wallet"), "walletId")).toBe(expectedWalletId);
    expect(strField(field(imported, "wallet"), "backup")).toBe("shares");
    expect(strField(field(imported, "wallet"), "origin")).toBe("slip39");
  });

  it("importSlip39 while incomplete is invalid-input and the draft survives", async () => {
    const h = createHarness();
    await h.settle();
    const res = ok(
      await h.call("wallet.addSlip39Share", { share: shareBytes(mnemonics[0] ?? "") }),
    );
    const draft = strField(res, "draft");
    expect(
      errCode(
        await h.call("wallet.importSlip39", {
          draft,
          passphrase: shareBytes("TREZOR"),
          factor: { kind: "password", password: new Uint8Array(PASSWORD) },
        }),
      ),
    ).toBe("invalid-input");
    // The draft survives: the second share still accepts.
    const second = ok(
      await h.call("wallet.addSlip39Share", { draft, share: shareBytes(mnemonics[1] ?? "") }),
    );
    expect(strField(field(second, "outcome"), "status")).toBe("accepted");
  });

  it("typed rejections reach the wire", async () => {
    const h = createHarness();
    await h.settle();
    // checksum: the last word replaced by another in-list word of the same share
    const words = (mnemonics[0] ?? "").split(" ");
    words[words.length - 1] = words.at(-2) ?? "abandon";
    const res = ok(await h.call("wallet.addSlip39Share", { share: shareBytes(words.join(" ")) }));
    const outcome = field(res, "outcome");
    expect(strField(outcome, "status")).toBe("rejected");
    expect(strField(outcome, "reason")).toBe("checksum");

    // length: too few words
    const short = ok(
      await h.call("wallet.addSlip39Share", { share: shareBytes("abandon abandon") }),
    );
    expect(strField(field(short, "outcome"), "reason")).toBe("length");

    // unknown-word + position
    const unknown = (mnemonics[0] ?? "").split(" ");
    unknown[5] = "zzzznotaword";
    const uw = ok(await h.call("wallet.addSlip39Share", { share: shareBytes(unknown.join(" ")) }));
    expect(strField(field(uw, "outcome"), "reason")).toBe("unknown-word");
    expect(numField(field(uw, "outcome"), "position")).toBe(5);

    // duplicate: same share twice
    const first = ok(
      await h.call("wallet.addSlip39Share", { share: shareBytes(mnemonics[0] ?? "") }),
    );
    const draft = strField(first, "draft");
    const dup = ok(
      await h.call("wallet.addSlip39Share", { draft, share: shareBytes(mnemonics[0] ?? "") }),
    );
    expect(strField(field(dup, "outcome"), "reason")).toBe("duplicate");
  });

  it("bounds open import drafts at eight without evicting them", async () => {
    const h = createHarness();
    await h.settle();
    const drafts = await openImportDrafts(h, 8);
    expect(new Set(drafts).size).toBe(8);
    expect(
      errCode(await h.call("wallet.addSlip39Share", { share: shareBytes(mnemonics[0] ?? "") })),
    ).toBe("invalid-input");
    for (const draft of drafts) {
      const duplicate = ok(
        await h.call("wallet.addSlip39Share", {
          draft,
          share: shareBytes(mnemonics[0] ?? ""),
        }),
      );
      expect(strField(field(duplicate, "outcome"), "reason")).toBe("duplicate");
    }
    expect(ok(await h.call("wallet.discardDraft", { draft: drafts[0] }))).toBeNull();
    const reopened = ok(
      await h.call("wallet.addSlip39Share", { share: shareBytes(mnemonics[0] ?? "") }),
    );
    expect(strField(reopened, "draft")).toMatch(/^[0-9a-f]{32}$/);
    expect(strField(field(reopened, "outcome"), "status")).toBe("accepted");
  });

  it("bounds drafts across kinds", async () => {
    const h = createHarness();
    await h.settle();
    await openImportDrafts(h, 8);
    expect(
      errCode(
        await h.call("wallet.createMnemonic", {
          words: 12,
          factor: { kind: "password", password: new Uint8Array(PASSWORD) },
        }),
      ),
    ).toBe("invalid-input");
  });

  it("a wrong passphrase derives a different wallet — already-exists on re-import", async () => {
    const h = createHarness();
    await h.settle();
    let draft: string | undefined;
    for (const mnemonic of mnemonics) {
      const res = ok(
        await h.call("wallet.addSlip39Share", {
          ...(draft === undefined ? {} : { draft }),
          share: shareBytes(mnemonic),
        }),
      );
      draft = strField(res, "draft");
    }
    const first = ok(
      await h.call("wallet.importSlip39", {
        draft,
        passphrase: shareBytes("TREZOR"),
        factor: { kind: "password", password: new Uint8Array(PASSWORD) },
      }),
    );
    const session = strField(first, "session");
    const rightId = strField(field(first, "wallet"), "walletId");

    // wrong passphrase → different valid walletId
    let draft2: string | undefined;
    for (const mnemonic of mnemonics) {
      const res = ok(
        await h.call(
          "wallet.addSlip39Share",
          { ...(draft2 === undefined ? {} : { draft: draft2 }), share: shareBytes(mnemonic) },
          session,
        ),
      );
      draft2 = strField(res, "draft");
    }
    const second = ok(
      await h.call(
        "wallet.importSlip39",
        { draft: draft2, passphrase: shareBytes("trezor") },
        session,
      ),
    );
    expect(strField(field(second, "wallet"), "walletId")).not.toBe(rightId);

    // re-import of the same wallet is already-exists
    let draft3: string | undefined;
    for (const mnemonic of mnemonics) {
      const res = ok(
        await h.call(
          "wallet.addSlip39Share",
          { ...(draft3 === undefined ? {} : { draft: draft3 }), share: shareBytes(mnemonic) },
          session,
        ),
      );
      draft3 = strField(res, "draft");
    }
    expect(
      errCode(
        await h.call(
          "wallet.importSlip39",
          { draft: draft3, passphrase: shareBytes("TREZOR") },
          session,
        ),
      ),
    ).toBe("already-exists");
  });

  it("a non-ASCII passphrase is invalid-input", async () => {
    const h = createHarness();
    await h.settle();
    const res = ok(
      await h.call("wallet.addSlip39Share", { share: shareBytes(mnemonics[0] ?? "") }),
    );
    expect(
      errCode(
        await h.call("wallet.importSlip39", {
          draft: strField(res, "draft"),
          passphrase: shareBytes("pässphrase"),
          factor: { kind: "password", password: new Uint8Array(PASSWORD) },
        }),
      ),
    ).toBe("invalid-input");
  });
});

function musterPublicKey(master: HDKey): Uint8Array {
  if (master.publicKey === null) {
    throw new Error("no public key");
  }
  return master.publicKey;
}

describe("slip39 vault interactions", () => {
  const [vector] = valid;
  if (vector === undefined) {
    throw new Error("missing the no-sharing vector");
  }
  const [, mnemonics] = vector;

  async function importVectorWallet(h: ReturnType<typeof createHarness>) {
    let draft: string | undefined;
    for (const mnemonic of mnemonics) {
      const res = ok(
        await h.call("wallet.addSlip39Share", {
          ...(draft === undefined ? {} : { draft }),
          share: shareBytes(mnemonic),
        }),
      );
      draft = strField(res, "draft");
    }
    const imported = ok(
      await h.call("wallet.importSlip39", {
        draft,
        passphrase: shareBytes("TREZOR"),
        factor: { kind: "password", password: new Uint8Array(PASSWORD) },
      }),
    );
    return {
      session: strField(imported, "session"),
      walletId: strField(field(imported, "wallet"), "walletId"),
    };
  }

  it("exportMnemonic on a slip39 wallet is unsupported", async () => {
    const h = createHarness();
    await h.settle();
    const { session, walletId } = await importVectorWallet(h);
    expect(
      errCode(
        await h.call(
          "wallet.exportMnemonic",
          {
            verify: { kind: "password", password: new Uint8Array(PASSWORD) },
            walletId,
          },
          session,
        ),
      ),
    ).toBe("unsupported");
  });

  it("nostr deriveKey works on a slip39 wallet", async () => {
    const h = createHarness();
    await h.settle();
    const { session, walletId } = await importVectorWallet(h);
    const derived = ok(await h.call("nostr.deriveKey", { walletId, index: 0 }, session));
    expect(strField(derived, "publicKey")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("delete works on a slip39 wallet", async () => {
    const h = createHarness();
    await h.settle();
    const { session, walletId } = await importVectorWallet(h);
    expect(
      ok(
        await h.call(
          "wallet.delete",
          { verify: { kind: "password", password: new Uint8Array(PASSWORD) }, walletId },
          session,
        ),
      ),
    ).toBeNull();
  });

  it("status lists the slip39 wallet", async () => {
    const h = createHarness();
    await h.settle();
    const { walletId } = await importVectorWallet(h);
    const status = ok(await h.call("status"));
    const wallets = listField(status, "wallets");
    const found = wallets.find(
      (w) => typeof w === "object" && w !== null && strField(w, "walletId") === walletId,
    );
    expect(found).toBeDefined();
    expect(strField(must(found), "origin")).toBe("slip39");
    expect(strField(must(found), "backup")).toBe("shares");
  });

  it("backup enable→update includes the slip39 wallet; restore recovers it with backup none", async () => {
    const h = createHarness();
    await h.settle();
    const { session, walletId } = await importVectorWallet(h);
    expect(
      ok(
        await h.call(
          "backup.enable",
          {
            verify: { kind: "password", password: new Uint8Array(PASSWORD) },
            factors: [
              { kind: "password", password: new Uint8Array(utf8ToBytes("backup password")) },
            ],
          },
          session,
        ),
      ),
    ).toBeNull();
    const updated = ok(await h.call("backup.update", null, session));
    const envelope = strField(updated, "envelope");
    expect(envelope).toContain(`\\"walletId\\":\\"${walletId}\\"`);
    expect(envelope).toContain("slip39");

    // Fresh vault: restore with the passphrase.
    const h2 = createHarness();
    await h2.settle();
    const restored = ok(
      await h2.call("backup.restore", {
        envelope,
        backupFactor: {
          kind: "password",
          password: new Uint8Array(utf8ToBytes("backup password")),
        },
        passphrases: [{ walletId, passphrase: shareBytes("TREZOR") }],
        factor: { kind: "password", password: new Uint8Array(PASSWORD) },
      }),
    );
    const wallets = listField(restored, "wallets");
    expect(wallets).toHaveLength(1);
    const restoredWallet = must(wallets[0]);
    expect(strField(restoredWallet, "walletId")).toBe(walletId);
    expect(strField(restoredWallet, "origin")).toBe("slip39");
    expect(strField(restoredWallet, "backup")).toBe("none");
  });

  it("restore without the passphrase reports passphraseRequired; a wrong one is invalid-input", async () => {
    const h = createHarness();
    await h.settle();
    const { session, walletId } = await importVectorWallet(h);
    expect(
      ok(
        await h.call(
          "backup.enable",
          {
            verify: { kind: "password", password: new Uint8Array(PASSWORD) },
            factors: [
              { kind: "password", password: new Uint8Array(utf8ToBytes("backup password")) },
            ],
          },
          session,
        ),
      ),
    ).toBeNull();
    const envelope = strField(ok(await h.call("backup.update", null, session)), "envelope");

    const h2 = createHarness();
    await h2.settle();
    const partial = ok(
      await h2.call("backup.restore", {
        envelope,
        backupFactor: {
          kind: "password",
          password: new Uint8Array(utf8ToBytes("backup password")),
        },
        factor: { kind: "password", password: new Uint8Array(PASSWORD) },
      }),
    );
    expect(listField(partial, "passphraseRequired")).toContain(walletId);

    const wrong = errCode(
      await h2.call(
        "backup.restore",
        {
          envelope,
          backupFactor: {
            kind: "password",
            password: new Uint8Array(utf8ToBytes("backup password")),
          },
          passphrases: [{ walletId, passphrase: shareBytes("wrong") }],
        },
        strField(partial, "session"),
      ),
    );
    expect(wrong).toBe("invalid-input");

    const compatibilityCharacters = errCode(
      await h2.call(
        "backup.restore",
        {
          envelope,
          backupFactor: {
            kind: "password",
            password: new Uint8Array(utf8ToBytes("backup password")),
          },
          passphrases: [{ walletId, passphrase: shareBytes("ＴＲＥＺＯＲ") }],
        },
        strField(partial, "session"),
      ),
    );
    expect(compatibilityCharacters).toBe("invalid-input");
  });
});
