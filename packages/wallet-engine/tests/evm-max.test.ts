// oxlint-disable vitest/no-conditional-in-test -- sign-request union narrowing and mock dispatch are inherently conditional
import { numberToHex, toFunctionSelector } from "viem";
import { describe, expect, it } from "vite-plus/test";

import type { Wallet } from "@qntx/wallet";
import type { chains } from "@qntx/wallet/chains";

import { NetworkController } from "../src/networks/controller.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";
import { TransactionController } from "../src/transactions/controller.ts";
import { fakeSignedEvm, idleNetworkDeps } from "./send-helpers.ts";

const GATEWAY = "https://gateway.test";
const HOST = "http://host.local";
const ADDR = "0x9858EfFD232B4033E47d90003D41EC34EcaEda94";
const BASE = "eip155:8453";
const ETHEREUM = "eip155:1";
const FRAXTAL = "eip155:252";
const VERIFY = { kind: "password" as const, password: "pw" };
const GET_L1_FEE = toFunctionSelector("getL1Fee(bytes)");
const BALANCE_OF = toFunctionSelector("balanceOf(address)");
const GET_OPERATOR_FEE = toFunctionSelector("getOperatorFee(uint256)");

type Node = {
  l1: bigint | "fail";
  operator: bigint;
  ratio: bigint;
  /** The base fee `eth_feeHistory` answers — the next block's floor for the below-network check. */
  base: bigint;
  /** `eth_gasPrice`. */
  gasPrice: bigint;
  /** `eth_getBalance` at latest. */
  balance: bigint;
  /** ERC-20 `balanceOf` answer for the test token. */
  tokenBalance: bigint;
  /** Mined count (latest) and pool count (pending) — equal unless a transaction is in flight. */
  confirmed: number;
  pending: number;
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
  balance: 1_000_000n,
  tokenBalance: 0n,
  confirmed: 0,
  pending: 0,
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
      return numberToHex(params[1] === "pending" ? node.pending : node.confirmed);
    case "eth_getBalance":
      return numberToHex(node.balance);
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
      if (data.startsWith(BALANCE_OF)) {
        return numberToHex(node.tokenBalance, { size: 32 });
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

const TOKEN = "0x00000000000000000000000000000000c0ffee01";

const maxParams = (
  network: string,
  fee: "normal" | { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint } | { gasPrice: bigint },
  token?: string,
) => ({
  account: { kind: "hd" as const, walletId: "w", groupIndex: 0, template: "evm.bip44" as const },
  network,
  to: "0x00000000000000000000000000000000deadbeef",
  amount: "max" as const,
  fee,
  ...(token === undefined ? {} : { token }),
});

describe("EVM max sends", () => {
  it("a native max with a tiered fee signs balance − gas × maxFeePerGas", async () => {
    const w = world();
    w.primary.balance = 1_000_000n;
    const ctl = await w.boot();
    const prepared = await ctl.prepareSend(maxParams(ETHEREUM, "normal"), "req-1");
    await prepared.submit(VERIFY, () => undefined);
    const tx = eip1559Of(w.signed);
    // normal tier: the quote's maxFeePerGas — read it off the signed transaction.
    const fee = 25_200n * BigInt(tx.maxFeePerGas ?? "0x0");
    expect(BigInt(tx.value ?? "0x0")).toBe(1_000_000n - fee);
    expect(fee).toBeGreaterThan(0n);
  });

  it("a native max with a custom fee signs balance − gas × the custom cap", async () => {
    const w = world();
    w.primary.balance = 1_000_000n;
    const ctl = await w.boot();
    const prepared = await ctl.prepareSend(
      maxParams(ETHEREUM, { maxFeePerGas: 8n, maxPriorityFeePerGas: 2n }),
      "req-1",
    );
    await prepared.submit(VERIFY, () => undefined);
    const tx = eip1559Of(w.signed);
    expect(BigInt(tx.value ?? "0x0")).toBe(1_000_000n - 25_200n * 8n);
  });

  it("a native max on a legacy network signs balance − gas × gasPrice", async () => {
    const w = world();
    w.primary.balance = 1_000_000n;
    const ctl = await w.boot();
    const prepared = await ctl.prepareSend(maxParams(FRAXTAL, { gasPrice: 8n }), "req-1");
    await prepared.submit(VERIFY, () => undefined);
    const tx = legacyOf(w.signed);
    expect(BigInt(tx.value ?? "0x0")).toBe(1_000_000n - 25_200n * 8n);
  });

  it("the balance is the lower of the two endpoints", async () => {
    const w = world({ gateway: true });
    w.primary.balance = 1_000_000n;
    w.independent.balance = 900_000n;
    const ctl = await w.boot();
    const prepared = await ctl.prepareSend(
      maxParams(ETHEREUM, { maxFeePerGas: 8n, maxPriorityFeePerGas: 2n }),
      "req-1",
    );
    await prepared.submit(VERIFY, () => undefined);
    const tx = eip1559Of(w.signed);
    expect(BigInt(tx.value ?? "0x0")).toBe(900_000n - 25_200n * 8n);
  });

  it("refuses when the balance does not cover the fee", async () => {
    const w = world();
    w.primary.balance = 100n;
    const ctl = await w.boot();
    await expect(
      ctl.prepareSend(maxParams(ETHEREUM, { maxFeePerGas: 8n, maxPriorityFeePerGas: 2n }), "req-1"),
    ).rejects.toThrow("the balance does not cover the fee — nothing left to send");
  });

  it("refuses when the balance exactly equals the fee — a zero amount is not a send", async () => {
    const w = world();
    // gas 25 200 × maxFeePerGas 8 = 201 600 — the balance covers the fee and nothing else.
    w.primary.balance = 201_600n;
    const ctl = await w.boot();
    await expect(
      ctl.prepareSend(maxParams(ETHEREUM, { maxFeePerGas: 8n, maxPriorityFeePerGas: 2n }), "req-1"),
    ).rejects.toThrow("the balance does not cover the fee — nothing left to send");
  });

  it("refuses while a transaction is in flight (pending count ahead of confirmed)", async () => {
    const w = world();
    w.primary.pending = 1;
    const ctl = await w.boot();
    await expect(ctl.prepareSend(maxParams(ETHEREUM, "normal"), "req-1")).rejects.toThrow(
      "an earlier transaction from this account is still pending — send the maximum after it confirms",
    );
  });

  it("an erc20 max transfers the whole token balance and no native value", async () => {
    const w = world();
    w.primary.tokenBalance = 123_456n;
    const ctl = await w.boot();
    const prepared = await ctl.prepareSend(maxParams(ETHEREUM, "normal", TOKEN), "req-1");
    await prepared.submit(VERIFY, () => undefined);
    const tx = eip1559Of(w.signed);
    expect(BigInt(tx.value ?? "0x0")).toBe(0n);
    // balanceOf is 32-byte big-endian at the tail of the transfer calldata.
    const data = tx.data ?? "0x";
    expect(BigInt(`0x${data.slice(-64)}`)).toBe(123_456n);
  });

  it("an erc20 max takes the lower endpoint balance", async () => {
    const w = world({ gateway: true });
    w.primary.tokenBalance = 123_456n;
    w.independent.tokenBalance = 100_000n;
    const ctl = await w.boot();
    const prepared = await ctl.prepareSend(maxParams(ETHEREUM, "normal", TOKEN), "req-1");
    await prepared.submit(VERIFY, () => undefined);
    const tx = eip1559Of(w.signed);
    const data = tx.data ?? "0x";
    expect(BigInt(`0x${data.slice(-64)}`)).toBe(100_000n);
  });

  it("an erc20 max with a zero balance is refused", async () => {
    const w = world();
    w.primary.tokenBalance = 0n;
    const ctl = await w.boot();
    await expect(ctl.prepareSend(maxParams(ETHEREUM, "normal", TOKEN), "req-1")).rejects.toThrow(
      "the token balance is zero — nothing to send",
    );
  });

  it("maxChanged is false while the balance holds and true once it moves", async () => {
    const w = world();
    w.primary.balance = 1_000_000n;
    const ctl = await w.boot();
    const prepared = await ctl.prepareSend(
      maxParams(ETHEREUM, { maxFeePerGas: 8n, maxPriorityFeePerGas: 2n }),
      "req-1",
    );
    if (prepared.maxChanged === undefined) {
      throw new Error("a max build must carry maxChanged");
    }
    await expect(prepared.maxChanged()).resolves.toBe(false);
    w.primary.balance = 900_000n;
    await expect(prepared.maxChanged()).resolves.toBe(true);
    prepared.release();
  });

  it("maxChanged is true once a transaction is in flight", async () => {
    const w = world();
    w.primary.balance = 1_000_000n;
    const ctl = await w.boot();
    const prepared = await ctl.prepareSend(
      maxParams(ETHEREUM, { maxFeePerGas: 8n, maxPriorityFeePerGas: 2n }),
      "req-1",
    );
    w.primary.pending = 1;
    await expect(prepared.maxChanged?.()).resolves.toBe(true);
    prepared.release();
  });

  it("a token maxChanged follows the token balance", async () => {
    const w = world();
    w.primary.tokenBalance = 500n;
    const ctl = await w.boot();
    const prepared = await ctl.prepareSend(maxParams(ETHEREUM, "normal", TOKEN), "req-1");
    await expect(prepared.maxChanged?.()).resolves.toBe(false);
    w.primary.tokenBalance = 400n;
    await expect(prepared.maxChanged?.()).resolves.toBe(true);
    prepared.release();
  });
});
