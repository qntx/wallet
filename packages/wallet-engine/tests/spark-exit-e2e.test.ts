import { randomBytes } from "node:crypto";

import { secp256k1 } from "@noble/curves/secp256k1.js";
import { hex } from "@scure/base";
import { TEST_NETWORK, Transaction, p2tr } from "@scure/btc-signer";
import { describe, expect, it } from "vite-plus/test";

/**
 * Local regtest unilateral-exit e2e — opt-in (ENGINE_E2E_BITCOIN=1). The Spark exit chain is
 * synthetic but consensus-valid: root and leaf are zero-fee v3 transactions with P2A anchors, the
 * refund pays the wallet signer's real leaf key, and the engine drives every broadcast/bump/sweep
 * through the real node wallet, kernel and request pipeline against the local esplora container.
 */
import { verifyEvent } from "@qntx/nostr";
import type { SparkExitChain } from "@qntx/spark";
import type { VerifyFactor } from "@qntx/wallet";
import { bitcoinAddressFromXpub } from "@qntx/wallet-chains/bitcoin";
import { createNodeWallet, createSoftwarePasskey } from "@qntx/wallet-worker/node";
import { chains } from "@qntx/wallet/chains";
import { spark } from "@qntx/wallet/spark";

import { createWalletEngine } from "../src/engine.ts";
import type { EngineOptions, WalletEngine } from "../src/engine.ts";
import { encodeExitChain } from "../src/spark/exit-chain-codec.ts";
import { SPARK_L1_NETWORK } from "../src/spark/l1.ts";
// oxlint-disable vitest/no-conditional-in-test -- regtest orchestration and union narrowing are inherently conditional
import { createSparkModule } from "../src/spark/module.ts";
import { createMemoryEngineStore, createMemoryPublicStore } from "../src/store/memory.ts";
import { approval } from "./approval.ts";
import {
  esploraUp,
  logsOf,
  nodeReady,
  removeContainer,
  rpc,
  startEsplora,
  waitFor,
} from "./support/esplora-container.ts";

const RUN = process.env["ENGINE_E2E_BITCOIN"] === "1";
const NAME = `spark-exit-e2e-${Date.now()}`;
const NETWORK = "bip122:0f9188f13cb7b2c71f2a335e3a4fc328";
const PASSWORD = "correct horse battery staple";
const VERIFY = { kind: "password", password: PASSWORD } as VerifyFactor;
const ANCHOR = Uint8Array.of(0x51, 0x02, 0x4e, 0x73);
const BTC = { ...TEST_NETWORK, bech32: "bcrt" };
const SEQ = (blocks: number) => 0x40000000 + blocks;

type Key = {
  readonly priv: Uint8Array;
  readonly xonly: Uint8Array;
  readonly script: Uint8Array;
  readonly address: string;
};

const testKey = (n: number): Key => {
  const priv = new Uint8Array(32);
  priv[31] = n;
  const pub = secp256k1.getPublicKey(priv, true);
  const xonly = pub.slice(1);
  const tr = p2tr(xonly, undefined, BTC);
  if (tr.script === undefined || tr.address === undefined) {
    throw new Error("cannot derive test taproot key");
  }
  return { priv, xonly, script: tr.script, address: tr.address };
};

const leafScript = (compressed: Uint8Array): Uint8Array => {
  const tr = p2tr(compressed.slice(1), undefined, BTC);
  if (tr.script === undefined) {
    throw new Error("cannot derive leaf taproot script");
  }
  return tr.script;
};

const txidOf = (bytes: Uint8Array): string =>
  Transaction.fromRaw(bytes, { allowUnknownOutputs: true }).id;

const spendP2tr = (
  parentBytes: Uint8Array,
  vout: number,
  inputAmount: bigint,
  inputKey: Key,
  outputs: ReadonlyArray<{ readonly script: Uint8Array; readonly amount: bigint }>,
  sequence: number,
): Uint8Array => {
  const parent = Transaction.fromRaw(parentBytes, { allowUnknownOutputs: true });
  const tx = new Transaction({ version: 3, allowUnknownOutputs: true });
  tx.addInput({
    txid: parent.id,
    index: vout,
    sequence,
    witnessUtxo: { script: inputKey.script, amount: inputAmount },
    tapInternalKey: inputKey.xonly,
  });
  for (const output of outputs) {
    tx.addOutput(output);
  }
  tx.signIdx(inputKey.priv, 0);
  tx.finalize();
  return tx.extract();
};

const withAnchor = (script: Uint8Array, amount: bigint) => [
  { script, amount },
  { script: ANCHOR, amount: 0n },
];

