/* oxlint-disable typescript/no-unsafe-type-assertion -- page evaluate results are untyped */
import { randomBytes } from "node:crypto";
/**
 * The injected EIP-1193/EIP-6963 provider against a real `Eip1193Handler`: the provider script is
 * installed via `addInitScript`, the page's `ReactNativeWebView.postMessage` forwards to a
 * Node-side `createBrowserBridge` (via `exposeBinding`), and the bridge's `inject` evaluates
 * `__qntxReceive` in the page. Page interactions run as string evaluates so they are not
 * typechecked against Node globals — the page's API is declared by the injected script and the test
 * page, not by this spec.
 */

import { ed25519 } from "@noble/curves/ed25519.js";
import { expect, test } from "@playwright/test";
import type { BrowserContext, Page } from "@playwright/test";
import { Address, OutScript, Transaction } from "@scure/btc-signer";
import { NETWORK } from "@scure/btc-signer/utils.js";

import { Keys, KeysSigner, verifyEvent } from "@qntx/nostr";
import type { Event } from "@qntx/nostr";
import type { NostrKeyRef, Wallet } from "@qntx/wallet";
import {
  bitcoinAddressFromXpub,
  bitcoinPubkeyFromXpub,
  verifyBitcoinMessage,
} from "@qntx/wallet-chains/bitcoin";
import { solanaAddressFromPublicKey, verifySolanaSignature } from "@qntx/wallet-chains/solana";
import { createNodeWallet, createSoftwarePasskey } from "@qntx/wallet-worker/node";
import { chains } from "@qntx/wallet/chains";
import type { WalletSigner } from "@qntx/wallet/nostr";

import { prepareDappPsbts, signDappPsbts } from "../../src/chains/bitcoin-dapp.ts";
import type { Esplora } from "../../src/chains/bitcoin.ts";
import { BitcoinWalletHandler } from "../../src/connect/bitcoin.ts";
import { ConnectionController } from "../../src/connect/controller.ts";
import { Eip1193Handler } from "../../src/connect/eip1193.ts";
import { BROWSER_PROVIDERS, createBrowserBridge, injectedScript } from "../../src/connect/index.ts";
import type { BrowserProvider, ProviderInfo } from "../../src/connect/index.ts";
import { Nip07Handler } from "../../src/connect/nip07.ts";
import { SolanaWalletHandler } from "../../src/connect/solana.ts";
import { TronWalletHandler } from "../../src/connect/tron.ts";
import { WeblnHandler } from "../../src/connect/webln.ts";
import { NetworkController } from "../../src/networks/controller.ts";
import { RequestController } from "../../src/requests/controller.ts";
import type { SparkController } from "../../src/spark/controller.ts";
import { createMemoryEngineStore } from "../../src/store/memory.ts";
import { TransactionController } from "../../src/transactions/controller.ts";
import { approval } from "../approval.ts";
import { bookDeps, simulateSolanaStub, tokensStub, idleNetworkDeps } from "../send-helpers.ts";

const KERNEL_URL = new URL("../../../wallet-worker/dist/kernel.node.js", import.meta.url);
const PASSWORD = "correct horse battery staple";
const VERIFY = { kind: "password" as const, password: PASSWORD };
const MAINNET = "eip155:1";
const MNEMONIC = "legal winner thank year wave sausage worth useful legal winner thank yellow";
const PAGE_URL = "http://localhost:4176/connect.html";
const logger = { warn: () => undefined };

const NOSTR_KEYS = Keys.generate();
const NOSTR_PUBKEY = NOSTR_KEYS.publicKey;
const SOL_SECRET = new Uint8Array(32).fill(3);
const SOL_PUBKEY = ed25519.getPublicKey(SOL_SECRET);
const SOL_ADDR = solanaAddressFromPublicKey(SOL_PUBKEY);
const TRON_ADDR = "TUDfYqdjmd8fM7n3Q9a9Y4Z5Z6Z7Z8Z9Z0x";
const TRON_NET = "tron:728126428";
const SOL_NET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const BTC_NET = "bip122:000000000019d6689c085ae165831e93";
const solanaSignBytes = (message: Uint8Array): Uint8Array => ed25519.sign(message, SOL_SECRET);
const NOSTR_REF: NostrKeyRef = { kind: "derived", walletId: "w", index: 0 };
const nostrSigner = new KeysSigner(NOSTR_KEYS);
const walletSigner: WalletSigner = {
  getPublicKey: async () => {
    const r = await nostrSigner.getPublicKey();
    return r;
  },
  signEvent: async (e) => {
    const r = await nostrSigner.signEvent(e);
    return r;
  },
  nip04Encrypt: async (p, t) => {
    const r = await nostrSigner.nip04Encrypt(p, t);
    return r;
  },
  nip04Decrypt: async (p, t) => {
    const r = await nostrSigner.nip04Decrypt(p, t);
    return r;
  },
  nip44Encrypt: async (p, t) => {
    const r = await nostrSigner.nip44Encrypt(p, t);
    return r;
  },
  nip44Decrypt: async (p, t) => {
    const r = await nostrSigner.nip44Decrypt(p, t);
    return r;
  },
  unwrapGiftWraps: async () => {
    await Promise.resolve();
    return [];
  },
};

