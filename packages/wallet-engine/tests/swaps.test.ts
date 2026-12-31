import { readFileSync } from "node:fs";

import * as fc from "fast-check";
import { decodeFunctionData, erc20Abi, getAddress, isHex } from "viem";
import { describe, expect, it, vi } from "vite-plus/test";

import type { Wallet } from "@qntx/wallet";
import type { SignRequest } from "@qntx/wallet-chains";
import { ChainError } from "@qntx/wallet-chains";
import {
  ACROSS_SPOKEPOOLS,
  ALLOWANCE_HOLDER,
  EVM_DELEGATOR,
  EVM_NATIVE_ASSET,
  PERMIT2_ADDRESS,
  decodeAcross,
  decodeBatchExecute,
} from "@qntx/wallet-chains/evm";
import type { chains } from "@qntx/wallet/chains";

import { EvmChainAdapter, l1FeeBound } from "../src/chains/evm.ts";
import {
  ApprovalExecution,
  EvmApprovalKind,
  SwapError,
  createWalletEngine,
  createMemoryPublicStore,
} from "../src/index.ts";
import type { AcrossBridgeQuote, WalletEngine } from "../src/index.ts";
import { NetworkController } from "../src/networks/controller.ts";
import { RequestController } from "../src/requests/controller.ts";
import type { SparkController } from "../src/spark/controller.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";
import type { ZeroExSwapQuote } from "../src/swaps/index.ts";
import { assertZeroExFee } from "../src/swaps/zerox.ts";
import { TransactionController } from "../src/transactions/controller.ts";
import { approval } from "./approval.ts";
import { freshNodeWallet, VERIFY as UNLOCK } from "./apps-helpers.ts";
import { bookDeps, idleNetworkDeps, simulateSolanaStub, tokensStub } from "./send-helpers.ts";

const AH_CODE = readFileSync(
  new URL("fixtures/allowance-holder.hex", import.meta.url).pathname,
  "utf8",
).trim();
const DEL_CODE = readFileSync(
  new URL("fixtures/eip7702-stateless-delegator-1.3.0.hex", import.meta.url).pathname,
  "utf8",
).trim();
const AH = ALLOWANCE_HOLDER;
const USDC = "0xa0B86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const BUY_TOKEN = "0x19993B3Cf15c1055063468EB932F5e335A7526ea";
const SETTLER = "0xaddC26a3854feaBFd20d6BF658254088D83a425A";
const RECIPIENT = "0xcfae4ade5ae06d1730520809c8c3db9f6c7fe7e1";
const N1 = "eip155:1";
const ADDR = RECIPIENT;
const HOST = "https://host.test/evm";
const GW = "https://gw.test";
const ACCOUNT = {
  kind: "hd" as const,
  walletId: "0a".repeat(8),
  groupIndex: 0,
  template: "evm.bip44" as const,
};
const VERIFY = { kind: "password" as const, password: "pw" };
const logger = { warn: () => undefined };

const word = (v: bigint | string): string =>
  `0x${(typeof v === "bigint" ? v.toString(16) : v).padStart(64, "0")}`;
const addr = (a: string): string => `0x${a.slice(2).padStart(64, "0")}`;

/* The real `exec` calldata from vectors/chains/evm-zerox.json's erc20-sell-usdc. */
const EXEC_DATA =
  "0x2213bc0b000000000000000000000000addc26a3854feabfd20d6bf658254088d83a425a000000000000000000000000a0b86991c6218b36c1d19d4a2e9eb0ce3606eb480000000000000000000000000000000000000000000000000000000000989680000000000000000000000000addc26a3854feabfd20d6bf658254088d83a425a00000000000000000000000000000000000000000000000000000000000000a000000000000000000000000000000000000000000000000000000000000009e41fff991f000000000000000000000000cfae4ade5ae06d1730520809c8c3db9f6c7fe7e100000000000000000000000019993b3cf15c1055063468eb932f5e335a7526ea0000000000000000000000000000000000000000000000000002abce25fe32d700000000000000000000000000000000000000000000000000000000000000a0d43fc4c186731a584d861dd71d49ab0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000600000000000000000000000000000000000000000000000000000000000000c000000000000000000000000000000000000000000000000000000000000001e0000000000000000000000000000000000000000000000000000000000000034000000000000000000000000000000000000000000000000000000000000005200000000000000000000000000000000000000000000000000000000000000660000000000000000000000000000000000000000000000000000000000000084000000000000000000000000000000000000000000000000000000000000000e4c1fb425e000000000000000000000000addc26a3854feabfd20d6bf658254088d83a425a000000000000000000000000a0b86991c6218b36c1d19d4a2e9eb0ce3606eb4800000000000000000000000000000000000000000000000000000000009896800000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006af08fb900000000000000000000000000000000000000000000000000000000000000c0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000012438c9c147000000000000000000000000a0b86991c6218b36c1d19d4a2e9eb0ce3606eb4800000000000000000000000000000000000000000000000000000000000009c4000000000000000000000000a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48000000000000000000000000000000000000000000000000000000000000002400000000000000000000000000000000000000000000000000000000000000a00000000000000000000000000000000000000000000000000000000000000044a9059cbb000000000000000000000000ad01c20d5886137e056775af56915de824c8fce50000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001a468f5ee25000000000000000000000000addc26a3854feabfd20d6bf658254088d83a425a000000000000000000000000a0b86991c6218b36c1d19d4a2e9eb0ce3606eb4800000000000000000000000000000000000000000000000000000000000f4240000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000ffffffffffffffc50000000000000000000000000000000000000000000000000000000000000120000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000490f424000000000000000000000000000000001000276a401c02aaa39b223fe8d0a0e5c4f27ead9083c756cc280000000000a23d11bf40eb3162de69924b6ca4960c0fa3e80c4000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000010438c9c147000000000000000000000000c02aaa39b223fe8d0a0e5c4f27ead9083c756cc200000000000000000000000000000000000000000000000000000000000f4240000000000000000000000000c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2000000000000000000000000000000000000000000000000000000000000000400000000000000000000000000000000000000000000000000000000000000a000000000000000000000000000000000000000000000000000000000000000242e1a7d4d0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001a468f5ee25000000000000000000000000addc26a3854feabfd20d6bf658254088d83a425a000000000000000000000000eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee00000000000000000000000000000000000000000000000000000000000f4240000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000ffffffffffffffc50000000000000000000000000000000000000000000000000000000000000120000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000490f424000000000000000000000000000000001000276a40119993b3cf15c1055063468eb932f5e335a7526ea00000000003c15e5e7206c661a1e881f5cd33a94eaf2328fa8cc00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000a45f80abae000000000000000000000000f5c4f3dc02c3fb9279495a8fef7b0741da95615700000000000000000000000019993b3cf15c1055063468eb932f5e335a7526ea0000000000000000000000000000000000000000000000000002d015ae67567b00000000000000000000000000000000000000000000000000000000000f424000000000000000000000000000000000000000000000000000000000000f42400000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000";

const NATIVE_EXEC =
  "0x2213bc0b000000000000000000000000addc26a3854feabfd20d6bf658254088d83a425a000000000000000000000000eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee00000000000000000000000000000000000000000000000000f8b0a10e470000000000000000000000000000addc26a3854feabfd20d6bf658254088d83a425a00000000000000000000000000000000000000000000000000000000000000a000000000000000000000000000000000000000000000000000000000000007c41fff991f000000000000000000000000b1673a692f7f99ddedd49c4a307b367544a3c4c2000000000000000000000000a0b86991c6218b36c1d19d4a2e9eb0ce3606eb4800000000000000000000000000000000000000000000000000000000094e2ad900000000000000000000000000000000000000000000000000000000000000a0c281a2c70d9a2c64b8b08dff63707100000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000006a438c9c147000000000000000000000000eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee00000000000000000000000000000000000000000000000000000000000f42400000000000000000000000006a000f20005980200259b80c510200304000106800000000000000000000000000000000000000000000000000000000000005a400000000000000000000000000000000000000000000000000000000000000a000000000000000000000000000000000000000000000000000000000000005c4e3ead59e000000000000000000000000006d0e0d006109f0020f3050000a713780b7b000000000000000000000000000eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee000000000000000000000000a0b86991c6218b36c1d19d4a2e9eb0ce3606eb4800000000000000000000000000000000000000000000000000f8b0a10e47000000000000000000000000000000000000000000000000000000000000094e2ad900000000000000000000000000000000000000000000000000000000095555dcb99ba4f1a1414e41904903b8b7455e7a000000000000000000000000019262d8000000000000000000000000000000000000000000000000000000000000000005a6f611dc0770101a4f273b0c16a8d61826daaf90000000000000000000000000000000000000000000000000000000000000000000000000000000000001600000000000000000000000000000000000000000000000000000000000000180000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000003e4000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000003e40000000000000000000000000000000000000000000003840000000000ff000000000000000000000000000000000000000000000000000000000000000001c0000001a0c02aaa39b223fe8d0a0e5c4f27ead9083c756cc20000002000040000ff00000900000000000000000000000000000000000000000000000000000000d0e30db0c02aaa39b223fe8d0a0e5c4f27ead9083c756cc20000006000240000ff00000300000000000000000000000000000000000000000000000000000000a9059cbb00000000000000000000000000000003f1ec2379e79f58e12ec6c4f51ee9214900000000000000000000000000000000000000000000000000f8b0a10e47000000000003f1ec2379e79f58e12ec6c4f51ee92149000000e000440000ff000003000000000000000000000000000000000000000000000000000000009908fc8b000000000000000000000000c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2000000000000000000000000a0b86991c6218b36c1d19d4a2e9eb0ce3606eb4800000000000000000000000000000000000000000000000000f8b0a10e47000000000000000000000000000000000000000000000000000000000000000000010000000000000000000000006a000f20005980200259b80c5102003040001068000000000000000000000000000000000000000000000000000000006af9c2a3c02aaa39b223fe8d0a0e5c4f27ead9083c756cc20000002000040000ff00000900000000000000000000000000000000000000000000000000000000d0e30db0e592427a0aece92de3edee1f18e0157c0586156400000140008400000000000300000000000000000000000000000000000000000000000000000000c04b8d59000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000a00000000000000000000000006a000f20005980200259b80c5102003040001068000000000000000000000000000000000000000000000000000000006af9c2a300000000000000000000000000000000000000000000000000f8b0a10e4700000000000000000000000000000000000000000000000000000000000000000001000000000000000000000000000000000000000000000000000000000000002bc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2000064a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000";

const nativeQuote = (): ZeroExSwapQuote => ({
  provider: "0x",
  approval: { kind: "native", network: N1 },
  networkFees: [{ network: N1, units: 0n }],
  network: N1,
  taker: "0xb1673a692f7f99DDEdd49c4a307B367544A3c4c2",
  sell: EVM_NATIVE_ASSET,
  buy: USDC,
  sellAmount: 70000000000000000n,
  buyAmount: 160000000n,
  minBuyAmount: 156117721n,
  allowanceTarget: undefined,
  transaction: { to: AH, data: NATIVE_EXEC, value: 70000000000000000n, gas: 210000n },
  fees: { integrator: undefined, zeroEx: undefined },
  blockNumber: 21000000n,
  fetchedAt: 0,
});

const allowanceTerms = { network: N1, token: USDC, spender: AH, required: 10000000n };
const quote = (overrides: Partial<ZeroExSwapQuote> = {}): ZeroExSwapQuote => ({
  provider: "0x",
  approval: { ...allowanceTerms, kind: "sufficient" },
  networkFees: [{ network: N1, units: 0n }],
  network: N1,
  taker: ADDR,
  sell: USDC,
  buy: BUY_TOKEN,
  sellAmount: 10000000n,
  buyAmount: 800000000000000n,
  minBuyAmount: 751851842450135n,
  allowanceTarget: AH,
  transaction: { to: AH, data: EXEC_DATA, value: 0n, gas: 210000n },
  fees: { integrator: undefined, zeroEx: undefined },
  blockNumber: 21000000n,
  fetchedAt: 0,
  ...overrides,
});