function makeChain(
  leafId: string,
  fundingRaw: Uint8Array,
  vout: number,
  amount: bigint,
  leafPublicKey: Uint8Array,
  keys: { readonly a: Key; readonly b: Key; readonly c: Key },
  directSequence?: number,
): SparkExitChain {
  const rootBytes = spendP2tr(
    fundingRaw,
    vout,
    amount,
    keys.a,
    withAnchor(keys.b.script, amount),
    0xfffffffd,
  );
  const leafBytes = spendP2tr(
    rootBytes,
    0,
    amount,
    keys.b,
    withAnchor(keys.c.script, amount),
    SEQ(5),
  );
  const refundBytes = spendP2tr(
    leafBytes,
    0,
    amount,
    keys.c,
    withAnchor(leafScript(leafPublicKey), amount),
    SEQ(10),
  );
  const directBytes =
    directSequence === undefined
      ? undefined
      : spendP2tr(
          leafBytes,
          0,
          amount,
          keys.c,
          [{ script: leafScript(leafPublicKey), amount: amount - 100n }],
          SEQ(directSequence),
        );
  return {
    leafId,
    nodes: [
      { nodeId: `${leafId}-root`, nodeTx: rootBytes },
      { nodeId: leafId, nodeTx: leafBytes },
    ],
    refundTx: refundBytes,
    ...(directBytes === undefined ? {} : { directFromCpfpRefundTx: directBytes }),
  };
}

type Backing = { readonly collections: Map<string, Map<string, Uint8Array>> };
const reopenableStore = (backing: Backing) => {
  const store = createMemoryEngineStore(backing);
  return {
    collection: (name: string) => store.collection(name),
    close: async () => {
      await Promise.resolve();
    },
  };
};

const createWallet = async () => {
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
};

type PackageCapture = {
  readonly request: ReadonlyArray<string>;
  readonly status: number;
  readonly body: string;
};

const localOnlyFetch = (base: string, packages: PackageCapture[]): typeof fetch => {
  return async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith(base)) {
      throw new Error(`non-local fetch refused: ${url}`);
    }
    if (url === `${base}/fee-estimates` && (init?.method ?? "GET") === "GET") {
      return Response.json({ "1": 10, "3": 2, "6": 1, "144": 1 });
    }
    const response = await fetch(input, init);
    if (url === `${base}/txs/package` && init?.method === "POST") {
      const request = JSON.parse(String(init.body)) as ReadonlyArray<string>;
      packages.push({ request, status: response.status, body: await response.clone().text() });
    }
    return response;
  };
};

const createEngine = (
  wallet: Awaited<ReturnType<typeof createNodeWallet>>,
  backing: Backing,
  base: string,
  packages: PackageCapture[],
  overrides: Partial<EngineOptions> = {},
): WalletEngine =>
  createWalletEngine({
    publicStore: createMemoryPublicStore(),
    verifyEvent,
    wallet,
    spark: createSparkModule({
      network: "regtest",
      depositMaxFee: () => 5000,
      lightningMaxFee: () => 0,
      weblnAlias: "test",
    }),
    fetch: localOnlyFetch(base, packages),
    random: (length) => randomBytes(length),
    now: () => Date.now(),
    logger: { warn: () => undefined },
    showCallsStatus: () => undefined,
    openStore: async () => Promise.resolve(reopenableStore(backing)),
    rpc: { [SPARK_L1_NETWORK.regtest]: [base] },
    ...overrides,
  });

const until = async (done: () => boolean | Promise<boolean>, deadline: number, interval = 1500) => {
  if (await done()) {
    return true;
  }
  if (Date.now() > deadline) {
    return false;
  }
  await new Promise<void>((resolve) => {
    setTimeout(resolve, interval);
  });
  return until(done, deadline, interval);
};

async function approveExit(
  engine: WalletEngine,
  ref: { walletId: string; groupIndex: number; network: "regtest" },
  leafId: string,
  fee?: "slow" | "normal" | "fast",
): Promise<{ readonly step: string; readonly txid: string; readonly display: unknown }> {
  const request = await engine.requests.prepare({
    method: "spark-unilateral-exit",
    account: ref,
    leafId,
    ...(fee === undefined ? {} : { fee }),
  });
  const result = await engine.requests.approve(
    request.id,
    "spark-unilateral-exit",
    approval(request, VERIFY),
  );
  if (result.kind !== "unilateral-exit") {
    throw new Error(`expected a unilateral exit result, got ${result.kind}`);
  }
  return { step: result.step, txid: result.txid, display: request.display };
}