const INFO: ProviderInfo = {
  name: "Qntx Wallet",
  icon: `data:image/png;base64,${"A".repeat(16)}`,
  rdns: "xyz.meowl",
};

/** A fresh in-memory engine store (the `send-helpers.ts` pattern). */
const memoryStore = async () => {
  await Promise.resolve();
  return createMemoryEngineStore();
};

/** No address has history: the scan finds nothing and a broadcast answers a fixed txid. */
const prevTxes = new Map<string, string>();
async function noHistory(path: string): Promise<unknown> {
  await Promise.resolve();
  const hex = /^\/tx\/([0-9a-f]{64})\/hex$/.exec(path);
  if (hex !== null) {
    return prevTxes.get(hex[1] ?? "") ?? "";
  }
  return [];
}

async function fixedTxid(): Promise<unknown> {
  await Promise.resolve();
  return "cd".repeat(32);
}

const fakeEsplora: Esplora = { get: noHistory, post: fixedTxid };

async function engineRig() {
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
  const { walletId } = await wallet.wallets.importMnemonic({
    mnemonic: MNEMONIC,
    factor: { kind: "password", password: PASSWORD },
  });
  const apis = chains(wallet);
  const bitcoinAccount = async (
    group: { walletId: string; groupIndex: number },
    network: string,
    purpose: "payment" | "ordinals",
  ) => {
    const template = purpose === "payment" ? "btc.bip84" : "btc.bip86";
    const account = await apis.account({ ...group, template, network });
    if (!("xpub" in account) || account.xpub === undefined) {
      throw new Error("no bitcoin account");
    }
    return {
      address: bitcoinAddressFromXpub(account.xpub, template, network, 0, 0),
      publicKey: bitcoinPubkeyFromXpub(account.xpub, template, network, 0, 0),
    };
  };
  const addressAt = async (groupIndex: number, network = MAINNET): Promise<string> => {
    const account = await apis.account({ walletId, groupIndex, template: "evm.bip44", network });
    return "address" in account ? account.address : "";
  };
  let counter = 0;
  const random = (n: number): Uint8Array => {
    counter += 1;
    return new Uint8Array(n).fill(counter % 251);
  };
  const networks = new NetworkController({
    ...idleNetworkDeps,
    fetch: async (_input, init) => {
      await Promise.resolve();
      const body: unknown = JSON.parse(typeof init?.body === "string" ? init.body : "{}");
      const id = typeof body === "object" && body !== null && "id" in body ? body.id : null;
      return Response.json({ jsonrpc: "2.0", id, result: "0x10" });
    },
    rpc: { [MAINNET]: ["https://rpc.example"] },
    openStore: memoryStore,
    logger,
  });
  const transactions = new TransactionController({
    wallet,
    chains: chains(wallet),
    networks,
    openStore: memoryStore,
    random,
    setTimer: () => () => undefined,
    now: () => 1000,
    logger,
  });
  await transactions.init();
  const requests = new RequestController({
    phishing: { check: () => "clear" },
    blindSigning: () => false,
    simulateSolana: simulateSolanaStub,
    tokens: tokensStub,
    transactions,
    ...bookDeps(),
    spark: {
      createInvoice: async () => {
        await Promise.resolve();
        return {
          id: "inv-1",
          invoice: "lnbc1testinvoice",
          paymentHash: new Uint8Array(32),
          amountSats: 100,
          expiresAtMs: 9999,
        };
      },
    } as unknown as SparkController,
    nostrSign: async (_ref, event): Promise<Event> => nostrSigner.signEvent(event),
    bitcoinPrepare: async (account, network, psbts) =>
      prepareDappPsbts(apis, fakeEsplora, account, network, psbts, new Set<string>()),
    bitcoinSignPsbts: async (account, network, prepared, send, verify) => {
      const { signedPsbts, txids } = await signDappPsbts(
        apis,
        prepared,
        send,
        verify,
        () => undefined,
        async (p, r) => transactions.submitDappBitcoin(network, account.walletId, p, r),
      );
      return { kind: "bitcoin.psbts" as const, signedPsbts, txids };
    },
    bitcoinSign: async (account, network, request, verify) => {
      const result = await apis.sign({
        request: {
          kind: "bitcoin.message",
          network,
          account: {
            kind: "hd",
            walletId: account.walletId,
            groupIndex: account.groupIndex,
            template: account.template,
          },
          address: account.address,
          message: request.message,
          format: "bip322-simple",
          change: 0,
          index: 0,
        },
        verify,
      });
      if (result.kind !== "bitcoin.message") {
        throw new Error("unexpected result");
      }
      return { kind: "bitcoin.message" as const, signature: result.signature };
    },
    solanaSign: async (_account, _network, request) => {
      await Promise.resolve();
      if (request.kind === "message") {
        return {
          kind: "solana.message" as const,
          signature: solanaSignBytes(request.message),
        };
      }
      throw new Error("solana transactions are not wired in this test");
    },
    fetch: globalThis.fetch,
    random,
    now: () => 1000,
    setTimer: () => () => undefined,
    logger,
  });
  await requests.init();
  const connections = new ConnectionController({
    phishing: { check: () => "clear" },
    setTimer: () => () => undefined,
    openStore: memoryStore,
    random,
    now: () => Date.now(),
    logger,
    allowLocalhost: true,
    selectedGroup: () => ({ walletId, groupIndex: 0 }),
    onSelectedGroup: () => () => undefined,
    invalidateAll: () => {
      requests.invalidateAll();
    },
    evmAddress: async (group: { walletId: string; groupIndex: number }, network: string) =>
      addressAt(group.groupIndex, network),
    enabledNetworks: () => [MAINNET, SOL_NET, BTC_NET],
    bitcoinAddress: async (group, network, purpose) => {
      const { address } = await bitcoinAccount(group, network, purpose);
      return address;
    },
    solanaAddress: async (_group: { walletId: string; groupIndex: number }, _network: string) => {
      await Promise.resolve();
      return SOL_ADDR;
    },
    tronAddress: async (_group: { walletId: string; groupIndex: number }, _network: string) => {
      await Promise.resolve();
      return TRON_ADDR;
    },
    nostrPubkey: async (ref) => {
      await Promise.resolve(ref);
      return NOSTR_PUBKEY;
    },
    invalidate: (origin) => requests.invalidateOrigin(origin),
  });
  await connections.init();
  const eip1193 = new Eip1193Handler({
    connections,
    requests,
    networks,
    defaultNetwork: () => MAINNET,
    isTracked: () => false,
    delegationState: async () => {
      await Promise.resolve();
      return { supported: true, state: "none" };
    },
    batches: {
      record: async () => {
        await Promise.resolve();
      },
      get: () => undefined,
    },
    txById: () => undefined,
    showCallsStatus: () => undefined,
    now: () => 0,
    random: (n) => new Uint8Array(n),
  });
  const nip07 = new Nip07Handler({
    connections,
    requests,
    signerFor: () => walletSigner,
  });
  const webln = new WeblnHandler({
    connections,
    requests,
    now: () => 1000,
    lightning: {
      spark: {
        accountBalance: () => 42000,
        paymentStatus: async () => {
          await Promise.resolve();
          return {
            status: "succeeded",
            outcome: "succeeded",
            preimage: new Uint8Array(32).fill(1),
          };
        },
      },
      network: "regtest",
      alias: "qntx-test",
      maxFee: () => 10,
    },
    sleep: async () => {
      await Promise.resolve();
    },
  });
  const solana = new SolanaWalletHandler({
    connections,
    requests,
    solanaAccount: async () => {
      await Promise.resolve();
      return { address: SOL_ADDR, publicKey: SOL_PUBKEY };
    },
    solanaNetwork: () => SOL_NET,
  });
  const bitcoin = new BitcoinWalletHandler({
    connections,
    requests,
    bitcoinAccount,
    bitcoinNetwork: () => BTC_NET,
  });
  const tron = new TronWalletHandler({
    connections,
    requests,
    transactions,
    tronNetworks: () => [TRON_NET],
    tronNetwork: () => TRON_NET,
    isTracked: () => false,
  });
  await connections.setActiveIdentity(NOSTR_REF);
  return { connections, requests, eip1193, nip07, webln, solana, bitcoin, tron, addressAt };
}

