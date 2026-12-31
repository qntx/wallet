import { ChainError } from "@qntx/wallet-chains";
import { EVM_NATIVE_ASSET, ZEROX_CHAINS, decodeEvm, networkChainId } from "@qntx/wallet-chains/evm";
import { networkMeta } from "@qntx/wallet-chains/networks";
import {
  PROGRAM_IDS,
  WSOL_MINT,
  SOLANA_NATIVE_ASSET,
  associatedTokenAddress,
  decodeJupiterIx,
  isSolanaAddress,
} from "@qntx/wallet-chains/solana";

import { gatewayFetch } from "../gateway/client.ts";
import type { GatewayConfig } from "../gateway/client.ts";
import { bridgeQuote, parseWith, swapQuote, swapQuoteSolana } from "../gateway/contract/index.ts";
import { ZEROX_NATIVE_TOKEN } from "../gateway/contract/quotes.ts";
import type { SolanaRpc } from "../networks/controller.ts";
import type { AccountRef } from "../transactions/route.ts";
import type { AcrossBridgeQuote, AcrossBridgeStatus } from "./bridge.ts";
import type { ZeroExSwapQuote } from "./index.ts";
import {
  ALLOWANCE_HOLDER,
  SwapError,
  assertEvmInput,
  invalidRequest as badReq,
  quoteCallRequest,
} from "./index.ts";
import { assertJupiterFee, decodeIxData, isJupiterNetworkAllowed, toAsset } from "./jupiter.ts";
import type { JupiterBuild, JupiterFeeConfig } from "./jupiter.ts";
import { ZEROX_FEE_COLLECTOR, assertZeroExFee } from "./zerox.ts";
import type { ZeroExFeeConfig } from "./zerox.ts";

/** `amount` less `bps` basis points, rounded down — the floor a provider's minimum may not go below. */
const lessBps = (amount: bigint, bps: number): bigint => (amount * BigInt(10_000 - bps)) / 10_000n;

const requireGateway = (gateway: GatewayConfig | undefined): GatewayConfig => {
  if (gateway === undefined) {
    throw new ChainError("unsupported", "no gateway is configured");
  }
  return gateway;
};

const bound = (ok: boolean, what: string): void => {
  if (!ok) {
    throw badReq(`the quote ${what} does not match the request`);
  }
};

const gatewayUrl = (
  gateway: GatewayConfig,
  path: string,
  query: Readonly<Record<string, string | undefined>>,
): URL => {
  const url = new URL(`${gateway.url.replace(/\/+$/, "")}${path}`);
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) {
      url.searchParams.set(key, value);
    }
  }
  return url;
};

const toZeroXToken = (asset: string): string =>
  asset === EVM_NATIVE_ASSET ? ZEROX_NATIVE_TOKEN : asset;
const fromZeroXToken = (token: string): string =>
  token.toLowerCase() === ZEROX_NATIVE_TOKEN.toLowerCase() ||
  token === "0x0000000000000000000000000000000000000000"
    ? EVM_NATIVE_ASSET
    : token;

/**
 * Fetches a gateway 0x quote and maps it to the engine's `SwapQuote` (bigint amounts, engine asset
 * ids, `fetchedAt`). The returned quote is bound to the request — tokens, sell amount and a minimum
 * within slippage — and `evm-swap` still verifies the call on-chain before signing. `undefined`
 * when the gateway reports no liquidity.
 */
