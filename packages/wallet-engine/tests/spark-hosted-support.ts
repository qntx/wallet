// oxlint-disable no-console -- hosted diagnostics are test output
// oxlint-disable eslint/no-await-in-loop -- retries and cleanup rounds are deliberately sequential
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { randomBytes } from "@noble/hashes/utils.js";
import { hex } from "@scure/base";
import { mnemonicToSeedSync, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";

import { verifyEvent } from "@qntx/nostr";
import {
  SparkRequestError,
  createMemorySparkStore,
  createSparkClient,
  encodeSparkAddress,
} from "@qntx/spark";
import type { SparkClient } from "@qntx/spark";
import { loadSparkWasm } from "@qntx/spark-wasm/browser";
import type { SparkCrypto } from "@qntx/spark/crypto";
import type { LightningAddressResult, LightningAddressServer } from "@qntx/spark/server";
import { createSparkSigner, sparkAccountKey } from "@qntx/spark/signer";
import type { SparkSigner } from "@qntx/spark/signer";
import type { VerifyFactor } from "@qntx/wallet";
import { createNodeWallet, createSoftwarePasskey } from "@qntx/wallet-worker/node";
import type { SparkAccountRef } from "@qntx/wallet/protocol";
import { spark } from "@qntx/wallet/spark";

import { createWalletEngine } from "../src/engine.ts";
import type { EngineOptions, WalletEngine } from "../src/engine.ts";
import type { PendingRequest } from "../src/index.ts";
import { SPARK_L1_NETWORK } from "../src/spark/l1.ts";
import { createSparkModule } from "../src/spark/module.ts";
import { createMemoryEngineStore, createMemoryPublicStore } from "../src/store/memory.ts";
import type { EngineStore } from "../src/store/port.ts";
import { approval } from "./approval.ts";

/** Opt-in gate for every hosted Spark suite; the nightly workflow runs them serialized. */
export const HOSTED = process.env["ENGINE_E2E_SPARK"] === "1";
export const PASSWORD = "correct horse battery staple";
export const VERIFY = { kind: "password", password: PASSWORD } as VerifyFactor;
export const DEADLINE_MS = 5 * 60_000;
export const PASSKEY_CONFIG = {
  rpId: "qntx.test",
  rpName: "qntx",
  walletSalt: "qntx/wallet",
  backupSalt: "qntx/backup",
  vaultSalt: "qntx/vault",
};

// Minimal Esplora access for Lightspark's public regtest mempool — the endpoint and credentials
// the upstream open-source SDK publishes: REGTEST.PROD.ELECTRS and ELECTRS_CREDENTIALS in
// sdks/js/packages/spark-sdk/src/services/wallet-config.ts.
export const ESPLORA_URL = "https://regtest-mempool.us-west-2.sparkinfra.net/api";
export const ESPLORA_AUTH = `Basic ${btoa("spark-sdk:mCMk1JqlBNtetUNy")}`;

const esploraCounters = {
  requests: 0,
  statuses: {} as Record<string, number>,
  networkErrors: 0,
};

/** Esplora request evidence collected through `hostedFetch`. */
export const esploraTraffic = (): {
  readonly requests: number;
  readonly statuses: Record<string, number>;
  readonly networkErrors: number;
} => ({
  requests: esploraCounters.requests,
  statuses: { ...esploraCounters.statuses },
  networkErrors: esploraCounters.networkErrors,
});

const esploraErrorCause = (error: unknown): string => {
  if (!(error instanceof Error)) {
    return String(error);
  }
  const cause: unknown = error.cause;
  if (typeof cause === "object" && cause !== null && "code" in cause) {
    return String(cause.code);
  }
  return cause instanceof Error ? cause.message : error.message;
};

async function countedEsplora(path: string, call: () => Promise<Response>): Promise<Response> {
  esploraCounters.requests += 1;
  try {
    const response = await call();
    const status = String(response.status);
    esploraCounters.statuses[status] = (esploraCounters.statuses[status] ?? 0) + 1;
    if (response.status === 429 || response.status >= 500) {
      console.log("esplora answered:", { status: response.status, path });
    }
    return response;
  } catch (error) {
    esploraCounters.networkErrors += 1;
    console.log("esplora network error:", {
      path,
      name: error instanceof Error ? error.name : "unknown",
      cause: esploraErrorCause(error),
      at: new Date().toISOString(),
    });
    throw error;
  }
}

/** Adds the public endpoint's Basic credentials only below its own URL base. */
export function hostedFetch(
  inner: typeof globalThis.fetch = globalThis.fetch,
): typeof globalThis.fetch {
  return async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === `${ESPLORA_URL}/fee-estimates` && (init?.method ?? "GET") === "GET") {
      // The hosted mempool serves only the mempool.space fee API.
      return countedEsplora("/fee-estimates", async () => {
        const response = await inner(`${ESPLORA_URL}/v1/fees/recommended`, {
          headers: { authorization: ESPLORA_AUTH },
          ...(init?.signal ? { signal: init.signal } : {}),
        });
        if (!response.ok) {
          return response;
        }
        const fees: unknown = await response.json();
        const row = new Map(typeof fees === "object" && fees !== null ? Object.entries(fees) : []);
        const pick = (key: string): number => Math.max(1, Math.ceil(Number(row.get(key) ?? 1)));
        return Response.json({
          "1": pick("fastestFee"),
          "3": pick("halfHourFee"),
          "6": pick("hourFee"),
          "144": pick("economyFee"),
        });
      });
    }
    if (!url.startsWith(`${ESPLORA_URL}/`)) {
      return inner(input, init);
    }
    const path = url.slice(ESPLORA_URL.length);
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    for (const [key, value] of new Headers(init?.headers).entries()) {
      headers.set(key, value);
    }
    headers.set("authorization", ESPLORA_AUTH);
    return countedEsplora(path, async () => inner(input, { ...init, headers }));
  };
}

