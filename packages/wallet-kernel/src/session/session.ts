import { bytesToHex } from "@noble/hashes/utils.js";

import type { LockReason } from "@qntx/wallet/types";

import { KernelError } from "../errors.ts";
import type { KernelPlatform } from "../platform.ts";
import type { Secret } from "../secret/secret.ts";
import { wipe } from "../secret/secret.ts";

/**
 * Factor material resolved while creating a wallet on an uninitialized vault. A software KEK is
 * expensive (600k PBKDF2) or single-use (PRF), so it is derived once at `createMnemonic` and held
 * in the draft until `confirm`/`discard`/`lock`. A `device` factor holds nothing: its rows are
 * created at `confirm`, so a discarded draft leaves no key behind.
 */
export type PendingFactor =
  | { readonly kind: "device" }
  | { readonly kind: "password"; readonly kek: Secret; readonly salt: Uint8Array }
  | { readonly kind: "passkey"; readonly kek: Secret; readonly credentialId: Uint8Array };

/** An in-flight mnemonic ceremony: entropy plus the expected quiz answers. Lock discards all. */
export type MnemonicDraft = {
  readonly kind: "mnemonic";
  readonly entropy: Secret;
  readonly words: 12 | 24;
  readonly quiz: readonly [number, number, number];
  readonly expected: ReadonlyArray<Uint8Array>;
  readonly pendingFactor: PendingFactor | undefined;
};

/** An in-flight SLIP-39 creation: the EMS and per-share quiz answers (3 words per share). */
export type Slip39CreateDraft = {
  readonly kind: "slip39-create";
  readonly ems: Secret;
  readonly identifier: number;
  readonly extendable: boolean;
  readonly iterationExponent: number;
  readonly words: 20 | 33;
  readonly shareCount: number;
  /** One entry per share in output order, each the 3 quiz words (copies). */
  readonly expected: ReadonlyArray<ReadonlyArray<Uint8Array>>;
  readonly pendingFactor: PendingFactor | undefined;
};

/** A secret-bearing state object the session may destroy without knowing its seed-layer type. */
export type WipeableState = {
  readonly wipe: () => void;
};

/** An in-flight SLIP-39 import: the incremental recovery state the shares feed. */
export type Slip39ImportDraft = {
  readonly kind: "slip39-import";
  readonly state: WipeableState;
};

export type Draft = MnemonicDraft | Slip39CreateDraft | Slip39ImportDraft;

/** Bounds the secret-bearing ceremonies the main runtime can hold open. */
const MAX_DRAFTS = 8;

type State =
  | { readonly status: "uninitialized" }
  | { readonly status: "locked" }
  | {
      readonly status: "unlocked";
      readonly id: string;
      readonly dek: Secret;
      /** The vault keyId the DEK belongs to — a keyId change elsewhere invalidates the session. */
      readonly keyId: string;
      readonly unlockedAt: number; // elapsed clock
      lastActivityAt: number; // elapsed clock
    };

export function wipePendingFactor(pending: PendingFactor): void {
  if (pending.kind === "device") {
    return;
  }
  pending.kek.wipe();
  if (pending.kind === "password") {
    wipe(pending.salt);
  } else {
    wipe(pending.credentialId);
  }
}

function wipePendingOf(
  pendingFactor: PendingFactor | undefined,
  expected: ReadonlyArray<Uint8Array> | ReadonlyArray<ReadonlyArray<Uint8Array>>,
): void {
  for (const entry of expected) {
    if (entry instanceof Uint8Array) {
      wipe(entry);
    } else {
      for (const word of entry) {
        wipe(word);
      }
    }
  }
  if (pendingFactor !== undefined) {
    wipePendingFactor(pendingFactor);
  }
}

export function wipeDraft(draft: Draft): void {
  if (draft.kind === "mnemonic") {
    draft.entropy.wipe();
    wipePendingOf(draft.pendingFactor, draft.expected);
  } else if (draft.kind === "slip39-create") {
    draft.ems.wipe();
    wipePendingOf(draft.pendingFactor, draft.expected);
  } else {
    draft.state.wipe();
  }
}

/**
 * Session state machine: uninitialized | locked | unlocked. Timeout checks run at the start of
 * every request (the authoritative path); the injected `platform.setTimer` additionally locks
 * proactively so a quiet Worker still locks on time.
 */
export class Session {
  private state: State = { status: "uninitialized" };
  private readonly drafts = new Map<string, Draft>();
  private cancelTimer: (() => void) | undefined;
  private readonly platform: KernelPlatform;
  private readonly onLock: (reason: LockReason) => void;

  constructor(platform: KernelPlatform, onLock: (reason: LockReason) => void) {
    this.platform = platform;
    this.onLock = onLock;
  }

  get status(): "uninitialized" | "locked" | "unlocked" {
    return this.state.status;
  }

  get unlocked(): boolean {
    return this.state.status === "unlocked";
  }

  /** Called once the initial store image is loaded and after every external change. */
  setInitialized(initialized: boolean): void {
    if (this.state.status === "uninitialized" && initialized) {
      this.state = { status: "locked" };
    } else if (!initialized && this.state.status !== "uninitialized") {
      // The vault was wiped externally (reset in another tab): the session is invalidated.
      this.lock("invalidated");
      this.state = { status: "uninitialized" };
    }
  }

