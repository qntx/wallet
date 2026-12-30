import { readFileSync } from "node:fs";

import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import * as z from "zod/mini";

/**
 * Every market read replays its recorded live response through an injected fetch that asserts the
 * exact URL the fixture was recorded with — so URL/query construction and normalization are both
 * checked against real wire data. Error mapping and hostile-response fuzzing go through the same
 * seam.
 */
import type { Wallet } from "@qntx/wallet";

import { PolymarketError } from "../src/apps/polymarket/errors.ts";
import { createPolymarketHttp } from "../src/apps/polymarket/http.ts";
import type { PolymarketMarket } from "../src/apps/polymarket/index.ts";
import { createPolymarketMarkets } from "../src/apps/polymarket/markets.ts";
import { createPolymarketProvider } from "../src/apps/polymarket/provider.ts";
import { createAppStorage } from "../src/apps/storage.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";
import { credentialsStore, networksStub } from "./apps-helpers.ts";
import sample from "./fixtures/polymarket/synthetic-associations.json" with { type: "json" };
import { manualTimers } from "./support/timers.ts";

type Fixture = {
  readonly request: { readonly method: string; readonly url: string };
  readonly fetchedAt: number;
  readonly response: unknown;
};

const fixture = (name: string): Fixture =>
  JSON.parse(
    readFileSync(new URL(`fixtures/polymarket/${name}.json`, import.meta.url), "utf8"),
  ) as Fixture;

type Picks = Record<
  "primary" | "negrisk" | "closed",
  { slug: string; conditionId: string; assetId: string }
> & { v2: { slug: string; conditionId: string; assetId: string } | null };

const PICKS = JSON.parse(
  readFileSync(new URL("fixtures/polymarket/_picks.json", import.meta.url), "utf8"),
) as Picks;

const FIXTURES = [
  "time",
  "events",
  "markets",
  "search",
  "event",
  "market-primary",
  "market-negrisk",
  "market-closed",
  "clob-market-primary",
  "clob-market-negrisk",
  "book-primary",
  "book-negrisk",
  "price-primary",
  "midpoint-primary",
  "history-primary",
  "fee-rate-primary",
  "resolution-closed",
].map(fixture);

/** Query params compare order-insensitively — `URLSearchParams.set` orders by first insert. */
const canonical = (url: string): string => {
  const parsed = new URL(url);
  const params = [...parsed.searchParams.entries()].toSorted(([a], [b]) => a.localeCompare(b));
  return `${parsed.origin}${parsed.pathname}?${JSON.stringify(params)}`;
};

/** A fixture value that must exist — throws a plain Error, failing the test. */
const required = <T>(value: T | null | undefined): T => {
  if (value === undefined || value === null) {
    throw new Error("required fixture value is missing");
  }
  return value;
};

/** A fetch that serves the fixture whose URL matches — anything else fails the test. */
const fixtureFetch =
  (fixtures: ReadonlyArray<Fixture>): typeof globalThis.fetch =>
  async (input) => {
    await Promise.resolve();
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const found = fixtures.find((f) => canonical(f.request.url) === canonical(url));
    if (found === undefined) {
      throw new Error(`unrecorded request: ${url}`);
    }
    return Response.json(found.response, { status: 200 });
  };

/* Market reads never resolve the wallet or the trade surface — the provider defers them to the
   first account/place call. */
const NO_WALLET = {} as Wallet;
const NO_REQUESTS = {} as Parameters<typeof createPolymarketProvider>[0]["requests"];
/* Reads never reach the credential store — an always-open empty one is enough. */
const NO_CREDENTIALS = credentialsStore(() => createMemoryEngineStore());

const provider = (
  fetch = fixtureFetch(FIXTURES),
  setTimer: ReturnType<typeof manualTimers>["setTimer"] = () => () => undefined,
) =>
  createPolymarketProvider({
    fetch,
    setTimer,
    now: () => 1_800_000_000_000,
    wallet: NO_WALLET,
    credentials: NO_CREDENTIALS,
    storage: createAppStorage("polymarket", () => createMemoryEngineStore()),
    /* Reads never locate — an always-empty chain read is enough. */
    networks: networksStub(() => "0x"),
    requests: NO_REQUESTS,
    random: () => new Uint8Array(8),
    availability: () => "available",
    socket: () => ({
      readyState: 0,
      send: () => undefined,
      close: () => undefined,
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
    }),
    logger: { warn: () => undefined },
  }).markets;

const sibling = required(sample.markets[0]);
const selected = required(sample.markets[1]);
const link = { id: sample.id, slug: sample.slug };
const detail = { ...selected, events: [link] };
const terms = {
  rules: selected.description,
  resolutionSource: selected.resolutionSource,
  category: selected.category,
  eventSlug: sample.slug,
};

const replay = (...answers: unknown[]) => {
  const paths: string[] = [];
  const reads = provider(async (input) => {
    paths.push(new URL(String(input)).pathname);
    await Promise.resolve();
    return Response.json(answers.shift());
  });
  return { reads, paths };
};

/* The independently recorded Gamma pair (gamma-bitcoin-above-note.md): the event bodies are
   served byte-for-byte — the venue's own document, never reshaped by the implementation. */
type VenueEvent = {
  id: string;
  slug: string;
  category?: string | null;
  markets?: VenueMarket[] | null;
};
type VenueMarket = {
  id: string;
  slug: string;
  conditionId: string;
  outcomes: string;
  clobTokenIds?: string | null;
  version?: string | null;
  positionIds?: string[] | null;
  category?: string | null;
  description?: string | null;
  resolutionSource?: string | null;
  events?: Array<Pick<VenueEvent, "id" | "slug" | "category">> | null;
};