async function openConnect(
  context: BrowserContext,
  providers: ReadonlyArray<BrowserProvider> = BROWSER_PROVIDERS,
) {
  const rig = await engineRig();
  const page = await context.newPage();
  const deliveries: string[] = [];
  const calls: string[] = [];
  for (const handler of [rig.nip07, rig.webln, rig.tron]) {
    const handle = handler.handle.bind(handler);
    handler.handle = async (origin, input) => {
      calls.push(input.method);
      return handle(origin, input);
    };
  }
  const bridge = createBrowserBridge({
    providers,
    eip1193: rig.eip1193,
    nip07: rig.nip07,
    webln: rig.webln,
    solana: rig.solana,
    bitcoin: rig.bitcoin,
    tron: rig.tron,
    connections: rig.connections,
    inject: (script) => {
      deliveries.push(script);
      void page.evaluate(script);
    },
    now: () => Date.now(),
  });
  page.once("close", bridge.dispose);
  await page.exposeBinding("__qntxPostToHost", ({ frame }, json: string) => {
    bridge.message({ origin: frame.url(), isMainFrame: frame === page.mainFrame() }, json);
  });
  await page.addInitScript(`window.ReactNativeWebView = { postMessage: window.__qntxPostToHost };`);
  await page.addInitScript(injectedScript(INFO, providers));
  await page.goto(PAGE_URL);
  bridge.navigated(PAGE_URL);
  return { page, rig, deliveries, calls };
}