/** The dedicated regtest funder seed; the mnemonic value is never logged or exposed in errors. */
export function regtestSeed(): Uint8Array {
  const mnemonic = process.env["SPARK_REGTEST_MNEMONIC"]?.trim();
  if (mnemonic === undefined || !validateMnemonic(mnemonic, wordlist)) {
    throw new Error("expected SPARK_REGTEST_MNEMONIC to contain a valid BIP-39 mnemonic");
  }
  return mnemonicToSeedSync(mnemonic);
}

let cryptoPromise: Promise<SparkCrypto> | undefined;
const wasmCrypto = async (): Promise<SparkCrypto> => {
  cryptoPromise ??= loadSparkWasm({
    module: await readFile(
      join(import.meta.dirname, "..", "node_modules", "@qntx", "spark-wasm", "dist", "spark.wasm"),
    ),
  });
  return cryptoPromise;
};

export type FunderClient = {
  readonly signer: SparkSigner;
  readonly client: SparkClient;
  readonly identity: Uint8Array;
};

/** Retries an idempotent operator read up to four times, 2/4/8 s apart, on request failures. */
async function withOperatorRetry<T>(read: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await read();
    } catch (error) {
      if (!(error instanceof SparkRequestError) || attempt === 3) {
        throw error;
      }
      console.log("funder operator read retried:", { attempt, error: error.message });
    }
    await sleep(2000 * 2 ** attempt);
  }
}

/** Raw signer + client for one account of the dedicated regtest funder mnemonic. */
export async function funderClient(seed: Uint8Array, account = 0): Promise<FunderClient> {
  const signer = createSparkSigner({
    crypto: await wasmCrypto(),
    accountKey: sparkAccountKey(seed, "regtest", account),
    network: "regtest",
    random: (length) => randomBytes(length),
  });
  const client = createSparkClient({
    network: "regtest",
    signer,
    fetch: globalThis.fetch,
    store: createMemorySparkStore(),
  });
  try {
    // Opening reads authenticate with every operator; an operator answering a fresh session
    // with a refusal (seen on runners as HTTP 403 at verify_challenge) is retried, bounded.
    await withOperatorRetry(async () => client.transfers.claimPending());
    await withOperatorRetry(async () => client.balance());
    return { signer, client, identity: await signer.identityPublicKey() };
  } catch (error) {
    client.close();
    signer.dispose();
    throw error;
  }
}

