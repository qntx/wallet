import { equalBytes } from "@noble/ciphers/utils.js";

import {
  isCancelFrame,
  isProtocolValue,
  MAX_REQUEST_BYTES,
  METHODS,
  PROTOCOL_VERSION,
  requestBytes,
  UNATTRIBUTED_ID,
} from "@qntx/wallet/protocol";
import type {
  ErrorPayload,
  KernelEvent,
  MethodName,
  ParamsOf,
  ProtocolValue,
  Response,
  ResultOf,
} from "@qntx/wallet/protocol";
import type { LockReason } from "@qntx/wallet/types";

import type { CommitOptions, Consent, Handler, KernelContext } from "./commands/context.ts";
import { CORE_HANDLERS } from "./commands/index.ts";
import { createReceiveQuiz } from "./commands/receive-quiz.ts";
import { readMnemonic } from "./commands/secrets.ts";
import { KernelError, UnsupportedFormatError } from "./errors.ts";
import { createCardModule } from "./modules/card/index.ts";
import { createChainsModule } from "./modules/chains/index.ts";
import { createNostrModule } from "./modules/nostr/index.ts";
import { createSessionsModule } from "./modules/sessions/index.ts";
import { DRIVERS } from "./modules/signers/drivers.ts";
import { createSignersModule } from "./modules/signers/index.ts";
import { HARDWARE_WALLET_KIND } from "./modules/signers/record.ts";
import { createSparkModule } from "./modules/spark/index.ts";
import { serializeCeremonies } from "./platform.ts";
import type { CommandControl, KernelPlatform, Port, PrivateExport } from "./platform.ts";
import { assertExclusiveSecrets } from "./secret/ownership.ts";
import { wipe } from "./secret/secret.ts";
import type { Secret } from "./secret/secret.ts";
import { Session } from "./session/session.ts";
import { statusContents, statusPayload } from "./status.ts";
import { readAnchor, updateAnchor } from "./vault/anchor.ts";
import type { AnchorState } from "./vault/anchor.ts";
import { factorBindingOk } from "./vault/factors.ts";
import { parseEntropyHeader, parseSlip39Header } from "./vault/headers.ts";
import {
  assertManifest,
  changesStructure,
  isManifestRecord,
  withManifest,
} from "./vault/manifest.ts";
import { CARD_WALLET_KIND } from "./vault/store.ts";
import type { StoredRecord, StoreOp, VaultImage } from "./vault/store.ts";
import { openRecord, SLIP39_KIND, splitSlip39Secret, splitWalletSecret } from "./vault/vault.ts";
import type { OpenedRecord } from "./vault/vault.ts";

const EMPTY_IMAGE: VaultImage = { meta: undefined, records: [], factors: [] };

/** Buffers that may move to the host (exact-view Uint8Arrays only, depth-bounded). */
function collectTransferables(value: unknown, out: ArrayBuffer[], depth = 0): ArrayBuffer[] {
  if (depth > 8 || value === null || typeof value !== "object") {
    return out;
  }
  if (value instanceof Uint8Array) {
    if (
      value.buffer instanceof ArrayBuffer &&
      value.byteOffset === 0 &&
      value.byteLength === value.buffer.byteLength
    ) {
      out.push(value.buffer);
    }
    return out;
  }
  const items: ReadonlyArray<unknown> = Array.isArray(value) ? value : Object.values(value);
  for (const item of items) {
    collectTransferables(item, out, depth + 1);
  }
  return out;
}

/**
 * Opens a record at reconcile. An `entropy` record must also match its header's payload layout, so
 * an inconsistent wallet record latches the vault corrupted instead of failing at first use.
 */