export const fetchSwapQuote = async (
  deps: {
    readonly fetch: typeof globalThis.fetch;
    readonly gateway: GatewayConfig | undefined;
    /** The account's on-chain address — the same lookup the transaction routes use. */
    readonly address: (account: AccountRef, network: string) => Promise<string>;
    readonly now: () => number;
    /** The host's configured 0x integrator fee; absent → a fee-bearing swap is refused. */
    readonly zeroxFee: ZeroExFeeConfig | undefined;
  },
  params: {
    readonly account: AccountRef;
    readonly network: string;
    readonly sell: string;
    readonly buy: string;
    readonly amount: bigint;
    readonly slippageBps: number;
  },
): Promise<Omit<ZeroExSwapQuote, "approval" | "networkFees"> | undefined> => {
  const { account, network, sell, buy, amount, slippageBps } = params;
  assertEvmInput(amount);
  const gateway = requireGateway(deps.gateway);
  if (!ZEROX_CHAINS.has(networkChainId(network))) {
    throw new ChainError("unsupported", "the network does not support 0x swaps");
  }
  const taker = await deps.address(account, network);
  const url = gatewayUrl(gateway, swapQuote.path, {
    network,
    sellToken: toZeroXToken(sell),
    buyToken: toZeroXToken(buy),
    sellAmount: amount.toString(10),
    taker,
    slippageBps: String(slippageBps),
    swapFeeBps: deps.zeroxFee === undefined ? undefined : String(deps.zeroxFee.bps),
    swapFeeRecipient: deps.zeroxFee?.recipient,
  });
  const res = await gatewayFetch(deps.fetch, gateway)(url, {});
  if (!res.ok) {
    throw new ChainError("unsupported", `the quote service returned ${res.status}`);
  }
  const body = parseWith(swapQuote.response, await res.json());
  if (body === undefined) {
    throw badReq("the quote service returned a malformed response");
  }
  if (!body.liquidity) {
    return undefined;
  }
  const sellAmount = BigInt(body.sellAmount);
  const buyAmount = BigInt(body.buyAmount);
  const minBuyAmount = BigInt(body.minBuyAmount);
  bound(fromZeroXToken(body.sellToken).toLowerCase() === sell.toLowerCase(), "sell token");
  bound(fromZeroXToken(body.buyToken).toLowerCase() === buy.toLowerCase(), "buy token");
  bound(sellAmount === amount, "sell amount");
  bound(minBuyAmount >= lessBps(buyAmount, slippageBps), "minimum");
  const transaction = {
    to: body.transaction.to,
    data: body.transaction.data,
    value: BigInt(body.transaction.value),
    gas: body.transaction.gas === null ? undefined : BigInt(body.transaction.gas),
  };
  if (
    transaction.to.toLowerCase() !== ALLOWANCE_HOLDER.toLowerCase() ||
    (body.allowanceTarget !== null &&
      body.allowanceTarget.toLowerCase() !== ALLOWANCE_HOLDER.toLowerCase())
  ) {
    throw new SwapError(
      "invalid-request",
      "unverified-spender",
      "the quoted target is not AllowanceHolder",
    );
  }
  /* The quote JSON is untrusted: the fee terms come from the calldata itself, decoded exactly the
     way `evm-swap` re-decodes them at prepare. */
  const decoded = decodeEvm(quoteCallRequest(network, account, transaction), taker);
  if (decoded.summary !== "swap") {
    throw badReq("the quote's transaction is not a recognised 0x swap");
  }
  const settlerFees = decoded.settlerFees ?? [];
  const payout = settlerFees.find(
    (f) => f.recipient.toLowerCase() !== ZEROX_FEE_COLLECTOR.toLowerCase(),
  );
  if (body.fees.integrator === null && payout !== undefined) {
    throw badReq("the quote hides the integrator fee the calldata charges");
  }
  if (body.fees.integrator !== null && payout === undefined) {
    throw badReq("the quote reports an integrator fee the calldata does not charge");
  }
  if (
    body.fees.integrator !== null &&
    payout !== undefined &&
    fromZeroXToken(body.fees.integrator.token).toLowerCase() !== payout.asset.toLowerCase()
  ) {
    throw badReq("the quote's integrator fee token does not match the calldata");
  }
  const quote: Omit<ZeroExSwapQuote, "approval" | "networkFees"> = {
    provider: "0x",
    network,
    taker,
    sell: fromZeroXToken(body.sellToken),
    buy: fromZeroXToken(body.buyToken),
    sellAmount,
    buyAmount,
    minBuyAmount,
    allowanceTarget: body.allowanceTarget ?? undefined,
    transaction,
    fees: {
      integrator:
        body.fees.integrator === null || payout === undefined
          ? undefined
          : {
              token: payout.asset,
              amount: BigInt(body.fees.integrator.amount),
              bps: payout.ppm / 100,
              recipient: payout.recipient,
            },
      zeroEx:
        body.fees.zeroEx === null
          ? undefined
          : {
              token: fromZeroXToken(body.fees.zeroEx.token),
              amount: BigInt(body.fees.zeroEx.amount),
            },
    },
    blockNumber: BigInt(body.blockNumber),
    fetchedAt: deps.now(),
  };
  assertZeroExFee(quote, settlerFees, deps.zeroxFee);
  return quote;
};

const toMint = (asset: string): string => (asset === SOLANA_NATIVE_ASSET ? WSOL_MINT : asset);
const fromMint = (mint: string): string => (mint === WSOL_MINT ? SOLANA_NATIVE_ASSET : mint);

