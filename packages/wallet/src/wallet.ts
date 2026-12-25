/**
 * The host-facing `Wallet` (design/entry.mdx "API"): snapshot state, the core API groups, and the
 * glue between the kernel `Channel` and factor resolution. `connectKernel` is exported under the
 * `./host` subpath — reserved for host packages; applications must not use it. Protocol modules
 * (@qntx/wallet/nostr and future siblings) reach this wallet's channel through the registered
 * internals in internal.ts — never through the public type.
 */

import { base58, hex } from "@scure/base";

import { backupPasskeyCredentialIds } from "./backup.ts";
import { Channel } from "./channel.ts";
import type { CommandSignal, MainPort, SetTimer } from "./channel.ts";
import {
  defaultUnlockFactor,
  noHardware,
  PASSKEY_PURPOSE_WALLET,
  passkeyName,
  requireCeremony,
  resolveBackupFactor,
  resolveBackupUnlockFactor,
  resolveFactor,
  resolveInitialFactor,
  resolveVerifyFactor,
  SecretWire,
  vaultSaltBytes,
  walletSaltBytes,
} from "./factors.ts";
import type {
  FactorMode,
  FactorSource,
  PasskeyCeremony,
  PrfResult,
  SecretMethod,
} from "./factors.ts";
import { registerInternals } from "./internal.ts";
import type { Factor, ParamsOf, ResultOf, SignedEvent } from "./protocol/index.ts";
import { SingleUseSecret } from "./secret.ts";
import { WalletError } from "./types.ts";
import type {
  BackupFactorInput,
  BackupApi,
  DataKeyApi,
  ExportedMnemonic,
  FactorInfo,
  InitialFactor,
  KeyInfo,
  KeysApi,
  LockReason,
  MnemonicDraft,
  Slip39Draft,
  Slip39Import,
  Slip39ShareOutcome,
  PasskeyConfig,
  StatusPayload,
  UnlockFactor,
  VaultApi,
  VaultWalletInfo,
  VerifyFactor,
  Wallet,
  WalletSnapshot,
  WalletsApi,
} from "./types.ts";

export type ConnectOptions = {
  readonly spawn: () => MainPort;
  /** Capture host cancellation before building or queuing a command. Applies only until posted. */
  readonly commandSignal?: CommandSignal;
  /**
   * Fixed by the host entry: `hardware` on React Native, `software` on web/node, `desktop` on
   * Electron.
   */
  readonly factors: FactorMode;
  /** Electron main's current safeStorage capability at each connection/respawn; absent elsewhere. */
  readonly deviceFactorAvailable?: () => boolean;
  readonly passkey: PasskeyConfig;
  readonly verifyEvent: (event: SignedEvent) => boolean;
  readonly ceremony: PasskeyCeremony | undefined;
  /** Timer source injected by the host package (globalThis timers on web/node). */
  readonly setTimer: SetTimer;
  /**
   * User-presence source: subscribes to activity signals and returns an unsubscribe the wallet
   * owns. Absent means the host has no presence signals (the kernel policy decides what counts).
   */
  readonly presence?: (onActivity: () => void) => () => void;
  /** Runs once inside `destroy()` — host-side cleanup (page listeners, timers). */
  readonly onDestroy?: () => void;
};

/** One `session.touch` at most per interval — the idle deadline slips at most this much early. */
export const PRESENCE_TOUCH_INTERVAL_MS = 30_000;

/** Structural equality over plain snapshot data (validated protocol payloads only). */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => deepEqual(item, b[index]))
    );
  }
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  return (
    aKeys.length === bKeys.length &&
    aKeys.every(
      (key) =>
        key in b &&
        deepEqual(
          (a as Record<string, unknown>)[key], // oxlint-disable-line typescript/no-unsafe-type-assertion -- plain-object records
          (b as Record<string, unknown>)[key], // oxlint-disable-line typescript/no-unsafe-type-assertion -- plain-object records
        ),
    )
  );
}