  /** Opens a session, replacing any existing one. Returns the new session id. */
  open(dek: Secret, keyId: string): string {
    this.wipeUnlocked();
    const id = bytesToHex(this.platform.random(16));
    const at = this.platform.elapsed();
    this.state = { status: "unlocked", id, dek, keyId, unlockedAt: at, lastActivityAt: at };
    this.schedule();
    return id;
  }

  /** Swaps the live DEK after a rotation commit (old DEK wiped); throws `locked` when not unlocked. */
  rotate(dek: Secret, keyId: string): void {
    const { state } = this;
    if (state.status !== "unlocked") {
      throw new KernelError("locked", "session is not unlocked");
    }
    state.dek.wipe();
    this.state = { ...state, dek, keyId };
  }

  /**
   * Enforces idle and max-session deadlines on the monotonic elapsed clock. Returns the lock reason
   * when the session expired; the caller locks before handling the request. Pure check — activity
   * is stamped by `touch()` on a successful request, never here.
   */
  checkTimeouts(): LockReason | undefined {
    const { state } = this;
    if (state.status !== "unlocked") {
      return undefined;
    }
    const now = this.platform.elapsed();
    if (now - state.unlockedAt > this.platform.policy.maxSessionMs) {
      return "expired";
    }
    const { idle } = this.platform.policy;
    if (idle !== undefined && now - state.lastActivityAt > idle.ms) {
      return "idle";
    }
    return undefined;
  }

  /**
   * Stamps user activity: the idle deadline moves forward and the timer re-arms. The max-session
   * deadline never moves — `schedule()` still clamps to it.
   */
  touch(): void {
    const { state } = this;
    if (state.status !== "unlocked") {
      return;
    }
    state.lastActivityAt = this.platform.elapsed();
    this.schedule();
  }

  /** The live session for a request that carries `session`; throws `locked` on any mismatch. */
  require(requestSession: string | undefined): { id: string; dek: Secret } {
    const { state } = this;
    if (state.status !== "unlocked" || requestSession !== state.id) {
      throw new KernelError("locked", "session is not unlocked");
    }
    return { id: state.id, dek: state.dek };
  }

  /** The live session without a request-id check (drafts prove same-process provenance). */
  current(): { id: string; dek: Secret; keyId: string } {
    const { state } = this;
    if (state.status !== "unlocked") {
      throw new KernelError("locked", "session is not unlocked");
    }
    return { id: state.id, dek: state.dek, keyId: state.keyId };
  }

  /**
   * Stores a draft, replacing and wiping any draft with the same id. A new id beyond the bound is
   * wiped and refused; no existing draft is evicted.
   */
  putDraft(id: string, draft: Draft): void {
    const existing = this.drafts.get(id);
    if (existing === undefined && this.drafts.size >= MAX_DRAFTS) {
      wipeDraft(draft);
      throw new KernelError("invalid-input", "too many open drafts");
    }
    if (existing !== undefined) {
      wipeDraft(existing);
    }
    this.drafts.set(id, draft);
  }

  takeDraft<K extends Draft["kind"]>(id: string, kind: K): Extract<Draft, { readonly kind: K }> {
    const draft = this.drafts.get(id);
    if (draft === undefined || draft.kind !== kind) {
      throw new KernelError("not-found", "unknown draft");
    }
    this.drafts.delete(id);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- narrowed by the kind check
    return draft as Extract<Draft, { readonly kind: K }>;
  }

  /** Peek without removing: a wrong quiz answer keeps the draft. */
  getDraft<K extends Draft["kind"]>(id: string, kind: K): Extract<Draft, { readonly kind: K }> {
    const draft = this.drafts.get(id);
    if (draft === undefined || draft.kind !== kind) {
      throw new KernelError("not-found", "unknown draft");
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- narrowed by the kind check
    return draft as Extract<Draft, { readonly kind: K }>;
  }

  dropDraft(id: string): void {
    const draft = this.drafts.get(id);
    if (draft !== undefined) {
      this.drafts.delete(id);
      wipeDraft(draft);
    }
  }

  lock(reason: LockReason): void {
    const wasUnlocked = this.state.status === "unlocked";
    this.wipeUnlocked();
    for (const draft of this.drafts.values()) {
      wipeDraft(draft);
    }
    this.drafts.clear();
    this.state = { status: this.state.status === "uninitialized" ? "uninitialized" : "locked" };
    if (wasUnlocked) {
      this.onLock(reason);
    }
  }

  private wipeUnlocked(): void {
    if (this.state.status === "unlocked") {
      this.state.dek.wipe();
    }
    if (this.cancelTimer !== undefined) {
      this.cancelTimer();
      this.cancelTimer = undefined;
    }
  }

  private schedule(): void {
    if (this.state.status !== "unlocked") {
      return;
    }
    const now = this.platform.elapsed();
    const { idle } = this.platform.policy;
    const deadline = Math.min(
      this.state.unlockedAt + this.platform.policy.maxSessionMs,
      idle === undefined ? Number.POSITIVE_INFINITY : this.state.lastActivityAt + idle.ms,
    );
    const delay = Math.max(0, deadline - now);
    if (this.cancelTimer !== undefined) {
      this.cancelTimer();
    }
    this.cancelTimer = this.platform.setTimer(delay, () => {
      const reason = this.checkTimeouts();
      if (reason === undefined) {
        this.schedule();
      } else {
        this.lock(reason);
      }
    });
  }
}
