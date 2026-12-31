import * as fc from "fast-check";
import { describe, expect, test } from "vite-plus/test";

import type { Event } from "@qntx/nostr";
import type { NostrKeyRef } from "@qntx/wallet";
import type { WalletSigner } from "@qntx/wallet/nostr";

import type { ConnectionSession, NostrPolicy } from "../src/connect/controller.ts";
import { FORBIDDEN_NOSTR_KINDS, Nip07Handler } from "../src/connect/nip07.ts";
import type { Nip07HandlerOptions } from "../src/connect/nip07.ts";
import type { NostrSignResult, PendingRequest } from "../src/requests/controller.ts";
import { miniAppKey } from "../src/requests/types.ts";
import type { MiniAppOrigin } from "../src/requests/types.ts";

const ORIGIN = "https://dapp.example";
const MINIAPP_ORIGIN: MiniAppOrigin = {
  kind: "miniapp",
  origin: miniAppKey(ORIGIN),
  url: ORIGIN,
  listed: true,
};
const EXPECTED_FORBIDDEN_KINDS = [
  4, 62, 443, 444, 445, 4454, 4455, 7374, 7375, 7376, 10044, 13194, 17375, 22242, 23194, 23195,
  23196, 23197, 24133, 27235, 27236, 30443,
];
const EXPECTED_MINIAPP_ALWAYS_ASK_KINDS = [
  0, 3, 5, 13, 14, 15, 1059, 1984, 10000, 19999, 21059, 28934, 28935, 28936, 30000, 30009, 30015,
  30030, 30063, 30509, 31989, 31990, 32267, 35128, 35129, 35130, 35131, 39000, 39001, 39002, 39003,
  39089,
];
const isExpectedMiniAppAlwaysAsk = (kind: number): boolean =>
  [
    0, 3, 5, 13, 14, 15, 1059, 1984, 21059, 28934, 28935, 28936, 30015, 30030, 30063, 30509, 31989,
    31990, 32267, 35128, 35129, 35130, 35131, 39000, 39001, 39002, 39003, 39089,
  ].includes(kind) ||
  (kind >= 10_000 && kind <= 19_999) ||
  (kind >= 30_000 && kind <= 30_009);
const expectedMiniAppOutcome = (kind: number) =>
  EXPECTED_FORBIDDEN_KINDS.includes(kind) || kind === 24242
    ? { ok: false, code: 4100 }
    : { ok: true, id: "e1", pipeline: isExpectedMiniAppAlwaysAsk(kind) };
const VALID_BLOSSOM_HASH = "11".repeat(32);
const VALID_BLOSSOM_TAGS: ReadonlyArray<ReadonlyArray<string>> = [
  ["t", "upload"],
  ["expiration", "1767225600"],
  ["x", VALID_BLOSSOM_HASH],
];
const REF: NostrKeyRef = { kind: "derived", walletId: "w", index: 0 };
const PUBKEY = "aa".repeat(32);

const EVENT: Event = {
  id: "e1",
  sig: "s",
  pubkey: PUBKEY,
  kind: 1,
  content: "hi",
  created_at: 1,
  tags: [],
};

const testSigner = (signed: Event, calls?: string[]): WalletSigner => ({
  unwrapGiftWraps: async () => Promise.resolve([]),
  getPublicKey: async () => Promise.resolve(PUBKEY),
  signEvent: async () => {
    calls?.push("signEvent");
    return Promise.resolve(signed);
  },
  nip04Encrypt: async () => {
    calls?.push("nip04Encrypt");
    return Promise.resolve("c04");
  },
  nip04Decrypt: async () => {
    calls?.push("nip04Decrypt");
    return Promise.resolve("p04");
  },
  nip44Encrypt: async () => {
    calls?.push("nip44Encrypt");
    return Promise.resolve("c44");
  },
  nip44Decrypt: async () => {
    calls?.push("nip44Decrypt");
    return Promise.resolve("p44");
  },
});

type Connections = Nip07HandlerOptions["connections"];
type Requests = Nip07HandlerOptions["requests"];