export class KernelWallet implements Wallet {
  private readonly channel: Channel;
  private readonly factorMode: FactorMode;
  private readonly passkeyCfg: PasskeyConfig;
  private readonly ceremony: PasskeyCeremony | undefined;
  private readonly deviceFactorAvailable: () => boolean;
  private readonly setTimer: SetTimer;
  private readonly onDestroy: (() => void) | undefined;
  private readonly unsubscribePresence: (() => void) | undefined;
  private presenceCooling = false;
  private cancelCooldown: (() => void) | undefined;
  private destroyed = false;

  private status: StatusPayload | undefined;
  private lockReason: LockReason | undefined;
  private verifying = 0;
  private snapshotValue: WalletSnapshot;
  private readonly listeners = new Set<() => void>();

  private constructor(options: ConnectOptions) {
    this.factorMode = options.factors;
    this.passkeyCfg = options.passkey;
    this.ceremony = options.ceremony;
    this.deviceFactorAvailable = options.deviceFactorAvailable ?? (() => false);
    this.setTimer = options.setTimer;
    this.onDestroy = options.onDestroy;
    this.snapshotValue = {
      vault: { status: "uninitialized" },
      lockReason: undefined,
      verifying: false,
      appLock: false,
      verification: "unavailable",
      deviceFactorAvailable: this.deviceFactorAvailable(),
      factors: [],
      wallets: [],
      nostr: { keys: [] },
      importedKeys: [],
      backup: null,
      blindSigning: false,
    };
    this.channel = new Channel(
      options.spawn,
      {
        onStatus: (status) => {
          this.onStatus(status);
        },
        onLocked: (reason) => {
          this.lockReason = reason;
          this.markLocked();
        },
        onCrashed: () => {
          this.lockReason = "crashed";
          this.markLocked();
        },
      },
      options.setTimer,
      options.commandSignal,
    );
    // The wallet owns the subscription it creates: destroy() unsubscribes — no second owner.
    this.unsubscribePresence = options.presence?.(() => {
      this.onPresence();
    });
    registerInternals(this, {
      call: async (method, params) => this.channel.call(method, params),
      secretCall: async (method, build) => this.secretCall(method, build),
      ready: async () => this.channel.ready,
      postCancel: () => this.channel.postCancel(),
      snapshot: () => this.snapshotValue,
      verifyEvent: options.verifyEvent,
      withVerifying: async (fn) => this.withVerifying(fn),
      resolveVerifyFactor: async (factor, wire) =>
        resolveVerifyFactor(this.factorSource, factor, wire),
    });
  }

  static async connect(options: ConnectOptions): Promise<KernelWallet> {
    const wallet = new KernelWallet(options);
    await wallet.channel.start();
    return wallet;
  }

  /**
   * One request whose params carry secret bytes: `build` places them on a fresh wire, a build
   * failure wipes it, and the channel either transfers it or wipes it from there.
   */
  private async secretCall<M extends SecretMethod>(
    method: M,
    build: (wire: SecretWire) => ParamsOf<M> | Promise<ParamsOf<M>>,
  ): Promise<ResultOf<M>> {
    const signal = this.channel.commandSignal?.(method);
    const wire = new SecretWire();
    let params: ParamsOf<M>;
    try {
      params = await build(wire);
    } catch (error) {
      wire.wipe();
      throw error;
    }
    return this.channel.callWithSecrets(method, params, wire, signal);
  }

  /** The host-ceremony arm of a create/restoreWithPasskey request, with `result` on the wire. */
  private hostPasskeyParams(
    wire: SecretWire,
    result: PrfResult,
    factor: Factor | undefined,
  ): {
    readonly ceremony: "host";
    readonly credentialId: Uint8Array;
    readonly prfWallet: Uint8Array;
    readonly synced: boolean;
    readonly factor?: Factor;
  } {
    return {
      ceremony: "host",
      credentialId: wire.bytes(result.credentialId),
      prfWallet: wire.bytes(result.first, true),
      synced: result.synced,
      ...(factor === undefined ? {} : { factor }),
    };
  }

