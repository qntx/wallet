// oxlint-disable vitest/no-conditional-in-test -- fork e2e is inherently conditional
// oxlint-disable eslint/no-await-in-loop -- fork steps and polls are inherently serial
/**
 * Manual Polygon-fork end-to-end proof — NOT run in CI. `ENGINE_E2E_POLYGON_FORK_RPC=<archive rpc>`
 * forks Polygon at block 98198965 with anvil and drives the real provider (real node wallet, real
 * kernel, real request pipeline) through deposit/wrap, withdraw/unwrap, CTF/V2 redeem and merge,
 * and the relay restart reconciliation — the relayer is a fake that executes the signed batches on
 * the fork through the deposit-wallet factory, exactly like the Polymarket relayer does. With
 * `POLYMARKET_FORK_EVIDENCE=<path>` every kernel-rendered prompt, transaction hash and balance
 * delta is written there as JSON.
 */
import { spawn, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";

import { encodeFunctionData, parseAbi } from "viem";
import { describe, expect, it } from "vite-plus/test";

import { chainPrompt } from "../../wallet-kernel/src/modules/chains/prompt.ts";
import type { PromptIntent } from "../../wallet-kernel/src/modules/chains/prompt.ts";
import {
  CONDITIONAL_TOKENS,
  COLLATERAL_OFFRAMP,
  COLLATERAL_ONRAMP,
  CTF_COLLATERAL_ADAPTER,
  DEPOSIT_WALLET_FACTORY,
  NEG_RISK_CTF_COLLATERAL_ADAPTER,
  POSITION_MANAGER,
  PUSD,
  ROUTER,
  USDC,
  USDC_E,
  WRAPPED_COLLATERAL,
} from "../src/apps/polymarket/constants.ts";
import type { PolymarketBuilder } from "../src/apps/polymarket/provider.ts";
import { derivePolymarketWallets } from "../src/apps/polymarket/wallets.ts";
import type { ChainRequestMethod } from "../src/index.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";
import { approval } from "./approval.ts";
import { world } from "./apps-helpers.ts";
import type { ManualTimer } from "./apps-helpers.ts";
import { rpc, sleep } from "./fork-helpers.ts";

const FORK = process.env["ENGINE_E2E_POLYGON_FORK_RPC"];
const RUN = FORK !== undefined && FORK !== "" && process.env["ANVIL"] !== "skip";
const EVIDENCE = process.env["POLYMARKET_FORK_EVIDENCE"];
const PORT = 18745;
const RPC_URL = `http://127.0.0.1:${PORT}`;
const FORK_BLOCK = 98198965;
const VERIFY = { kind: "password" as const, password: "correct horse battery staple" };

/* Resolved once the world exists — the shared node wallet's signer, never assumed. */
let OWNER: Hex = "0x0000000000000000000000000000000000000000";
let WALLETS = derivePolymarketWallets(OWNER);
const signerOf = async (w: Awaited<ReturnType<typeof world>>): Promise<Hex> => {
  const resolved = (await w.signers.apis.account({
    walletId: w.walletId,
    groupIndex: 0,
    template: "evm.bip44",
    network: "eip155:137",
  })) as { address?: string };
  if (typeof resolved.address !== "string") {
    throw new TypeError("the group has no evm address");
  }
  return resolved.address as Hex;
};
const FACTORY_OWNER = "0x47EbFAC3353314C788B96CDCbf41daadfE03629C";
const RELAYER_EOA = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const PUSD_VAULT = "0xC417fD8E9661c0d2120B64a04Bb3278C17E99DB1";

const COND_CTF = "0x0cd0bd801eeff10e3f329874b298e4b4d277a843eee3a5c8512185534eece2a0";
const COND_CTF_NR = "0x8eb19c67278157b771052c79531c6f8a4665b35abd368016799a4f43d21d74ec";
/* The V2 binary id the engine takes: the bytes31 id right-padded with one zero byte. */
const COND_V2 = `0x01b8af8b3df85c502497390fac122c2aca${"0".repeat(30)}`;
const COND_V2_31 = `0x01b8af8b3df85c502497390fac122c2aca${"0".repeat(28)}`;
const ZERO32 = `0x${"0".repeat(64)}`;

const FACTORY_ABI = parseAbi([
  "function addAdmin(address admin)",
  "function addOperator(address operator)",
  "function deploy(address[] owners, bytes32[] ids)",
  "function proxy((address wallet, uint256 nonce, uint256 deadline, (address target, uint256 value, bytes data)[] calls)[] batches, bytes[] signatures)",
]);
const ERC20_ABI = parseAbi([
  "function transfer(address to, uint256 amount)",
  "function approve(address spender, uint256 amount)",
  "function balanceOf(address owner) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
]);
const ADAPTER_ABI = parseAbi([
  "function splitPosition(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] partition, uint256 amount)",
]);
const ROUTER_ABI = parseAbi(["function split(bytes31 conditionId, uint256 amount)"]);
const ERC1155_ABI = parseAbi([
  "function isApprovedForAll(address owner, address operator) view returns (bool)",
  "function setApprovalForAll(address operator, bool approved)",
]);

type Hex = `0x${string}`;

const hex = (v: bigint): Hex => `0x${v.toString(16)}`;

/** Eth_call helper — decodes nothing, the callers pick words out. */
const call = async (to: string, data: Hex): Promise<string> => {
  const result = await rpc(RPC_URL, "eth_call", [{ to, data }, "latest"]);
  return typeof result === "string" ? result : "0x";
};

const erc20Balance = async (token: string, owner: string): Promise<bigint> =>
  BigInt(
    await call(
      token,
      encodeFunctionData({ abi: ERC20_ABI, functionName: "balanceOf", args: [owner as Hex] }),
    ),
  );

const erc20Allowance = async (token: string, owner: string, spender: string): Promise<bigint> =>
  BigInt(
    await call(
      token,
      encodeFunctionData({
        abi: ERC20_ABI,
        functionName: "allowance",
        args: [owner as Hex, spender as Hex],
      }),
    ),
  );

const approvedForAll = async (ledger: string, owner: string, operator: string): Promise<boolean> =>
  BigInt(
    await call(
      ledger,
      encodeFunctionData({
        abi: ERC1155_ABI,
        functionName: "isApprovedForAll",
        args: [owner as Hex, operator as Hex],
      }),
    ),
  ) !== 0n;

/** Poll a chain-read condition — pipeline transactions resolve at submission, not mining. */
const untilChain = async (cond: () => Promise<boolean>, ms = 30_000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await cond()) {
      return;
    }
    await sleep(500);
  }
  throw new Error("chain condition never held");
};