async function confirmed(base: string, txid: string): Promise<boolean> {
  const response = await fetch(`${base}/tx/${txid}/status`);
  if (!response.ok) {
    return false;
  }
  const status = (await response.json()) as { confirmed?: boolean };
  return status.confirmed === true;
}

async function mineAndWait(
  base: string,
  blocks: number,
  miner: string,
  done: () => Promise<boolean>,
  label: string,
): Promise<void> {
  const target = Number(rpc(NAME, "getblockcount")) + blocks;
  rpc(NAME, "generatetoaddress", [blocks, miner]);
  const synced = await until(
    async () => {
      const response = await fetch(`${base}/blocks/tip/height`);
      return response.ok && Number(await response.text()) >= target;
    },
    Date.now() + 60_000,
    1000,
  );
  if (!synced) {
    throw new Error(`electrs never indexed height ${String(target)}`);
  }
  const ok = await until(done, Date.now() + 120_000, 1500);
  if (!ok) {
    throw new Error(`${label} never happened`);
  }
}

describe.runIf(RUN)("spark unilateral exit local regtest e2e", () => {
  it(
    "broadcasts, bumps, restarts, refunds and sweeps through the engine",
    { timeout: 720_000 },
    async () => {
      const started = Date.now();
      const base = startEsplora(NAME);
      const packages: PackageCapture[] = [];
      const backing: Backing = { collections: new Map() };
      let engine: WalletEngine | undefined;
      let engine2: WalletEngine | undefined;
      try {
        await waitFor(nodeReady(NAME), 2000, Date.now() + 120_000, () => {
          throw new Error(`bitcoind never warmed up\n${logsOf(NAME)}`);
        });
        try {
          rpc(NAME, "createwallet", ["spark-exit-e2e"]);
        } catch {
          // wallet exists
        }
        const miner = rpc(NAME, "getnewaddress") as string;
        rpc(NAME, "generatetoaddress", [101, miner]);
        await waitFor(esploraUp(base), 2000, Date.now() + 120_000, () => {
          throw new Error(`esplora never came up\n${logsOf(NAME)}`);
        });

        const { wallet, walletId } = await createWallet();
        const ref = { walletId, groupIndex: 0, network: "regtest" as const };
        const accountKey = `${walletId}:0:regtest`;
        engine = createEngine(wallet, backing, base, packages);
        const account = await chains(wallet).account({
          walletId,
          groupIndex: 0,
          template: "btc.bip84",
          network: NETWORK,
        });
        if (!("xpub" in account)) {
          throw new Error("bip84 account has no xpub");
        }
        const engineReceive = bitcoinAddressFromXpub(account.xpub, "btc.bip84", NETWORK, 0, 0);
        rpc(NAME, "sendtoaddress", [engineReceive, "0.00080000"]);

        const leafId1 = "e2e-leaf-1";
        const leafId2 = "e2e-leaf-2";
        const leafKeys = await spark(wallet)
          .signer(ref)
          .publicKeys([
            { type: "leaf", leafId: leafId1 },
            { type: "leaf", leafId: leafId2 },
          ]);
        const [leafKey1, leafKey2] = leafKeys;
        if (leafKey1 === undefined || leafKey2 === undefined) {
          throw new Error("the wallet signer did not return leaf keys");
        }

        const chainSpecs = [
          {
            leafId: leafId1,
            leafKey: leafKey1,
            keys: { a: testKey(2), b: testKey(3), c: testKey(4) },
          },
          {
            leafId: leafId2,
            leafKey: leafKey2,
            keys: { a: testKey(5), b: testKey(6), c: testKey(7) },
            direct: 60,
          },
        ];
        const chainsOut: SparkExitChain[] = [];
        for (const [index, spec] of chainSpecs.entries()) {
          const fundingTxid = rpc(NAME, "sendtoaddress", [
            spec.keys.a.address,
            "0.00020000",
          ]) as string;
          rpc(NAME, "generatetoaddress", [1, miner]);
          const transaction = rpc(NAME, "gettransaction", [fundingTxid]) as { hex?: string };
          if (typeof transaction.hex !== "string") {
            throw new TypeError("the funding transaction has no raw hex");
          }
          const decoded = rpc(NAME, "decoderawtransaction", [transaction.hex]) as {
            vout: ReadonlyArray<{ value: number; scriptPubKey?: { address?: string } }>;
          };
          const vout = decoded.vout.findIndex(
            (o) => o.scriptPubKey?.address === spec.keys.a.address,
          );
          if (vout === -1) {
            throw new Error("the funding output is missing");
          }
          const amount = BigInt(Math.round((decoded.vout[vout]?.value ?? 0) * 100_000_000));
          chainsOut.push(
            makeChain(
              spec.leafId,
              hex.decode(transaction.hex),
              vout,
              amount,
              spec.leafKey,
              spec.keys,
              spec.direct,
            ),
          );
          console.log(`synthetic chain ${index + 1}:`, {
            leafId: spec.leafId,
            fundingTxid,
            rootTxid: txidOf(chainsOut[index]?.nodes[0]?.nodeTx ?? new Uint8Array()),
            leafTxid: txidOf(chainsOut[index]?.nodes[1]?.nodeTx ?? new Uint8Array()),
            refundTxid: txidOf(chainsOut[index]?.refundTx ?? new Uint8Array()),
            amountSats: Number(amount),
          });
        }

        const collection = reopenableStore(backing).collection(`spark-exit-chains:${accountKey}`);
        for (const chain of chainsOut) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- writes are intentionally ordered
          await collection.put(chain.leafId, encodeExitChain(chain));
        }

        const accountReady = await until(
          () => engine?.spark.getState().accounts[accountKey] !== undefined,
          Date.now() + 60_000,
          250,
        );
        if (!accountReady) {
          throw new Error("the engine never started the spark account");
        }

        const plans1 = await engine.spark.planUnilateralExit(ref, { leafIds: [leafId1] });
        const [plan1] = plans1;
        if (plan1 === undefined) {
          throw new Error("the first leaf has no exit plan");
        }
        console.log("initial plan:", {
          leafId: leafId1,
          amountSats: plan1.amountSats,
          transactions: plan1.transactions.map((tx) => ({
            txid: tx.txid,
            kind: tx.kind,
            state: tx.status.state,
          })),
          blocksRemaining: plan1.blocksRemaining,
          estimatedFeeSats: plan1.estimatedFeeSats,
        });
        expect(plan1.transactions).toHaveLength(3);

        const first = await approveExit(engine, ref, leafId1, "slow");
        console.log("root broadcast approved:", first);
        expect(first.step).toBe("broadcast");
        const rootTxid = txidOf(chainsOut[0]!.nodes[0]!.nodeTx);
        await mineAndWait(
          base,
          1,
          miner,
          async () => confirmed(base, rootTxid),
          "root confirmation",
        );
        console.log("root confirmed:", { txid: rootTxid, height: rpc(NAME, "getblockcount") });

        const leafTxid = txidOf(chainsOut[0]!.nodes[1]!.nodeTx);
        const prematureLeaf = await approveExit(engine, ref, leafId1, "slow").catch(
          (error: unknown) => error,
        );
        console.log(
          "leaf step before its relative timelock is rejected locally:",
          String(prematureLeaf),
        );
        await mineAndWait(
          base,
          4,
          miner,
          async () => Promise.resolve(true),
          "leaf broadcast timelock",
        );
        const leafBroadcast = await approveExit(engine, ref, leafId1, "slow");
        console.log("leaf broadcast approved:", leafBroadcast);
        const leafSeen = await until(async () => {
          const response = await fetch(`${base}/tx/${leafTxid}/status`);
          return response.ok;
        }, Date.now() + 60_000);
        if (!leafSeen) {
          throw new Error("the leaf never entered the mempool");
        }

        const bump = await approveExit(engine, ref, leafId1, "fast");
        console.log("leaf fee bump approved:", bump);
        expect(bump.step).toBe("bump");
        expect(bump.txid).not.toBe(leafBroadcast.txid);

        await engine.destroy();
        engine2 = createEngine(wallet, backing, base, packages);
        engine = engine2;
        const restarted = await until(
          () => engine?.spark.getState().accounts[accountKey]?.exits?.[leafId1] !== undefined,
          Date.now() + 60_000,
          500,
        );
        if (!restarted) {
          throw new Error("the restarted engine did not reload the exit record");
        }
        console.log("engine restarted mid-flow; exit record reloaded");

        await mineAndWait(
          base,
          5,
          miner,
          async () => confirmed(base, leafTxid),
          "leaf confirmation",
        );
        console.log("leaf confirmed after timelock:", {
          txid: leafTxid,
          height: rpc(NAME, "getblockcount"),
        });

        const refundTxid = txidOf(chainsOut[0]!.refundTx);
        const earlyPackage = await fetch(`${base}/txs/package`, {
          method: "POST",
          headers: { "content-type": "text/plain" },
          body: JSON.stringify([hex.encode(chainsOut[0]!.refundTx)]),
        });
        const earlyBody = await earlyPackage.text();
        console.log("one-block-early refund package refusal:", {
          status: earlyPackage.status,
          body: earlyBody,
        });
        expect(earlyBody).toContain("non-BIP68-final");
        const earlyStatus = await fetch(`${base}/tx/${refundTxid}`);
        expect(earlyStatus.ok).toBe(false);

        await mineAndWait(
          base,
          9,
          miner,
          async () => Promise.resolve(true),
          "refund broadcast timelock",
        );
        const refundBroadcast = await approveExit(engine, ref, leafId1, "normal");
        console.log("refund broadcast approved:", refundBroadcast);
        await mineAndWait(
          base,
          1,
          miner,
          async () => confirmed(base, refundTxid),
          "refund confirmation",
        );
        console.log("refund confirmed:", { txid: refundTxid, height: rpc(NAME, "getblockcount") });

        const sweep = await approveExit(engine, ref, leafId1, "normal");
        console.log("refund sweep approved:", sweep);
        expect(sweep.step).toBe("sweep");
        await mineAndWait(
          base,
          1,
          miner,
          async () => confirmed(base, sweep.txid),
          "sweep confirmation",
        );
        await (
          engine.spark as unknown as {
            tickUnilateralExits: (account: typeof ref) => Promise<void>;
          }
        ).tickUnilateralExits(ref);
        const exitView = engine.spark.getState().accounts[accountKey]?.exits?.[leafId1];
        console.log("first leaf exit complete:", {
          sweepTxid: sweep.txid,
          amountSats: sweep.display,
          state: exitView,
          elapsedMs: Date.now() - started,
        });
        expect(exitView?.status.phase).toBe("done");

        const [, chain2] = chainsOut;
        if (chain2?.directFromCpfpRefundTx === undefined) {
          throw new Error("the second chain has no direct-from-cpfp refund");
        }
        const root2 = txidOf(chain2.nodes[0]!.nodeTx);
        const leaf2 = txidOf(chain2.nodes[1]!.nodeTx);
        const first2 = await approveExit(engine, ref, leafId2, "fast");
        console.log("second root broadcast approved:", first2);
        await mineAndWait(
          base,
          1,
          miner,
          async () => confirmed(base, root2),
          "second root confirmation",
        );
        await mineAndWait(
          base,
          4,
          miner,
          async () => Promise.resolve(true),
          "second leaf broadcast timelock",
        );
        await approveExit(engine, ref, leafId2, "fast");
        await mineAndWait(
          base,
          1,
          miner,
          async () => confirmed(base, leaf2),
          "second leaf confirmation",
        );
        await mineAndWait(
          base,
          59,
          miner,
          async () => Promise.resolve(true),
          "watchtower timelock",
        );
        const variantHex = hex.encode(chain2.directFromCpfpRefundTx);
        const variantTxid = txidOf(chain2.directFromCpfpRefundTx);
        const post = await fetch(`${base}/tx`, { method: "POST", body: variantHex });
        const postBody = await post.text();
        console.log("watchtower direct-from-cpfp refund posted:", {
          txid: variantTxid,
          status: post.status,
          body: postBody,
        });
        if (!post.ok) {
          throw new Error(`watchtower refund post failed: ${postBody}`);
        }
        await mineAndWait(
          base,
          1,
          miner,
          async () => confirmed(base, variantTxid),
          "watchtower refund confirmation",
        );
        const sweep2 = await approveExit(engine, ref, leafId2, "normal");
        console.log("watchtower refund sweep approved:", sweep2);
        await mineAndWait(
          base,
          1,
          miner,
          async () => confirmed(base, sweep2.txid),
          "watchtower sweep confirmation",
        );
        await (
          engine.spark as unknown as {
            tickUnilateralExits: (account: typeof ref) => Promise<void>;
          }
        ).tickUnilateralExits(ref);
        expect(engine.spark.getState().accounts[accountKey]?.exits?.[leafId2]?.status.phase).toBe(
          "done",
        );

        console.log("package responses:", packages);
        console.log("local exit e2e summary:", {
          heights: { tip: rpc(NAME, "getblockcount") },
          txids: {
            rootTxid,
            leafTxid,
            refundTxid,
            sweepTxid: sweep.txid,
            variantTxid,
            sweep2Txid: sweep2.txid,
          },
          packageResponses: packages.map((p) => ({ status: p.status, body: p.body })),
          elapsedMs: Date.now() - started,
        });
      } finally {
        await engine?.destroy();
        if (engine2 !== undefined && engine2 !== engine) {
          await engine2.destroy();
        }
        removeContainer(NAME);
      }
    },
  );
});
