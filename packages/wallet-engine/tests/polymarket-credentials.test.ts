import { readFileSync } from "node:fs";

/**
 * The engine-side credential store and L2 client: `l2Headers` is checked byte-for-byte against
 * every case of vectors/chains/polymarket-l2.json (the @polymarket/clob-client-v2 oracle), field
 * validation refuses out-of-bounds records before anything is written, a malformed stored row reads
 * as absent with a content-free warning, a closed session maps to `unlock-required`, and a hostile
 * server that echoes the credentials back inside an error sees them scrubbed.
 */
import { describe, expect, it } from "vite-plus/test";
import * as z from "zod/mini";

import { createPolymarketCredentials } from "../src/apps/polymarket/credentials.ts";
import type { PolymarketCredentials } from "../src/apps/polymarket/credentials.ts";
import { PolymarketError } from "../src/apps/polymarket/errors.ts";
import type { PolymarketHttp } from "../src/apps/polymarket/http.ts";
import { createPolymarketL2, l2Headers } from "../src/apps/polymarket/l2.ts";
import { createAppStorage } from "../src/apps/storage.ts";
import type { AppGroup } from "../src/apps/types.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";
import type { EngineStore } from "../src/store/port.ts";

const OWNER = "0x9858EfFD232B4033E47d90003D41EC34EcaEda94" as const;
const API = {
  apiKey: "7b1e2d60-6f9a-4dd7-8f3e-21b8f94c77a2",
  secret: "lqe4ydrr/A0eL0BRYnOElaa3yNnq+wwdLj9QYXKDlKU=",
  passphrase: "test-passphrase-1",
} as const;
const GROUP: AppGroup = { walletId: "wallet-a", groupIndex: 0 };

const VECTORS = JSON.parse(
  readFileSync(new URL("../../../vectors/chains/polymarket-l2.json", import.meta.url), "utf8"),
) as {
  account: `0x${string}`;
  cases: ReadonlyArray<{
    name: string;
    apiKey: string;
    secret: string;
    passphrase: string;
    timestamp: number;
    method: string;
    path: string;
    body?: string;
    headers: Record<string, string>;
  }>;
};

const vectorInput = (c: (typeof VECTORS.cases)[number]): Parameters<typeof l2Headers>[1] => ({
  method: c.method,
  path: c.path,
  ...(c.body === undefined ? {} : { body: c.body }),
  timestamp: c.timestamp,
});

const asPolymarketError = (thrown: unknown): PolymarketError => {
  if (!(thrown instanceof PolymarketError)) {
    throw new TypeError("expected a PolymarketError");
  }
  return thrown;
};

const warns: string[] = [];
const logger = { warn: (message: string) => warns.push(message) };

const store = (session: () => EngineStore | undefined) =>
  createPolymarketCredentials({ storage: createAppStorage("polymarket", session), logger });

/** A fetch-counting http stub — `time` answers zero skew, `request` records the headers sent. */
const http = (
  respond: (req: {
    method: string;
    path: string;
    headers: Readonly<Record<string, string>>;
    body?: string;
  }) => unknown,
): { http: PolymarketHttp; seen: Array<Readonly<Record<string, string>>> } => {
  const seen: Array<Readonly<Record<string, string>>> = [];
  const stub: PolymarketHttp = {
    request: async (input, schema) => {
      await Promise.resolve();
      seen.push(input.headers ?? {});
      const parsed = schema.safeParse(
        respond({
          method: input.method,
          path: input.path,
          headers: input.headers ?? {},
          ...(input.body === undefined ? {} : { body: input.body }),
        }),
      );
      if (!parsed.success) {
        throw new Error("stub schema parse failed");
      }
      return parsed.data;
    },
    time: async () => {
      await Promise.resolve();
      return { serverSeconds: Math.floor(Date.now() / 1000), skewMs: 0 };
    },
  };
  return { http: stub, seen };
};

describe("polymarket l2Headers — fixed vectors", () => {
  it.each(VECTORS.cases)("matches the oracle — $name", (c) => {
    const headers = l2Headers(
      { owner: VECTORS.account, apiKey: c.apiKey, secret: c.secret, passphrase: c.passphrase },
      vectorInput(c),
    );
    expect({ ...headers }).toStrictEqual(c.headers);
  });
});