  /**
   * Presence refresh, throttled to one touch per interval: once a touch fires, signals are ignored
   * until the cooldown elapses — no clock reads, just the injected timer. Touches only go out while
   * a session is held; failures are silent (a lock or respawn needs no handling).
   */
  private onPresence(): void {
    if (this.presenceCooling || this.destroyed || this.channel.session === undefined) {
      return;
    }
    this.presenceCooling = true;
    this.cancelCooldown = this.setTimer(PRESENCE_TOUCH_INTERVAL_MS, () => {
      this.presenceCooling = false;
      this.cancelCooldown = undefined;
    });
    void this.touchSession();
  }

  private async touchSession(): Promise<void> {
    try {
      await this.channel.call("session.touch", null);
    } catch {
      // A racing lock or respawn needs no handling.
    }
  }

  /**
   * The worker is dead or replaced — no status will arrive from it, yet an unlocked vault is locked
   * now. Reflect that in the snapshot without waiting for the respawned kernel; other states
   * (uninitialized, corrupted, …) are the kernel's truth and stay untouched.
   */
  private markLocked(): void {
    if (this.status !== undefined && this.status.vault.status === "unlocked") {
      this.status = { ...this.status, vault: { status: "locked" } };
    }
    this.emit();
  }

  private onStatus(status: StatusPayload): void {
    if (this.lockReason === undefined && status.vault.status === "locked") {
      this.lockReason = "cold-start"; // locked at first sight, not by an action of ours
    }
    this.status = status;
    this.emit();
  }

  /**
   * Rebuilds the immutable snapshot and notifies subscribers — only when the content actually
   * changed (identical status events produce no new reference and no notification).
   */
  private emit(): void {
    const { status } = this;
    const next: WalletSnapshot = {
      vault: status === undefined ? { status: "uninitialized" } : status.vault,
      lockReason: this.lockReason,
      verifying: this.verifying > 0,
      appLock: status === undefined ? false : status.appLock,
      verification: status === undefined ? "unavailable" : status.verification,
      deviceFactorAvailable: this.deviceFactorAvailable(),
      factors: status === undefined ? [] : status.factors,
      wallets: status === undefined ? [] : status.wallets,
      nostr: { keys: status === undefined ? [] : status.nostr.keys },
      importedKeys: status === undefined ? [] : status.importedKeys,
      backup: status === undefined ? null : status.backup,
      blindSigning: status === undefined ? false : status.blindSigning,
    };
    const current = this.snapshotValue;
    if (
      deepEqual(current.vault, next.vault) &&
      current.lockReason === next.lockReason &&
      current.verifying === next.verifying &&
      current.appLock === next.appLock &&
      current.verification === next.verification &&
      current.deviceFactorAvailable === next.deviceFactorAvailable &&
      deepEqual(current.factors, next.factors) &&
      deepEqual(current.wallets, next.wallets) &&
      deepEqual(current.nostr, next.nostr) &&
      deepEqual(current.importedKeys, next.importedKeys) &&
      deepEqual(current.backup, next.backup) &&
      current.blindSigning === next.blindSigning
    ) {
      return;
    }
    this.snapshotValue = next;
    for (const listener of this.listeners) {
      listener();
    }
  }

  // Arrow properties: safe unbound, e.g. useSyncExternalStore(wallet.subscribe, wallet.getSnapshot).
  readonly getSnapshot = (): WalletSnapshot => this.snapshotValue;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private get factorSource(): FactorSource {
    return {
      mode: this.factorMode,
      passkey: this.passkeyCfg,
      ceremony: this.ceremony,
      factors: () => this.snapshotValue.factors,
      appLock: () => this.snapshotValue.appLock,
    };
  }