const venueEvent = JSON.parse(
  readFileSync(
    new URL("fixtures/polymarket/gamma-event-bitcoin-above.json", import.meta.url),
    "utf8",
  ),
) as VenueEvent;
const venueDetail = JSON.parse(
  readFileSync(
    new URL("fixtures/polymarket/gamma-market-bitcoin-above-50000.json", import.meta.url),
    "utf8",
  ),
) as VenueMarket;
const venueChild = required(
  (venueEvent.markets ?? []).find((child) => child.id === venueDetail.id),
);
const venueLink = required(venueDetail.events?.[0]);
const venueText = (
  value: string | null | undefined,
  field = "a required nonblank field",
): string => {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`recorded venue pair misses ${field}`);
  }
  return value;
};
/* Capture time of the venue pair (gamma-bitcoin-above-note.md) in epoch milliseconds. */
const venueFetchedAt = 1798547486000;
/* The venue answer carries no category (note file) — one is injected for positive parity and the
   bare recording stays as the negative control. */
const venueCategory = "Crypto";
const withVenueCategory = <T extends { category?: string | null }>(row: T): T => ({
  ...row,
  category: venueCategory,
});
const venueTerms = {
  rules: venueText(venueDetail.description),
  resolutionSource: venueText(venueDetail.resolutionSource),
  category: venueCategory,
  eventSlug: venueText(venueEvent.slug, "event slug"),
};

/* Independently sourced positive parity (PM-MARKETS): the recorded Gamma pair is replayed
   unmodified as the negative control (its category is absent, see the note file) and with one
   injected category as the positive — every surface must bind the exact rules, resolution
   source, category and parent slug of the selected condition, and nothing from a sibling. */
const checkVenuePair = async () => {
  const children = required(venueEvent.markets);
  /* The recording itself must satisfy the capture decision: multi-market, same identity in both
     documents and nonblank facts. */
  expect(children.length).toBeGreaterThan(1);
  expect(venueChild.conditionId).toBe(venueDetail.conditionId);
  expect(venueChild.outcomes).toBe(venueDetail.outcomes);
  expect(venueChild.clobTokenIds).toBe(venueDetail.clobTokenIds);
  expect(venueChild.positionIds).toStrictEqual(venueDetail.positionIds);
  expect(venueChild.slug).toBe(venueDetail.slug);
  expect(venueLink.slug).toBe(venueEvent.slug);
  const venueOutcomes = JSON.parse(venueDetail.outcomes) as string[];
  /* v2 markets bind position ids (the implementation never falls back to clobTokenIds there). */
  const venueAssets =
    venueDetail.version === "v2"
      ? required(venueDetail.positionIds)
      : (JSON.parse(required(venueDetail.clobTokenIds)) as string[]);
  /* The venue reuses template rules across the strikes of one event — the binding under test
     is therefore the condition id and the ordered outcome/asset pairs, not the text. */
  const siblingVenue = required(children.find((child) => child.id !== venueChild.id));

  const detailPositive = withVenueCategory(venueDetail);
  const eventPositive = withVenueCategory(venueEvent);
  const termsOf = (rows: ReadonlyArray<PolymarketMarket>, slug: string) =>
    required(rows.find((row) => row.slug === slug)).terms;
  const expectVenueBase = (row: PolymarketMarket) => {
    expect(row).toMatchObject({
      id: venueDetail.id,
      slug: venueDetail.slug,
      conditionId: venueDetail.conditionId,
    });
    expect(row.outcomes).toStrictEqual(venueOutcomes);
    expect(row.assetIds).toStrictEqual(venueAssets);
  };

  /* The unmodified recording: category is absent, so terms must be omitted on every surface —
     never invented — while base discovery stays intact. */
  const bare = replay(venueDetail, venueEvent, venueEvent, [venueEvent], { events: [venueEvent] }, [
    venueDetail,
  ]);
  const bareDetail = await bare.reads.market(venueDetail.slug);
  expectVenueBase(bareDetail);
  expect(bareDetail).not.toHaveProperty("terms");
  const bareEvent = await bare.reads.event(venueEvent.slug);
  expect(bareEvent.markets).toHaveLength(children.length);
  expectVenueBase(required(bareEvent.markets.find((row) => row.slug === venueDetail.slug)));
  expect(bareEvent.markets.every((row) => !("terms" in row))).toBe(true);
  const bareListed = await bare.reads.events();
  const bareFound = await bare.reads.search("bitcoin");
  const bareMarkets = await bare.reads.markets();
  for (const rows of [
    bareListed.flatMap((event) => event.markets),
    bareFound.flatMap((event) => event.markets),
    bareMarkets,
  ]) {
    expect(rows.every((row) => !("terms" in row))).toBe(true);
  }

  /* Positive parity: one category injected at both levels, everything else byte-identical. */
  const positive = replay(
    detailPositive,
    eventPositive,
    eventPositive,
    [eventPositive],
    { events: [eventPositive] },
    [
      {
        ...detailPositive,
        events: [{ ...venueLink, category: venueCategory, markets: eventPositive.markets }],
      },
    ],
  );
  const positiveDetail = await positive.reads.market(venueDetail.slug);
  expect(termsOf([positiveDetail], venueDetail.slug)).toStrictEqual(venueTerms);
  const positiveEvent = await positive.reads.event(venueEvent.slug);
  expect(termsOf(positiveEvent.markets, venueDetail.slug)).toStrictEqual(venueTerms);
  const positiveListed = await positive.reads.events();
  const positiveListedRows = positiveListed.flatMap((event) => event.markets);
  expect(termsOf(positiveListedRows, venueDetail.slug)).toStrictEqual(venueTerms);
  const positiveFound = await positive.reads.search("bitcoin");
  const positiveFoundRows = positiveFound.flatMap((event) => event.markets);
  expect(termsOf(positiveFoundRows, venueDetail.slug)).toStrictEqual(venueTerms);
  const positiveMarkets = await positive.reads.markets();
  expect(termsOf(positiveMarkets, venueDetail.slug)).toStrictEqual(venueTerms);

  /* A sibling in the same positive event is bound to its own identity — same template text,
     never the selected condition's slug or asset ids. */
  const siblingEvent = await replay(eventPositive).reads.event(venueEvent.slug);
  const eventRows = siblingEvent.markets;
  const siblingRow = required(eventRows.find((row) => row.slug === siblingVenue.slug));
  expect(siblingRow.terms).toMatchObject({
    rules: venueText(siblingVenue.description),
    resolutionSource: venueText(siblingVenue.resolutionSource),
    eventSlug: venueEvent.slug,
  });
  expect(siblingRow.slug).not.toBe(venueDetail.slug);
  const selectedRow = required(eventRows.find((row) => row.slug === venueDetail.slug));
  expect(selectedRow.terms?.rules).toBe(venueTerms.rules);
  expect(selectedRow.assetIds).toStrictEqual(venueAssets);
  expect(siblingRow.assetIds).toStrictEqual(
    JSON.parse(required(siblingVenue.clobTokenIds)) as string[],
  );
  expect(siblingRow.assetIds).not.toStrictEqual(venueAssets);

  /* The category may come from the verified parent alone. */
  const parentOnly = replay(venueDetail, eventPositive);
  await expect(parentOnly.reads.market(venueDetail.slug)).resolves.toMatchObject({
    terms: venueTerms,
  });

  /* Conflicting categories never yield terms. */
  const conflicted = replay({ ...detailPositive, category: "Sports" }, eventPositive);
  await expect(conflicted.reads.market(venueDetail.slug)).resolves.not.toHaveProperty("terms");

  /* A child whose embedded copy carries the sibling's rules, the sibling's identity or reversed
     outcome order is never the selected condition. */
  await Promise.all(
    [
      children.map((child) =>
        child.id === venueChild.id ? { ...child, description: `${venueTerms.rules} wrong` } : child,
      ),
      children.map((child) => (child.id === venueChild.id ? siblingVenue : child)),
      children.map((child) =>
        child.id === venueChild.id
          ? {
              ...child,
              outcomes: JSON.stringify(venueOutcomes.toReversed()),
              clobTokenIds: JSON.stringify(venueAssets.toReversed()),
              positionIds: required(child.positionIds).toReversed(),
            }
          : child,
      ),
    ].map(async (markets) => {
      const wrong = replay(detailPositive, { ...eventPositive, markets });
      await expect(wrong.reads.market(venueDetail.slug)).resolves.not.toHaveProperty("terms");
    }),
  );

  /* Blank or stripped facts on the real recording omit terms without breaking discovery. */
  await Promise.all(
    [{ resolutionSource: "" }, { description: "" }, { description: null }].map(async (strip) => {
      const stripped = { ...detailPositive, ...strip };
      const missing = replay(stripped, {
        ...eventPositive,
        markets: children.map((child) =>
          child.id === venueChild.id ? { ...child, ...strip } : child,
        ),
      });
      const row = await missing.reads.market(venueDetail.slug);
      expectVenueBase(row);
      expect(row).not.toHaveProperty("terms");
    }),
  );
};

