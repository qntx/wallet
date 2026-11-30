import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import type { SparkNetwork } from "@qntx/spark";

import { parsePayment } from "../src/payments/parse.ts";

type VectorCase = {
  readonly source: string;
  readonly input: string;
  readonly options: {
    readonly spark?: SparkNetwork;
    readonly bitcoin: string;
    readonly now: number;
  };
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

describe("vectors/payments/uris.json", () => {
  it.each(vectors.map((c, i) => [i, c] as const))(
    "case %i parses to the pinned verdict",
    (_i, c) => {
      expect(parsePayment(c.input, parseOptions(c))).toStrictEqual(hydrate(c.expect));
    },
  );
});