const PRE = 10n ** 27n;
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const transferLog = (token: string, from: string, to: string, amount: bigint) => ({
  address: token,
  topics: [TRANSFER, `0x${from.slice(2).padStart(64, "0")}`, `0x${to.slice(2).padStart(64, "0")}`],
  data: `0x${amount.toString(16).padStart(64, "0")}`,
  blockNumber: "0x1",
  transactionHash: `0x${"11".repeat(32)}`,
  transactionIndex: "0x0",
  blockHash: `0x${"22".repeat(32)}`,
  logIndex: "0x0",
  removed: false,
});

/**
 * `eth_simulateV1` for a swap: block 0 carries the call (its Transfer logs let viem discover the
 * tokens); the probe blocks answer `balanceOf`/`decimals`/`symbol` so the diffs come out as the
 * sell and buy legs. `sim` replaces the whole answer for the refusal cases.
 */
const simResult = (
  legs: {
    readonly sell: string;
    readonly sellAmount: bigint;
    readonly buy: string;
    readonly buyAmount: bigint;
    readonly taker?: string;
  },
  fail = false,
): ((params: unknown) => unknown) => {
  return (params: unknown) => {
    const blocks =
      (
        params as [{ blockStateCalls?: Array<{ calls?: Array<{ to?: string; data?: string }> }> }]
      )[0]?.blockStateCalls ?? [];
    return blocks.map((block, i) => {
      const calls = block.calls ?? [];
      return {
        number: `0x${(i + 1).toString(16)}`,
        hash: `0x${"00".repeat(32)}`,
        calls: calls.map((call) => {
          const data = call.data ?? "";
          /* The real call: succeed and emit the two Transfer legs. */
          if (data.includes("2213bc0b")) {
            return {
              status: fail ? "0x0" : "0x1",
              returnData: "0x",
              gasUsed: "0x0",
              logs: [
                transferLog(legs.sell, legs.taker ?? ADDR, SETTLER, legs.sellAmount),
                transferLog(legs.buy, SETTLER, legs.taker ?? ADDR, legs.buyAmount),
              ],
            };
          }
          /* balanceOf probes: post balances differ from pre by the leg amounts. */
          if (data.includes("70a08231") || data.includes("a9059cbb")) {
            const token = data.toLowerCase().includes(legs.sell.slice(2).toLowerCase())
              ? "sell"
              : "buy";
            const post = token === "sell" ? PRE - legs.sellAmount : PRE + legs.buyAmount;
            return {
              status: "0x1",
              returnData: `0x${post.toString(16).padStart(64, "0")}`,
              gasUsed: "0x0",
              logs: [],
            };
          }
          /* decimals → 18, symbol → 32-byte ABI string. */
          if (data.includes("313ce567")) {
            return {
              status: "0x1",
              returnData: `0x${(18).toString(16).padStart(64, "0")}`,
              gasUsed: "0x0",
              logs: [],
            };
          }
          if (data.includes("95d89b41")) {
            return {
              status: "0x1",
              returnData: `0x${"00".repeat(32)}${"00".repeat(31)}05${"544f4b454e".padEnd(64, "0")}`,
              gasUsed: "0x0",
              logs: [],
            };
          }
          return {
            status: "0x1",
            returnData: `0x${PRE.toString(16).padStart(64, "0")}`,
            gasUsed: "0x0",
            logs: [],
          };
        }),
      };
    });
  };
};

type RpcOptions = {
  address?: string;
  code?: Record<string, string>;
  allowance?: bigint;
  settler?: string;
  prev?: string;
  registryFail?: boolean;
  prevFail?: boolean;
  ahCode?: string;
  independentAhCode?: string;
  independentAllowance?: bigint | "fail" | undefined;
  rawAllowance?: string | undefined;
  estimateGas?: ((params: unknown) => string) | undefined;
  feeFail?: boolean | undefined;
  onRead?: () => void;
  failPrimary?: boolean;
  independentSettler?: string;
  independentRegistryFail?: boolean;
  sim?: unknown;
  net?: string;
  chainIdHex?: string;
  l1Fee?: bigint;
  zeroxFee?: { readonly bps: number; readonly recipient: string };
};
function rpcWorld(options: RpcOptions) {
  const net = options.net ?? N1;
  const calls: Array<{ url: string; method: string; params?: unknown }> = [];
  const code = { [EVM_DELEGATOR.address.toLowerCase()]: DEL_CODE };
  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    await Promise.resolve();
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === `${GW}/v1/networks`) {
      return Response.json({ networks: [net], private: [] });
    }
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
      method: string;
      params?: unknown[];
    };
    calls.push({ url, method: body.method, params: body.params });
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: 1, result });
    if (body.method === "eth_getCode") {
      const p = body.params?.[0] as string;
      if (p?.toLowerCase() === AH.toLowerCase()) {
        const independent = url === HOST;
        const ah =
          (independent ? (options.independentAhCode ?? options.ahCode) : options.ahCode) ?? AH_CODE;
        if (ah === "fail") {
          return Response.json({ jsonrpc: "2.0", id: 1, error: { code: 3, message: "x" } });
        }
        return reply(ah);
      }
      return reply(options.code?.[p.toLowerCase()] ?? code[p.toLowerCase()] ?? "0x");
    }
    if (body.method === "eth_call") {
      const call = body.params?.[0] as { to?: string; data?: string } | undefined;
      const data = call?.data ?? "";
      const selector = data.slice(0, 10);
      /* `readBalance` probes for the simulation's pre-balances. */
      if (data.includes("70a08231") || data.includes("f8b2cb4f") || data.includes("d4fac45d")) {
        return reply(word(PRE));
      }
      if (selector === "0xdd62ed3e") {
        options.onRead?.();
        if (url === HOST ? options.independentAllowance === "fail" : options.failPrimary) {
          return Response.json({
            jsonrpc: "2.0",
            id: 1,
            error: { code: 3, message: "unavailable" },
          });
        }
        if (options.rawAllowance !== undefined) {
          return reply(options.rawAllowance);
        }
        const comparison = url === HOST ? options.independentAllowance : undefined;
        return reply(word(comparison ?? options.allowance ?? 0n));
      }
      if (selector === "0x6352211e") {
        const independent = url === HOST;
        const fail = independent
          ? (options.independentRegistryFail ?? options.registryFail)
          : options.registryFail;
        if (fail === true) {
          return Response.json({ jsonrpc: "2.0", id: 1, error: { code: 3, message: "revert" } });
        }
        const settler = independent
          ? (options.independentSettler ?? options.settler)
          : options.settler;
        return reply(addr(settler ?? SETTLER));
      }
      if (
        options.l1Fee !== undefined &&
        call?.to?.toLowerCase() === "0x420000000000000000000000000000000000000f" &&
        selector === "0x49948e0e"
      ) {
        return reply(word(options.l1Fee));
      }
      if (selector === "0xe2603dc2") {
        if (options.prevFail === true) {
          return Response.json({ jsonrpc: "2.0", id: 1, error: { code: 3, message: "revert" } });
        }
        return reply(addr(options.prev ?? "0x0000000000000000000000000000000000000000"));
      }
      return reply(word(0n));
    }
    if (body.method === "eth_simulateV1") {
      const sim =
        options.sim ??
        simResult({
          sell: USDC,
          sellAmount: 10000000n,
          buy: BUY_TOKEN,
          buyAmount: 800000000000000n,
        });
      return reply(typeof sim === "function" ? sim(body.params) : sim);
    }
    if (body.method === "eth_estimateGas" && options.estimateGas !== undefined) {
      const result = options.estimateGas(body.params);
      if (result === "revert") {
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          error: { code: 3, message: "execution reverted" },
        });
      }
      return reply(result);
    }
    if ((body.method === "eth_feeHistory" || body.method === "eth_gasPrice") && options.feeFail) {
      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32000, message: "fees unavailable" },
      });
    }
    const base: Record<string, unknown> = {
      eth_chainId: options.chainIdHex ?? "0x1",
      eth_blockNumber: "0x1",
      eth_getTransactionCount: "0x0",
      eth_estimateGas: "0x5208",
      eth_feeHistory: { baseFeePerGas: ["0x64", "0x64"], reward: [["0x1", "0x2", "0x3"]] },
      eth_sendRawTransaction: `0x${"ab".repeat(32)}`,
      eth_getTransactionReceipt: {
        status: "0x1",
        blockNumber: "0x1",
        blockHash: `0x${"11".repeat(32)}`,
      },
      eth_getBlockByNumber: { number: "0x2" },
    };
    return body.method in base
      ? reply(base[body.method])
      : Response.json({
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32601, message: `method not found: ${body.method}` },
        });
  };
  return { calls, fetchImpl, net };
}

function world(options: RpcOptions) {
  const { calls, fetchImpl, net } = rpcWorld(options);
  const signedRequests: SignRequest[] = [];
  const networks = new NetworkController({
    ...idleNetworkDeps,
    fetch: fetchImpl,
    rpc: { [net]: [HOST] },
    openStore: async () => Promise.resolve(createMemoryEngineStore()),
    logger,
    gateway: {
      url: GW,
      clientIds: {
        evm: "a".repeat(32),
        solana: "a".repeat(32),
        bitcoin: "a".repeat(32),
        tron: "a".repeat(32),
        service: "a".repeat(32),
      },
    },
  });
  const apis = {
    account: async () =>
      Promise.resolve({
        template: "evm.bip44",
        network: net,
        address: options.address ?? ADDR,
      }),
    sign: async ({ request }: { request: SignRequest }) => {
      signedRequests.push(request);
      return Promise.resolve({ kind: "evm.transaction", signedTransaction: new Uint8Array(1) });
    },
  } as unknown as ReturnType<typeof chains>;
  const transactions = new TransactionController({
    wallet: {} as Wallet,
    networks,
    openStore: async () => Promise.resolve(createMemoryEngineStore()),
    random: (n) => new Uint8Array(n).fill(3),
    setTimer: () => () => undefined,
    now: () => 0,
    logger,
    pollMs: 1,
    chains: apis,
    ...(options.zeroxFee === undefined ? {} : { zeroxFee: options.zeroxFee }),
  });
  const requests = new RequestController({
    phishing: { check: () => "clear" },
    blindSigning: () => false,
    simulateSolana: simulateSolanaStub,
    tokens: tokensStub,
    transactions,
    ...bookDeps(),
    spark: {} as SparkController,
    nostrSign: async () => Promise.reject(new Error("unused")),
    bitcoinPrepare: async () => Promise.reject(new Error("unused")),
    bitcoinSignPsbts: async () => Promise.reject(new Error("unused")),
    bitcoinSign: async () => Promise.reject(new Error("unused")),
    solanaSign: async () => Promise.reject(new Error("unused")),
    fetch: fetchImpl,
    random: (n) => new Uint8Array(n).fill(4),
    now: () => 0,
    setTimer: () => () => undefined,
    logger,
  });
  const start = async () => {
    await networks.init();
    await transactions.init();
    await requests.init();
  };
  return { requests, transactions, calls, signedRequests, start };
}

const prepareSwap = async (w: ReturnType<typeof world>, q = quote()) =>
  w.requests.prepare({
    method: "evm-swap",
    account: ACCOUNT,
    network: N1,
    quote: q,
    fee: "normal",
  });
