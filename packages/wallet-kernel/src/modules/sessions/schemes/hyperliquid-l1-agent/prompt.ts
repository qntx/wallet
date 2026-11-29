import type { HyperliquidAgentLimits, HyperliquidAgentSpent } from "@qntx/wallet/protocol";

import { decimalToUnits, unitsToDecimal } from "../../../../decimal.ts";
/* The approval prompt the verification dialog shows at create and on reopen after a lock: agent
   name and scope, deadline, buy budget, leverage cap, per-asset size caps split perp/spot (ids
   below 10000 are perps — rendered as `#id`, the kernel has no trusted id→name table and the host
   must show the id next to the market name), and that a sell fills at whatever the exchange
   accepts; the reopen variant adds the remaining buy budget. Limits whose text exceeds the
   platform dialog are refused at create, so this rendering is never cut. */
import type { KeystorePrompt } from "../../../../platform.ts";
import type { PromptLocale } from "../../../../prompts.ts";
import { PROMPT_TABLES, utcDate } from "../../../../prompts.ts";
import type { SessionApproval } from "../../scheme.ts";

/* Spot asset ids start at this base — `10000 + spot index` (Hyperliquid asset-ids doc; the
   engine's resolver in apps/hyperliquid/actions.ts encodes the same convention). */
const SPOT_ASSET_BASE = 10_000;

const capLines = (
  limits: HyperliquidAgentLimits,
  perp: string,
  spot: string,
): ReadonlyArray<string> => {
  let perps = "";
  let spots = "";
  for (const entry of limits.assets) {
    const item = `#${entry.asset} ≤ ${entry.size}`;
    if (entry.asset < SPOT_ASSET_BASE) {
      perps += perps === "" ? item : `, ${item}`;
    } else {
      spots += spots === "" ? item : `, ${item}`;
    }
  }
  const lines: string[] = [];
  if (perps !== "") {
    lines.push(`${perp}${perps}`);
  }
  if (spots !== "") {
    lines.push(`${spot}${spots}`);
  }
  return lines;
};

export function hyperliquidApproval(
  session: Omit<SessionApproval, "limits" | "spent"> & {
    readonly limits: HyperliquidAgentLimits;
    readonly spent: HyperliquidAgentSpent;
  },
  open: boolean,
  locale: PromptLocale,
): KeystorePrompt {
  const text = PROMPT_TABLES[locale].hyperliquidAgent;
  const { limits } = session;
  const day = utcDate(Math.floor(session.validUntil / 1000));
  const lines = [
    text.agent(session.name, session.scope),
    text.validUntil(day),
    text.budget(limits.notional),
    text.leverage(String(limits.maxLeverage)),
    ...capLines(limits, text.capPerp, text.capSpot),
    text.sells,
  ];
  if (open) {
    const left = unitsToDecimal(
      decimalToUnits(limits.notional) - decimalToUnits(session.spent.notional),
    );
    lines.push(text.remaining(left));
  }
  return {
    title: text.title,
    description: lines.join("\n"),
  };
}
