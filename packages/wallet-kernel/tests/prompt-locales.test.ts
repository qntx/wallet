// oxlint-disable vitest/no-conditional-in-test, vitest/no-conditional-expect, vitest/prefer-each -- the invariant drivers iterate locales and branch on probe kinds by design
/**
 * The prompt-locale invariants a translation cannot break (design §3): key parity — every locale
 * has exactly en's keys at every level; placeholder parity — every probe rendering passes the same
 * sentinel values through as en; protected literals — tickers, units and protocol names appear the
 * same number of times; and the glossary — a locale's chosen term for a concept en uses, and none
 * of its rejected variants.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { PROMPT_LOCALES, PROMPT_TABLES, promptLocale } from "../src/prompts.ts";
import { renderProbes } from "./prompt-probes.ts";

describe("promptLocale negotiation", () => {
  /* The expected values of the final six-locale set; until a locale ships, its results fall back
     to en — the assertion is strict again as soon as PROMPT_LOCALES gains the entry. */
  it.each([
    ["zh", "zh-Hans"],
    ["zh-CN", "zh-Hans"],
    ["zh-SG", "zh-Hans"],
    ["zh-Hans-HK", "zh-Hans"],
    ["zh-TW", "zh-Hant"],
    ["zh-HK", "zh-Hant"],
    ["zh-MO", "zh-Hant"],
    ["zh-Hant", "zh-Hant"],
    ["zh-Hant-CN", "zh-Hant"],
    ["ZH-hant-HK", "zh-Hant"],
    ["zh-Latn", "en"],
    ["ja", "ja"],
    ["ja-JP", "ja"],
    ["JA-jp", "ja"],
    ["ko-KR", "ko"],
    ["ko", "ko"],
    ["es", "es"],
    ["es-MX", "es"],
    ["es-419", "es"],
    ["es-ES", "es"],
    ["en-US", "en"],
    ["en-GB", "en"],
    ["fr", "en"],
    ["pt-BR", "en"],
    ["yue-Hant-HK", "en"],
    ["", "en"],
    ["x", "en"],
  ] as const)("%s → %s", (tag, target) => {
    const expected = (PROMPT_LOCALES as ReadonlyArray<string>).includes(target) ? target : "en";
    expect(promptLocale(tag)).toBe(expected);
  });
});

describe("locale key parity", () => {
  const walk = (en: unknown, other: unknown, path: string, errors: string[]): void => {
    const kind = (value: unknown): string =>
      typeof value === "function" ? "function" : typeof value === "string" ? "string" : "object";
    if (kind(en) !== kind(other)) {
      errors.push(`${path}: leaf kind ${kind(en)} vs ${kind(other)}`);
      return;
    }
    if (typeof en !== "object" || en === null) {
      return;
    }
    const enKeys = Object.keys(en).toSorted();
    const otherKeys = Object.keys(other as Record<string, unknown>).toSorted();
    if (enKeys.join("\0") !== otherKeys.join("\0")) {
      errors.push(
        `${path}: key mismatch — missing ${enKeys.filter((k) => !otherKeys.includes(k)).join(",")}; extra ${otherKeys.filter((k) => !enKeys.includes(k)).join(",")}`,
      );
      return;
    }
    for (const key of enKeys) {
      walk(
        (en as Record<string, unknown>)[key],
        (other as Record<string, unknown>)[key],
        path === "" ? key : `${path}.${key}`,
        errors,
      );
    }
  };

  for (const locale of PROMPT_LOCALES) {
    it(`${locale} has exactly en's keys`, () => {
      const errors: string[] = [];
      walk(PROMPT_TABLES.en, PROMPT_TABLES[locale], "", errors);
      expect(errors).toStrictEqual([]);
    });
  }
});

describe("placeholder parity", () => {
  const perLocale = new Map(
    PROMPT_LOCALES.map((locale) => [locale, renderProbes(locale)] as const),
  );
  const en = perLocale.get("en") ?? [];

  const countOccurrences = (text: string, needle: string): number => text.split(needle).length - 1;

  for (const locale of PROMPT_LOCALES) {
    const rows = perLocale.get(locale) ?? [];

    it.each(rows.map((row, index) => [index, row] as const))(
      `${locale} probe %s`,
      (_index, row) => {
        expect(row.text.length, `${row.key}[${row.args}] is empty`).toBeGreaterThan(0);
        if (row.key.startsWith("card.card-") || row.key.startsWith("hardware.")) {
          const [title, ...rest] = row.text.split("\n");
          expect(title?.length, `${row.key}[${row.args}] title is empty`).toBeGreaterThan(0);
          expect(
            rest.join("\n").length,
            `${row.key}[${row.args}] description is empty`,
          ).toBeGreaterThan(0);
        }
        for (const bad of ["undefined", "NaN", "[object"]) {
          expect(row.text).not.toContain(bad);
        }
        const opens = countOccurrences(row.text, "⟦");
        const closes = countOccurrences(row.text, "⟧");
        expect(opens, `${row.key}[${row.args}] has unmatched ⟦`).toBe(closes);
        if (locale === "en") {
          return;
        }
        const enRow = en.find((r) => r.key === row.key && r.args === row.args);
        expect(enRow, `no en probe for ${row.key}[${row.args}]`).toBeDefined();
        const multiset = (text: string) =>
          row.sentinels.map((s) => countOccurrences(text, s)).toSorted((a, b) => a - b);
        expect(
          multiset(row.text),
          `${row.key}[${row.args}] sentinel occurrences differ from en`,
        ).toStrictEqual(multiset(enRow?.text ?? ""));
      },
    );
  }
});