const prepareApprove = async (w: ReturnType<typeof world>, amount = 10000000n) =>
  w.requests.prepare({
    method: "evm-approve",
    account: ACCOUNT,
    network: N1,
    token: USDC,
    spender: AH,
    amount,
    fee: "normal",
  });

const signTx = (r: SignRequest | undefined) =>
  (
    r as unknown as {
      tx: { type?: string; to: string; data: string; authorization?: unknown };
    }
  ).tx;

describe("evm-swap", () => {
  it("a fresh quote with enough allowance is one exec through AllowanceHolder", async () => {
    const w = world({ allowance: 10000000n });
    await w.start();
    const request = await prepareSwap(w);
    await w.requests.approve(request.id, "evm-swap", approval(request, VERIFY));
    const tx = signTx(w.signedRequests[0]);
    expect(tx.to.toLowerCase()).toBe(AH.toLowerCase());
    expect(tx.data).toBe(EXEC_DATA);
  });

  it("refuses a stale quote, a foreign taker and a non-AllowanceHolder target", async () => {
    const w = world({ allowance: 10000000n });
    await w.start();
    await expect(prepareSwap(w, quote({ fetchedAt: -61_000 }))).rejects.toThrow("stale");
    await expect(prepareSwap(w, quote({ taker: USDC }))).rejects.toThrow("for this account");
    await expect(
      prepareSwap(w, quote({ transaction: { ...quote().transaction, to: USDC } })),
    ).rejects.toThrow("AllowanceHolder");
  });

  it("a native sell forwards exactly its amount to AllowanceHolder", async () => {
    const w = world({
      address: "0xb1673a692f7f99DDEdd49c4a307B367544A3c4c2",
      sim: simResult({
        sell: "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
        sellAmount: 70000000000000000n,
        buy: USDC,
        buyAmount: 160000000n,
        taker: "0xb1673a692f7f99DDEdd49c4a307B367544A3c4c2",
      }),
    });
    await w.start();
    const request = await prepareSwap(w, nativeQuote());
    await w.requests.approve(request.id, "evm-swap", approval(request, VERIFY));
    const tx = signTx(w.signedRequests[0]);
    expect(tx.to.toLowerCase()).toBe(AH.toLowerCase());
    expect(tx.data).toBe(NATIVE_EXEC);
  });

  it("refuses a sell/amount/recipient/value mismatch", async () => {
    const w = world({ allowance: 10000000n });
    await w.start();
    await expect(prepareSwap(w, quote({ sell: BUY_TOKEN }))).rejects.toThrow("sell token");
    await expect(prepareSwap(w, quote({ sellAmount: 1n }))).rejects.toThrow("sell amount");
    await expect(prepareSwap(w, quote({ buy: USDC }))).rejects.toThrow("buy token");
    await expect(prepareSwap(w, quote({ minBuyAmount: 1n }))).rejects.toThrow("minimum");
    await expect(
      prepareSwap(w, quote({ transaction: { ...quote().transaction, value: 1n } })),
    ).rejects.toThrow("0x swap");
  });

  it("refuses a Settler outside the registry and a paused one", async () => {
    const w = world({ allowance: 10000000n, settler: USDC });
    await w.start();
    await expect(prepareSwap(w)).rejects.toThrow("unrecognised Settler");
    const paused = world({ allowance: 10000000n, registryFail: true });
    await paused.start();
    await expect(prepareSwap(paused)).rejects.toThrow("paused");
  });

  it("accepts the current Settler when the registry has no previous entry", async () => {
    const w = world({ allowance: 10000000n, prevFail: true });
    await w.start();
    const request = await prepareSwap(w);
    await w.requests.approve(request.id, "evm-swap", approval(request, VERIFY));
    expect(w.signedRequests).toHaveLength(1);
  });

  it("refuses an AllowanceHolder code-hash mismatch on the independent endpoint", async () => {
    const w = world({ allowance: 10000000n, independentAhCode: "0x1234" });
    await w.start();
    await expect(prepareSwap(w)).rejects.toThrow("AllowanceHolder");
  });

  it("refuses a Settler missing on the independent endpoint's registry", async () => {
    const w = world({ allowance: 10000000n, independentSettler: USDC });
    await w.start();
    await expect(prepareSwap(w)).rejects.toThrow("unrecognised Settler");
  });

  it("refuses an unverified AllowanceHolder when the independent endpoint fails", async () => {
    const w = world({ allowance: 10000000n, independentAhCode: "fail" });
    await w.start();
    await expect(prepareSwap(w)).rejects.toMatchObject({ code: "unsupported" });
  });
});

const designator = (a: string) => `0xef0100${a.slice(2)}`;
const OURS = { [ADDR.toLowerCase()]: designator(EVM_DELEGATOR.address) };

const POOL = ACROSS_SPOKEPOOLS[1]!;
const BASE = "eip155:8453";
const INPUT = { kind: "imported", family: "evm", keyId: "quote" } as const;
const SWAP = {
  account: INPUT,
  network: N1,
  sell: USDC,
  buy: BUY_TOKEN,
  amount: 123n,
  slippageBps: 1000,
};
const BRIDGE = {
  account: INPUT,
  network: N1,
  destinationNetwork: BASE,
  inputToken: USDC,
  outputToken: BUY_TOKEN,
  amount: 123n,
  maxFeeBps: 100,
};
const data123 = EXEC_DATA.replaceAll(word(10000000n).slice(2), word(123n).slice(2));
const SWAP_BODY = {
  liquidity: true,
  provider: "0x",
  sellToken: USDC,
  buyToken: BUY_TOKEN,
  sellAmount: "123",
  buyAmount: String(quote().buyAmount),
  minBuyAmount: String(quote().minBuyAmount),
  allowanceTarget: AH,
  transaction: { to: AH, data: data123, value: "0", gas: null },
  fees: { integrator: null, zeroEx: null },
  blockNumber: "1",
};
const BRIDGE_BODY = {
  liquidity: true,
  provider: "across",
  inputToken: USDC,
  outputToken: BUY_TOKEN,
  inputAmount: "123",
  outputAmount: "122",
  destinationNetwork: BASE,
  quoteTimestamp: 0,
  fillDeadline: 7200,
  expectedFillTimeSec: 120,
  exclusiveRelayer: SETTLER,
  exclusivityParameter: 160,
  spokePool: POOL,
  limits: { minDeposit: "1", maxDeposit: "500" },
};

const publicWorld = async (
  hosts = [HOST],
  extra?: {
    net?: string;
    chainIdHex?: string;
    l1Fee?: bigint;
    openStore?: () => Promise<ReturnType<typeof createMemoryEngineStore>>;
  },
) => {
  const gatewayCalls: string[] = [];
  const state: RpcOptions & {
    now: number;
    swap: unknown;
    bridge: unknown;
    status: string;
    onGateway?: (path: string) => Promise<void>;
  } = {
    allowance: 0n,
    address: ADDR,
    now: 0,
    status: "unlocked",
    swap: SWAP_BODY,
    bridge: BRIDGE_BODY,
    sim: simResult({ ...quote(), sellAmount: 123n }),
    ...(extra?.net === undefined ? {} : { net: extra.net }),
    ...(extra?.chainIdHex === undefined ? {} : { chainIdHex: extra.chainIdHex }),
    ...(extra?.l1Fee === undefined ? {} : { l1Fee: extra.l1Fee }),
  };
  const w = rpcWorld(state);
  const listeners = new Set<() => void>();
  const setStatus = (status: string) => {
    state.status = status;
    for (const notify of listeners) {
      notify();
    }
  };
  const lock = () => {
    setStatus("locked");
  };
  const unlock = () => {
    setStatus("unlocked");
  };
  const wallet = {
    getSnapshot: () => ({
      vault: { status: state.status },
      wallets: [{ walletId: ACCOUNT.walletId, custody: "vault" }],
    }),
    subscribe: (notify: () => void) => {
      listeners.add(notify);
      return () => listeners.delete(notify);
    },
    keys: { list: async () => Promise.resolve([{ ...INPUT, address: state.address }]) },
  } as unknown as Wallet;
  let id = 0;
  const engine = createWalletEngine({
    wallet,
    verifyEvent: () => true,
    fetch: async (input, init) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      if (url.pathname === "/v1/quotes/swap") {
        gatewayCalls.push(url.pathname);
        await state.onGateway?.(url.pathname);
        return Response.json(state.swap);
      }
      if (url.pathname === "/v1/quotes/bridge") {
        gatewayCalls.push(url.pathname);
        await state.onGateway?.(url.pathname);
        return Response.json(state.bridge);
      }
      return w.fetchImpl(input, init);
    },
    random: (n) => new Uint8Array(n).fill(++id),
    now: () => state.now,
    logger,
    setTimer: () => () => undefined,
    showCallsStatus: () => undefined,
    publicStore: createMemoryPublicStore(),
    openStore: extra?.openStore ?? (async () => Promise.resolve(createMemoryEngineStore())),
    gateway: { url: GW },
    rpc: { [w.net]: hosts },
  });
  await new Promise<void>((resolve, reject) => {
    const off = engine.status.subscribe(({ status }) => {
      if (status !== "starting") {
        off();
        if (status === "started") {
          resolve();
        } else {
          reject(new Error("engine failed to start"));
        }
      }
    });
  });
  const switchAccount = () => {
    engine.accounts.addGroups(ACCOUNT.walletId, [1]);
    engine.accounts.select(ACCOUNT.walletId, 1);
    engine.accounts.select(ACCOUNT.walletId, 0);
  };
  return { engine, state, calls: w.calls, gatewayCalls, lock, unlock, switchAccount };
};

type Quote = AcrossBridgeQuote | ZeroExSwapQuote;
const prepareQuote = async (engine: WalletEngine, q: Quote) => {
  const common = { account: INPUT, network: N1, fee: "normal" } as const;
  return engine.requests.prepare(
    q.provider === "0x"
      ? { ...common, method: "evm-swap", quote: q }
      : { ...common, method: "evm-bridge", quote: q },
  );
};
const swap123 = async (engine: WalletEngine) => {
  const q = await engine.swaps.quote(SWAP);
  if (q?.provider !== "0x") {
    throw new Error("expected 0x liquidity");
  }
  return q;
};
const bridge123 = async (engine: WalletEngine) => {
  const q = await engine.bridges.quote(BRIDGE);
  if (!q) {
    throw new Error("expected Across liquidity");
  }
  return q;
};
const assertApprovalCall = (
  call: { to: string; data: string; value: bigint },
  spender: string,
  amount: bigint,
) => {
  expect(call.to).toBe(getAddress(USDC));
  expect(call.value).toBe(0n);
  if (!isHex(call.data)) {
    throw new Error("approval must be hex");
  }
  expect(decodeFunctionData({ abi: erc20Abi, data: call.data })).toStrictEqual({
    functionName: "approve",
    args: [getAddress(spender), amount],
  });
};
const allowanceTable = [
  [0n, EvmApprovalKind.Exact, [123n]],
  [1n, EvmApprovalKind.ResetThenExact, [0n, 123n]],
  [122n, EvmApprovalKind.ResetThenExact, [0n, 123n]],
  [123n, EvmApprovalKind.Sufficient, []],
  [124n, EvmApprovalKind.Sufficient, []],
] as const;
const invalid = { code: "invalid-request" };
const unavailable = { code: "unsupported" };