  /** True while a ceremony or a factor-bearing request is in flight; drives `verifying`. */
  private async withVerifying<T>(fn: () => Promise<T>): Promise<T> {
    this.verifying++;
    this.emit();
    try {
      return await fn();
    } finally {
      this.verifying--;
      this.emit();
    }
  }

  private initialized(): boolean {
    return this.snapshotValue.vault.status !== "uninitialized";
  }

  /**
   * Locally decidable rejections for a software host's create/restore factor. Runs before the
   * WebAuthn ceremony so a doomed call never prompts — and again inside the request build, because
   * the vault may have initialized while the ceremony was pending.
   */
  private checkSoftwareFactor(factor: InitialFactor | undefined): void {
    if (factor === undefined) {
      return;
    }
    if (this.initialized()) {
      throw new WalletError("invalid-input", "the vault is already initialized");
    }
    if (factor.kind !== "passkey" && factor.kind !== "password") {
      // An untyped caller can still hand a keystore factor to a software host.
      throw noHardware();
    }
    if (factor.kind === "passkey") {
      passkeyName(factor.name);
    }
  }

  /** The factor gate on create/import commands; keeps useless ceremonies from firing. */
  private async createFactorParam(
    factor: InitialFactor | undefined,
    wire: SecretWire,
  ): Promise<Factor | undefined> {
    if (this.initialized()) {
      if (factor !== undefined) {
        throw new WalletError("invalid-input", "the vault is already initialized");
      }
      return undefined;
    }
    if (factor === undefined && this.factorMode !== "hardware") {
      throw new WalletError("invalid-input", "an initial factor is required");
    }
    return resolveInitialFactor(this.factorSource, factor, wire);
  }

  private sessionOf(result: { readonly session: string }): void {
    this.channel.session = result.session;
    this.channel.flushStatus();
  }

  readonly vault: VaultApi = {
    unlock: async (factor?: UnlockFactor): Promise<void> => {
      const resolved = factor ?? defaultUnlockFactor(this.factorSource);
      const run = async (): Promise<void> => {
        const result = await this.secretCall("vault.unlock", async (wire) => ({
          factor: await resolveFactor(this.factorSource, resolved, wire),
        }));
        this.sessionOf(result);
      };
      // A device unlock shows no UI — the snapshot never marks it verifying.
      await (resolved.kind === "device" ? run() : this.withVerifying(run));
    },
    // Host-side lock: immediate, no kernel round trip — fails pending calls, clears the session
    // and respawns the port. Idempotent: re-locking is a no-op.
    // oxlint-disable-next-line typescript/require-await -- the interface's Promise is resolved synchronously
    lock: async (): Promise<void> => {
      this.channel.lockNow();
      this.markLocked();
    },
    addFactor: async (factor: InitialFactor, verify: VerifyFactor): Promise<FactorInfo> =>
      this.withVerifying(async () =>
        this.secretCall("vault.addFactor", async (wire) => ({
          verify: await resolveVerifyFactor(this.factorSource, verify, wire),
          factor: await resolveInitialFactor(this.factorSource, factor, wire),
        })),
      ),
    removeFactor: async (id: string, verify: VerifyFactor): Promise<void> =>
      this.withVerifying(async () => {
        await this.secretCall("vault.removeFactor", async (wire) => ({
          verify: await resolveVerifyFactor(this.factorSource, verify, wire),
          id,
        }));
      }),
    enrolVerification: async (): Promise<void> =>
      this.withVerifying(async () => {
        await this.channel.call("vault.enrolVerification", null);
      }),
    setAppLock: async (enabled: boolean, verify: VerifyFactor): Promise<void> =>
      this.withVerifying(async () => {
        await this.secretCall("vault.setAppLock", async (wire) => ({
          enabled,
          verify: await resolveVerifyFactor(this.factorSource, verify, wire),
        }));
      }),
    setBlindSigning: async (enabled: boolean, verify: VerifyFactor): Promise<void> =>
      this.withVerifying(async () => {
        await this.secretCall("vault.setBlindSigning", async (wire) => ({
          enabled,
          verify: await resolveVerifyFactor(this.factorSource, verify, wire),
        }));
      }),
    reset: async (): Promise<void> => {
      await this.channel.call("vault.reset", null);
    },
  };