/** Fetches and binds a gateway Jupiter build for pricing. No liquidity returns `undefined`. */
export const fetchJupiterQuote = async (
  deps: {
    readonly fetch: typeof globalThis.fetch;
    readonly gateway: GatewayConfig | undefined;
    readonly address: (account: AccountRef, network: string) => Promise<string>;
    readonly now: () => number;
    /** The network's Solana RPC — reads the fee ATA candidates' existence, nothing else. */
    readonly solanaRpc: SolanaRpc;
    /** The host's configured Jupiter platform fee; absent → a fee-bearing swap is refused. */
    readonly jupiterFee: JupiterFeeConfig | undefined;
    /** Enables the approved Solana devnet route for non-production verification; default false. */
    readonly allowNonProd?: boolean;
  },
  params: {
    readonly account: AccountRef;
    readonly network: string;
    readonly sell: string;
    readonly buy: string;
    readonly amount: bigint;
    readonly slippageBps: number;
  },
): Promise<JupiterBuild | undefined> => {
  const { account, network, sell, buy, amount, slippageBps } = params;
  const gateway = requireGateway(deps.gateway);
  if (!isJupiterNetworkAllowed(network, deps.allowNonProd === true)) {
    throw new ChainError("unsupported", "the network does not support Jupiter swaps");
  }
  if (
    amount <= 0n ||
    amount >= 2n ** 64n ||
    !Number.isInteger(slippageBps) ||
    slippageBps < 1 ||
    slippageBps > 5000
  ) {
    throw badReq("invalid Jupiter amount or slippage");
  }
  if (!isSolanaAddress(toMint(sell)) || !isSolanaAddress(toMint(buy))) {
    throw badReq("invalid Jupiter mint address");
  }
  const taker = await deps.address(account, network);
  const feeAccount = await chooseJupiterFeeAccount(deps.solanaRpc, deps.jupiterFee, sell, buy);
  const url = gatewayUrl(gateway, swapQuoteSolana.path, {
    network,
    inputMint: toMint(sell),
    outputMint: toMint(buy),
    amount: amount.toString(10),
    taker,
    slippageBps: String(slippageBps),
    platformFeeBps:
      feeAccount !== undefined && deps.jupiterFee !== undefined
        ? String(deps.jupiterFee.bps)
        : undefined,
    feeAccount: deps.jupiterFee === undefined ? undefined : feeAccount?.account,
  });
  const fetchedAt = deps.now();
  const res = await gatewayFetch(deps.fetch, gateway)(url, {});
  if (!res.ok) {
    throw new ChainError("unsupported", `the quote service returned ${res.status}`);
  }
  const body = parseWith(swapQuoteSolana.response, await res.json());
  if (body === undefined) {
    throw badReq("the quote service returned a malformed response");
  }
  if (!body.liquidity) {
    return undefined;
  }
  const ix = (i: (typeof body.setup)[number]) => ({ ...i, data: decodeIxData(i.data) });
  // Bound decimal conversion to the wire's u64 width before comparing to the instruction.
  bound(
    [body.inAmount, body.outAmount, body.otherAmountThreshold].every((s) => s.length <= 20),
    "amount width",
  );
  const inAmount = BigInt(body.inAmount);
  const outAmount = BigInt(body.outAmount);
  const threshold = BigInt(body.otherAmountThreshold);
  bound(fromMint(body.inputMint) === sell, "sell token");
  bound(fromMint(body.outputMint) === buy, "buy token");
  bound(inAmount === amount, "sell amount");
  bound(threshold > 0n && threshold >= lessBps(outAmount, slippageBps), "minimum");
  /* The swap instruction itself carries the fee terms — decode them off the wire accounts and
     bind them to what was requested: mints, the fee bps and the exact fee account. */
  const swap = ix(body.swap);
  const wireAccounts = swap.accounts;
  const decoded = decodeJupiterIx(
    {
      accountIndices: wireAccounts.map((_, i) => i),
      data: swap.data,
    },
    {
      at: (i) => wireAccounts[i]?.address,
      staticAt: (i) => wireAccounts[i]?.address,
      fromTable: new Set<string>(),
    },
  );
  if (decoded === undefined) {
    throw badReq("the quote's swap instruction is not recognised");
  }
  bound(decoded.inAmount === inAmount && decoded.quotedOut === outAmount, "decoded amounts");
  bound(decoded.slippageBps === body.slippageBps && body.slippageBps <= slippageBps, "slippage");
  bound(decoded.sourceMint === body.inputMint, "decoded sell mint");
  bound(decoded.destinationMint === body.outputMint, "decoded buy mint");
  const requestedBps = feeAccount === undefined ? 0 : (deps.jupiterFee?.bps ?? 0);
  bound(decoded.platformFeeBps === requestedBps, "platform fee bps");
  bound(
    (decoded.platformFeeBps === 0 ? undefined : decoded.platformFeeAccount) === feeAccount?.account,
    "platform fee account",
  );
  /* `amount` is display-only at the quoted price: exact for a sell-mint fee (the user loses
     exactly inAmount), back-computed from the post-fee outAmount for a buy-mint fee. */
  const platform =
    feeAccount === undefined
      ? undefined
      : {
          token: toAsset(feeAccount.mint),
          amount:
            feeAccount.side === "sell"
              ? (inAmount * BigInt(requestedBps)) / 10_000n
              : (outAmount * BigInt(requestedBps)) / BigInt(10_000 - requestedBps),
          bps: requestedBps,
          account: feeAccount.account,
        };
  const quote: JupiterBuild = {
    provider: "jupiter",
    network,
    taker,
    sell: fromMint(body.inputMint),
    buy: fromMint(body.outputMint),
    sellAmount: inAmount,
    buyAmount: outAmount,
    minBuyAmount: threshold,
    setup: body.setup.map(ix),
    swap,
    cleanup: body.cleanup === null ? undefined : ix(body.cleanup),
    lookupTables: body.lookupTables,
    fees: { platform },
    fetchedAt,
  };
  assertJupiterFee(
    quote,
    decoded.platformFeeBps > 0 && decoded.platformFeeAccount !== undefined
      ? [{ bps: decoded.platformFeeBps, account: decoded.platformFeeAccount }]
      : [],
    deps.jupiterFee,
  );
  return quote;
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/**
 * The fee token account a quote request names: the first of the owner's ATAs — buy mint then sell
 * mint, each under Token then Token-2022 — that exists on chain with that token program as its
 * owner. None exists → the swap is quoted without a fee (the engine never creates the account; an
 * account owned by the wrong program would fail on chain, so it is not a candidate either).
 */
const chooseJupiterFeeAccount = async (
  rpc: SolanaRpc,
  config: JupiterFeeConfig | undefined,
  sell: string,
  buy: string,
): Promise<
  { readonly account: string; readonly mint: string; readonly side: "sell" | "buy" } | undefined
> => {
  if (config === undefined) {
    return undefined;
  }
  const sellMint = toMint(sell);
  const buyMint = toMint(buy);
  const candidates = [
    { mint: buyMint, program: PROGRAM_IDS.token, side: "buy" as const },
    { mint: buyMint, program: PROGRAM_IDS.token2022, side: "buy" as const },
    { mint: sellMint, program: PROGRAM_IDS.token, side: "sell" as const },
    { mint: sellMint, program: PROGRAM_IDS.token2022, side: "sell" as const },
  ].map((c) => ({
    mint: c.mint,
    program: c.program,
    side: c.side,
    account: associatedTokenAddress(config.owner, c.mint, c.program),
  }));
  const result: unknown = await rpc.call("getMultipleAccounts", [
    candidates.map((c) => c.account),
    {
      encoding: "base64",
      dataSlice: { offset: 0, length: 0 },
      commitment: "confirmed",
    },
  ]);
  const value = isObject(result) ? result["value"] : undefined;
  if (!Array.isArray(value) || value.length !== candidates.length) {
    throw badReq("the fee account read returned a malformed response");
  }
  for (const [i, candidate] of candidates.entries()) {
    const slot: unknown = value[i];
    /* A missing account reads null; an existing one's owner must be the program it was derived
       with — an account under the wrong program would fail on chain, so it is not a candidate. */
    if (slot === null) {
      continue;
    }
    if (isObject(slot) && slot["owner"] === candidate.program) {
      return { account: candidate.account, mint: candidate.mint, side: candidate.side };
    }
  }
  return undefined;
};

/** `eip155:<n>` → `<n>`; every other id is a client error since Across is EVM-only here. */
const chainIdOf = (network: string): string => {
  const id = /^eip155:([0-9]+)$/.exec(network)?.[1];
  if (id === undefined) {
    throw new ChainError("unsupported", "Across bridges only between eip155 networks");
  }
  return id;
};

/**
 * Fetches a gateway bridge quote and maps it to `AcrossBridgeQuote` (bigint amounts, `taker`,
 * `fetchedAt`). The returned quote is bound to the request — tokens, in-amount, destination network
 * and an output above the caller's relay-fee ceiling — and `evm-bridge` still rebuilds and verifies
 * everything on-chain. `undefined` when the gateway reports no liquidity.
 */
export const fetchBridgeQuote = async (
  deps: {
    readonly fetch: typeof globalThis.fetch;
    readonly gateway: GatewayConfig | undefined;
    readonly address: (account: AccountRef, network: string) => Promise<string>;
    readonly now: () => number;
  },
  params: {
    readonly account: AccountRef;
    readonly network: string;
    readonly destinationNetwork: string;
    readonly inputToken: string;
    readonly outputToken: string;
    readonly amount: bigint;
    /** Highest relay fee accepted, in basis points of the input amount. */
    readonly maxFeeBps: number;
  },
): Promise<Omit<AcrossBridgeQuote, "approval" | "networkFees"> | undefined> => {
  const { account, network, destinationNetwork, inputToken, outputToken, amount, maxFeeBps } =
    params;
  assertEvmInput(amount);
  if (!Number.isInteger(maxFeeBps) || maxFeeBps < 0 || maxFeeBps > 10_000) {
    throw badReq("maxFeeBps must be an integer between 0 and 10000");
  }
  const gateway = requireGateway(deps.gateway);
  const originTestnet = networkMeta(network)?.testnet;
  if (originTestnet === undefined || originTestnet !== networkMeta(destinationNetwork)?.testnet) {
    throw badReq("the network pair does not support Across bridges");
  }
  const taker = await deps.address(account, network);
  const url = gatewayUrl(gateway, bridgeQuote.path, {
    network,
    destinationNetwork,
    inputToken,
    outputToken,
    amount: amount.toString(10),
    taker,
  });
  const res = await gatewayFetch(deps.fetch, gateway)(url, {});
  if (!res.ok) {
    throw badReq(`bridge quote failed: ${res.status}`);
  }
  const body = parseWith(bridgeQuote.response, await res.json());
  if (body === undefined) {
    throw badReq("the gateway returned a malformed bridge quote");
  }
  if (!body.liquidity) {
    return undefined;
  }
  const inputAmount = BigInt(body.inputAmount);
  const outputAmount = BigInt(body.outputAmount);
  bound(body.inputToken.toLowerCase() === inputToken.toLowerCase(), "input token");
  bound(body.outputToken.toLowerCase() === outputToken.toLowerCase(), "output token");
  bound(inputAmount === amount, "input amount");
  bound(body.destinationNetwork === destinationNetwork, "destination network");
  bound(
    outputAmount > 0n &&
      outputAmount <= inputAmount &&
      outputAmount >= lessBps(inputAmount, maxFeeBps),
    "output amount",
  );
  bound(
    body.fillDeadline > body.quoteTimestamp &&
      body.fillDeadline - body.quoteTimestamp <= 7200 &&
      body.expectedFillTimeSec > 0 &&
      body.expectedFillTimeSec <= 0xffffffff,
    "delivery window",
  );
  return {
    provider: "across",
    fees: { relay: { token: body.inputToken, amount: inputAmount - outputAmount } },
    inputToken: body.inputToken,
    outputToken: body.outputToken,
    inputAmount,
    outputAmount,
    destinationNetwork: body.destinationNetwork,
    quoteTimestamp: body.quoteTimestamp,
    fillDeadline: body.fillDeadline,
    expectedFillTimeSec: body.expectedFillTimeSec,
    exclusiveRelayer: body.exclusiveRelayer,
    exclusivityParameter: body.exclusivityParameter,
    spokePool: body.spokePool,
    taker,
    fetchedAt: deps.now(),
  };
};

/**
 * Queries the Across deposit-status API for an origin-chain transaction — display only, never gates
 * signing. A `filled` fill carries `fillTxHash`; anything the API doesn't recognise is reported
 * `unknown` rather than guessed.
 */
export const fetchBridgeStatus = async (
  deps: { readonly fetch: typeof globalThis.fetch },
  params: { readonly network: string; readonly txHash: string },
): Promise<AcrossBridgeStatus> => {
  const url = new URL(
    `https://${networkMeta(params.network)?.testnet === true ? "testnet" : "app"}.across.to/api/deposit/status`,
  );
  url.searchParams.set("originChainId", chainIdOf(params.network));
  url.searchParams.set("txHash", params.txHash);
  const res = await deps.fetch(url, {});
  if (!res.ok) {
    throw badReq(`bridge status failed: ${res.status}`);
  }
  const body: unknown = await res.json();
  const record = typeof body === "object" && body !== null ? body : {};
  const s = "status" in record && typeof record.status === "string" ? record.status : undefined;
  return {
    status:
      s === "filled" || s === "expired" || s === "refunded" || s === "failed"
        ? s
        : s === "pending"
          ? "pending"
          : "unknown",
    ...("fillTx" in record && typeof record.fillTx === "string"
      ? { fillTxHash: record.fillTx }
      : {}),
  };
};
