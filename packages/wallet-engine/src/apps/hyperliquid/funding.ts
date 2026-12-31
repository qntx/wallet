/**
 * Lazily loaded Hyperliquid CCTP deposit quoting, approval/burn dispatch, and settlement checks.
 * Zero schema libraries, exact bigint 6-decimal micro-USDC math.
 */
import type { IRequestTransport } from "@nktkas/hyperliquid";
import type { PublicClient } from "viem";

import type { HyperliquidNetwork } from "@qntx/wallet/protocol";

import { parseDecimal } from "../spi.ts";
import type { AppRequests, EvmFee } from "../spi.ts";
import type { HyperliquidGroup } from "./agents.ts";
import { HyperliquidError } from "./errors.ts";
import type { HyperliquidPendingAction } from "./user-signed.ts";
import {
  accountRef,
  info,
  invalid,
  isNonNegInt,
  isPositiveDecimal,
  isRecord,
  networks,
  trackPending,
  unavailable,
} from "./wire.ts";

const SEL_LOCAL_MINTER = "0xcb75c11c";
const SEL_BURN_LIMIT = "0xa56ec632";
const SEL_ALLOWANCE = "0xdd62ed3e";
const HASH64 = /^0x[0-9a-f]{64}$/i;
const WORD64 = /^0x[0-9a-f]{64}$/i;
const ZERO_HASH = `0x${"0".repeat(64)}`;
const ZERO_PREFIX = `0x${"0".repeat(24)}`;
const EXPECTED_DEPOSIT_SECONDS = 20;

export type HyperliquidDepositQuote = {
  readonly owner: string;
  readonly network: string;
  readonly amount: bigint;
  readonly minimum: bigint;
  readonly maxFee: bigint;
  readonly netMinimum: bigint;
  readonly burnLimit: bigint;
  readonly expectedSeconds: number;
  readonly allowance: bigint;
  readonly approvalRequired: boolean;
  readonly dex: "perps" | "spot";
};

export type HyperliquidDeposit =
  | {
      readonly kind: "approval-required";
      readonly approval: HyperliquidPendingAction;
      readonly quote: HyperliquidDepositQuote;
    }
  | {
      readonly kind: "deposit";
      readonly deposit: HyperliquidPendingAction;
      readonly quote: HyperliquidDepositQuote;
    };

export type HyperliquidDepositSettlement =
  | {
      readonly status: "pending";
      readonly burnTxHash: string;
      readonly burnConfirmed: boolean;
    }
  | {
      readonly status: "credited";
      readonly burnTxHash: string;
      readonly amount: bigint;
      readonly time: number;
      readonly ledgerHash: string;
    };

export type FundingDeps = {
  readonly network: HyperliquidNetwork;
  readonly fetch: typeof globalThis.fetch;
  readonly transport: IRequestTransport;
  readonly requests: AppRequests | undefined;
  readonly networks: { readonly client: (network: string) => PublicClient } | undefined;
  readonly ownerOf: (group: HyperliquidGroup) => Promise<string>;
};

const ceil = (n: bigint, d: bigint): bigint => (n + d - 1n) / d;
const word = (v: string): string => v.slice(2).toLowerCase().padStart(64, "0");

const validHash = (v: unknown): v is string =>
  typeof v === "string" && HASH64.test(v) && v.toLowerCase() !== ZERO_HASH;

export const toMicro = (value: unknown): bigint | undefined => {
  if (typeof value !== "string" || !isPositiveDecimal(value)) {
    return undefined;
  }
  const d = parseDecimal(value);
  return d.scale > 6 ? undefined : d.units * 10n ** BigInt(6 - d.scale);
};

const ethCallWord = async (client: PublicClient, to: string, data: string): Promise<string> => {
  const result: unknown = await client.transport.request({
    method: "eth_call",
    params: [{ to, data }, "latest"],
  });
  if (typeof result !== "string" || !WORD64.test(result)) {
    unavailable("malformed CCTP read");
  }
  return result;
};

const fetchFee = async (
  fetcher: typeof globalThis.fetch,
  url: string,
  amount: bigint,
): Promise<{ readonly minimum: bigint; readonly maxFee: bigint }> => {
  let body: unknown;
  try {
    const res = await fetcher(url);
    body = res.ok ? await res.json() : undefined;
  } catch {
    body = undefined;
  }
  if (Array.isArray(body)) {
    for (const row of body) {
      if (isRecord(row) && row["finalityThreshold"] === 1000) {
        const { minimumFee, forwardFee } = row;
        if (
          isNonNegInt(minimumFee) &&
          minimumFee <= 9999 &&
          isRecord(forwardFee) &&
          isNonNegInt(forwardFee["high"])
        ) {
          const b = BigInt(minimumFee);
          const h = BigInt(forwardFee["high"]);
          return {
            minimum: ceil((h + 1n) * 10_000n, 10_000n - b),
            maxFee: h + ceil(amount * b, 10_000n),
          };
        }
        break;
      }
    }
  }
  return unavailable("malformed Circle fee");
};

