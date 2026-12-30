import {
  CORE_CONTEXT,
  Crypto,
  EchoClient,
  EVENTS_STORAGE_CONTEXT,
  EventClient,
  Expirer,
  JsonRpcHistory,
  Pairing,
  RELAYER_DEFAULT_RELAY_URL,
  RELAYER_EVENTS,
  RELAYER_PROVIDER_EVENTS,
  Relayer,
  TRANSPORT_TYPES,
  Verify,
  WALLETCONNECT_LINK_MODE_APPS,
} from "@walletconnect/core";
import { HeartBeat } from "@walletconnect/heartbeat";
import { generateChildLogger, generatePlatformLogger } from "@walletconnect/logger";
import { ICore } from "@walletconnect/types";

import type { EngineLogger } from "../events.ts";
import { unavailable, WalletConnectError } from "./errors.ts";

/** Sealed JSON values for one wallet. Missing keys return `undefined`; failed reads reject. */
export type WalletConnectStorage = {
  readonly getKeys: () => Promise<string[]>;
  readonly getEntries: () => Promise<Array<[string, unknown]>>;
  readonly getItem: (key: string) => Promise<unknown>;
  readonly setItem: (key: string, value: unknown) => Promise<void>;
  readonly removeItem: (key: string) => Promise<void>;
};

type CoreOptions = {
  readonly projectId: string;
  readonly relayUrl?: string;
  readonly storage: WalletConnectStorage;
  readonly logger: EngineLogger;
};

// A timeout reports uncertainty, never permission to acquire another owner.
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

/** One non-reusable admission fence, shared by public operations and nested relay calls. */
class Generation {
  private readonly pending = new Set<Promise<unknown>>();
  active = true;

