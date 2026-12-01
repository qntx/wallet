import { appendFileSync } from "node:fs";

import { describe, expect, it } from "vite-plus/test";

/**
 * Hosted regtest end to end for zaps — opt-in (ENGINE_E2E_SPARK=1, SPARK_REGTEST_MNEMONIC). Runs
 * the
 *
 * @qntx/spark/server lightning-address service in-process behind an injected fetch (the https
 * requirement is satisfied by the URL shape; no real listener is needed). Account A registers a
 * lightning address, B zaps it through engine.zap with a real password verify — the approve intent
 * matches the invoice through the real kernel, which the unit tests cannot reach without a valid
 * BOLT11 for a dynamic description hash. The server does not publish a 9735 itself, so the test
 * builds one from the settled zapRequest and runs validateZapReceipt. The nightly spark-regtest.yml
 * workflow spends from the dedicated seed and runs serialized.
 */
import { Keys, KeysSigner, finalizeEvent } from "@qntx/nostr";
import { validateZapReceipt } from "@qntx/nostr/nips/nip57";
import {
  createLightningAddressServer,
  createMemoryLightningAddressStore,
} from "@qntx/spark/server";
import type { LightningAddressServer } from "@qntx/spark/server";
import { nostr } from "@qntx/wallet/nostr";
import type { SparkAccountRef } from "@qntx/wallet/protocol";
import { spark } from "@qntx/wallet/spark";

import type { WalletEngine } from "../src/engine.ts";
import type { SparkController } from "../src/spark/controller.ts";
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
  sparkKey,
  sparkAddress,
  sparkRef,
  sweepClient,
  until,
  waitForTreeReady,
} from "./spark-hosted-support.ts";

const DEADLINE_MS = 5 * 60_000;
const DOMAIN = "example.com";

function warnText(_m: string, e: unknown): string {
  return e instanceof Error ? `${e.name}:${e.message}` : String(e ?? "");
}

type Engine = WalletEngine;

