import { randomBytes } from "node:crypto";

/**
 * The Bitcoin Wallet Standard handler over a REAL Node kernel: connect approval, the `payment` and
 * `ordinals` accounts from the account xpubs, a BIP-322 simple signature the repo's verifier
 * accepts, the sign log, and the account re-point on a group switch.
 */
import { hex } from "@scure/base";
import { Address, OutScript, Transaction } from "@scure/btc-signer";
import { NETWORK } from "@scure/btc-signer/utils.js";
import { describe, expect, it } from "vite-plus/test";

import { verifyEvent } from "@qntx/nostr";
import {
  bitcoinAddressFromXpub,
  verifyBitcoinMessage,
  verifyBitcoinPsbtSignatures,
} from "@qntx/wallet-chains/bitcoin";
import { createNodeWallet, createSoftwarePasskey } from "@qntx/wallet-worker/node";
import { chains } from "@qntx/wallet/chains";

import type { BitcoinEvent, BitcoinWalletAccount } from "../src/connect/bitcoin.ts";
import { createWalletEngine } from "../src/engine.ts";
import { createSparkModule } from "../src/spark/module.ts";
import { createMemoryEngineStore, createMemoryPublicStore } from "../src/store/memory.ts";
import { approval } from "./approval.ts";
import { bombedStore, txRowPut } from "./send-helpers.ts";
import { manualTimers } from "./support/timers.ts";

const KERNEL_URL = new URL("../../wallet-worker/dist/kernel.node.js", import.meta.url);
const PASSWORD = "correct horse battery staple";
const MAINNET = "bip122:000000000019d6689c085ae165831e93";
const SITE = "https://app.example.com";
const PW = { kind: "password" as const, password: PASSWORD };
const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
// BIP-84 / BIP-86 first receive addresses of the public test mnemonic (BIP-84 and BIP-86 texts).
const BIP84_FIRST = "bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu";
const BIP86_FIRST = "bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr";

const broadcasts: string[] = [];
/** Txids the endpoint accepted; `/tx/:txid` 404s for anything else. */
const acceptedTxids = new Set<string>();
/** Index into broadcasts the endpoint refuses with a 400; undefined refuses none. */
let refusePostAt: number | undefined;
/** When set, matching engine-store `put`s throw — a test-only persistence bomb. */
const failPut: {
  fail: ((collection: string, key: string, bytes: Uint8Array) => boolean) | undefined;
} = { fail: undefined };

/** The raw transaction hex the endpoint was asked to broadcast. */
const postedWire = (): string => {
  const wire = broadcasts.find((body) => /^[0-9a-f]{100,}$/.test(body));
  if (wire === undefined) {
    throw new Error("no raw transaction was broadcast");
  }
  return wire;
};

const resetBroadcastMock = (): void => {
  broadcasts.length = 0;
  acceptedTxids.clear();
  refusePostAt = undefined;
  failPut.fail = undefined;
};

/**
 * A real-kernel engine on hand-driven timers: a tracked send from one test never polls or
 * rebroadcasts into the next test's captured broadcasts.
 */
