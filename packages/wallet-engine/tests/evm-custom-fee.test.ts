import { numberToHex, toFunctionSelector } from "viem";
import { describe, expect, it } from "vite-plus/test";

import type { Wallet } from "@qntx/wallet";
import type { chains } from "@qntx/wallet/chains";

import { UINT256_MAX } from "../src/fees.ts";
import { NetworkController } from "../src/networks/controller.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";
import { TransactionController } from "../src/transactions/controller.ts";
import { approval } from "./approval.ts";
import { fakeSignedEvm, idleNetworkDeps, requestsFor } from "./send-helpers.ts";

const GATEWAY = "https://gateway.test";
const HOST = "http://host.local";
const ADDR = "0x9858EfFD232B4033E47d90003D41EC34EcaEda94";
const BASE = "eip155:8453";
const ETHEREUM = "eip155:1";
const FRAXTAL = "eip155:252";
const VERIFY = { kind: "password" as const, password: "pw" };
const GET_L1_FEE = toFunctionSelector("getL1Fee(bytes)");
const GET_OPERATOR_FEE = toFunctionSelector("getOperatorFee(uint256)");

type Node = {
  l1: bigint | "fail";
  operator: bigint;
  ratio: bigint;
  /** The base fee `eth_feeHistory` answers — the next block's floor for the below-network check. */
  base: bigint;
  /** `eth_gasPrice`. */
  gasPrice: bigint;
  /** Methods that fail with a node error instead of answering. */
  failing: string[];
  calls: Array<{ to: string; data: string }>;
  methods: string[];
};
const newNode = (): Node => ({
  l1: 0n,
  operator: 0n,
  ratio: 1n,
  base: 1n,
  gasPrice: 7n,
  failing: [],
  calls: [],
  methods: [],
});

const answer = (node: Node, method: string, params: unknown[]): unknown => {
  if (node.failing.includes(method)) {
    throw new Error(`${method} unavailable`);
  }
  switch (method) {
    case "eth_getTransactionCount":
      return "0x0";
    case "eth_estimateGas":
      return "0x5208";
    case "eth_gasPrice":
      return numberToHex(node.gasPrice);
    case "eth_feeHistory":
      return {
        baseFeePerGas: [numberToHex(node.base), numberToHex(node.base)],
        reward: [
          ["0x1", "0x2", "0x3"],
          ["0x1", "0x2", "0x3"],
        ],
      };
    case "eth_sendRawTransaction":
      return `0x${"ab".repeat(32)}`;
    case "eth_call": {
      const { to, data } = params[0] as { to: string; data: string };
      node.calls.push({ to, data });
      if (node.l1 === "fail") {
        throw new Error("oracle unavailable");
      }
      if (data.startsWith(GET_L1_FEE)) {
        return numberToHex(node.l1, { size: 32 });
      }
      if (data.startsWith(GET_OPERATOR_FEE)) {
        return numberToHex(node.operator, { size: 32 });
      }
      throw new Error("unexpected call");
    }
    default:
      throw new Error(`unmocked ${method}`);
  }
};