/** A fresh node wallet with a software passkey and a new 12-word mnemonic wallet. */
export async function createHostedWallet(): Promise<{
  readonly wallet: Awaited<ReturnType<typeof createNodeWallet>>;
  readonly walletId: string;
}> {
  const wallet = await createNodeWallet({
    verifyEvent,
    passkey: PASSKEY_CONFIG,
    autoLock: { platform: "web", idleMinutes: 15 },
    authenticator: createSoftwarePasskey(randomBytes(32)),
    kernelUrl: new URL("../../wallet-worker/dist/kernel.node.js", import.meta.url),
  });
  const draft = await wallet.wallets.createMnemonic({
    words: 12,
    factor: { kind: "password", password: PASSWORD },
  });
  const words = new TextDecoder().decode(draft.words.read()).split(" ");
  const created = await draft.confirm(
    draft.quiz.map((position) => {
      const word = words[position];
      if (word === undefined) {
        throw new Error("the mnemonic quiz is out of range");
      }
      return word;
    }),
  );
  return { wallet, walletId: created.walletId };
}

/** Serves the lightning-address paths of an in-process server for exactly one test domain. */
export function lightningAddressFetch(
  server: LightningAddressServer,
  domain: string,
  inner: typeof globalThis.fetch = globalThis.fetch,
): typeof globalThis.fetch {
  return async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.host !== domain) {
      return inner(input, init);
    }
    const parts = url.pathname.split("/").filter(Boolean);
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    let out: LightningAddressResult;
    if (parts[0] === ".well-known" && parts[1] === "lnurlp") {
      out = await server.payRequest(parts[2] ?? "");
    } else if (parts[0] === "lnurlpay") {
      out =
        init?.method === "DELETE"
          ? await server.unregister(parts[1] ?? "", body)
          : await server.register(parts[1] ?? "", body);
    } else if (parts[0] === "lnurlp" && parts[2] === "invoice") {
      const comment = url.searchParams.get("comment");
      const nostrParam = url.searchParams.get("nostr");
      out = await server.invoice(parts[1] ?? "", {
        amount: Number(url.searchParams.get("amount")),
        ...(comment === null ? {} : { comment }),
        ...(nostrParam === null ? {} : { nostr: nostrParam }),
      });
    } else {
      out = { status: 404, body: { status: "ERROR", reason: "unknown path" } };
    }
    return Response.json(out.body, { status: out.status });
  };
}

export type MemoryBacking = { readonly collections: Map<string, Map<string, Uint8Array>> };
export const memoryBacking = (): MemoryBacking => ({ collections: new Map() });

/**
 * A memory store whose close is a no-op, so a shared backing survives lock/unlock like a real
 * store.
 */
export function createReopenableMemoryEngineStore(backing: MemoryBacking): EngineStore {
  const store = createMemoryEngineStore(backing);
  return {
    collection: (name) => store.collection(name),
    close: async () => {
      await Promise.resolve();
    },
  };
}

/** Engine over memory stores with the shared hosted regtest wiring; overrides may replace I/O. */
export function createHostedEngine(
  wallet: Awaited<ReturnType<typeof createNodeWallet>>,
  overrides: Partial<EngineOptions> = {},
): WalletEngine {
  return createWalletEngine({
    publicStore: createMemoryPublicStore(),
    verifyEvent,
    wallet,
    spark: createSparkModule({
      network: "regtest",
      depositMaxFee: () => 5000,
      lightningMaxFee: () => 0,
      weblnAlias: "test",
    }),
    fetch: hostedFetch(),
    random: (length) => randomBytes(length),
    now: () => Date.now(),
    logger: {
      warn: (message, error) => {
        console.log("engine warning:", {
          message,
          error: error instanceof Error ? `${error.name}: ${error.message}` : error,
        });
      },
    },
    showCallsStatus: () => undefined,
    openStore: async () => {
      await Promise.resolve();
      return createMemoryEngineStore();
    },
    rpc: { [SPARK_L1_NETWORK.regtest]: [ESPLORA_URL] },
    ...overrides,
  });
}

export const sparkRef = (walletId: string, groupIndex: number): SparkAccountRef => ({
  walletId,
  groupIndex,
  network: "regtest",
});
export const sparkKey = (walletId: string, groupIndex: number): string =>
  `${walletId}:${groupIndex}:regtest`;

export const sleep = async (ms: number): Promise<void> => {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
};

