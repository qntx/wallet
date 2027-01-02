/**
 * Zero-import NIP-07 policy rules shared by `ConnectionController`, `Nip07Handler`, and
 * `RequestController`: decryption consent is at most session-scoped (never persisted), and
 * sensitive Nostr event kinds always require explicit per-request confirmation.
 */

/** Nostr event kinds that miniapps are never permitted to request to sign. */
export const FORBIDDEN_NOSTR_KINDS: ReadonlyArray<number> = [
  4, 62, 443, 444, 445, 4454, 4455, 7374, 7375, 7376, 10044, 13194, 17375, 22242, 23194, 23195,
  23196, 23197, 24133, 27235, 27236, 30443,
];

const MINIAPP_ALWAYS_ASK: ReadonlySet<number> = new Set([
  13, 14, 15, 1059, 1984, 21059, 24242, 28934, 28935, 28936, 30015, 30030, 30063, 30509, 31989,
  31990, 32267, 35128, 35129, 35130, 35131, 39000, 39001, 39002, 39003, 39089,
]);

export type NostrOriginKind = "browser" | "miniapp" | "walletconnect";

/** Decryption consent is never persisted: `"session"` lives only in memory for one unlock. */
export type NostrDecryptPolicy = "ask" | "session";

export type NostrSignConsent = "once" | "always";

export type NostrDecryptConsent = "once" | "session";

/**
 * How much a `nostr` session may do without per-call approval: `signing` is `"ask"` (every
 * `signEvent` goes through the pipeline), `"always"` (eligible kinds sign directly), or a kind list
 * (`{ kinds }` — only eligible listed kinds sign directly, the rest ask); `decrypt` is `"ask"` or
 * in-memory `"session"` (never persisted across lock or restart). Kinds `0`, `3`, `5`, and every
 * replaceable, ephemeral or addressable event (`10000–39999` for browser dApps; surgical set for
 * mini-apps) always ask regardless.
 */
export type NostrPolicy = {
  readonly signing: "ask" | "always" | { readonly kinds: ReadonlyArray<number> };
  readonly decrypt: NostrDecryptPolicy;
};

/**
 * `signEvent` of these kinds always asks for explicit confirmation, whatever the policy allows.
 * Mini-apps use the surgical `@qntx/miniapp` set; browser dApps keep the replaceable, ephemeral and
 * addressable blanket range (`10000–39999`).
 */
export const forcesNostrConfirmation = (originKind: NostrOriginKind, kind: number): boolean =>
  kind === 0 ||
  kind === 3 ||
  kind === 5 ||
  (originKind === "miniapp"
    ? MINIAPP_ALWAYS_ASK.has(kind) ||
      (kind >= 10_000 && kind <= 19_999) ||
      (kind >= 30_000 && kind <= 30_009)
    : kind >= 10_000 && kind < 40_000);

/** Whether `kind` may be persisted under `nostrPolicy.signing.kinds` for `originKind`. */
export const canRememberNostrKind = (originKind: NostrOriginKind, kind: number): boolean =>
  Number.isSafeInteger(kind) &&
  kind >= 0 &&
  kind <= 65_535 &&
  !forcesNostrConfirmation(originKind, kind) &&
  (originKind !== "miniapp" || !FORBIDDEN_NOSTR_KINDS.includes(kind));

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/**
 * Validates a `NostrPolicy` at an input boundary (`allowLegacyDecrypt = false`) or storage load
 * (`allowLegacyDecrypt = true`). Decryption consent from storage is always downgraded to `"ask"`.
 */
export function normalizeNostrPolicy(
  originKind: NostrOriginKind,
  value: unknown,
  allowLegacyDecrypt = false,
): NostrPolicy | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  const rawDecrypt = value["decrypt"];
  const decrypt: NostrDecryptPolicy | undefined =
    rawDecrypt === "ask" || rawDecrypt === "session"
      ? allowLegacyDecrypt
        ? "ask"
        : rawDecrypt
      : allowLegacyDecrypt && typeof rawDecrypt === "boolean"
        ? "ask"
        : undefined;
  if (decrypt === undefined) {
    return undefined;
  }
  const rawSigning = value["signing"];
  if (rawSigning === "ask" || rawSigning === "always") {
    return { signing: rawSigning, decrypt };
  }
  if (!isObject(rawSigning) || !Array.isArray(rawSigning["kinds"])) {
    return undefined;
  }
  const kinds: number[] = [];
  for (const item of rawSigning["kinds"] as ReadonlyArray<unknown>) {
    if (typeof item !== "number" || !canRememberNostrKind(originKind, item)) {
      return undefined;
    }
    kinds.push(item);
  }
  return {
    signing: { kinds: [...new Set(kinds)].sort((a, b) => a - b) },
    decrypt,
  };
}