/** Send a transaction from any address — anvil impersonates it (contracts included). */
const sendAs = async (from: string, to: string, data: Hex, value = 0n): Promise<string> => {
  await rpc(RPC_URL, "anvil_impersonateAccount", [from]);
  const hash = await rpc(RPC_URL, "eth_sendTransaction", [
    { from, to, data, ...(value === 0n ? {} : { value: hex(value) }) },
  ]);
  if (typeof hash !== "string") {
    throw new TypeError(`impersonated send to ${to} did not return a hash`);
  }
  let receipt: unknown;
  for (let i = 0; i < 20; i++) {
    receipt = await rpc(RPC_URL, "eth_getTransactionReceipt", [hash]);
    if (typeof receipt === "object" && receipt !== null) {
      break;
    }
    await sleep(250);
  }
  if (
    typeof receipt !== "object" ||
    receipt === null ||
    !("status" in receipt) ||
    receipt.status !== "0x1"
  ) {
    throw new Error(
      `impersonated send to ${to} reverted (${hash}): ${JSON.stringify(receipt)?.slice(0, 400)}`,
    );
  }
  return hash;
};

const codeAt = async (address: string): Promise<string> => {
  const code = await rpc(RPC_URL, "eth_getCode", [address, "latest"]);
  return typeof code === "string" ? code : "0x";
};