const checkPrepared = async (
  w: Awaited<ReturnType<typeof publicWorld>>,
  q: Quote,
  amounts: ReadonlyArray<bigint>,
) => {
  const { engine, calls } = w;
  const decision = q.approval;
  if (decision.kind === "native") {
    throw new Error("expected token");
  }
  const separate = "execution" in decision && decision.execution === ApprovalExecution.Separate;
  if (separate) {
    await expect(prepareQuote(engine, q)).rejects.toMatchObject(invalid);
  }
  const pending = separate
    ? await engine.requests.prepare({
        account: INPUT,
        network: N1,
        fee: "normal",
        method: "evm-approve",
        token: decision.token,
        spender: decision.spender,
        amount: amounts[0]!,
      })
    : await prepareQuote(engine, q);
  const params = calls.findLast((c) => c.method === "eth_estimateGas")?.params;
  expect(params).toHaveLength(1);
  const [tx] = params as [{ to: string; value: string; data: string }];
  const outer = { to: tx.to, data: tx.data, value: BigInt(tx.value) };
  if (separate) {
    assertApprovalCall(outer, decision.spender, amounts[0]!);
  } else {
    const batch = amounts.length === 0 ? [outer] : decodeBatchExecute(tx.data);
    expect(tx.to.toLowerCase()).toBe(
      (amounts.length === 0 ? decision.spender : ADDR).toLowerCase(),
    );
    expect(batch).toHaveLength(amounts.length + 1);
    for (const [i, amount] of amounts.entries()) {
      assertApprovalCall(batch![i]!, decision.spender, amount);
    }
    const last = batch!.at(-1)!;
    if (q.provider === "0x") {
      expect(last).toStrictEqual({ to: getAddress(AH), data: data123, value: 0n });
    } else {
      expect(decodeAcross(1, last)).toMatchObject({
        outflows: [{ to: POOL, amount: { asset: getAddress(USDC), amount: "123" } }],
        minimumReceived: [
          { to: getAddress(ADDR), amount: { asset: getAddress(BUY_TOKEN), amount: "122" } },
        ],
        bridge: { destinationNetwork: BASE, refundTo: getAddress(ADDR), fillDeadline: 7200 },
      });
    }
  }
  engine.requests.reject(pending.id);
};

const checkTable = async ([allowance, kind, amounts]: (typeof allowanceTable)[number]) => {
  await Promise.all(
    [{}, OURS, { [ADDR]: designator(USDC) }].map(async (code) => {
      const w = await publicWorld();
      const { engine, state, calls } = w;
      try {
        state.allowance = allowance;
        state.code = code;
        const swap = await swap123(engine);
        const bridge = await bridge123(engine);
        const execution = code === OURS ? ApprovalExecution.Combined : ApprovalExecution.Separate;
        const expected = {
          network: N1,
          token: USDC,
          required: 123n,
          kind,
          ...(amounts.length > 0 ? { execution } : {}),
        };
        expect(swap.approval).toStrictEqual({ ...expected, spender: AH });
        expect(bridge.approval).toStrictEqual({ ...expected, spender: POOL });
        expect(engine.requests.getState().requests).toStrictEqual({});
        await expect(engine.requests.signLog()).resolves.toStrictEqual([]);
        for (const spender of [AH, POOL]) {
          const data = `0xdd62ed3e${addr(ADDR).slice(2)}${addr(spender).slice(2)}`.toLowerCase();
          expect(
            calls.filter(
              (c) =>
                c.method === "eth_call" && JSON.stringify(c.params).toLowerCase().includes(data),
            ),
          ).toHaveLength(2);
        }
        expect(
          calls.some((c) =>
            ["eth_getTransactionCount", "eth_sendRawTransaction"].includes(c.method),
          ),
        ).toBe(false);
        await checkPrepared(w, swap, amounts);
        await checkPrepared(w, bridge, amounts);
      } finally {
        await engine.destroy();
      }
    }),
  );
};

const events = ["read", "delegate", "approve", "switch", "lock", "restart"] as const;
type Event = (typeof events)[number];
const traces = (prefix: Event[]): Event[][] =>
  prefix.length === 4
    ? [prefix]
    : [prefix, ...events.flatMap((event) => traces([...prefix, event]))];

/* A confirmed approval changes chain state, not the engine. A fresh engine sees the same chain. */
const runTrace = async (steps: ReadonlyArray<Event>) => {
  let w = await publicWorld();
  let delegated = false;
  let approved = false;
  const step = async (event: Event): Promise<void> => {
    switch (event) {
      case "restart":
        await w.engine.destroy();
        w = await publicWorld();
        break;
      case "delegate":
        delegated = !delegated;
        break;
      case "approve":
        approved = !approved;
        break;
      case "switch":
      case "lock":
      case "read": {
        const { engine, state } = w;
        state.allowance = approved ? 123n : 0n;
        state.code = delegated ? OURS : {};
        if (state.status === "locked") {
          await expect(engine.bridges.quote(BRIDGE)).rejects.toMatchObject(invalid);
        } else if (event === "read") {
          const expected = approved
            ? { kind: "sufficient" }
            : { kind: "exact", execution: delegated ? "combined" : "separate" };
          await expect(engine.bridges.quote(BRIDGE)).resolves.toMatchObject({ approval: expected });
        } else {
          state.onRead = event === "switch" ? w.switchAccount : w.lock;
          await expect(engine.bridges.quote(BRIDGE)).rejects.toMatchObject(invalid);
          delete state.onRead;
        }
        break;
      }
    }
    expect(w.engine.requests.getState().requests).toStrictEqual({});
  };
  try {
    for (const event of steps) {
      // oxlint-disable-next-line no-await-in-loop -- each event sees the preceding transition
      await step(event);
    }
  } finally {
    await w.engine.destroy();
  }
};