const PROTECTED_LITERALS = [
  "UTC",
  "USDC",
  "HYPE",
  "pUSD",
  "sats",
  "TRX",
  "SOL",
  "F24",
  "EVM",
  "TRON",
  "BIP-44",
  "BIP-49",
  "BIP-84",
  "BIP-86",
  "Permit2",
  "AllowanceHolder",
  "delegatecall",
  "Merkle",
  "Lido",
  "Fiat24",
  "Hyperliquid",
  "Polymarket",
  "Morpho",
  "Aave",
  "Snapshot",
  "Farcaster",
  "Safe",
  "Jupiter",
  "Circle",
  "Spark",
  "qntx",
  "Taproot",
  "SegWit",
  "⚠",
  "#",
  "×",
  "≤",
  "%",
  "Ledger",
  "Keystone",
  "OneKey",
];

describe("protected literals", () => {
  const perLocale = new Map(
    PROMPT_LOCALES.map((locale) => [locale, renderProbes(locale)] as const),
  );
  const en = perLocale.get("en") ?? [];
  const countOccurrences = (text: string, needle: string): number => text.split(needle).length - 1;

  /* The exact (locale, key, token) deviations en's counts may differ by, each with its reason —
     anything else fails, and an exception whose wording got fixed must leave this list. */
  const EXCEPTIONS: ReadonlyArray<{ locale: string; key: string; token: string; reason: string }> =
    [
      {
        locale: "zh-Hans",
        key: "exportAccount.btcTemplate.btc.bip49",
        token: "SegWit",
        reason: "Chinese wallets render it 隔离见证",
      },
      {
        locale: "zh-Hans",
        key: "exportAccount.btcTemplate.btc.bip84",
        token: "SegWit",
        reason: "Chinese wallets render it 隔离见证",
      },
      {
        locale: "zh-Hant",
        key: "exportAccount.btcTemplate.btc.bip49",
        token: "SegWit",
        reason: "Chinese wallets render it 隔離見證",
      },
      {
        locale: "zh-Hant",
        key: "exportAccount.btcTemplate.btc.bip84",
        token: "SegWit",
        reason: "Chinese wallets render it 隔離見證",
      },
      {
        locale: "zh-Hans",
        key: "chain.hlWithdraw",
        token: "Hyperliquid",
        reason: "the second mention is implied by the sentence",
      },
      {
        locale: "zh-Hans",
        key: "chain.fiat24Grant",
        token: "Fiat24",
        reason: "the second mention is implied by the sentence",
      },
    ];

  for (const locale of PROMPT_LOCALES) {
    if (locale === "en") {
      continue;
    }
    const rows = perLocale.get(locale) ?? [];
    const mismatches: string[] = [];
    for (const row of rows) {
      const enRow = en.find((r) => r.key === row.key && r.args === row.args);
      if (enRow === undefined) {
        continue;
      }
      for (const token of PROTECTED_LITERALS) {
        const inEn = countOccurrences(enRow.text, token);
        const inLocale = countOccurrences(row.text, token);
        if (inEn !== inLocale) {
          mismatches.push(`${row.key}[${row.args}] ${token}: en ${inEn}, ${locale} ${inLocale}`);
        }
      }
    }
    const allowed = EXCEPTIONS.filter((e) => e.locale === locale);
    const isExcepted = (mismatch: string): boolean =>
      allowed.some((e) => mismatch.startsWith(`${e.key}[`) && mismatch.includes(`] ${e.token}: `));

    it(`${locale} keeps every protected literal outside the exception list`, () => {
      expect(mismatches.filter((m) => !isExcepted(m))).toStrictEqual([]);
      for (const e of allowed) {
        expect(
          mismatches.some((m) => m.startsWith(`${e.key}[`) && m.includes(`] ${e.token}: `)),
          `exception ${e.key} ${e.token} in ${e.locale} no longer deviates — ${e.reason}`,
        ).toBe(true);
      }
    });
  }
});

describe("glossary", () => {
  const glossary = JSON.parse(
    readFileSync(resolve(import.meta.dirname, "../src/locales/glossary.json"), "utf8"),
  ) as {
    terms: ReadonlyArray<{
      concept: string;
      en: string;
      locales: Record<string, { match: string; reject?: ReadonlyArray<string> }>;
    }>;
  };
  const perLocale = new Map(
    PROMPT_LOCALES.map((locale) => [locale, renderProbes(locale)] as const),
  );
  const en = perLocale.get("en") ?? [];

  it("glossary.json is a term list", () => {
    expect(Array.isArray(glossary.terms)).toBe(true);
  });

  for (const term of glossary.terms) {
    for (const [locale, rule] of Object.entries(term.locales)) {
      if (!(PROMPT_LOCALES as ReadonlyArray<string>).includes(locale)) {
        continue;
      }
      const rows = perLocale.get(locale as (typeof PROMPT_LOCALES)[number]) ?? [];
      const enPattern = new RegExp(term.en, "iu");
      const match = new RegExp(rule.match, "iu");
      const rejects = (rule.reject ?? []).map((r) => new RegExp(r, "iu"));

      it(`${term.concept} in ${locale}`, () => {
        for (const [index, row] of rows.entries()) {
          const enText = (en[index]?.text ?? "").replaceAll(/⟦[^⟧]*⟧/g, "");
          const localeText = row.text.replaceAll(/⟦[^⟧]*⟧/g, "");
          if (enPattern.test(enText)) {
            expect(
              match.test(localeText),
              `${row.key}[${row.args}]: en uses ${term.concept} but ${locale} lacks ${rule.match}`,
            ).toBe(true);
          }
          for (const reject of rejects) {
            expect(
              reject.test(localeText),
              `${row.key}[${row.args}]: ${locale} uses rejected ${reject.source}`,
            ).toBe(false);
          }
        }
      });
    }
  }
});