/** Real-time timers in the world's manual-timer shape — `time` reads track the wall clock. */
const realTimers = (): ManualTimer => {
  let offset = 0;
  const timers = {
    setTimer: (ms: number, fn: () => unknown) => {
      const id = setTimeout(fn, ms);
      return () => clearTimeout(id);
    },
    now: () => Date.now() + offset,
    pump: () => false,
    jump: (ms: number) => {
      offset += ms;
    },
  };
  return Object.defineProperty(timers, "time", {
    get: () => Date.now() + offset,
    set: () => undefined,
  }) as unknown as ManualTimer;
};

type Evidence = {
  steps: Array<Record<string, unknown>>;
};

const builderFake = (submitFetch: () => typeof globalThis.fetch): PolymarketBuilder => ({
  submit: async (request) => {
    const res = await submitFetch()(`https://relayer-v2.polymarket.com${request.path}`, {
      method: request.method,
      body: request.body,
    });
    return (await res.json()) as { transactionID: string; state: string };
  },
});

/** What a WALLET submit carries — the batch the fake relayer executes on the fork. */
type SubmitBody = {
  type: string;
  from: string;
  nonce?: string;
  signature?: Hex;
  depositWalletParams?: {
    depositWallet: string;
    deadline: string;
    calls: ReadonlyArray<{ target: string; value: string; data: string }>;
  };
};