describe("read-only EVM quotes", () => {
  it("quotes only the required approvals for the verified spender", async () => {
    expect.hasAssertions();
    await Promise.all(allowanceTable.map(checkTable));
  });

  it.each(events.flatMap((first) => events.map((second) => [first, second] as const)))(
    "exhausts traces through four events starting with %s, %s",
    async (first, second) => {
      expect.hasAssertions();
      await Promise.all(traces([first, second]).map(runTrace));
    },
  );

  it("checks each single event from a fresh session", async () => {
    expect.hasAssertions();
    await Promise.all(events.map(async (event) => runTrace([event])));
  });

  it("recomputes approval on longer traces", async () => {
    expect.hasAssertions();
    await fc.assert(
      fc.property(fc.array(fc.constantFrom(...events), { minLength: 5, maxLength: 12 }), runTrace),
      { seed: 661, numRuns: 30 },
    );
  });

  it("distinguishes native inputs from a 0x sale of wrapped native", async () => {
    const { engine, state } = await publicWorld();
    try {
      const { taker, sellAmount, buyAmount, minBuyAmount } = nativeQuote();
      state.address = taker;
      state.swap = {
        ...SWAP_BODY,
        sellToken: `0x${"ee".repeat(20)}`,
        buyToken: USDC,
        sellAmount: String(sellAmount),
        buyAmount: String(buyAmount),
        minBuyAmount: String(minBuyAmount),
        allowanceTarget: null,
        transaction: { to: AH, data: NATIVE_EXEC, value: String(sellAmount), gas: null },
      };
      const native = { kind: EvmApprovalKind.Native, network: N1 };
      const sale = await engine.swaps.quote({
        ...SWAP,
        sell: EVM_NATIVE_ASSET,
        buy: USDC,
        amount: sellAmount,
      });
      expect(sale).toMatchObject({ provider: "0x", approval: native });
      const weth = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
      state.bridge = { ...BRIDGE_BODY, inputToken: weth };
      const deposit = await engine.bridges.quote({ ...BRIDGE, inputToken: weth });
      expect(deposit?.approval).toStrictEqual(native);
      state.address = ADDR;
      state.swap = {
        ...SWAP_BODY,
        sellToken: weth,
        allowanceTarget: null,
        transaction: {
          ...SWAP_BODY.transaction,
          data: data123.replace(USDC.slice(2).toLowerCase(), weth.slice(2).toLowerCase()),
        },
      };
      await expect(engine.swaps.quote({ ...SWAP, sell: weth })).resolves.toMatchObject({
        approval: { kind: "exact", token: weth, spender: AH },
      });
    } finally {
      await engine.destroy();
    }
  });

  it("rejects invalid amounts even when the gateway reports no liquidity", async () => {
    const { engine, state } = await publicWorld();
    try {
      state.swap = { liquidity: false };
      state.bridge = { liquidity: false };
      await expect(engine.swaps.quote(SWAP)).resolves.toBeUndefined();
      await expect(engine.bridges.quote(BRIDGE)).resolves.toBeUndefined();
      await Promise.all(
        [0n, -1n, 2n ** 256n].map(async (amount) => {
          await expect(engine.bridges.quote({ ...BRIDGE, amount })).rejects.toMatchObject(invalid);
          await expect(engine.swaps.quote({ ...SWAP, amount })).rejects.toMatchObject(invalid);
        }),
      );
      const max = 2n ** 256n - 1n;
      state.bridge = { ...BRIDGE_BODY, inputAmount: String(max), outputAmount: String(max) };
      await expect(engine.bridges.quote({ ...BRIDGE, amount: max })).rejects.toMatchObject(invalid);
    } finally {
      await engine.destroy();
    }
  });

  it("rejects wrong terms, unavailable code and disabled routes", async () => {
    const { engine, state } = await publicWorld();
    try {
      state.bridge = { ...BRIDGE_BODY, spokePool: AH };
      await expect(engine.bridges.quote(BRIDGE)).rejects.toMatchObject(invalid);
      state.bridge = { ...BRIDGE_BODY, destinationNetwork: N1 };
      await expect(
        engine.bridges.quote({ ...BRIDGE, destinationNetwork: N1 }),
      ).rejects.toMatchObject(invalid);
      state.swap = { ...SWAP_BODY, allowanceTarget: POOL };
      await expect(engine.swaps.quote(SWAP)).rejects.toMatchObject(invalid);
      state.swap = { ...SWAP_BODY, minBuyAmount: String(quote().minBuyAmount + 1n) };
      await expect(engine.swaps.quote(SWAP)).rejects.toMatchObject(invalid);
      state.swap = SWAP_BODY;
      state.independentAhCode = "0x1234";
      await expect(engine.swaps.quote(SWAP)).rejects.toMatchObject(invalid);
      state.independentAhCode = "fail";
      await expect(engine.swaps.quote(SWAP)).rejects.toMatchObject(unavailable);
      state.bridge = { liquidity: false };
      await engine.networks.setEnabled(BASE, false);
      await expect(engine.bridges.quote(BRIDGE)).rejects.toMatchObject(unavailable);
      state.swap = { liquidity: false };
      await engine.networks.setEnabled(N1, false);
      await expect(engine.swaps.quote(SWAP)).rejects.toMatchObject(unavailable);
    } finally {
      await engine.destroy();
    }
  });

  it("compares steps rather than raw allowances and rechecks the account and clock after reads", async () => {
    const w = await publicWorld();
    const { engine, state } = w;
    try {
      state.allowance = 1n;
      state.code = OURS;
      const bridge = await bridge123(engine);
      state.allowance = 122n;
      state.now = 60_000;
      await checkPrepared(w, bridge, [0n, 123n]);
      state.code = {};
      await expect(prepareQuote(engine, bridge)).rejects.toMatchObject(invalid);
      state.code = OURS;
      state.onRead = () => {
        state.now = 60_001;
      };
      await expect(prepareQuote(engine, bridge)).rejects.toMatchObject(invalid);
      state.onRead = () => {
        state.now += 60_001;
      };
      await expect(engine.swaps.quote(SWAP)).rejects.toMatchObject(invalid);
      state.onRead = () => {
        state.address = BUY_TOKEN;
      };
      await expect(engine.bridges.quote(BRIDGE)).rejects.toMatchObject(invalid);
    } finally {
      await engine.destroy();
    }
  });

  it.each(["lock", "switchAccount"] as const)(
    "voids a prepare overtaken by %s",
    async (transition) => {
      const w = await publicWorld();
      try {
        w.state.allowance = 123n;
        const swap = await swap123(w.engine);
        w.state.onRead = w[transition];
        await expect(prepareQuote(w.engine, swap)).rejects.toMatchObject(invalid);
        expect(w.engine.requests.getState().requests).toStrictEqual({});
        expect(w.calls.some((c) => c.method === "eth_getTransactionCount")).toBe(false);
      } finally {
        await w.engine.destroy();
      }
    },
  );

  it("will not quote against an uncorroborated gateway", async () => {
    const { engine } = await publicWorld([]);
    try {
      await expect(engine.swaps.quote(SWAP)).rejects.toMatchObject(unavailable);
      await expect(engine.bridges.quote(BRIDGE)).rejects.toMatchObject(unavailable);
    } finally {
      await engine.destroy();
    }
  });

  it("refuses divergent registry answers even when both recognise the Settler", async () => {
    const { engine, state } = await publicWorld();
    try {
      state.independentSettler = USDC;
      state.prev = SETTLER;
      await expect(engine.swaps.quote(SWAP)).rejects.toMatchObject(unavailable);
      state.settler = USDC;
      await expect(engine.swaps.quote(SWAP)).resolves.toMatchObject({ provider: "0x" });
      state.prevFail = true;
      await expect(engine.swaps.quote(SWAP)).rejects.toMatchObject(unavailable);
    } finally {
      await engine.destroy();
    }
  });

  it("rejects a wrong RPC network, divergent allowance and bad delegator code", async () => {
    const { engine, state } = await publicWorld();
    try {
      state.chainIdHex = "0x2";
      await expect(engine.bridges.quote(BRIDGE)).rejects.toMatchObject(unavailable);
      state.chainIdHex = "0x1";
      state.code = { ...OURS, [EVM_DELEGATOR.address.toLowerCase()]: "0x1234" };
      await expect(engine.bridges.quote(BRIDGE)).rejects.toMatchObject(invalid);
      delete state.code;
      state.onRead = () => {
        state.independentAllowance = 123n;
      };
      await expect(engine.swaps.quote(SWAP)).rejects.toMatchObject(unavailable);
    } finally {
      await engine.destroy();
    }
  });

  it("refuses forged approvals, changed steps and divergent RPCs before review", async () => {
    const { engine, state } = await publicWorld();
    try {
      state.allowance = 122n;
      state.code = OURS;
      const swap = await swap123(engine);
      const bridge = await bridge123(engine);
      await Promise.all(
        (
          [
            [swap, AH],
            [bridge, POOL],
          ] as const
        ).map(async ([q, spender]) => {
          await Promise.all(
            [
              { spender: ADDR },
              { token: BUY_TOKEN },
              { required: 1n },
              { network: BASE },
              { kind: EvmApprovalKind.Exact },
              { execution: ApprovalExecution.Separate },
            ].map(async (patch) => {
              const shown = {
                network: N1,
                spender,
                token: USDC,
                required: 123n,
                kind: EvmApprovalKind.ResetThenExact,
                execution: ApprovalExecution.Combined,
                ...patch,
              };
              await expect(prepareQuote(engine, { ...q, approval: shown })).rejects.toMatchObject(
                invalid,
              );
            }),
          );
          await expect(prepareQuote(engine, { ...q, fetchedAt: 1 })).rejects.toMatchObject(invalid);
        }),
      );
      state.allowance = 123n;
      await expect(prepareQuote(engine, swap)).rejects.toMatchObject(invalid);
      await expect(prepareQuote(engine, bridge)).rejects.toMatchObject(invalid);
      state.independentAllowance = 122n;
      await expect(prepareQuote(engine, swap)).rejects.toMatchObject(unavailable);
      await expect(engine.bridges.quote(BRIDGE)).rejects.toMatchObject(unavailable);
      state.independentAllowance = "fail";
      await expect(engine.swaps.quote(SWAP)).rejects.toMatchObject(unavailable);
      delete state.independentAllowance;
      state.failPrimary = true;
      await expect(engine.bridges.quote(BRIDGE)).rejects.toMatchObject(unavailable);
      expect(engine.requests.getState().requests).toStrictEqual({});
    } finally {
      await engine.destroy();
    }
  });

  const expectSwapError = async (
    promise: Promise<unknown>,
    reason: SwapError["reason"],
    code?: string,
  ): Promise<void> => {
    await expect(promise).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof SwapError &&
        error instanceof ChainError &&
        error.reason === reason &&
        (code === undefined || error.code === code),
    );
  };

  const gasSequence = (results: ReadonlyArray<string>) => {
    let index = 0;
    return () => results[index++] ?? "revert";
  };

  // @spec WE-SWAP-APPROVALS
  it("exposes_verified_evm_approval_steps", async () => {
    const w = await publicWorld();
    try {
      w.state.allowance = 0n;
      const eoaSwap = await swap123(w.engine);
      expect(eoaSwap.approval).toStrictEqual({
        network: N1,
        token: USDC,
        spender: AH,
        required: 123n,
        kind: EvmApprovalKind.Exact,
        execution: ApprovalExecution.Separate,
      });

      w.state.allowance = 10n;
      const resetSwap = await swap123(w.engine);
      expect(resetSwap.approval).toStrictEqual({
        network: N1,
        token: USDC,
        spender: AH,
        required: 123n,
        kind: EvmApprovalKind.ResetThenExact,
        execution: ApprovalExecution.Separate,
      });

      w.state.allowance = 123n;
      const sufficientSwap = await swap123(w.engine);
      expect(sufficientSwap.approval).toStrictEqual({
        network: N1,
        token: USDC,
        spender: AH,
        required: 123n,
        kind: EvmApprovalKind.Sufficient,
      });

      w.state.code = OURS;
      w.state.allowance = 0n;
      const combinedSwap = await swap123(w.engine);
      expect(combinedSwap.approval).toStrictEqual({
        network: N1,
        token: USDC,
        spender: AH,
        required: 123n,
        kind: EvmApprovalKind.Exact,
        execution: ApprovalExecution.Combined,
      });

      const bridge = await bridge123(w.engine);
      expect(bridge.approval).toStrictEqual({
        network: N1,
        token: USDC,
        spender: POOL,
        required: 123n,
        kind: EvmApprovalKind.Exact,
        execution: ApprovalExecution.Combined,
      });

      expect(w.calls.some((c) => c.method === "eth_getTransactionCount")).toBe(false);
      expect(w.engine.requests.getState().requests).toStrictEqual({});
      expect(w.engine.transactions.getState().txs).toStrictEqual({});

      w.state.swap = { ...SWAP_BODY, allowanceTarget: PERMIT2_ADDRESS };
      await expectSwapError(w.engine.swaps.quote(SWAP), "unverified-spender");

      w.state.swap = {
        ...SWAP_BODY,
        transaction: { ...SWAP_BODY.transaction, to: PERMIT2_ADDRESS },
      };
      await expectSwapError(w.engine.swaps.quote(SWAP), "unverified-spender");

      w.state.bridge = { ...BRIDGE_BODY, spokePool: PERMIT2_ADDRESS };
      await expectSwapError(w.engine.bridges.quote(BRIDGE), "unverified-spender");

      w.state.swap = SWAP_BODY;
      w.state.bridge = BRIDGE_BODY;
      for (const bad of ["0xzz", "0x1234"]) {
        w.state.rawAllowance = bad;
        // oxlint-disable-next-line eslint/no-await-in-loop -- mutates shared mock state per case
        await expectSwapError(w.engine.swaps.quote(SWAP), "approval-read-failed");
      }

      delete w.state.rawAllowance;
      w.state.independentAllowance = 123n;
      await expectSwapError(w.engine.swaps.quote(SWAP), "approval-read-failed");

      expect(w.calls.some((c) => c.method === "eth_getTransactionCount")).toBe(false);
      expect(w.engine.requests.getState().requests).toStrictEqual({});
      expect(w.engine.transactions.getState().txs).toStrictEqual({});
    } finally {
      await w.engine.destroy();
    }
  });

  // @spec WE-SWAP-EVM-PRICE
  it("prices_evm_swap_and_bridge_read_only", async () => {
    const w = await publicWorld();
    try {
      // eth_feeHistory: baseFee=0x64 (100), normal reward=0x2 => maxFeePerGas = 202
      // eth_estimateGas: 0x5208 (21000) => buffered x1.2 = 25200
      const legFee = 25200n * 202n;

      w.state.allowance = 0n;
      const eoaSwap = await swap123(w.engine);
      expect(eoaSwap.networkFees).toStrictEqual([
        { network: N1, units: legFee },
        { network: N1, units: legFee },
      ]);

      w.state.allowance = 10n;
      const resetSwap = await swap123(w.engine);
      expect(resetSwap.networkFees).toStrictEqual([
        { network: N1, units: legFee },
        { network: N1, units: legFee },
        { network: N1, units: legFee },
      ]);

      w.state.allowance = 123n;
      const sufficientSwap = await swap123(w.engine);
      expect(sufficientSwap.networkFees).toStrictEqual([{ network: N1, units: legFee }]);

      w.state.code = OURS;
      w.state.allowance = 0n;
      const combinedSwap = await swap123(w.engine);
      expect(combinedSwap.networkFees).toStrictEqual([{ network: N1, units: legFee }]);

      delete w.state.code;
      const separateBridge = await bridge123(w.engine);
      expect(separateBridge.networkFees).toStrictEqual([
        { network: N1, units: legFee },
        { network: N1, units: legFee },
      ]);
      expect(separateBridge.fees).toStrictEqual({ relay: { token: USDC, amount: 1n } });

      // Revert on main call after approve(required) succeeds: falls back to sequential eth_simulateV1
      w.state.estimateGas = gasSequence(["0x5208", "revert"]);
      w.state.sim = [
        {
          calls: [
            { status: "0x1", gasUsed: "0x5208" },
            { status: "0x1", gasUsed: "0x7530" },
          ],
        },
      ];
      const fallbackSwap = await swap123(w.engine);
      // 0x7530 = 30000 => buffered x1.2 = 36000
      expect(fallbackSwap.networkFees).toStrictEqual([
        { network: N1, units: legFee },
        { network: N1, units: 36000n * 202n },
      ]);

      // Revert on single-leg gas estimation throws SwapError(price-unavailable) and caches nothing
      w.state.allowance = 123n;
      w.state.estimateGas = () => "revert";
      await expectSwapError(w.engine.swaps.quote(SWAP), "price-unavailable", "unsupported");
      const countAfterRevert = w.calls.filter((c) => c.method === "eth_estimateGas").length;
      await expectSwapError(w.engine.swaps.quote(SWAP), "price-unavailable");
      expect(w.calls.filter((c) => c.method === "eth_estimateGas").length).toBeGreaterThan(
        countAfterRevert,
      );

      // Recovery works cleanly with no partial cache
      delete w.state.estimateGas;
      await expect(swap123(w.engine)).resolves.toMatchObject({
        networkFees: [{ network: N1, units: legFee }],
      });

      // Missing fee quotes throw SwapError(price-unavailable)
      w.state.feeFail = true;
      await expectSwapError(w.engine.bridges.quote(BRIDGE), "price-unavailable");

      expect(w.calls.some((c) => c.method === "eth_getTransactionCount")).toBe(false);
      expect(w.engine.requests.getState().requests).toStrictEqual({});
      expect(w.engine.transactions.getState().txs).toStrictEqual({});
    } finally {
      await w.engine.destroy();
    }
  });

  const waitForStatus = async (
    engine: WalletEngine,
    target: "stopped" | "starting" | "started",
  ): Promise<void> =>
    new Promise<void>((resolve) => {
      if (engine.status.getState().status === target) {
        resolve();
        return;
      }
      const off = engine.status.subscribe(({ status }) => {
        if (status === target) {
          off();
          resolve();
        }
      });
    });

  const makeGatedStore = () => {
    let gate: Promise<void> | undefined;
    let release: () => void = () => undefined;
    return {
      hold: () => {
        gate = new Promise<void>((resolve) => {
          release = resolve;
        });
      },
      release: () => {
        release();
        gate = undefined;
      },
      open: async () => {
        await gate;
        return createMemoryEngineStore();
      },
    };
  };

  it("refuses EVM quotes before contacting gateway when disabled, starting, locked or destroyed", async () => {
    const gated = makeGatedStore();
    const w = await publicWorld([HOST], { openStore: gated.open });
    try {
      w.state.swap = { liquidity: false };
      w.state.bridge = { liquidity: false };

      await w.engine.networks.setEnabled(N1, false);
      w.calls.length = 0;
      w.gatewayCalls.length = 0;
      await expect(w.engine.swaps.quote(SWAP)).rejects.toMatchObject({ code: "unsupported" });
      await expect(w.engine.bridges.quote(BRIDGE)).rejects.toMatchObject({ code: "unsupported" });
      expect(w.gatewayCalls).toStrictEqual([]);
      expect(w.calls).toStrictEqual([]);

      await w.engine.networks.setEnabled(N1, true);
      await w.engine.networks.setEnabled(BASE, false);
      w.calls.length = 0;
      w.gatewayCalls.length = 0;
      await expect(w.engine.bridges.quote(BRIDGE)).rejects.toMatchObject({ code: "unsupported" });
      expect(w.gatewayCalls).toStrictEqual([]);
      expect(w.calls).toStrictEqual([]);

      // Lock until stopped, then re-unlock while openStore is pending so status is "starting"
      await w.engine.networks.setEnabled(BASE, true);
      w.lock();
      await waitForStatus(w.engine, "stopped");
      w.calls.length = 0;
      w.gatewayCalls.length = 0;
      await expect(w.engine.swaps.quote(SWAP)).rejects.toMatchObject(invalid);
      await expect(w.engine.bridges.quote(BRIDGE)).rejects.toMatchObject(invalid);
      expect(w.gatewayCalls).toStrictEqual([]);
      expect(w.calls).toStrictEqual([]);

      gated.hold();
      w.unlock();
      await waitForStatus(w.engine, "starting");
      w.calls.length = 0;
      w.gatewayCalls.length = 0;
      await expect(w.engine.swaps.quote(SWAP)).rejects.toMatchObject(invalid);
      await expect(w.engine.bridges.quote(BRIDGE)).rejects.toMatchObject(invalid);
      expect(w.gatewayCalls).toStrictEqual([]);
      expect(w.calls).toStrictEqual([]);
      gated.release();
      await waitForStatus(w.engine, "started");

      // Destroyed engine while wallet stays unlocked
      await w.engine.destroy();
      w.calls.length = 0;
      w.gatewayCalls.length = 0;
      await expect(w.engine.swaps.quote(SWAP)).rejects.toMatchObject(invalid);
      await expect(w.engine.bridges.quote(BRIDGE)).rejects.toMatchObject(invalid);
      expect(w.gatewayCalls).toStrictEqual([]);
      expect(w.calls).toStrictEqual([]);
    } finally {
      await w.engine.destroy();
    }
  });

  it("fences no-liquidity EVM quote replies against switch, lock, disable and destroy", async () => {
    const cases: ReadonlyArray<{
      readonly quote: (engine: WalletEngine) => Promise<unknown>;
      readonly run: (w: Awaited<ReturnType<typeof publicWorld>>) => Promise<void> | void;
      readonly code: string;
    }> = [
      {
        quote: async (e) => e.swaps.quote(SWAP),
        run: (w) => w.switchAccount(),
        code: "invalid-request",
      },
      {
        quote: async (e) => e.swaps.quote(SWAP),
        run: (w) => w.lock(),
        code: "invalid-request",
      },
      {
        quote: async (e) => e.swaps.quote(SWAP),
        run: async (w) => w.engine.networks.setEnabled(N1, false),
        code: "unsupported",
      },
      {
        quote: async (e) => e.swaps.quote(SWAP),
        run: async (w) => w.engine.destroy(),
        code: "invalid-request",
      },
      {
        quote: async (e) => e.bridges.quote(BRIDGE),
        run: async (w) => w.engine.networks.setEnabled(BASE, false),
        code: "unsupported",
      },
      {
        quote: async (e) => e.bridges.quote(BRIDGE),
        run: (w) => w.switchAccount(),
        code: "invalid-request",
      },
    ];
    await Promise.all(
      cases.map(async (tc) => {
        const w = await publicWorld();
        try {
          w.state.swap = { liquidity: false };
          w.state.bridge = { liquidity: false };
          let release!: () => void;
          let entered!: () => void;
          const started = new Promise<void>((resolve) => {
            entered = resolve;
          });
          w.state.onGateway = async () => {
            entered();
            await new Promise<void>((resolve) => {
              release = resolve;
            });
          };
          const pending = tc.quote(w.engine);
          await started;
          await tc.run(w);
          release();
          await expect(pending).rejects.toMatchObject({ code: tc.code });
        } finally {
          await w.engine.destroy();
        }
      }),
    );
  });

  it("prices OP-Stack L2 quotes with mixed-case addresses through simulateLegGases", async () => {
    const mixedUsdc = "0xa0B86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
    const basePool = ACROSS_SPOKEPOOLS[8453]!;
    const l1Fee = 1000n;
    const delegatorSpy = vi
      .spyOn(EvmChainAdapter.prototype, "delegatorVerified")
      .mockResolvedValue(true);
    const w = await publicWorld([HOST], {
      net: BASE,
      chainIdHex: "0x2105",
      l1Fee,
    });
    try {
      w.state.address = ADDR.toLowerCase();
      w.state.allowance = 0n;
      w.state.bridge = {
        ...BRIDGE_BODY,
        inputToken: mixedUsdc,
        destinationNetwork: N1,
        spokePool: basePool,
      };
      w.state.estimateGas = gasSequence(["0x5208", "revert"]);
      w.state.sim = [
        {
          calls: [
            { status: "0x1", gasUsed: "0x5208" },
            { status: "0x1", gasUsed: "0x7530" },
          ],
        },
      ];
      const leg0Fee = 25200n * 202n + l1FeeBound(l1Fee, 3);
      const leg1Fee = 36000n * 202n + l1FeeBound(l1Fee, 3);
      const bridgeRes = await w.engine.bridges.quote({
        ...BRIDGE,
        network: BASE,
        destinationNetwork: N1,
        inputToken: mixedUsdc,
      });
      expect(bridgeRes?.networkFees).toStrictEqual([
        { network: BASE, units: leg0Fee },
        { network: BASE, units: leg1Fee },
      ]);
    } finally {
      delegatorSpy.mockRestore();
      await w.engine.destroy();
    }
  });
});