const checkAssociations = async () => {
  const other = { ...link, slug: `${link.slug}-other` };
  const invalid = [
    undefined,
    null,
    [],
    [link, link],
    [link, other],
    [{}],
    [{ slug: null }],
    [{ ...link, id: "" }],
    [{ ...link, category: sibling.category }],
    ...["", "-start", "end-", "a/b", "a?b", "é", "x\n"].map((slug) => [{ slug }]),
  ];
  await Promise.all(
    invalid.map(async (events) => {
      const { reads, paths } = replay({ ...detail, events });
      await expect(reads.market(selected.slug)).resolves.not.toHaveProperty("terms");
      expect(paths).toHaveLength(1);
    }),
  );
  const conflicts = [
    [],
    [sibling],
    [selected, selected],
    ...(["id", "slug", "conditionId"] as const).map((key) => [
      selected,
      { ...sibling, [key]: selected[key] },
    ]),
    ...[
      { id: sibling.id },
      { slug: sibling.slug },
      { conditionId: sibling.conditionId },
      { outcomes: '["No","Yes"]' },
      { clobTokenIds: '["202","201"]' },
      { description: sibling.description },
      { resolutionSource: sibling.resolutionSource },
      { category: sibling.category },
      { events: [other] },
      { events: [link, link] },
    ].map((change) => [{ ...selected, ...change }]),
  ];
  await Promise.all(
    conflicts.map(async (markets) => {
      const event = { ...sample, markets };
      const embedded = { ...selected, events: [event] };
      const { reads } = replay(detail, event, [embedded], embedded, sample);
      await expect(reads.market(selected.slug)).resolves.not.toHaveProperty("terms");
      const [listed] = await reads.markets();
      expect(listed).not.toHaveProperty("terms");
      await expect(reads.market(selected.slug)).resolves.not.toHaveProperty("terms");
    }),
  );
  await Promise.all(
    [{ id: "99" }, { category: sibling.category }, { markets: null }].map(async (change) => {
      await expect(
        replay(detail, { ...sample, ...change }).reads.market(detail.slug),
      ).resolves.not.toHaveProperty("terms");
    }),
  );
  const embedded = { ...selected, events: [sample] };
  const duplicates = replay(
    [embedded, embedded],
    { events: [sample, { ...sample, id: "60", slug: other.slug }] },
    [
      { ...sample, markets: [selected] },
      { ...sample, markets: [sibling] },
    ],
    { ...sample, markets: [selected, selected] },
  );
  const listed = await duplicates.reads.markets();
  const events = [
    ...(await duplicates.reads.search("sample")),
    ...(await duplicates.reads.events()),
    await duplicates.reads.event(sample.slug),
  ];
  for (const row of [...listed, ...events.flatMap((event) => event.markets)]) {
    expect(row).not.toHaveProperty("terms");
  }
  const v2 = {
    ...detail,
    version: "v2",
    positionIds: ["201", "202"],
    clobTokenIds: sibling.clobTokenIds,
  };
  const event = { ...sample, markets: [v2] };
  const { reads } = replay(v2, event, { ...v2, positionIds: ["202", "201"] }, event);
  await expect(reads.market(v2.slug)).resolves.toMatchObject({ terms, assetIds: v2.positionIds });
  await expect(reads.market(v2.slug)).resolves.not.toHaveProperty("terms");
};