  readonly keys: KeysApi = {
    import: async (
      family: "evm" | "solana" | "bitcoin" | "tron",
      secret: string | Uint8Array,
    ): Promise<KeyInfo> =>
      this.withVerifying(async () => {
        const decoded = decodeKeySecret(family, secret);
        try {
          return await this.secretCall("keys.import", (wire) => ({
            family,
            secret: wire.bytes(decoded),
          }));
        } finally {
          if (decoded !== secret) {
            decoded.fill(0);
          }
        }
      }),
    list: async (): Promise<ReadonlyArray<KeyInfo>> => this.channel.call("keys.list", null),
    remove: async (keyId: string, verify: VerifyFactor): Promise<void> =>
      this.withVerifying(async () => {
        await this.secretCall("keys.remove", async (wire) => ({
          verify: await resolveVerifyFactor(this.factorSource, verify, wire),
          keyId,
        }));
      }),
    export: async (keyId: string, verify: VerifyFactor): Promise<Uint8Array> =>
      this.withVerifying(async () =>
        this.secretCall("keys.export", async (wire) => ({
          verify: await resolveVerifyFactor(this.factorSource, verify, wire),
          keyId,
        })),
      ),
  };

  readonly wallets: WalletsApi = {
    createWithPasskey: async (options: {
      readonly name: string;
      readonly factor?: InitialFactor;
    }): Promise<VaultWalletInfo> =>
      this.withVerifying(async () => {
        const name = passkeyName(options.name);
        if (this.factorMode === "hardware") {
          // The kernel runs the platform ceremony: nothing secret crosses the channel.
          const created = await this.secretCall("wallet.createWithPasskey", async (wire) => {
            const factor = await this.createFactorParam(options.factor, wire);
            return {
              ceremony: "kernel" as const,
              rpId: this.passkeyCfg.rpId,
              rpName: this.passkeyCfg.rpName,
              name,
              walletSalt: this.passkeyCfg.walletSalt,
              ...(factor === undefined ? {} : { factor }),
            };
          });
          this.sessionOf(created);
          return created.wallet;
        }
        this.checkSoftwareFactor(options.factor);
        const ceremony = requireCeremony(this.factorSource);
        const created = await this.secretCall("wallet.createWithPasskey", async (wire) => {
          const result = await ceremony.create({
            purpose: "wallet",
            name,
            salts: {
              first: walletSaltBytes(this.factorSource),
              second: vaultSaltBytes(this.factorSource),
            },
          });
          try {
            this.checkSoftwareFactor(options.factor);
            const factor = this.initialized()
              ? undefined
              : await resolveInitialFactor(this.factorSource, options.factor, wire, result);
            return this.hostPasskeyParams(wire, result, factor);
          } finally {
            result.first.fill(0);
            result.second?.fill(0);
          }
        });
        this.sessionOf(created);
        return created.wallet;
      }),
    restoreWithPasskey: async (options?: {
      readonly factor?: InitialFactor;
    }): Promise<VaultWalletInfo> =>
      this.withVerifying(async () => {
        if (this.factorMode === "hardware") {
          const created = await this.secretCall("wallet.restoreWithPasskey", async (wire) => {
            const factor = await this.createFactorParam(options?.factor, wire);
            return {
              ceremony: "kernel" as const,
              rpId: this.passkeyCfg.rpId,
              walletSalt: this.passkeyCfg.walletSalt,
              ...(factor === undefined ? {} : { factor }),
            };
          });
          this.sessionOf(created);
          return created.wallet;
        }
        this.checkSoftwareFactor(options?.factor);
        const ceremony = requireCeremony(this.factorSource);
        const created = await this.secretCall("wallet.restoreWithPasskey", async (wire) => {
          const result = await ceremony.assert({
            salts: {
              first: walletSaltBytes(this.factorSource),
              second: vaultSaltBytes(this.factorSource),
            },
          });
          try {
            // The asserted credential must be a wallet-purpose passkey: a vault-purpose
            // credential would silently derive a different wallet. Rejected assertions
            // never reach the kernel.
            if (result.userHandle?.[0] !== PASSKEY_PURPOSE_WALLET) {
              throw new WalletError("wrong-passkey", "the passkey is not a wallet credential");
            }
            this.checkSoftwareFactor(options?.factor);
            const factor = this.initialized()
              ? undefined
              : await resolveInitialFactor(this.factorSource, options?.factor, wire, result);
            return this.hostPasskeyParams(wire, result, factor);
          } finally {
            result.first.fill(0);
            result.second?.fill(0);
          }
        });
        this.sessionOf(created);
        return created.wallet;
      }),
    createMnemonic: async (options: {
      readonly words: 12 | 24;
      readonly factor?: InitialFactor;
    }): Promise<MnemonicDraft> => {
      const created = await this.secretCall("wallet.createMnemonic", async (wire) => {
        const factor = await this.createFactorParam(options.factor, wire);
        return { words: options.words, ...(factor === undefined ? {} : { factor }) };
      });
      const draftId = created.draft;
      return {
        words: new SingleUseSecret(created.words),
        quiz: created.quiz,
        confirm: async (
          answers: ReadonlyArray<string>,
          confirmOptions?: { readonly passphrase?: string },
        ): Promise<VaultWalletInfo> => {
          const confirmed = await this.secretCall("wallet.confirmMnemonic", (wire) => ({
            draft: draftId,
            answers: answers.map((word) => wire.text(word)),
            ...wire.passphrase(confirmOptions?.passphrase),
          }));
          this.sessionOf(confirmed);
          return confirmed.wallet;
        },
        discard: async (): Promise<void> => {
          await this.channel.call("wallet.discardDraft", { draft: draftId });
        },
      };
    },
    importMnemonic: async (options: {
      readonly mnemonic: string;
      readonly passphrase?: string;
      readonly factor?: InitialFactor;
    }): Promise<VaultWalletInfo> => {
      const created = await this.secretCall("wallet.importMnemonic", async (wire) => {
        const factor = await this.createFactorParam(options.factor, wire);
        return {
          mnemonic: wire.text(options.mnemonic),
          ...wire.passphrase(options.passphrase),
          ...(factor === undefined ? {} : { factor }),
        };
      });
      this.sessionOf(created);
      return created.wallet;
    },
    createSlip39: async (options: {
      readonly words: 20 | 33;
      readonly groupThreshold: number;
      readonly groups: ReadonlyArray<{ readonly threshold: number; readonly count: number }>;
      readonly factor?: InitialFactor;
    }): Promise<Slip39Draft> => {
      const created = await this.secretCall("wallet.createSlip39", async (wire) => {
        const factor = await this.createFactorParam(options.factor, wire);
        return {
          words: options.words,
          groupThreshold: options.groupThreshold,
          groups: options.groups.map((group) => ({ ...group })),
          ...(factor === undefined ? {} : { factor }),
        };
      });
      const draftId = created.draft;
      return {
        shares: created.shares.map((share) => ({
          group: share.group,
          member: share.member,
          words: new SingleUseSecret(share.words),
          quiz: share.quiz,
        })),
        confirm: async (
          answers: ReadonlyArray<ReadonlyArray<string>>,
          confirmOptions?: { readonly passphrase?: string },
        ): Promise<VaultWalletInfo> => {
          const confirmed = await this.secretCall("wallet.confirmSlip39", (wire) => ({
            draft: draftId,
            answers: answers.map((share) => share.map((word) => wire.text(word))),
            ...wire.passphrase(confirmOptions?.passphrase),
          }));
          this.sessionOf(confirmed);
          return confirmed.wallet;
        },
        discard: async (): Promise<void> => {
          await this.channel.call("wallet.discardDraft", { draft: draftId });
        },
      };
    },
    importSlip39: (): Slip39Import => {
      let draftId: string | undefined;
      return {
        add: async (share: string): Promise<Slip39ShareOutcome> => {
          const added = await this.secretCall("wallet.addSlip39Share", (wire) => ({
            ...(draftId === undefined ? {} : { draft: draftId }),
            share: wire.text(share),
          }));
          draftId = added.draft;
          return added.outcome;
        },
        finish: async (finishOptions?: {
          readonly passphrase?: string;
          readonly factor?: InitialFactor;
        }): Promise<VaultWalletInfo> => {
          if (draftId === undefined) {
            throw new WalletError("invalid-input", "insufficient shares");
          }
          const draft = draftId;
          const created = await this.secretCall("wallet.importSlip39", async (wire) => {
            const factor = await this.createFactorParam(finishOptions?.factor, wire);
            return {
              draft,
              ...wire.passphrase(finishOptions?.passphrase),
              ...(factor === undefined ? {} : { factor }),
            };
          });
          this.sessionOf(created);
          return created.wallet;
        },
        discard: async (): Promise<void> => {
          if (draftId !== undefined) {
            await this.channel.call("wallet.discardDraft", { draft: draftId });
          }
        },
      };
    },
    exportMnemonic: async (walletId: string, verify: VerifyFactor): Promise<ExportedMnemonic> =>
      this.withVerifying(async () => {
        const exported = await this.secretCall("wallet.exportMnemonic", async (wire) => ({
          verify: await resolveVerifyFactor(this.factorSource, verify, wire),
          walletId,
        }));
        return {
          mnemonic: new SingleUseSecret(exported.mnemonic),
          ...(exported.passphrase === undefined
            ? {}
            : { passphrase: new SingleUseSecret(exported.passphrase) }),
        };
      }),
    delete: async (walletId: string, verify: VerifyFactor): Promise<void> =>
      this.withVerifying(async () => {
        await this.secretCall("wallet.delete", async (wire) => ({
          verify: await resolveVerifyFactor(this.factorSource, verify, wire),
          walletId,
        }));
      }),
  };