/** Polls `done` until truthy or the deadline passes; returns whether it fired. */
export async function until(
  done: () => boolean | Promise<boolean>,
  deadline: number,
  intervalMs = 3000,
): Promise<boolean> {
  const fired = await done();
  if (fired || Date.now() > deadline) {
    return fired;
  }
  await sleep(intervalMs);
  return until(done, deadline, intervalMs);
}

/** Waits until the account tree reconciled and drove its first setAccounts. */
export async function waitForTreeReady(engine: WalletEngine, deadline: number): Promise<void> {
  if (!(await until(() => engine.accounts.getState().status === "ready", deadline, 250))) {
    throw new Error("the account tree never became ready");
  }
}

export function sparkAddress(identity: Uint8Array): string {
  return encodeSparkAddress({ network: "regtest", identityPublicKey: identity });
}

/** Sweeps a proxy-signer client's balance, explicitly approving the cleanup transfer first. */
export async function sweepApprovedClient(
  wallet: Awaited<ReturnType<typeof createNodeWallet>>,
  ref: SparkAccountRef,
  client: SparkClient,
  funderIdentity: Uint8Array,
): Promise<number> {
  try {
    await client.transfers.claimPending();
  } catch {
    // a failed claim leaves the owned balance visible; the sweep below still uses it
  }
  const amountSats = await client.balance();
  if (amountSats === 0) {
    return 0;
  }
  await spark(wallet).approve({
    account: ref,
    intent: {
      kind: "transfer",
      receivers: [{ identityPublicKey: funderIdentity, amountSats }],
    },
    verify: VERIFY,
  });
  await client.transfers.send({ receiver: funderIdentity, amountSats });
  return amountSats;
}

/** Sweeps a raw client's whole balance back to the funder identity. */
export async function sweepClient(
  client: SparkClient,
  funderIdentity: Uint8Array,
  reserveSats = 0,
): Promise<void> {
  try {
    await client.transfers.claimPending();
  } catch {
    // cleanup continues with the balance already owned
  }
  const amountSats = (await client.balance()) - reserveSats;
  if (amountSats > 0) {
    await client.transfers.send({ receiver: funderIdentity, amountSats });
  }
}

export type EsploraTxStatus = {
  readonly confirmed: boolean;
  readonly block_height?: number;
  readonly block_time?: number;
};

async function esploraGet(path: string): Promise<Response> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const response = await hostedFetch()(`${ESPLORA_URL}${path}`);
      const transient = response.status === 429 || response.status >= 500;
      if (!transient || attempt === 3) {
        return response;
      }
    } catch (error) {
      if (attempt === 3) {
        throw error;
      }
    }
    await sleep(1000 * 2 ** attempt);
  }
}

/** `GET /tx/:txid` on the hosted regtest Esplora, retrying transient endpoint failures. */
export async function esploraTx(txid: string): Promise<{ status: EsploraTxStatus }> {
  const response = await esploraGet(`/tx/${txid}`);
  if (!response.ok) {
    throw new Error(`esplora tx: HTTP ${response.status}`);
  }
  const json: unknown = await response.json();
  if (typeof json !== "object" || json === null || !("status" in json)) {
    throw new Error("esplora tx: malformed response");
  }
  const status: unknown = json.status;
  if (typeof status !== "object" || status === null || !("confirmed" in status)) {
    throw new Error("esplora tx: malformed status");
  }
  const confirmed: unknown = status.confirmed;
  if (typeof confirmed !== "boolean") {
    throw new TypeError("esplora tx: malformed confirmation");
  }
  const blockHeight: unknown = "block_height" in status ? status.block_height : undefined;
  const blockTime: unknown = "block_time" in status ? status.block_time : undefined;
  return {
    status: {
      confirmed,
      ...(typeof blockHeight === "number" ? { block_height: blockHeight } : {}),
      ...(typeof blockTime === "number" ? { block_time: blockTime } : {}),
    },
  };
}

/** `GET /tx/:txid/hex` on the hosted regtest Esplora, retrying transient endpoint failures. */
export async function esploraRawTx(txid: string): Promise<Uint8Array> {
  const response = await esploraGet(`/tx/${txid}/hex`);
  if (!response.ok) {
    throw new Error(`esplora raw tx: HTTP ${response.status}`);
  }
  const text = await response.text();
  return hex.decode(text.trim());
}