const sleep = async (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Polls `history` until the first entry is a completed lightning send or the deadline passes. */
async function pollHistory(
  engine: WalletEngine,
  ref: SparkAccountRef,
  deadline: number,
): Promise<{ readonly note?: unknown } | undefined> {
  const { items } = await engine.spark.history(ref, { limit: 5 });
  const [top] = items;
  if (top !== undefined && top.method === "lightning" && top.status === "completed") {
    return top;
  }
  if (Date.now() > deadline) {
    return top;
  }
  await sleep(3000);
  return pollHistory(engine, ref, deadline);
}

/** Polls `server.settlePending` until an invoice settles or the deadline passes. */
async function pollSettled(
  server: LightningAddressServer,
  deadline: number,
): Promise<ReadonlyArray<{ zapRequest?: string | undefined; preimageHex?: string }>> {
  const settled = await server.settlePending();
  if (settled.length > 0 || Date.now() > deadline) {
    return settled;
  }
  await sleep(5000);
  return pollSettled(server, deadline);
}

/** Server-side zap-request check: kind 9734 with an amount tag covering the invoice. */
function validateZapRequest(json: string, amountMsat: number): void {
  const ev = JSON.parse(json) as { kind: number; tags: string[][] };
  if (ev.kind !== 9734) {
    throw new Error("not a zap request");
  }
  const amount = ev.tags.find((x) => x[0] === "amount");
  if (amount === undefined || Number(amount[1]) < amountMsat) {
    throw new Error("amount mismatch");
  }
}

/** Reads the controller's balance for an engine account key, or 0 while it is not visible. */
function balanceOf(engine: Engine, key: string): number {
  return engine.spark.getState().accounts[key]?.balanceSats ?? 0;
}

describe.skipIf(!HOSTED)("hosted zap e2e", () => {
  it(
    "A registers a lightning address and B zaps it through the engine",
    async () => {
      const seed = regtestSeed();
      const { client: funder, identity: funderIdentity } = await funderClient(seed, 0);
      const { client: serverClient } = await funderClient(seed, 3);

      const receiptKeys = Keys.generate();
      const receiptPubkey = receiptKeys.publicKey;
      const server = createLightningAddressServer({
        client: serverClient,
        domain: DOMAIN,
        store: createMemoryLightningAddressStore(),
        minSendableMsat: 1000,
        maxSendableMsat: 100_000_000,
        commentAllowed: 255,
        zap: {
          receiptPublicKey: receiptPubkey,
          validateRequest: validateZapRequest,
        },
      });

      const { wallet, walletId } = await createHostedWallet();
      const engine = createHostedEngine(wallet, {
        fetch: lightningAddressFetch(server, DOMAIN, hostedFetch()),
        logger: {
          warn: (m, e) => {
            appendFileSync(
              "/tmp/zap-engine-warns.log",
              `${Date.now()} WARN ${m} ${warnText(m, e)}\n`,
            );
          },
        },
      });
      const refA = sparkRef(walletId, 0);
      const refB = sparkRef(walletId, 1);
      await wallet.vault.unlock(VERIFY);
      // Let the account tree's unlock reconcile drive setAccounts([selected]) first, then
      // declare both accounts — otherwise the drive would drop refB.
      await waitForTreeReady(engine, Date.now() + 30_000);
      (engine.spark as SparkController).setAccounts([refA, refB]);

      const deadline = Date.now() + DEADLINE_MS;
      const username = `zap${Date.now().toString(36)}`;
      try {
        // Fund B from the hosted funder so the zap has a real budget.
        const funded = 5000;
        const idB = await spark(wallet).signer(refB).identityPublicKey();
        await funder.transfers.send({
          receiver: sparkAddress(idB),
          amountSats: funded,
        });

        // A registers the address through the engine — no approval needed.
        const registration = await engine.spark.registerLightningAddress(refA, {
          serverUrl: `https://${DOMAIN}`,
          domain: DOMAIN,
          username,
          description: "hosted zap e2e",
        });
        expect(registration.lightningAddress).toBe(`${username}@${DOMAIN}`);

        // B waits for the funding claim, then zaps through the real approval path.
        await expect(
          until(() => balanceOf(engine, sparkKey(walletId, 1)) >= funded, deadline),
        ).resolves.toBe(true);

        const aKey = await nostr(wallet).deriveKey(walletId, 0);
        const aNostrPub = await nostr(wallet).signer(aKey.ref).getPublicKey();
        // E1-i: an external KeysSigner signs the 9734 — the wallet's nostr key is not required.
        const zapSigner = new KeysSigner(Keys.generate());
        const prepared = await engine.zaps.prepare({
          signer: zapSigner,
          recipient: { pubkey: aNostrPub, lightning: `${username}@${DOMAIN}` },
          amountSats: 700,
          relays: ["wss://nostr.example.com"],
          network: "regtest",
        });
        expect(prepared.receiptPubkey).toBe(receiptPubkey);
        const zapRequest = await engine.requests.prepare({
          method: "zap",
          account: refB,
          zap: prepared,
          maxFeeSats: 50,
        });
        const zap = await engine.requests.approve(
          zapRequest.id,
          "zap",
          approval(zapRequest, VERIFY),
        );
        expect(zap).toMatchObject({ kind: "lightning", payment: { amountSats: 700 } });

        // The server settles once the SSP verifies the preimage; A sees the credit.
        const settled = await pollSettled(server, deadline);
        expect(settled).toHaveLength(1);
        // A receives: the engine's event loop claims the lightning-settled transfer by id
        // and refreshes account state — no side client, no manual claim.
        await expect(
          until(() => balanceOf(engine, sparkKey(walletId, 0)) >= 700, deadline),
        ).resolves.toBe(true);

        // The server does not publish a 9735 itself — build one from the settled zapRequest and
        // run it through validateZapReceipt.
        const zapRequestJson = String(settled[0]!.zapRequest);
        const requestEvent = JSON.parse(zapRequestJson) as { pubkey: string; tags: string[][] };
        const receipt = finalizeEvent(
          {
            kind: 9735,
            created_at: Math.floor(Date.now() / 1000),
            tags: [
              ["p", requestEvent.tags.find((x) => x[0] === "p")![1]!],
              ["P", requestEvent.pubkey],
              ["bolt11", prepared.invoice],
              ["description", zapRequestJson],
              ["amount", "700000"],
              ["preimage", String(settled[0]!.preimageHex)],
            ],
            content: "",
          },
          receiptKeys,
        );
        expect(validateZapReceipt(receipt, { nostrPubkey: prepared.receiptPubkey }).valid).toBe(
          true,
        );

        // E1-e-2: the sender's history first entry is the completed lightning send carrying
        // the zap note; the receiver's carries the matching payment hash.
        const senderHistory = await pollHistory(engine, refB, deadline);
        expect(senderHistory).toMatchObject({ direction: "send", method: "lightning" });
        expect(senderHistory?.note).toMatchObject({
          kind: "zap",
          recipientPubkey: aNostrPub,
          lightning: `${username}@${DOMAIN}`,
        });
        const wantHash = prepared.paymentHash;
        const { items: receiverHistory } = await engine.spark.history(refA, { limit: 5 });
        const receiveEntry = receiverHistory.find(
          // oxlint-disable-next-line vitest/no-conditional-in-test -- narrowing find predicate
          (p) => p.details?.kind === "lightning" && p.details.paymentHash === wantHash,
        );
        expect(receiveEntry).toMatchObject({ direction: "receive", method: "lightning" });

        // "Pay externally": a prepared zap's invoice is a plain bolt11 — the hosted funder's
        // own seed-signed client pays it, proving prepare and pay are separable. (A
        // spark(wallet).signer client cannot: kernel sign commands require an approved intent.)
        const prepared2 = await engine.zaps.prepare({
          signer: new KeysSigner(Keys.generate()),
          recipient: { pubkey: aNostrPub, lightning: `${username}@${DOMAIN}` },
          amountSats: 400,
          relays: ["wss://nostr.example.com"],
          network: "regtest",
        });
        await funder.lightning.pay({ invoice: prepared2.invoice, maxFeeSats: 50 });
        const settled2 = await pollSettled(server, deadline);
        expect(settled2).toHaveLength(1);
        const request2 = JSON.parse(String(settled2[0]!.zapRequest)) as {
          pubkey: string;
          tags: string[][];
        };
        const receipt2 = finalizeEvent(
          {
            kind: 9735,
            created_at: Math.floor(Date.now() / 1000),
            tags: [
              ["p", request2.tags.find((x) => x[0] === "p")![1]!],
              ["P", request2.pubkey],
              ["bolt11", prepared2.invoice],
              ["description", String(settled2[0]!.zapRequest)],
              ["amount", "400000"],
              ["preimage", String(settled2[0]!.preimageHex)],
            ],
            content: "",
          },
          receiptKeys,
        );
        expect(validateZapReceipt(receipt2, { nostrPubkey: prepared2.receiptPubkey }).valid).toBe(
          true,
        );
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
        console.log("esplora traffic:", esploraTraffic());
        await bestEffort("engine unsubscribe", () => engine.unsubscribe());
        await bestEffort("funder close", () => funder.close());
        await bestEffort("lightning-address server close", () => serverClient.close());
        await bestEffort("wallet destroy", async () => wallet.destroy());
      }
    },
    10 * 60_000,
  );
});
