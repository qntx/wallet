// oxlint-disable vitest/expect-expect -- asserts through expectPrepareRefusal
// oxlint-disable vitest/no-conditional-in-test -- sign-request union narrowing and mock dispatch are inherently conditional
import { numberToHex, toFunctionSelector } from "viem";
import { describe, expect, it } from "vite-plus/test";

import type { Wallet } from "@qntx/wallet";
import { decodeEvm } from "@qntx/wallet-chains/evm";
import type { chains } from "@qntx/wallet/chains";

import { chainPrompt } from "../../wallet-kernel/src/modules/chains/prompt.ts";
import { NetworkController } from "../src/networks/controller.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";
import { TransactionController } from "../src/transactions/controller.ts";
import { expectPrepareRefusal } from "./prepare-refusal.ts";
import {
  fakeSignedEvm,
  idleNetworkDeps,
  requestsWithBacking,
  simulateV1Result,
  snapshotBacking,
} from "./send-helpers.ts";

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
    case "eth_simulateV1":
      return simulateV1Result(params);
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
  return { primary, independent, backing, signed, boot };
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
    await expectPrepareRefusal(
      ctl.prepareSend(maxParams(ETHEREUM, { maxFeePerGas: 8n, maxPriorityFeePerGas: 2n }), "req-1"),
      "insufficient-funds",
    );
  });

  it("refuses when the balance exactly equals the fee — a zero amount is not a send", async () => {
    const w = world();
    // gas 25 200 × maxFeePerGas 8 = 201 600 — the balance covers the fee and nothing else.
    w.primary.balance = 201_600n;
    const ctl = await w.boot();
    await expectPrepareRefusal(
      ctl.prepareSend(maxParams(ETHEREUM, { maxFeePerGas: 8n, maxPriorityFeePerGas: 2n }), "req-1"),
      "insufficient-funds",
    );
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
    await expectPrepareRefusal(
      ctl.prepareSend(maxParams(ETHEREUM, "normal", TOKEN), "req-1"),
      "insufficient-token-balance",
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

  it("a native max speed-up lowers the value to what the original committed", async () => {
    const w = world();
    w.primary.balance = 1_000_000n;
    const ctl = await w.boot();
    const prepared = await ctl.prepareSend(
      maxParams(ETHEREUM, { maxFeePerGas: 8n, maxPriorityFeePerGas: 2n }),
      "req-1",
    );
    const original = await prepared.submit(VERIFY, () => undefined);

    const replacement = await ctl.prepareReplacement(
      {
        method: "speed-up",
        txId: original.id,
        fee: { maxFeePerGas: 16n, maxPriorityFeePerGas: 3n },
      },
      "req-2",
    );
    await replacement.submit(VERIFY, () => undefined);

    const tx = eip1559Of(w.signed, 1);
    expect(BigInt(tx.maxFeePerGas ?? "0x0")).toBe(16n);
    expect(BigInt(tx.value ?? "0x0")).toBe(1_000_000n - 25_200n * 16n);
  });

  it("a tiered speed-up signs committed minus gas times the new cap", async () => {
    const w = world();
    w.primary.balance = 1_000_000n;
    const ctl = await w.boot();
    const prepared = await ctl.prepareSend(
      maxParams(ETHEREUM, { maxFeePerGas: 8n, maxPriorityFeePerGas: 2n }),
      "req-1",
    );
    const original = await prepared.submit(VERIFY, () => undefined);

    const replacement = await ctl.prepareReplacement(
      { method: "speed-up", txId: original.id },
      "req-2",
    );
    await replacement.submit(VERIFY, () => undefined);

    const first = eip1559Of(w.signed, 0);
    const tx = eip1559Of(w.signed, 1);
    const gas = BigInt(first.gas ?? "0x0");
    const committed = BigInt(first.value ?? "0x0") + gas * 8n;
    expect(BigInt(tx.value ?? "0x0")).toBe(committed - gas * BigInt(tx.maxFeePerGas ?? "0x0"));
    expect(BigInt(tx.value ?? "0x0")).toBeLessThan(BigInt(first.value ?? "0x0"));
  });

  it("an op-stack max speed-up keeps value, gas and the L1 bound inside the commitment", async () => {
    const w = world();
    w.primary.balance = 1_000_000n;
    w.primary.l1 = 1000n;
    const ctl = await w.boot();
    const prepared = await ctl.prepareSend(
      maxParams(BASE, { maxFeePerGas: 8n, maxPriorityFeePerGas: 2n }),
      "req-1",
    );
    const original = await prepared.submit(VERIFY, () => undefined);
    const oldL1 = BigInt(original.intent?.fee?.l1Data?.amount ?? "0");
    expect(oldL1).toBeGreaterThan(0n);

    w.primary.l1 = 3000n;
    const replacement = await ctl.prepareReplacement(
      {
        method: "speed-up",
        txId: original.id,
        fee: { maxFeePerGas: 16n, maxPriorityFeePerGas: 3n },
      },
      "req-2",
    );
    await replacement.submit(VERIFY, () => undefined);

    const first = eip1559Of(w.signed, 0);
    const tx = eip1559Of(w.signed, 1);
    const gas = BigInt(first.gas ?? "0x0");
    const committed = BigInt(first.value ?? "0x0") + gas * 8n + oldL1;
    const newL1 = BigInt(replacement.intent.fee?.l1Data?.amount ?? "0");
    expect(newL1).toBeGreaterThan(oldL1);
    expect(BigInt(tx.value ?? "0x0") + gas * 16n + newL1).toBeLessThanOrEqual(committed);
  });

  it("a balance below the original commitment becomes the speed-up budget", async () => {
    const w = world();
    w.primary.balance = 1_000_000n;
    const ctl = await w.boot();
    const prepared = await ctl.prepareSend(
      maxParams(ETHEREUM, { maxFeePerGas: 8n, maxPriorityFeePerGas: 2n }),
      "req-1",
    );
    const original = await prepared.submit(VERIFY, () => undefined);

    w.primary.balance = 700_000n;
    const replacement = await ctl.prepareReplacement(
      {
        method: "speed-up",
        txId: original.id,
        fee: { maxFeePerGas: 16n, maxPriorityFeePerGas: 3n },
      },
      "req-2",
    );
    await replacement.submit(VERIFY, () => undefined);

    const tx = eip1559Of(w.signed, 1);
    expect(BigInt(tx.value ?? "0x0")).toBe(700_000n - 25_200n * 16n);
  });

  it("the speed-up budget is the lower endpoint balance", async () => {
    const w = world({ gateway: true });
    w.primary.balance = 1_000_000n;
    w.independent.balance = 1_000_000n;
    const ctl = await w.boot();
    const prepared = await ctl.prepareSend(
      maxParams(ETHEREUM, { maxFeePerGas: 8n, maxPriorityFeePerGas: 2n }),
      "req-1",
    );
    const original = await prepared.submit(VERIFY, () => undefined);

    w.primary.balance = 900_000n;
    w.independent.balance = 700_000n;
    const replacement = await ctl.prepareReplacement(
      {
        method: "speed-up",
        txId: original.id,
        fee: { maxFeePerGas: 16n, maxPriorityFeePerGas: 3n },
      },
      "req-2",
    );
    await replacement.submit(VERIFY, () => undefined);

    const tx = eip1559Of(w.signed, 1);
    expect(BigInt(tx.value ?? "0x0")).toBe(700_000n - 25_200n * 16n);
  });

  it("refuses a max speed-up whose fee consumes the commitment before any signing", async () => {
    const w = world();
    w.primary.balance = 1_000_000n;
    const ctl = await w.boot();
    const prepared = await ctl.prepareSend(
      maxParams(ETHEREUM, { maxFeePerGas: 8n, maxPriorityFeePerGas: 2n }),
      "req-1",
    );
    const original = await prepared.submit(VERIFY, () => undefined);
    const signedBefore = w.signed.length;

    await expect(
      ctl.prepareReplacement(
        {
          method: "speed-up",
          txId: original.id,
          fee: { maxFeePerGas: 100n, maxPriorityFeePerGas: 3n },
        },
        "req-2",
      ),
    ).rejects.toMatchObject({ code: "invalid-request" });
    expect(w.signed).toHaveLength(signedBefore);
  });

  it("a second speed-up of a max send lowers the value again", async () => {
    const w = world();
    w.primary.balance = 1_000_000n;
    const ctl = await w.boot();
    const prepared = await ctl.prepareSend(
      maxParams(ETHEREUM, { maxFeePerGas: 8n, maxPriorityFeePerGas: 2n }),
      "req-1",
    );
    const original = await prepared.submit(VERIFY, () => undefined);
    const firstReplace = await ctl.prepareReplacement(
      {
        method: "speed-up",
        txId: original.id,
        fee: { maxFeePerGas: 16n, maxPriorityFeePerGas: 3n },
      },
      "req-2",
    );
    const first = await firstReplace.submit(VERIFY, () => undefined);
    expect(first.evm?.max).toBe(true);

    const secondReplace = await ctl.prepareReplacement(
      {
        method: "speed-up",
        txId: first.id,
        fee: { maxFeePerGas: 32n, maxPriorityFeePerGas: 4n },
      },
      "req-3",
    );
    await secondReplace.submit(VERIFY, () => undefined);

    const tx = eip1559Of(w.signed, 2);
    expect(BigInt(tx.value ?? "0x0")).toBe(1_000_000n - 25_200n * 32n);
  });

  it("marks native max records, keeps replacements max, and drops a malformed max flag", async () => {
    const w = world();
    w.primary.balance = 1_000_000n;
    const ctl = await w.boot();
    const prepared = await ctl.prepareSend(
      maxParams(ETHEREUM, { maxFeePerGas: 8n, maxPriorityFeePerGas: 2n }),
      "req-1",
    );
    const original = await prepared.submit(VERIFY, () => undefined);
    expect(original.evm?.max).toBe(true);

    const rows = w.backing.collections.get("transactions");
    const raw = rows?.get(original.id);
    if (raw === undefined || rows === undefined) {
      throw new Error("missing persisted transaction");
    }
    const row = JSON.parse(new TextDecoder().decode(raw)) as { evm: { max: unknown } };
    row.evm.max = false;
    rows.set(original.id, new TextEncoder().encode(JSON.stringify(row)));

    const reloaded = await w.boot();
    expect(reloaded.getState().txs[original.id]?.evm).toBeUndefined();
  });

  it("a token max speed-up keeps the token amount and carries no max record", async () => {
    const w = world();
    w.primary.tokenBalance = 123_456n;
    const ctl = await w.boot();
    const prepared = await ctl.prepareSend(maxParams(ETHEREUM, "normal", TOKEN), "req-1");
    const original = await prepared.submit(VERIFY, () => undefined);
    expect(original.evm?.max).toBeUndefined();

    const replacement = await ctl.prepareReplacement(
      {
        method: "speed-up",
        txId: original.id,
        fee: { maxFeePerGas: 16n, maxPriorityFeePerGas: 3n },
      },
      "req-2",
    );
    const bumped = await replacement.submit(VERIFY, () => undefined);

    const first = eip1559Of(w.signed, 0);
    const tx = eip1559Of(w.signed, 1);
    expect(tx.data).toBe(first.data);
    expect(BigInt(tx.value ?? "0x0")).toBe(0n);
    expect(bumped.evm?.max).toBeUndefined();
  });

  it("cancelling a native max stays a zero-value self-transfer with no max record", async () => {
    const w = world();
    w.primary.balance = 1_000_000n;
    const ctl = await w.boot();
    const prepared = await ctl.prepareSend(
      maxParams(ETHEREUM, { maxFeePerGas: 8n, maxPriorityFeePerGas: 2n }),
      "req-1",
    );
    const original = await prepared.submit(VERIFY, () => undefined);

    const replacement = await ctl.prepareReplacement(
      { method: "cancel", txId: original.id },
      "req-2",
    );
    const cancelled = await replacement.submit(VERIFY, () => undefined);

    const tx = eip1559Of(w.signed, 1);
    expect(tx.to).toBe(ADDR);
    expect(BigInt(tx.value ?? "0x0")).toBe(0n);
    expect(tx.data).toBe("0x");
    expect(cancelled.evm?.max).toBeUndefined();
  });

  it("a max speed-up's maxChanged follows the balance against the fixed commitment", async () => {
    const w = world();
    w.primary.balance = 1_000_000n;
    const ctl = await w.boot();
    const prepared = await ctl.prepareSend(
      maxParams(ETHEREUM, { maxFeePerGas: 8n, maxPriorityFeePerGas: 2n }),
      "req-1",
    );
    const original = await prepared.submit(VERIFY, () => undefined);
    const replacement = await ctl.prepareReplacement(
      {
        method: "speed-up",
        txId: original.id,
        fee: { maxFeePerGas: 16n, maxPriorityFeePerGas: 3n },
      },
      "req-2",
    );
    await expect(replacement.maxChanged?.()).resolves.toBe(false);
    w.primary.balance = 999_999n;
    await expect(replacement.maxChanged?.()).resolves.toBe(true);
    replacement.release();
  });

  it("the kernel prompt shows the reduced speed-up amount", async () => {
    const w = world();
    w.primary.balance = 1_000_000n;
    const ctl = await w.boot();
    const prepared = await ctl.prepareSend(
      maxParams(ETHEREUM, { maxFeePerGas: 8n, maxPriorityFeePerGas: 2n }),
      "req-1",
    );
    const original = await prepared.submit(VERIFY, () => undefined);
    const replacement = await ctl.prepareReplacement(
      {
        method: "speed-up",
        txId: original.id,
        fee: { maxFeePerGas: 16n, maxPriorityFeePerGas: 3n },
      },
      "req-2",
    );
    await replacement.submit(VERIFY, () => undefined);

    const [, request] = w.signed;
    if (request === undefined) {
      throw new Error("missing replacement sign request");
    }
    const prompt = chainPrompt("en", decodeEvm(request, ADDR));
    expect(prompt.description).toContain("0.0000000000005968 ETH");
    expect(prompt.description).not.toContain("0.0000000000007984 ETH");
  });
});

describe("quoteMaxSend on EVM", () => {
  const quoteParams = (
    fee: "normal" | "fast" | { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint },
    token?: string,
  ) => ({
    account: { kind: "hd" as const, walletId: "w", groupIndex: 0, template: "evm.bip44" as const },
    network: ETHEREUM,
    to: "0x00000000000000000000000000000000deadbeef",
    fee,
    ...(token === undefined ? {} : { token }),
  });

  const outflowOf = (display: unknown): bigint => {
    if (typeof display !== "object" || display === null || !("outflows" in display)) {
      throw new Error("not a chain intent");
    }
    const { outflows } = display as {
      outflows: ReadonlyArray<{ amount: { amount: string } }>;
    };
    return BigInt(outflows[0]?.amount.amount ?? "0");
  };

  const feeOf = (display: unknown): unknown => {
    if (typeof display !== "object" || display === null || !("fee" in display)) {
      throw new Error("not a chain intent");
    }
    return display.fee;
  };

  it("quotes what a max prepare resolves, at two fee inputs", async () => {
    const w = world();
    w.primary.balance = 1_000_000n;
    const ctl = await w.boot();
    const { requests } = await requestsWithBacking(ctl);
    const normal = await requests.quoteMaxSend(quoteParams("normal"));
    const custom = await requests.quoteMaxSend(
      quoteParams({ maxFeePerGas: 8n, maxPriorityFeePerGas: 2n }),
    );
    expect(normal.amount).not.toBe(custom.amount);

    const request = await requests.prepare({
      method: "send",
      ...quoteParams("normal"),
      amount: "max",
    });
    expect(normal.amount).toBe(outflowOf(request.display));
    expect(normal.fee).toStrictEqual(feeOf(request.display));
    /* viem's asset-change probe cannot complete against this fake (deployless static calls),
       so the prepare's simulation is always unavailable here — the quote carries exactly the
       prepare's checks minus that one code. */
    expect(normal.checks).toStrictEqual(
      request.checks.filter((check) => check !== "simulation-unavailable"),
    );
    requests.reject(request.id);
  });

  it("a quote reserves and persists nothing", async () => {
    const w = world();
    w.primary.balance = 1_000_000n;
    const ctl = await w.boot();
    const { requests, backing } = await requestsWithBacking(ctl);
    const requestsStoreBefore = snapshotBacking(backing);
    const transactionsStoreBefore = snapshotBacking(w.backing);
    const stateBefore = ctl.getState();
    await requests.quoteMaxSend(quoteParams("normal"));
    await requests.quoteMaxSend(quoteParams("fast"));
    await requests.quoteMaxSend(quoteParams({ maxFeePerGas: 8n, maxPriorityFeePerGas: 2n }));
    expect(requests.getState().requests).toStrictEqual({});
    expect(snapshotBacking(backing)).toBe(requestsStoreBefore);
    expect(snapshotBacking(w.backing)).toBe(transactionsStoreBefore);
    expect(ctl.getState()).toBe(stateBefore);
    expect(w.signed).toHaveLength(0);
  });

  it("an erc20 max quotes the whole token balance", async () => {
    const w = world();
    w.primary.tokenBalance = 123_456n;
    const ctl = await w.boot();
    const { requests } = await requestsWithBacking(ctl);
    const quote = await requests.quoteMaxSend(quoteParams("normal", TOKEN));
    expect(quote.amount).toBe(123_456n);
  });

  it("refuses a zero and a below-fee balance exactly like prepare", async () => {
    const w = world();
    w.primary.balance = 100n;
    const ctl = await w.boot();
    const { requests } = await requestsWithBacking(ctl);
    const params = quoteParams({ maxFeePerGas: 8n, maxPriorityFeePerGas: 2n });
    await expectPrepareRefusal(requests.quoteMaxSend(params), "insufficient-funds");
    await expectPrepareRefusal(
      requests.prepare({ method: "send", ...params, amount: "max" }),
      "insufficient-funds",
    );
  });

  it("refuses a zero token balance exactly like prepare", async () => {
    const w = world();
    w.primary.tokenBalance = 0n;
    const ctl = await w.boot();
    const { requests } = await requestsWithBacking(ctl);
    const params = quoteParams("normal", TOKEN);
    await expectPrepareRefusal(requests.quoteMaxSend(params), "insufficient-token-balance");
    await expectPrepareRefusal(
      requests.prepare({ method: "send", ...params, amount: "max" }),
      "insufficient-token-balance",
    );
  });

  it("refuses while a transaction is in flight, exactly like prepare", async () => {
    const w = world();
    w.primary.pending = 1;
    const ctl = await w.boot();
    const { requests } = await requestsWithBacking(ctl);
    const params = quoteParams("normal");
    const message =
      "an earlier transaction from this account is still pending — send the maximum after it confirms";
    await expect(requests.quoteMaxSend(params)).rejects.toThrow(message);
    await expect(requests.prepare({ method: "send", ...params, amount: "max" })).rejects.toThrow(
      message,
    );
  });

  it("a moved balance or fee input changes the next quote", async () => {
    const w = world();
    w.primary.balance = 1_000_000n;
    const ctl = await w.boot();
    const { requests } = await requestsWithBacking(ctl);
    const first = await requests.quoteMaxSend(quoteParams("normal"));
    w.primary.balance = 900_000n;
    const second = await requests.quoteMaxSend(quoteParams("normal"));
    expect(second.amount).not.toBe(first.amount);
    const cheaper = await requests.quoteMaxSend(
      quoteParams({ maxFeePerGas: 1n, maxPriorityFeePerGas: 1n }),
    );
    expect(cheaper.amount).toBeGreaterThan(second.amount);
  });

  it("a locked vault refuses the quote like prepare", async () => {
    const w = world();
    w.primary.balance = 1_000_000n;
    const ctl = await w.boot();
    const { requests } = await requestsWithBacking(ctl);
    requests.lock();
    const params = quoteParams("normal");
    await expect(requests.quoteMaxSend(params)).rejects.toThrow(
      "requests require an unlocked vault",
    );
    await expect(requests.prepare({ method: "send", ...params, amount: "max" })).rejects.toThrow(
      "requests require an unlocked vault",
    );
  });
});