describe("evm-swap allowance routing", () => {
  it("insufficient allowance on a delegated account builds [approve, exec] batch", async () => {
    const w = world({ allowance: 0n, code: OURS });
    await w.start();
    const request = await prepareSwap(
      w,
      quote({ approval: { ...allowanceTerms, kind: "exact", execution: "combined" } }),
    );
    await w.requests.approve(request.id, "evm-swap", approval(request, VERIFY));
    const tx = signTx(w.signedRequests[0]);
    /* The batch is a self-call whose data is the encoded [approve(AllowanceHolder), exec]. */
    expect(tx.to.toLowerCase()).toBe(ADDR.toLowerCase());
    expect(tx.data.startsWith("0x")).toBe(true);
  });

  it("insufficient allowance with a nonzero current resets to zero first", async () => {
    const w = world({ allowance: 1n, code: OURS });
    await w.start();
    const request = await prepareSwap(
      w,
      quote({ approval: { ...allowanceTerms, kind: "reset-then-exact", execution: "combined" } }),
    );
    await w.requests.approve(request.id, "evm-swap", approval(request, VERIFY));
    expect(w.signedRequests).toHaveLength(1);
  });

  it("insufficient allowance on an undelegated account refuses", async () => {
    const w = world({ allowance: 0n });
    await w.start();
    await expect(
      prepareSwap(
        w,
        quote({ approval: { ...allowanceTerms, kind: "exact", execution: "separate" } }),
      ),
    ).rejects.toThrow("approve AllowanceHolder");
  });

  it("a reverted or unavailable simulation refuses", async () => {
    const reverted = world({
      allowance: 10000000n,
      sim: simResult(
        { sell: USDC, sellAmount: 10000000n, buy: BUY_TOKEN, buyAmount: 800000000000000n },
        true,
      ),
    });
    await reverted.start();
    await expect(prepareSwap(reverted)).rejects.toThrow("reverted");
    const unavailable = world({
      allowance: 10000000n,
      sim: () => {
        throw new Error("no sim");
      },
    });
    await unavailable.start();
    await expect(prepareSwap(unavailable)).rejects.toThrow("unavailable");
  });

  it("a simulation gaining below the minimum refuses", async () => {
    const w = world({
      allowance: 10000000n,
      sim: simResult({ sell: USDC, sellAmount: 10000000n, buy: BUY_TOKEN, buyAmount: 1n }),
    });
    await w.start();
    await expect(prepareSwap(w)).rejects.toThrow("minimum");
  });
});

describe("evm-approve", () => {
  it("approves the exact amount", async () => {
    const w = world({ allowance: 0n });
    await w.start();
    const request = await prepareApprove(w);
    await w.requests.approve(request.id, "evm-approve", approval(request, VERIFY));
    const tx = signTx(w.signedRequests[0]);
    expect(tx.to.toLowerCase()).toBe(USDC.toLowerCase());
    expect(tx.data.startsWith("0x095ea7b3")).toBe(true);
  });

  it("requires agreement for quoted spenders without changing unrelated approvals", async () => {
    const w = world({ allowance: 0n, independentAllowance: 1n });
    await w.start();
    await expect(prepareApprove(w)).rejects.toMatchObject(unavailable);
    await expect(prepareApprove(w, -1n)).rejects.toMatchObject(invalid);
    const unrelated = await w.requests.prepare({
      method: "evm-approve",
      account: ACCOUNT,
      network: N1,
      token: USDC,
      spender: BUY_TOKEN,
      amount: 1n,
      fee: "normal",
    });
    expect(unrelated.checks).toContain("reads-unverified");
  });

  it("refuses an unlimited approval, a nonzero overwrite and a no-op", async () => {
    const w = world({ allowance: 5n });
    await w.start();
    await expect(
      w.requests.prepare({
        method: "evm-approve",
        account: ACCOUNT,
        network: N1,
        token: USDC,
        spender: AH,
        amount: 2n ** 256n - 1n,
        fee: "normal",
      }),
    ).rejects.toThrow("unlimited");
    await expect(prepareApprove(w, 7n)).rejects.toThrow("zero");
    await expect(prepareApprove(w, 5n)).rejects.toThrow("already");
  });
});

