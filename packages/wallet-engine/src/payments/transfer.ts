/**
 * `engine.payments.transfer` — a parsed `TransferRequest` → a `send` pre-fill. Checks the family,
 * network and token rails and converts exact amounts; reads the chain only for token metadata.
 * Nothing here prepares or signs — the host adds the fee (and the amount when absent) and calls
 * `requests.prepare`.
 */
import { isAddress as isSolanaAddress } from "@solana/kit";

import { isTronAddress } from "@qntx/wallet-chains/tron";

import type { AssetsController } from "../assets/controller.ts";
import { inspectMints } from "../assets/solana.ts";
import type { NetworkController } from "../networks/controller.ts";
import type { AccountRef } from "../transactions/route.ts";
import { decimalToBase } from "./uri/amount.ts";
import type { TransferRequest } from "./uri/types.ts";

export type PaymentTransferReason =
  | "family-mismatch"
  | "network-mismatch"
  | "network-disabled"
  | "token-not-allowed"
  | "token-unreadable"
  | "amount-precision";

export class PaymentTransferError extends Error {
  readonly reason: PaymentTransferReason;

  constructor(reason: PaymentTransferReason, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "PaymentTransferError";
    this.reason = reason;
  }
}

export type TransferFinding = { readonly code: "token-unlisted"; readonly level: "warning" };

export type TransferPrefill = {
  readonly send: {
    readonly method: "send";
    readonly account: AccountRef;
    readonly network: string;
    readonly to: string;
    readonly amount?: bigint;
    readonly token?: string;
    readonly decimals?: number;
    readonly memo?: string;
    readonly references?: ReadonlyArray<string>;
  };
  readonly asset: {
    readonly symbol?: string;
    readonly decimals: number;
    readonly listed: boolean;
  };
  readonly findings: ReadonlyArray<TransferFinding>;
  readonly label?: string;
  readonly message?: string;
};

export type TransferOptions = {
  readonly account: AccountRef;
  readonly network: string;
  /** TRC-20 address — only for a `tron:` URI's `unspecified` asset; absent = TRX. */
  readonly token?: string;
};

export type TransferDeps = {
  readonly networks: NetworkController;
  readonly assets: AssetsController;
};

const NATIVE: Readonly<Record<string, { readonly symbol: string; readonly decimals: number }>> = {
  solana: { symbol: "SOL", decimals: 9 },
  tron: { symbol: "TRX", decimals: 6 },
  bitcoin: { symbol: "BTC", decimals: 8 },
};

/** Convert the parsed request into a send pre-fill; chain reads only for token metadata. */
export async function transferPrefill(
  deps: TransferDeps,
  request: TransferRequest,
  options: TransferOptions,
): Promise<TransferPrefill> {
  let info;
  try {
    info = deps.networks.info(options.network);
  } catch {
    throw new PaymentTransferError("network-disabled", `unknown network ${options.network}`);
  }
  if (info.family !== request.family) {
    throw new PaymentTransferError(
      "family-mismatch",
      `${request.format} is a ${request.family} request, not ${info.family}`,
    );
  }
  if (request.network !== undefined && request.network !== options.network) {
    throw new PaymentTransferError(
      "network-mismatch",
      `the request binds ${request.network}, not ${options.network}`,
    );
  }
  if (!deps.networks.enabled(info.family).includes(options.network)) {
    throw new PaymentTransferError("network-disabled", `${options.network} is not enabled`);
  }
  if (options.token !== undefined && request.asset.kind !== "unspecified") {
    throw new PaymentTransferError(
      "token-not-allowed",
      "a token override only applies to an unspecified asset",
    );
  }

  // Resolve the asset: native decimals/symbol are fixed, token metadata comes from the chain.
  let token: string | undefined;
  let symbol: string | undefined;
  let decimals: number;
  if (request.asset.kind === "native" || request.asset.kind === "unspecified") {
    if (request.asset.kind === "unspecified" && options.token !== undefined) {
      if (!isTronAddress(options.token)) {
        throw new PaymentTransferError("token-unreadable", `${options.token} is not a TRC-20`);
      }
      ({ token } = options);
    }
    if (token === undefined) {
      const native =
        info.family === "evm"
          ? { symbol: info.symbol, decimals: info.decimals }
          : (NATIVE[info.family] ?? { symbol: undefined, decimals: 0 });
      ({ symbol, decimals } = native);
    } else {
      decimals = 0;
    }
  } else {
    token = request.asset.address;
    decimals = 0;
  }
  if (token !== undefined) {
    if (info.family === "solana") {
      if (!isSolanaAddress(token)) {
        throw new PaymentTransferError("token-unreadable", `${token} is not a Solana mint`);
      }
      const facts = await inspectMints(deps.networks.solanaRpc(options.network), [token]);
      const mint = facts.get(token);
      if (mint === undefined || mint === "missing") {
        throw new PaymentTransferError(
          "token-unreadable",
          `${token} is not a readable SPL mint on ${options.network}`,
        );
      }
      ({ decimals, symbol } = mint);
    } else {
      try {
        const meta = await deps.assets.tokenMetadata(options.network, token);
        ({ decimals, symbol } = meta);
      } catch (error) {
        throw new PaymentTransferError(
          "token-unreadable",
          `${token} is not a readable token on ${options.network}`,
          { cause: error },
        );
      }
    }
  }

  const listed = token !== undefined && (await deps.assets.isListed(options.network, token));
  const findings: TransferFinding[] = [];
  if (token !== undefined && !listed) {
    findings.push({ code: "token-unlisted", level: "warning" });
  }

  let amount: bigint | undefined;
  if (request.amount !== undefined) {
    if (request.amount.kind === "base") {
      amount = request.amount.value;
    } else {
      const scaled = decimalToBase(request.amount.value, decimals);
      if (scaled === undefined) {
        throw new PaymentTransferError(
          "amount-precision",
          `${request.amount.value} has more fraction digits than the asset's ${String(decimals)}`,
        );
      }
      amount = scaled;
    }
  }

  return {
    send: {
      method: "send",
      account: options.account,
      network: options.network,
      to: request.to,
      ...(amount === undefined ? {} : { amount }),
      ...(token === undefined ? {} : { token }),
      ...(token !== undefined && info.family === "solana" ? { decimals } : {}),
      ...(request.memo === undefined ? {} : { memo: request.memo }),
      ...(request.references === undefined ? {} : { references: request.references }),
    },
    asset: {
      ...(symbol === undefined ? {} : { symbol }),
      decimals,
      listed: token === undefined ? true : listed,
    },
    findings,
    ...(request.label === undefined ? {} : { label: request.label }),
    ...(request.message === undefined ? {} : { message: request.message }),
  };
}