  readonly dataKeys: DataKeyApi = {
    get: async (purpose: string): Promise<Uint8Array> =>
      this.channel.call("dataKeys.get", { purpose }),
  };

  readonly backup: BackupApi = {
    enable: async (options: {
      readonly verify: VerifyFactor;
      readonly factors: ReadonlyArray<BackupFactorInput>;
    }): Promise<void> =>
      this.withVerifying(async () => {
        await this.secretCall("backup.enable", async (wire) => {
          const verify = await resolveVerifyFactor(this.factorSource, options.verify, wire);
          // One ceremony at a time: a browser runs one WebAuthn request at once, and a failed
          // factor must not leave another ceremony still writing secrets to the wire.
          const factors: Array<Awaited<ReturnType<typeof resolveBackupFactor>>> = [];
          for (const factor of options.factors) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- ceremonies run one after another
            factors.push(await resolveBackupFactor(this.factorSource, factor, wire));
          }
          return { verify, factors };
        });
      }),
    update: async (): Promise<string> => {
      const result = await this.channel.call("backup.update", null);
      return result.envelope;
    },
    disable: async (verify: VerifyFactor): Promise<void> =>
      this.withVerifying(async () => {
        await this.secretCall("backup.disable", async (wire) => ({
          verify: await resolveVerifyFactor(this.factorSource, verify, wire),
        }));
      }),
    restore: async (options: {
      readonly envelope: string;
      readonly backupFactor: BackupFactorInput;
      readonly passphrases?: ReadonlyArray<{
        readonly walletId: string;
        readonly passphrase: string;
      }>;
      readonly factor?: InitialFactor;
    }): Promise<{
      readonly wallets: ReadonlyArray<VaultWalletInfo>;
      readonly passphraseRequired: ReadonlyArray<string>;
    }> =>
      this.withVerifying(async () => {
        const result = await this.secretCall("backup.restore", async (wire) => {
          const backupFactor = await resolveBackupUnlockFactor(
            this.factorSource,
            options.backupFactor,
            wire,
            options.backupFactor.kind === "passkey"
              ? backupPasskeyCredentialIds(options.envelope)
              : undefined,
          );
          const factor = await this.createFactorParam(options.factor, wire);
          const passphrases = options.passphrases?.map(({ walletId, passphrase }) => ({
            walletId,
            passphrase: wire.text(passphrase),
          }));
          return {
            envelope: options.envelope,
            backupFactor,
            ...(passphrases === undefined ? {} : { passphrases }),
            ...(factor === undefined ? {} : { factor }),
          };
        });
        this.sessionOf(result);
        return { wallets: result.wallets, passphraseRequired: result.passphraseRequired };
      }),
  };

  // oxlint-disable-next-line typescript/require-await -- the interface's Promise is resolved synchronously
  async destroy(): Promise<void> {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.unsubscribePresence?.();
    this.cancelCooldown?.();
    this.onDestroy?.();
    this.channel.destroy();
  }
}