describe("internal requests on a network without EIP-7702", () => {
  const AVAX = "eip155:43114";
  const AVAX_ID = "0xa86a";
  /* The exec operator word (hex chars 34..98) names chain 1's taker Settler — swap in Avalanche's. */
  const AVAX_SETTLER = "584a4e93f11331d318165b04099e53708b1fa915";
  const AVAX_SETTLER_ADDR = `0x${AVAX_SETTLER}`;
  const EXEC_AVAX = EXEC_DATA.replaceAll(SETTLER.slice(2).toLowerCase(), AVAX_SETTLER);
  const avaxQuote = (overrides: Partial<ZeroExSwapQuote> = {}): ZeroExSwapQuote =>
    quote({
      network: AVAX,
      approval: { ...allowanceTerms, kind: "sufficient", network: AVAX },
      transaction: { to: AH, data: EXEC_AVAX, value: 0n, gas: 210000n },
      ...overrides,
    });

  it("evm-approve succeeds on Avalanche", async () => {
    const w = world({ net: AVAX, chainIdHex: AVAX_ID });
    await w.start();
    const pending = await w.requests.prepare({
      method: "evm-approve",
      account: ACCOUNT,
      network: AVAX,
      token: USDC,
      spender: AH,
      amount: 5n,
      fee: "normal",
    });
    expect((pending.display as { summary?: string }).summary).toBe("approve");
  });

  it("evm-swap with enough allowance is a direct exec on Avalanche", async () => {
    const w = world({
      net: AVAX,
      chainIdHex: AVAX_ID,
      allowance: 10n ** 9n,
      settler: AVAX_SETTLER_ADDR,
    });
    await w.start();
    const pending = await w.requests.prepare({
      method: "evm-swap",
      account: ACCOUNT,
      network: AVAX,
      quote: avaxQuote(),
      fee: "normal",
    });
    expect((pending.display as { summary?: string }).summary).toBe("swap");
  });

  it("evm-swap with short allowance refuses with the approve-first message", async () => {
    const w = world({ net: AVAX, chainIdHex: AVAX_ID, allowance: 0n, settler: AVAX_SETTLER_ADDR });
    await w.start();
    await expect(
      w.requests.prepare({
        method: "evm-swap",
        account: ACCOUNT,
        network: AVAX,
        quote: avaxQuote({
          approval: { ...allowanceTerms, network: AVAX, kind: "exact", execution: "separate" },
        }),
        fee: "normal",
      }),
    ).rejects.toThrow(/approve AllowanceHolder/);
  });
});

/*
 * evm-swap integrator fee: prepare-time binding (zerox-quote-buy.json's real
 * calldata — a native sell with a 95 bps buy-side integrator payout).
 */

const BUY_FIXTURE = JSON.parse(
  readFileSync(new URL("fixtures/zerox-quote-buy.json", import.meta.url).pathname, "utf8"),
) as {
  sellAmount: string;
  buyAmount: string;
  minBuyAmount: string;
  blockNumber: string;
  transaction: { data: string; value: string };
  fees: { integrator: { token: string; amount: string } };
};
const BUY_VECTOR_TAKER = "0xbbf0ffaec66ba2716153cc8b7e82fe656ef0110c";
const BUY_VECTOR_TOKEN = "0xA1313eb9f3A445606D9583bcAc3ebeB56a858279";
const BUY_VECTOR_SETTLER = "0xD2666EF1f105e504034cf87af517a121C59f46f4";
const BUY_FEE_RECIPIENT = "0x5AaFc1f252d544f744d17a4E734afd6efC47edE4";
const BUY_FEE_CONFIG = { bps: 95, recipient: "0x5aafc1f252d544f744d17a4e734afd6efc47ede4" };

const feeQuote = (overrides: Partial<ZeroExSwapQuote> = {}): ZeroExSwapQuote => ({
  provider: "0x",
  network: N1,
  approval: { kind: "native", network: N1 },
  networkFees: [{ network: N1, units: 0n }],
  taker: BUY_VECTOR_TAKER,
  sell: EVM_NATIVE_ASSET,
  buy: BUY_VECTOR_TOKEN,
  sellAmount: BigInt(BUY_FIXTURE.sellAmount),
  buyAmount: BigInt(BUY_FIXTURE.buyAmount),
  minBuyAmount: BigInt(BUY_FIXTURE.minBuyAmount),
  allowanceTarget: undefined,
  transaction: {
    to: AH,
    data: BUY_FIXTURE.transaction.data,
    value: BigInt(BUY_FIXTURE.transaction.value),
    gas: undefined,
  },
  fees: {
    integrator: {
      token: BUY_VECTOR_TOKEN,
      amount: BigInt(BUY_FIXTURE.fees.integrator.amount),
      bps: 95,
      recipient: BUY_FEE_RECIPIENT,
    },
    zeroEx: { token: EVM_NATIVE_ASSET, amount: 571153730000000n },
  },
  blockNumber: BigInt(BUY_FIXTURE.blockNumber),
  fetchedAt: 0,
  ...overrides,
});

const feeWorld = (zeroxFee?: { readonly bps: number; readonly recipient: string }) =>
  world({
    address: BUY_VECTOR_TAKER,
    settler: BUY_VECTOR_SETTLER,
    ...(zeroxFee === undefined ? {} : { zeroxFee }),
    sim: simResult({
      sell: "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
      sellAmount: BigInt(BUY_FIXTURE.sellAmount),
      buy: BUY_VECTOR_TOKEN,
      buyAmount: BigInt(BUY_FIXTURE.buyAmount),
      taker: BUY_VECTOR_TAKER,
    }),
  });

describe("evm-swap integrator fee", () => {
  it("prepares a fee-bearing swap whose quote matches the configured fee", async () => {
    const w = feeWorld(BUY_FEE_CONFIG);
    await w.start();
    const request = await prepareSwap(w, feeQuote());
    await w.requests.approve(request.id, "evm-swap", approval(request, VERIFY));
    const tx = signTx(w.signedRequests[0]);
    expect(tx.to.toLowerCase()).toBe(AH.toLowerCase());
    expect(tx.data).toBe(BUY_FIXTURE.transaction.data);
  });

  it("refuses a quote whose integrator bps was tampered with", async () => {
    const w = feeWorld(BUY_FEE_CONFIG);
    await w.start();
    const base = feeQuote();
    const tampered = {
      ...base,
      fees: { ...base.fees, integrator: { ...base.fees.integrator!, bps: 50 } },
    };
    await expect(prepareSwap(w, tampered)).rejects.toThrow("does not match the quote");
  });

  it("refuses a quote whose integrator recipient was tampered with", async () => {
    const w = feeWorld(BUY_FEE_CONFIG);
    await w.start();
    const base = feeQuote();
    const tampered = {
      ...base,
      fees: { ...base.fees, integrator: { ...base.fees.integrator!, recipient: USDC } },
    };
    await expect(prepareSwap(w, tampered)).rejects.toThrow("does not match the quote");
  });

  it("refuses a quote whose integrator fee was removed", async () => {
    const w = feeWorld(BUY_FEE_CONFIG);
    await w.start();
    const base = feeQuote();
    const tampered = { ...base, fees: { ...base.fees, integrator: undefined } };
    await expect(prepareSwap(w, tampered)).rejects.toThrow("an integrator fee none was quoted");
  });

  it("refuses a fee-bearing swap when no fee is configured", async () => {
    const w = feeWorld(undefined);
    await w.start();
    await expect(prepareSwap(w, feeQuote())).rejects.toThrow("none is configured");
  });

  it("refuses a quote fee that is not the configured one", async () => {
    const w = feeWorld({ bps: 50, recipient: BUY_FEE_CONFIG.recipient });
    await w.start();
    await expect(prepareSwap(w, feeQuote())).rejects.toThrow("not the configured one");
  });

  it("prepares the 0x-fee-only collector fixture with no configuration", async () => {
    /* zerox-quote-collector.json — both legs ERC-20, the only payout is 0x's own fee. */
    const collector = JSON.parse(
      readFileSync(
        new URL("fixtures/zerox-quote-collector.json", import.meta.url).pathname,
        "utf8",
      ),
    ) as {
      sellToken: string;
      buyToken: string;
      sellAmount: string;
      buyAmount: string;
      minBuyAmount: string;
      blockNumber: string;
      transaction: { data: string; value: string };
      fees: { zeroEx: { token: string; amount: string } };
    };
    const taker = "0x0cd7e1660d63a6aebda782a2eb7f2875716ac3e8";
    const w = world({
      address: taker,
      allowance: BigInt(collector.sellAmount),
      settler: BUY_VECTOR_SETTLER,
      sim: simResult({
        sell: collector.sellToken,
        sellAmount: BigInt(collector.sellAmount),
        buy: collector.buyToken,
        buyAmount: BigInt(collector.buyAmount),
        taker,
      }),
    });
    await w.start();
    const q: ZeroExSwapQuote = {
      provider: "0x",
      network: N1,
      taker,
      approval: {
        ...allowanceTerms,
        kind: "sufficient",
        token: collector.sellToken,
        required: BigInt(collector.sellAmount),
      },
      networkFees: [{ network: N1, units: 0n }],
      sell: collector.sellToken,
      buy: collector.buyToken,
      sellAmount: BigInt(collector.sellAmount),
      buyAmount: BigInt(collector.buyAmount),
      minBuyAmount: BigInt(collector.minBuyAmount),
      allowanceTarget: AH,
      transaction: {
        to: AH,
        data: collector.transaction.data,
        value: 0n,
        gas: undefined,
      },
      fees: {
        integrator: undefined,
        zeroEx: { token: collector.buyToken, amount: BigInt(collector.fees.zeroEx.amount) },
      },
      blockNumber: BigInt(collector.blockNumber),
      fetchedAt: 0,
    };
    const request = await prepareSwap(w, q);
    await w.requests.approve(request.id, "evm-swap", approval(request, VERIFY));
    const tx = signTx(w.signedRequests[0]);
    expect(tx.data).toBe(collector.transaction.data);
  });
});

describe("EngineOptions.zeroxFee validation", () => {
  /* Validation runs first; the stubs only keep the constructor's async starts quiet. */
  const minimal = (zeroxFee: unknown) =>
    ({
      zeroxFee,
      logger: { warn: () => undefined },
    }) as never;

  it.each([
    [{ bps: 0, recipient: BUY_FEE_RECIPIENT }, /bps/],
    [{ bps: 1001, recipient: BUY_FEE_RECIPIENT }, /bps/],
    [{ bps: 1.5, recipient: BUY_FEE_RECIPIENT }, /bps/],
    [{ bps: 50, recipient: "not-an-address" }, /recipient/],
  ])("throws for %s", (fee, pattern) => {
    expect(() => createWalletEngine(minimal(fee))).toThrow(pattern);
  });

  it.each([[1], [1000]])("accepts the boundary bps %i", (bps) => {
    /* Validation passes — construction may fail later on the missing options, but never with a
       zeroxFee error. */
    let thrown: unknown;
    try {
      createWalletEngine(minimal({ bps, recipient: BUY_FEE_RECIPIENT }));
    } catch (error) {
      thrown = error;
    }
    expect(String(thrown)).not.toMatch(/zeroxFee/);
  });
});

