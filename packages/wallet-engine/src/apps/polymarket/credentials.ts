/**
 * The group's CLOB L2 credentials in the apps store — `{owner, apiKey, secret, passphrase}` under
 * the `eip155:137` record name (Polymarket trades on Polygon only), encrypted with the session data
 * key like every engine record (design.md §返工). A locked vault throws
 * `PolymarketError("unlock-required")`; a record that is not strict JSON with exactly those four
 * keys and valid field formats reads as absent. Disable atomically replaces the record with a
 * non-secret revocation phase. Lifecycle changes reject malformed records rather than overwriting
 * them. The record's `owner` is the `evm.bip44` signer that imported it; `l2.ts` re-checks it
 * against the group's live signer on every request, so another account's record can never sign.
 * `onChange` invalidates observations and live account views rather than re-sending credentials
 * that have been deleted or replaced.
 */
import { utf8ToBytes } from "@noble/hashes/utils.js";
import { base64 } from "@scure/base";

import { EngineStoreError, readJson } from "../spi.ts";
import type { AppGroup, AppStorage, EngineLogger } from "../spi.ts";
import { PolymarketError } from "./errors.ts";

/** The record name — the signature chain's CAIP-2. */
const NAME = "eip155:137";

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const API_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The alphabet import accepts — standard or url-safe base64, padding optional. */
const SECRET_CHARS = /^[A-Za-z0-9+/=_-]+$/;
/** Printable ASCII 0x21–0x7e, like the CLOB issues it. */
const PASSPHRASE = /^[\u0021-\u007E]{1,128}$/;
const SECRET_MAX_CHARS = 128;
const SECRET_MIN_BYTES = 16;
const SECRET_MAX_BYTES = 64;

export type PolymarketCredentials = {
  /** The group's `evm.bip44` signer when the credentials were imported. */
  readonly owner: `0x${string}`;
  /** The lowercase UUID the CLOB issued with this credential set. */
  readonly apiKey: string;
  readonly secret: string;
  readonly passphrase: string;
};

export type PolymarketCredentialStore = {
  /** The group's credentials — `undefined` when absent or malformed. */
  readonly get: (group: AppGroup) => Promise<PolymarketCredentials | undefined>;
  /** Validates and stores; a field out of bounds is `malformed`, never written. */
  readonly put: (group: AppGroup, value: PolymarketCredentials) => Promise<void>;
  readonly delete: (group: AppGroup) => Promise<void>;
  /**
   * Fires after each successful put or delete, including restoring the same key. A listener cannot
   * fail a committed write. Returns the unsubscribe.
   */
  readonly onChange: (listener: (group: AppGroup) => void) => () => void;
  /** The groups with a credentials record. */
  readonly groups: () => Promise<ReadonlyArray<AppGroup>>;
};

/**
 * The secret decoded to HMAC key bytes, or undefined when the string is not within bounds or does
 * not decode. Mirrors clob-client-v2 `src/signing/hmac.ts` `decodeBase64Secret`: the url-safe
 * alphabet is normalized to the standard one and `=` padding is optional; a length-`%4 == 1`
 * remainder or a stray `=` fails the decode, never produces wrong bytes.
 */
export function decodeSecret(secret: string): Uint8Array | undefined {
  if (secret.length === 0 || secret.length > SECRET_MAX_CHARS || !SECRET_CHARS.test(secret)) {
    return undefined;
  }
  const normalized = secret.replaceAll("-", "+").replaceAll("_", "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  try {
    const bytes = base64.decode(padded);
    return bytes.length >= SECRET_MIN_BYTES && bytes.length <= SECRET_MAX_BYTES ? bytes : undefined;
  } catch {
    return undefined;
  }
}

const isAddress = (value: unknown): value is `0x${string}` =>
  typeof value === "string" && ADDRESS.test(value);

/** Field formats, minus `owner` — shared by `put` validation and the strict record parse. */
const fieldsValid = (value: {
  readonly apiKey?: unknown;
  readonly secret?: unknown;
  readonly passphrase?: unknown;
}): value is { readonly apiKey: string; readonly secret: string; readonly passphrase: string } =>
  typeof value.apiKey === "string" &&
  API_KEY.test(value.apiKey) &&
  typeof value.secret === "string" &&
  decodeSecret(value.secret) !== undefined &&
  typeof value.passphrase === "string" &&
  PASSPHRASE.test(value.passphrase);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The strict record shape: exactly the four keys, each with a valid format. */
const parse = (value: unknown): PolymarketCredentials | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  if (
    Object.keys(value).some(
      (key) => key !== "owner" && key !== "apiKey" && key !== "secret" && key !== "passphrase",
    )
  ) {
    return undefined;
  }
  const { owner } = value;
  if (!isAddress(owner) || !fieldsValid(value)) {
    return undefined;
  }
  return {
    owner,
    apiKey: value.apiKey,
    secret: value.secret,
    passphrase: value.passphrase,
  };
};

/* A closed session store means a locked vault — map it once for every method. */
const read = async <T>(run: () => Promise<T>): Promise<T> => {
  try {
    return await run();
  } catch (error) {
    if (error instanceof EngineStoreError && error.code === "closed") {
      throw new PolymarketError("unlock-required", "the vault is locked", { cause: error });
    }
    throw error;
  }
};