const session = (policy: NostrPolicy | undefined): ConnectionSession => ({
  id: "s1",
  origin: { kind: "browser", origin: ORIGIN },
  scopes: {
    nostr: { accounts: [`nostr:${PUBKEY}`], methods: ["signEvent"], notifications: [] },
  },
  currentNetwork: "",
  ...(policy === undefined ? {} : { nostrPolicy: policy }),
  createdAt: 0,
  lastUsedAt: 0,
});

type Rig = { handler: Nip07Handler; approved: string[]; signerCalls: string[] };

const rig = (
  opts: { policy?: NostrPolicy; identity?: NostrKeyRef | undefined; connected?: boolean } = {},
): Rig => {
  const approved: string[] = [];
  const signerCalls: string[] = [];
  const connected = opts.connected !== false;
  const identity = "identity" in opts ? opts.identity : REF;
  const connections: Connections = {
    checkOrigin: (origin) => (typeof origin === "string" ? { kind: "browser", origin } : origin),
    authorize: () => session(opts.policy),
    session: () => (connected ? session(opts.policy) : undefined),
    nostrIdentity: () =>
      connected && identity !== undefined ? { ref: identity, pubkey: PUBKEY } : undefined,
    nostrPolicy: () => opts.policy,
    request: async () => Promise.resolve(session(opts.policy)),
    touch: async () => Promise.resolve(),
  };
  const requests: Requests = {
    prepare: async () => {
      const id = `req-${approved.length}`;
      approved.push(id);
      return Promise.resolve({ id } as PendingRequest);
    },
    outcome: async () => Promise.resolve({ kind: "nostr.event", event: EVENT } as NostrSignResult),
  };
  return {
    handler: new Nip07Handler({
      connections,
      requests,
      signerFor: () => testSigner(EVENT, signerCalls),
    }),
    approved,
    signerCalls,
  };
};

const unsigned = (over: Record<string, unknown> = {}): ReadonlyArray<Record<string, unknown>> => [
  { kind: 1, content: "hi", created_at: 1, tags: [], ...over },
];