async function rig() {
  const wallet = await createNodeWallet({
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
  const backing = new Map<string, Map<string, Uint8Array>>();
  const engine = createWalletEngine({
    setTimer: manualTimers().setTimer,
    publicStore: createMemoryPublicStore(),
    verifyEvent,
    wallet,
    spark: createSparkModule({
      network: "regtest",
      depositMaxFee: () => 5000,
      lightningMaxFee: () => 0,
      weblnAlias: "test",
    }),
    fetch: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith("https://esplora.invalid")) {
        return Promise.reject(new Error("offline"));
      }
      const hexMatch = /^https:\/\/esplora\.invalid\/tx\/([0-9a-f]{64})\/hex$/.exec(url);
      if (hexMatch !== null) {
        return Promise.resolve(
          new Response(Buffer.from(PREVS.get(hexMatch[1] ?? "") ?? []).toString("hex")),
        );
      }
      const txMatch = /^https:\/\/esplora\.invalid\/tx\/([0-9a-f]{64})$/.exec(url);
      if (txMatch !== null) {
        return Promise.resolve(
          acceptedTxids.has(txMatch[1] ?? "")
            ? Response.json({ status: { confirmed: false } })
            : new Response("Transaction not found", { status: 404 }),
        );
      }
      const body = init?.method === "POST" ? String(init.body) : "";
      if (init?.method === "POST" && body !== "") {
        broadcasts.push(body);
        if (refusePostAt === broadcasts.length - 1) {
          // A node rejection surfaces as a 4xx, like a real Esplora sendrawtransaction error.
          return Promise.resolve(
            new Response("sendrawtransaction RPC error: mempool rejection", { status: 400 }),
          );
        }
        const txid = Transaction.fromRaw(hex.decode(body)).id;
        acceptedTxids.add(txid);
        // The endpoint answers with the txid of the bytes it was given, like a real Esplora.
        return Promise.resolve(new Response(txid));
      }
      return Promise.resolve(Response.json([]));
    },
    random: (n) => randomBytes(n),
    now: () => Date.now(),
    logger: { warn: () => undefined },
    showCallsStatus: () => undefined,
    openStore: async () =>
      Promise.resolve(bombedStore(createMemoryEngineStore({ collections: backing }), failPut)),
    rpc: { [MAINNET]: ["https://esplora.invalid"] },
  });
  const info = await wallet.wallets.importMnemonic({
    mnemonic: MNEMONIC,
    factor: { kind: "password", password: PASSWORD },
  });
  await until(() => engine.accounts.getState().selected !== null);
  await until(() => engine.networks.enabled("bitcoin").length > 0);
  return { wallet, engine, walletId: info.walletId };
}

