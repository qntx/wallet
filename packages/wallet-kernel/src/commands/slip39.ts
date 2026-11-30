import { equalBytes } from "@noble/ciphers/utils.js";
import { bytesToHex } from "@noble/hashes/utils.js";

import type { Factor, Slip39ShareOutcome } from "@qntx/wallet/protocol";
import type { VaultWalletInfo } from "@qntx/wallet/types";

import { masterKey } from "../derive/hd.ts";
import { walletIdOf } from "../derive/wallet-id.ts";
import { KernelError } from "../errors.ts";
import { decodeUtf8Secret, Secret, wipe } from "../secret/secret.ts";
import { decrypt } from "../seed/slip39/cipher.ts";
import { randomIdentifier, splitEms, validateGroupConfig } from "../seed/slip39/generate.ts";
import type { GroupConfig } from "../seed/slip39/generate.ts";
import { RecoveryState } from "../seed/slip39/recovery.ts";
import { decode, encode } from "../seed/slip39/share.ts";
import { wipePendingFactor } from "../session/session.ts";
import type { PendingFactor, WipeableState } from "../session/session.ts";
import { encodeHeader } from "../vault/headers.ts";
import type { Slip39Header } from "../vault/headers.ts";
import type { StoredRecord } from "../vault/store.ts";
import {
  sealRecord,
  SLIP39_KIND,
  slip39SecretPlaintext,
  slip39WalletInfo,
} from "../vault/vault.ts";
import type { KernelContext } from "./context.ts";
import { slip39Passphrase } from "./passphrase.ts";
import {
  commitRecords,
  ensureNewWallet,
  establishVault,
  gated,
  pendingFactorOf,
  storedFactorsForPending,
} from "./wallets.ts";

/** Splits an encoded share's mnemonic bytes at its spaces; copies. The caller wipes every part. */
function shareWords(mnemonic: Uint8Array): Uint8Array[] {
  const words: Uint8Array[] = [];
  let start = 0;
  for (let i = 0; i <= mnemonic.length; i++) {
    if (i === mnemonic.length || mnemonic[i] === 0x20) {
      words.push(mnemonic.slice(start, i));
      start = i + 1;
    }
  }
  return words;
}

/** Three distinct quiz positions in [4, count) via rejection sampling on whole bytes. */
function quizPositions(random: KernelContext["platform"]["random"], count: number): number[] {
  const span = count - 4;
  const limit = 256 - (256 % span);
  const picked = new Set<number>();
  while (picked.size < 3) {
    const draw = random(4);
    for (let i = 0; i < 4 && picked.size < 3; i++) {
      const b = draw[i];
      if (b !== undefined && b < limit) {
        picked.add((b % span) + 4);
      }
    }
  }
  return [...picked];
}

export type Slip39ShareWire = {
  readonly group: number;
  readonly member: number;
  readonly words: Uint8Array;
  readonly quiz: ReadonlyArray<number>;
};

function recoveryStateOf(state: WipeableState): RecoveryState {
  if (!(state instanceof RecoveryState)) {
    throw new KernelError("integrity", "slip39 import draft holds foreign state");
  }
  return state;
}

function slip39Record(
  ctx: KernelContext,
  dek: Secret,
  header: Slip39Header,
  plaintext: Uint8Array,
): StoredRecord {
  return sealRecord(
    ctx.platform,
    dek,
    SLIP39_KIND,
    header.walletId,
    encodeHeader(header),
    plaintext,
  );
}

function slip39HeaderOf(
  walletId: string,
  words: 20 | 33,
  passphrase: Uint8Array | undefined,
  createdAt: number,
): Slip39Header {
  return {
    walletId,
    words,
    ...(passphrase === undefined ? {} : { passphrase: true as const }),
    backup: "shares",
    createdAt,
  };
}

