/**
 * Per-tap plan budget (host.md §8: one iOS connection plans for 18 s). Command prices are the
 * ceiling of protocol.md §16.6's max column — host-side round trips that already include transport,
 * measured at the slowest case (depth 7, cold, non-hardened) — so no separate transit is added.
 * `tap.cost()` sums the executed commands so an op can decide how much work one tap may still
 * carry. Only this table changes with real-device measurements.
 */
import type { CommandName } from "./protocol/commands.ts";

/** The plan one tap may spend, in milliseconds. */
export const PLAN_MS = 18_000;

/** Conservative per-command milliseconds: ⌈protocol.md §16.6 max⌉. */
const PRICE: Readonly<Record<CommandName, number>> = {
  status: 49,
  create: 305,
  verify: 232,
  change: 182,
  erase: 65,
  wait: 986,
  "public-key": 738,
  "sign-ecdsa": 932,
  "sign-bip340": 1327,
  "ed25519-begin": 612,
  "ed25519-update": 63,
  "ed25519-finish": 679,
  offer: 233,
  "export-head": 1137,
  "export-payload": 114,
  "import-head": 1173,
  "import-payload": 349,
};

/** SELECT + OPEN — every tap pays it. */
export const PRICE_OPEN = 485;

/** SELECT + OPEN + STATUS + VERIFY — a verified session before its first command. */
export const PRICE_VERIFIED: number = PRICE_OPEN + PRICE.status + PRICE.verify;

/** Estimated milliseconds one command costs the card-side budget. */
export const priceOf = (command: CommandName): number => PRICE[command];
