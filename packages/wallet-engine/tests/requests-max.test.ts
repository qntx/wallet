// oxlint-disable vitest/no-conditional-in-test -- sign-request union narrowing and mock dispatch are inherently conditional
import { describe, expect, it } from "vite-plus/test";

import { decodeEvm } from "@qntx/wallet-chains/evm";

import { AmountChangedError, RequestController } from "../src/requests/controller.ts";
import type { SparkController } from "../src/spark/controller.ts";
import type { TransactionController } from "../src/transactions/controller.ts";
import type {
  PrepareParams,
  PreparedRequest,
  SendParams,
  TrackedTransaction,
} from "../src/transactions/route.ts";
import { approval } from "./approval.ts";
import { bookDeps, simulateSolanaStub, tokensStub } from "./send-helpers.ts";

const SIGNER = "0x1111111111111111111111111111111111111111";
const ACCOUNT = {
  kind: "hd" as const,
  walletId: "w",
  groupIndex: 0,
  template: "evm.bip44" as const,
};
const SEPOLIA = "eip155:11155111";
const VERIFY = { kind: "password" as const, password: "pw" };

const FEE = 210n;
const intentFor = (amount: bigint) =>
  decodeEvm(
    {
      kind: "evm.transaction",
      network: SEPOLIA,
      account: ACCOUNT,
      tx: {
        type: "legacy",
        chainId: 11155111,
        nonce: 0,
        gas: "0x5208",
        to: "0x00000000000000000000000000000000deadbeef",
        value: `0x${amount.toString(16)}`,
        data: "0x",
        gasPrice: "0x1",
      },
    },
    SIGNER,
  );

const tracked = (id: string): TrackedTransaction => ({
  id,
  family: "evm",
  network: SEPOLIA,
  account: "w",
  hash: "0x1",
  state: "submitted",
  intent: undefined,
  nonce: 0,
  submittedAt: 0,
  error: undefined,
});

/**
 * A transactions stand-in resolving `amount: "max"` as `balance − 210` at each build; the balance
 * is mutable so a test moves it between prepare and approve. `events` records the order of releases
 * and builds.
 */
function rig() {
  let balance = 10_000n;
  const events: string[] = [];
  const signedAmounts: bigint[] = [];
  let failBuilds = false;
  const transactions = {
    getState: () => ({ txs: {} }),
    prepareSend: async (params: PrepareParams, requestId: string): Promise<PreparedRequest> => {
      events.push(`build:${requestId}`);
      if (failBuilds) {
        throw new Error("the chain is unreachable");
      }
      if (params.amount !== "max") {
        throw new Error("the rig only builds max sends");
      }
      const resolved = balance - FEE;
      return Promise.resolve({
        txId: `tx-${requestId}`,
        account: ACCOUNT,
        network: SEPOLIA,
        intent: intentFor(resolved),
        checks: [],
        staleReason: () => undefined,
        maxChanged: async () => Promise.resolve(balance - FEE !== resolved),
        submit: async (_verify: SendParams["verify"]) => {
          signedAmounts.push(resolved);
          return Promise.resolve(tracked(`tx-${requestId}`));
        },
        release: () => {
          events.push(`release:${requestId}`);
        },
      });
    },
  } as unknown as TransactionController;
  let counter = 0;
  const requests = new RequestController({
    phishing: { check: () => "clear" },
    blindSigning: () => false,
    simulateSolana: simulateSolanaStub,
    tokens: tokensStub,
    transactions,
    ...bookDeps(),
    spark: {} as unknown as SparkController,
    nostrSign: async () => Promise.reject(new Error("unused")),
    bitcoinPrepare: async () => Promise.reject(new Error("unused")),
    bitcoinSignPsbts: async () => Promise.reject(new Error("unused")),
    bitcoinSign: async () => Promise.reject(new Error("unused")),
    solanaSign: async () => Promise.reject(new Error("unused")),
    fetch: globalThis.fetch,
    random: (n) => {
      counter += 1;
      return new Uint8Array(n).fill(counter % 251);
    },
    now: () => 1000,
    setTimer: () => () => undefined,
    logger: { warn: () => undefined },
  });
  return {
    requests,
    events,
    signedAmounts,
    setBalance: (b: bigint) => {
      balance = b;
    },
    failBuilds: () => {
      failBuilds = true;
    },
  };
}

const PARAMS = {
  method: "send" as const,
  account: ACCOUNT,
  network: SEPOLIA,
  to: "0x00000000000000000000000000000000deadbeef",
  amount: "max" as const,
  fee: "normal" as const,
};

describe("max refresh at approval", () => {
  it("an unchanged maximum signs directly", async () => {
    const f = rig();
    await f.requests.init();
    const request = await f.requests.prepare(PARAMS);
    const tx = await f.requests.approve(request.id, "send", approval(request, VERIFY));
    expect(tx.state).toBe("submitted");
    expect(f.signedAmounts).toStrictEqual([10_000n - FEE]);
    expect(f.events.filter((e) => e.startsWith("build"))).toHaveLength(1);
  });

  it("a moved maximum rebuilds: AmountChangedError, new amount in the display, second approve signs it", async () => {
    const f = rig();
    await f.requests.init();
    const request = await f.requests.prepare(PARAMS);
    f.setBalance(20_000n);
    await expect(
      f.requests.approve(request.id, "send", approval(request, VERIFY)),
    ).rejects.toBeInstanceOf(AmountChangedError);
    expect(f.signedAmounts).toHaveLength(0);
    // The release of the old build precedes the rebuild — bitcoin reservations key on the id.
    const releaseAt = f.events.findIndex((e) => e.startsWith("release"));
    const builds = f.events.map((e, i) => ({ e, i })).filter(({ e }) => e.startsWith("build"));
    expect(builds).toHaveLength(2);
    expect(releaseAt).toBeGreaterThan(-1);
    expect(releaseAt).toBeLessThan(builds[1]?.i ?? 0);
    // The request is back to awaiting-approval, id and timestamps intact, new amount displayed.
    const pending = f.requests.getState().requests[request.id];
    expect(pending?.stage).toBe("awaiting-approval");
    expect(pending?.createdAt).toBe(request.createdAt);
    const display = pending?.display;
    if (display === undefined || !("outflows" in display)) {
      throw new Error("expected an evm display");
    }
    expect(display.outflows[0]?.amount.amount).toBe((20_000n - FEE).toString(10));
    // The second approval signs the rebuilt amount.
    const tx = await f.requests.approve(request.id, "send", approval(pending, VERIFY));
    expect(tx.state).toBe("submitted");
    expect(f.signedAmounts).toStrictEqual([20_000n - FEE]);
  });

  it("a failing rebuild ends the request failed", async () => {
    const f = rig();
    await f.requests.init();
    const request = await f.requests.prepare(PARAMS);
    f.setBalance(20_000n);
    f.failBuilds();
    await expect(f.requests.approve(request.id, "send", approval(request, VERIFY))).rejects.toThrow(
      "the chain is unreachable",
    );
    expect(f.requests.getState().requests[request.id]?.stage).toBe("failed");
    expect(f.signedAmounts).toHaveLength(0);
  });

  it("a dApp origin cannot ask for the maximum amount", async () => {
    const f = rig();
    await f.requests.init();
    await expect(
      f.requests.prepare({
        ...PARAMS,
        origin: { kind: "browser", origin: "https://app.example" },
      }),
    ).rejects.toThrow("a dApp request cannot ask for the maximum amount");
  });
});