export async function createSlip39(
  ctx: KernelContext,
  params: {
    readonly words: 20 | 33;
    readonly groupThreshold: number;
    readonly groups: ReadonlyArray<GroupConfig>;
    readonly factor?: Factor;
  },
  requestSession: string | undefined,
): Promise<{ draft: string; shares: Slip39ShareWire[] }> {
  const uninitialized = ctx.image.meta === undefined;
  let pendingFactor: PendingFactor | undefined;
  if (uninitialized) {
    if (params.factor === undefined) {
      throw new KernelError("invalid-input", "an initial factor is required");
    }
    pendingFactor = await pendingFactorOf(ctx, params.factor);
  } else {
    if (params.factor !== undefined) {
      throw new KernelError("invalid-input", "vault is already initialized");
    }
    ctx.session.require(requestSession);
  }
  try {
    // Config validation runs BEFORE any draw so a rejected config consumes no randomness.
    validateGroupConfig(params.groupThreshold, [...params.groups]);
    const n = params.words === 20 ? 16 : 32;
    const ems = ctx.platform.random(n);
    const identifier = randomIdentifier(ctx.platform.random);
    const grouped = splitEms(
      {
        ems,
        identifier,
        extendable: true,
        iterationExponent: 1,
        groupThreshold: params.groupThreshold,
        groups: [...params.groups],
      },
      ctx.platform.random,
    );
    const emsCopy = new Uint8Array(ems);
    ems.fill(0);
    const shareCount = grouped.reduce((count, group) => count + group.length, 0);
    try {
      const shares: Slip39ShareWire[] = [];
      const expected: Uint8Array[][] = [];
      for (const group of grouped) {
        for (const fields of group) {
          const mnemonic = encode(fields);
          const quiz = quizPositions(ctx.platform.random, params.words);
          const parts = shareWords(mnemonic);
          const quizWords: Uint8Array[] = [];
          for (const position of quiz) {
            const word = parts[position];
            if (word === undefined) {
              throw new KernelError("integrity", "quiz position outside the share");
            }
            quizWords.push(new Uint8Array(word));
          }
          for (const part of parts) {
            wipe(part);
          }
          shares.push({
            group: fields.groupIndex,
            member: fields.memberIndex,
            words: mnemonic,
            quiz,
          });
          expected.push(quizWords);
        }
      }
      const id = bytesToHex(ctx.platform.random(16));
      try {
        ctx.session.putDraft(id, {
          kind: "slip39-create",
          ems: Secret.take(emsCopy),
          identifier,
          extendable: true,
          iterationExponent: 1,
          words: params.words,
          shareCount,
          expected,
          pendingFactor,
        });
      } catch (error) {
        for (const share of shares) {
          wipe(share.words);
        }
        throw error;
      }
      return { draft: id, shares };
    } finally {
      for (const group of grouped) {
        for (const fields of group) {
          fields.value.fill(0);
        }
      }
    }
  } catch (error) {
    if (pendingFactor !== undefined) {
      wipePendingFactor(pendingFactor);
    }
    throw error;
  }
}

/** Decrypts the draft's EMS to the master secret and derives the wallet id. Wipes nothing. */
async function slip39Material(
  ctx: KernelContext,
  ems: Uint8Array,
  passphrase: Uint8Array,
  iterationExponent: number,
  identifier: number,
  extendable: boolean,
): Promise<{ ms: Uint8Array; walletId: string }> {
  const ms = await decrypt(
    ems,
    passphrase,
    iterationExponent,
    identifier,
    extendable,
    ctx.platform.pbkdf2,
  );
  try {
    const master = masterKey(ms);
    try {
      if (master.publicKey === null) {
        throw new KernelError("integrity", "master key has no compressed public key");
      }
      return { ms, walletId: walletIdOf(master.publicKey) };
    } finally {
      master.wipePrivateData();
    }
  } catch (error) {
    wipe(ms);
    throw error;
  }
}