/**
 * `keys.import`'s `secret` in bytes: a string is the family's canonical text encoding — `0x` hex
 * for EVM, base58 for Solana, bare hex for TRON — while a Uint8Array passes straight through to the
 * kernel's checks.
 */
function decodeKeySecret(
  family: "evm" | "solana" | "bitcoin" | "tron",
  secret: string | Uint8Array,
): Uint8Array {
  if (secret instanceof Uint8Array) {
    return secret;
  }
  if (family === "evm") {
    if (!/^0x[0-9a-fA-F]{64}$/.test(secret)) {
      throw new WalletError("invalid-input", "an EVM private key is 0x-prefixed 64-hex");
    }
    return hex.decode(secret.slice(2));
  }
  if (family === "solana") {
    try {
      return base58.decode(secret);
    } catch {
      throw new WalletError("invalid-input", "a Solana private key is base58");
    }
  }
  if (family === "tron") {
    if (!/^[0-9a-fA-F]{64}$/.test(secret)) {
      throw new WalletError("invalid-input", "a TRON private key is 64-hex without 0x");
    }
    return hex.decode(secret);
  }
  throw new WalletError("invalid-input", `keys are not supported on ${family}`);
}

/**
 * Validates the passkey configuration: the RP identity and both PRF salts are permanent
 * identifiers, so an empty or colliding value is rejected here rather than producing unrecoverable
 * credentials later.
 */
function checkPasskeyConfig(passkey: PasskeyConfig): void {
  const { rpId, rpName, walletSalt, vaultSalt, backupSalt } = passkey;
  if (
    rpId.length === 0 ||
    rpName.length === 0 ||
    walletSalt.length === 0 ||
    vaultSalt.length === 0 ||
    backupSalt.length === 0 ||
    walletSalt === vaultSalt ||
    backupSalt === vaultSalt ||
    backupSalt === walletSalt
  ) {
    throw new WalletError(
      "invalid-input",
      "passkey config requires a non-empty rpId, rpName and two different salts",
    );
  }
}

/**
 * Connects a kernel spawned by the host package and returns the host-facing `Wallet`. The first
 * spawn must deliver a status event before this resolves.
 */
export async function connectKernel(options: ConnectOptions): Promise<Wallet> {
  checkPasskeyConfig(options.passkey);
  return KernelWallet.connect(options);
}