function openChecked(dek: Secret, record: StoredRecord): Uint8Array {
  const plaintext = openRecord(dek, record);
  if (record.kind === "entropy") {
    try {
      const { entropy, passphrase } = splitWalletSecret(
        parseEntropyHeader(record.header),
        plaintext,
      );
      wipe(entropy);
      if (passphrase !== undefined) {
        wipe(passphrase);
      }
    } catch (error) {
      wipe(plaintext);
      throw error;
    }
  }
  if (record.kind === SLIP39_KIND) {
    try {
      const { ms, ems } = splitSlip39Secret(parseSlip39Header(record.header), plaintext);
      wipe(ms);
      wipe(ems);
    } catch (error) {
      wipe(plaintext);
      throw error;
    }
  }
  return plaintext;
}

type CommandAdmission = Consent & Pick<CommandControl, "methods">;
type Admission = {
  readonly commands?: CommandAdmission;
  readonly checkDesktop?: () => void;
};
const admit = (
  commands: CommandControl | undefined,
  checkDesktop: (() => void) | undefined,
): Admission | undefined => {
  if (commands === undefined && checkDesktop === undefined) {
    return undefined;
  }
  let commandAdmission: CommandAdmission | undefined;
  if (commands !== undefined) {
    const check = commands.capture();
    commandAdmission = {
      methods: commands.methods,
      locale: commands.locale,
      check,
      ask: async (prompt) => {
        check();
        await commands.request(prompt);
        check();
      },
    };
  }
  return {
    ...(commandAdmission === undefined ? {} : { commands: commandAdmission }),
    ...(checkDesktop === undefined ? {} : { checkDesktop }),
  };
};

function isMethodName(method: string): method is MethodName {
  return Object.hasOwn(METHODS, method);
}

/** Whether the commit needs the `expect-revision` guard prepended (see KernelContext.commit). */
function needsGuard(ops: ReadonlyArray<StoreOp>): boolean {
  return (
    ops[0]?.op !== "init" &&
    !ops.some((op) => op.op === "clear") &&
    !ops.some((op) => op.op === "expect-revision")
  );
}

function classifyLoadFailure(
  error: unknown,
): "corrupted" | "unavailable" | "unsupported-older" | "unsupported-newer" {
  if (error instanceof UnsupportedFormatError) {
    return `unsupported-${error.reason}`;
  }
  if (error instanceof KernelError && error.code === "integrity") {
    return "corrupted";
  }
  return "unavailable";
}