const checkFacts = async () => {
  const absent = [undefined, null, "", "  ", "a\0b"];
  const missing = [
    ...absent.map((description) => ({ description })),
    ...absent.map((category) => ({ category })),
    ...[
      ...absent,
      "http://source.example",
      "//source.example",
      "../source",
      "http ://source.example",
      "source.example/path",
      "data:text/plain,x",
      "ftp://source.example",
      "https:relative",
      "https://",
      "https://a@source.example",
      "https://a:b@source.example",
      "https://bad host",
      "https://source.example/\npath",
      "ht\ttps://source.example",
    ].map((resolutionSource) => ({ resolutionSource })),
  ];
  await Promise.all(
    missing.map(async (change) => {
      const row = { ...selected, ...change };
      const event = { ...sample, markets: [row] };
      const { reads } = replay(event, { ...row, events: [link] }, event);
      const found = await reads.event(sample.slug);
      expect(found.markets[0]).not.toHaveProperty("terms");
      await expect(reads.market(row.slug)).resolves.not.toHaveProperty("terms");
    }),
  );
  const row = {
    ...selected,
    category: undefined,
    description: "🟩".repeat(4096),
    resolutionSource: "  Official results  ",
  };
  const parent = { ...sample, slug: "A".repeat(256), category: selected.category, markets: [row] };
  const { reads } = replay({ ...row, events: [{ slug: parent.slug }] }, parent);
  await expect(reads.market(row.slug)).resolves.toMatchObject({
    terms: {
      ...terms,
      rules: row.description,
      resolutionSource: row.resolutionSource,
      eventSlug: parent.slug,
    },
  });
};

const checkMalformed = async () => {
  const malformed = { name: "PolymarketError", category: "malformed" };
  const invalid = [
    { description: 1 },
    { category: [] },
    { resolutionSource: {} },
    { events: {} },
    { events: [{ slug: 0 }] },
    { description: "a".repeat(8193) },
    { resolutionSource: "a".repeat(8193) },
    { category: "a".repeat(8193) },
    { events: [{ slug: "a".repeat(257) }] },
    { slug: sibling.slug },
    { outcomes: "{}" },
    { outcomes: "[1]" },
    { clobTokenIds: "not json" },
    { outcomePrices: "{broken" },
    { outcomePrices: '["1"]' },
    { version: "v2", positionIds: [String(2n ** 256n), "202"] },
    { version: "v2", positionIds: ["201", "invalid", "202"] },
    { version: "v2", positionIds: ["201"] },
  ];
  await Promise.all(
    invalid.map(async (change) => {
      await expect(
        replay({ ...detail, ...change }, sample).reads.market(detail.slug),
      ).rejects.toMatchObject(malformed);
    }),
  );
  const broken = { ...sample, markets: [selected, { ...sibling, outcomes: "[" }] };
  await expect(replay([{ ...detail, events: [broken] }]).reads.markets()).rejects.toMatchObject(
    malformed,
  );
  await expect(replay(detail, broken).reads.market(detail.slug)).rejects.toMatchObject(malformed);
  await expect(
    replay(detail, { ...sample, slug: "wrong" }).reads.market(detail.slug),
  ).rejects.toMatchObject(malformed);
  const { reads, paths } = replay();
  await expect(reads.market("../other")).rejects.toMatchObject(malformed);
  await expect(reads.event("../other")).rejects.toMatchObject(malformed);
  expect(paths).toHaveLength(0);
};

const gate = () => {
  let release: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, open: () => release() };
};

