/**
 * Vectors/prompts/locales.json staleness and cross-locale invariants: the committed file must
 * deep-equal what the live tables render today (regenerate with `bun
 * scripts/vectors/prompt-locales.ts`), every chains row must keep en's line count in every locale
 * with a non-empty title, and a row that fits a platform bound in en must fit it in every locale.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { buildPromptLocaleVectors } from "./prompt-locale-vectors.ts";

const committed = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "../../../vectors/prompts/locales.json"), "utf8"),
) as {
  locales: string[];
  chains: ReadonlyArray<Record<string, unknown> & { source: string }>;
};

describe("prompt locale vectors", () => {
  it("matches the live tables byte for byte — regenerate with bun scripts/vectors/prompt-locales.ts", () => {
    const fresh = JSON.parse(buildPromptLocaleVectors()) as unknown;
    expect(fresh).toStrictEqual(committed);
  });

  it.each(committed.chains)("$source keeps en's line count and fit in every locale", (row) => {
    const en = row["en"] as {
      title: string;
      description: string;
      fits: { ios: boolean; android: boolean };
    };
    for (const locale of committed.locales) {
      const out = row[locale] as typeof en;
      expect(out.title.length).toBeGreaterThan(0);
      expect(out.description.split("\n")).toHaveLength(en.description.split("\n").length);
      expect(Number(out.fits.ios)).toBeGreaterThanOrEqual(Number(en.fits.ios));
      expect(Number(out.fits.android)).toBeGreaterThanOrEqual(Number(en.fits.android));
    }
  });
});
