// oxlint-disable vitest/no-conditional-in-test -- hosted diagnostics log waiting state on a timer
import { hex } from "@scure/base";
import { RawTx, Transaction } from "@scure/btc-signer";
import { inputBeforeSign } from "@scure/btc-signer/transaction.js";
import { describe, expect, it } from "vite-plus/test";

/**
 * Hosted regtest end to end for Spark static deposits — opt-in (ENGINE_E2E_SPARK=1,
 * SPARK_REGTEST_MNEMONIC). The account first exits onto its own bip84 receive path, while the
 * funder's raw client cooperative-exits straight onto the account's reusable static deposit
 * address. A bitcoin spend from the same account then pays that static address too. Both externally
 * funded static UTXOs must be listed by the operator, claimed automatically, and swept back at the
 * end. The nightly spark-regtest.yml workflow spends from the dedicated seed and runs serialized.
 * Generous deadlines cover hosted mining plus the operator's confirmation threshold.
 */
import { buildCpfpChild, createMemorySparkStore, createSparkClient } from "@qntx/spark";
import type { CooperativeExitResult } from "@qntx/spark";
import { bitcoinAddressFromXpub, bitcoinPubkeyFromXpub } from "@qntx/wallet-chains/bitcoin";
import { chains } from "@qntx/wallet/chains";
import { spark } from "@qntx/wallet/spark";

import { scriptPubKey } from "../src/chains/bitcoin-scan.ts";
import { INPUT_VBYTES } from "../src/chains/bitcoin.ts";
import type { SparkResult } from "../src/payments/action.ts";
import { SPARK_L1_NETWORK } from "../src/spark/l1.ts";
import { approval } from "./approval.ts";
import {
  HOSTED,
  VERIFY,
  createHostedEngine,
  createHostedWallet,
  returnStaticDeposits,
  returnSpark,
  returnBitcoin,
  prepareWholeCoin,
  esploraTraffic,
  esploraRawTx,
  bestEffort,
  ESPLORA_URL,
  esploraTx,
  funderClient,
  hostedFetch,
  regtestSeed,
  sparkKey,
  sparkRef,
  until,
  waitForTreeReady,
} from "./spark-hosted-support.ts";

const DEADLINE_MS = 30 * 60_000;
const CLAIM_DEADLINE_MS = 24 * 60_000;

function asWithdrawal(result: SparkResult): CooperativeExitResult {
  if (result.kind !== "withdraw") {
    throw new Error(`expected a withdrawal, got ${result.kind}`);
  }
  return result.exit;
}

function receiverOf(display: unknown): string {
  if (
    typeof display === "object" &&
    display !== null &&
    "receiver" in display &&
    typeof display.receiver === "string"
  ) {
    return display.receiver;
  }
  throw new Error("display has no receiver");
}

function balanceOf(engine: ReturnType<typeof createHostedEngine>, key: string): number {
  return engine.spark.getState().accounts[key]?.balanceSats ?? 0;
}

function depositCount(engine: ReturnType<typeof createHostedEngine>, key: string): number {
  return engine.spark.getState().accounts[key]?.deposits?.length ?? 0;
}

async function confirmedOnEsplora(txid: string): Promise<boolean> {
  const tx = await esploraTx(txid);
  return tx.status.confirmed;
}

function bip84Total(
  balances: Awaited<
    ReturnType<ReturnType<typeof createHostedEngine>["assets"]["refreshBitcoinGroup"]>
  >,
): number {
  const source = balances.sources?.["btc.bip84"];
  return Number(source?.native ?? 0) + Number(source?.protected ?? 0);
}

type BitcoinUtxo = NonNullable<
  Awaited<
    ReturnType<ReturnType<typeof createHostedEngine>["assets"]["refreshBitcoinGroup"]>
  >["utxos"]
>[number];

function exitUtxo(
  balances: Awaited<
    ReturnType<ReturnType<typeof createHostedEngine>["assets"]["refreshBitcoinGroup"]>
  >,
  txid: string,
): BitcoinUtxo | undefined {
  return balances.utxos?.find((utxo) => utxo.txid === txid && utxo.height > 0);
}