const world = (options: { gateway?: boolean } = {}) => {
  const primary = newNode();
  const independent = newNode();
  const backing = { collections: new Map<string, Map<string, Uint8Array>>() };
  const logger = { warn: () => {} };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === `${GATEWAY}/v1/networks`) {
      return Promise.resolve(Response.json({ networks: [BASE, ETHEREUM, FRAXTAL] }));
    }
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
      method: string;
      params?: unknown[];
    };
    const node = options.gateway === true && !url.startsWith(GATEWAY) ? independent : primary;
    node.methods.push(body.method);
    const reply = ((): { result: unknown } | { error: { code: number; message: string } } => {
      try {
        return { result: answer(node, body.method, body.params ?? []) };
      } catch (error) {
        const message = error instanceof Error ? error.message : "failed";
        return { error: { code: message.startsWith("unmocked") ? -32601 : -1, message } };
      }
    })();
    return Promise.resolve(Response.json({ jsonrpc: "2.0", id: 1, ...reply }));
  };

  const signed: Array<Parameters<typeof fakeSignedEvm>[0]> = [];
  const apis = {
    account: async () => Promise.resolve({ template: "evm.bip44", network: BASE, address: ADDR }),
    sign: async ({ request }: { request: Parameters<typeof fakeSignedEvm>[0] }) => {
      signed.push(request);
      return Promise.resolve(fakeSignedEvm(request));
    },
  } as unknown as ReturnType<typeof chains>;

  const boot = async () => {
    const networks = new NetworkController({
      ...idleNetworkDeps,
      fetch: fetchImpl,
      rpc: {
        [BASE]: [HOST],
        [ETHEREUM]: [HOST],
        [FRAXTAL]: [HOST],
      },
      openStore: async () => Promise.resolve(createMemoryEngineStore()),
      logger,
      ...(options.gateway === true
        ? {
            gateway: {
              url: GATEWAY,
              clientIds: {
                evm: "a".repeat(32),
                solana: "a".repeat(32),
                bitcoin: "a".repeat(32),
                tron: "a".repeat(32),
                service: "a".repeat(32),
              },
            },
          }
        : {}),
    });
    if (options.gateway === true) {
      await networks.init();
    }
    const ctl = new TransactionController({
      wallet: {} as Wallet,
      networks,
      openStore: async () => Promise.resolve(createMemoryEngineStore(backing)),
      random: (n) => new Uint8Array(n).fill(7),
      setTimer: () => () => {},
      now: () => 1000,
      logger,
      pollMs: 1,
      chains: apis,
    });
    await ctl.init();
    return ctl;
  };
  return { primary, independent, signed, boot };
};

const params = (
  network: string,
  fee: "normal" | { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint } | { gasPrice: bigint },
  amount = 1n,
) => ({
  account: { kind: "hd" as const, walletId: "w", groupIndex: 0, template: "evm.bip44" as const },
  network,
  to: "0x00000000000000000000000000000000deadbeef",
  amount,
  fee,
});

const signedTx = (requests: ReadonlyArray<Parameters<typeof fakeSignedEvm>[0]>, n = 0) => {
  const sent = requests[n];
  if (sent?.kind !== "evm.transaction") {
    throw new Error("expected an evm transaction");
  }
  return sent.tx;
};

const eip1559Of = (requests: ReadonlyArray<Parameters<typeof fakeSignedEvm>[0]>, n = 0) => {
  const tx = signedTx(requests, n);
  if (tx.type !== "eip1559") {
    throw new Error("expected eip1559");
  }
  return tx;
};

const legacyOf = (requests: ReadonlyArray<Parameters<typeof fakeSignedEvm>[0]>, n = 0) => {
  const tx = signedTx(requests, n);
  if (tx.type !== "legacy") {
    throw new Error("expected legacy");
  }
  return tx;
};

