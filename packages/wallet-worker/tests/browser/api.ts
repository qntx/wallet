/**
 * The typed surface of `globalThis.qntx`, installed by the test page (page/main.ts). Specs call it
 * through `page.evaluate`; declaring it globally keeps the Node-side typecheck honest.
 */
import type { Event, UnsignedEvent } from "@qntx/nostr";
import type { NostrKeyInfo, NostrKeyRef, WalletInfo, WalletSnapshot } from "@qntx/wallet";

export type AnchorCacheStorage = {
  readonly open: (name: string) => Promise<{
    readonly keys: () => Promise<ReadonlyArray<{ readonly url: string }>>;
    readonly match: (
      key: string,
    ) => Promise<{ readonly arrayBuffer: () => Promise<ArrayBuffer> } | undefined>;
  }>;
};

export type EvalResult<T = unknown> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly code: string;
    };

export type QntxApi = {
  readonly stats: { spawned: number; terminated: number };
  readonly create: () => Promise<EvalResult<WalletSnapshot>>;
  readonly snapshot: () => WalletSnapshot;
  readonly createPasskey: () => Promise<EvalResult<WalletInfo>>;
  readonly createMnemonic: (
    password: string,
  ) => Promise<
    EvalResult<{ readonly words: ReadonlyArray<string>; readonly quiz: ReadonlyArray<number> }>
  >;
  readonly importMnemonic: (mnemonic: string, password: string) => Promise<EvalResult<WalletInfo>>;
  readonly sparkIdentity: (
    walletId: string,
    groupIndex: number,
    network: string,
  ) => Promise<EvalResult<{ readonly identity: string }>>;
  readonly confirm: (answers: ReadonlyArray<string>) => Promise<EvalResult<WalletInfo>>;
  readonly lock: () => Promise<EvalResult>;
  readonly reset: () => Promise<EvalResult>;
  readonly unlockPassword: (password: string) => Promise<EvalResult>;
  readonly unlockPasskey: () => Promise<EvalResult>;
  readonly deriveKey: (walletId: string, index: number) => Promise<EvalResult<NostrKeyInfo>>;
  readonly sign: (ref: NostrKeyRef, event: UnsignedEvent) => Promise<EvalResult<Event>>;
  readonly backupEnable: () => Promise<EvalResult>;
  readonly backupUpdate: () => Promise<EvalResult<string>>;
  readonly backupRestore: (envelope: string) => Promise<
    EvalResult<{
      readonly wallets: ReadonlyArray<WalletInfo>;
      readonly passphraseRequired: ReadonlyArray<string>;
    }>
  >;
  readonly tamperBackup: () => Promise<{ readonly flipped: boolean }>;
  readonly tamperSealed: () => Promise<{ readonly written: boolean }>;
  readonly openNewerDb: () => Promise<{
    readonly upgraded: boolean;
    readonly blocked: boolean;
    readonly success: boolean;
  }>;
  readonly seedVaultFormat: (format: number) => Promise<{ readonly seeded: boolean }>;
  readonly vaultMetaFormat: () => Promise<number | undefined>;
};

declare global {
  var qntx: QntxApi;
  var caches: AnchorCacheStorage;
}
