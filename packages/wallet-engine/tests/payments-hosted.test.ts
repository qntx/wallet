import { appendFileSync } from "node:fs";

import { randomBytes } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vite-plus/test";

/**
 * Hosted regtest end to end for engine.payments — opt-in (ENGINE_E2E_SPARK=1,
 * SPARK_REGTEST_MNEMONIC). Runs the @qntx/spark/server lightning-address service in-process behind
 * an injected fetch plus a minimal LNURL-withdraw endpoint whose callback pays the submitted `pr`
 * with a real client. Covers: spark-address pay, BIP-21 lightning= pay, lightning-address
 * resolve+pay, and lnurl-withdraw which must not consume an approval. The nightly spark-regtest.yml
 * workflow spends from the dedicated seed and runs serialized.
 */
import { encodeSparkAddress, uuidv7 } from "@qntx/spark";
import type { SparkClient } from "@qntx/spark";
import {
  createLightningAddressServer,
  createMemoryLightningAddressStore,
} from "@qntx/spark/server";
import type { LightningAddressServer } from "@qntx/spark/server";
import { spark } from "@qntx/wallet/spark";

import type { WalletEngine } from "../src/engine.ts";
import type { PaymentOption, PaymentParse } from "../src/payments/parse.ts";
import type { PayInput } from "../src/requests/controller.ts";
import type { SparkController } from "../src/spark/controller.ts";
import { createSparkModule } from "../src/spark/module.ts";
import { approval } from "./approval.ts";
import {
  HOSTED,
  VERIFY,
  createHostedEngine,
  createHostedWallet,
  returnSpark,
  esploraTraffic,
  bestEffort,
  funderClient,
  hostedFetch,
  lightningAddressFetch,
  regtestSeed,
  sparkAddress,
  sparkKey,
  sparkRef,
  sweepClient,
  until,
  waitForTreeReady,
} from "./spark-hosted-support.ts";

const DEADLINE_MS = 5 * 60_000;
const DOMAIN = "example.com";

function balanceOf(engine: WalletEngine, key: string): number {
  return engine.spark.getState().accounts[key]?.balanceSats ?? 0;
}

/** Narrows a parse to `request` — throws (fails the test) otherwise. */
function requestOf(parse: PaymentParse) {
  if (parse.kind !== "request") {
    throw new Error(`expected a payment request, got ${parse.kind}`);
  }
  return parse.request;
}

/** First option of `kind`, throwing when absent. */
function optionOf<K extends PaymentOption["kind"]>(
  request: ReturnType<typeof requestOf>,
  kind: K,
): Extract<PaymentOption, { readonly kind: K }> {
  const option = request.options.find((o) => o.kind === kind);
  if (option === undefined) {
    throw new Error(`no ${kind} option`);
  }
  return option as Extract<PaymentOption, { readonly kind: K }>;
}

/** Adds the test LNURL-withdraw endpoint to the shared lightning-address dispatch. */
function testFetch(
  server: LightningAddressServer,
  withdrawPayer: () => SparkClient,
): typeof globalThis.fetch {
  const serverFetch = lightningAddressFetch(server, DOMAIN, hostedFetch());
  return async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const parts = url.pathname.split("/").filter(Boolean);
    if (url.host === DOMAIN && parts[0] === ".well-known" && parts[1] === "lnurlw") {
      return Response.json({
        tag: "withdrawRequest",
        callback: `https://${DOMAIN}/lnurlw/callback`,
        k1: "k1test",
        defaultDescription: "hosted withdraw",
        minWithdrawable: 1000,
        maxWithdrawable: 100_000_000,
      });
    }
    if (url.host === DOMAIN && parts[0] === "lnurlw" && parts[1] === "callback") {
      const pr = url.searchParams.get("pr");
      if (pr === null) {
        return Response.json({ status: "ERROR", reason: "missing pr" }, { status: 400 });
      }
      try {
        // A raw client claims incoming transfers explicitly — the engine does it via events.
        await withdrawPayer().transfers.claimPending();
        await withdrawPayer().lightning.pay({
          invoice: pr,
          maxFeeSats: 1000,
          transferId: uuidv7(randomBytes, () => Date.now()),
        });
        return Response.json({ status: "OK" });
      } catch (error) {
        appendFileSync(
          "/tmp/payments-withdraw.log",
          `${Date.now()} PAY-FAIL ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}\n`,
        );
        return Response.json(
          { status: "ERROR", reason: error instanceof Error ? error.name : "pay" },
          { status: 500 },
        );
      }
    }
    return serverFetch(input, init);
  };
}

async function payViaRequest(
  engine: WalletEngine,
  params: Omit<PayInput, "method">,
): Promise<void> {
  const request = await engine.requests.prepare({ method: "pay", ...params });
  await engine.requests.approve(request.id, "pay", approval(request, VERIFY));
}

