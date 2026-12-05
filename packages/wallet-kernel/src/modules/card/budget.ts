/**
 * Per-tap plan budget (host.md §8: one iOS connection plans for 18 s). Command prices are the
 * ceiling of protocol.md §16.6's max column — host-side round trips that already include transport,
 * measured at the slowest case (depth 6, cold, non-hardened; `SIGN_BIP340` at the 1 273.5 ms of the
 * depth sweep the section cites) — so no separate transit is added. `tap.cost()` sums the executed
 * commands so an op can decide how much work one tap may still carry. Only this table changes with
 * real-device measurements.
 */
import type { CommandName } from "./protocol/commands.ts";

/** The plan one tap may spend, in milliseconds. */
export const PLAN_MS = 18_000;

/** Conservative per-command milliseconds: ⌈protocol.md §16.6 max⌉. */
const PRICE: Readonly<Record<CommandName, number>> = {
  status: 50,
  create: 314,
  verify: 235,
  change: 181,
  erase: 71,
  wait: 987,
  "public-key": 655,
  "sign-ecdsa": 842,
  "sign-bip340": 1274,
  "ed25519-begin": 592,
  "ed25519-update": 64,
  "ed25519-finish": 693,
  offer: 234,
  "export-head": 1144,
  "export-payload": 115,
  "import-head": 1209,
  "import-payload": 355,
};

/** SELECT + OPEN — every tap pays it. */
export const PRICE_OPEN = 489;

/** SELECT + OPEN + STATUS + VERIFY — a verified session before its first command. */
export const PRICE_VERIFIED: number = PRICE_OPEN + PRICE.status + PRICE.verify;

/** Estimated milliseconds one command costs the card-side budget. */
export const priceOf = (command: CommandName): number => PRICE[command];