/** Returns the cancellation hook for hosts that can retire the transport mid-request. */
export function startKernel(
  host: KernelPlatform,
  port: Port,
  drivers: typeof DRIVERS = DRIVERS,
): () => void {
  // Fail closed if this bundle was compiled without -Xes6-block-scoping (the hermesc default is
  // off): loop-scoped let/const would share one binding across iterations and closures would
  // capture the last iteration's value.
  const captures: Array<() => number> = [];
  for (const each of [0, 1]) {
    captures.push(() => each);
  }
  if (captures[0]?.() !== 0) {
    throw new Error("kernel requires Hermes compiled with -Xes6-block-scoping");
  }
  // Every system-UI ceremony goes through one queue: the platform shows one prompt at a time.
  // The callback posts lazily — ceremonies only run inside requests, after `post` exists.
  const platform = serializeCeremonies(host, (active) => {
    post({ v: PROTOCOL_VERSION, event: "ceremony", active });
  });
  // The module composition is explicit and static: the nostr module owns its handler table, its
  // VaultHooks entry in ctx.modules and its status section; there is no registry — future modules
  // add a line here and a section in status.ts's composition.
  const nostr = createNostrModule(platform.backends.nostr);
  const card = createCardModule(platform);
  const spark = createSparkModule();
  const signers = createSignersModule(drivers);
  const chains = createChainsModule();
  const sessions = createSessionsModule();
  const HANDLERS = {
    status: (ctx: KernelContext) => statusPayload(ctx, nostr),
    ...CORE_HANDLERS,
    ...card.handlers,
    ...chains.handlers,
    ...nostr.handlers,
    ...spark.handlers,
    ...sessions.handlers,
    ...signers.handlers,
  } satisfies { [M in MethodName]: Handler<M> };

  let dirty = false; // a commit happened since the last status event
  let inRequest = false; // a request is being dispatched — locks defer their event
  let pendingLock: LockReason | undefined;
  // An authenticated-open failure (a sealed record the DEK could not open) proves the vault is
  // corrupt beyond what public headers show: latched until the vault becomes uninitialized.
  let integrityFailure = false;

  /** Health transitions while unlocked invalidate the session immediately — except unavailable. */
  const setHealth = (next: KernelContext["health"]): void => {
    ctx.health = next;
    if (next === "corrupted" || next === "unsupported-older" || next === "unsupported-newer") {
      ctx.session.lock("invalidated"); // no-op unless unlocked
    }
  };

  /**
   * Reconciles live module state from `prev` to `ctx.image` under the unlocked session (S6): the
   * image must match its manifest first — no row reaches a module from a structure the DEK did not
   * seal — then records (the manifest aside) are diffed by (kind, id) — removals go to the owning
   * module's `forget`, additions and changes are opened with the session DEK and claimed (unclaimed
   * plaintexts are wiped); changed factor rows are verified against the session DEK's binding tag.
   * A keyId mismatch or any authentication failure latches `corrupted` and invalidates the session.
   * No-op while locked.
   */
  const reconcile = (prev: VaultImage): void => {
    if (!ctx.session.unlocked) {
      return;
    }
    const { dek, keyId } = ctx.session.current();
    const next = ctx.image;
    if (next.meta === undefined || next.meta.keyId !== keyId) {
      // The vault rotated elsewhere: this session's DEK is stale — lock it.
      ctx.session.lock("invalidated");
      return;
    }
    const opened: OpenedRecord[] = [];
    let handedOff = false;
    try {
      assertManifest(dek, next);
      const before = new Map<string, StoredRecord>();
      for (const record of prev.records.filter((r) => !isManifestRecord(r))) {
        before.set(`${record.kind}/${record.id}`, record);
      }
      for (const record of next.records.filter((r) => !isManifestRecord(r))) {
        const prior = before.get(`${record.kind}/${record.id}`);
        if (prior === undefined) {
          opened.push({
            kind: record.kind,
            id: record.id,
            header: record.header,
            plaintext: openChecked(dek, record),
          });
        } else {
          before.delete(`${record.kind}/${record.id}`);
          if (prior.header !== record.header || !equalBytes(prior.sealed, record.sealed)) {
            opened.push({
              kind: record.kind,
              id: record.id,
              header: record.header,
              plaintext: openChecked(dek, record),
            });
          }
        }
      }
      for (const removed of before.values()) {
        for (const module of ctx.modules) {
          if (module.ownsRecord(removed.kind)) {
            module.forget(removed.kind, removed.id);
          }
        }
      }
      let unclaimed: ReadonlyArray<OpenedRecord> = opened;
      for (const module of ctx.modules) {
        unclaimed = module.claimUnlocked(unclaimed);
      }
      handedOff = true;
      for (const record of unclaimed) {
        wipe(record.plaintext);
      }
      const priorFactors = new Map(prev.factors.map((factor) => [factor.id, factor]));
      for (const factor of next.factors) {
        const prior = priorFactors.get(factor.id);
        const changed =
          prior === undefined ||
          prior.header !== factor.header ||
          !equalBytes(prior.sealed, factor.sealed);
        // The authenticated manifest already covers this; the binding tag stays as defence in depth.
        if (changed && !factorBindingOk(dek, factor)) {
          throw new KernelError(
            "integrity",
            "factor binding does not match the vault",
            undefined,
            true,
          );
        }
      }
    } catch {
      if (!handedOff) {
        for (const record of opened) {
          wipe(record.plaintext);
        }
      }
      integrityFailure = true;
      setHealth("corrupted");
    }
  };

  /**
   * Installs a freshly loaded image and recomputes health from it. The integrity latch wins over a
   * clean structural read until the vault is gone; `unsupported` wins over everything. While the
   * session is unlocked the live module state reconciles against the new image — a corrupted or
   * rotated vault locks it.
   */
  const applyImage = (image: VaultImage, anchorState: AnchorState): void => {
    const prev = ctx.image;
    ctx.image = image;
    ctx.session.setInitialized(image.meta !== undefined);
    if (image.meta === undefined) {
      integrityFailure = false;
    }
    // A store writer put an earlier sealed image back: the anchor's floor is above its revision.
    if (image.meta !== undefined && image.meta.revision < anchorState.revision) {
      integrityFailure = true;
    }
    const assessed = statusContents(image, ctx.modules, nostr).health;
    setHealth(assessed === "ok" && integrityFailure ? "corrupted" : assessed);
    reconcile(prev);
  };

  const post = (message: ProtocolValue): void => {
    port.post(message, collectTransferables(message, []));
  };

  const postStatus = (): void => {
    const event: KernelEvent = {
      v: PROTOCOL_VERSION,
      event: "status",
      status: statusPayload(ctx, nostr),
    };
    post(event);
  };

  let isolated: { request: PrivateExport; session: string; quizWalletId?: string } | undefined;
  let disposeQuiz: (() => void) | undefined;
  const invalidateExport = (): void => {
    disposeQuiz?.();
    disposeQuiz = undefined;
    isolated?.request.fail("cancelled");
    isolated = undefined;
  };
  const quizWalletLive = (walletId: string): boolean =>
    ctx.image.records.some((record) => record.kind === "entropy" && record.id === walletId);

  // Password unlock and removal also run on desktops with no private control port.
  let desktopEpoch = 0;
  const captureDesktop = (): (() => void) => {
    const admitted = desktopEpoch;
    const checkStore = platform.device?.capture();
    return () => {
      if (admitted !== desktopEpoch) {
        throw new KernelError("cancelled", "desktop operation cancelled");
      }
      checkStore?.();
    };
  };
  const cancelPending = (): void => {
    desktopEpoch++;
    platform.commands?.cancel();
    platform.device?.cancel();
  };

  const onLock = (reason: LockReason): void => {
    cancelPending();
    invalidateExport();
    for (const module of ctx.modules) {
      module.lock();
    }
    if (inRequest) {
      // Message ordering is status → response → locked: the request that caused the lock
      // (vault.reset, a timeout or invalidation at the top of the request) must still resolve.
      pendingLock = reason;
      return;
    }
    post({ v: PROTOCOL_VERSION, event: "locked", reason });
    postStatus();
  };

  const reload = async (): Promise<void> => {
    // The anchor moves only after the store commit it vouches for, so a revision read after it can
    // never be below it — this ordering keeps a concurrent kernel's legal commit from latching a
    // false corruption here.
    let anchorState: AnchorState;
    let image: VaultImage;
    try {
      anchorState = await readAnchor(platform.anchor);
      image = await platform.store.load();
    } catch (error) {
      setHealth(classifyLoadFailure(error));
      throw error instanceof KernelError
        ? error
        : new KernelError("unavailable", "vault store: load failed");
    }
    applyImage(image, anchorState);
    await raiseAnchor(anchorState);
  };

  /**
   * Moves the anchor floor to a revision the live session just sealed or authenticated. Never runs
   * while locked — an unauthenticated image must not raise the floor, or a store writer could
   * inflate it and brick the real vault.
   */
  const raiseAnchor = async (known: AnchorState): Promise<void> => {
    if (
      !ctx.session.unlocked ||
      ctx.health !== "ok" ||
      ctx.image.meta === undefined ||
      ctx.image.meta.revision <= known.revision
    ) {
      return;
    }
    const { revision } = ctx.image.meta;
    await updateAnchor(platform.anchor, (state) => ({
      ...state,
      revision: Math.max(state.revision, revision),
    }));
  };

  /** The DEK a structural commit's image is sealed under (see KernelContext.commit). */
  const sealingDek = (options: CommitOptions | undefined): Secret => {
    const dek = options?.rotate?.dek ?? options?.dek;
    if (dek !== undefined) {
      return dek;
    }
    if (!ctx.session.unlocked) {
      throw new KernelError("locked", "the session ended before the commit");
    }
    return ctx.session.current().dek;
  };

  const ctx: KernelContext = {
    platform,
    session: new Session(platform, onLock),
    modules: [nostr.vault, spark.vault, chains.vault, sessions.vault, signers.vault, card.vault],
    // One material seam for every external custody: card bodies are tap-cached, hardware pins
    // are pairing-claimed — an unclaimed record is integrity, an inert one unsupported.
    externalMaterial: (record) => {
      if (record.kind === CARD_WALLET_KIND) {
        const material = card.material(record.id);
        if (material === undefined) {
          throw new KernelError("integrity", "card wallet material is not loaded");
        }
        return material;
      }
      if (record.kind === HARDWARE_WALLET_KIND) {
        return signers.material(record);
      }
      throw new KernelError("integrity", "record is not an external-custody wallet");
    },
    image: EMPTY_IMAGE,
    health: "ok",
    commit: async (ops: ReadonlyArray<StoreOp>, options?: CommitOptions) => {
      const guarded: StoreOp[] = needsGuard(ops)
        ? [{ op: "expect-revision", revision: ctx.image.meta?.revision ?? 0 }, ...ops]
        : [...ops];
      try {
        await platform.store.commit(
          changesStructure(guarded)
            ? withManifest(platform, ctx.image, guarded, sealingDek(options))
            : guarded,
        );
      } catch (error) {
        options?.rotate?.dek.wipe();
        if (error instanceof KernelError) {
          // The vault moved underneath us: pick up the winning image, then report the conflict.
          if (error.code === "conflict") {
            await reload().catch(() => undefined);
          }
          throw error;
        }
        setHealth("unavailable");
        throw new KernelError("unavailable", "vault store: commit failed");
      }
      if (options?.rotate !== undefined) {
        if (ctx.session.unlocked) {
          ctx.session.rotate(options.rotate.dek, options.rotate.keyId);
        } else {
          options.rotate.dek.wipe();
        }
      }
      // A reset lands as an uninitialized image here; the session follows without waiting
      // for the store watch (which may legitimately skip a host's own commits).
      dirty = true;
      await reload();
    },
    reload,
    reconcile,
    raiseAnchor: async () => {
      // openSession: the session just authenticated the image — raise the floor to its revision.
      await raiseAnchor(await readAnchor(platform.anchor));
    },
  };

  const dispatch = async <M extends MethodName>(
    method: M,
    params: ProtocolValue,
    requestSession: string | undefined,
    admission: Admission | undefined,
  ): Promise<ResultOf<M>> => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- METHODS[method].params output is ParamsOf<M>
    const parsed = METHODS[method].params(params) as ParamsOf<M>;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- HANDLERS covers every MethodName; indexing with the generic M re-widens to the union
    const handler = HANDLERS[method] as Handler<M>;
    const commands = admission?.commands;
    if (commands !== undefined) {
      const rule = commands.methods[method];
      if (rule === undefined) {
        throw new KernelError("unsupported", "command disabled by host");
      }
      if (rule === "confirm" || method === "dataKeys.get") {
        return handler(ctx, parsed, requestSession, commands, admission?.checkDesktop);
      }
    }
    return handler(ctx, parsed, requestSession, undefined, admission?.checkDesktop);
  };

  const handle = async (task: () => Promise<Response | undefined>): Promise<void> => {
    // Timeouts are enforced before anything else, on every request.
    const vaultBefore = ctx.session.status;
    const healthBefore = ctx.health;
    let response: Response | undefined;
    inRequest = true;
    try {
      const expired = ctx.session.checkTimeouts();
      if (expired !== undefined) {
        ctx.session.lock(expired);
      }
      response = await task();
      if (
        isolated !== undefined &&
        (!ctx.session.unlocked ||
          ctx.session.current().id !== isolated.session ||
          (isolated.quizWalletId !== undefined && !quizWalletLive(isolated.quizWalletId)))
      ) {
        invalidateExport();
      }
    } finally {
      inRequest = false;
    }
    if (dirty || ctx.session.status !== vaultBefore || ctx.health !== healthBefore) {
      dirty = false;
      postStatus();
    }
    if (response !== undefined) {
      try {
        post(response);
      } catch {
        // The response never reached the host (the port threw — e.g. an unencodable field on
        // the native CBOR boundary). The caller still waits on this id, so answer it with an
        // integrity error; if that post throws too the port is dead and the error propagates.
        post({ v: PROTOCOL_VERSION, id: response.id, err: { code: "integrity" } });
      }
    }
    const lockedReason = pendingLock;
    pendingLock = undefined;
    if (lockedReason !== undefined) {
      post({ v: PROTOCOL_VERSION, event: "locked", reason: lockedReason });
    }
  };

  const latchCorruption = (error: unknown): void => {
    // A corruption-marked error (a sealed record that failed authentication after the DEK
    // opened) latches the corrupted state until the vault is wiped or reset.
    if (error instanceof KernelError && error.corrupted) {
      integrityFailure = true;
      setHealth("corrupted");
    }
  };

  const respond = async (raw: unknown, admission: Admission | undefined): Promise<Response> => {
    let id = UNATTRIBUTED_ID;
    try {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        throw new KernelError("integrity", "malformed request");
      }
      if (Object.getPrototypeOf(raw) !== Object.prototype) {
        throw new KernelError("integrity", "malformed request");
      }
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- narrowed to a plain object above
      const request = raw as Record<string, unknown>;
      const { v, id: requestId, method, session: sessionField } = request;
      if (v !== PROTOCOL_VERSION) {
        throw new KernelError("integrity", "protocol version mismatch");
      }
      if (typeof requestId !== "number" || !Number.isSafeInteger(requestId) || requestId < 0) {
        throw new KernelError("integrity", "malformed request id");
      }
      // The error is reported under the request id whenever it parses, so keep the
      // remaining envelope checks after this point.
      id = requestId;
      for (const key of Object.keys(request)) {
        if (
          key !== "v" &&
          key !== "id" &&
          key !== "method" &&
          key !== "session" &&
          key !== "params"
        ) {
          throw new KernelError("integrity", "unexpected request field");
        }
      }
      if (
        sessionField !== undefined &&
        (typeof sessionField !== "string" || sessionField.length > 64)
      ) {
        throw new KernelError("integrity", "malformed session field");
      }
      if (typeof method !== "string" || !isMethodName(method)) {
        throw new KernelError("integrity", "unknown method");
      }
      if (
        port.listenExports !== undefined &&
        (method === "wallet.exportMnemonic" ||
          method === "nostr.exportKey" ||
          method === "keys.export" ||
          method === "chain.exportAccount")
      ) {
        throw new KernelError("unsupported", "raw exports are disabled");
      }
      if (!("params" in request)) {
        throw new KernelError("integrity", "missing params");
      }
      const candidate = request["params"];
      if (!isProtocolValue(candidate)) {
        throw new KernelError("integrity", "malformed params");
      }
      const params: ProtocolValue = candidate;
      // The size cap covers the whole raw request, not just params — a hostile peer could pad
      // any envelope field. 1 MiB is the documented ceiling for a structured-clone message.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- every field was narrowed to a protocol value above
      if (requestBytes(request as ProtocolValue) > MAX_REQUEST_BYTES) {
        throw new KernelError("invalid-input", "request exceeds the size limit");
      }
      // Secrets are consumed and wiped in place: one that shares memory with another field
      // would zero the bytes the prompt showed before the consuming pass reads them.
      assertExclusiveSecrets(params);
      // A vault that is not healthy cannot serve requests honestly: only status (answers from
      // the image in memory) and vault.reset (the recovery path) get through. A transient
      // failure retries one load before answering — a successful reload clears it.
      if (ctx.health !== "ok" && method !== "status" && method !== "vault.reset") {
        if (ctx.health === "unavailable") {
          await reload(); // throws the classified error, or restores health
        }
        if (ctx.health === "corrupted") {
          throw new KernelError("integrity", "the vault is corrupted");
        }
        if (ctx.health === "unsupported-older") {
          throw new KernelError(
            "unsupported",
            "the vault was written by an older build: reset it, then restore",
          );
        }
        if (ctx.health === "unsupported-newer") {
          throw new KernelError("unsupported", "the vault needs a newer build");
        }
        if (ctx.health === "unavailable") {
          throw new KernelError("unavailable", "the vault store is unavailable");
        }
      }
      const result = await dispatch(
        method,
        params,
        typeof sessionField === "string" ? sessionField : undefined,
        admission,
      );
      // Only a successful request refreshes activity — errors never touch. Under the "request"
      // policy every ok does. Under "presence", a presence-marked method counts only on a host
      // without a keystore (Web, Node — the runtime already runs the WebAuthn ceremony there, so
      // session.touch is the honest presence signal). On a keystore host the only presence the
      // runtime cannot forge is a successful factor verification, and verifyFactor touches the
      // session itself; anything else the runtime can call at will — session.touch, a signing
      // session — must not hold the vault open. The session may have locked inside the handler
      // (timeout, invalidation): touch() is a no-op then.
      /* `idle.activity` is always one of the two values, and `idle` absent arms no deadline —
         a looser first clause could only differ where touch() has nothing to re-arm. */
      if (
        ctx.session.unlocked &&
        (platform.policy.idle?.activity === "request" ||
          (platform.policy.idle?.activity === "presence" &&
            platform.keystore === undefined &&
            METHODS[method].presence))
      ) {
        ctx.session.touch();
      }
      return { v: PROTOCOL_VERSION, id, ok: result };
    } catch (error) {
      latchCorruption(error);
      const err: ErrorPayload =
        error instanceof KernelError
          ? {
              code: error.code,
              ...(error.retryAt === undefined ? {} : { retryAt: error.retryAt }),
              ...(error.detail === undefined ? {} : { detail: error.detail }),
            }
          : { code: "integrity" };
      return { v: PROTOCOL_VERSION, id, err };
    }
  };

  // Requests are handled sequentially: only one factor-bearing operation runs at a time and
  // every handler sees a consistent image. The store watch joins the same queue so a reload can
  // never mutate ctx.image concurrently with a handler.
  let queue: Promise<void> = Promise.resolve();
  const enqueue = (task: () => Promise<void>): void => {
    // oxlint-disable-next-line promise/prefer-catch, promise/prefer-await-to-then -- then(task, task) runs the task once whether the queue fulfils or rejects; .catch would rerun a failing task
    queue = queue.then(task, task);
  };

  // Other tabs/hosts commit through the same store; reload and rebroadcast the snapshot.
  // A failed reload must not kill the enclave: reload classifies the failure into health and the
  // snapshot still goes out — from the image already in memory, or empty on startup.
  const reloadAndPost = async (): Promise<void> => {
    try {
      await reload();
    } catch {
      // Classified by reload; swallow so the queue tail never rejects.
    }
    postStatus();
  };

  const verifyExport = async (
    request: PrivateExport,
    target: ReturnType<PrivateExport["prepare"]>,
    id: string,
    password: Uint8Array,
  ): Promise<void> => {
    try {
      if (!request.active()) {
        return;
      }
      ctx.session.require(id);
      if (ctx.health !== "ok") {
        throw new KernelError("unavailable", "vault unavailable");
      }
      const verify = { kind: "password", password } as const;
      if (target.kind === "key") {
        const key = await HANDLERS["nostr.exportKey"](
          ctx,
          { publicKey: target.publicKey, format: { kind: "nsec" }, verify },
          id,
        );
        try {
          if (request.active()) {
            ctx.session.require(id);
            request.show(key);
          }
        } finally {
          wipe(key);
        }
        return;
      }

      const result =
        target.kind === "phrase"
          ? await HANDLERS["wallet.exportMnemonic"](ctx, { walletId: target.walletId, verify }, id)
          : await readMnemonic(ctx, { walletId: target.walletId, verify }, id);
      try {
        if (!request.active()) {
          return;
        }
        ctx.session.require(id);
        if (target.kind === "phrase") {
          request.show(result);
          return;
        }

        const quiz = createReceiveQuiz(ctx.platform.random, result.mnemonic);
        let disposed = false;
        const dispose = (): void => {
          if (disposed) {
            return;
          }
          disposed = true;
          if (disposeQuiz === dispose) {
            disposeQuiz = undefined;
          }
          quiz.dispose();
        };
        disposeQuiz = dispose;
        try {
          request.challenge(result, quiz.positions, {
            dispose,
            submit: (answers) => {
              if (
                !request.active() ||
                !ctx.session.unlocked ||
                ctx.session.current().id !== id ||
                !quizWalletLive(target.walletId)
              ) {
                wipe(...answers);
                dispose();
                if (request.active()) {
                  request.fail("cancelled");
                }
                return "closed";
              }
              try {
                const outcome = quiz.submit(answers);
                if (outcome === "proven") {
                  dispose();
                  request.proven();
                }
                return outcome;
              } catch (error) {
                dispose();
                request.fail(error instanceof KernelError ? error.code : "integrity");
                return "closed";
              }
            },
          });
        } catch (error) {
          dispose();
          throw error;
        }
      } finally {
        wipe(result.mnemonic);
        if (result.passphrase !== undefined) {
          wipe(result.passphrase);
        }
      }
    } finally {
      wipe(password);
    }
  };

  // Cancellation can race a busy queue. Bound even requests cancelled before admission.
  let checking = false;
  port.listenExports?.((request) => {
    if (checking || isolated?.request.active() === true) {
      request.fail("conflict");
      return;
    }
    const run = (task: () => Promise<void> | void): void => {
      enqueue(async () =>
        handle(async () => {
          try {
            await task();
          } catch (error) {
            latchCorruption(error);
            request.fail(error instanceof KernelError ? error.code : "integrity");
          }
          return undefined;
        }),
      );
    };

    checking = true;
    run(() => {
      checking = false;
      if (!request.active()) {
        return;
      }
      const { id } = ctx.session.current();
      const target = request.prepare(statusPayload(ctx, nostr), (password) => {
        run(async () => verifyExport(request, target, id, password));
      });
      isolated = {
        request,
        session: id,
        ...(target.kind === "receiveQuiz" ? { quizWalletId: target.walletId } : {}),
      };
    });
  });

  platform.store.watch(() => {
    enqueue(reloadAndPost);
  });

  port.listen((message) => {
    // A card.cancel while a step is blocked must not queue behind it: interrupt the operation
    // synchronously so the in-flight secureInput/read resolves and the queued work answers.
    if (
      typeof message === "object" &&
      message !== null &&
      "method" in message &&
      message.method === "card.cancel" &&
      "params" in message &&
      typeof message.params === "object" &&
      message.params !== null &&
      "opId" in message.params &&
      typeof message.params.opId === "string"
    ) {
      card.interrupt(message.params.opId);
    }
    // A host cancellation is read-ordered with the commands it cancels: everything admitted
    // before this frame already captured the old generation and unwinds; everything after it
    // captures the new one at admission and is never retroactively killed. It must not join
    // the request queue — the in-flight request it cancels is what the queue waits on.
    if (isCancelFrame(message)) {
      cancelPending();
      return;
    }
    const admission = admit(
      platform.commands,
      platform.desktop === true ? captureDesktop() : undefined,
    );
    enqueue(async () => handle(async () => respond(message, admission)));
  });

  enqueue(reloadAndPost);
  return cancelPending;
}