const request = async (page: Page, method: string, params?: unknown): Promise<unknown> =>
  page.evaluate(`window.ethereum.request(${JSON.stringify({ method, params })})`);

const announcedUuid = async (page: Page): Promise<unknown> =>
  page.evaluate(`new Promise((resolve) => {
    window.addEventListener("eip6963:announceProvider", (e) => resolve(e.detail.info.uuid));
    window.dispatchEvent(new Event("eip6963:requestProvider"));
  })`);

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const discover = async (page: Page, extras: string[]) => {
  const result = await page.evaluate<{ uuids: string[] }>(`(() => {
      const uuids = [];
      let tron = 0;
      window.addEventListener("eip6963:announceProvider", e => uuids.push(e.detail.info.uuid));
      window.addEventListener("TIP6963:announceProvider", () => tron++);
      window.dispatchEvent(new Event("eip6963:requestProvider"));
      window.dispatchEvent(new Event("TIP6963:requestProvider"));
      return {
        uuids, tron,
        globals: ["ethereum", "tron", "tronLink", "tronWeb", "nostr", "webln"].filter(k => k in window),
        chains: window.__getWallets().get().map(w => [...w.chains]),
      };
    })()`);
  expect(result).toStrictEqual({
    uuids: [expect.stringMatching(UUID_V4)],
    tron: 0,
    globals: ["ethereum", ...extras],
    chains: [
      ["solana:mainnet", "solana:devnet"],
      ["bitcoin:mainnet", "bitcoin:testnet"],
    ],
  });
  return result.uuids[0];
};

async function approveNostr(
  page: Page,
  connections: ConnectionController,
  signing: "ask" | "always",
) {
  const key = page.evaluate("window.nostr.getPublicKey()");
  await expect.poll(() => connections.pending().length, { timeout: 10_000 }).toBe(1);
  const [pending] = connections.pending();
  await connections.approveConnection(pending?.id ?? "", {
    accounts: [],
    network: "",
    nostr: { pubkey: NOSTR_PUBKEY, policy: { signing, decrypt: false } },
  });
  expect(await key).toBe(NOSTR_PUBKEY);
}

async function approveWebln(page: Page, connections: ConnectionController) {
  const enabled = page.evaluate("window.webln.enable()");
  await expect.poll(() => connections.pending().length, { timeout: 10_000 }).toBe(1);
  const [pending] = connections.pending();
  await connections.approveConnection(pending?.id ?? "", {
    accounts: [],
    network: "",
    lightning: { policy: { balance: true } },
  });
  expect(await enabled).toBe(true);
}

test("discovers only installed providers across reloads", async ({ context }) => {
  const base = ["eip1193", "solana", "bitcoin"] as const;
  const { page, rig, deliveries, calls } = await openConnect(context, base);
  await page.addInitScript({ path: "tests/browser/getwallets.js" });
  await page.reload();
  const doc = await discover(page, []);
  expect(await request(page, "eth_chainId")).toBe("0x1");
  await page.evaluate(`Promise.all([["tron", "tron_requestAccounts"], ["nostr", "getPublicKey"], ["webln", "enable"]]
    .map(([provider, method], i) => window.ReactNativeWebView.postMessage(JSON.stringify({
      qntx: 1, doc: ${JSON.stringify(doc)}, id: i + 2, provider, method,
    }))))`);
  expect(calls).toStrictEqual([]);
  expect(deliveries).toHaveLength(4);
  for (const reply of deliveries.slice(1)) {
    expect(reply).toContain(String.raw`\"code\":4200`);
  }
  expect(rig.connections.pending()).toHaveLength(0);
  expect(Object.keys(rig.requests.getState().requests)).toHaveLength(0);
  expect(await page.evaluate("window.ethEvents")).toStrictEqual([]);
  await page.reload();
  expect(await discover(page, [])).not.toBe(doc);
  expect(await request(page, "eth_chainId")).toBe("0x1");

  const extra = await openConnect(context, [...base, "nostr", "webln"]);
  await extra.page.addInitScript({ path: "tests/browser/getwallets.js" });
  await extra.page.reload();
  await discover(extra.page, ["nostr", "webln"]);
  await approveNostr(extra.page, extra.rig.connections, "ask");
  await approveWebln(extra.page, extra.rig.connections);
  expect(extra.calls).toStrictEqual(["getPublicKey", "enable"]);
});

test("EIP-6963 announce carries the frozen provider and a per-document uuid", async ({
  context,
}) => {
  const { page } = await openConnect(context);
  const detail = await page.evaluate(`new Promise((resolve) => {
    window.addEventListener("eip6963:announceProvider", (e) => {
      const d = e.detail;
      resolve({
        info: d.info,
        frozen: Object.isFrozen(d.provider) && Object.isFrozen(d.info),
      });
    });
    window.dispatchEvent(new Event("eip6963:requestProvider"));
  })`);
  expect(detail).toMatchObject({ info: { rdns: INFO.rdns }, frozen: true });
  expect(detail).toMatchObject({ info: { uuid: expect.stringMatching(UUID_V4) } });
});

