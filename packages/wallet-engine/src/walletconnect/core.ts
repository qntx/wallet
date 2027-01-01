import {
  Core,
  EVENTS_STORAGE_CONTEXT,
  RELAYER_EVENTS,
  RELAYER_PROVIDER_EVENTS,
  Relayer,
} from "@walletconnect/core";
import type { ICore } from "@walletconnect/types";

import type { EngineLogger } from "../events.ts";
import { WalletConnectError } from "./errors.ts";

export type WalletConnectStorage = {
  readonly getKeys: () => Promise<string[]>;
  readonly getEntries: () => Promise<Array<[string, unknown]>>;
  readonly getItem: (key: string) => Promise<unknown>;
  readonly setItem: (key: string, value: unknown) => Promise<void>;
  readonly removeItem: (key: string) => Promise<void>;
};

type OwnerOptions = {
  readonly projectId: string;
  readonly storage: WalletConnectStorage;
  readonly relayUrl?: string;
  readonly logger: EngineLogger;
};

const unavailable = () => new WalletConnectError("unavailable", "WalletConnect ownership lost");
let admission: "free" | "busy" | "unavailable" = "free";

const bounded = async <T>(work: Promise<T>): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(unavailable()), 30_000);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
};

// Core 2.26 caches instances globally. Reserve a private slot, not the default shared with
// other SDK consumers. The host store still uses its original (prefix-free) durable keys.
const PREFIX = "qntx-wallet";
const slot = `_walletConnectCore_${PREFIX}`;
const durable = (key: string) => key.replace(`:${PREFIX}//`, "//");

class Storage {
  private tail: Promise<unknown> = Promise.resolve();
  private host: WalletConnectStorage | undefined;
  private readonly fail: () => void;
  private failed = false;

  constructor(host: WalletConnectStorage, fail: () => void) {
    this.host = host;
    this.fail = fail;
  }

  private async enqueue<T>(work: (host: WalletConnectStorage) => Promise<T>, empty: T): Promise<T> {
    const { host } = this;
    if (!host) {
      return empty;
    }
    const result = (async () => {
      await this.tail;
      if (this.failed) {
        return empty;
      }
      try {
        return await work(host);
      } catch {
        // Some SDK restores swallow read failures. Do not let a false miss overwrite the store.
        this.failed = true;
        this.fail();
        return empty;
      }
    })();
    this.tail = result;
    return result;
  }

  async getKeys(): Promise<string[]> {
    return this.enqueue(async (host) => host.getKeys(), []);
  }

  getEntries<T>(): Promise<Array<[string, T]>>;
  async getEntries(): Promise<Array<[string, unknown]>> {
    return this.enqueue(async (host) => host.getEntries(), []);
  }

  getItem<T>(key: string): Promise<T | undefined>;
  async getItem(key: string): Promise<unknown> {
    return this.enqueue(async (host) => host.getItem(durable(key)), undefined);
  }

  async setItem(key: string, value: unknown): Promise<void> {
    if (!this.host || key.endsWith(`//${EVENTS_STORAGE_CONTEXT}`)) {
      return;
    }
    // Snapshot now: SDK records are mutated in place while earlier writes drain.
    const snapshot = JSON.stringify(value);
    await this.enqueue(async (host) => host.setItem(durable(key), JSON.parse(snapshot)), undefined);
  }

  async removeItem(key: string): Promise<void> {
    await this.enqueue(async (host) => host.removeItem(durable(key)), undefined);
  }

  async close(): Promise<void> {
    this.host = undefined;
    await this.tail;
  }
}

// The SDK keeps an online observer even after transportClose. Its callbacks, as well as
// heartbeats and pairing retries, must cross the same lifetime boundary as host operations.
class OwnedRelay extends Relayer {
  private readonly owner: Owner;

  constructor(core: ICore, owner: Owner) {
    super({
      core,
      logger: core.logger,
      ...(core.projectId === undefined ? {} : { projectId: core.projectId }),
      ...(core.relayUrl === undefined ? {} : { relayUrl: core.relayUrl }),
    });
    this.owner = owner;
    const { request } = this;
    this.request = async (args) => owner.run(async (): Promise<unknown> => request(args));
  }

  override async transportOpen(url?: string): Promise<void> {
    await this.owner.run(async () => super.transportOpen(url));
  }

