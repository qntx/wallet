import { expect } from "vite-plus/test";

import { createHyperliquidProvider } from "../../../src/apps/hyperliquid/provider.ts";
import type { HyperliquidFundingRequest } from "../../../src/apps/hyperliquid/provider.ts";
import { RequestEndedError } from "../../../src/requests/controller.ts";
import type { World } from "../../apps-helpers.ts";
import { gross, owner } from "./deposit.ts";
import type { depositWorld } from "./deposit.ts";

const events = ["quote", "approve", "mine", "burn", "drop", "credit", "reopen"] as const;
type Event = (typeof events)[number];
function* orders(prefix: Event[]): Generator<Event[]> {
  yield prefix;
  if (prefix.length < 4) {
    for (const event of events) {
      yield* orders([...prefix, event]);
    }
  }
}

/**
 * Reuse the real kernel's two distinct source records. Only the request dispatcher is scripted
 * here: exhaustive short histories need not perform thousands of signatures.
 */
export const runFundingOrders = async (
  w: World,
  fixture: ReturnType<typeof depositWorld>,
  approval: HyperliquidFundingRequest,
  burn: HyperliquidFundingRequest,
): Promise<void> => {
  const { state, fetch } = fixture;
  const saved = (action: HyperliquidFundingRequest) => {
    const tx = w.transactions.txById(action.txId);
    const request = w.requests.getState().requests[action.requestId];
    if (tx === undefined || request === undefined) {
      throw new Error("missing kernel record");
    }
    return { tx, request };
  };
  const permit = saved(approval);
  const transfer = saved(burn);
  const signer = await w.signers.apis.account({
    ...w.group,
    network: "eip155:421614",
    template: "evm.bip44",
  });
  const run = async (trace: Event[]) => {
    let reviewed = false;
    let dropped = false;
    let approved = false;
    let mined = false;
    let burned = false;
    let sent = 0;
    let consent: Event | undefined;
    const provider = createHyperliquidProvider({
      wallet: w.wallet,
      network: "Testnet",
      networks: w.networks,
      fetch,
      account: async () => {
        await Promise.resolve();
        return signer;
      },
      random: (n) => new Uint8Array(n),
      now: w.timers.now,
      setTimer: w.timers.setTimer,
      logger: { warn: () => undefined },
      transactions: {
        byId: (_group, _network, id) => {
          if (id === burn.txId && burned) {
            return transfer.tx;
          }
          return id === approval.txId && approved ? { ...permit.tx, final: mined } : undefined;
        },
        pending: () => (burned ? [transfer.tx] : approved && !mined ? [permit.tx] : []),
      },
      requests: {
        prepare: async (input) => {
          const record = input.method === "evm-approve" ? permit : transfer;
          input.appGuard?.prepared(record.tx.id, owner);
          if ((record === permit) === (consent === "approve")) {
            const assertCurrent = await input.appGuard?.revalidate();
            assertCurrent?.();
            sent++;
            if (!dropped) {
              input.appGuard?.accepted();
            }
          }
          return record.request;
        },
        outcome: async (id) => {
          await Promise.resolve();
          if ((id === approval.requestId) !== (consent === "approve")) {
            throw new RequestEndedError("rejected", undefined, false);
          }
          return id === approval.requestId ? permit.tx : transfer.tx;
        },
        reject: () => {
          throw new Error("unexpected invalidation");
        },
      },
    });
    const { fund } = provider;
    const advance = async (event: Event) => {
      switch (event) {
        case "quote":
          await fund.quoteDeposit(w.group, gross);
          reviewed = true;
          return;
        case "reopen":
          provider.resetFunding();
          reviewed = false;
          return;
        case "mine":
          mined = approved;
          return;
        case "drop":
          dropped = true;
          return;
        case "credit": {
          const read = fund.depositCredit(w.group, burn.txId);
          await (burned
            ? expect(read).resolves.toEqual({ status: "credited", amount: 12_145_678n })
            : expect(read).rejects.toMatchObject({ category: "invalid-input" }));
          return;
        }
        case "approve":
        case "burn": {
          consent = event;
          w.hl.arb = { allowance: mined ? gross : 0n, burnLimit: 500_000_000n };
          const result = fund.deposit(w.group, { amount: gross, fee: "normal" });
          if (!reviewed || burned || (approved && !mined)) {
            await expect(result).rejects.toMatchObject({
              category: reviewed ? "unavailable" : "invalid-input",
            });
            return;
          }
          const step = await result;
          expect(step.kind).toBe(mined ? "deposit" : "approval-required");
          const action = step.kind === "deposit" ? step.deposit : step.approval;
          expect(action.txId).toBe(mined ? burn.txId : approval.txId);
          if ((event === "burn") !== mined) {
            await expect(action.outcome).rejects.toMatchObject({ category: "approval-rejected" });
            reviewed = false;
            return;
          }
          await expect(action.outcome).resolves.toEqual({ kind: dropped ? "unknown" : "ok" });
          dropped = false;
          approved = true;
          burned = mined;
          reviewed = !burned;
        }
      }
    };
    for (const event of trace) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- the order is the input under test.
      await advance(event);
    }
    expect(sent).toBe(Number(approved) + Number(burned));
  };
  state.linked = true;
  state.ledger = [state.proof.ledger];
  const traces = [...orders([])];
  expect(traces).toHaveLength(2801);
  for (let i = 0; i < 64; i++) {
    const longer: Event[] = [];
    for (const [bit, event] of (
      ["quote", "approve", "mine", "burn", "credit", "credit"] as const
    ).entries()) {
      if (Math.floor(i / 2 ** bit) % 2 === 1) {
        longer.push("reopen", "quote");
      } else {
        longer.push("drop");
      }
      longer.push(event);
    }
    traces.push(longer);
  }
  for (const trace of traces) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- traces share the isolated RPC and ledger.
    await run(trace);
  }
  state.linked = false;
  state.ledger = [];
};
