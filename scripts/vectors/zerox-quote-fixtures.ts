/* oxlint-disable typescript/no-unsafe-type-assertion -- vector JSON is untyped */
/**
 * Writes packages/wallet-engine/tests/fixtures/zerox-quote-{sell,buy,native-buy,collector}.json —
 * gateway `swapQuote` responses reconstructed around the real calldata of
 * vectors/chains/evm-zerox-fee.json (no 0x API key is available, so the JSON shape is rebuilt:
 * sell/buy tokens and amounts are the vector's own exec and slippage terms, buyAmount the traced
 * delivered amount clamped so the engine's slippage bound holds at SLIPPAGE_BPS, the fee rows the
 * trace-confirmed payout amounts). No network access.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "../..");
const SLIPPAGE_BPS = 100;
const SENTINEL = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const COLLECTOR = "0xaD01C20d5886137e056775af56915de824c8fCe5";
const ALLOWANCE_HOLDER = "0x0000000000001fF3684f28c67538d4D072C22734";

type Vector = {
  readonly name: string;
  readonly network: string;
  readonly tx: { readonly to: string; readonly data: string; readonly value: string };
  readonly expected: {
    readonly sellToken: string;
    readonly sellAmount: string;
    readonly buyToken: string;
    readonly minAmountOut: string;
    readonly payouts: ReadonlyArray<{ token: string; ppm: number; recipient: string }>;
  };
  readonly trace: {
    readonly blockNumber: string;
    readonly fees: ReadonlyArray<string>;
    readonly delivered: string;
  };
};

const wireToken = (token: string): string =>
  token === "native" || token.toLowerCase() === ZERO_ADDRESS ? SENTINEL : token;

const fixture = (v: Vector): Record<string, unknown> => {
  const minBuyAmount = BigInt(v.expected.minAmountOut);
  const delivered = BigInt(v.trace.delivered);
  /* The engine requires minBuyAmount >= buyAmount·(10000 − slippageBps)/10000. */
  const ceiling = (minBuyAmount * 10_000n) / BigInt(10_000 - SLIPPAGE_BPS);
  const buyAmount = delivered < ceiling ? delivered : ceiling;
  if (v.trace.fees.length !== v.expected.payouts.length) {
    throw new Error(`${v.name}: traced fees do not line up with the payouts`);
  }
  const rows = v.expected.payouts.map((p, i) => ({
    token: wireToken(p.token),
    amount: v.trace.fees[i] ?? "0",
    collector: p.recipient.toLowerCase() === COLLECTOR.toLowerCase(),
  }));
  const integrator = rows.find((r) => !r.collector);
  const zeroEx = rows.find((r) => r.collector);
  const nativeSell = v.tx.value !== "0x0";
  return {
    liquidity: true,
    provider: "0x",
    sellToken: wireToken(v.expected.sellToken),
    buyToken: wireToken(v.expected.buyToken),
    sellAmount: v.expected.sellAmount,
    buyAmount: buyAmount.toString(10),
    minBuyAmount: v.expected.minAmountOut,
    allowanceTarget: nativeSell ? null : ALLOWANCE_HOLDER,
    transaction: {
      to: v.tx.to,
      data: v.tx.data,
      value: BigInt(v.tx.value).toString(10),
      gas: null,
    },
    fees: {
      integrator:
        integrator === undefined ? null : { token: integrator.token, amount: integrator.amount },
      zeroEx: zeroEx === undefined ? null : { token: zeroEx.token, amount: zeroEx.amount },
    },
    blockNumber: (BigInt(v.trace.blockNumber) - 1n).toString(10),
  };
};

const vectors = (
  JSON.parse(readFileSync(resolve(ROOT, "vectors/chains/evm-zerox-fee.json"), "utf8")) as {
    readonly "zerox-fee": ReadonlyArray<Vector>;
  }
)["zerox-fee"];

const picks: ReadonlyArray<readonly [number, string]> = [
  [0, "sell"],
  [1, "buy"],
  [2, "native-buy"],
  [5, "collector"],
];
for (const [index, label] of picks) {
  const v = vectors[index];
  if (v === undefined) {
    throw new Error(`missing vector ${index}`);
  }
  const out = resolve(ROOT, `packages/wallet-engine/tests/fixtures/zerox-quote-${label}.json`);
  writeFileSync(out, `${JSON.stringify(fixture(v), null, 2)}\n`);
  console.log(`wrote ${out}`);
}