function requireExitUtxo(
  balances: Awaited<
    ReturnType<ReturnType<typeof createHostedEngine>["assets"]["refreshBitcoinGroup"]>
  >,
  txid: string,
): BitcoinUtxo {
  const utxo = exitUtxo(balances, txid);
  if (utxo === undefined) {
    throw new Error("the engine does not see the confirmed exit UTXO");
  }
  return utxo;
}

type LivePackageEntry = Awaited<
  ReturnType<ReturnType<typeof createSparkClient>["withdrawals"]["unilateralExit"]>
>[number];

async function probeEntryOf(
  livePackage: ReadonlyArray<LivePackageEntry>,
): Promise<LivePackageEntry> {
  const states = await Promise.all(
    livePackage.map(async (entry) => ({
      entry,
      parent: await esploraTx(entry.parentTxid).catch(() => undefined),
      own: await esploraTx(entry.txid).catch(() => undefined),
    })),
  );
  const found = states.find(
    (state) => state.parent?.status.confirmed === true && state.own === undefined,
  );
  if (found === undefined) {
    throw new Error("no unconfirmed exit transaction has a confirmed parent");
  }
  return found.entry;
}

function requireUtxoView(
  balances: Awaited<
    ReturnType<ReturnType<typeof createHostedEngine>["assets"]["refreshBitcoinGroup"]>
  >,
  txid: string,
  vout: number,
) {
  const view = balances.utxos?.find((utxo) => utxo.txid === txid && utxo.vout === vout);
  if (view === undefined) {
    throw new Error("the confirmed exit UTXO has no engine view");
  }
  return view;
}

async function bip84AccountOf(
  wallet: Awaited<ReturnType<typeof createHostedWallet>>["wallet"],
  walletId: string,
) {
  const account = await chains(wallet).account({
    walletId,
    groupIndex: 0,
    template: "btc.bip84",
    network: SPARK_L1_NETWORK.regtest,
  });
  if (!("xpub" in account)) {
    throw new Error("the bip84 account has no xpub");
  }
  return account;
}

function signedBitcoinPsbt(
  result: Awaited<ReturnType<ReturnType<typeof chains>["sign"]>>,
): Uint8Array {
  if (result.kind !== "bitcoin.psbt" || !(result.signedPsbt instanceof Uint8Array)) {
    throw new Error("the wallet did not return a signed bitcoin psbt");
  }
  return result.signedPsbt;
}

const H = 0x80000000;

