import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import type { SparkNetwork } from "@qntx/spark";

import { parsePayment } from "../src/payments/parse.ts";

type VectorCase = {
  readonly origin: "generated" | "independent";
  readonly source: string;
  readonly quote?: string;
  readonly input: string;
  readonly options: {
    readonly spark?: SparkNetwork;
    readonly bitcoin: string;
    readonly now: number;
  };
  readonly divergence?: { readonly expect: unknown; readonly note: string };
  readonly note?: string;
  readonly expect: unknown;
};

const vectors = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "../../../vectors/payments/uris.json"), "utf8"),
) as ReadonlyArray<VectorCase>;

/** `{"$bigint": "…"}` back to bigint, recursively. */
const hydrate = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(hydrate)
    : value !== null && typeof value === "object"
      ? "$bigint" in value &&
        typeof (value as Record<string, unknown>)["$bigint"] === "string" &&
        Object.keys(value).length === 1
        ? BigInt((value as { $bigint: string }).$bigint)
        : Object.fromEntries(
            Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, hydrate(v)]),
          )
      : value;

const parseOptions = (c: VectorCase): Parameters<typeof parsePayment>[1] => {
  const { spark } = c.options;
  return spark === undefined
    ? { bitcoin: c.options.bitcoin, now: c.options.now }
    : { spark, bitcoin: c.options.bitcoin, now: c.options.now };
};

type DivergentCase = VectorCase & {
  readonly divergence: { readonly expect: unknown; readonly note: string };
};

const hasDivergence = (c: VectorCase): c is DivergentCase => c.divergence !== undefined;
const divergent = vectors.filter(hasDivergence);
const independent = vectors.filter((c) => c.origin === "independent");
const pinnedExpect = (c: VectorCase): unknown => hydrate(c.divergence?.expect ?? c.expect);

describe("vectors/payments/uris.json", () => {
  it.each(vectors.map((c, i) => [i, c] as const))(
    "case %i parses to the pinned verdict",
    (_i, c) => {
      expect(parsePayment(c.input, parseOptions(c))).toStrictEqual(pinnedExpect(c));
    },
  );

  it.each(divergent.map((c) => [c.input, c] as const))(
    "independent divergence %s differs from the source expectation",
    (_input, c) => {
      expect(hydrate(c.divergence.expect)).not.toStrictEqual(hydrate(c.expect));
    },
  );

  it.each(independent)("independent case $input carries its source and quote", (c) => {
    expect(c.source).toMatch(/^https:/);
    expect(c.quote).toBeTypeOf("string");
    expect(c.quote).not.toBe("");
  });
});
