/**
 * Lazily loaded Hyperliquid CCTP deposit quoting, approval/burn dispatch, and settlement checks.
 * Zero schema libraries, exact bigint 6-decimal micro-USDC math.
 */
import type { IRequestTransport } from "@nktkas/hyperliquid";
import type { PublicClient } from "viem";

import type { HyperliquidNetwork } from "@qntx/wallet/protocol";

import { formatDecimal, parseDecimal, readJson } from "../spi.ts";
import type { AppRequests, AppStorage, EvmFee } from "../spi.ts";
import type { HyperliquidGroup } from "./agents.ts";
import { HyperliquidError } from "./errors.ts";
import type { HyperliquidPendingAction, HyperliquidUserSigned } from "./user-signed.ts";
import {
  accountRef,
  hasOnlyKeys,
  info,
  invalid,
  isHex40,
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
const SEL_BALANCE = "0x70a08231";
const HASH64 = /^0x[0-9a-f]{64}$/i;
const WORD64 = /^0x[0-9a-f]{64}$/i;
const ZERO_HASH = `0x${"0".repeat(64)}`;
const ZERO_PREFIX = `0x${"0".repeat(24)}`;
const EXPECTED_DEPOSIT_SECONDS = 20;
const WITHDRAW_FEE_MICRO = 1_000_000n;
const WITHDRAW_EXPECTED_SECONDS = 300;
const ENC = new TextEncoder();
const WITHDRAW_KEYS = [
  "format",
  "owner",
  "destination",
  "network",
  "nonce",
  "amount",
  "venueFee",
  "netAmount",
  "submittedAt",
  "baselineBalance",
];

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

export type HyperliquidWithdrawQuote = {
  readonly owner: string;
  readonly destination: string;
  readonly network: string;
  readonly amount: string;
  readonly venueFee: string;
  readonly netAmount: string;
  readonly expectedSeconds: number;
  readonly withdrawable: string;
};

export type HyperliquidPendingWithdrawal = {
  readonly owner: string;
  readonly destination: string;
  readonly network: string;
  readonly nonce: number;
  readonly amount: string;
  readonly venueFee: string;
  readonly netAmount: string;
  readonly submittedAt: number;
  readonly baselineBalance?: string;
};

export type HyperliquidWithdrawalSettlement =
  | {
      readonly status: "pending";
      readonly withdrawal: HyperliquidPendingWithdrawal;
      readonly venueRecorded: boolean;
    }
  | {
      readonly status: "credited";
      readonly withdrawal: HyperliquidPendingWithdrawal;
      readonly amount: string;
      readonly time: number;
      readonly ledgerHash: string;
    };

export type FundingDeps = {
  readonly network: HyperliquidNetwork;
  readonly fetch: typeof globalThis.fetch;
  readonly now: () => number;
  readonly transport: IRequestTransport;
  readonly requests: AppRequests | undefined;
  readonly storage: AppStorage | undefined;
  readonly networks: { readonly client: (network: string) => PublicClient } | undefined;
  readonly ownerOf: (group: HyperliquidGroup) => Promise<string>;
};

const ceil = (n: bigint, d: bigint): bigint => (n + d - 1n) / d;
const word = (v: string): string => v.slice(2).toLowerCase().padStart(64, "0");
const formatMicro = (units: bigint): string => formatDecimal({ units, scale: 6 });

const validHash = (v: unknown): v is string =>
  typeof v === "string" && HASH64.test(v) && v.toLowerCase() !== ZERO_HASH;

export const toMicro = (value: unknown): bigint | undefined => {
  if (typeof value !== "string" || !isPositiveDecimal(value)) {
    return undefined;
  }
  const d = parseDecimal(value);
  return d.scale > 6 ? undefined : d.units * 10n ** BigInt(6 - d.scale);
};

const toNonNegMicro = (value: unknown): bigint | undefined =>
  value === "0" || value === "0.0" ? 0n : toMicro(value);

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

const withdrawKey = (network: HyperliquidNetwork): string => `withdraw-${network}`;

const parseWithdrawInput = (params: {
  readonly destination: string;
  readonly amount: string;
}): { readonly destination: string; readonly gross: bigint; readonly net: bigint } => {
  if (!isHex40(params.destination)) {
    invalid("invalid withdrawal destination");
  }
  const gross = toMicro(params.amount);
  if (gross === undefined || gross <= WITHDRAW_FEE_MICRO) {
    invalid("withdrawal must exceed venue fee");
  }
  return {
    destination: params.destination.toLowerCase(),
    gross,
    net: gross - WITHDRAW_FEE_MICRO,
  };
};

const parsePending = (
  raw: Uint8Array,
  owner: string,
  network: string,
): HyperliquidPendingWithdrawal => {
  const p: unknown = readJson(raw);
  if (
    !isRecord(p) ||
    !hasOnlyKeys(p, WITHDRAW_KEYS) ||
    p["format"] !== 1 ||
    typeof p["owner"] !== "string" ||
    p["owner"].toLowerCase() !== owner.toLowerCase() ||
    typeof p["destination"] !== "string" ||
    !isHex40(p["destination"]) ||
    p["network"] !== network ||
    !isNonNegInt(p["nonce"]) ||
    typeof p["amount"] !== "string" ||
    typeof p["venueFee"] !== "string" ||
    typeof p["netAmount"] !== "string" ||
    !isNonNegInt(p["submittedAt"]) ||
    (p["baselineBalance"] !== undefined &&
      (typeof p["baselineBalance"] !== "string" || !/^\d+$/.test(p["baselineBalance"])))
  ) {
    unavailable("invalid withdrawal record");
  }
  return {
    owner: p["owner"],
    destination: p["destination"],
    network,
    nonce: p["nonce"],
    amount: p["amount"],
    venueFee: p["venueFee"],
    netAmount: p["netAmount"],
    submittedAt: p["submittedAt"],
    ...(typeof p["baselineBalance"] === "string" ? { baselineBalance: p["baselineBalance"] } : {}),
  };
};

export async function quoteWithdraw(
  deps: FundingDeps,
  group: HyperliquidGroup,
  params: { readonly destination: string; readonly amount: string },
): Promise<HyperliquidWithdrawQuote> {
  const { destination, gross, net } = parseWithdrawInput(params);
  const owner = await deps.ownerOf(group);
  const state = await info({ transport: deps.transport }, "clearinghouseState", { user: owner });
  const withdrawable = toNonNegMicro(state.withdrawable);
  if (withdrawable === undefined) {
    unavailable("malformed withdrawable balance");
  }
  if (gross > withdrawable) {
    invalid("withdrawal exceeds withdrawable balance");
  }
  return {
    owner,
    destination,
    network: networks[deps.network].deposit.network,
    amount: formatMicro(gross),
    venueFee: formatMicro(WITHDRAW_FEE_MICRO),
    netAmount: formatMicro(net),
    expectedSeconds: WITHDRAW_EXPECTED_SECONDS,
    withdrawable: formatMicro(withdrawable),
  };
}

export async function withdraw(
  deps: FundingDeps,
  userSigned: HyperliquidUserSigned,
  group: HyperliquidGroup,
  params: { readonly destination: string; readonly amount: string },
): Promise<HyperliquidPendingAction> {
  const { destination, gross, net } = parseWithdrawInput(params);
  const owner = await deps.ownerOf(group);
  const key = withdrawKey(deps.network);
  const caip = networks[deps.network].deposit.network;
  if (deps.storage !== undefined && (await deps.storage.get(group, key)) !== undefined) {
    throw new HyperliquidError("busy", "pending withdrawal must be reconciled first");
  }
  const baselineBalance =
    deps.networks === undefined
      ? undefined
      : BigInt(
          await ethCallWord(
            deps.networks.client(caip),
            networks[deps.network].deposit.usdc,
            SEL_BALANCE + word(destination),
          ),
        ).toString();
  const formatted = formatMicro(gross);
  let saved: Uint8Array | undefined;
  const pending = await userSigned.withdraw(
    group,
    { destination, amount: formatted },
    {
      dispatching: async (nonce) => {
        if (deps.storage === undefined) {
          return;
        }
        const record: HyperliquidPendingWithdrawal = {
          owner,
          destination,
          network: caip,
          nonce,
          amount: formatted,
          venueFee: formatMicro(WITHDRAW_FEE_MICRO),
          netAmount: formatMicro(net),
          submittedAt: deps.now(),
          ...(baselineBalance === undefined ? {} : { baselineBalance }),
        };
        const bytes = ENC.encode(JSON.stringify({ format: 1, ...record }));
        if (!(await deps.storage.compareExchange(group, key, undefined, bytes))) {
          throw new HyperliquidError("busy", "pending withdrawal already exists");
        }
        saved = bytes;
      },
    },
  );
  const outcome = (async () => {
    try {
      return await pending.outcome;
    } catch (error: unknown) {
      if (
        error instanceof HyperliquidError &&
        error.category === "rejected" &&
        deps.storage !== undefined &&
        saved !== undefined
      ) {
        try {
          await deps.storage.compareExchange(group, key, saved, undefined);
        } catch {
          // Vault may have locked while the POST was in flight; preserve the venue rejection.
        }
      }
      throw error;
    }
  })();
  // Approval can end before the caller starts awaiting the original promise.
  void Promise.allSettled([outcome]);
  return { requestId: pending.requestId, outcome };
}

export async function withdrawStatus(
  deps: FundingDeps,
  group: HyperliquidGroup,
): Promise<HyperliquidWithdrawalSettlement | undefined> {
  if (deps.storage === undefined) {
    return undefined;
  }
  const key = withdrawKey(deps.network);
  const raw = await deps.storage.get(group, key);
  if (raw === undefined) {
    return undefined;
  }
  const owner = await deps.ownerOf(group);
  const caip = networks[deps.network].deposit.network;
  const withdrawal = parsePending(raw, owner, caip);
  const rows: unknown = await info({ transport: deps.transport }, "userNonFundingLedgerUpdates", {
    user: owner,
    startTime: Math.max(0, withdrawal.submittedAt - 60_000),
  });
  let match: { readonly time: number; readonly hash: string } | undefined;
  if (Array.isArray(rows)) {
    for (const row of rows) {
      if (!isRecord(row) || !isNonNegInt(row["time"]) || !validHash(row["hash"])) {
        continue;
      }
      const { delta } = row;
      if (isRecord(delta) && delta["type"] === "withdraw" && delta["nonce"] === withdrawal.nonce) {
        match = { time: row["time"], hash: row["hash"] };
        break;
      }
    }
  }
  if (match === undefined) {
    return { status: "pending", withdrawal, venueRecorded: false };
  }
  if (deps.networks !== undefined && withdrawal.baselineBalance !== undefined) {
    const netMicro = toMicro(withdrawal.netAmount);
    const current = BigInt(
      await ethCallWord(
        deps.networks.client(caip),
        networks[deps.network].deposit.usdc,
        SEL_BALANCE + word(withdrawal.destination),
      ),
    );
    if (netMicro === undefined || current < BigInt(withdrawal.baselineBalance) + netMicro) {
      return { status: "pending", withdrawal, venueRecorded: true };
    }
  }
  await deps.storage.compareExchange(group, key, raw, undefined);
  return {
    status: "credited",
    withdrawal,
    amount: withdrawal.netAmount,
    time: match.time,
    ledgerHash: match.hash,
  };
}
