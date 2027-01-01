import { randomBytes } from "node:crypto";

import * as fc from "fast-check";
import { describe, expect, test, vi } from "vite-plus/test";

import { verifyEvent } from "@qntx/nostr";
import type { Event } from "@qntx/nostr";
import type { NostrKeyRef, Wallet } from "@qntx/wallet";
import { createNodeWallet, createSoftwarePasskey } from "@qntx/wallet-worker/node";
import { chains } from "@qntx/wallet/chains";
import type { WalletSigner } from "@qntx/wallet/nostr";

import { ConnectionController } from "../src/connect/controller.ts";
import type { ConnectionSession, NostrPolicy } from "../src/connect/controller.ts";
import { ProviderError } from "../src/connect/errors.ts";
import { FORBIDDEN_NOSTR_KINDS, Nip07Handler } from "../src/connect/nip07.ts";
import type { Nip07HandlerOptions } from "../src/connect/nip07.ts";
import { canRememberNostrKind } from "../src/connect/nostr-policy.ts";
import { NetworkController } from "../src/networks/controller.ts";
import { RequestController } from "../src/requests/controller.ts";
import type { PendingRequest } from "../src/requests/controller.ts";
import { miniAppKey } from "../src/requests/types.ts";
import type { MiniAppOrigin } from "../src/requests/types.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";
import { TransactionController } from "../src/transactions/controller.ts";
import { bookDeps, idleNetworkDeps, simulateSolanaStub } from "./send-helpers.ts";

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
  let lastMethod = "nostr-sign";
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
    prepare: async (input) => {
      lastMethod = input.method;
      const id = `req-${approved.length}`;
      approved.push(id);
      return Promise.resolve({ id } as PendingRequest);
    },
    outcome: async () =>
      Promise.resolve(
        lastMethod === "nostr-decrypt"
          ? { kind: "nostr.decrypt", plaintext: "p04" }
          : { kind: "nostr.event", event: EVENT },
      ),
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
    const { handler, approved } = rig({ policy: { signing: "always", decrypt: "ask" } });
    await expect(
      handler.handle(ORIGIN, { method: "signEvent", params: unsigned() }),
    ).resolves.toMatchObject({ id: "e1" });
    expect(approved).toHaveLength(0);
  });

  test("policy 'ask' goes through the pipeline", async () => {
    const { handler, approved } = rig({ policy: { signing: "ask", decrypt: "ask" } });
    await expect(
      handler.handle(ORIGIN, { method: "signEvent", params: unsigned() }),
    ).resolves.toMatchObject({ id: "e1" });
    expect(approved).toHaveLength(1);
  });

  test("policy {kinds:[1]} signs kind-1 directly and a non-listed kind via the pipeline", async () => {
    const { handler, approved } = rig({ policy: { signing: { kinds: [1] }, decrypt: "ask" } });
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
    const { handler, approved } = rig({ policy: { signing: "always", decrypt: "ask" } });
    await handler.handle(ORIGIN, { method: "signEvent", params: unsigned({ kind }) });
    expect(approved).toHaveLength(1);
  });

  test.each([[1], [7], [9734], [9999], [40000]])(
    "policy 'always' signs regular kind %i directly",
    async (kind) => {
      const { handler, approved } = rig({ policy: { signing: "always", decrypt: "ask" } });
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

  test("decrypt with policy 'ask' prompts via nostr-decrypt pipeline", async () => {
    const { handler, approved, signerCalls } = rig({
      policy: { signing: "always", decrypt: "ask" },
    });
    await expect(
      handler.handle(ORIGIN, { method: "nip04.decrypt", params: ["peer", "cipher"] }),
    ).resolves.toBe("p04");
    expect(approved).toHaveLength(1);
    expect(signerCalls).toStrictEqual([]);
  });

  test("decrypt succeeds with the grant", async () => {
    const { handler } = rig({ policy: { signing: "always", decrypt: "session" } });
    await expect(
      handler.handle(ORIGIN, { method: "nip44.decrypt", params: ["peer", "cipher"] }),
    ).resolves.toBe("p44");
  });

  test("browser callers retain nip04 access when authorized", async () => {
    const { handler } = rig({ policy: { signing: "always", decrypt: "session" } });
    await expect(
      handler.handle(ORIGIN, { method: "nip04.encrypt", params: ["peer", "plain"] }),
    ).resolves.toBe("c04");
    await expect(
      handler.handle(ORIGIN, { method: "nip04.decrypt", params: ["peer", "cipher"] }),
    ).resolves.toBe("p04");
  });

  test("miniapp callers are denied nip04.encrypt and nip04.decrypt with 4200", async () => {
    const { handler, signerCalls } = rig({ policy: { signing: "always", decrypt: "session" } });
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
        { signing: "always" as const, decrypt: "session" as const },
        { signing: { kinds: EXPECTED_FORBIDDEN_KINDS }, decrypt: "session" as const },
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
      policy: { signing: "always", decrypt: "session" },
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
        policy: { signing: "always", decrypt: "session" },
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
        { signing: "always" as const, decrypt: "session" as const },
        { signing: { kinds: [kind] }, decrypt: "session" as const },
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
      const granted = rig({ policy: { signing: { kinds: [kind] }, decrypt: "session" } });
      await expect(
        granted.handler.handle(MINIAPP_ORIGIN, {
          method: "signEvent",
          params: { kind, content: "hi", created_at: 1, tags: [] },
        }),
      ).resolves.toMatchObject({ id: "e1" });
      expect(granted.approved).toHaveLength(0);
      expect(granted.signerCalls).toStrictEqual(["signEvent"]);

      const ask = rig({ policy: { signing: "ask", decrypt: "session" } });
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
        policy: { signing: "always", decrypt: "ask" },
      });
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential kind checks
      await handler.handle(ORIGIN, { method: "signEvent", params: unsigned({ kind }) });
      expect(approved).toHaveLength(1);
      expect(signerCalls).toStrictEqual([]);
    }
    const dm = rig({ policy: { signing: "always", decrypt: "ask" } });
    await dm.handler.handle(ORIGIN, { method: "signEvent", params: unsigned({ kind: 13 }) });
    expect(dm.approved).toHaveLength(0);
    expect(dm.signerCalls).toStrictEqual(["signEvent"]);
  });

  test("unknown and unimplemented nostr methods reject with 4200", async () => {
    for (const caller of [MINIAPP_ORIGIN, ORIGIN]) {
      for (const method of ["nip98Auth", "publishEvent", "unknownMethod"]) {
        const { handler } = rig({ policy: { signing: "always", decrypt: "session" } });
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential method checks
        await expect(handler.handle(caller, { method })).rejects.toMatchObject({ code: 4200 });
      }
    }
  });

  test("miniapp signEvent matches forbidden, Blossom 24242, and always-ask policy", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 0, max: 65_535 }), async (kind) => {
        const { handler, approved } = rig({ policy: { signing: "always", decrypt: "session" } });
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
      const { handler, approved } = rig({ policy: { signing: "always", decrypt: "session" } });
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential kind checks
      await expect(
        handler.handle(ORIGIN, { method: "signEvent", params: unsigned({ kind }) }),
      ).resolves.toMatchObject({ id: "e1" });
      expect(approved).toHaveLength(1);
    }
  });

  test("miniapp Nostr wire shapes match @qntx/miniapp", async () => {
    const { handler } = rig({ policy: { signing: "always", decrypt: "session" } });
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

const KERNEL_URL = new URL("../../wallet-worker/dist/kernel.node.js", import.meta.url);

async function makeConsentRig(backing?: { collections: Map<string, Map<string, Uint8Array>> }) {
  const wallet: Wallet = await createNodeWallet({
    verifyEvent,
    passkey: {
      rpId: "qntx.test",
      rpName: "qntx",
      walletSalt: "qntx/wallet",
      backupSalt: "qntx/backup",
      vaultSalt: "qntx/vault",
    },
    autoLock: { platform: "web", idleMinutes: 15 },
    authenticator: createSoftwarePasskey(randomBytes(32)),
    kernelUrl: KERNEL_URL,
  });
  const shared = backing ?? { collections: new Map<string, Map<string, Uint8Array>>() };
  const store = createMemoryEngineStore(shared);
  const peerPubkey = "cc".repeat(32);
  const pubkeys = [PUBKEY, "bb".repeat(32)] as const;
  const id0: NostrKeyRef = { kind: "derived", walletId: "w", index: 0 };
  const id1: NostrKeyRef = { kind: "derived", walletId: "w", index: 1 };
  const logger = { warn: () => undefined };
  let clock = 1_800_000_000_000;
  let seq = 0;
  const random = (n: number): Uint8Array => {
    seq += 1;
    return new Uint8Array(n).fill(seq % 251);
  };
  let failDecrypt = false;
  const signCalls: number[] = [];
  const decryptCalls: string[] = [];
  const networks = new NetworkController({
    ...idleNetworkDeps,
    rpc: {},
    openStore: async () => Promise.resolve(store),
    fetch: async () => Promise.reject(new Error("no fetch")),
    logger,
  });
  await networks.init();
  const transactions = new TransactionController({
    wallet,
    chains: chains(wallet),
    networks,
    openStore: async () => Promise.resolve(store),
    random,
    now: () => clock,
    setTimer: () => () => undefined,
    logger,
  });
  await transactions.init();
  const { addressBook } = bookDeps();
  const phishing = { check: () => "clear" as const };
  const ref: { requests?: RequestController } = {};
  const connections = new ConnectionController({
    openStore: async () => Promise.resolve(store),
    logger,
    random,
    now: () => clock,
    allowLocalhost: false,
    selectedGroup: () => ({ walletId: "w", groupIndex: 0 }),
    evmAddress: async () => Promise.resolve(`0x${"1".repeat(40)}`),
    solanaAddress: async () => Promise.resolve("11111111111111111111111111111111"),
    tronAddress: async () => Promise.resolve("TNPeeaaFB7K9cmo4uQpcU32zGK8G1NYqeL"),
    bitcoinAddress: async () => Promise.resolve("bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh"),
    enabledNetworks: () => ["eip155:1"],
    nostrPubkey: async (keyRef) => Promise.resolve(pubkeys[keyRef.index] ?? PUBKEY),
    invalidate: (origin) => {
      ref.requests?.invalidateOrigin(origin);
    },
    onSelectedGroup: () => () => undefined,
    phishing,
    setTimer: () => () => undefined,
  });
  const signerFor = (ref: NostrKeyRef): WalletSigner => ({
    unwrapGiftWraps: async () => Promise.resolve([]),
    getPublicKey: async () => Promise.resolve(pubkeys[ref.index] ?? PUBKEY),
    signEvent: async (ev) => {
      signCalls.push(ev.kind);
      return Promise.resolve({ ...ev, id: `ev-${ev.kind}-${signCalls.length}`, sig: "sig" });
    },
    nip04Encrypt: async () => Promise.resolve("enc04"),
    nip04Decrypt: async (_peer, text) => {
      decryptCalls.push(`nip04:${text}`);
      if (failDecrypt) {
        throw new Error("malformed ciphertext");
      }
      return Promise.resolve("secret-plain-04");
    },
    nip44Encrypt: async () => Promise.resolve("enc44"),
    nip44Decrypt: async (_peer, text) => {
      decryptCalls.push(`nip44:${text}`);
      if (failDecrypt) {
        throw new Error("malformed ciphertext");
      }
      return Promise.resolve("secret-plain-44");
    },
  });
  const requests = new RequestController({
    transactions,
    addressBook,
    openStore: async () => Promise.resolve(store),
    fetch: async () => Promise.reject(new Error("no fetch")),
    random,
    now: () => clock,
    setTimer: () => () => undefined,
    logger,
    nostrSign: async (ref, ev) => signerFor(ref).signEvent(ev),
    nostrDecrypt: async (ref, scheme, peer, ciphertext) => {
      const signer = signerFor(ref);
      const fn = scheme === "nip04" ? signer.nip04Decrypt : signer.nip44Decrypt;
      if (fn === undefined) {
        throw new Error("unsupported");
      }
      return fn(peer, ciphertext);
    },
    nostrConsent: {
      rememberKind: async (origin, ref, kind) => connections.rememberNostrKind(origin, ref, kind),
      grantSessionDecrypt: (origin, ref) => {
        connections.grantNostrDecryptSession(origin, ref);
      },
    },
    phishing,
    recheckConnection: (origin) => {
      connections.session(origin);
    },
    tokens: {
      metadata: async () => Promise.reject(new Error("unused")),
      add: async () => Promise.reject(new Error("unused")),
    },
    blindSigning: () => false,
    simulateSolana: simulateSolanaStub,
    solanaSign: async () => Promise.reject(new Error("unused")),
    bitcoinSign: async () => Promise.reject(new Error("unused")),
    bitcoinPrepare: async () => Promise.reject(new Error("unused")),
    bitcoinSignPsbts: async () => Promise.reject(new Error("unused")),
  });
  await requests.init();
  ref.requests = requests;
  await connections.init();
  await connections.setActiveIdentity(id0);
  const nip07 = new Nip07Handler({ connections, requests, signerFor });
  const storedSession = (id: string): Record<string, unknown> | undefined => {
    const raw = shared.collections.get("connections")?.get(id);
    return raw === undefined
      ? undefined
      : (JSON.parse(new TextDecoder().decode(raw)) as Record<string, unknown>);
  };
  const writeRawSession = (id: string, value: Record<string, unknown>): void => {
    let col = shared.collections.get("connections");
    if (col === undefined) {
      col = new Map();
      shared.collections.set("connections", col);
    }
    col.set(id, new TextEncoder().encode(JSON.stringify(value)));
  };
  const awaiting = (method: "nostr-sign" | "nostr-decrypt"): PendingRequest | undefined =>
    Object.values(requests.getState().requests).find(
      (r) => r.stage === "awaiting-approval" && r.method === method,
    );
  const codeOf = async (run: Promise<unknown>): Promise<number | string> =>
    run
      .then(() => "resolved")
      .catch((error: unknown) => (error instanceof ProviderError ? error.code : String(error)));
  const pendingId = (): string => {
    const id = connections.pending()[0]?.id;
    if (id === undefined) {
      throw new Error("expected pending connection");
    }
    return id;
  };
  return {
    backing: shared,
    store,
    connections,
    requests,
    nip07,
    id0,
    id1,
    peerPubkey,
    signCalls,
    decryptCalls,
    setFailDecrypt: (v: boolean) => {
      failDecrypt = v;
    },
    advance: (ms: number) => {
      clock += ms;
    },
    storedSession,
    writeRawSession,
    awaiting,
    pendingId,
    codeOf,
    destroy: async () => {
      requests.lock();
      await connections.destroy();
      await wallet.destroy();
    },
  };
}

const expectedBrowserRememberable = (kind: number): boolean =>
  kind !== 0 && kind !== 3 && kind !== 5 && !(kind >= 10_000 && kind < 40_000);

const expectedMiniAppRememberable = (kind: number): boolean =>
  !EXPECTED_FORBIDDEN_KINDS.includes(kind) && kind !== 24242 && !isExpectedMiniAppAlwaysAsk(kind);

describe("WE-NIP07-CONSENT", () => {
  // @spec WE-NIP07-CONSENT
  test("prompts_decryption_and_remembers_reviewed_kinds", async () => {
    const r = await makeConsentRig();

    // 1. Rejects persisting "always" on decrypt or sensitive kinds 0, 3, 10002 at connection approval.
    for (const badPolicy of [
      { signing: "ask" as const, decrypt: "always" as never },
      { signing: { kinds: [0] }, decrypt: "ask" as const },
      { signing: { kinds: [3] }, decrypt: "ask" as const },
      { signing: { kinds: [10002] }, decrypt: "ask" as const },
    ]) {
      const pending = r.connections.request(
        { kind: "browser", origin: ORIGIN },
        { kind: "connect", namespace: "nostr" },
      );
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential policy rejections
      await vi.waitFor(() => {
        expect(r.connections.pending()).toHaveLength(1);
      });
      const id = r.pendingId();
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential policy rejections
      await expect(
        r.codeOf(
          r.connections.approveConnection(id, {
            accounts: [],
            network: "",
            nostr: { pubkey: PUBKEY, policy: badPolicy },
          }),
        ),
      ).resolves.toBe(-32602);
      expect(r.connections.session(ORIGIN)).toBeUndefined();
      r.connections.rejectConnection(id);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential policy rejections
      await expect(pending).rejects.toMatchObject({ code: 4001 });
    }

    // Valid initial connection with ask/ask succeeds.
    const connectP = r.connections.request(
      { kind: "browser", origin: ORIGIN },
      { kind: "connect", namespace: "nostr" },
    );
    await vi.waitFor(() => {
      expect(r.connections.pending()).toHaveLength(1);
    });
    const session = await r.connections.approveConnection(r.pendingId(), {
      accounts: [],
      network: "",
      nostr: { pubkey: PUBKEY, policy: { signing: "ask", decrypt: "ask" } },
    });
    await connectP;

    // 2. nip04.decrypt and nip44.decrypt prompt via nostr-decrypt without leaking cipher/plaintext.
    const cipher44 = "secret-cipher-marker-44";
    const dec1 = r.nip07.handle(ORIGIN, {
      method: "nip44.decrypt",
      params: [r.peerPubkey, cipher44],
    });
    await vi.waitFor(() => {
      expect(r.awaiting("nostr-decrypt")).toBeDefined();
    });
    const req1 = r.awaiting("nostr-decrypt")!;
    expect(req1.display).toStrictEqual({
      kind: "nostr.decrypt",
      scheme: "nip44",
      peer: r.peerPubkey,
      maxConsent: "session",
    });
    expect(JSON.stringify(r.requests.getState())).not.toContain(cipher44);

    // 3. Attempting consent: "always" on nostr-decrypt rejects -32602, stays awaiting-approval.
    await expect(
      r.codeOf(r.requests.approve(req1.id, "nostr-decrypt", { consent: "always" as never })),
    ).resolves.toBe(-32602);
    expect(r.requests.getState().requests[req1.id]?.stage).toBe("awaiting-approval");
    expect(r.decryptCalls).toHaveLength(0);

    // 4. Approving with "once" decrypts once; second call prompts again; reject never decrypts.
    await r.requests.approve(req1.id, "nostr-decrypt", { consent: "once" });
    await expect(dec1).resolves.toBe("secret-plain-44");
    expect(r.decryptCalls).toHaveLength(1);
    const logs = await r.requests.signLog();
    expect(JSON.stringify(logs)).not.toContain(cipher44);
    expect(JSON.stringify(logs)).not.toContain("secret-plain-44");

    const dec2 = r.nip07.handle(ORIGIN, {
      method: "nip04.decrypt",
      params: [r.peerPubkey, "cipher-04"],
    });
    await vi.waitFor(() => {
      expect(r.awaiting("nostr-decrypt")).toBeDefined();
    });
    const req2 = r.awaiting("nostr-decrypt")!;
    expect(req2.display).toMatchObject({ kind: "nostr.decrypt", scheme: "nip04" });
    r.requests.reject(req2.id);
    await expect(dec2).rejects.toMatchObject({ stage: "rejected" });
    expect(r.decryptCalls).toHaveLength(1);

    // 5. Failed decrypt during consent: "session" does NOT grant session decrypt consent.
    r.setFailDecrypt(true);
    const decFail = r.nip07.handle(ORIGIN, {
      method: "nip44.decrypt",
      params: [r.peerPubkey, "bad-cipher"],
    });
    await vi.waitFor(() => {
      expect(r.awaiting("nostr-decrypt")).toBeDefined();
    });
    await expect(
      r.requests.approve(r.awaiting("nostr-decrypt")!.id, "nostr-decrypt", { consent: "session" }),
    ).rejects.toThrow("malformed ciphertext");
    await expect(decFail).rejects.toMatchObject({ stage: "failed" });
    expect(r.connections.nostrPolicy(ORIGIN)?.decrypt).toBe("ask");
    r.setFailDecrypt(false);

    // 6. Approving with "session" permits subsequent decrypts in this session, stored row stays "ask".
    const decSess = r.nip07.handle(ORIGIN, {
      method: "nip44.decrypt",
      params: [r.peerPubkey, "ok-cipher"],
    });
    await vi.waitFor(() => {
      expect(r.awaiting("nostr-decrypt")).toBeDefined();
    });
    await r.requests.approve(r.awaiting("nostr-decrypt")!.id, "nostr-decrypt", {
      consent: "session",
    });
    await expect(decSess).resolves.toBe("secret-plain-44");
    expect(r.connections.nostrPolicy(ORIGIN)?.decrypt).toBe("session");
    expect(r.storedSession(session.id)?.["nostrPolicy"]).toStrictEqual({
      signing: "ask",
      decrypt: "ask",
    });
    const beforeSessCount = r.decryptCalls.length;
    await expect(
      r.nip07.handle(ORIGIN, { method: "nip44.decrypt", params: [r.peerPubkey, "again-44"] }),
    ).resolves.toBe("secret-plain-44");
    await expect(
      r.nip07.handle(ORIGIN, { method: "nip04.decrypt", params: [r.peerPubkey, "again-04"] }),
    ).resolves.toBe("secret-plain-04");
    expect(r.decryptCalls).toHaveLength(beforeSessCount + 2);

    // 9. Eligible kind 1 supports consent: "always", persists across restart, merges kind 7.
    const sOnce = r.nip07.handle(ORIGIN, { method: "signEvent", params: unsigned({ kind: 1 }) });
    await vi.waitFor(() => {
      expect(r.awaiting("nostr-sign")).toBeDefined();
    });
    expect(r.awaiting("nostr-sign")!.display).toMatchObject({
      kind: "nostr.event",
      eventKind: 1,
      rememberable: true,
    });
    await r.requests.approve(r.awaiting("nostr-sign")!.id, "nostr-sign", { consent: "once" });
    await sOnce;
    expect(r.storedSession(session.id)?.["nostrPolicy"]).toStrictEqual({
      signing: "ask",
      decrypt: "ask",
    });

    const sRem1 = r.nip07.handle(ORIGIN, { method: "signEvent", params: unsigned({ kind: 1 }) });
    await vi.waitFor(() => {
      expect(r.awaiting("nostr-sign")).toBeDefined();
    });
    await r.requests.approve(r.awaiting("nostr-sign")!.id, "nostr-sign", { consent: "always" });
    await sRem1;
    expect(r.storedSession(session.id)?.["nostrPolicy"]).toStrictEqual({
      signing: { kinds: [1] },
      decrypt: "ask",
    });
    const signCountAfter1 = r.signCalls.length;
    await r.nip07.handle(ORIGIN, { method: "signEvent", params: unsigned({ kind: 1 }) });
    expect(r.signCalls).toHaveLength(signCountAfter1 + 1);
    expect(r.awaiting("nostr-sign")).toBeUndefined();

    // Unremembered kind 7 still prompts until remembered; merges [1, 7].
    const s7 = r.nip07.handle(ORIGIN, { method: "signEvent", params: unsigned({ kind: 7 }) });
    await vi.waitFor(() => {
      expect(r.awaiting("nostr-sign")).toBeDefined();
    });
    await r.requests.approve(r.awaiting("nostr-sign")!.id, "nostr-sign", { consent: "always" });
    await s7;
    expect(r.storedSession(session.id)?.["nostrPolicy"]).toStrictEqual({
      signing: { kinds: [1, 7] },
      decrypt: "ask",
    });

    // 10. Sensitive kinds 0, 3, 10002 cannot be remembered.
    for (const kind of [0, 3, 10002]) {
      const sp = r.nip07.handle(ORIGIN, { method: "signEvent", params: unsigned({ kind }) });
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential kind checks
      await vi.waitFor(() => {
        expect(r.awaiting("nostr-sign")).toBeDefined();
      });
      const req = r.awaiting("nostr-sign")!;
      expect(req.display).toMatchObject({
        kind: "nostr.event",
        eventKind: kind,
        rememberable: false,
      });
      const prevSigns = r.signCalls.length;
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential kind checks
      await expect(
        r.codeOf(r.requests.approve(req.id, "nostr-sign", { consent: "always" })),
      ).resolves.toBe(-32602);
      expect(r.requests.getState().requests[req.id]?.stage).toBe("awaiting-approval");
      expect(r.signCalls).toHaveLength(prevSigns);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential kind checks
      await r.requests.approve(req.id, "nostr-sign", { consent: "once" });
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential kind checks
      await sp;
      expect(r.storedSession(session.id)?.["nostrPolicy"]).toStrictEqual({
        signing: { kinds: [1, 7] },
        decrypt: "ask",
      });
    }

    // 7. Restart clears session decrypt consent but retains remembered signing kinds [1, 7].
    await r.destroy();
    const r2 = await makeConsentRig(r.backing);
    expect(r2.connections.nostrPolicy(ORIGIN)).toStrictEqual({
      signing: { kinds: [1, 7] },
      decrypt: "ask",
    });
    const decAfterRestart = r2.nip07.handle(ORIGIN, {
      method: "nip44.decrypt",
      params: [r2.peerPubkey, "after-restart"],
    });
    await vi.waitFor(() => {
      expect(r2.awaiting("nostr-decrypt")).toBeDefined();
    });
    r2.requests.reject(r2.awaiting("nostr-decrypt")!.id);
    await expect(decAfterRestart).rejects.toMatchObject({ stage: "rejected" });

    // Switching to ungranted identity denies decrypt with 4100.
    await r2.connections.setActiveIdentity(r2.id1);
    await expect(
      r2.codeOf(
        r2.nip07.handle(ORIGIN, {
          method: "nip44.decrypt",
          params: [r2.peerPubkey, "wrong-identity"],
        }),
      ),
    ).resolves.toBe(4100);
    await r2.connections.setActiveIdentity(r2.id0);

    // Kind 1 still signs directly after restart.
    await r2.nip07.handle(ORIGIN, { method: "signEvent", params: unsigned({ kind: 1 }) });
    expect(r2.signCalls).toStrictEqual([1]);

    // 11. Stale generation fence blocks rememberKind before signing or overwriting.
    const sFence = r2.nip07.handle(ORIGIN, { method: "signEvent", params: unsigned({ kind: 42 }) });
    await vi.waitFor(() => {
      expect(r2.awaiting("nostr-sign")).toBeDefined();
    });
    const rival = await makeConsentRig(r2.backing);
    const fenceReq = r2.awaiting("nostr-sign")!;
    await expect(
      r2.codeOf(r2.requests.approve(fenceReq.id, "nostr-sign", { consent: "always" })),
    ).resolves.toBe(4100);
    await expect(sFence).rejects.toMatchObject({ stage: "failed", message: "stale writer" });
    expect(r2.signCalls).toStrictEqual([1]);
    expect(r2.storedSession(session.id)?.["nostrPolicy"]).toStrictEqual({
      signing: { kinds: [1, 7] },
      decrypt: "ask",
    });
    await rival.destroy();
    await r2.destroy();

    // 8. Tampered persisted rows are rejected; legacy boolean decrypt downgrades to "ask".
    const baseRow = r.storedSession(session.id)!;
    const tampered = {
      collections: new Map([...r.backing.collections.entries()].map(([k, v]) => [k, new Map(v)])),
    };
    const writeTampered = (id: string, policy: unknown) => {
      tampered.collections
        .get("connections")!
        .set(id, new TextEncoder().encode(JSON.stringify({ ...baseRow, id, nostrPolicy: policy })));
    };
    writeTampered("s-bad-decrypt", { signing: "ask", decrypt: "always" });
    writeTampered("s-bad-kind", { signing: { kinds: [10002] }, decrypt: "ask" });
    writeTampered(session.id, { signing: { kinds: [1] }, decrypt: true });
    const r3 = await makeConsentRig(tampered);
    expect(r3.connections.getState().sessions["s-bad-decrypt"]).toBeUndefined();
    expect(r3.connections.getState().sessions["s-bad-kind"]).toBeUndefined();
    expect(r3.connections.nostrPolicy(ORIGIN)).toStrictEqual({
      signing: { kinds: [1] },
      decrypt: "ask",
    });
    const decLegacy = r3.nip07.handle(ORIGIN, {
      method: "nip44.decrypt",
      params: [r3.peerPubkey, "legacy-row"],
    });
    await vi.waitFor(() => {
      expect(r3.awaiting("nostr-decrypt")).toBeDefined();
    });
    r3.requests.reject(r3.awaiting("nostr-decrypt")!.id);
    await expect(decLegacy).rejects.toMatchObject({ stage: "rejected" });
    await r3.destroy();
  });

  test("canRememberNostrKind rejects sensitive kinds across all valid event kinds", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 0, max: 65_535 }), (kind) => {
        expect(canRememberNostrKind("browser", kind)).toBe(expectedBrowserRememberable(kind));
        expect(canRememberNostrKind("walletconnect", kind)).toBe(expectedBrowserRememberable(kind));
        expect(canRememberNostrKind("miniapp", kind)).toBe(expectedMiniAppRememberable(kind));
      }),
      { numRuns: 500 },
    );
    for (const kind of [0, 3, 5, 10002, -1, 65_536, 1.5, Number.NaN]) {
      expect(canRememberNostrKind("browser", kind)).toBe(false);
      expect(canRememberNostrKind("miniapp", kind)).toBe(false);
    }
  });

  // @spec WE-NIP07-CONSENT
  test("ends decryption consent when leaving the active identity", async () => {
    const r = await makeConsentRig();
    const connect = r.connections.request(
      { kind: "browser", origin: ORIGIN },
      { kind: "connect", namespace: "nostr" },
    );
    await vi.waitFor(() => expect(r.connections.pending()).toHaveLength(1));
    const signing = { kinds: [1] };
    await r.connections.approveConnection(r.pendingId(), {
      accounts: [],
      network: "",
      nostr: { pubkey: PUBKEY, policy: { signing, decrypt: "session" } },
    });
    await connect;
    await r.connections.setActiveIdentity({ ...r.id0 });
    expect(r.connections.nostrPolicy(ORIGIN)).toStrictEqual({ signing, decrypt: "session" });

    const leaveAndReturn = async (
      next: NostrKeyRef | undefined,
      method: "nip04.decrypt" | "nip44.decrypt",
    ) => {
      await r.connections.setActiveIdentity(next);
      expect(r.connections.nostrPolicy(ORIGIN)).toBeUndefined();
      await r.connections.setActiveIdentity(r.id0);
      expect(r.connections.nostrPolicy(ORIGIN)).toStrictEqual({ signing, decrypt: "ask" });
      const before = r.decryptCalls.length;
      const result = r.nip07.handle(ORIGIN, { method, params: [r.peerPubkey, "after-switch"] });
      const request = await vi.waitFor(() => {
        const pending = r.awaiting("nostr-decrypt");
        expect.assert(pending !== undefined);
        return pending;
      });
      expect(r.decryptCalls).toHaveLength(before);
      await r.requests.approve(request.id, "nostr-decrypt", { consent: "session" });
      await result;
      expect(r.decryptCalls).toHaveLength(before + 1);
    };
    await leaveAndReturn(r.id1, "nip04.decrypt");
    await leaveAndReturn(undefined, "nip44.decrypt");
    await r.destroy();
  });

  test("honors session decrypt consent without stored policy and clears it on expiry", async () => {
    // 1. Persisted session omitting optional nostrPolicy still honors in-memory session decrypt consent.
    const r1 = await makeConsentRig();
    const connect1 = r1.connections.request(
      { kind: "browser", origin: ORIGIN },
      { kind: "connect", namespace: "nostr" },
    );
    await vi.waitFor(() => {
      expect(r1.connections.pending()).toHaveLength(1);
    });
    const session1 = await r1.connections.approveConnection(r1.pendingId(), {
      accounts: [],
      network: "",
      nostr: { pubkey: PUBKEY, policy: { signing: "ask", decrypt: "ask" } },
    });
    await connect1;
    const baseRow = r1.storedSession(session1.id)!;
    await r1.destroy();

    const { nostrPolicy: _omitted, ...rowWithoutPolicy } = baseRow;
    const backingWithoutPolicy = {
      collections: new Map([...r1.backing.collections.entries()].map(([k, v]) => [k, new Map(v)])),
    };
    backingWithoutPolicy.collections
      .get("connections")!
      .set(session1.id, new TextEncoder().encode(JSON.stringify(rowWithoutPolicy)));

    const r2 = await makeConsentRig(backingWithoutPolicy);
    expect(r2.connections.session(ORIGIN)).toBeDefined();
    expect(r2.connections.nostrPolicy(ORIGIN)).toBeUndefined();

    const dec1 = r2.nip07.handle(ORIGIN, {
      method: "nip44.decrypt",
      params: [r2.peerPubkey, "no-policy-1"],
    });
    await vi.waitFor(() => {
      expect(r2.awaiting("nostr-decrypt")).toBeDefined();
    });
    await r2.requests.approve(r2.awaiting("nostr-decrypt")!.id, "nostr-decrypt", {
      consent: "session",
    });
    await expect(dec1).resolves.toBe("secret-plain-44");
    expect(r2.connections.nostrPolicy(ORIGIN)).toStrictEqual({
      signing: "ask",
      decrypt: "session",
    });

    await expect(
      r2.nip07.handle(ORIGIN, {
        method: "nip44.decrypt",
        params: [r2.peerPubkey, "no-policy-2"],
      }),
    ).resolves.toBe("secret-plain-44");
    expect(r2.awaiting("nostr-decrypt")).toBeUndefined();
    expect(r2.decryptCalls).toHaveLength(2);
    expect(r2.storedSession(session1.id)?.["nostrPolicy"]).toBeUndefined();
    await r2.destroy();

    // 2. Live 90-day expiry clears sessionDecrypt so a rival's fresh ask session cannot inherit it.
    const rA = await makeConsentRig();
    const connectA = rA.connections.request(
      { kind: "browser", origin: ORIGIN },
      { kind: "connect", namespace: "nostr" },
    );
    await vi.waitFor(() => {
      expect(rA.connections.pending()).toHaveLength(1);
    });
    await rA.connections.approveConnection(rA.pendingId(), {
      accounts: [],
      network: "",
      nostr: { pubkey: PUBKEY, policy: { signing: "ask", decrypt: "ask" } },
    });
    await connectA;
    const decA = rA.nip07.handle(ORIGIN, {
      method: "nip44.decrypt",
      params: [rA.peerPubkey, "before-expiry"],
    });
    await vi.waitFor(() => {
      expect(rA.awaiting("nostr-decrypt")).toBeDefined();
    });
    await rA.requests.approve(rA.awaiting("nostr-decrypt")!.id, "nostr-decrypt", {
      consent: "session",
    });
    await expect(decA).resolves.toBe("secret-plain-44");
    expect(rA.connections.nostrPolicy(ORIGIN)?.decrypt).toBe("session");

    const ttlMs = 90 * 24 * 60 * 60 * 1000;
    rA.advance(ttlMs);
    expect(rA.connections.session(ORIGIN)).toBeUndefined();

    const rB = await makeConsentRig(rA.backing);
    rB.advance(ttlMs);
    const connectB = rB.connections.request(
      { kind: "browser", origin: ORIGIN },
      { kind: "connect", namespace: "nostr" },
    );
    await vi.waitFor(() => {
      expect(rB.connections.pending()).toHaveLength(1);
    });
    await rB.connections.approveConnection(rB.pendingId(), {
      accounts: [],
      network: "",
      nostr: { pubkey: PUBKEY, policy: { signing: "ask", decrypt: "ask" } },
    });
    await connectB;

    // Trigger reloadAuthoritative on rA via a stale write.
    const stalePending = rA.connections.request(
      { kind: "browser", origin: "https://other.example" },
      { kind: "connect", namespace: "nostr" },
    );
    await vi.waitFor(() => {
      expect(rA.connections.pending()).toHaveLength(1);
    });
    await expect(
      rA.codeOf(
        rA.connections.approveConnection(rA.pendingId(), {
          accounts: [],
          network: "",
          nostr: { pubkey: PUBKEY, policy: { signing: "ask", decrypt: "ask" } },
        }),
      ),
    ).resolves.toBe(4100);
    await expect(stalePending).rejects.toMatchObject({ code: 4100 });

    expect(rA.connections.nostrPolicy(ORIGIN)).toStrictEqual({
      signing: "ask",
      decrypt: "ask",
    });
    const decAfterExpiry = rA.nip07.handle(ORIGIN, {
      method: "nip44.decrypt",
      params: [rA.peerPubkey, "after-expiry"],
    });
    await vi.waitFor(() => {
      expect(rA.awaiting("nostr-decrypt")).toBeDefined();
    });
    rA.requests.reject(rA.awaiting("nostr-decrypt")!.id);
    await expect(decAfterExpiry).rejects.toMatchObject({ stage: "rejected" });

    await rB.destroy();
    await rA.destroy();
  });
});