const normalize = (value: PolymarketCredentials): PolymarketCredentials => {
  const normalized = {
    owner: value.owner,
    apiKey: value.apiKey.toLowerCase(),
    secret: value.secret,
    passphrase: value.passphrase,
  };
  if (!isAddress(normalized.owner) || !fieldsValid(normalized)) {
    throw new PolymarketError("malformed", "the credential fields failed validation");
  }
  return normalized;
};

type Revocation =
  | { readonly phase: "local" | "approvals" | "revoked"; readonly operation: string }
  | {
      readonly phase: "api-key";
      readonly operation: string;
      /** Canceling a concurrent create changes the CAS bytes, not the owner of the DELETE. */
      readonly revision?: string;
    };

const isMarkerId = (value: unknown): value is string =>
  typeof value === "string" && /^0x[0-9a-f]{32}$/.test(value);

type Snapshot =
  | { readonly raw: undefined; readonly credentials?: never; readonly revocation?: never }
  | {
      readonly raw: Uint8Array;
      readonly credentials: PolymarketCredentials;
      readonly revocation?: never;
    }
  | { readonly raw: Uint8Array; readonly credentials?: never; readonly revocation: Revocation };

export type PolymarketCredentialLifecycle = PolymarketCredentialStore & {
  readonly snapshot: (group: AppGroup) => Promise<Snapshot>;
  readonly confirmDeletion: (
    group: AppGroup,
    marker: Snapshot,
    assertActive: () => void,
  ) => Promise<Snapshot>;
  readonly transition: (
    group: AppGroup,
    current: Snapshot,
    next: Revocation | PolymarketCredentials,
  ) => Promise<Snapshot>;
};

const conflict = () =>
  new PolymarketError("busy", "credentials changed during operation; reconcile");

export function createPolymarketCredentials(options: {
  readonly storage: AppStorage;
  readonly logger: EngineLogger;
  readonly recordName?: string;
}): PolymarketCredentialLifecycle {
  const name = options.recordName ?? NAME;
  const listeners = new Set<(group: AppGroup) => void>();
  const changed = (group: AppGroup) => {
    for (const listener of listeners) {
      try {
        listener(group);
      } catch {
        options.logger.warn("polymarket credentials change listener threw");
      }
    }
  };
  const snapshot = async (group: AppGroup): Promise<Snapshot> => {
    const raw = await read(async () => options.storage.get(group, name));
    if (raw === undefined) {
      return { raw };
    }
    const value = readJson(raw);
    if (isRecord(value) && isMarkerId(value["operation"])) {
      const { phase, operation, revision } = value;
      const fields = Object.keys(value).length;
      if (phase === "api-key" && fields === 3 && isMarkerId(revision)) {
        return { raw, revocation: { phase, operation, revision } };
      }
      if (
        fields === 2 &&
        (phase === "local" || phase === "api-key" || phase === "approvals" || phase === "revoked")
      ) {
        return { raw, revocation: { phase, operation } };
      }
    }
    const credentials = parse(value);
    if (!credentials) {
      throw new PolymarketError("malformed", "unreadable credential record");
    }
    return { raw, credentials };
  };
  const exchange = async (
    group: AppGroup,
    current: Snapshot,
    value: Revocation | PolymarketCredentials,
  ): Promise<Snapshot | undefined> => {
    const raw = utf8ToBytes(JSON.stringify(value));
    const won = await read(async () =>
      options.storage.compareExchange(group, name, current.raw, raw),
    );
    if (!won) {
      return undefined;
    }
    changed(group);
    return "phase" in value ? { raw, revocation: value } : { raw, credentials: value };
  };
  return {
    snapshot,
    transition: async (group, current, next) => {
      const result = await exchange(group, current, "phase" in next ? next : normalize(next));
      if (!result) {
        throw conflict();
      }
      return result;
    },
    confirmDeletion: async (group, marker, assertActive) => {
      const operation = marker.revocation?.operation;
      let current = marker;
      // The successful CAS is the only commit. A cancellation changes the fence, not the
      // owner. An unchanged revision is a refusal; a missing one starts a new deletion.
      let previous: string | undefined;
      while (
        current.revocation?.phase === "api-key" &&
        current.revocation.operation === operation &&
        (current === marker ||
          (current.revocation.revision !== undefined && current.revocation.revision !== previous))
      ) {
        assertActive();
        // oxlint-disable-next-line eslint/no-await-in-loop -- one conditional write per observed revision
        const result = await exchange(group, current, {
          phase: "approvals",
          operation: current.revocation.operation,
        });
        if (result) {
          return result;
        }
        previous = current.revocation.revision;
        // oxlint-disable-next-line eslint/no-await-in-loop -- authenticate the winner before another CAS
        current = await snapshot(group);
      }
      throw conflict();
    },
    get: async (group) => {
      try {
        const current = await snapshot(group);
        return current.credentials;
      } catch (error) {
        if (!(error instanceof PolymarketError && error.category === "malformed")) {
          throw error;
        }
        options.logger.warn("polymarket credentials skipped: malformed");
        return undefined;
      }
    },
    put: async (group, value) => {
      await read(async () =>
        options.storage.put(group, name, utf8ToBytes(JSON.stringify(normalize(value)))),
      );
      changed(group);
    },
    delete: async (group) => {
      await read(async () => options.storage.delete(group, name));
      changed(group);
    },
    onChange: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    groups: async () => {
      const all = await read(options.storage.groups);
      const flags = await Promise.all(
        all.map(async (g) => {
          const names = await read(async () => options.storage.list(g));
          return names.includes(name);
        }),
      );
      return all.filter((_, i) => flags[i] === true);
    },
  };
}