describe.skipIf(!RUN)("polymarket polygon fork", () => {
  const evidence: Evidence = { steps: [] };
  const submitBodies: SubmitBody[] = [];
  let submitMode: "execute" | "error503" = "execute";
  const txStates = new Map<string, "STATE_CONFIRMED" | "STATE_FAILED">();
  let txCounter = 0;

  /** The relayer fake: submits execute the batch through the factory on the fork. */
  const relayerSubmit = async (body: SubmitBody): Promise<void> => {
    submitBodies.push(body);
    txCounter += 1;
    const id = `fork-tx-${txCounter}`;
    if (body.type === "WALLET" && body.depositWalletParams !== undefined) {
      const params = body.depositWalletParams;
      try {
        const data = encodeFunctionData({
          abi: FACTORY_ABI,
          functionName: "proxy",
          args: [
            [
              {
                wallet: params.depositWallet as Hex,
                nonce: BigInt(body.nonce ?? "0"),
                deadline: BigInt(params.deadline),
                calls: params.calls.map((c) => ({
                  target: c.target as Hex,
                  value: BigInt(c.value),
                  data: c.data as Hex,
                })),
              },
            ],
            [body.signature ?? "0x"],
          ],
        });
        await sendAs(RELAYER_EOA, DEPOSIT_WALLET_FACTORY, data);
        txStates.set(id, "STATE_CONFIRMED");
      } catch {
        txStates.set(id, "STATE_FAILED");
      }
    } else if (body.type === "WALLET-CREATE") {
      const id32 = `0x${(body.from ?? "").slice(2).toLowerCase().padStart(64, "0")}`;
      try {
        const data = encodeFunctionData({
          abi: FACTORY_ABI,
          functionName: "deploy",
          args: [[body.from as Hex], [id32]],
        });
        await sendAs(RELAYER_EOA, DEPOSIT_WALLET_FACTORY, data);
        txStates.set(id, "STATE_CONFIRMED");
      } catch {
        txStates.set(id, "STATE_FAILED");
      }
    } else {
      txStates.set(id, "STATE_CONFIRMED");
    }
  };

  const fetch = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof Request
          ? input.url
          : (input as URL).href,
    );
    const bodyText = typeof init?.body === "string" ? init.body : "";
    if (url.host === "relayer-v2.polymarket.com") {
      if (url.pathname === "/deployed") {
        const address = url.searchParams.get("address") ?? "";
        const code = await codeAt(address);
        return Response.json({ deployed: code !== "0x" && code !== "0x0" });
      }
      if (url.pathname === "/submit") {
        if (submitMode === "error503") {
          if (bodyText !== "") {
            submitBodies.push(JSON.parse(bodyText) as SubmitBody);
          }
          return new Response("upstream unavailable", { status: 503 });
        }
        const body = JSON.parse(bodyText) as SubmitBody;
        await relayerSubmit(body);
        txCounter += 0;
        const id = `fork-tx-${txCounter}`;
        return Response.json({ transactionID: id, state: "STATE_PENDING" });
      }
      if (url.pathname === "/transaction") {
        const id = url.searchParams.get("id") ?? "";
        return Response.json([
          {
            transactionID: id,
            transactionHash: `0x${"aa".repeat(32)}`,
            state: txStates.get(id) ?? "STATE_CONFIRMED",
            proxyAddress: WALLETS.beacon,
          },
        ]);
      }
      return Response.json({});
    }
    if (url.pathname.endsWith("/eligibility")) {
      return Response.json({
        country: null,
        region: null,
        apps: { hyperliquid: "available", polymarket: "available" },
      });
    }
    if (url.pathname === "/time") {
      return Response.json(Date.now());
    }
    if (
      url.host === "gamma-api.polymarket.com" ||
      url.host === "data-api.polymarket.com" ||
      url.host === "clob.polymarket.com"
    ) {
      return Response.json(url.pathname === "/time" ? Date.now() : {});
    }
    /* Everything else — the anvil JSON-RPC above all — goes to the real network. */
    return globalThis.fetch(input as never, init);
  };

  const timers = realTimers();
  const tables = new Map<string, Map<string, Uint8Array>>();
  const openStore = async (): Promise<ReturnType<typeof createMemoryEngineStore>> => {
    await Promise.resolve();
    return createMemoryEngineStore({ collections: tables });
  };

  const WORLD_OPTIONS = {
    hyperliquid: false as const,
    polymarket: { builder: builderFake(() => fetch) },
    fetch: fetch as typeof globalThis.fetch,
    timers,
    openStore,
    rpc: { "eip155:137": [RPC_URL] },
  };

  const capturePrompt = (w: Awaited<ReturnType<typeof world>>, id: string, step: string): void => {
    const pending = w.requests.getState().requests[id];
    if (pending === undefined) {
      return;
    }
    let prompt: unknown;
    try {
      prompt = chainPrompt("en", pending.display as PromptIntent);
    } catch (error) {
      prompt = `render failed: ${String(error)}`;
    }
    evidence.steps.push({
      step,
      requestId: id,
      method: pending.method,
      display: pending.display,
      prompt,
    });
  };

  const approveRequest = async (
    w: Awaited<ReturnType<typeof world>>,
    id: string,
  ): Promise<void> => {
    const pending = w.requests.getState().requests[id];
    if (pending === undefined) {
      throw new Error(`no pending request ${id}`);
    }
    await w.requests.approve(id, pending.method as ChainRequestMethod, approval(pending, VERIFY));
  };

  it("drives deposit, withdraw, redeem, merge and relay restart on the fork", async () => {
    const anvil = spawn(
      "anvil",
      [
        "--fork-url",
        FORK ?? "",
        "--fork-block-number",
        String(FORK_BLOCK),
        "--port",
        String(PORT),
        "--silent",
      ],
      { stdio: "ignore" },
    );
    try {
      for (let i = 0; i < 90; i++) {
        try {
          await rpc(RPC_URL, "eth_chainId", []);
          break;
        } catch {
          await sleep(1000);
        }
      }

      /* Factory access: the owner adds the relayer EOA as an operator (the spike's recipe). */
      await rpc(RPC_URL, "anvil_setBalance", [FACTORY_OWNER, "0x56BC75E2D63100000"]);
      await rpc(RPC_URL, "anvil_setBalance", [RELAYER_EOA, "0x56BC75E2D63100000"]);
      await sendAs(
        FACTORY_OWNER,
        DEPOSIT_WALLET_FACTORY,
        encodeFunctionData({ abi: FACTORY_ABI, functionName: "addAdmin", args: [FACTORY_OWNER] }),
      );
      await sendAs(
        FACTORY_OWNER,
        DEPOSIT_WALLET_FACTORY,
        encodeFunctionData({ abi: FACTORY_ABI, functionName: "addOperator", args: [RELAYER_EOA] }),
      );

      const w = await world(0, WORLD_OPTIONS);
      OWNER = await signerOf(w);
      WALLETS = derivePolymarketWallets(OWNER);

      /* The owner holds USDC.e (impersonated vault transfer) and POL. */
      await rpc(RPC_URL, "anvil_setBalance", [OWNER, "0x56BC75E2D63100000"]);
      await rpc(RPC_URL, "anvil_setBalance", [PUSD_VAULT, "0x56BC75E2D63100000"]);
      await sendAs(
        PUSD_VAULT,
        USDC_E,
        encodeFunctionData({
          abi: ERC20_ABI,
          functionName: "transfer",
          args: [OWNER, 200_000_000n],
        }),
      );
      await expect(erc20Balance(USDC_E, OWNER)).resolves.toBeGreaterThanOrEqual(200_000_000n);

      /* Deploy the beacon deposit wallet only when mainnet does not already have it. */
      if ((await codeAt(WALLETS.beacon)) === "0x") {
        await sendAs(
          RELAYER_EOA,
          DEPOSIT_WALLET_FACTORY,
          encodeFunctionData({
            abi: FACTORY_ABI,
            functionName: "deploy",
            args: [[OWNER], [`0x${OWNER.slice(2).toLowerCase().padStart(64, "0")}`]],
          }),
        );
      }
      await expect(codeAt(WALLETS.beacon)).resolves.not.toBe("0x");

      /* The shared test wallet really traded on mainnet: clear any standing operator approvals
         so the redeem/merge batches exercise their bracketed form. */
      await rpc(RPC_URL, "anvil_setBalance", [WALLETS.beacon, "0x56BC75E2D63100000"]);
      for (const [ledger, operator] of [
        [CONDITIONAL_TOKENS, CTF_COLLATERAL_ADAPTER],
        [CONDITIONAL_TOKENS, NEG_RISK_CTF_COLLATERAL_ADAPTER],
        [POSITION_MANAGER, ROUTER],
      ] as const) {
        if (await approvedForAll(ledger, WALLETS.beacon, operator)) {
          await sendAs(
            WALLETS.beacon,
            ledger,
            encodeFunctionData({
              abi: ERC1155_ABI,
              functionName: "setApprovalForAll",
              args: [operator, false],
            }),
          );
        }
      }

      const { group } = w;
      const { pm } = w;
      if (pm === undefined) {
        throw new Error("the world has no polymarket provider");
      }

      /* Step 1 — native USDC deposit is refused: the onramp pause is a chain fact. */
      const paused = await pm.fund
        .deposit(group, { amount: 1_000_000n, fee: "normal", asset: "USDC" })
        .then(() => "no-error")
        .catch((error: unknown) =>
          error instanceof Error && "category" in error ? String(error.category) : String(error),
        );
      expect(paused).toBe("unavailable");
      evidence.steps.push({ step: "deposit-usdc-paused", result: paused });

      /* Step 2 — USDC.e deposit: approval-required, then the wrap itself. */
      const depositAmount = 30_000_000n;
      const first = await pm.fund.deposit(group, {
        amount: depositAmount,
        fee: "normal",
        asset: "USDC.e",
      });
      if (first.kind !== "approval-required") {
        throw new Error("expected approval-required on the first deposit");
      }
      capturePrompt(w, first.approval.requestId, "deposit-approval");
      await approveRequest(w, first.approval.requestId);
      await expect(first.approval.outcome).resolves.toStrictEqual({ kind: "ok" });
      await untilChain(
        async () => (await erc20Allowance(USDC_E, OWNER, COLLATERAL_ONRAMP)) === depositAmount,
      );

      const second = await pm.fund.deposit(group, {
        amount: depositAmount,
        fee: "normal",
        asset: "USDC.e",
      });
      if (second.kind !== "deposit") {
        throw new Error("expected a direct deposit once the allowance stands");
      }
      capturePrompt(w, second.deposit.requestId, "deposit-wrap");
      await approveRequest(w, second.deposit.requestId);
      await expect(second.deposit.outcome).resolves.toStrictEqual({ kind: "ok" });
      await untilChain(async () => (await erc20Balance(PUSD, WALLETS.beacon)) >= depositAmount);
      await expect(erc20Allowance(USDC_E, OWNER, COLLATERAL_ONRAMP)).resolves.toBe(0n);
      {
        const walletPusd = await erc20Balance(PUSD, WALLETS.beacon);
        evidence.steps.push({ step: "deposit-wrap-result", walletPusd: walletPusd.toString(10) });
      }

      /* Positions for the redeem/merge steps — the wallet impersonates itself to split. */
      const splitCtf = async (
        adapter: string,
        conditionId: string,
        amount: bigint,
      ): Promise<void> => {
        await rpc(RPC_URL, "anvil_setBalance", [WALLETS.beacon, "0x56BC75E2D63100000"]);
        await sendAs(
          WALLETS.beacon,
          PUSD,
          encodeFunctionData({
            abi: ERC20_ABI,
            functionName: "approve",
            args: [adapter as Hex, amount],
          }),
        );
        await sendAs(
          WALLETS.beacon,
          adapter,
          encodeFunctionData({
            abi: ADAPTER_ABI,
            functionName: "splitPosition",
            args: [PUSD, ZERO32 as Hex, conditionId as Hex, [1n, 2n], amount],
          }),
        );
        await sendAs(
          WALLETS.beacon,
          PUSD,
          encodeFunctionData({
            abi: ERC20_ABI,
            functionName: "approve",
            args: [adapter as Hex, 0n],
          }),
        );
      };
      await splitCtf(CTF_COLLATERAL_ADAPTER, COND_CTF, 8_000_000n);
      await splitCtf(NEG_RISK_CTF_COLLATERAL_ADAPTER, COND_CTF_NR, 5_000_000n);
      /* V2 split on the Router — pUSD in, positions out on the PositionManager. */
      await sendAs(
        WALLETS.beacon,
        PUSD,
        encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [ROUTER, 6_000_000n] }),
      );
      await sendAs(
        WALLETS.beacon,
        ROUTER,
        encodeFunctionData({
          abi: ROUTER_ABI,
          functionName: "split",
          args: [COND_V2_31 as Hex, 6_000_000n],
        }),
      );
      await sendAs(
        WALLETS.beacon,
        PUSD,
        encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [ROUTER, 0n] }),
      );
      {
        const walletPusd = await erc20Balance(PUSD, WALLETS.beacon);
        evidence.steps.push({ step: "splits", walletPusd: walletPusd.toString(10) });
      }

      /* Step 3 — withdraw USDC.e (approve+unwrap batch) then pUSD. */
      const withdrawAmount = 4_000_000n;
      const ownerUsdceBefore = await erc20Balance(USDC_E, OWNER);
      const withdraw1 = await pm.fund.withdraw(group, {
        amount: withdrawAmount,
        asset: "USDC.e",
      });
      capturePrompt(w, withdraw1.requestId, "withdraw-usdce");
      await approveRequest(w, withdraw1.requestId);
      await expect(withdraw1.outcome).resolves.toStrictEqual({ kind: "ok" });
      await expect(erc20Balance(USDC_E, OWNER)).resolves.toBe(ownerUsdceBefore + withdrawAmount);
      await expect(erc20Allowance(PUSD, WALLETS.beacon, COLLATERAL_OFFRAMP)).resolves.toBe(0n);

      const withdraw2 = await pm.fund.withdraw(group, { amount: 1_000_000n });
      capturePrompt(w, withdraw2.requestId, "withdraw-pusd");
      const ownerPusdBefore = await erc20Balance(PUSD, OWNER);
      await approveRequest(w, withdraw2.requestId);
      await expect(withdraw2.outcome).resolves.toStrictEqual({ kind: "ok" });
      await expect(erc20Balance(PUSD, OWNER)).resolves.toBe(ownerPusdBefore + 1_000_000n);

      /* Step 4 — redeem the CTF standard condition (bracketed: no standing approval). */
      await expect(
        approvedForAll(CONDITIONAL_TOKENS, WALLETS.beacon, CTF_COLLATERAL_ADAPTER),
      ).resolves.toBe(false);
      const walletPusdBeforeCtf = await erc20Balance(PUSD, WALLETS.beacon);
      const redeemCtf = await pm.trade.redeem(group, { conditionId: COND_CTF });
      capturePrompt(w, redeemCtf.requestId, "redeem-ctf");
      await approveRequest(w, redeemCtf.requestId);
      await expect(redeemCtf.outcome).resolves.toStrictEqual({ kind: "ok" });
      expect(redeemCtf.preview.system).toBe("ctf");
      await expect(erc20Balance(PUSD, WALLETS.beacon)).resolves.toBe(
        walletPusdBeforeCtf + redeemCtf.preview.payout,
      );
      await expect(
        approvedForAll(CONDITIONAL_TOKENS, WALLETS.beacon, CTF_COLLATERAL_ADAPTER),
      ).resolves.toBe(false);

      /* Step 5 — redeem the neg-risk CTF and the V2 binary condition. */
      const walletPusdBeforeNr = await erc20Balance(PUSD, WALLETS.beacon);
      const redeemNr = await pm.trade.redeem(group, { conditionId: COND_CTF_NR });
      capturePrompt(w, redeemNr.requestId, "redeem-ctf-negrisk");
      await approveRequest(w, redeemNr.requestId);
      await expect(redeemNr.outcome).resolves.toStrictEqual({ kind: "ok" });
      await expect(erc20Balance(PUSD, WALLETS.beacon)).resolves.toBe(
        walletPusdBeforeNr + redeemNr.preview.payout,
      );

      const walletPusdBeforeV2 = await erc20Balance(PUSD, WALLETS.beacon);
      const redeemV2 = await pm.trade.redeem(group, { conditionId: COND_V2 });
      capturePrompt(w, redeemV2.requestId, "redeem-v2");
      await approveRequest(w, redeemV2.requestId);
      await expect(redeemV2.outcome).resolves.toStrictEqual({ kind: "ok" });
      expect(redeemV2.preview.system).toBe("v2");
      await expect(erc20Balance(PUSD, WALLETS.beacon)).resolves.toBe(
        walletPusdBeforeV2 + redeemV2.preview.payout,
      );
      await expect(approvedForAll(POSITION_MANAGER, WALLETS.beacon, ROUTER)).resolves.toBe(false);

      /* Step 6 — merge: fresh splits, then merge the pairs back. */
      await splitCtf(CTF_COLLATERAL_ADAPTER, COND_CTF, 4_000_000n);
      const walletPusdBeforeMerge = await erc20Balance(PUSD, WALLETS.beacon);
      const mergeCtf = await pm.trade.merge(group, { conditionId: COND_CTF, amount: 4_000_000n });
      capturePrompt(w, mergeCtf.requestId, "merge-ctf");
      await approveRequest(w, mergeCtf.requestId);
      await expect(mergeCtf.outcome).resolves.toStrictEqual({ kind: "ok" });
      await expect(erc20Balance(PUSD, WALLETS.beacon)).resolves.toBe(
        walletPusdBeforeMerge + 4_000_000n,
      );

      await sendAs(
        WALLETS.beacon,
        PUSD,
        encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [ROUTER, 2_000_000n] }),
      );
      await sendAs(
        WALLETS.beacon,
        ROUTER,
        encodeFunctionData({
          abi: ROUTER_ABI,
          functionName: "split",
          args: [COND_V2_31 as Hex, 2_000_000n],
        }),
      );
      await sendAs(
        WALLETS.beacon,
        PUSD,
        encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [ROUTER, 0n] }),
      );
      const walletPusdBeforeMergeV2 = await erc20Balance(PUSD, WALLETS.beacon);
      const mergeV2 = await pm.trade.merge(group, { conditionId: COND_V2, amount: 2_000_000n });
      capturePrompt(w, mergeV2.requestId, "merge-v2");
      await approveRequest(w, mergeV2.requestId);
      await expect(mergeV2.outcome).resolves.toStrictEqual({ kind: "ok" });
      await expect(erc20Balance(PUSD, WALLETS.beacon)).resolves.toBe(
        walletPusdBeforeMergeV2 + 2_000_000n,
      );

      /* Step 7 — restart reconciliation: lost submit stays pending in a fresh provider, the
           busy gate holds, a late execution settles it, an unexecuted one expires. */
      submitMode = "error503";
      const lost = await pm.fund.withdraw(group, { amount: 1_000_000n });
      capturePrompt(w, lost.requestId, "withdraw-lost");
      await approveRequest(w, lost.requestId);
      await expect(lost.outcome).resolves.toStrictEqual({ kind: "unknown" });
      submitMode = "execute";

      const w2 = await world(0, WORLD_OPTIONS);
      const pm2 = w2.pm;
      if (pm2 === undefined) {
        throw new Error("the restarted world has no polymarket provider");
      }
      const pending = await pm2.relay.reconcile(group);
      expect(pending.kind).toBe("pending");
      const busy = await pm2.fund
        .withdraw(group, { amount: 1_000_000n })
        .then(() => "no-error")
        .catch((error: unknown) =>
          error instanceof Error && "category" in error ? String(error.category) : String(error),
        );
      expect(busy).toBe("busy");

      /* The late relayer executes the recorded signed batch — reconcile settles. */
      const lostSubmit = submitBodies.findLast((body) => body.type === "WALLET");
      if (lostSubmit?.depositWalletParams === undefined) {
        throw new Error("the lost submit was never recorded");
      }
      await relayerSubmit(lostSubmit);
      await expect(pm2.relay.reconcile(group)).resolves.toMatchObject({ kind: "settled" });
      await expect(pm2.relay.reconcile(group)).resolves.toMatchObject({ kind: "none" });

      /* A second lost submit expires once the engine clock passes the batch deadline. */
      submitMode = "error503";
      const lost2 = await pm2.fund.withdraw(group, { amount: 1_000_000n });
      capturePrompt(w2, lost2.requestId, "withdraw-expiring");
      await approveRequest(w2, lost2.requestId);
      await expect(lost2.outcome).resolves.toStrictEqual({ kind: "unknown" });
      submitMode = "execute";
      await expect(pm2.relay.reconcile(group)).resolves.toMatchObject({ kind: "pending" });
      (timers as unknown as { jump: (ms: number) => void }).jump(601_000);
      await expect(pm2.relay.reconcile(group)).resolves.toMatchObject({ kind: "expired" });
      await expect(pm2.relay.reconcile(group)).resolves.toMatchObject({ kind: "none" });

      const finalWalletPusd = await erc20Balance(PUSD, WALLETS.beacon);
      const finalOwnerPusd = await erc20Balance(PUSD, OWNER);
      const finalOwnerUsdce = await erc20Balance(USDC_E, OWNER);

      if (EVIDENCE !== undefined && EVIDENCE !== "") {
        writeFileSync(
          EVIDENCE,
          `${JSON.stringify(
            {
              forkBlock: FORK_BLOCK,
              owner: OWNER,
              wallet: WALLETS.beacon,
              submitBodies,
              steps: evidence.steps,
              final: {
                walletPusd: finalWalletPusd.toString(10),
                ownerPusd: finalOwnerPusd.toString(10),
                ownerUsdce: finalOwnerUsdce.toString(10),
                wrappedCollateralNote: WRAPPED_COLLATERAL,
                pausedNativeUsdc: USDC,
                onramp: COLLATERAL_ONRAMP,
                offramp: COLLATERAL_OFFRAMP,
                positionManager: POSITION_MANAGER,
              },
            },
            (_key, value: unknown) => (typeof value === "bigint" ? value.toString(10) : value),
            1,
          )}\n`,
        );
      }
      await w.destroy();
      await w2.destroy();
    } finally {
      anvil.kill("SIGKILL");
      spawnSync("pkill", ["-f", `anvil.*--port.*${PORT}`]);
    }
  }, 1_200_000);
});