const clientOf = (deps: FundingDeps): PublicClient => {
  if (deps.networks === undefined) {
    throw new HyperliquidError("not-enabled", "read-only provider");
  }
  return deps.networks.client(networks[deps.network].deposit.network);
};

export async function quoteDeposit(
  deps: FundingDeps,
  group: HyperliquidGroup,
  params: { readonly amount: bigint; readonly dex?: "perps" | "spot" },
): Promise<HyperliquidDepositQuote> {
  const { amount } = params;
  if (amount <= 0n) {
    invalid("deposit must be positive");
  }
  const { deposit: route, fees } = networks[deps.network];
  const client = clientOf(deps);
  const owner = await deps.ownerOf(group);
  const { minimum, maxFee } = await fetchFee(deps.fetch, fees, amount);
  if (amount < minimum) {
    invalid("deposit below CCTP minimum");
  }
  const minter = await ethCallWord(client, route.tokenMessenger, SEL_LOCAL_MINTER);
  if (!minter.startsWith(ZERO_PREFIX) || BigInt(minter) === 0n) {
    unavailable("missing local minter");
  }
  const burnLimit = BigInt(
    await ethCallWord(client, `0x${minter.slice(26)}`, SEL_BURN_LIMIT + word(route.usdc)),
  );
  if (amount > burnLimit) {
    invalid("deposit above burn limit");
  }
  const allowance = BigInt(
    await ethCallWord(client, route.usdc, SEL_ALLOWANCE + word(owner) + word(route.tokenMessenger)),
  );
  return {
    owner,
    network: route.network,
    amount,
    minimum,
    maxFee,
    netMinimum: amount - maxFee,
    burnLimit,
    expectedSeconds: EXPECTED_DEPOSIT_SECONDS,
    allowance,
    approvalRequired: allowance < amount,
    dex: params.dex ?? route.dex,
  };
}

export async function deposit(
  deps: FundingDeps,
  group: HyperliquidGroup,
  params: { readonly amount: bigint; readonly fee: EvmFee; readonly dex?: "perps" | "spot" },
): Promise<HyperliquidDeposit> {
  const { requests } = deps;
  if (requests === undefined || deps.networks === undefined) {
    throw new HyperliquidError("not-enabled", "read-only provider");
  }
  const quote = await quoteDeposit(deps, group, params);
  const route = networks[deps.network].deposit;
  const common = {
    account: accountRef(group),
    network: route.network,
    amount: params.amount,
    fee: params.fee,
  };
  const pending = await requests.prepare(
    quote.approvalRequired
      ? { ...common, method: "evm-approve", token: route.usdc, spender: route.tokenMessenger }
      : { ...common, method: "evm-cctp", dex: quote.dex, maxFee: quote.maxFee },
  );
  const action = trackPending(requests, pending, (result) => {
    if (!("family" in result)) {
      unavailable("missing transaction");
    }
    return { kind: "ok" };
  });
  return quote.approvalRequired
    ? { kind: "approval-required", approval: action, quote }
    : { kind: "deposit", deposit: action, quote };
}

export async function depositStatus(
  deps: FundingDeps,
  group: HyperliquidGroup,
  params: { readonly burnTxHash: string; readonly minAmount: bigint; readonly since: number },
): Promise<HyperliquidDepositSettlement> {
  const { burnTxHash, minAmount, since } = params;
  if (!validHash(burnTxHash) || minAmount <= 0n || !isNonNegInt(since)) {
    invalid("invalid deposit status query");
  }
  const client = clientOf(deps);
  const receipt: unknown = await client.transport.request({
    method: "eth_getTransactionReceipt",
    params: [burnTxHash.toLowerCase()],
  });
  if (!isRecord(receipt)) {
    return { status: "pending", burnTxHash, burnConfirmed: false };
  }
  if (receipt["status"] === "0x0") {
    throw new HyperliquidError("rejected", "deposit burn reverted");
  }
  if (receipt["status"] !== "0x1") {
    return { status: "pending", burnTxHash, burnConfirmed: false };
  }
  const owner = await deps.ownerOf(group);
  const rows: unknown = await info({ transport: deps.transport }, "userNonFundingLedgerUpdates", {
    user: owner,
    startTime: since,
  });
  if (Array.isArray(rows)) {
    for (const row of rows) {
      if (!isRecord(row) || !isNonNegInt(row["time"]) || row["time"] < since) {
        continue;
      }
      const { hash, delta } = row;
      if (!validHash(hash) || !isRecord(delta) || delta["type"] !== "deposit") {
        continue;
      }
      const credited = toMicro(delta["usdc"]);
      if (credited !== undefined && credited >= minAmount) {
        return {
          status: "credited",
          burnTxHash,
          amount: credited,
          time: row["time"],
          ledgerHash: hash,
        };
      }
    }
  }
  return { status: "pending", burnTxHash, burnConfirmed: true };
}
