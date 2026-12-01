import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import type { SignRequest } from "@qntx/wallet-chains";
import { decodeEvm } from "@qntx/wallet-chains/evm";

import { chainPrompt } from "../src/modules/chains/prompt.ts";

/**
 * Vectors/chains/polymarket-calls.json — the expected prompts are written by hand in
 * scripts/vectors/polymarket-calls.ts, not captured from the decoder or this prompt code; this test
 * asserts the real chainPrompt output equals them byte-for-byte in both locales, for the
 * deposit-wallet Batch documents and the deposit-path transactions alike.
 */
type Vectors = {
  readonly owner: string;
  readonly batches: ReadonlyArray<{
    readonly name: string;
    readonly typedData: Record<string, unknown>;
    readonly prompt: Readonly<Record<"en" | "zh-Hans", string>>;
  }>;
  readonly transactions: ReadonlyArray<{
    readonly name: string;
    readonly signer: string;
    readonly request: SignRequest;
    readonly prompt: Readonly<Record<"en" | "zh-Hans", string>>;
  }>;
  readonly nearMisses: ReadonlyArray<{
    readonly name: string;
    readonly to: string;
    readonly data: string;
    readonly value?: string;
    readonly prompt: Readonly<Record<"en" | "zh-Hans", string>>;
  }>;
};

const vectors = JSON.parse(
  readFileSync(
    resolve(import.meta.dirname, "../../../vectors/chains/polymarket-calls.json"),
    "utf8",
  ),
) as Vectors;

const split = (s: string): { title: string; description: string } => {
  const i = s.indexOf("\n");
  return { title: s.slice(0, i), description: s.slice(i + 1) };
};

const nearMissCases = vectors.nearMisses.map((nearMiss) => ({
  name: nearMiss.name,
  to: nearMiss.to,
  data: nearMiss.data,
  value: nearMiss.value ?? "0x0",
  prompt: nearMiss.prompt,
}));

describe("Polymarket call vectors", () => {
  it.each(vectors.batches)("batch $name", (batch) => {
    const request: SignRequest = {
      kind: "evm.typed-data",
      network: "eip155:137",
      account: { kind: "hd", walletId: "w", groupIndex: 0, template: "evm.bip44" },
      typedData: JSON.stringify(batch.typedData),
    };
    const intent = decodeEvm(request, vectors.owner);
    expect(chainPrompt("en", intent)).toStrictEqual(split(batch.prompt.en));
    expect(chainPrompt("zh-Hans", intent)).toStrictEqual(split(batch.prompt["zh-Hans"]));
  });

  it.each(vectors.transactions)("transaction $name", (t) => {
    const intent = decodeEvm(t.request, t.signer);
    expect(chainPrompt("en", intent)).toStrictEqual(split(t.prompt.en));
    expect(chainPrompt("zh-Hans", intent)).toStrictEqual(split(t.prompt["zh-Hans"]));
  });

  it.each(nearMissCases)("near miss $name stays blind", (nearMiss) => {
    const request: SignRequest = {
      kind: "evm.transaction",
      network: "eip155:137",
      account: { kind: "hd", walletId: "w", groupIndex: 0, template: "evm.bip44" },
      tx: {
        type: "eip1559",
        chainId: 137,
        nonce: 0,
        gas: "0xc350",
        to: nearMiss.to,
        value: nearMiss.value,
        data: nearMiss.data,
        accessList: [],
        maxFeePerGas: "0x4a817c800",
        maxPriorityFeePerGas: "0x1",
      },
    };
    const intent = decodeEvm(request, vectors.owner);
    expect(intent.blind).toBe("polymarket-function");
    expect(intent.verifiability).toBe("opaque");
    expect(chainPrompt("en", intent)).toStrictEqual(split(nearMiss.prompt.en));
    expect(chainPrompt("zh-Hans", intent)).toStrictEqual(split(nearMiss.prompt["zh-Hans"]));
  });
});