test("each document announces a different uuid, and a foreign doc's reply settles nothing", async ({
  context,
}) => {
  const first = await openConnect(context);
  const second = await openConnect(context);
  const uuidA = await announcedUuid(first.page);
  const uuidB = await announcedUuid(second.page);
  expect(uuidA).toMatch(UUID_V4);
  expect(uuidB).toMatch(UUID_V4);
  expect(uuidA).not.toBe(uuidB);

  // eth_requestAccounts stays pending until approval, so only the injected replies can settle it.
  const outcome = await first.page.evaluate(`(async () => {
    // The id space is shared with every injected provider (TRON's install-time
    // tron_getProviderState takes id 1), so read the id this request actually got.
    let requestId;
    const post = window.ReactNativeWebView.postMessage.bind(window.ReactNativeWebView);
    window.ReactNativeWebView.postMessage = (json) => {
      const message = JSON.parse(json);
      if (message.method === "eth_requestAccounts") requestId = message.id;
      return post(json);
    };
    const pending = window.ethereum.request({ method: "eth_requestAccounts" });
    globalThis.__qntxReceive(JSON.stringify({
      qntx: 1, doc: "00000000-0000-4000-8000-000000000000", id: requestId, result: "WRONG",
    }));
    const afterForeign = await Promise.race([
      pending.then(() => "settled"),
      new Promise((resolve) => setTimeout(() => resolve("pending"), 200)),
    ]);
    globalThis.__qntxReceive(JSON.stringify({
      qntx: 1, doc: ${JSON.stringify(String(uuidA))}, id: requestId, result: "0x1",
    }));
    return [afterForeign, await pending];
  })()`);
  expect(outcome).toStrictEqual(["pending", "0x1"]);
});

test("a cross-origin subframe gets no provider", async ({ context }) => {
  const { page } = await openConnect(context);
  // A sandboxed srcdoc frame has an opaque origin: cross-origin to the page, yet it still runs
  // the init scripts, as a bridge injected into every frame would.
  await page.evaluate(`new Promise((resolve) => {
    const frame = document.createElement("iframe");
    frame.setAttribute("sandbox", "allow-scripts");
    frame.srcdoc = "<!doctype html><title>widget</title>";
    frame.addEventListener("load", resolve, { once: true });
    document.body.append(frame);
  })`);
  const frame = page.frames().find((f) => f !== page.mainFrame());
  if (frame === undefined) {
    throw new Error("the subframe did not load");
  }
  expect(await frame.evaluate(`typeof window.ReactNativeWebView`)).toBe("object");
  expect(await frame.evaluate(`typeof window.ethereum`)).toBe("undefined");
  expect(await page.evaluate(`typeof window.ethereum`)).toBe("object");
});

test("the provider exposes request/on/removeListener only", async ({ context }) => {
  const { page } = await openConnect(context);
  const keys = await page.evaluate(`Object.keys(window.ethereum).toSorted()`);
  expect(keys).toEqual(["on", "removeListener", "request"]);
});

test("eth_chainId and empty eth_accounts before connecting", async ({ context }) => {
  const { page } = await openConnect(context);
  expect(await request(page, "eth_chainId")).toBe("0x1");
  expect(await request(page, "eth_accounts")).toEqual([]);
});

test("connect → accountsChanged → personal_sign recovers the approved account", async ({
  context,
}) => {
  const { page, rig } = await openConnect(context);

  const requestAccounts = request(page, "eth_requestAccounts");
  await expect.poll(() => rig.connections.pending().length, { timeout: 10_000 }).toBe(1);
  const account = await rig.addressAt(0, MAINNET);
  const [pending] = rig.connections.pending();
  await rig.connections.approveConnection(pending?.id ?? "", {
    accounts: [account],
    network: MAINNET,
  });
  expect(await requestAccounts).toStrictEqual([account.toLowerCase()]);

  await expect
    .poll(async () => page.evaluate(`globalThis.ethEvents.length`), { timeout: 10_000 })
    .toBeGreaterThan(0);

  const recover = page.evaluate(`globalThis.viemRecover("hello qntx")`);
  await expect
    .poll(
      () =>
        Object.values(rig.requests.getState().requests).some(
          (r) => r.stage === "awaiting-approval",
        ),
      { timeout: 10_000 },
    )
    .toBe(true);
  const sign = Object.values(rig.requests.getState().requests).find(
    (r) => r.stage === "awaiting-approval",
  );
  await rig.requests.approve(sign?.id ?? "", "evm-sign", approval(sign, VERIFY));
  expect(String(await recover).toLowerCase()).toBe(account.toLowerCase());
});