describe("polymarket credential store", () => {
  it("round-trips a valid record and lowercases the api key", async () => {
    const memory = createMemoryEngineStore();
    const credentials = store(() => memory);
    await credentials.put(GROUP, { owner: OWNER, ...API, apiKey: API.apiKey.toUpperCase() });
    await expect(credentials.get(GROUP)).resolves.toStrictEqual({ owner: OWNER, ...API });
  });

  it.each([
    ["api key", { ...API, apiKey: "not-a-uuid" }],
    ["secret alphabet", { ...API, secret: "!!!not-base64!!!" }],
    ["secret too short", { ...API, secret: "aGk=" }],
    ["secret too long", { ...API, secret: Buffer.alloc(65).toString("base64") }],
    ["passphrase empty", { ...API, passphrase: "" }],
    ["passphrase non-ascii", { ...API, passphrase: "päss" }],
    ["owner", { ...API, owner: "0x1234" }],
  ])("put refuses a malformed %s without writing", async (_label, value) => {
    const memory = createMemoryEngineStore();
    const credentials = store(() => memory);
    /* The table widens `owner` to string — the rows exist precisely to be refused at runtime. */
    const record = { owner: OWNER, ...value } as PolymarketCredentials;
    await expect(credentials.put(GROUP, record)).rejects.toMatchObject({
      category: "malformed",
    });
    await expect(credentials.get(GROUP)).resolves.toBeUndefined();
  });

  it("a malformed stored row reads as absent and warns without its content", async () => {
    const memory = createMemoryEngineStore();
    await memory
      .collection("apps.polymarket")
      .put(
        `${GROUP.walletId}/${GROUP.groupIndex}/eip155:137`,
        new TextEncoder().encode(JSON.stringify({ owner: OWNER, apiKey: "x", extra: true })),
      );
    const credentials = store(() => memory);
    const before = warns.length;
    await expect(credentials.get(GROUP)).resolves.toBeUndefined();
    expect(warns).toHaveLength(before + 1);
    expect(warns.at(-1)).not.toContain("x");
    expect(warns.at(-1)).not.toContain(OWNER);
  });

  it("a stored row with an extra key reads as absent even when every field is valid", async () => {
    const memory = createMemoryEngineStore();
    await memory
      .collection("apps.polymarket")
      .put(
        `${GROUP.walletId}/${GROUP.groupIndex}/eip155:137`,
        new TextEncoder().encode(JSON.stringify({ owner: OWNER, ...API, extra: true })),
      );
    const credentials = store(() => memory);
    const before = warns.length;
    await expect(credentials.get(GROUP)).resolves.toBeUndefined();
    expect(warns).toHaveLength(before + 1);
  });

  // @spec WE-PM-REVOKE
  it.each([
    { phase: "api-key", revision: "invalid" },
    { phase: "api-key", revision: `0x${"ab".repeat(16)}`, extra: true },
    { phase: "revoked", revision: `0x${"ab".repeat(16)}` },
  ])("preserves malformed $phase cancellation evidence (%#)", async (marker) => {
    const memory = createMemoryEngineStore();
    const storage = createAppStorage("polymarket", () => memory);
    const raw = new TextEncoder().encode(
      JSON.stringify({ operation: `0x${"cd".repeat(16)}`, ...marker }),
    );
    await storage.put(GROUP, "eip155:137", raw);
    await expect(store(() => memory).snapshot(GROUP)).rejects.toMatchObject({
      category: "malformed",
    });
    await expect(storage.get(GROUP, "eip155:137")).resolves.toStrictEqual(raw);
  });

  const owner = { phase: "api-key", operation: `0x${"ab".repeat(16)}` } as const;
  const deletionRace = async (
    outcome: "confirm" | "changed phase" | "changed owner" | "invalidated" | "unchanged" | "reset",
  ) => {
    const memory = createMemoryEngineStore();
    const storage = createAppStorage("polymarket", () => memory);
    const competitor = store(() => memory);
    const marker = await competitor.transition(GROUP, await competitor.snapshot(GROUP), owner);
    let winner = marker;
    let writes = 0;
    const credentials = createPolymarketCredentials({
      logger,
      storage: {
        ...storage,
        compareExchange: async (group, name, expected, next) => {
          writes += 1;
          if (writes <= 16) {
            // Revisions are opaque, not ordered. Cross the full-width wrap in the middle.
            const revision = `0x${BigInt.asUintN(128, BigInt(writes - 8))
              .toString(16)
              .padStart(32, "0")}`;
            winner = await competitor.transition(group, winner, { ...owner, revision });
          } else if (writes === 17) {
            if (outcome === "changed phase") {
              winner = await competitor.transition(group, winner, { ...owner, phase: "local" });
            } else if (outcome === "changed owner") {
              winner = await competitor.transition(group, winner, {
                ...owner,
                operation: `0x${"cd".repeat(16)}`,
                revision: `0x${"ef".repeat(16)}`,
              });
            } else if (outcome === "reset") {
              winner = await competitor.transition(group, winner, owner);
            } else if (outcome === "unchanged") {
              return false;
            }
          }
          return storage.compareExchange(group, name, expected, next);
        },
      },
    });
    let notifications = 0;
    const unsubscribe = credentials.onChange(() => {
      notifications += 1;
    });
    const confirmation = credentials
      .confirmDeletion(GROUP, marker, () => {
        if (outcome === "invalidated" && writes === 16) {
          throw new Error("invalidated");
        }
      })
      .finally(unsubscribe);
    return {
      confirmation,
      read: async () => competitor.snapshot(GROUP),
      winner: () => winner,
      notifications: () => notifications,
    };
  };

  // @spec WE-PM-REVOKE
  it("commits one confirmation across sixteen cancellation fences", async () => {
    const race = await deletionRace("confirm");
    await race.confirmation;
    const persisted = await race.read();
    expect(persisted.revocation).toStrictEqual({ ...owner, phase: "approvals" });
    expect(race.notifications()).toBe(1);
  });

  // @spec WE-PM-REVOKE
  it.each([
    ["changed phase", { category: "busy" }],
    ["changed owner", { category: "busy" }],
    ["unchanged", { category: "busy" }],
    ["reset", { category: "busy" }],
    ["invalidated", { message: "invalidated" }],
  ] as const)("stops confirmation after repeated cancellation (%s)", async (outcome, error) => {
    const race = await deletionRace(outcome);
    await expect(race.confirmation).rejects.toMatchObject(error);
    await expect(race.read()).resolves.toStrictEqual(race.winner());
    expect(race.notifications()).toBe(0);
  });

  it("a closed session maps every method to unlock-required", async () => {
    const credentials = store(() => undefined);
    await expect(credentials.get(GROUP)).rejects.toMatchObject({
      category: "unlock-required",
    });
    await expect(credentials.put(GROUP, { owner: OWNER, ...API })).rejects.toMatchObject({
      category: "unlock-required",
    });
    await expect(credentials.delete(GROUP)).rejects.toMatchObject({
      category: "unlock-required",
    });
    await expect(credentials.groups()).rejects.toMatchObject({ category: "unlock-required" });
  });

  it("groups lists each seeded group once", async () => {
    const memory = createMemoryEngineStore();
    const credentials = store(() => memory);
    await credentials.put(GROUP, { owner: OWNER, ...API });
    await credentials.put({ walletId: "wallet-a", groupIndex: 3 }, { owner: OWNER, ...API });
    await credentials.put({ walletId: "wallet-b", groupIndex: 0 }, { owner: OWNER, ...API });
    await expect(credentials.groups()).resolves.toStrictEqual([
      GROUP,
      { walletId: "wallet-a", groupIndex: 3 },
      { walletId: "wallet-b", groupIndex: 0 },
    ]);
  });
});