const checkInterleaving = async () => {
  const started = gate();
  const delayed = gate();
  const other = { id: "60", slug: "another-series" };
  const reads = provider(async (input) => {
    const path = new URL(String(input)).pathname;
    if (path === `/markets/slug/${selected.slug}`) {
      return Response.json(detail);
    }
    if (path === `/events/slug/${sample.slug}`) {
      started.open();
      await delayed.wait;
      return Response.json(sample);
    }
    if (path === `/markets/slug/${sibling.slug}`) {
      return Response.json({ ...sibling, events: [other] });
    }
    return Response.json({ ...sample, ...other, markets: [sibling] });
  });
  const pending = reads.market(selected.slug);
  await started.wait;
  const second = await reads.market(sibling.slug);
  delayed.open();
  await expect(pending).resolves.toMatchObject({ terms });
  expect(second.terms).toMatchObject({ rules: sibling.description, eventSlug: other.slug });

  await Promise.all(
    ["network", "timeout"].map(async (category) => {
      const timers = manualTimers();
      let requests = 0;
      const failing = provider(async (_input, init) => {
        requests += 1;
        if (requests === 1) {
          return Response.json(detail);
        }
        if (category === "network") {
          throw new TypeError("offline");
        }
        const hanging = new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        });
        await timers.fire();
        return hanging;
      }, timers.setTimer);
      await expect(failing.market(selected.slug)).rejects.toMatchObject({ category });
      expect(requests).toBe(2);
      expect(timers.armed()).toBe(0);
    }),
  );
};

const traceSteps = ["list", "search", "detail", "event", "resolve", "switch"] as const;
type TraceStep = (typeof traceSteps)[number];
type TracePick = {
  slug: string;
  conditionId: string;
  parent: string;
  expected: object | undefined;
};

/* One event order drives reads through the same controlled answers against an independently
   derived reference: each pick's terms are exactly what the venue document carries for its
   own condition — never what the implementation happens to produce. */
const traceSetup = (setup: {
  fixtures: ReadonlyArray<Fixture>;
  reference: ReadonlyArray<TracePick>;
  query: string;
}) => {
  const run = async (order: TraceStep[]) => {
    const reads = provider(fixtureFetch(setup.fixtures));
    let pick = required(setup.reference[0]);
    const check = (rows: ReadonlyArray<PolymarketMarket>) => {
      const row = required(rows.find((item) => item.conditionId === pick.conditionId));
      expect(row.slug).toBe(pick.slug);
      expect(row.terms).toStrictEqual(pick.expected);
    };
    const actions = {
      switch: () => {
        pick = required(
          setup.reference[(setup.reference.indexOf(pick) + 1) % setup.reference.length],
        );
      },
      resolve: async () => {
        const [resolution] = await reads.resolution(PICKS.closed.conditionId);
        expect(resolution).not.toHaveProperty("resolutionSource");
      },
      list: async () => check(await reads.markets()),
      search: async () => {
        const found = await reads.search(setup.query);
        check(found.flatMap((row) => row.markets));
      },
      detail: async () => check([await reads.market(pick.slug)]),
      event: async () => {
        const found = await reads.event(pick.parent);
        check(found.markets);
      },
    };
    let previous = Promise.resolve();
    for (const step of order) {
      previous = previous.then(actions[step]);
    }
    await previous;
  };
  return run;
};

const enumerateTraces = async (run: (order: TraceStep[]) => Promise<void>, numRuns: number) => {
  let orders: TraceStep[][] = [[]];
  const exhaustive: TraceStep[][] = [];
  for (let length = 1; length <= 4; length += 1) {
    orders = orders.flatMap((prefix) => traceSteps.map((step) => [...prefix, step]));
    exhaustive.push(...orders);
  }
  await Promise.all(exhaustive.map(run));
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.constantFrom(...traceSteps), { minLength: 5, maxLength: 32 }),
      run,
    ),
    { seed: 655, numRuns },
  );
};

const traceFixtures = (
  rows: ReadonlyArray<readonly [path: string, response: unknown]>,
): ReadonlyArray<Fixture> =>
  rows.map(([path, response]) => ({
    request: { method: "GET", url: `https://gamma-api.polymarket.com${path}` },
    fetchedAt: venueFetchedAt,
    response,
  }));