test("window.nostr getPublicKey → approve → signEvent verifies", async ({ context }) => {
  const { page, rig } = await openConnect(context);

  await approveNostr(page, rig.connections, "ask");

  const sign = page.evaluate<Event>(
    `window.nostr.signEvent({ kind: 1, content: "hello qntx", created_at: ${Math.floor(Date.now() / 1000)}, tags: [] })`,
  );
  await expect
    .poll(
      () =>
        Object.values(rig.requests.getState().requests).some(
          (r) => r.stage === "awaiting-approval",
        ),
      { timeout: 10_000 },
    )
    .toBe(true);
  const pendingSign = Object.values(rig.requests.getState().requests).find(
    (r) => r.stage === "awaiting-approval",
  );
  await rig.requests.approve(pendingSign?.id ?? "", "nostr-sign", approval(pendingSign));
  const signed: Event = await sign;
  expect(verifyEvent(signed)).toBe(true);
  expect(signed.id).toMatch(/^[0-9a-f]{64}$/);
});

test("policy 'always' signs a kind-1 event without an approval", async ({ context }) => {
  const { page, rig } = await openConnect(context);

  await approveNostr(page, rig.connections, "always");

  const signed = await page.evaluate<Event>(
    `window.nostr.signEvent({ kind: 1, content: "hello qntx", created_at: ${Math.floor(Date.now() / 1000)}, tags: [] })`,
  );
  expect(Object.values(rig.requests.getState().requests)).toHaveLength(0);
  expect(verifyEvent(signed)).toBe(true);
});

test("window.webln enable → getInfo → makeInvoice approved through the pipeline", async ({
  context,
}) => {
  const { page, rig } = await openConnect(context);

  await approveWebln(page, rig.connections);

  const info = await page.evaluate(`window.webln.getInfo()`);
  expect(info).toMatchObject({ node: { alias: "qntx-test" } });

  const invoicePromise = page.evaluate(
    `window.webln.makeInvoice({ amount: 100, defaultMemo: "hi" })`,
  );
  await expect
    .poll(
      () =>
        Object.values(rig.requests.getState().requests).some(
          (r) => r.stage === "awaiting-approval",
        ),
      { timeout: 10_000 },
    )
    .toBe(true);
  const pendingInvoice = Object.values(rig.requests.getState().requests).find(
    (r) => r.stage === "awaiting-approval",
  );
  await rig.requests.approve(pendingInvoice?.id ?? "", "webln-invoice", approval(pendingInvoice));
  const invoice = await invoicePromise;
  expect(invoice).toStrictEqual({ paymentRequest: "lnbc1testinvoice" });
});

test("window.webln keysend rejects in-page with NotSupported and posts nothing", async ({
  context,
}) => {
  const { page, rig } = await openConnect(context);
  const error = await page.evaluate(`window.webln.keysend().catch((e) => e.message)`);
  expect(error).toBe("NotSupported");
  expect(rig.connections.pending()).toHaveLength(0);
});

test("window wallet-standard getWallets → solana connect → signMessage verifies", async ({
  context,
}) => {
  const { page, rig } = await openConnect(context);
  await page.addInitScript({ path: "tests/browser/getwallets.js" });
  await page.reload();
  const wallets = await page.evaluate(
    `window.__getWallets().get().map((w) => ({ name: w.name, chains: [...w.chains] }))`,
  );
  expect(wallets).toMatchObject([
    { name: "Qntx Wallet", chains: ["solana:mainnet", "solana:devnet"] },
    { name: "Qntx Wallet", chains: ["bitcoin:mainnet", "bitcoin:testnet"] },
  ]);

  // The standard shapes: every feature is versioned and the signing features are variadic.
  const shape = await page.evaluate(`(() => {
    const wallet = window.__getWallets().get()[0];
    const features = wallet.features;
    const off = features["standard:events"].on("change", () => undefined);
    const unsubscribe = typeof off;
    off();
    return {
      versions: Object.fromEntries(Object.entries(features).map(([id, f]) => [id, f.version])),
      txVersions: features["solana:signTransaction"].supportedTransactionVersions,
      sendVersions: features["solana:signAndSendTransaction"].supportedTransactionVersions,
      unsubscribe,
      accountsLive: wallet.accounts === wallet.accounts,
    };
  })()`);
  expect(shape).toStrictEqual({
    versions: {
      "standard:connect": "1.0.0",
      "standard:disconnect": "1.0.0",
      "standard:events": "1.0.0",
      "solana:signTransaction": "1.0.0",
      "solana:signAndSendTransaction": "1.0.0",
      "solana:signMessage": "1.0.0",
      "solana:signIn": "1.0.0",
    },
    txVersions: ["legacy", 0, 1],
    sendVersions: ["legacy", 0, 1],
    unsubscribe: "function",
    accountsLive: true,
  });

  const connected = page.evaluate(
    `window.__getWallets().get()[0].features["standard:connect"].connect()`,
  );
  await expect.poll(() => rig.connections.pending().length, { timeout: 10_000 }).toBe(1);
  const [pending] = rig.connections.pending();
  const preview = await rig.connections.previewConnection(pending?.id ?? "");
  await rig.connections.approveConnection(pending?.id ?? "", {
    accounts: [],
    network: "",
    scopes: Object.fromEntries(
      Object.entries(preview.scopes).map(([net, scope]) => [net, scope.availableAccounts]),
    ),
  });
  const { accounts } = (await connected) as { accounts: unknown[] };
  expect(accounts).toHaveLength(1);
  await expect(page.evaluate(`window.__getWallets().get()[0].accounts.length`)).resolves.toBe(1);
  const subset = `(() => {
    const wallet = window.__getWallets().get()[0];
    return wallet.accounts.every((a) => a.chains.every((c) => wallet.chains.includes(c)));
  })()`;
  await expect(page.evaluate(subset)).resolves.toBe(true);

  const message = new TextEncoder().encode("hello");
  const result = page.evaluate(`(() => {
    const wallet = window.__getWallets().get()[0];
    return wallet.features["solana:signMessage"].signMessage({
      account: wallet.accounts[0],
      message: new TextEncoder().encode("hello"),
    });
  })()`);
  await expect
    .poll(
      () =>
        Object.values(rig.requests.getState().requests).some(
          (r) => r.stage === "awaiting-approval",
        ),
      { timeout: 10_000 },
    )
    .toBe(true);
  const pendingSign = Object.values(rig.requests.getState().requests).find(
    (r) => r.stage === "awaiting-approval",
  );
  await rig.requests.approve(pendingSign?.id ?? "", "solana-sign", approval(pendingSign, VERIFY));
  const outputs = (await result) as Array<{ signature: Uint8Array; signatureType: string }>;
  expect(outputs).toHaveLength(1);
  expect(outputs[0]?.signatureType).toBe("ed25519");
  expect(verifySolanaSignature(message, outputs[0]?.signature ?? new Uint8Array(), SOL_ADDR)).toBe(
    true,
  );
});