describe("Nip07Handler", () => {
  test("getPublicKey returns the session's identity pubkey", async () => {
    const { handler } = rig();
    await expect(handler.handle(ORIGIN, { method: "getPublicKey" })).resolves.toBe(PUBKEY);
  });

  test("no active identity → 4100", async () => {
    const { handler } = rig({ identity: undefined });
    await expect(handler.handle(ORIGIN, { method: "getPublicKey" })).rejects.toMatchObject({
      code: 4100,
    });
  });

  test("policy 'always' signs a non-forced kind directly", async () => {
    const { handler, approved } = rig({ policy: { signing: "always", decrypt: false } });
    await expect(
      handler.handle(ORIGIN, { method: "signEvent", params: unsigned() }),
    ).resolves.toMatchObject({ id: "e1" });
    expect(approved).toHaveLength(0);
  });

  test("policy 'ask' goes through the pipeline", async () => {
    const { handler, approved } = rig({ policy: { signing: "ask", decrypt: false } });
    await expect(
      handler.handle(ORIGIN, { method: "signEvent", params: unsigned() }),
    ).resolves.toMatchObject({ id: "e1" });
    expect(approved).toHaveLength(1);
  });

  test("policy {kinds:[1]} signs kind-1 directly and a non-listed kind via the pipeline", async () => {
    const { handler, approved } = rig({ policy: { signing: { kinds: [1] }, decrypt: false } });
    await handler.handle(ORIGIN, { method: "signEvent", params: unsigned() });
    await handler.handle(ORIGIN, { method: "signEvent", params: unsigned({ kind: 42 }) });
    expect(approved).toHaveLength(1);
  });

  test.each([
    [0],
    [3],
    [5],
    [10002],
    [10000],
    [10019],
    [19999],
    [20000],
    [22242],
    [24133],
    [27235],
    [29999],
    [30000],
    [30078],
  ])("forced-confirm kind %i always uses the pipeline", async (kind) => {
    const { handler, approved } = rig({ policy: { signing: "always", decrypt: false } });
    await handler.handle(ORIGIN, { method: "signEvent", params: unsigned({ kind }) });
    expect(approved).toHaveLength(1);
  });

  test.each([[1], [7], [9734], [9999], [40000]])(
    "policy 'always' signs regular kind %i directly",
    async (kind) => {
      const { handler, approved } = rig({ policy: { signing: "always", decrypt: false } });
      await handler.handle(ORIGIN, { method: "signEvent", params: unsigned({ kind }) });
      expect(approved).toHaveLength(0);
    },
  );

  test("a page-supplied pubkey that mismatches the identity → -32602", async () => {
    const { handler } = rig();
    await expect(
      handler.handle(ORIGIN, {
        method: "signEvent",
        params: unsigned({ pubkey: "bb".repeat(32) }),
      }),
    ).rejects.toMatchObject({ code: -32602 });
  });

  test("decrypt needs nostrPolicy.decrypt → 4100 without the grant", async () => {
    const { handler } = rig({ policy: { signing: "always", decrypt: false } });
    await expect(
      handler.handle(ORIGIN, { method: "nip04.decrypt", params: ["peer", "cipher"] }),
    ).rejects.toMatchObject({ code: 4100 });
  });

  test("decrypt succeeds with the grant", async () => {
    const { handler } = rig({ policy: { signing: "always", decrypt: true } });
    await expect(
      handler.handle(ORIGIN, { method: "nip44.decrypt", params: ["peer", "cipher"] }),
    ).resolves.toBe("p44");
  });

  test("browser callers retain nip04 access when authorized", async () => {
    const { handler } = rig({ policy: { signing: "always", decrypt: true } });
    await expect(
      handler.handle(ORIGIN, { method: "nip04.encrypt", params: ["peer", "plain"] }),
    ).resolves.toBe("c04");
    await expect(
      handler.handle(ORIGIN, { method: "nip04.decrypt", params: ["peer", "cipher"] }),
    ).resolves.toBe("p04");
  });

  test("miniapp callers are denied nip04.encrypt and nip04.decrypt with 4200", async () => {
    const { handler, signerCalls } = rig({ policy: { signing: "always", decrypt: true } });
    await expect(
      handler.handle(MINIAPP_ORIGIN, { method: "nip04.encrypt", params: ["peer", "plain"] }),
    ).rejects.toMatchObject({ code: 4200 });
    await expect(
      handler.handle(MINIAPP_ORIGIN, { method: "nip04.decrypt", params: ["peer", "cipher"] }),
    ).rejects.toMatchObject({ code: 4200 });
    expect(signerCalls).toStrictEqual([]);
  });

  test("exports all 22 canonical FORBIDDEN_NOSTR_KINDS", () => {
    expect([...FORBIDDEN_NOSTR_KINDS]).toStrictEqual(EXPECTED_FORBIDDEN_KINDS);
  });

  test.each(EXPECTED_FORBIDDEN_KINDS)(
    "miniapp signEvent denies forbidden kind %i with 4100",
    async (kind) => {
      for (const policy of [
        { signing: "always" as const, decrypt: true },
        { signing: { kinds: EXPECTED_FORBIDDEN_KINDS }, decrypt: true },
      ]) {
        const { handler, approved, signerCalls } = rig({ policy });
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential policy checks
        await expect(
          handler.handle(MINIAPP_ORIGIN, {
            method: "signEvent",
            params: { kind, content: "hi", created_at: 1, tags: [] },
          }),
        ).rejects.toMatchObject({ code: 4100 });
        expect(approved).toHaveLength(0);
        expect(signerCalls).toStrictEqual([]);
      }
    },
  );

  test.each([
    ["empty tags", []],
    [
      "delete action",
      [
        ["t", "delete"],
        ["expiration", "1767225600"],
        ["x", VALID_BLOSSOM_HASH],
      ],
    ],
    [
      "list action",
      [
        ["t", "list"],
        ["expiration", "1767225600"],
        ["x", VALID_BLOSSOM_HASH],
      ],
    ],
    [
      "get action",
      [
        ["t", "get"],
        ["expiration", "1767225600"],
        ["x", VALID_BLOSSOM_HASH],
      ],
    ],
    [
      "multi-t smuggling",
      [
        ["t", "upload"],
        ["t", "delete"],
        ["expiration", "1767225600"],
        ["x", VALID_BLOSSOM_HASH],
      ],
    ],
    [
      "duplicate t upload",
      [
        ["t", "upload"],
        ["t", "upload"],
        ["expiration", "1767225600"],
        ["x", VALID_BLOSSOM_HASH],
      ],
    ],
    [
      "extra element in t",
      [
        ["t", "upload", "extra"],
        ["expiration", "1767225600"],
        ["x", VALID_BLOSSOM_HASH],
      ],
    ],
    [
      "missing expiration",
      [
        ["t", "upload"],
        ["x", VALID_BLOSSOM_HASH],
      ],
    ],
    [
      "non-digit expiration",
      [
        ["t", "upload"],
        ["expiration", "abc"],
        ["x", VALID_BLOSSOM_HASH],
      ],
    ],
    [
      "duplicate expiration",
      [
        ["t", "upload"],
        ["expiration", "1767225600"],
        ["expiration", "1767225601"],
        ["x", VALID_BLOSSOM_HASH],
      ],
    ],
    [
      "extra element in expiration",
      [
        ["t", "upload"],
        ["expiration", "1767225600", "extra"],
        ["x", VALID_BLOSSOM_HASH],
      ],
    ],
    [
      "missing x",
      [
        ["t", "upload"],
        ["expiration", "1767225600"],
      ],
    ],
    [
      "uppercase x",
      [
        ["t", "upload"],
        ["expiration", "1767225600"],
        ["x", "AA".repeat(32)],
      ],
    ],
    [
      "extra element in x",
      [
        ["t", "upload"],
        ["expiration", "1767225600"],
        ["x", VALID_BLOSSOM_HASH, "extra"],
      ],
    ],
  ])("miniapp signEvent rejects invalid Blossom 24242 (%s) with 4100", async (_label, tags) => {
    const { handler, approved, signerCalls } = rig({
      policy: { signing: "always", decrypt: true },
    });
    await expect(
      handler.handle(MINIAPP_ORIGIN, {
        method: "signEvent",
        params: { kind: 24242, content: "upload avatar.png", created_at: 1, tags },
      }),
    ).rejects.toMatchObject({ code: 4100 });
    expect(approved).toHaveLength(0);
    expect(signerCalls).toStrictEqual([]);
  });

  test("miniapp signEvent always asks for valid Blossom 24242 uploads", async () => {
    for (const tags of [
      VALID_BLOSSOM_TAGS,
      [...VALID_BLOSSOM_TAGS, ["x", "22".repeat(32)], ["server", "https://blossom.example"]],
    ]) {
      const { handler, approved, signerCalls } = rig({
        policy: { signing: "always", decrypt: true },
      });
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential tag checks
      await expect(
        handler.handle(MINIAPP_ORIGIN, {
          method: "signEvent",
          params: { kind: 24242, content: "upload", created_at: 1, tags },
        }),
      ).resolves.toMatchObject({ id: "e1" });
      expect(approved).toHaveLength(1);
      expect(signerCalls).toStrictEqual([]);
    }
  });

  test.each(EXPECTED_MINIAPP_ALWAYS_ASK_KINDS)(
    "miniapp signEvent forces confirmation on surgical always-ask kind %i",
    async (kind) => {
      for (const policy of [
        { signing: "always" as const, decrypt: true },
        { signing: { kinds: [kind] }, decrypt: true },
      ]) {
        const { handler, approved, signerCalls } = rig({ policy });
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential policy checks
        await expect(
          handler.handle(MINIAPP_ORIGIN, {
            method: "signEvent",
            params: { kind, content: "hi", created_at: 1, tags: [] },
          }),
        ).resolves.toMatchObject({ id: "e1" });
        expect(approved).toHaveLength(1);
        expect(signerCalls).toStrictEqual([]);
      }
    },
  );

  test.each([30078, 25050, 25055, 30023, 30024, 30315, 31922, 23333])(
    "miniapp signEvent honors ask-once grants on kind %i",
    async (kind) => {
      const granted = rig({ policy: { signing: { kinds: [kind] }, decrypt: true } });
      await expect(
        granted.handler.handle(MINIAPP_ORIGIN, {
          method: "signEvent",
          params: { kind, content: "hi", created_at: 1, tags: [] },
        }),
      ).resolves.toMatchObject({ id: "e1" });
      expect(granted.approved).toHaveLength(0);
      expect(granted.signerCalls).toStrictEqual(["signEvent"]);

      const ask = rig({ policy: { signing: "ask", decrypt: true } });
      await expect(
        ask.handler.handle(MINIAPP_ORIGIN, {
          method: "signEvent",
          params: { kind, content: "hi", created_at: 1, tags: [] },
        }),
      ).resolves.toMatchObject({ id: "e1" });
      expect(ask.approved).toHaveLength(1);
      expect(ask.signerCalls).toStrictEqual([]);
    },
  );

  test("browser DApp confirmation rules stay unchanged", async () => {
    for (const kind of [30078, 25050]) {
      const { handler, approved, signerCalls } = rig({
        policy: { signing: "always", decrypt: false },
      });
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential kind checks
      await handler.handle(ORIGIN, { method: "signEvent", params: unsigned({ kind }) });
      expect(approved).toHaveLength(1);
      expect(signerCalls).toStrictEqual([]);
    }
    const dm = rig({ policy: { signing: "always", decrypt: false } });
    await dm.handler.handle(ORIGIN, { method: "signEvent", params: unsigned({ kind: 13 }) });
    expect(dm.approved).toHaveLength(0);
    expect(dm.signerCalls).toStrictEqual(["signEvent"]);
  });

  test("unknown and unimplemented nostr methods reject with 4200", async () => {
    for (const caller of [MINIAPP_ORIGIN, ORIGIN]) {
      for (const method of ["nip98Auth", "publishEvent", "unknownMethod"]) {
        const { handler } = rig({ policy: { signing: "always", decrypt: true } });
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential method checks
        await expect(handler.handle(caller, { method })).rejects.toMatchObject({ code: 4200 });
      }
    }
  });

  test("miniapp signEvent matches forbidden, Blossom 24242, and always-ask policy", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 0, max: 65_535 }), async (kind) => {
        const { handler, approved } = rig({ policy: { signing: "always", decrypt: true } });
        let outcome:
          | { ok: true; id: string; pipeline: boolean }
          | { ok: false; code: number | undefined };
        try {
          const event = (await handler.handle(MINIAPP_ORIGIN, {
            method: "signEvent",
            params: { kind, content: "hi", created_at: 1, tags: [] },
          })) as { id: string };
          outcome = { ok: true, id: event.id, pipeline: approved.length === 1 };
        } catch (error: unknown) {
          outcome = { ok: false, code: (error as { code?: number }).code };
        }
        expect(outcome).toStrictEqual(expectedMiniAppOutcome(kind));
      }),
      { numRuns: 100 },
    );
  });

  test("browser callers still reach the pipeline for kinds 22242, 24133 and 27235", async () => {
    for (const kind of [22242, 24133, 27235]) {
      const { handler, approved } = rig({ policy: { signing: "always", decrypt: true } });
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential kind checks
      await expect(
        handler.handle(ORIGIN, { method: "signEvent", params: unsigned({ kind }) }),
      ).resolves.toMatchObject({ id: "e1" });
      expect(approved).toHaveLength(1);
    }
  });

  test("miniapp Nostr wire shapes match @qntx/miniapp", async () => {
    const { handler } = rig({ policy: { signing: "always", decrypt: true } });
    await expect(handler.handle(MINIAPP_ORIGIN, { method: "getPublicKey" })).resolves.toBe(PUBKEY);
    await expect(
      handler.handle(MINIAPP_ORIGIN, {
        method: "signEvent",
        params: { kind: 1, content: "hi", created_at: 1, tags: [] },
      }),
    ).resolves.toMatchObject({ id: "e1" });
    await expect(
      handler.handle(MINIAPP_ORIGIN, { method: "nip44.encrypt", params: [PUBKEY, "hi"] }),
    ).resolves.toBe("c44");
    await expect(
      handler.handle(MINIAPP_ORIGIN, { method: "nip44.decrypt", params: [PUBKEY, "c44"] }),
    ).resolves.toBe("p44");
  });
});