/** The record for a confirmed/imported SLIP-39 wallet; consumes neither ms nor ems. */
function buildSlip39Record(
  ctx: KernelContext,
  dek: Secret,
  material: { ms: Uint8Array; walletId: string },
  ems: Uint8Array,
  iterationExponent: number,
  identifier: number,
  extendable: boolean,
  words: 20 | 33,
  passphrase: Uint8Array | undefined,
  createdAt: number,
): StoredRecord {
  const plaintext = slip39SecretPlaintext({
    identifier,
    extendable,
    iterationExponent,
    ms: material.ms,
    ems,
  });
  try {
    return slip39Record(
      ctx,
      dek,
      slip39HeaderOf(material.walletId, words, passphrase, createdAt),
      plaintext,
    );
  } finally {
    wipe(plaintext);
  }
}

export async function confirmSlip39(
  ctx: KernelContext,
  params: {
    readonly draft: string;
    readonly answers: ReadonlyArray<ReadonlyArray<Uint8Array>>;
    readonly passphrase?: Uint8Array;
  },
): Promise<{ wallet: VaultWalletInfo; session: string }> {
  const peeked = ctx.session.getDraft(params.draft, "slip39-create");
  const countOk =
    params.answers.length === peeked.shareCount &&
    params.answers.every((answer) => answer.length === 3);
  const allMatch =
    countOk &&
    peeked.expected.every((shareWords, i) =>
      shareWords.every((expected, j) => {
        const answer = params.answers[i]?.[j];
        return (
          answer !== undefined && answer.length === expected.length && equalBytes(answer, expected)
        );
      }),
    );
  for (const answer of params.answers) {
    for (const word of answer) {
      wipe(word);
    }
  }
  if (!countOk) {
    throw new KernelError("invalid-input", "answer count does not match the draft");
  }
  if (!allMatch) {
    // Wrong answers keep the draft so the user can try again.
    throw new KernelError("invalid-input", "backup confirmation failed");
  }
  const passphrase =
    params.passphrase === undefined ? undefined : slip39Passphrase(params.passphrase);
  const taken = ctx.session.takeDraft(params.draft, "slip39-create");
  try {
    const ems = taken.ems.use((bytes) => new Uint8Array(bytes));
    try {
      const material = await slip39Material(
        ctx,
        ems,
        passphrase ?? new Uint8Array(0),
        taken.iterationExponent,
        taken.identifier,
        taken.extendable,
      );
      try {
        ensureNewWallet(ctx, material.walletId);
        const createdAt = ctx.platform.now();
        const { pendingFactor } = taken;
        const info = (): VaultWalletInfo =>
          slip39WalletInfo(slip39HeaderOf(material.walletId, taken.words, passphrase, createdAt));
        if (pendingFactor !== undefined) {
          const dek = Secret.take(ctx.platform.random(32));
          try {
            const record = buildSlip39Record(
              ctx,
              dek,
              material,
              ems,
              taken.iterationExponent,
              taken.identifier,
              taken.extendable,
              taken.words,
              passphrase,
              createdAt,
            );
            const session = await establishVault(
              ctx,
              dek,
              async () => storedFactorsForPending(ctx, pendingFactor, dek),
              [record],
            );
            return { wallet: info(), session };
          } catch (error) {
            // establishVault wipes the DEK on its own failures; this covers a record throw.
            dek.wipe();
            throw error;
          }
        }
        const session = ctx.session.current();
        const record = buildSlip39Record(
          ctx,
          session.dek,
          material,
          ems,
          taken.iterationExponent,
          taken.identifier,
          taken.extendable,
          taken.words,
          passphrase,
          createdAt,
        );
        await ctx.commit([{ op: "put-record", record }]);
        return { wallet: info(), session: session.id };
      } finally {
        wipe(material.ms);
      }
    } finally {
      wipe(ems);
    }
  } finally {
    taken.ems.wipe();
    for (const shareWords of taken.expected) {
      for (const word of shareWords) {
        wipe(word);
      }
    }
    if (taken.pendingFactor !== undefined) {
      wipePendingFactor(taken.pendingFactor);
    }
    if (passphrase !== undefined) {
      wipe(passphrase);
    }
  }
}