  check(): void {
    if (!this.active) {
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

  async drain(): Promise<void> {
    const completion = Promise.allSettled(this.pending);
    this.pending.clear();
    await completion;
  }
}

/** The SDK mutates its records in place. Freeze their JSON representation before queueing. */
class Storage {
  private tail: Promise<unknown> = Promise.resolve();
  private readonly host: WalletConnectStorage;
  private readonly generation: Generation;
  private readonly fail: () => void;
  private failed = false;

  constructor(host: WalletConnectStorage, generation: Generation, fail: () => void) {
    this.host = host;
    this.generation = generation;
    this.fail = fail;
  }

  private async enqueue<T>(work: () => Promise<T>, empty: T): Promise<T> {
    if (!this.generation.active) {
      return empty;
    }
    const result = (async () => {
      await this.tail;
      if (this.failed) {
        return empty;
      }
      try {
        return await work();
      } catch {
        // Verify and history fire and forget, and several restore paths swallow errors. Report
        // failure to the owner instead; never let an apparent miss overwrite unreadable bytes.
        this.failed = true;
        this.fail();
        return empty;
      }
    })();
    this.tail = result;
    return result;
  }

  async getKeys(): Promise<string[]> {
    return this.enqueue(async () => this.host.getKeys(), []);
  }

  getEntries<T>(): Promise<Array<[string, T]>>;
  async getEntries(): Promise<Array<[string, unknown]>> {
    return this.enqueue(async () => this.host.getEntries(), []);
  }

  getItem<T>(key: string): Promise<T | undefined>;
  async getItem(key: string): Promise<unknown> {
    return this.enqueue(async () => this.host.getItem(key), undefined);
  }

  async setItem(key: string, value: unknown): Promise<void> {
    // The disabled EventClient still tries to erase its store before keys authenticate.
    if (!this.generation.active || key.endsWith(`//${EVENTS_STORAGE_CONTEXT}`)) {
      return;
    }
    try {
      const snapshot = JSON.stringify(value);
      await this.enqueue(async () => this.host.setItem(key, JSON.parse(snapshot)), undefined);
    } catch {
      this.fail();
    }
  }

  async removeItem(key: string): Promise<void> {
    await this.enqueue(async () => this.host.removeItem(key), undefined);
  }

  async drain(): Promise<void> {
    await this.tail;
  }
}

/**
 * The SDK's network observer has no unsubscribe. A late initial online check still registers a
 * pulse listener, so leave it a stopped heartbeat, not a throwing proxy or a live owner.
 */
class RelayPort implements ICore {
  private owner: WalletCore | undefined;
  readonly protocol = "wc";
  readonly version = 2;
  readonly heartbeat: ICore["heartbeat"];
  readonly name = CORE_CONTEXT;
  readonly context = CORE_CONTEXT;
  readonly customStoragePrefix = "";

  constructor(core: WalletCore) {
    this.owner = core;
    this.heartbeat = core.heartbeat;
  }

  detach(): void {
    this.owner = undefined;
  }

  private get core(): WalletCore {
    if (!this.owner) {
      throw unavailable();
    }
    return this.owner;
  }

  get projectId() {
    return this.core.projectId;
  }
  get relayUrl() {
    return this.core.relayUrl;
  }
  get logger() {
    return this.core.logger;
  }
  get crypto() {
    this.core.generation.check();
    // Relayer retries after 15 s without cancelling the old provider. Do not sign a new
    // transport token while the last provider can still open a socket.
    if (this.core.relayer.provider.connection?.connecting) {
      throw unavailable();
    }
    return this.core.crypto;
  }
  get storage() {
    return this.core.storage;
  }
  get relayer(): ICore["relayer"] {
    return this.core.relayer;
  }
  get history() {
    return this.core.history;
  }
  get expirer() {
    return this.core.expirer;
  }
  get pairing() {
    return this.core.pairing;
  }
  get verify() {
    return this.core.verify;
  }
  get echoClient() {
    return this.core.echoClient;
  }
  get eventClient() {
    return this.core.eventClient;
  }
  get linkModeSupportedApps() {
    return this.core.linkModeSupportedApps;
  }
  get events() {
    return this.core.events;
  }
  get on() {
    return this.core.on;
  }
  get off() {
    return this.core.off;
  }
  get once() {
    return this.core.once;
  }
  get removeListener() {
    return this.core.removeListener;
  }
  async start(): Promise<void> {
    await this.core.start();
  }
  addLinkModeSupportedApp(link: string): void {
    this.core.addLinkModeSupportedApp(link);
  }
  dispatchEnvelope(params: Parameters<ICore["dispatchEnvelope"]>[0]): void {
    this.core.dispatchEnvelope(params);
  }
}

class OwnedRelay extends Relayer {
  private readonly generation: Generation;
  private readonly port: RelayPort;
  private opened = 0;
  private closing = false;

  constructor(owner: WalletCore) {
    const { generation, logger, projectId, relayUrl } = owner;
    const port = new RelayPort(owner);
    super({ core: port, logger, projectId, relayUrl });
    this.port = port;
    this.generation = generation;
    const { request } = this;
    this.request = async (args) => generation.run(async (): Promise<unknown> => request(args));
    this.on(RELAYER_EVENTS.connect, () => {
      this.opened += 1;
      // Relayer itself synthesizes disconnect on timeout. Only the provider proves close.
      const { provider } = this;
      const stopDelivery = (): void => {
        // Even an acknowledgement can implicitly open a WebSocket on a late payload.
        provider.events.removeAllListeners(RELAYER_PROVIDER_EVENTS.payload);
      };
      if (!generation.active) {
        stopDelivery();
      }
      provider.once(RELAYER_PROVIDER_EVENTS.disconnect, () => {
        stopDelivery();
        this.opened -= 1;
      });
    });
  }

  override async confirmOnlineStateOrThrow(): Promise<void> {
    this.generation.check();
    await super.confirmOnlineStateOrThrow();
    this.generation.check();
  }

  override async transportOpen(url?: string): Promise<void> {
    return this.generation.run(async () => super.transportOpen(url));
  }

  override async restartTransport(url?: string): Promise<void> {
    return this.generation.run(async () => super.restartTransport(url));
  }

  override async transportDisconnect(): Promise<void> {
    if (this.closing) {
      return super.transportDisconnect();
    }
    if (!this.generation.active) {
      return;
    }
    return this.generation.run(async () => super.transportDisconnect());
  }

  override async subscribe(...args: Parameters<Relayer["subscribe"]>): Promise<string> {
    return this.generation.run(async () => super.subscribe(...args));
  }

  override async unsubscribe(...args: Parameters<Relayer["unsubscribe"]>): Promise<void> {
    return this.generation.run(async () => super.unsubscribe(...args));
  }

  override async publish(...args: Parameters<Relayer["publish"]>): Promise<void> {
    // Pairing also calls publish without awaiting the promise.
    if (this.generation.active) {
      await this.generation.run(async () => super.publish(...args));
    }
  }

  override async publishCustom(...args: Parameters<Relayer["publishCustom"]>): Promise<void> {
    return this.generation.run(async () => super.publishCustom(...args));
  }

  revoke(): void {
    this.events.removeAllListeners(RELAYER_EVENTS.message);
    this.provider.events?.removeAllListeners(RELAYER_PROVIDER_EVENTS.payload);
  }

  private async closeLate(): Promise<void> {
    try {
      await this.shutdown();
    } catch {
      admission = "unavailable";
    }
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    try {
      await this.transportClose();
      if (this.provider.connection?.connecting) {
        this.provider.once(RELAYER_PROVIDER_EVENTS.connect, () => {
          void this.closeLate();
        });
        throw unavailable();
      }
      if (
        this.opened !== 0 ||
        this.connected ||
        this.connecting ||
        this.provider.connection?.connected
      ) {
        throw unavailable();
      }
    } finally {
      this.closing = false;
      this.events.removeAllListeners();
      this.subscriber.events.removeAllListeners();
      this.publisher.events.removeAllListeners();
      this.port.detach();
    }
  }
}

/** A single acquisition, deliberately not the prefix-cached SDK Core. */
export class WalletCore extends ICore {
  readonly name = CORE_CONTEXT;
  readonly context = CORE_CONTEXT;
  readonly customStoragePrefix = "";
  readonly projectId: string;
  readonly relayUrl: string;
  readonly logger: ICore["logger"] = generateChildLogger(
    generatePlatformLogger({ opts: { level: "silent" } }).logger,
    this.name,
  );
  readonly heartbeat = new HeartBeat();
  readonly events = this.heartbeat.events;
  readonly on = this.heartbeat.on.bind(this.heartbeat);
  readonly once = this.heartbeat.once.bind(this.heartbeat);
  readonly off = this.heartbeat.off.bind(this.heartbeat);
  readonly removeListener = this.off;
  readonly crypto = new Crypto(this, this.logger);
  readonly history = new JsonRpcHistory(this, this.logger);
  readonly expirer = new Expirer(this, this.logger);
  readonly storage: Storage;
  readonly relayer: OwnedRelay;
  readonly pairing: Pairing;
  readonly verify: Verify;
  readonly echoClient: EchoClient;
  readonly eventClient: ICore["eventClient"];
  linkModeSupportedApps: string[] = [];
  readonly generation = new Generation();
  private started?: Promise<void>;
  private closed?: Promise<void>;
  private stopController?: () => Promise<void>;
  private controllerDrain: Promise<void> | undefined;

  private constructor({ projectId, relayUrl, storage, logger }: CoreOptions) {
    super({ telemetryEnabled: false });
    this.projectId = projectId;
    this.relayUrl = relayUrl ?? RELAYER_DEFAULT_RELAY_URL;
    this.storage = new Storage(storage, this.generation, () => {
      void this.failStorage(logger);
    });
    this.relayer = new OwnedRelay(this);
    this.pairing = new Pairing(this, this.logger);
    this.verify = new Verify(this, this.logger, this.storage);
    this.echoClient = new EchoClient(this.projectId, this.logger);
    // 2.26.1 sends INIT even with telemetry disabled. Delegate only the local trace API.
    const { context, createEvent, getEvent, deleteEvent } = new EventClient(
      this,
      this.logger,
      false,
    );
    this.eventClient = {
      context,
      createEvent,
      getEvent,
      deleteEvent,
      core: this,
      logger: this.logger,
      telemetryEnabled: false,
      init: this.start.bind(this),
    };
  }

  private async failStorage(logger: EngineLogger): Promise<void> {
    admission = "unavailable";
    try {
      await this.dispose();
    } catch {
      logger.warn("walletconnect storage unavailable");
    }
  }

  static async acquire<T>(
    options: CoreOptions,
    init: (core: WalletCore) => Promise<T>,
  ): Promise<T> {
    if (admission === "unavailable") {
      throw unavailable();
    }
    if (admission === "busy") {
      throw new WalletConnectError("busy", "await WalletConnect disposal first");
    }
    admission = "busy";
    let owner: WalletCore | undefined;
    try {
      const core = new WalletCore(options);
      owner = core;
      const client = await bounded(core.generation.run(async () => init(core)));
      core.generation.check();
      return client;
    } catch {
      admission = "unavailable";
      await owner?.dispose();
      throw unavailable();
    }
  }

  async operation<T>(work: () => Promise<T>): Promise<T> {
    try {
      const result = await this.generation.run(work);
      this.generation.check();
      return result;
    } catch (error) {
      if (admission === "unavailable") {
        throw unavailable();
      }
      this.generation.check();
      throw error instanceof WalletConnectError ? error : unavailable();
    }
  }

  attach(stop: () => Promise<void>): void {
    this.generation.check();
    this.stopController = stop;
  }

  // oxlint-disable-next-line typescript/promise-function-async -- concurrent starts share one promise
  start(): Promise<void> {
    this.started ??= this.initialize();
    return this.started;
  }

  private async initialize(): Promise<void> {
    for (const component of [
      this.crypto,
      this.history,
      this.expirer,
      this.relayer,
      this.heartbeat,
      this.pairing,
    ]) {
      this.generation.check();
      // oxlint-disable-next-line eslint/no-await-in-loop -- SDK components depend on their predecessors
      await component.init();
    }
    const links = await this.storage.getItem(WALLETCONNECT_LINK_MODE_APPS);
    if (links !== undefined) {
      if (!Array.isArray(links) || !links.every((link) => typeof link === "string")) {
        throw unavailable();
      }
      this.linkModeSupportedApps = links;
    }
  }

  addLinkModeSupportedApp(link: string): void {
    if (!this.linkModeSupportedApps.includes(link)) {
      this.linkModeSupportedApps.push(link);
      void this.storage.setItem(WALLETCONNECT_LINK_MODE_APPS, this.linkModeSupportedApps);
    }
  }

  dispatchEnvelope({
    topic,
    message,
    sessionExists,
  }: Parameters<ICore["dispatchEnvelope"]>[0]): void {
    if (!topic || !message) {
      return;
    }
    if (this.generation.active) {
      void this.generation.run(async () =>
        this.relayer.onLinkMessageEvent(
          { topic, message, publishedAt: Date.now(), transportType: TRANSPORT_TYPES.link_mode },
          { sessionExists },
        ),
      );
    }
  }

  // oxlint-disable-next-line typescript/promise-function-async -- preserve identity even on reentrant disposal
  dispose(): Promise<void> {
    if (!this.closed) {
      this.generation.active = false;
      this.closed = this.finish();
      this.heartbeat.stop();
      this.relayer.revoke();
      this.controllerDrain = this.stopController?.();
    }
    return this.closed;
  }

  private async finish(): Promise<void> {
    // Install the shared completion before invalidating requests can notify host listeners.
    await Promise.resolve();
    try {
      await this.drain();
      if (admission === "unavailable") {
        throw unavailable();
      }
      admission = "free";
    } catch {
      admission = "unavailable";
      throw unavailable();
    }
  }

  private async drain(): Promise<void> {
    try {
      await bounded(
        Promise.all([this.generation.drain(), this.controllerDrain, this.storage.drain()]),
      );
    } finally {
      for (const emitter of [
        this.events,
        this.pairing.events,
        this.history.events,
        this.expirer.events,
      ]) {
        emitter.removeAllListeners();
      }
      try {
        await bounded(this.relayer.shutdown());
      } finally {
        this.crypto.keychain.keychain.clear();
      }
    }
  }
}