/** Logs a best-effort cleanup failure instead of letting it mask the test's own error. */
export async function bestEffort(label: string, cleanup: () => unknown): Promise<void> {
  try {
    await cleanup();
  } catch (error) {
    console.log(
      `${label} failed:`,
      error instanceof Error ? `${error.name}: ${error.message}` : error,
    );
  }
}

/** Returns an account's whole Spark balance to the funder through a raw client. */
export async function returnSpark(
  wallet: Awaited<ReturnType<typeof createNodeWallet>>,
  ref: SparkAccountRef,
  funderIdentity: Uint8Array,
): Promise<number> {
  const client = createSparkClient({
    network: "regtest",
    signer: spark(wallet).signer(ref),
    fetch: hostedFetch(),
    store: createMemorySparkStore(),
  });
  let returned = 0;
  try {
    for (let round = 0; round < 2; round += 1) {
      let claimFailed = false;
      // Static deposits the engine never claimed would otherwise die with the wallet.
      for (const utxo of await client.deposits.staticUtxos().catch(() => [])) {
        try {
          const claim = await client.deposits.claimStatic({
            txid: utxo.txid,
            vout: utxo.vout,
            maxFeeSats: 5000,
            rawTx: await esploraRawTx(utxo.txid),
          });
          console.log("claimed static deposit for return:", {
            outpoint: `${utxo.txid}:${String(utxo.vout)}`,
            credit: claim.creditAmountSats,
          });
        } catch (error) {
          claimFailed = true;
          console.log("static deposit claim for return failed:", {
            outpoint: `${utxo.txid}:${String(utxo.vout)}`,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      try {
        const pending = await client.transfers.claimPending();
        claimFailed ||= pending.failures.length > 0;
      } catch {
        claimFailed = true;
      }
      const amountSats = await client.balance();
      if (amountSats > 0) {
        await spark(wallet).approve({
          account: ref,
          intent: {
            kind: "transfer",
            receivers: [{ identityPublicKey: funderIdentity, amountSats }],
          },
          verify: VERIFY,
        });
        await client.transfers.send({ receiver: funderIdentity, amountSats });
        returned += amountSats;
      }
      if (round === 1 || !claimFailed) {
        break;
      }
      await sleep(5000);
    }
    console.log("returned to funder:", { groupIndex: ref.groupIndex, sats: returned });
    return returned;
  } finally {
    client.close();
  }
}

/** Prepares a spend of one fixed coin total with no change; the caller approves the result. */
export async function prepareWholeCoin(
  engine: WalletEngine,
  valueSats: number,
  prepare: (amountSats: number) => Promise<PendingRequest>,
): Promise<PendingRequest> {
  // Half the coin leaves room for a change output, so the probe's fee is the real one.
  const probe = await prepare(Math.floor(valueSats / 2));
  const fee = "fee" in probe.display ? Number(probe.display.fee?.max.amount ?? "0") : 0;
  engine.requests.reject(probe.id);
  return prepare(valueSats - fee);
}

/** Spends every bip84 coin of group 0 back to `destination`, without change. */
export async function returnBitcoin(
  engine: WalletEngine,
  walletId: string,
  destination: string,
): Promise<void> {
  const balances = await engine.assets.refreshBitcoinGroup(
    { walletId, groupIndex: 0 },
    SPARK_L1_NETWORK.regtest,
  );
  const coins = (balances.utxos ?? []).filter((utxo) => utxo.source === "btc.bip84");
  const total = coins.reduce((sum, utxo) => sum + utxo.value, 0);
  if (total < 1000) {
    return;
  }
  const inputs = coins.map((utxo) => `${utxo.txid}:${utxo.vout}`);
  const account = { kind: "hd", walletId, groupIndex: 0, template: "btc.bip84" } as const;
  const request = await prepareWholeCoin(engine, total, async (amountSats) =>
    engine.requests.prepare({
      method: "send",
      account,
      network: SPARK_L1_NETWORK.regtest,
      to: destination,
      amount: BigInt(amountSats),
      fee: "normal",
      inputs,
    }),
  );
  const result = await engine.requests.approve(request.id, "send", approval(request, VERIFY));
  console.log("returned bitcoin:", { txid: result.hash, sats: total });
}