export function addSlip39Share(
  ctx: KernelContext,
  params: { readonly draft?: string; readonly share: Uint8Array },
  requestSession: string | undefined,
): { draft: string; outcome: Slip39ShareOutcome } {
  if (ctx.image.meta !== undefined) {
    ctx.session.require(requestSession);
  }
  try {
    let id = params.draft;
    if (id === undefined) {
      // A new import draft is created even when this first share is rejected.
      id = bytesToHex(ctx.platform.random(16));
      ctx.session.putDraft(id, { kind: "slip39-import", state: new RecoveryState() });
    }
    const draft = ctx.session.getDraft(id, "slip39-import");
    const state = recoveryStateOf(draft.state);
    const text = decodeUtf8Secret(params.share); // wipes `params.share`
    const decoded = decode(text);
    if (decoded.status !== "ok") {
      const progress = state.progress();
      return {
        draft: id,
        outcome: {
          status: "rejected",
          reason: decoded.reason,
          ...("position" in decoded ? { position: decoded.position } : {}),
          ...(progress === undefined ? {} : { progress }),
        },
      };
    }
    const outcome = state.add(decoded);
    wipe(decoded.value);
    if (outcome.status === "accepted") {
      return { draft: id, outcome: { status: "accepted", progress: outcome.progress } };
    }
    return {
      draft: id,
      outcome: {
        status: "rejected",
        reason: outcome.reason,
        ...(outcome.progress === undefined ? {} : { progress: outcome.progress }),
      },
    };
  } catch (error) {
    wipe(params.share);
    throw error;
  }
}

export async function importSlip39(
  ctx: KernelContext,
  params: { readonly draft: string; readonly passphrase?: Uint8Array; readonly factor?: Factor },
  requestSession: string | undefined,
): Promise<{ wallet: VaultWalletInfo; session: string }> {
  return gated(ctx, params.factor, requestSession, [params.passphrase], async (gate) => {
    const passphrase =
      params.passphrase === undefined ? undefined : slip39Passphrase(params.passphrase);
    try {
      const draft = ctx.session.getDraft(params.draft, "slip39-import");
      const state = recoveryStateOf(draft.state);
      const recovered = state.ems();
      if (recovered === undefined) {
        throw new KernelError("invalid-input", "insufficient shares");
      }
      const { ems } = recovered;
      try {
        const material = await slip39Material(
          ctx,
          ems,
          passphrase ?? new Uint8Array(0),
          recovered.iterationExponent,
          recovered.identifier,
          recovered.extendable,
        );
        try {
          // A wallet the vault already has keeps the draft: the user may be mid-ceremony on it.
          ensureNewWallet(ctx, material.walletId);
          const createdAt = ctx.platform.now();
          const words = state.progress()?.words;
          if (words === undefined) {
            throw new KernelError("integrity", "completed recovery has no progress");
          }
          const record = buildSlip39Record(
            ctx,
            gate.dek,
            material,
            ems,
            recovered.iterationExponent,
            recovered.identifier,
            recovered.extendable,
            words,
            passphrase,
            createdAt,
          );
          const session = await commitRecords(ctx, gate, params.factor, [record]);
          // Only a landed commit drops the draft.
          ctx.session.dropDraft(params.draft);
          return {
            wallet: slip39WalletInfo(
              slip39HeaderOf(material.walletId, words, passphrase, createdAt),
            ),
            session,
          };
        } finally {
          wipe(material.ms);
        }
      } finally {
        wipe(ems);
      }
    } finally {
      if (passphrase !== undefined) {
        wipe(passphrase);
      }
    }
  });
}