describe("assertZeroExFee clause isolation", () => {
  const config = { bps: 95, recipient: BUY_FEE_RECIPIENT };
  const integrator = { token: BUY_VECTOR_TOKEN, amount: 1n, bps: 95, recipient: BUY_FEE_RECIPIENT };
  const base = { ...feeQuote(), fees: { integrator, zeroEx: undefined } };
  const decoded = [{ asset: BUY_VECTOR_TOKEN, ppm: 9500, recipient: BUY_FEE_RECIPIENT }] as const;

  it("refuses two decoded integrator payouts even when one matches", () => {
    expect(() =>
      assertZeroExFee(
        base,
        [...decoded, { asset: BUY_VECTOR_TOKEN, ppm: 9500, recipient: USDC }],
        config,
      ),
    ).toThrow(/more than one/);
  });

  it("ignores payouts to the pinned 0x collector", () => {
    expect(() =>
      assertZeroExFee(
        base,
        [
          ...decoded,
          {
            asset: BUY_VECTOR_TOKEN,
            ppm: 2500,
            recipient: "0xaD01C20d5886137e056775af56915de824c8fCe5",
          },
        ],
        config,
      ),
    ).not.toThrow();
  });

  it("refuses a decoded payout at a different ppm", () => {
    expect(() =>
      assertZeroExFee(
        base,
        [{ asset: BUY_VECTOR_TOKEN, ppm: 9499, recipient: BUY_FEE_RECIPIENT }],
        config,
      ),
    ).toThrow(/does not match the quote/);
  });

  it("refuses a decoded payout in a different token", () => {
    expect(() =>
      assertZeroExFee(base, [{ asset: USDC, ppm: 9500, recipient: BUY_FEE_RECIPIENT }], config),
    ).toThrow(/does not match the quote/);
  });

  it("refuses a quoted fee the calldata does not charge", () => {
    expect(() => assertZeroExFee(base, [], config)).toThrow(/drops the quoted integrator fee/);
  });

  it("refuses a decoded payout to a different recipient", () => {
    expect(() =>
      assertZeroExFee(base, [{ asset: BUY_VECTOR_TOKEN, ppm: 9500, recipient: USDC }], config),
    ).toThrow(/does not match the quote/);
  });

  it("refuses a quoted fee when nothing is configured", () => {
    expect(() => assertZeroExFee(base, decoded, undefined)).toThrow(/none is configured/);
  });

  it("refuses a fee token that is neither swapped token", () => {
    const foreign = {
      ...base,
      fees: { integrator: { ...integrator, token: USDC }, zeroEx: undefined },
    };
    expect(() =>
      assertZeroExFee(foreign, [{ asset: USDC, ppm: 9500, recipient: BUY_FEE_RECIPIENT }], config),
    ).toThrow(/neither swapped token/);
  });

  it("refuses a quote fee that is not the configured recipient", () => {
    expect(() => assertZeroExFee(base, decoded, { bps: 95, recipient: USDC })).toThrow(
      /not the configured one/,
    );
  });

  it("refuses an unquoted decoded fee", () => {
    expect(() =>
      assertZeroExFee(
        { ...base, fees: { integrator: undefined, zeroEx: undefined } },
        decoded,
        config,
      ),
    ).toThrow(/none was quoted/);
  });

  it("refuses a dropped configured fee", () => {
    expect(() =>
      assertZeroExFee({ ...base, fees: { integrator: undefined, zeroEx: undefined } }, [], config),
    ).toThrow(/drops the configured integrator fee/);
  });

  it("accepts the exact match", () => {
    expect(() => assertZeroExFee(base, decoded, config)).not.toThrow();
  });
});

const bridgeTrackFetch = (opts: {
  readonly getBridgeReply: () => Record<string, unknown>;
  readonly getStatusReply: () => Record<string, unknown>;
  readonly txHash: string;
  readonly getTaker: () => string;
}): typeof globalThis.fetch => {
  const { getBridgeReply, getStatusReply, txHash, getTaker } = opts;
  return async (input, init) => {
    await Promise.resolve();
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.origin === GW && url.pathname === "/v1/networks") {
      return Response.json({ networks: [N1, BASE], private: [] });
    }
    if (url.origin === GW && url.pathname === "/v1/quotes/bridge") {
      return Response.json(getBridgeReply());
    }
    if (url.origin === "https://app.across.to" && url.pathname === "/api/deposit/status") {
      return Response.json(getStatusReply());
    }
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
      method: string;
      params?: unknown[];
    };
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: 1, result });
    if (body.method === "eth_chainId") {
      return reply("0x1");
    }
    if (body.method === "eth_blockNumber") {
      return reply("0x1");
    }
    if (body.method === "eth_getTransactionCount") {
      return reply("0x0");
    }
    if (body.method === "eth_estimateGas") {
      return reply("0x5208");
    }
    if (body.method === "eth_feeHistory") {
      return reply({ baseFeePerGas: ["0x64", "0x64"], reward: [["0x1", "0x2", "0x3"]] });
    }
    if (body.method === "eth_call") {
      return reply(word(PRE));
    }
    if (body.method === "eth_simulateV1") {
      const blocks =
        (
          body.params as [
            { blockStateCalls?: Array<{ calls?: Array<{ to?: string; data?: string }> }> },
          ]
        )[0]?.blockStateCalls ?? [];
      return reply(
        blocks.map((block, i) => ({
          number: `0x${(i + 1).toString(16)}`,
          hash: `0x${"00".repeat(32)}`,
          calls: (block.calls ?? []).map((call) => {
            const data = call.data ?? "";
            if (data.startsWith("0xad5425c6")) {
              return {
                status: "0x1",
                returnData: "0x",
                gasUsed: "0x0",
                logs: [transferLog(USDC, getTaker(), POOL, 123n)],
              };
            }
            if (data.includes("70a08231") || data.includes("a9059cbb")) {
              const delta = call.to?.toLowerCase() === USDC.toLowerCase() ? 123n : 0n;
              return { status: "0x1", returnData: word(PRE - delta), gasUsed: "0x0", logs: [] };
            }
            if (data.includes("313ce567")) {
              return { status: "0x1", returnData: word(6n), gasUsed: "0x0", logs: [] };
            }
            if (data.includes("95d89b41")) {
              return {
                status: "0x1",
                returnData: `0x${"00".repeat(32)}${"00".repeat(31)}04${"55534443".padEnd(64, "0")}`,
                gasUsed: "0x0",
                logs: [],
              };
            }
            return { status: "0x1", returnData: word(PRE), gasUsed: "0x0", logs: [] };
          }),
        })),
      );
    }
    if (body.method === "eth_sendRawTransaction") {
      return reply(txHash);
    }
    return Response.json({ error: "unexpected url" }, { status: 404 });
  };
};

const waitStarted = async (engine: ReturnType<typeof createWalletEngine>): Promise<void> => {
  await new Promise<void>((resolve, reject) => {
    const off = engine.status.subscribe(({ status }) => {
      if (status !== "starting") {
        off();
        if (status === "started") {
          resolve();
        } else {
          reject(new Error("engine failed to start"));
        }
      }
    });
  });
};

// @spec WE-SWAP-ACROSS-TRACK
it("persists_across_delivery_estimate", async () => {
  const { wallet, walletId } = await freshNodeWallet();
  const account = {
    kind: "hd" as const,
    walletId,
    groupIndex: 0,
    template: "evm.bip44" as const,
  };
  const collections = new Map<string, Map<string, Uint8Array>>();
  const publicStore = createMemoryPublicStore();
  const TX_HASH = `0x${"ab".repeat(32)}`;
  const FILL_HASH = `0x${"cd".repeat(32)}`;
  const SUBMITTED_AT = 1_000_000;
  let now = SUBMITTED_AT;
  let bridgeReply: Record<string, unknown> = {
    ...BRIDGE_BODY,
    quoteTimestamp: 1000,
    fillDeadline: 8200,
    expectedFillTimeSec: 120,
  };
  let statusReply: Record<string, unknown> = { status: "pending" };
  let taker = "";
  const makeEngine = () =>
    createWalletEngine({
      wallet,
      verifyEvent: () => true,
      gateway: { url: GW },
      rpc: { [N1]: [HOST], [BASE]: ["https://base.test/evm"] },
      fetch: bridgeTrackFetch({
        getBridgeReply: () => bridgeReply,
        getStatusReply: () => statusReply,
        txHash: TX_HASH,
        getTaker: () => taker,
      }),
      publicStore,
      openStore: async () => Promise.resolve(createMemoryEngineStore({ collections })),
      random: (n) => new Uint8Array(n).fill(2),
      now: () => now,
      logger,
      setTimer: () => () => undefined,
      showCallsStatus: () => undefined,
    });

  const engine1 = makeEngine();
  let submittedHash = "";
  try {
    await waitStarted(engine1);
    const quoteParams = {
      account,
      network: N1,
      destinationNetwork: BASE,
      inputToken: USDC,
      outputToken: BUY_TOKEN,
      amount: 123n,
      maxFeeBps: 100,
    };
    const quoted = await engine1.bridges.quote(quoteParams);
    expect(quoted).toMatchObject({
      provider: "across",
      fillDeadline: 8200,
      expectedFillTimeSec: 120,
    });
    ({ taker } = quoted!);

    // Missing, zero, or negative delivery estimates and invalid fill deadlines reject.
    const { expectedFillTimeSec: _omitted, ...bridgeWithoutEta } = {
      ...BRIDGE_BODY,
      quoteTimestamp: 1000,
      fillDeadline: 8200,
    };
    const badReplies: ReadonlyArray<Record<string, unknown>> = [
      bridgeWithoutEta,
      { ...BRIDGE_BODY, quoteTimestamp: 1000, fillDeadline: 8200, expectedFillTimeSec: 0 },
      { ...BRIDGE_BODY, quoteTimestamp: 1000, fillDeadline: 8200, expectedFillTimeSec: -5 },
      { ...BRIDGE_BODY, quoteTimestamp: 1000, fillDeadline: 0, expectedFillTimeSec: 120 },
      { ...BRIDGE_BODY, quoteTimestamp: 1000, fillDeadline: -1, expectedFillTimeSec: 120 },
      { ...BRIDGE_BODY, quoteTimestamp: 1000, fillDeadline: 1000, expectedFillTimeSec: 120 },
      { ...BRIDGE_BODY, quoteTimestamp: 1000, fillDeadline: 8201, expectedFillTimeSec: 120 },
    ];
    for (const bad of badReplies) {
      bridgeReply = bad;
      // oxlint-disable-next-line eslint/no-await-in-loop -- isolated quote refusal per bad reply
      await expect(engine1.bridges.quote(quoteParams)).rejects.toMatchObject({
        code: "invalid-request",
      });
    }

    bridgeReply = {
      ...BRIDGE_BODY,
      quoteTimestamp: 1000,
      fillDeadline: 8200,
      expectedFillTimeSec: 120,
    };
    const pending = await engine1.requests.prepare({
      method: "evm-bridge",
      account,
      network: N1,
      quote: quoted!,
      fee: "normal",
    });
    const submitted = await engine1.requests.approve(
      pending.id,
      "evm-bridge",
      approval(pending, UNLOCK),
    );
    expect(submitted.state).toBe("submitted");
    const txs1 = Object.values(engine1.transactions.store.getState().txs);
    expect(txs1).toHaveLength(1);
    submittedHash = txs1[0]!.hash!;
    expect(txs1[0]).toMatchObject({
      submittedAt: SUBMITTED_AT,
      bridge: {
        provider: "across",
        destinationNetwork: BASE,
        fillDeadline: 8200,
        expectedFillTimeSec: 120,
      },
    });
    await expect(
      engine1.bridges.status({ network: N1, txHash: submittedHash }),
    ).resolves.toStrictEqual({
      status: "pending",
      delayed: false,
    });
  } finally {
    await engine1.destroy();
  }

  // Restart with the same EngineStore and clock past expectedFillTimeSec.
  now = SUBMITTED_AT + 121_000;
  const engine2 = makeEngine();
  try {
    await waitStarted(engine2);
    const txs = Object.values(engine2.transactions.store.getState().txs);
    expect(txs).toHaveLength(1);
    expect(txs[0]).toMatchObject({
      submittedAt: SUBMITTED_AT,
      bridge: {
        provider: "across",
        destinationNetwork: BASE,
        fillDeadline: 8200,
        expectedFillTimeSec: 120,
      },
    });
    await expect(
      engine2.bridges.status({ network: N1, txHash: submittedHash }),
    ).resolves.toStrictEqual({
      status: "pending",
      delayed: true,
    });
    statusReply = { status: "filled", fillTx: FILL_HASH };
    await expect(
      engine2.bridges.status({ network: N1, txHash: submittedHash }),
    ).resolves.toStrictEqual({
      status: "filled",
      fillTxHash: FILL_HASH,
    });
  } finally {
    await engine2.destroy();
    await wallet.destroy();
  }
});