function accountPath(path: string): number[] {
  return path
    .split("/")
    .slice(1)
    .map(
      (part) =>
        Number(part.replace(/[hH']$/, "")) +
        (part.endsWith("'") || part.endsWith("h") || part.endsWith("H") ? H : 0),
    );
}

function bip84Position(xpub: string, address: string): { chain: 0 | 1; index: number } {
  for (const chain of [0, 1] as const) {
    for (let index = 0; index < 40; index += 1) {
      if (
        bitcoinAddressFromXpub(xpub, "btc.bip84", SPARK_L1_NETWORK.regtest, chain, index) ===
        address
      ) {
        return { chain, index };
      }
    }
  }
  throw new Error(`no bip84 derivation position for ${address}`);
}

function assembleAnchorChild(
  signedPsbt: Uint8Array,
  signedCount: number,
): { raw: string; txid: string } {
  const signed = Transaction.fromPSBT(signedPsbt, {
    allowUnknownInputs: true,
    allowUnknownOutputs: true,
    disableScriptCheck: true,
  });
  for (let index = 0; index < signedCount; index += 1) {
    signed.finalizeIdx(index);
  }
  const inputs = Array.from({ length: signed.inputsLength }, (_, index) =>
    inputBeforeSign(signed.getInput(index)),
  );
  const witnesses = Array.from({ length: signed.inputsLength }, (_, index) => {
    if (index === signedCount) {
      return [];
    }
    const witness = signed.getInput(index).finalScriptWitness;
    if (witness === undefined) {
      throw new Error("the funding input is not finalized");
    }
    return witness;
  });
  const outputs = Array.from({ length: signed.outputsLength }, (_, index) => {
    const output = signed.getOutput(index);
    if (output.script === undefined || output.amount === undefined) {
      throw new Error("the child output misses script or amount");
    }
    return { script: output.script, amount: output.amount };
  });
  const bytes = RawTx.encode({
    version: signed.version,
    segwitFlag: true,
    inputs,
    outputs,
    witnesses,
    lockTime: signed.lockTime,
  });
  const tx = Transaction.fromRaw(bytes, {
    allowUnknownInputs: true,
    allowUnknownOutputs: true,
    disableScriptCheck: true,
  });
  return { raw: hex.encode(bytes), txid: tx.id };
}

function depositsCleared(
  engine: ReturnType<typeof createHostedEngine>,
  key: string,
  sawListed: boolean,
): boolean {
  return sawListed && depositCount(engine, key) === 0;
}

function claimsFinished(
  engine: ReturnType<typeof createHostedEngine>,
  key: string,
  sawListed: boolean,
  beforeClaims: number,
): boolean {
  return depositsCleared(engine, key, sawListed) && balanceOf(engine, key) - beforeClaims >= 10_000;
}

describe.skipIf(!HOSTED)("hosted spark static deposits", () => {
  it(
    "claims static deposits from the account's own bitcoin spend and from an external sender",
    async () => {
      const { client: funder, identity: funderIdentity } = await funderClient(regtestSeed(), 0);
      const { wallet, walletId } = await createHostedWallet();
      const engine = createHostedEngine(wallet);
      const ref = sparkRef(walletId, 0);
      const key = sparkKey(walletId, 0);
      const bitcoinFrom = {
        kind: "hd",
        walletId,
        groupIndex: 0,
        template: "btc.bip84",
      } as const;
      const l1 = SPARK_L1_NETWORK.regtest;
      const funderStaticAddress = await funder.deposits.staticAddress();
      let bip84Leftover = 0;

      await waitForTreeReady(engine, Date.now() + 30_000);
      try {
        const identity = await spark(wallet).signer(ref).identityPublicKey();
        await funder.transfers.send({ receiver: identity, amountSats: 40_000 });
        await expect(
          until(() => balanceOf(engine, key) >= 40_000, Date.now() + DEADLINE_MS),
        ).resolves.toBe(true);
        const initialSpark = balanceOf(engine, key);
        console.log("initial spark balance:", initialSpark);

        const exit = await engine.requests.prepare({
          method: "spark-exit",
          account: ref,
          amountSats: 15_000,
          speed: "SLOW",
          maxFeeSats: 5000,
        });
        const bip84Address = receiverOf(exit.display);
        const withdrawal = asWithdrawal(
          await engine.requests.approve(exit.id, "spark-exit", approval(exit, VERIFY)),
        );
        console.log("engine exit:", {
          txid: withdrawal.coopExitTxid,
          payoutSats: withdrawal.payoutSats,
          feeSats: withdrawal.feeSats,
          address: bip84Address,
        });

        await expect(
          until(() => balanceOf(engine, key) < initialSpark, Date.now() + DEADLINE_MS),
        ).resolves.toBe(true);

        const staticAddress = await engine.spark.depositAddress(ref);
        const externalExit = await funder.withdrawals.cooperativeExit({
          address: staticAddress,
          speed: "SLOW",
          maxFeeSats: 5000,
          amountSats: 10_000,
        });
        console.log("external static exit:", {
          txid: externalExit.coopExitTxid,
          payoutSats: externalExit.payoutSats,
          feeSats: externalExit.feeSats,
        });

        const beforeClaims = balanceOf(engine, key);
        // The claimer lists and claims within one scan pass: observe every state update, not a
        // poll that can fall between the listing and the claim.
        let sawListed = false;
        let listedMax = 0;
        const stopWatchingDeposits = engine.spark.store.subscribe(() => {
          const listedCount = depositCount(engine, key);
          sawListed ||= listedCount > 0;
          listedMax = Math.max(listedMax, listedCount);
        });
        console.log("balance before static claims:", beforeClaims);

        await expect(
          until(
            async () => confirmedOnEsplora(withdrawal.coopExitTxid),
            Date.now() + DEADLINE_MS,
            10_000,
          ),
        ).resolves.toBe(true);
        await expect(
          until(
            async () => {
              const balances = await engine.assets.refreshBitcoinGroup(
                { walletId, groupIndex: 0 },
                l1,
              );
              return exitUtxo(balances, withdrawal.coopExitTxid) !== undefined;
            },
            Date.now() + DEADLINE_MS,
            10_000,
          ),
        ).resolves.toBe(true);

        // Hosted package probe: compare the engine's offline plans with the operator-built live
        // package, sign one CPFP child through the real wallet kernel, and test it without broadcast.
        const signer = spark(wallet).signer(ref);
        const live = createSparkClient({
          network: "regtest",
          signer,
          fetch: globalThis.fetch,
          store: createMemorySparkStore(),
        });
        try {
          let plans: Awaited<ReturnType<typeof engine.spark.planUnilateralExit>> = [];
          const planReady = await until(
            async () => {
              try {
                const next = await engine.spark.planUnilateralExit(ref);
                if (next.length > 0) {
                  plans = next;
                  return true;
                }
                return false;
              } catch {
                return false;
              }
            },
            Date.now() + DEADLINE_MS,
            10_000,
          );
          expect(planReady).toBe(true);
          const leafIds = plans.map((plan) => plan.leafId);
          const livePackage = await live.withdrawals.unilateralExit(leafIds);
          const liveTxids = livePackage.map((entry) => entry.txid);
          const planTxids = plans.flatMap((plan) => plan.transactions.map((tx) => tx.txid));
          const uniquePlanTxids = [...new Set(planTxids)].toSorted();
          const uniqueLiveTxids = [...new Set(liveTxids)].toSorted();
          console.log("hosted unilateral exit txid comparison:", {
            leaves: leafIds.length,
            planEntries: planTxids.length,
            liveEntries: liveTxids.length,
            uniquePlanTxids: uniquePlanTxids.length,
            uniqueLiveTxids: uniqueLiveTxids.length,
          });
          expect(uniquePlanTxids).toStrictEqual(uniqueLiveTxids);

          const probe = await probeEntryOf(livePackage);
          const depositScan0 = await engine.assets.refreshBitcoinGroup(
            { walletId, groupIndex: 0 },
            l1,
          );
          const funding = requireExitUtxo(depositScan0, withdrawal.coopExitTxid);
          const fundingView = requireUtxoView(depositScan0, funding.txid, funding.vout);
          const btcAccount = await bip84AccountOf(wallet, walletId);
          const { xpub } = btcAccount;
          const position = bip84Position(xpub, fundingView.address);
          const basePath = accountPath(btcAccount.path);
          const pubkey = bitcoinPubkeyFromXpub(
            xpub,
            "btc.bip84",
            SPARK_L1_NETWORK.regtest,
            position.chain,
            position.index,
          );
          const script = scriptPubKey(fundingView.address, {
            bech32: "bcrt",
            pubKeyHash: 111,
            scriptHash: 196,
            wif: 239,
          });
          const changeAddress = bitcoinAddressFromXpub(
            xpub,
            "btc.bip84",
            SPARK_L1_NETWORK.regtest,
            1,
            0,
          );
          const changeScript = scriptPubKey(changeAddress, {
            bech32: "bcrt",
            pubKeyHash: 111,
            scriptHash: 196,
            wif: 239,
          });
          const child = buildCpfpChild({
            parent: probe.transaction,
            funding: [
              {
                txid: funding.txid,
                vout: funding.vout,
                script,
                amountSats: fundingView.value,
                signedInputVbytes: INPUT_VBYTES["btc.bip84"],
              },
            ],
            changeScript,
            feeRateSatPerVbyte: 2,
          });
          const psbt = Transaction.fromPSBT(child.psbt, {
            allowUnknownInputs: true,
            allowUnknownOutputs: true,
            disableScriptCheck: true,
          });
          const fundingRaw = await esploraRawTx(funding.txid);
          psbt.updateInput(0, {
            witnessUtxo: { script, amount: BigInt(fundingView.value) },
            nonWitnessUtxo: fundingRaw,
            bip32Derivation: [
              [
                pubkey,
                {
                  fingerprint: Number.parseInt(btcAccount.fingerprint, 16),
                  path: [...basePath, position.chain, position.index],
                },
              ],
            ],
          });
          psbt.updateInput(psbt.inputsLength - 1, { nonWitnessUtxo: probe.transaction });
          const signed = await chains(wallet).sign({
            request: {
              kind: "bitcoin.psbt",
              network: l1,
              account: { kind: "hd", walletId, groupIndex: 0 },
              origin: "internal",
              psbt: psbt.toPSBT(0),
              sign: [{ index: 0, template: "btc.bip84" }],
            },
            verify: VERIFY,
          });
          const assembled = assembleAnchorChild(signedBitcoinPsbt(signed), 1);
          const testBody = JSON.stringify([
            Buffer.from(probe.transaction).toString("hex"),
            assembled.raw,
          ]);
          const testResponse = await hostedFetch()(`${ESPLORA_URL}/txs/test`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: testBody,
          });
          const verdictText = await testResponse.text();
          console.log("hosted /txs/test verdict verbatim:", {
            status: testResponse.status,
            body: verdictText,
            parentTxid: probe.txid,
            childTxid: assembled.txid,
            childFeeSats: child.feeSats,
            childVsize: child.vsize,
          });
          const verdict: unknown = JSON.parse(verdictText);
          expect(Array.isArray(verdict)).toBe(true);
        } finally {
          live.close();
        }

        const depositScan = await engine.assets.refreshBitcoinGroup(
          { walletId, groupIndex: 0 },
          l1,
        );
        const exitCoin = requireExitUtxo(depositScan, withdrawal.coopExitTxid);
        let depositedSats = 0;
        const deposit = await prepareWholeCoin(engine, exitCoin.value, async (amountSats) => {
          depositedSats = amountSats;
          return engine.requests.prepare({
            method: "spark-deposit",
            account: ref,
            from: bitcoinFrom,
            amountSats,
            fee: "normal",
            inputs: [`${exitCoin.txid}:${String(exitCoin.vout)}`],
          });
        });
        const depositTx = await engine.requests.approve(
          deposit.id,
          "spark-deposit",
          approval(deposit, VERIFY),
        );
        console.log("bitcoin static deposit:", { txid: depositTx.hash, sats: depositedSats });

        const listedDeadline = Date.now() + CLAIM_DEADLINE_MS;
        await expect(until(() => sawListed, listedDeadline, 10_000)).resolves.toBe(true);
        console.log("static outpoints observed in state, maximum listed:", listedMax);

        let nextClaimsDump = Date.now();
        const dumpClaims = (label: string): void => {
          const account = engine.spark.getState().accounts[key];
          console.log(label, {
            status: account?.status,
            balanceSats: account?.balanceSats,
            deposits: account?.deposits,
          });
        };
        const claimsDone = await until(
          () => {
            const done = claimsFinished(engine, key, sawListed, beforeClaims);
            if (!done && Date.now() >= nextClaimsDump) {
              dumpClaims("hosted claims state:");
              nextClaimsDump = Date.now() + 60_000;
            }
            return done;
          },
          listedDeadline,
          10_000,
        );
        if (!claimsDone) {
          dumpClaims("hosted claims final state:");
        }
        stopWatchingDeposits();
        expect(claimsDone).toBe(true);
        const afterClaims = balanceOf(engine, key);
        const credited = afterClaims - beforeClaims;
        const staticValue = externalExit.payoutSats + depositedSats;
        console.log("static claim credit:", {
          beforeClaims,
          afterClaims,
          credited,
          staticValue,
          observedFees: staticValue - credited,
        });
        expect(credited).toBeGreaterThanOrEqual(staticValue - 2 * 5000);
      } finally {
        await bestEffort("return bitcoin", async () =>
          returnBitcoin(engine, walletId, funderStaticAddress),
        );
        await bestEffort("measure bip84 leftover", async () => {
          bip84Leftover = bip84Total(
            await engine.assets.refreshBitcoinGroup({ walletId, groupIndex: 0 }, l1),
          );
        });
        await bestEffort("return static deposits", async () =>
          returnStaticDeposits(engine, ref, funderStaticAddress),
        );
        await bestEffort("return spark", async () => returnSpark(wallet, ref, funderIdentity));
        console.log("esplora traffic:", esploraTraffic());
        await bestEffort("engine unsubscribe", () => engine.unsubscribe());
        await bestEffort("funder close", () => funder.close());
        console.log("bip84 sats left on-chain:", bip84Leftover);
        await bestEffort("wallet destroy", async () => wallet.destroy());
      }
    },
    40 * 60_000,
  );
});