describe("polymarket market reads", () => {
  const markets = provider();

  it("lists events and markets with normalized fields", async () => {
    const events = await markets.events({
      closed: false,
      limit: 1,
      order: "volume",
      ascending: false,
    });
    expect(events).toHaveLength(1);
    const [event] = events;
    expect(required(event).markets.length).toBeGreaterThan(0);
    for (const market of required(event).markets) {
      expect(market.assetIds).toHaveLength(market.outcomes.length);
      expect(market.version).toBe("v1");
    }

    const list = await markets.markets({ closed: false, limit: 3 });
    expect(list.length).toBeGreaterThan(0);
    for (const market of list) {
      expect(market.conditionId).toMatch(/^0x[0-9a-f]{64}$/);
      expect(market.assetIds).toHaveLength(market.outcomes.length);
      expect(market.negRisk).toBeTypeOf("boolean");
    }
  });

  it("reads a market and event by slug", async () => {
    const primary = await markets.market(PICKS.primary.slug);
    expect(primary.slug).toBe(PICKS.primary.slug);
    expect(primary.conditionId).toBe(PICKS.primary.conditionId);
    expect(primary.assetIds[0]).toBe(PICKS.primary.assetId);
    expect(primary.version).toBe("v1");
    expect(primary.negRisk).toBe(false);
    expect(Number(primary.tickSize)).toBeGreaterThan(0);
    expect(Number(primary.minOrderSize)).toBeGreaterThan(0);

    const neg = await markets.market(PICKS.negrisk.slug);
    expect(neg.negRisk).toBe(true);

    const closed = await markets.market(PICKS.closed.slug);
    expect(closed.closed).toBe(true);

    const event = await markets.event(required(fixture("event").request.url.split("/").pop()));
    expect(event.markets.length).toBeGreaterThan(0);
  });

  it("binds rules and parent event to the selected condition", async () => {
    const [recorded] = await markets.events({
      closed: false,
      limit: 1,
      order: "volume",
      ascending: false,
    });
    const neg = await markets.market(PICKS.negrisk.slug);
    const parent = required(recorded);
    expect(parent.slug).toBe("democratic-presidential-nominee-2028");
    expect(parent.markets.length).toBeGreaterThan(1);
    expect(
      parent.markets.filter((row) => row.conditionId === PICKS.negrisk.conditionId),
    ).toMatchObject([
      { id: neg.id, slug: neg.slug, outcomes: neg.outcomes, assetIds: neg.assetIds },
    ]);
    expect(neg).toMatchObject({
      id: "559709",
      slug: PICKS.negrisk.slug,
      conditionId: PICKS.negrisk.conditionId,
      outcomes: ["Yes", "No"],
    });
    expect(neg.assetIds[0]).toBe(PICKS.negrisk.assetId);
    expect(neg).not.toHaveProperty("terms");
    expect(parent.markets.every((row) => !("terms" in row))).toBe(true);
    await expect(markets.market(PICKS.closed.slug)).resolves.not.toHaveProperty("terms");

    const { reads, paths } = replay(detail, sample, [sample], { events: [sample] }, sample, [
      { ...selected, events: [sample] },
      { ...sibling, events: [link] },
    ]);
    const market = await reads.market(selected.slug);
    expect(market).toMatchObject({ terms, outcomes: ["Yes", "No"], assetIds: ["201", "202"] });
    const events = await reads.events();
    const search = await reads.search("sample");
    for (const event of [
      required(events[0]),
      required(search[0]),
      await reads.event(sample.slug),
    ]) {
      expect(event.markets).toMatchObject([
        {
          conditionId: sibling.conditionId,
          terms: { rules: sibling.description, resolutionSource: sibling.resolutionSource },
        },
        {
          conditionId: selected.conditionId,
          terms,
          assetIds: market.assetIds,
          outcomes: market.outcomes,
        },
      ]);
    }
    const [listed, unconfirmed] = await reads.markets();
    expect(listed).toMatchObject({ terms });
    expect(unconfirmed).not.toHaveProperty("terms");
    expect(paths).toStrictEqual([
      `/markets/slug/${selected.slug}`,
      `/events/slug/${sample.slug}`,
      "/events",
      "/public-search",
      `/events/slug/${sample.slug}`,
      "/markets",
    ]);
    await checkAssociations();
    await checkFacts();
    await checkMalformed();
    await checkInterleaving();
    await checkVenuePair();
  });

  // oxlint-disable-next-line vitest/expect-expect -- asserts inside traceSetup's check
  it("keeps discovery, detail and resolution independent across selection traces", async () => {
    const recorded = fixture("market-primary").response;
    const event = fixture("event");
    const slug = required(event.request.url.split("/").pop());
    await enumerateTraces(
      traceSetup({
        reference: [
          ...sample.markets.map((row) => ({
            slug: row.slug,
            conditionId: row.conditionId,
            parent: sample.slug,
            expected: {
              rules: row.description,
              resolutionSource: row.resolutionSource,
              category: row.category,
              eventSlug: sample.slug,
            },
          })),
          { ...PICKS.primary, parent: slug, expected: undefined },
        ],
        query: "sample",
        fixtures: [
          ...FIXTURES,
          ...traceFixtures([
            [
              "/markets",
              [recorded, ...sample.markets.map((row) => ({ ...row, events: [sample] }))],
            ],
            ["/public-search?q=sample", { events: [sample, event.response] }],
            [`/events/slug/${sample.slug}`, { ...sample, markets: sample.markets.toReversed() }],
            ...sample.markets.map(
              (row) => [`/markets/slug/${row.slug}`, { ...row, events: [link] }] as const,
            ),
          ]),
        ],
      }),
      32,
    );
  }, 30_000);

  // oxlint-disable-next-line vitest/expect-expect -- asserts inside traceSetup's check
  it("keeps the same invariant across selection traces on the recorded venue pair", async () => {
    /* The same enumeration replaying the independently recorded Gamma pair, with the injected
       category (the bare negative is in the named test). The reference is read off the venue
       document itself: terms belong to the exact condition id, and a sibling strike carrying the
       same template text can never satisfy another child. The event is trimmed to four strikes
       in memory — unmodified on disk — so the 1,554-order enumeration stays cheap. */
    const strikes = required(venueEvent.markets).slice(0, 4);
    const venuePositive = withVenueCategory({ ...venueEvent, markets: strikes });
    const venueDetailPositive = (child: VenueMarket) => {
      const row = structuredClone(venueDetail);
      return withVenueCategory({
        ...row,
        id: child.id,
        slug: child.slug,
        conditionId: child.conditionId,
        outcomes: child.outcomes,
        clobTokenIds: child.clobTokenIds,
        positionIds: child.positionIds,
        description: child.description,
        resolutionSource: child.resolutionSource,
        events: [{ ...venueLink, category: venueCategory }],
      });
    };
    const venueEmbedded = {
      ...venueLink,
      category: venueCategory,
      markets: venuePositive.markets,
    };
    const recorded = fixture("market-primary").response;
    const event = fixture("event");
    const slug = required(event.request.url.split("/").pop());
    await enumerateTraces(
      traceSetup({
        reference: [
          ...strikes.map((child) => ({
            slug: child.slug,
            conditionId: child.conditionId,
            parent: venueEvent.slug,
            expected: {
              rules: venueText(child.description),
              resolutionSource: venueText(child.resolutionSource),
              category: venueCategory,
              eventSlug: venueEvent.slug,
            },
          })),
          { ...PICKS.primary, parent: slug, expected: undefined },
        ],
        query: "bitcoin",
        fixtures: [
          ...FIXTURES,
          ...traceFixtures([
            [
              "/markets",
              [
                recorded,
                ...strikes.map((child) => ({
                  ...venueDetailPositive(child),
                  events: [venueEmbedded],
                })),
              ],
            ],
            ["/public-search?q=bitcoin", { events: [venuePositive, event.response] }],
            [
              `/events/slug/${venueEvent.slug}`,
              { ...venuePositive, markets: strikes.toReversed() },
            ],
            ...strikes.map(
              (child) => [`/markets/slug/${child.slug}`, venueDetailPositive(child)] as const,
            ),
          ]),
        ],
      }),
      8,
    );
  }, 90_000);

  it("searches events only", async () => {
    const found = await markets.search(required(PICKS.primary.slug.split("-")[0]));
    for (const event of found) {
      expect(event.id).toBeTypeOf("string");
    }
  });

  it("reads books sorted bids-desc, asks-asc", async () => {
    const books = await Promise.all(
      (["primary", "negrisk"] as const).map(async (role) => ({
        role,
        book: await markets.book(PICKS[role].assetId),
      })),
    );
    for (const { role, book } of books) {
      expect(book.assetId).toBe(PICKS[role].assetId);
      expect(book.conditionId).toMatch(/^0x[0-9a-f]{64}$/);
      expect(book.version).toBe("v1");
      for (let i = 1; i < book.bids.length; i += 1) {
        expect(Number(required(book.bids[i]).price)).toBeLessThanOrEqual(
          Number(required(book.bids[i - 1]).price),
        );
      }
      for (let i = 1; i < book.asks.length; i += 1) {
        expect(Number(required(book.asks[i]).price)).toBeGreaterThanOrEqual(
          Number(required(book.asks[i - 1]).price),
        );
      }
    }
    /* The CLOB returns bids ascending / asks descending — normalization must reorder them. */
    const raw = fixture("book-primary").response as { bids: Array<{ price: string }> };
    expect(Number(raw.bids[0]?.price)).toBeLessThan(Number(raw.bids[1]?.price));
  });

  it("reads price, midpoint, fee rate and history", async () => {
    const price = await markets.price(PICKS.primary.assetId, "BUY");
    expect(Number(price)).toBeGreaterThan(0);
    const mid = await markets.midpoint(PICKS.primary.assetId);
    expect(Number(mid)).toBeGreaterThan(0);
    const fee = await markets.feeRate(PICKS.primary.assetId);
    expect(fee).toBeTypeOf("number");
    const history = await markets.history(PICKS.primary.assetId, { interval: "1w", fidelity: 60 });
    expect(history.length).toBeGreaterThan(0);
    for (const point of history) {
      expect(point.t).toBeTypeOf("number");
      expect(Number(point.p)).toBeGreaterThanOrEqual(0);
    }
  });

  it("reads clob market details with live abbreviated keys", async () => {
    const details = await markets.clobMarket(PICKS.primary.conditionId);
    expect(details.conditionId).toBe(PICKS.primary.conditionId);
    expect(details.tokens.map((t) => t.assetId)).toContain(PICKS.primary.assetId);
    expect(details.version).toBe("v1");
    expect(details.tickSize).toBe("0.001");
    expect(details.minOrderSize).toBe("5");
  });

  it("reads a resolved market's resolution row", async () => {
    const rows = await markets.resolution(PICKS.closed.conditionId);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]?.status).toBe("resolved");
    expect(rows[0]?.resolved).toBe(true);
    expect(rows[0]?.payouts).toHaveLength(2);
  });

  it("reads server time with a skew estimate", async () => {
    const { serverSeconds, skewMs } = await markets.time();
    expect(serverSeconds).toBe(fixture("time").response);
    expect(skewMs).toBe(Number(fixture("time").response) * 1000 - 1_800_000_000_000);
  });

  it("rejects an out-of-range limit before any request", async () => {
    await expect(markets.events({ limit: 101 })).rejects.toMatchObject({
      name: "PolymarketError",
      category: "invalid-input",
    });
    await expect(markets.events({ limit: 0 })).rejects.toMatchObject({ category: "invalid-input" });
  });
});