describe.skipIf(!HOSTED)("hosted payments e2e", () => {
  it(
    "parses and pays every supported input kind through engine.payments",
    async () => {
      const seed = regtestSeed();
      const { client: funder, identity: funderIdentity } = await funderClient(seed, 0);
      const { client: serverClient } = await funderClient(seed, 3);
      const { client: withdrawPayerClient, identity: withdrawPayerIdentity } = await funderClient(
        seed,
        4,
      );
      const server = createLightningAddressServer({
        client: serverClient,
        domain: DOMAIN,
        store: createMemoryLightningAddressStore(),
        minSendableMsat: 1000,
        maxSendableMsat: 100_000_000,
        commentAllowed: 255,
      });

      const { wallet, walletId } = await createHostedWallet();
      const approvals: unknown[] = [];
      const realSparkApis = spark(wallet);
      const engine = createHostedEngine(wallet, {
        fetch: testFetch(server, () => withdrawPayerClient),
        spark: createSparkModule({
          network: "regtest",
          depositMaxFee: () => 5000,
          lightningMaxFee: () => 0,
          weblnAlias: "test",
          apis: {
            ...realSparkApis,
            approve: async (params) => {
              approvals.push(params);
              return realSparkApis.approve(params);
            },
          },
        }),
      });
      const refA = sparkRef(walletId, 0);
      const refB = sparkRef(walletId, 1);
      await wallet.vault.unlock(VERIFY);
      // Let the account tree's unlock reconcile drive setAccounts([selected]) first, then
      // declare both accounts — otherwise the drive would drop refB.
      await waitForTreeReady(engine, Date.now() + 30_000);
      (engine.spark as SparkController).setAccounts([refA, refB]);

      try {
        // Fund A, B, and the withdraw payer.
        for (const group of [0, 1]) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- sequential sends by design
          const id = await spark(wallet)
            .signer({ walletId, groupIndex: group, network: "regtest" } as never)
            .identityPublicKey();
          // oxlint-disable-next-line eslint/no-await-in-loop -- sequential sends by design
          await funder.transfers.send({
            receiver: sparkAddress(id),
            amountSats: 5000,
          });
        }
        const wpIdentity = withdrawPayerIdentity;
        await funder.transfers.send({
          receiver: sparkAddress(wpIdentity),
          amountSats: 5000,
        });
        await expect(
          until(
            () =>
              Math.min(
                balanceOf(engine, sparkKey(walletId, 0)),
                balanceOf(engine, sparkKey(walletId, 1)),
              ) >= 5000,
            Date.now() + DEADLINE_MS,
          ),
        ).resolves.toBe(true);

        // 1) spark address → spark option → B pays A 500 sats.
        const aAddress = encodeSparkAddress({
          network: "regtest",
          identityPublicKey: await spark(wallet).signer(refA).identityPublicKey(),
        });
        const sparkOption = requestOf(engine.payments.parse(aAddress)).options[0]!;
        expect(sparkOption.kind).toBe("spark");
        await payViaRequest(engine, {
          account: refB,
          option: sparkOption,
          amountSats: 500,
        });
        await expect(
          until(() => balanceOf(engine, sparkKey(walletId, 0)) >= 5500, Date.now() + DEADLINE_MS),
        ).resolves.toBe(true);
        const sparkApprovals = approvals.length;
        expect(sparkApprovals).toBe(1);

        // 2) BIP-21 bitcoin:?lightning=<bolt11> → lightning option pays A's invoice.
        const invoice = await engine.spark.createInvoice(refA, {
          amountSats: 300,
          memo: "bip21 pay",
        });
        const uri = `bitcoin:?lightning=${invoice.invoice}`;
        const lightningOption = optionOf(requestOf(engine.payments.parse(uri)), "lightning");
        await payViaRequest(engine, {
          account: refB,
          option: lightningOption,
          maxFeeSats: 100,
        });
        await expect(
          until(() => balanceOf(engine, sparkKey(walletId, 0)) >= 5800, Date.now() + DEADLINE_MS),
        ).resolves.toBe(true);
        expect(approvals).toHaveLength(2);

        // 3) lightning address → resolve → lnurl-pay → pay.
        const username = `pay${Date.now().toString(36)}`;
        await engine.spark.registerLightningAddress(refA, {
          serverUrl: `https://${DOMAIN}`,
          domain: DOMAIN,
          username,
          description: "hosted payments e2e",
        });
        const resolved = await engine.payments.resolve(`${username}@${DOMAIN}`);
        const lnurlPay = optionOf(requestOf(resolved), "lnurl-pay");
        await payViaRequest(engine, {
          account: refB,
          option: lnurlPay,
          amountSats: 200,
          maxFeeSats: 100,
        });
        await expect(
          until(() => balanceOf(engine, sparkKey(walletId, 0)) >= 6000, Date.now() + DEADLINE_MS),
        ).resolves.toBe(true);
        expect(approvals).toHaveLength(3);

        // 4) lnurl-withdraw → A creates the invoice, the in-process service pays it — no approval.
        const resolvedW = await engine.payments.resolve(`lnurlw://example.com/.well-known/lnurlw`);
        const withdrawOption = optionOf(requestOf(resolvedW), "lnurl-withdraw");
        const beforeA = balanceOf(engine, sparkKey(walletId, 0));
        const approvalsBefore = approvals.length;
        await engine.payments.withdrawLnurl({
          account: refA,
          option: withdrawOption,
          amountSats: 400,
        });
        await expect(
          until(
            () => balanceOf(engine, sparkKey(walletId, 0)) >= beforeA + 400,
            Date.now() + DEADLINE_MS,
          ),
        ).resolves.toBe(true);
        expect(approvals).toHaveLength(approvalsBefore);
      } finally {
        await bestEffort("return group 0 spark", async () =>
          returnSpark(wallet, refA, funderIdentity),
        );
        await bestEffort("return group 1 spark", async () =>
          returnSpark(wallet, refB, funderIdentity),
        );
        await bestEffort("sweep lightning-address server", async () =>
          sweepClient(serverClient, funderIdentity),
        );
        await bestEffort("sweep withdraw payer", async () =>
          sweepClient(withdrawPayerClient, funderIdentity),
        );
        console.log("esplora traffic:", esploraTraffic());
        await bestEffort("engine unsubscribe", () => engine.unsubscribe());
        await bestEffort("funder close", () => funder.close());
        await bestEffort("lightning-address server close", () => serverClient.close());
        await bestEffort("withdraw payer close", () => withdrawPayerClient.close());
        await bestEffort("wallet destroy", async () => wallet.destroy());
      }
    },
    10 * 60_000,
  );
});