  override async restartTransport(url?: string): Promise<void> {
    await this.owner.run(async () => super.restartTransport(url));
  }

  override async subscribe(...args: Parameters<Relayer["subscribe"]>): Promise<string> {
    return this.owner.run(async () => super.subscribe(...args));
  }

  override async publish(...args: Parameters<Relayer["publish"]>): Promise<void> {
    // Pairing can publish without awaiting its promise, even after transportClose.
    if (this.owner.active) {
      await this.owner.run(async () => super.publish(...args));
    }
  }
}

/** An acquisition owns all ingress, relay work and storage until shutdown has completed. */
export class Owner {
  readonly core: ICore;
  private readonly storage: Storage;
  private readonly pending = new Set<Promise<unknown>>();
  private closed?: Promise<void>;
  private stop: (() => void) | undefined;

  private constructor(options: OwnerOptions) {
    const { logger } = options;
    this.storage = new Storage(options.storage, () => {
      admission = "unavailable";
      void (async () => {
        try {
          await this.dispose();
        } catch {
          logger.warn("walletconnect storage unavailable");
        }
      })();
    });
    if (Object.hasOwn(globalThis, slot)) {
      throw unavailable();
    }
    const core = new Core({
      projectId: options.projectId,
      ...(options.relayUrl === undefined ? {} : { relayUrl: options.relayUrl }),
      customStoragePrefix: PREFIX,
      telemetryEnabled: false,
      logger: "silent",
      storage: this.storage,
    });
    if (Reflect.get(globalThis, slot) === core) {
      Reflect.deleteProperty(globalThis, slot);
      Reflect.deleteProperty(globalThis, `${slot}_count`);
    }
    if (core.storage !== this.storage) {
      throw unavailable();
    }
    // The SDK's relayer holds the same instance typed as ICore (Core's optional fields differ).
    this.core = core.relayer.core;
    core.relayer = new OwnedRelay(this.core, this);
  }

  get active(): boolean {
    return !this.closed;
  }

  static async acquire<T>(options: OwnerOptions, init: (owner: Owner) => Promise<T>): Promise<T> {
    if (admission === "busy") {
      throw new WalletConnectError("busy", "await WalletConnect disposal first");
    }
    if (admission !== "free") {
      throw unavailable();
    }
    admission = "busy";
    let owner: Owner | undefined;
    try {
      const active = new Owner(options);
      owner = active;
      const result = await bounded(active.run(async () => init(active)));
      active.check();
      return result;
    } catch {
      admission = "unavailable";
      await owner?.dispose();
      throw unavailable();
    }
  }

  attach(stop: () => void): void {
    this.check();
    this.stop = stop;
  }

  check(): void {
    if (this.closed) {
      throw new WalletConnectError("disposed", "WalletConnect was disposed");
    }
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    this.check();
    const task = work();
    this.pending.add(task);
    try {
      return await task;
    } finally {
      this.pending.delete(task);
    }
  }

  // oxlint-disable-next-line typescript/promise-function-async -- install the shared drain before invalidating requests
  dispose(): Promise<void> {
    if (!this.closed) {
      this.closed = this.finish();
      this.core.heartbeat.stop();
      this.core.relayer.events.removeAllListeners(RELAYER_EVENTS.message);
      this.core.relayer.provider.events?.removeAllListeners(RELAYER_PROVIDER_EVENTS.payload);
      this.stop?.();
      this.stop = undefined;
    }
    return this.closed;
  }

  private async finish(): Promise<void> {
    const { relayer } = this.core;
    const storage = this.storage.close();
    await Promise.resolve();
    try {
      try {
        await bounded(Promise.all([storage, Promise.allSettled(this.pending)]));
      } finally {
        await bounded(relayer.transportClose());
        this.core.heartbeat.stop();
        relayer.events.removeAllListeners();
        this.core.crypto.keychain.keychain.clear();
      }
      if (
        admission === "unavailable" ||
        relayer.connected ||
        relayer.connecting ||
        relayer.provider.connection?.connecting ||
        relayer.provider.connection?.connected
      ) {
        throw unavailable();
      }
      admission = "free";
    } catch {
      admission = "unavailable";
      throw unavailable();
    }
  }
}