describe("polymarket http error mapping", () => {
  const respond = (init: typeof globalThis.fetch): ReturnType<typeof createPolymarketMarkets> =>
    createPolymarketMarkets(
      createPolymarketHttp({
        fetch: init,
        setTimer: () => () => undefined,
        now: () => 1_800_000_000_000,
      }),
    );

  /** A fetch that always answers `response` — async-with-await to satisfy lint. */
  const answer = (response: Response): typeof globalThis.fetch => {
    return async () => {
      await Promise.resolve();
      return response;
    };
  };

  it("maps a non-2xx with an error string to unavailable carrying it", async () => {
    const markets = respond(answer(Response.json({ error: "malformed request" }, { status: 400 })));
    await expect(markets.midpoint("1")).rejects.toMatchObject({
      name: "PolymarketError",
      category: "unavailable",
      message: expect.stringContaining("malformed request"),
    });
  });

  it("maps a non-2xx without a JSON error to unavailable", async () => {
    const markets = respond(answer(new Response("oops", { status: 503 })));
    await expect(markets.midpoint("1")).rejects.toMatchObject({ category: "unavailable" });
  });

  it("unavailable carries the status and the parsed object error body", async () => {
    const markets = respond(
      answer(Response.json({ error: "not found", extra: 7 }, { status: 404 })),
    );
    let caught: unknown;
    try {
      await markets.midpoint("1");
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({
      category: "unavailable",
      status: 404,
      body: { error: "not found", extra: 7 },
    });
  });

  it("other categories carry no status or body", async () => {
    const markets = respond(answer(new Response("<html>", { status: 200 })));
    let caught: unknown;
    try {
      await markets.midpoint("1");
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ category: "malformed" });
    /* The fields exist on the class — `unavailable` is the only category that sets them. */
    expect(caught).toMatchObject({ status: undefined, body: undefined });
  });

  it("maps a non-JSON body to malformed", async () => {
    const markets = respond(answer(new Response("<html>", { status: 200 })));
    await expect(markets.midpoint("1")).rejects.toMatchObject({ category: "malformed" });
  });

  it("maps a schema-failing body to malformed", async () => {
    const markets = respond(answer(Response.json({ mid: { nope: 1 } })));
    await expect(markets.midpoint("1")).rejects.toMatchObject({ category: "malformed" });
  });

  it("maps a fetch that throws to network", async () => {
    const markets = respond(async () => {
      await Promise.resolve();
      throw new TypeError("socket hang up");
    });
    await expect(markets.midpoint("1")).rejects.toMatchObject({ category: "network" });
  });

  it("maps a deadline miss to timeout via the injected timer", async () => {
    const timers = manualTimers();
    const http = createPolymarketHttp({
      /* Never answers on its own; rejects when the request signal aborts, like real fetch.
         The executor must run synchronously — an await first would miss a same-tick abort. */
      fetch: async (_input, init) => {
        const hanging = new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        });
        await Promise.resolve();
        return hanging;
      },
      setTimer: timers.setTimer,
      now: () => 1_800_000_000_000,
      timeoutMs: 5000,
    });
    const pending = http.request({ host: "https://x", method: "GET", path: "/t" }, z.any());
    expect(timers.armed(5000)).toBe(1);
    await timers.fire(5000);
    await expect(pending).rejects.toMatchObject({ category: "timeout" });
  });
});

