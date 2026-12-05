import type { PendingRequest } from "@qntx/wallet-engine";

/** The signing review shows what the build spends and returns before the user approves. */
export function reviewRows(request: PendingRequest): ReadonlyArray<readonly [string, string]> {
  const { bitcoin } = request;
  if (bitcoin === undefined) {
    return [];
  }
  return [
    ...bitcoin.inputs.map(
      (input) =>
        [
          input.own ? "spend (own)" : "spend",
          `${input.outpoint} — ${String(input.value)} sats`,
        ] as const,
    ),
    ...bitcoin.change.map(
      (output) => ["change back", `${output.address} — ${String(output.value)} sats`] as const,
    ),
    ["fee rate", `${bitcoin.feeRate.toFixed(1)} sat/vB over ~${String(bitcoin.vsize)} vbytes`],
  ];
}