describe("polymarket l2 — request order", () => {
  const l2 = (session: () => EngineStore | undefined, seen: PolymarketHttp) =>
    createPolymarketL2({
      http: seen,
      credentials: store(session),
      signerOf: async () => {
        await Promise.resolve();
        return OWNER;
      },
      now: () => Date.now(),
    });

  it("missing credentials refuse not-enabled before any request", async () => {
    const memory = createMemoryEngineStore();
    const { http: stub, seen } = http(() => ({}));
    const client = l2(() => memory, stub);
    await expect(
      client.request(GROUP, { method: "GET", path: "/data/orders" }, z.looseObject({})),
    ).rejects.toMatchObject({ category: "not-enabled" });
    expect(seen).toHaveLength(0);
  });

  it("a stored owner that is not the group's signer refuses not-enabled", async () => {
    const memory = createMemoryEngineStore();
    const credentials = store(() => memory);
    await credentials.put(GROUP, {
      owner: "0x0000000000000000000000000000000000000001",
      ...API,
    });
    const { http: stub, seen } = http(() => ({}));
    const client = createPolymarketL2({
      http: stub,
      credentials,
      signerOf: async () => {
        await Promise.resolve();
        return OWNER;
      },
      now: () => Date.now(),
    });
    await expect(
      client.request(GROUP, { method: "GET", path: "/data/orders" }, z.looseObject({})),
    ).rejects.toMatchObject({ category: "not-enabled" });
    expect(seen).toHaveLength(0);
  });

  it("a locked vault refuses unlock-required before any request", async () => {
    const { http: stub, seen } = http(() => ({}));
    const client = l2(() => undefined, stub);
    await expect(
      client.request(GROUP, { method: "GET", path: "/data/orders" }, z.looseObject({})),
    ).rejects.toMatchObject({ category: "unlock-required" });
    expect(seen).toHaveLength(0);
  });

  it("a hostile error echoing the credentials is scrubbed of all three values", async () => {
    const memory = createMemoryEngineStore();
    const credentials = store(() => memory);
    await credentials.put(GROUP, { owner: OWNER, ...API });
    const echo = { error: API.apiKey, detail: API.secret, hint: API.passphrase };
    const stub: PolymarketHttp = {
      request: async () => {
        await Promise.resolve();
        throw new PolymarketError("unavailable", `the CLOB answered 500: ${API.secret}`, {
          status: 500,
          body: echo,
          cause: new Error(`transport said ${API.passphrase}`),
        });
      },
      time: async () => {
        await Promise.resolve();
        return { serverSeconds: Math.floor(Date.now() / 1000), skewMs: 0 };
      },
    };
    const client = createPolymarketL2({
      http: stub,
      credentials,
      signerOf: async () => {
        await Promise.resolve();
        return OWNER;
      },
      now: () => Date.now(),
    });
    const thrown = await client
      .request(GROUP, { method: "GET", path: "/data/orders" }, z.looseObject({}))
      // oxlint-disable-next-line promise/prefer-catch -- the success throw is the expected-request-failure assertion and must not reach the rejection handler
      .then(
        () => {
          throw new Error("expected a throw");
        },
        (error: unknown) => error,
      );
    const error = asPolymarketError(thrown);
    expect(error.category).toBe("unavailable");
    expect(error.status).toBe(500);
    expect(error.body).toBeUndefined();
    expect(error.cause).toBeUndefined();
    const haystack = `${error.message} ${String(error)}`;
    for (const secret of [API.apiKey, API.secret, API.passphrase]) {
      expect(haystack).not.toContain(secret);
    }
    expect(error.message).toContain("[redacted]");
  });

  it.each([
    [
      "body",
      new PolymarketError("unavailable", "the CLOB answered 500", {
        status: 500,
        body: { error: API.apiKey, detail: API.secret, hint: API.passphrase },
      }),
    ],
    [
      "cause chain",
      new PolymarketError("unavailable", "the CLOB answered 502", {
        status: 502,
        cause: new Error(`reflected ${API.secret}`),
      }),
    ],
  ])(
    "a hostile error leaking the credentials only through its %s is still scrubbed",
    async (_label, error) => {
      const memory = createMemoryEngineStore();
      const credentials = store(() => memory);
      await credentials.put(GROUP, { owner: OWNER, ...API });
      const stub: PolymarketHttp = {
        request: async () => {
          await Promise.resolve();
          throw error;
        },
        time: async () => {
          await Promise.resolve();
          return { serverSeconds: Math.floor(Date.now() / 1000), skewMs: 0 };
        },
      };
      const client = createPolymarketL2({
        http: stub,
        credentials,
        signerOf: async () => {
          await Promise.resolve();
          return OWNER;
        },
        now: () => Date.now(),
      });
      const thrown = await client
        .request(GROUP, { method: "GET", path: "/data/orders" }, z.looseObject({}))
        // oxlint-disable-next-line promise/prefer-catch -- the success throw is the expected-request-failure assertion and must not reach the rejection handler
        .then(
          () => {
            throw new Error("expected a throw");
          },
          (thrownError: unknown) => thrownError,
        );
      const scrubbed = asPolymarketError(thrown);
      expect(scrubbed.body).toBeUndefined();
      expect(scrubbed.cause).toBeUndefined();
      const haystack = `${scrubbed.message} ${String(scrubbed)}`;
      for (const secret of [API.apiKey, API.secret, API.passphrase]) {
        expect(haystack).not.toContain(secret);
      }
    },
  );

  it("a clean error passes through untouched", async () => {
    const memory = createMemoryEngineStore();
    const credentials = store(() => memory);
    await credentials.put(GROUP, { owner: OWNER, ...API });
    const clean = new PolymarketError("unavailable", "the CLOB answered 502", { status: 502 });
    const stub: PolymarketHttp = {
      request: async () => {
        await Promise.resolve();
        throw clean;
      },
      time: async () => {
        await Promise.resolve();
        return { serverSeconds: Math.floor(Date.now() / 1000), skewMs: 0 };
      },
    };
    const client = createPolymarketL2({
      http: stub,
      credentials,
      signerOf: async () => {
        await Promise.resolve();
        return OWNER;
      },
      now: () => Date.now(),
    });
    await expect(
      client.request(GROUP, { method: "GET", path: "/data/orders" }, z.looseObject({})),
    ).rejects.toBe(clean);
  });
});
