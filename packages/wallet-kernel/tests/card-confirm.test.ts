// oxlint-disable eslint/no-await-in-loop, vitest/no-conditional-in-test -- table-driven confirmation cases are sequential
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { bytesToHex, concatBytes } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vite-plus/test";

import { confirmInfo, fetchNodes } from "../src/modules/card/ops/confirm.ts";
import type { NodeReads } from "../src/modules/card/ops/confirm.ts";
import type { Needed } from "../src/modules/card/ops/shared.ts";
import type { WalletInfo } from "../src/modules/card/protocol/decode.ts";
import type { CardWalletBody } from "../src/modules/card/record.ts";
import type { TapDraft, TapSession, VerifyOutcome } from "../src/modules/card/tap.ts";
import { pathString } from "../src/modules/chains/keys.ts";

const HARDENED = 0x80000000;
const PATHS: Needed[] = [
  { curve: "secp256k1", path: [44 + HARDENED, HARDENED] },
  { curve: "secp256k1", path: [44 + HARDENED, HARDENED, HARDENED] },
];
const keyOf = (needed: Needed): string => `${needed.curve}:${pathString(needed.path)}`;

const secpNode = (fill: number): { readonly bytes: Uint8Array; readonly hex: string } => {
  const publicKey = secp256k1.getPublicKey(new Uint8Array(32).fill(fill), true);
  const chainCode = new Uint8Array(32).fill(fill + 40);
  return {
    bytes: concatBytes(publicKey, chainCode),
    hex: bytesToHex(publicKey) + bytesToHex(chainCode),
  };
};

const tapStub = (opts: {
  readonly send: () => Promise<Uint8Array>;
  readonly verify: () => Promise<VerifyOutcome>;
  readonly session?: symbol;
}): {
  readonly tap: TapSession;
  readonly updates: Array<(draft: TapDraft) => void>;
  readonly opens: () => number;
} => {
  let session = opts.session ?? Symbol("first-session");
  let opens = 0;
  const updates: Array<(draft: TapDraft) => void> = [];
  const tap: TapSession = {
    identity: new Uint8Array(33),
    cert: new Uint8Array(97),
    cardId: new Uint8Array(16),
    shortId: "0000-0000",
    get session() {
      return session;
    },
    status: { life: "loaded", tries: 10 },
    memberOf: undefined,
    send: opts.send,
    verify: opts.verify,
    reopen: async () => {
      opens += 1;
      session = Symbol("reopened-session");
      return Promise.resolve();
    },
    cost: () => 0,
    update: (fn) => {
      updates.push(fn);
    },
  };
  return { tap, updates, opens: () => opens };
};

const body = (): CardWalletBody => ({ master: "", nodes: {}, ed25519: {}, ephemerals: {} });

describe("card two-session confirmation", () => {
  it("fetchNodes is card-fault when the reopened verification fails", async () => {
    const node = secpNode(1);
    let sends = 0;
    const { tap } = tapStub({
      send: async () => {
        sends += 1;
        return Promise.resolve(node.bytes);
      },
      verify: async () => Promise.resolve({ ok: false, remaining: 9 }),
    });
    await expect(
      fetchNodes(tap, [PATHS[0]!], new Map(), new Uint8Array(32), 18_000),
    ).rejects.toMatchObject({ code: "card-fault" });
    expect(sends).toBe(1);
  });

  it("fetchNodes never confirms a candidate read in the same session", async () => {
    const node = secpNode(1);
    const session = Symbol("same-session");
    const reads: NodeReads = new Map([[keyOf(PATHS[0]!), { value: node.hex, session }]]);
    let sends = 0;
    const { tap } = tapStub({
      session,
      send: async () => {
        sends += 1;
        return Promise.resolve(node.bytes);
      },
      verify: async () => Promise.reject(new Error("unused")),
    });
    await fetchNodes(tap, [PATHS[0]!], reads, new Uint8Array(32), 18_000);
    expect(sends).toBe(0);
  });

  it("a faulted fetch invalidates every node the call staged", async () => {
    const first = secpNode(1);
    const second = secpNode(2);
    const wrong = secpNode(3);
    const prior = Symbol("prior-session");
    const reads: NodeReads = new Map([
      [keyOf(PATHS[0]!), { value: first.hex, session: prior }],
      [keyOf(PATHS[1]!), { value: second.hex, session: prior }],
    ]);
    const answers = [first.bytes, wrong.bytes];
    const { tap, updates } = tapStub({
      send: async () => Promise.resolve(answers.shift() ?? wrong.bytes),
      verify: async () => Promise.reject(new Error("unused")),
    });
    await expect(fetchNodes(tap, PATHS, reads, new Uint8Array(32), 18_000)).rejects.toMatchObject({
      code: "card-fault",
    });
    const draft: TapDraft = { header: undefined, body: body(), extra: [] };
    for (const update of updates) {
      update(draft);
    }
    expect(draft.body?.nodes).toStrictEqual({});
    expect(draft.body?.ed25519).toStrictEqual({});
  });

  it("confirmInfo accepts only the identical verified WalletInfo", async () => {
    const info: WalletInfo = {
      masterPublicKey: new Uint8Array(33).fill(1),
      origin: "generated",
      members: [new Uint8Array(16).fill(2), new Uint8Array(16).fill(3)],
    };
    const alteredMaster = new Uint8Array(info.masterPublicKey);
    alteredMaster[0] = 9;
    const alteredMember = new Uint8Array(info.members[1]!);
    alteredMember[0] = 9;
    const cases: Array<{ readonly name: string; readonly outcome: VerifyOutcome }> = [
      { name: "verify failed", outcome: { ok: false, remaining: 9 } },
      {
        name: "master drift",
        outcome: { ok: true, info: { ...info, masterPublicKey: alteredMaster } },
      },
      { name: "origin drift", outcome: { ok: true, info: { ...info, origin: "imported" } } },
      {
        name: "member count drift",
        outcome: { ok: true, info: { ...info, members: info.members.slice(0, 1) } },
      },
      {
        name: "member drift",
        outcome: { ok: true, info: { ...info, members: [info.members[0]!, alteredMember] } },
      },
    ];
    for (const kase of cases) {
      const { tap, opens } = tapStub({
        send: async () => Promise.reject(new Error("unused")),
        verify: async () => Promise.resolve(kase.outcome),
      });
      await expect(confirmInfo(tap, new Uint8Array(32), info)).rejects.toMatchObject({
        code: "card-fault",
      });
      expect(opens()).toBe(1);
    }
    const { tap } = tapStub({
      send: async () => Promise.reject(new Error("unused")),
      verify: async () => Promise.resolve({ ok: true, info }),
    });
    await confirmInfo(tap, new Uint8Array(32), info);
  });
});