describe("polymarket hostile responses", () => {
  const markets = (response: unknown): ReturnType<typeof createPolymarketMarkets> =>
    createPolymarketMarkets(
      createPolymarketHttp({
        fetch: async () => {
          await Promise.resolve();
          return typeof response === "string" ? new Response(response) : Response.json(response);
        },
        setTimer: () => () => undefined,
        now: () => 1_800_000_000_000,
      }),
    );

  /** Every path into a recorded response — the seeds for drop/replace mutations. */
  const paths = (value: unknown, prefix: string[] = []): string[][] => {
    if (typeof value !== "object" || value === null) {
      return [prefix];
    }
    const entries = Array.isArray(value)
      ? value.map((item, i) => [String(i), item] as const)
      : Object.entries(value);
    return entries.flatMap(([key, item]) => paths(item, [...prefix, key]));
  };
  const setPath = (root: Record<string, unknown>, path: string[], value: unknown): void => {
    let at = root;
    for (const key of path.slice(0, -1)) {
      const next = at[key];
      if (typeof next !== "object" || next === null) {
        return;
      }
      at = next as Record<string, unknown>;
    }
    const last = path.at(-1);
    if (last !== undefined) {
      at[last] = value;
    }
  };

  /** "normalized" | "typed" | "untyped" | "partial" — what a mangled answer produced. */
  const marketOutcome = async (body: unknown): Promise<string> => {
    try {
      const market = await markets(body).market(PICKS.primary.slug);
      /* A surviving parse must still be normalized: ids match outcomes. */
      return market.assetIds.length === market.outcomes.length ? "normalized" : "partial";
    } catch (error) {
      return error instanceof PolymarketError ? "typed" : "untyped";
    }
  };

  it("a mangled recorded market never produces an untyped throw", async () => {
    const recorded = fixture("market-primary").response;
    const allPaths = paths(recorded).filter((p) => p.length > 0);
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...allPaths), fc.jsonValue(), async (path, junk) => {
        const mangled = structuredClone(recorded) as Record<string, unknown>;
        setPath(mangled, path, junk);
        const outcome = await marketOutcome(mangled);
        expect(outcome).not.toBe("untyped");
        expect(outcome).not.toBe("partial");
      }),
    );
  });

  it("a v2 market reads assetIds from positionIds, not clobTokenIds", async () => {
    const recorded = structuredClone(fixture("market-primary").response) as Record<string, unknown>;
    recorded["version"] = "v2";
    recorded["positionIds"] = ["111", "222"];
    recorded["clobTokenIds"] = '["999", "888"]';
    const market = await markets(recorded).market(PICKS.primary.slug);
    expect(market.version).toBe("v2");
    expect(market.assetIds).toStrictEqual(["111", "222"]);
  });

  it("a mismatched asset/outcome count is malformed", async () => {
    const recorded = structuredClone(fixture("market-primary").response) as {
      clobTokenIds: string;
    };
    recorded.clobTokenIds = '["1","2","3"]';
    await expect(markets(recorded).market(PICKS.primary.slug)).rejects.toMatchObject({
      category: "malformed",
    });
  });

  it("an oversized hostile array is rejected, not held", async () => {
    const recorded = structuredClone(fixture("markets").response) as unknown[];
    const inflated = Array.from({ length: 300 }, () => recorded[0]);
    await expect(markets(inflated).markets()).rejects.toMatchObject({ category: "malformed" });
  });

  it("junk JSON is malformed", async () => {
    await expect(markets("{{{{").midpoint("1")).rejects.toMatchObject({ category: "malformed" });
  });
});