test("window wallet-standard solana:signIn verifies with verifySignIn in the page", async ({
  context,
}) => {
  const { page, rig } = await openConnect(context);
  await page.addInitScript({ path: "tests/browser/getwallets.js" });
  await page.reload();
  const signedIn = page.evaluate(`(async () => {
    const wallet = window.__getWallets().get()[0];
    const input = { statement: "Sign in to the test page", nonce: "n-123", uri: "http://localhost" };
    const [output] = await wallet.features["solana:signIn"].signIn(input);
    return { ok: window.__verifySignIn(input, output), type: output.signatureType };
  })()`);
  await expect.poll(() => rig.connections.pending().length, { timeout: 10_000 }).toBe(1);
  const [pending] = rig.connections.pending();
  const preview = await rig.connections.previewConnection(pending?.id ?? "");
  await rig.connections.approveConnection(pending?.id ?? "", {
    accounts: [],
    network: "",
    scopes: Object.fromEntries(
      Object.entries(preview.scopes).map(([net, scope]) => [net, scope.availableAccounts]),
    ),
  });
  await expect
    .poll(
      () =>
        Object.values(rig.requests.getState().requests).some(
          (r) => r.stage === "awaiting-approval",
        ),
      { timeout: 10_000 },
    )
    .toBe(true);
  const sign = Object.values(rig.requests.getState().requests).find(
    (r) => r.stage === "awaiting-approval",
  );
  expect(sign?.display).toMatchObject({ signIn: { nonce: "n-123" } });
  await rig.requests.approve(sign?.id ?? "", "solana-sign", approval(sign, VERIFY));
  expect((await signedIn) as { ok: boolean; type: string }).toStrictEqual({
    ok: true,
    type: "ed25519",
  });
});