describe("EVM custom fees", () => {
  it("signs a custom eip1559 fee exactly as given", async () => {
    const w = world();
    const ctl = await w.boot();
    const prepared = await ctl.prepareSend(
      params(ETHEREUM, { maxFeePerGas: 8n, maxPriorityFeePerGas: 2n }),
      "req-1",
    );
    expect(prepared.checks).not.toContain("fee-mismatch");
    expect(prepared.checks).not.toContain("fee-above-network");
    expect(prepared.checks).not.toContain("fee-below-network");
    await prepared.submit(VERIFY, () => undefined);
    const tx = eip1559Of(w.signed);
    expect(tx.maxFeePerGas).toBe("0x8");
    expect(tx.maxPriorityFeePerGas).toBe("0x2");
    expect(BigInt(tx.gas)).toBe(25_200n);
  });

  it("signs a custom legacy gasPrice exactly as given", async () => {
    const w = world();
    const ctl = await w.boot();
    const prepared = await ctl.prepareSend(params(FRAXTAL, { gasPrice: 8n }), "req-1");
    await prepared.submit(VERIFY, () => undefined);
    const tx = legacyOf(w.signed);
    expect(tx.gasPrice).toBe("0x8");
  });

  it("refuses a gasPrice object on an eip1559 network", async () => {
    const w = world();
    const ctl = await w.boot();
    await expect(ctl.prepareSend(params(ETHEREUM, { gasPrice: 8n }), "req-1")).rejects.toThrow(
      "takes a custom fee as { maxFeePerGas, maxPriorityFeePerGas }",
    );
  });

  it("refuses a cap pair on a legacy network", async () => {
    const w = world();
    const ctl = await w.boot();
    await expect(
      ctl.prepareSend(params(FRAXTAL, { maxFeePerGas: 8n, maxPriorityFeePerGas: 2n }), "req-1"),
    ).rejects.toThrow("takes a custom fee as { gasPrice }");
  });

  it.each([
    ["zero maxFeePerGas", { maxFeePerGas: 0n, maxPriorityFeePerGas: 0n }, "maxFeePerGas must be"],
    [
      "maxFeePerGas above uint256",
      { maxFeePerGas: 2n ** 256n, maxPriorityFeePerGas: 0n },
      "maxFeePerGas must be",
    ],
    [
      "priority above max",
      { maxFeePerGas: 5n, maxPriorityFeePerGas: 6n },
      "maxPriorityFeePerGas must be between 0 and maxFeePerGas",
    ],
  ])("refuses %s", async (_name, fee, message) => {
    const w = world();
    const ctl = await w.boot();
    await expect(ctl.prepareSend(params(ETHEREUM, fee), "req-1")).rejects.toThrow(message);
  });

  it("refuses a zero gasPrice on a legacy network", async () => {
    const w = world();
    const ctl = await w.boot();
    await expect(ctl.prepareSend(params(FRAXTAL, { gasPrice: 0n }), "req-1")).rejects.toThrow(
      "gasPrice must be 1..2^256-1 wei",
    );
  });

  it("refuses a custom fee whose gas times fee exceeds uint256", async () => {
    const w = world();
    const ctl = await w.boot();
    await expect(
      ctl.prepareSend(
        params(ETHEREUM, { maxFeePerGas: UINT256_MAX, maxPriorityFeePerGas: 0n }),
        "req-1",
      ),
    ).rejects.toThrow("gas times the fee exceeds 2^256-1");
  });

  it.each([
    ["priority equal to max", { maxFeePerGas: 5n, maxPriorityFeePerGas: 5n }],
    ["zero priority", { maxFeePerGas: 5n, maxPriorityFeePerGas: 0n }],
  ])("accepts %s", async (_name, fee) => {
    const w = world();
    const ctl = await w.boot();
    const prepared = await ctl.prepareSend(params(ETHEREUM, fee), "req-1");
    await prepared.submit(VERIFY, () => undefined);
    const tx = eip1559Of(w.signed);
    expect(BigInt(tx.maxFeePerGas)).toBe(fee.maxFeePerGas);
    expect(BigInt(tx.maxPriorityFeePerGas)).toBe(fee.maxPriorityFeePerGas);
  });

  it("flags fee-below-network when maxFeePerGas is under the next base fee", async () => {
    const w = world();
    w.primary.base = 10n;
    const ctl = await w.boot();
    const prepared = await ctl.prepareSend(
      params(ETHEREUM, { maxFeePerGas: 5n, maxPriorityFeePerGas: 1n }),
      "req-1",
    );
    expect(prepared.checks).toContain("fee-below-network");
  });

  it("raises no fee-below-network exactly at the next base fee", async () => {
    const w = world();
    w.primary.base = 10n;
    const ctl = await w.boot();
    const prepared = await ctl.prepareSend(
      params(ETHEREUM, { maxFeePerGas: 10n, maxPriorityFeePerGas: 1n }),
      "req-1",
    );
    expect(prepared.checks).not.toContain("fee-below-network");
  });

  it("the below-network floor is the higher of the two endpoints", async () => {
    const w = world({ gateway: true });
    w.primary.base = 5n;
    w.independent.base = 12n;
    const ctl = await w.boot();
    const prepared = await ctl.prepareSend(
      params(ETHEREUM, { maxFeePerGas: 10n, maxPriorityFeePerGas: 1n }),
      "req-1",
    );
    expect(prepared.checks).toContain("fee-below-network");

    const w2 = world({ gateway: true });
    w2.primary.base = 5n;
    w2.independent.base = 12n;
    const ctl2 = await w2.boot();
    const exact = await ctl2.prepareSend(
      params(ETHEREUM, { maxFeePerGas: 12n, maxPriorityFeePerGas: 1n }),
      "req-2",
    );
    expect(exact.checks).not.toContain("fee-below-network");
  });

  it("flags fee-below-network for a legacy gasPrice under eth_gasPrice", async () => {
    const w = world();
    w.primary.gasPrice = 10n;
    const ctl = await w.boot();
    const prepared = await ctl.prepareSend(params(FRAXTAL, { gasPrice: 8n }), "req-1");
    expect(prepared.checks).toContain("fee-below-network");

    const w2 = world();
    w2.primary.gasPrice = 10n;
    const ctl2 = await w2.boot();
    const exact = await ctl2.prepareSend(params(FRAXTAL, { gasPrice: 10n }), "req-1");
    expect(exact.checks).not.toContain("fee-below-network");
  });

  it("the legacy below-network floor is the lower of the two endpoints", async () => {
    const w = world({ gateway: true });
    w.primary.gasPrice = 12n;
    w.independent.gasPrice = 10n;
    const ctl = await w.boot();
    const prepared = await ctl.prepareSend(params(FRAXTAL, { gasPrice: 11n }), "req-1");
    expect(prepared.checks).not.toContain("fee-below-network");
  });

  it("flags fee-above-network past twice the primary fast quote without an independent endpoint", async () => {
    // fast = 2 × base(1) + priority(3) = 5; twice is 10.
    const w = world();
    const ctl = await w.boot();
    const prepared = await ctl.prepareSend(
      params(ETHEREUM, { maxFeePerGas: 11n, maxPriorityFeePerGas: 1n }),
      "req-1",
    );
    expect(prepared.checks).toContain("fee-above-network");
  });

  it("raises no fee-above-network exactly at twice the fast quote", async () => {
    const w = world();
    const ctl = await w.boot();
    const prepared = await ctl.prepareSend(
      params(ETHEREUM, { maxFeePerGas: 10n, maxPriorityFeePerGas: 1n }),
      "req-1",
    );
    expect(prepared.checks).not.toContain("fee-above-network");
  });

  it("compares the custom fee against the independent fast quote when configured", async () => {
    // The independent endpoint's fast is 2 × 6 + 3 = 15, twice is 30: 11 is not above it.
    const w = world({ gateway: true });
    w.independent.base = 6n;
    const ctl = await w.boot();
    const prepared = await ctl.prepareSend(
      params(ETHEREUM, { maxFeePerGas: 11n, maxPriorityFeePerGas: 1n }),
      "req-1",
    );
    expect(prepared.checks).not.toContain("fee-above-network");
  });

  it("still flags fee-exceeds-amount for a custom fee", async () => {
    const w = world();
    const ctl = await w.boot();
    const prepared = await ctl.prepareSend(
      params(ETHEREUM, { maxFeePerGas: 10n, maxPriorityFeePerGas: 1n }, 100_000n),
      "req-1",
    );
    expect(prepared.checks).toContain("fee-exceeds-amount");
  });

  it("carries the L1 data fee of an OP Stack network with a custom fee", async () => {
    const w = world();
    w.primary.l1 = 1000n;
    const ctl = await w.boot();
    const prepared = await ctl.prepareSend(
      params(BASE, { maxFeePerGas: 8n, maxPriorityFeePerGas: 2n }),
      "req-1",
    );
    expect(prepared.intent.fee?.l1Data).toStrictEqual({ asset: "native", amount: "1424" });
  });

  it("a failed base-fee reference read degrades to reads-unverified", async () => {
    const w = world();
    w.primary.failing = ["eth_feeHistory"];
    const ctl = await w.boot();
    const prepared = await ctl.prepareSend(
      params(ETHEREUM, { maxFeePerGas: 8n, maxPriorityFeePerGas: 2n }),
      "req-1",
    );
    expect(prepared.checks).toContain("reads-unverified");
  });

  describe("speed-up and cancel", () => {
    const sendNormal = async (ctl: TransactionController, network = ETHEREUM) => {
      const prepared = await ctl.prepareSend(params(network, "normal"), "req-1");
      return prepared.submit(VERIFY, () => undefined);
    };

    it("signs a custom speed-up exactly at the replacement floor", async () => {
      const w = world();
      const ctl = await w.boot();
      const original = await sendNormal(ctl);
      // The normal quote is maxFee 4 / priority 2; the floor is bump: 5 / 3.
      const replacement = await ctl.prepareReplacement(
        {
          method: "speed-up",
          txId: original.id,
          fee: { maxFeePerGas: 5n, maxPriorityFeePerGas: 3n },
        },
        "req-2",
      );
      await replacement.submit(VERIFY, () => undefined);
      const tx = eip1559Of(w.signed, 1);
      expect(tx.maxFeePerGas).toBe("0x5");
      expect(tx.maxPriorityFeePerGas).toBe("0x3");
    });

    it("refuses a custom speed-up one wei under the floor, per field", async () => {
      const w = world();
      const ctl = await w.boot();
      const original = await sendNormal(ctl);
      await expect(
        ctl.prepareReplacement(
          {
            method: "speed-up",
            txId: original.id,
            fee: { maxFeePerGas: 4n, maxPriorityFeePerGas: 3n },
          },
          "req-2",
        ),
      ).rejects.toThrow("maxFeePerGas is below the replacement floor of 5");
      await expect(
        ctl.prepareReplacement(
          {
            method: "speed-up",
            txId: original.id,
            fee: { maxFeePerGas: 5n, maxPriorityFeePerGas: 2n },
          },
          "req-2",
        ),
      ).rejects.toThrow("maxPriorityFeePerGas is below the replacement floor of 3");
    });

    it("refuses a custom speed-up whose gas times fee exceeds uint256", async () => {
      const w = world();
      const ctl = await w.boot();
      const original = await sendNormal(ctl);
      await expect(
        ctl.prepareReplacement(
          {
            method: "speed-up",
            txId: original.id,
            fee: { maxFeePerGas: 2n ** 250n, maxPriorityFeePerGas: 3n },
          },
          "req-2",
        ),
      ).rejects.toThrow("exceeds 2^256-1");
    });

    it("refuses a gasPrice object replacing a 1559 transaction", async () => {
      const w = world();
      const ctl = await w.boot();
      const original = await sendNormal(ctl);
      await expect(
        ctl.prepareReplacement(
          { method: "speed-up", txId: original.id, fee: { gasPrice: 10n } },
          "req-2",
        ),
      ).rejects.toThrow("takes a custom fee as { maxFeePerGas, maxPriorityFeePerGas }");
    });

    it("a legacy original takes a custom gasPrice at the floor and refuses the pair", async () => {
      const w = world();
      const ctl = await w.boot();
      // eth_gasPrice is 7; the floor is bump(7) = 8.
      const original = await sendNormal(ctl, FRAXTAL);
      await expect(
        ctl.prepareReplacement(
          { method: "speed-up", txId: original.id, fee: { gasPrice: 7n } },
          "req-2",
        ),
      ).rejects.toThrow("gasPrice is below the replacement floor of 8");
      await expect(
        ctl.prepareReplacement(
          {
            method: "speed-up",
            txId: original.id,
            fee: { maxFeePerGas: 8n, maxPriorityFeePerGas: 1n },
          },
          "req-2",
        ),
      ).rejects.toThrow("takes a custom fee as { gasPrice }");
      const replacement = await ctl.prepareReplacement(
        { method: "cancel", txId: original.id, fee: { gasPrice: 8n } },
        "req-3",
      );
      await replacement.submit(VERIFY, () => undefined);
      const tx = legacyOf(w.signed, 1);
      expect(tx.gasPrice).toBe("0x8");
    });

    it("the request pipeline passes a custom replacement fee through", async () => {
      const w = world();
      const ctl = await w.boot();
      const original = await sendNormal(ctl);
      const requests = await requestsFor(ctl);
      const request = await requests.prepare({
        method: "speed-up",
        txId: original.id,
        fee: { maxFeePerGas: 5n, maxPriorityFeePerGas: 3n },
      });
      const bumped = await requests.approve(request.id, "speed-up", approval(request, VERIFY));
      expect(bumped.replaces).toBe(original.id);
      const tx = eip1559Of(w.signed, 1);
      expect(tx.maxFeePerGas).toBe("0x5");
      expect(tx.maxPriorityFeePerGas).toBe("0x3");
    });

    it("a custom replacement fee carries the above/below network checks", async () => {
      const w = world();
      const ctl = await w.boot();
      const original = await sendNormal(ctl);
      const over = await ctl.prepareReplacement(
        {
          method: "speed-up",
          txId: original.id,
          fee: { maxFeePerGas: 11n, maxPriorityFeePerGas: 3n },
        },
        "req-2",
      );
      expect(over.checks).toContain("fee-above-network");
      w.primary.base = 20n;
      const under = await ctl.prepareReplacement(
        {
          method: "speed-up",
          txId: original.id,
          fee: { maxFeePerGas: 11n, maxPriorityFeePerGas: 3n },
        },
        "req-3",
      );
      expect(under.checks).toContain("fee-below-network");
    });
  });
});