async function until(read: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!read()) {
    if (Date.now() > deadline) {
      throw new Error("until() timed out");
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- polling
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

type Rig = Awaited<ReturnType<typeof rig>>;

const firstAddress = (account: Awaited<ReturnType<ReturnType<typeof chains>["account"]>>): string =>
  "xpub" in account ? bitcoinAddressFromXpub(account.xpub ?? "", "btc.bip84", MAINNET, 0, 0) : "";

const accountsOf = (event: BitcoinEvent | undefined): ReadonlyArray<BitcoinWalletAccount> =>
  event === undefined ? [] : event.accounts;

type Signed = { value: { signedMessage: Uint8Array; signature: Uint8Array } };

const signed = (outcome: { value: unknown } | { error: unknown }): Signed => {
  if ("error" in outcome) {
    throw outcome.error;
  }
  return outcome as Signed;
};

/** The sign log is written asynchronously: waits until it holds `count` entries. */
async function signLogOf(r: Rig, count: number) {
  for (let i = 0; i < 100; i++) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- polling
    const log = await r.engine.requests.signLog();
    if (log.length >= count) {
      return log;
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- polling
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return r.engine.requests.signLog();
}

async function connect(r: Rig, purposes: string[]): Promise<BitcoinWalletAccount[]> {
  const pending = r.engine.bitcoinWallet.handle(SITE, {
    method: "bitcoin:connect",
    params: { purposes },
  });
  await until(() => r.engine.connections.pending().length > 0);
  const [entry] = r.engine.connections.pending();
  expect(entry).toMatchObject({ namespace: "bip122", kind: "connect" });
  const preview = await r.engine.connections.previewConnection(entry?.id ?? "");
  await r.engine.connections.approveConnection(entry?.id ?? "", {
    accounts: [],
    network: MAINNET,
    scopes: Object.fromEntries(
      Object.entries(preview.scopes).map(([net, scope]) => [net, scope.availableAccounts]),
    ),
  });
  return ((await pending) as { accounts: BitcoinWalletAccount[] }).accounts;
}

async function sign(r: Rig, address: string, text: string) {
  const call = r.engine.bitcoinWallet.handle(SITE, {
    method: "bitcoin:signMessage",
    params: { account: address, message: new TextEncoder().encode(text) },
  });
  const settled = call.then((value) => ({ value })).catch((error: unknown) => ({ error }));
  const open = () =>
    Object.values(r.engine.requests.getState().requests).filter(
      (entry) => entry.stage === "awaiting-approval",
    );
  await until(() => open().length > 0);
  const [request] = open();
  if (request === undefined) {
    throw new Error("no pending request");
  }
  return {
    request,
    settled,
    approve: async () =>
      r.engine.requests.approve(request.id, "bitcoin-sign", approval(request, PW)),
  };
}

describe("bitcoin provider over a real kernel", () => {
  it("connects with the group's bip84 and bip86 first receive addresses", async () => {
    const r = await rig();
    try {
      const accounts = await connect(r, ["ordinals", "payment"]);
      expect(accounts.map((a) => a.address)).toStrictEqual([BIP86_FIRST, BIP84_FIRST]);
      expect(accounts[0]?.publicKey).toHaveLength(32);
      expect(accounts[1]?.publicKey).toHaveLength(33);
      expect(accounts[0]?.chains).toStrictEqual(["bitcoin:mainnet"]);
      const scope = Object.values(r.engine.connections.getState().sessions)[0]?.scopes[MAINNET];
      expect(scope?.methods).toContain("bitcoin:signMessage");
      expect(scope?.accounts).toStrictEqual([
        `${MAINNET}:${BIP84_FIRST}`,
        `${MAINNET}:${BIP86_FIRST}`,
      ]);
      // The xpub path the engine already uses agrees with the address it hands out.
      const account = await chains(r.wallet).account({
        walletId: r.walletId,
        groupIndex: 0,
        template: "btc.bip84",
        network: MAINNET,
      });
      expect(firstAddress(account)).toBe(BIP84_FIRST);
    } finally {
      await r.engine.destroy();
      await r.wallet.destroy();
    }
  });

  it("signs a message with a BIP-322 simple signature the verifier accepts, for both accounts", async () => {
    const r = await rig();
    try {
      await connect(r, ["payment", "ordinals"]);
      for (const address of [BIP84_FIRST, BIP86_FIRST]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one request at a time per origin
        const { request, settled, approve } = await sign(r, address, "Hello Bitcoin");
        expect(request).toMatchObject({
          method: "bitcoin-sign",
          network: MAINNET,
          display: { kind: "bitcoin.sign", message: { kind: "text", text: "Hello Bitcoin" } },
        });
        // oxlint-disable-next-line eslint/no-await-in-loop -- see above
        await approve();
        // oxlint-disable-next-line eslint/no-await-in-loop -- see above
        const result = signed(await settled);
        expect(new TextDecoder().decode(result.value.signedMessage)).toBe("Hello Bitcoin");
        expect(
          verifyBitcoinMessage(
            address,
            "Hello Bitcoin",
            `smp${Buffer.from(result.value.signature).toString("base64")}`,
            MAINNET,
          ),
        ).toBe(true);
      }
      const log = await signLogOf(r, 2);
      expect(log.map((e) => e.summary)).toStrictEqual(["bitcoin message", "bitcoin message"]);
    } finally {
      await r.engine.destroy();
      await r.wallet.destroy();
    }
  });

  it("emits empty accounts when the active group changes to an ungranted group", async () => {
    const r = await rig();
    try {
      await connect(r, ["payment"]);
      const events: BitcoinEvent[] = [];
      r.engine.bitcoinWallet.subscribe((event) => events.push(event));
      const index = r.engine.accounts.addGroup(r.walletId);
      r.engine.accounts.select(r.walletId, index);
      await until(() => events.length > 0);
      expect(events[0]?.origin).toBe(SITE);
      expect(accountsOf(events[0])).toStrictEqual([]);
      expect(r.engine.connections.session(SITE)?.scopes[MAINNET]?.accounts).toStrictEqual([
        `${MAINNET}:${BIP84_FIRST}`,
        `${MAINNET}:${BIP86_FIRST}`,
      ]);
      r.engine.accounts.select(r.walletId, 0);
      await until(() => events.length > 1);
      expect(accountsOf(events[1]).map((a) => a.address)).toStrictEqual([BIP84_FIRST, BIP86_FIRST]);
    } finally {
      await r.engine.destroy();
      await r.wallet.destroy();
    }
  });

  it("refuses non-UTF-8 bytes and an account outside the session", async () => {
    const r = await rig();
    try {
      await connect(r, ["payment"]);
      await expect(
        r.engine.bitcoinWallet.handle(SITE, {
          method: "bitcoin:signMessage",
          params: { account: BIP84_FIRST, message: new Uint8Array([0xff]) },
        }),
      ).rejects.toMatchObject({ code: 4200 });
      await expect(
        r.engine.bitcoinWallet.handle(SITE, {
          method: "bitcoin:signMessage",
          params: { account: "bc1qother", message: new TextEncoder().encode("x") },
        }),
      ).rejects.toMatchObject({ code: 4100 });
      expect(Object.keys(r.engine.requests.getState().requests)).toHaveLength(0);
    } finally {
      await r.engine.destroy();
      await r.wallet.destroy();
    }
  });
});

const scriptOf = (address: string): Uint8Array =>
  OutScript.encode(Address(NETWORK).decode(address));

/** A PSBT spending one prevout of `from` (a wallet address) to `to`, as a dApp builds it. */
const PREVS = new Map<string, Uint8Array>();

const dappPsbt = (opts: {
  from: string;
  to: string;
  value: bigint;
  sighash?: number;
  foreignScript?: Uint8Array;
  /** Differentiator for the prevout's txid bytes, so batch PSBTs spend distinct outputs. */
  prevFill?: number;
}): Uint8Array => {
  const prev = new Transaction({ version: 2 });
  prev.addInput({
    txid: new Uint8Array(32).fill(opts.prevFill ?? 9),
    index: 0,
    sequence: 0xffffffff,
  });
  prev.addOutput({ script: opts.foreignScript ?? scriptOf(opts.from), amount: opts.value });
  PREVS.set(prev.id, prev.toBytes(true, false));
  const tx = new Transaction({ version: 2 });
  tx.addInput({
    txid: prev.id,
    index: 0,
    sequence: 0xfffffffd,
    witnessUtxo: { script: opts.foreignScript ?? scriptOf(opts.from), amount: opts.value },
    ...(opts.sighash === undefined ? {} : { sighashType: opts.sighash }),
  });
  tx.addOutput({
    script: scriptOf(opts.to),
    amount: opts.value - (opts.value > 5000n ? 1000n : 100n),
  });
  return tx.toPSBT(0);
};

const bitcoinRisk = (request: { risk: ReadonlyArray<{ code: string }> } | undefined) =>
  (request?.risk ?? []).filter((finding) => finding.code.startsWith("bitcoin-"));

const xpubOf = (account: Awaited<ReturnType<ReturnType<typeof chains>["account"]>>): string =>
  "xpub" in account ? (account.xpub ?? "") : "";

const firstSigned = (done: SignedPsbts): Uint8Array =>
  done.value[0]?.signedPsbt ?? new Uint8Array();

type SignedPsbts = { value: Array<{ signedPsbt: Uint8Array }> };

async function signPsbt(r: Rig, inputs: unknown[], method = "bitcoin:signTransaction") {
  const call = r.engine.bitcoinWallet.handle(SITE, { method, params: { inputs } });
  const settled = call.then((value) => ({ value })).catch((error: unknown) => ({ error }));
  const open = () =>
    Object.values(r.engine.requests.getState().requests).filter(
      (entry) => entry.stage === "awaiting-approval",
    );
  await Promise.race([until(() => open().length > 0), settled]);
  const [request] = open();
  return {
    request,
    settled,
    approve: async () =>
      r.engine.requests.approve(request?.id ?? "", "bitcoin-sign", approval(request, PW)),
  };
}

describe("bitcoin dApp PSBTs over a real kernel", () => {
  it("signs a marketplace listing (0x83) for the ordinals account and flags the risk", async () => {
    const r = await rig();
    try {
      await connect(r, ["payment", "ordinals"]);
      const psbt = dappPsbt({ from: BIP86_FIRST, to: BIP84_FIRST, value: 546n, sighash: 0x83 });
      const { request, settled, approve } = await signPsbt(r, [
        {
          psbt,
          inputsToSign: [
            { address: BIP86_FIRST, signingIndexes: [0], sigHash: "SINGLE|ANYONECANPAY" },
          ],
        },
      ]);
      expect(request?.display).toMatchObject({
        kind: "bitcoin.sign",
        psbts: [
          {
            verifiability: "partial",
            warnings: [{ kind: "unusual-own-output" }, { kind: "sighash-single-anyonecanpay" }],
          },
        ],
      });
      expect(bitcoinRisk(request)).toStrictEqual([
        { code: "bitcoin-sighash-single", level: "danger" },
        { code: "bitcoin-inscription-input", level: "warning" },
        { code: "bitcoin-unusual-output", level: "warning" },
      ]);
      expect(request?.checks).toContain("decode-partial");
      await approve();
      const done = (await settled) as SignedPsbts;
      const account = await chains(r.wallet).account({
        walletId: r.walletId,
        groupIndex: 0,
        template: "btc.bip86",
        network: MAINNET,
      });
      const signed = firstSigned(done);
      expect(verifyBitcoinPsbtSignatures(signed, [0], xpubOf(account), "btc.bip86", MAINNET)).toBe(
        true,
      );
      expect(Transaction.fromPSBT(signed).getInput(0).sighashType).toBe(0x83);
    } finally {
      await r.engine.destroy();
      await r.wallet.destroy();
    }
  });

  it("signs a payment input with ALL and nothing to flag; the log says `bitcoin psbt 1`", async () => {
    const r = await rig();
    try {
      await connect(r, ["payment"]);
      const psbt = dappPsbt({
        from: BIP84_FIRST,
        to: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
        value: 100_000n,
      });
      const { request, settled, approve } = await signPsbt(r, [
        { psbt, inputsToSign: [{ address: BIP84_FIRST, signingIndexes: [0] }] },
      ]);
      expect(bitcoinRisk(request)).toStrictEqual([]);
      expect(request?.checks).toStrictEqual([]);
      await approve();
      const done = (await settled) as SignedPsbts;
      const account = await chains(r.wallet).account({
        walletId: r.walletId,
        groupIndex: 0,
        template: "btc.bip84",
        network: MAINNET,
      });
      expect(
        verifyBitcoinPsbtSignatures(firstSigned(done), [0], xpubOf(account), "btc.bip84", MAINNET),
      ).toBe(true);
      const log = await signLogOf(r, 1);
      expect(log[0]?.summary).toBe("bitcoin psbt 1");
    } finally {
      await r.engine.destroy();
      await r.wallet.destroy();
    }
  });

  it("signAndSend finalizes, broadcasts through esplora and returns the txid", async () => {
    const r = await rig();
    try {
      await connect(r, ["payment"]);
      broadcasts.length = 0;
      const psbt = dappPsbt({
        from: BIP84_FIRST,
        to: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
        value: 100_000n,
      });
      const { settled, approve, request } = await signPsbt(
        r,
        [
          {
            psbt,
            chain: "bitcoin:mainnet",
            inputsToSign: [{ address: BIP84_FIRST, signingIndexes: [0] }],
          },
        ],
        "bitcoin:signAndSendTransaction",
      );
      await approve();
      const done = (await settled) as {
        value: Array<{ txId: string; signedPsbt: Uint8Array }>;
      };
      // The handler returns the locally computed txid of the signed bytes it broadcast, with the
      // signed PSBT of the same transaction.
      const [sent] = done.value;
      const finalized = Transaction.fromPSBT(firstSigned(done));
      finalized.finalize();
      expect(finalized.id).toBe(sent?.txId);
      expect(sent?.txId).toBe(Transaction.fromRaw(hex.decode(postedWire())).id);
      await until(() => true);
      expect(request?.method).toBe("bitcoin-sign");
    } finally {
      await r.engine.destroy();
      await r.wallet.destroy();
    }
  });

  it("a refused second PSBT rejects the page; the first txid went out and stays tracked", async () => {
    const r = await rig();
    try {
      await connect(r, ["payment"]);
      resetBroadcastMock();
      refusePostAt = 1;
      const first = dappPsbt({
        from: BIP84_FIRST,
        to: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
        value: 100_000n,
      });
      const second = dappPsbt({
        from: BIP84_FIRST,
        to: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
        value: 50_000n,
        prevFill: 8,
      });
      const { request, settled, approve } = await signPsbt(
        r,
        [
          {
            psbt: first,
            chain: "bitcoin:mainnet",
            inputsToSign: [{ address: BIP84_FIRST, signingIndexes: [0] }],
          },
          {
            psbt: second,
            chain: "bitcoin:mainnet",
            inputsToSign: [{ address: BIP84_FIRST, signingIndexes: [0] }],
          },
        ],
        "bitcoin:signAndSendTransaction",
      );
      await approve()
        .then(() => undefined)
        .catch(() => undefined);
      const outcome = await settled;
      // The page is told which input the network refused and which txid already went out.
      expect(broadcasts).toHaveLength(2);
      const [wire0] = broadcasts;
      const txid0 = Transaction.fromRaw(hex.decode(String(wire0))).id;
      expect(outcome).toMatchObject({
        error: { message: expect.stringContaining("refused transaction 1") },
      });
      expect(outcome).toMatchObject({ error: { message: expect.stringContaining(txid0) } });
      // The refused PSBT was posted exactly once and failed; the first is submitted/tracked.
      const txs = Object.values(r.engine.transactions.getState().txs);
      expect(txs.filter((tx) => tx.state === "submitted").map((tx) => tx.hash)).toStrictEqual([
        txid0,
      ]);
      expect(txs.filter((tx) => tx.state === "failed")).toHaveLength(1);
      expect(r.engine.requests.getState().requests[String(request?.id)]?.stage).toBe("submitted");
    } finally {
      resetBroadcastMock();
      await r.engine.destroy();
      await r.wallet.destroy();
    }
  });

  it("a store failure on a broadcast PSBT's submitted row never reaches the page", async () => {
    const r = await rig();
    try {
      await connect(r, ["payment"]);
      resetBroadcastMock();
      const batch = async (nth: number) => {
        failPut.fail = txRowPut(['"state":"submitted"'], nth);
        const first = dappPsbt({
          from: BIP84_FIRST,
          to: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
          value: 100_000n,
        });
        const second = dappPsbt({
          from: BIP84_FIRST,
          to: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
          value: 50_000n,
          prevFill: 8,
        });
        const { settled, approve } = await signPsbt(
          r,
          [
            {
              psbt: first,
              chain: "bitcoin:mainnet",
              inputsToSign: [{ address: BIP84_FIRST, signingIndexes: [0] }],
            },
            {
              psbt: second,
              chain: "bitcoin:mainnet",
              inputsToSign: [{ address: BIP84_FIRST, signingIndexes: [0] }],
            },
          ],
          "bitcoin:signAndSendTransaction",
        );
        await approve();
        const done = (await settled) as {
          value: Array<{ txId: string; signedPsbt: Uint8Array }>;
        };
        const txids = broadcasts.map((body) => Transaction.fromRaw(hex.decode(body)).id);
        expect(txids).toHaveLength(2);
        expect(done.value.map((entry) => entry.txId)).toStrictEqual(txids);
        for (const [index, entry] of done.value.entries()) {
          const finalized = Transaction.fromPSBT(entry.signedPsbt);
          finalized.finalize();
          expect(finalized.id).toBe(txids[index]);
        }
      };
      await batch(1);
      resetBroadcastMock();
      await batch(2);
    } finally {
      resetBroadcastMock();
      await r.engine.destroy();
      await r.wallet.destroy();
    }
  });

  it("a durable write failure stops the batch and names what went out, not a refusal", async () => {
    const r = await rig();
    try {
      await connect(r, ["payment"]);
      resetBroadcastMock();
      // Item 1's durable (pre-broadcast) write throws — it never reaches the endpoint.
      failPut.fail = txRowPut(['"state":"signed"', '"hash":"'], 2);
      const first = dappPsbt({
        from: BIP84_FIRST,
        to: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
        value: 100_000n,
      });
      const second = dappPsbt({
        from: BIP84_FIRST,
        to: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
        value: 50_000n,
        prevFill: 8,
      });
      const { settled, approve } = await signPsbt(
        r,
        [
          {
            psbt: first,
            chain: "bitcoin:mainnet",
            inputsToSign: [{ address: BIP84_FIRST, signingIndexes: [0] }],
          },
          {
            psbt: second,
            chain: "bitcoin:mainnet",
            inputsToSign: [{ address: BIP84_FIRST, signingIndexes: [0] }],
          },
        ],
        "bitcoin:signAndSendTransaction",
      );
      await approve()
        .then(() => undefined)
        .catch(() => undefined);
      const outcome = await settled;
      expect(broadcasts).toHaveLength(1); // only item 0 ever left
      const [wire0] = broadcasts;
      const txid0 = Transaction.fromRaw(hex.decode(String(wire0))).id;
      expect(outcome).toMatchObject({
        error: { message: expect.stringContaining("transaction 1 was not sent") },
      });
      expect(outcome).toMatchObject({ error: { message: expect.stringContaining(txid0) } });
      expect(outcome).not.toMatchObject({
        error: { message: expect.stringContaining("network refused") },
      });
      const submitted = Object.values(r.engine.transactions.getState().txs).filter(
        (tx) => tx.state === "submitted",
      );
      expect(submitted.map((tx) => tx.hash)).toStrictEqual([txid0]);
    } finally {
      resetBroadcastMock();
      await r.engine.destroy();
      await r.wallet.destroy();
    }
  });

  it("signs a mixed payment+ordinals request: the ordinals delivery shows as an unusual own-address outflow", async () => {
    const r = await rig();
    try {
      await connect(r, ["payment", "ordinals"]);
      // An inscription-purchase-shaped PSBT: the payment input funds, the ordinals
      // address receives — the wallet's own delivery on its receive chain, shown as an
      // outflow to its own address at an unusual path.
      const psbt = dappPsbt({ from: BIP84_FIRST, to: BIP86_FIRST, value: 100_000n });
      const { request, settled, approve } = await signPsbt(r, [
        { psbt, inputsToSign: [{ address: BIP84_FIRST, signingIndexes: [0] }] },
      ]);
      expect(request?.display).toMatchObject({
        kind: "bitcoin.sign",
        psbts: [{ outflows: [{ ownPath: "m/86'/0'/0'/0/0", verified: true }] }],
      });
      await approve();
      const done = (await settled) as SignedPsbts;
      const account = await chains(r.wallet).account({
        walletId: r.walletId,
        groupIndex: 0,
        template: "btc.bip84",
        network: MAINNET,
      });
      expect(
        verifyBitcoinPsbtSignatures(firstSigned(done), [0], xpubOf(account), "btc.bip84", MAINNET),
      ).toBe(true);
    } finally {
      await r.engine.destroy();
      await r.wallet.destroy();
    }
  });

  it("refuses an input that is not the wallet's, a sighash mismatch and a wrong declared purpose", async () => {
    const r = await rig();
    try {
      await connect(r, ["payment", "ordinals"]);
      const foreign = dappPsbt({
        from: BIP84_FIRST,
        to: BIP84_FIRST,
        value: 100_000n,
        foreignScript: scriptOf("bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4"),
      });
      const refuse = async (inputs: unknown[]) => {
        const { settled } = await signPsbt(r, inputs);
        return settled;
      };
      await expect(
        refuse([{ psbt: foreign, inputsToSign: [{ address: BIP84_FIRST, signingIndexes: [0] }] }]),
      ).resolves.toMatchObject({ error: { code: -32_602 } });
      const sighashed = dappPsbt({
        from: BIP84_FIRST,
        to: BIP84_FIRST,
        value: 100_000n,
        sighash: 0x83,
      });
      await expect(
        refuse([
          { psbt: sighashed, inputsToSign: [{ address: BIP84_FIRST, signingIndexes: [0] }] },
        ]),
      ).resolves.toMatchObject({ error: { code: -32_602 } });
      // Declared payment but the prevout is the ordinals address.
      const ordPrevout = dappPsbt({ from: BIP86_FIRST, to: BIP84_FIRST, value: 100_000n });
      await expect(
        refuse([
          { psbt: ordPrevout, inputsToSign: [{ address: BIP84_FIRST, signingIndexes: [0] }] },
        ]),
      ).resolves.toMatchObject({ error: { code: -32_602 } });
      const plain = dappPsbt({ from: BIP84_FIRST, to: BIP84_FIRST, value: 100_000n });
      await expect(
        refuse([
          {
            psbt: plain,
            inputsToSign: [{ address: BIP84_FIRST, signingIndexes: [0], sigHash: "NONE" }],
          },
        ]),
      ).resolves.toMatchObject({ error: { code: -32_602 } });
      await expect(
        refuse([{ psbt: plain, inputsToSign: [{ address: "bc1qother", signingIndexes: [0] }] }]),
      ).resolves.toMatchObject({ error: { code: 4100 } });
    } finally {
      await r.engine.destroy();
      await r.wallet.destroy();
    }
  });

  it("flags a postage-size input signed with ALL as a danger", async () => {
    const r = await rig();
    try {
      await connect(r, ["ordinals"]);
      const psbt = dappPsbt({ from: BIP86_FIRST, to: BIP84_FIRST, value: 546n });
      const { request } = await signPsbt(r, [
        { psbt, inputsToSign: [{ address: BIP86_FIRST, signingIndexes: [0] }] },
      ]);
      expect(bitcoinRisk(request)).toStrictEqual([
        { code: "bitcoin-inscription-input", level: "danger" },
        { code: "bitcoin-unusual-output", level: "warning" },
      ]);
    } finally {
      await r.engine.destroy();
      await r.wallet.destroy();
    }
  });
});