test("window wallet-standard bitcoin connect → signMessage verifies in the page", async ({
  context,
}) => {
  const { page, rig } = await openConnect(context);
  await page.addInitScript({ path: "tests/browser/getwallets.js" });
  await page.reload();
  const bitcoinWallet = `window.__getWallets().get().find((w) => w.chains.includes("bitcoin:mainnet"))`;

  const versions = await page.evaluate(`(() => {
    const wallet = ${bitcoinWallet};
    const off = wallet.features["bitcoin:events"].on("change", () => undefined);
    const unsubscribe = typeof off;
    off();
    return {
      versions: Object.fromEntries(Object.entries(wallet.features).map(([id, f]) => [id, f.version])),
      unsubscribe,
    };
  })()`);
  expect(versions).toStrictEqual({
    versions: {
      "standard:disconnect": "1.0.0",
      "bitcoin:connect": "1.0.0",
      "bitcoin:disconnect": "1.0.0",
      "bitcoin:events": "1.0.0",
      "bitcoin:signMessage": "1.0.0",
      "bitcoin:signTransaction": "1.0.0",
      "bitcoin:signAndSendTransaction": "1.0.0",
    },
    unsubscribe: "function",
  });

  const connected = page.evaluate(
    `${bitcoinWallet}.features["bitcoin:connect"].connect({ purposes: ["ordinals", "payment"] })`,
  );
  await expect.poll(() => rig.connections.pending().length, { timeout: 10_000 }).toBe(1);
  const [pending] = rig.connections.pending();
  expect(pending?.namespace).toBe("bip122");
  const preview = await rig.connections.previewConnection(pending?.id ?? "");
  await rig.connections.approveConnection(pending?.id ?? "", {
    accounts: [],
    network: BTC_NET,
    scopes: Object.fromEntries(
      Object.entries(preview.scopes).map(([net, scope]) => [net, scope.availableAccounts]),
    ),
  });
  const { accounts } = (await connected) as { accounts: Array<{ address: string }> };
  expect(accounts.map((a) => a.address.slice(0, 4))).toStrictEqual(["bc1p", "bc1q"]);

  const text = "Hello from the page";
  const result = page.evaluate(`(() => {
    const wallet = ${bitcoinWallet};
    return wallet.features["bitcoin:signMessage"].signMessage({
      account: wallet.accounts[1],
      message: new TextEncoder().encode(${JSON.stringify(text)}),
    });
  })()`);
  await expect
    .poll(
      () =>
        Object.values(rig.requests.getState().requests).some(
          (r) => r.stage === "awaiting-approval",
        ),
      { timeout: 10_000 },
    )
    .toBe(true);
  const pendingSign = Object.values(rig.requests.getState().requests).find(
    (r) => r.stage === "awaiting-approval",
  );
  await rig.requests.approve(pendingSign?.id ?? "", "bitcoin-sign", approval(pendingSign, VERIFY));
  const outputs = (await result) as Array<{ signedMessage: Uint8Array; signature: Uint8Array }>;
  expect(outputs).toHaveLength(1);
  const [paymentAddress] = accounts.slice(1).map((a) => a.address);
  expect(
    verifyBitcoinMessage(
      paymentAddress ?? "",
      text,
      `smp${Buffer.from(outputs[0]?.signature ?? new Uint8Array()).toString("base64")}`,
      BTC_NET,
    ),
  ).toBe(true);
});

test("window wallet-standard bitcoin:signTransaction signs a PSBT in the page", async ({
  context,
}) => {
  const { page, rig } = await openConnect(context);
  await page.addInitScript({ path: "tests/browser/getwallets.js" });
  await page.reload();
  const bitcoinWallet = `window.__getWallets().get().find((w) => w.chains.includes("bitcoin:mainnet"))`;
  const connected = page.evaluate(
    `${bitcoinWallet}.features["bitcoin:connect"].connect({ purposes: ["payment"] })`,
  );
  await expect.poll(() => rig.connections.pending().length, { timeout: 10_000 }).toBe(1);
  const [pending] = rig.connections.pending();
  const preview = await rig.connections.previewConnection(pending?.id ?? "");
  await rig.connections.approveConnection(pending?.id ?? "", {
    accounts: [],
    network: BTC_NET,
    scopes: Object.fromEntries(
      Object.entries(preview.scopes).map(([net, scope]) => [net, scope.availableAccounts]),
    ),
  });
  const { accounts } = (await connected) as { accounts: Array<{ address: string }> };
  const address = accounts[0]?.address ?? "";

  const script = OutScript.encode(Address(NETWORK).decode(address));
  const prev = new Transaction({ version: 2 });
  prev.addInput({ txid: new Uint8Array(32).fill(9), index: 0, sequence: 0xffffffff });
  prev.addOutput({ script, amount: 100_000n });
  prevTxes.set(prev.id, Buffer.from(prev.toBytes(true, false)).toString("hex"));
  const tx = new Transaction({ version: 2 });
  tx.addInput({
    txid: prev.id,
    index: 0,
    sequence: 0xfffffffd,
    witnessUtxo: { script, amount: 100_000n },
  });
  tx.addOutput({
    script: OutScript.encode(Address(NETWORK).decode("bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4")),
    amount: 99_000n,
  });
  const psbtHex = Buffer.from(tx.toPSBT(0)).toString("hex");
  const result = page.evaluate(`(() => {
    const wallet = ${bitcoinWallet};
    const psbt = Uint8Array.from(${JSON.stringify(psbtHex)}.match(/../g).map((b) => parseInt(b, 16)));
    return wallet.features["bitcoin:signTransaction"].signTransaction({
      psbt,
      inputsToSign: [{ account: wallet.accounts[0], signingIndexes: [0] }],
    });
  })()`);
  await expect
    .poll(
      () =>
        Object.values(rig.requests.getState().requests).some(
          (r) => r.stage === "awaiting-approval",
        ),
      { timeout: 10_000 },
    )
    .toBe(true);
  const pendingSign = Object.values(rig.requests.getState().requests).find(
    (r) => r.stage === "awaiting-approval",
  );
  await rig.requests.approve(pendingSign?.id ?? "", "bitcoin-sign", approval(pendingSign, VERIFY));
  const outputs = (await result) as Array<{ signedPsbt: Uint8Array }>;
  expect(outputs).toHaveLength(1);
  const signed = Transaction.fromPSBT(new Uint8Array(Object.values(outputs[0]?.signedPsbt ?? {})));
  expect(signed.getInput(0).partialSig).toHaveLength(1);
});
