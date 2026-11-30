import * as z from "zod/mini";

import { parseWith } from "@qntx/wallet-engine/gateway/contract";

import { requestCost } from "../budget/costs.ts";
import type { ResolvedProvider, ScannerNetwork } from "../types.ts";
import { ResponseTooLarge } from "./body.ts";
import { ProviderFailure } from "./forward.ts";
import { normalizeFindings } from "./risk.ts";
import type { RawFinding, RiskScanner } from "./risk.ts";

export const GOPLUS_API = "https://api.gopluslabs.io";

/** The GoPlus provider identity; the app resolves its billing account into this provider. */
export const GOPLUS_PROVIDER = { id: "goplus", url: GOPLUS_API } as const;

/** 16x the largest scan response measured (a 62 kB Solana pre-execution answer). */
export const GOPLUS_MAX_RESPONSE_BYTES = 1024 * 1024;

/** The Solana mainnet the vendor's pre-execution endpoint covers — the only Solana it scans. */
export const SOLANA_MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";

/** Chain ids the transaction-simulation endpoint accepts, decimal → the hex `chain_id` it demands. */
const EVM_CHAINS: Readonly<Record<number, string>> = { 1: "0x1", 56: "0x38", 8453: "0x2105" };

export type GoPlusConfig = {
  readonly appKey: string;
  readonly appSecret: string;
};

/**
 * The GoPlus bindings: both or neither — one alone is a misconfiguration the worker fails closed
 * on at option build, like the 0x fee pair. Absent both, no scanner exists and the route answers
 * `unsupported` without an upstream call.
 */
export const goplusConfig = (env: {
  readonly GOPLUS_APP_KEY?: string;
  readonly GOPLUS_APP_SECRET?: string;
}): GoPlusConfig | undefined => {
  if (env.GOPLUS_APP_KEY === undefined && env.GOPLUS_APP_SECRET === undefined) {
    return undefined;
  }
  const appKey = env.GOPLUS_APP_KEY ?? "";
  const appSecret = env.GOPLUS_APP_SECRET ?? "";
  if (appKey === "" || appSecret === "") {
    throw new Error("GOPLUS_APP_KEY and GOPLUS_APP_SECRET must be set together");
  }
  return { appKey, appSecret };
};

const goplusEnvelope = <T extends z.ZodMiniType>(result: T) =>
  z.object({
    code: z.number(),
    result: z.union([result, z.null()]),
  });

const evmResult = z.object({
  is_simulated: z.boolean(),
  flagged: z.array(z.looseObject({ type: z.string(), message: z.string() })),
  suspicious_addresses: z.array(
    z.looseObject({
      address: z.string(),
      labels: z.optional(z.array(z.string())),
    }),
  ),
});

const evmEnvelope = goplusEnvelope(evmResult);

/** One flagged EVM entry: `high_risk` is malice; every other or unknown type is mere suspicion. */
const evmFlag = (flag: { readonly type: string; readonly message: string }): RawFinding => ({
  code: flag.type === "high_risk" ? "malicious" : "suspicious",
  classification: flag.message,
});

const changeDetail = z.looseObject({
  address: z.string(),
  risky_address: z.number(),
});

const solanaResult = z.looseObject({
  error: z.union([z.string(), z.null()]),
  risky_txn: z.optional(z.union([z.string(), z.number()])),
  risk_type: z.optional(z.array(z.number())),
  risk_detail: z.optional(z.array(z.string())),
  asset_changes: z.optional(
    z.looseObject({
      sol_changes: z.optional(z.array(changeDetail)),
      token_changes: z.optional(
        z.array(z.looseObject({ change_detail: z.optional(z.array(changeDetail)) })),
      ),
      nft_changes: z.optional(
        z.array(z.looseObject({ change_detail: z.optional(z.array(changeDetail)) })),
      ),
    }),
  ),
  ownership_changes: z.optional(
    z.array(z.looseObject({ post_owner: z.string(), risky_post_owner: z.number() })),
  ),
  allowance_upgrades: z.optional(
    z.array(
      z.looseObject({
        new_allowances: z.optional(
          z.array(z.looseObject({ spender: z.string(), risky_spender: z.number() })),
        ),
      }),
    ),
  ),
});

const solanaEnvelope = goplusEnvelope(solanaResult);

/**
 * Solana risk types 6 (a drainer's exact-balance sweep) and 7 (a known malicious program) are
 * malice; every other type is suspicion. The detail strings are the classification when present.
 */
const SOLANA_MALICIOUS_TYPES: ReadonlySet<number> = new Set([6, 7]);

const solanaTxnFindings = (result: z.infer<typeof solanaResult>): RawFinding[] => {
  const types = result.risk_type ?? [];
  const details = result.risk_detail ?? [];
  return types.map((type, index) => ({
    code: SOLANA_MALICIOUS_TYPES.has(type) ? "malicious" : "suspicious",
    classification: details[index] ?? `risk type ${String(type)}`,
  }));
};

/** Every address an asset change, ownership change or allowance upgrade flags as risky. */
const solanaAddressFindings = (result: z.infer<typeof solanaResult>): RawFinding[] => {
  const found: RawFinding[] = [];
  const riskyAddress = (entry: z.infer<typeof changeDetail>): void => {
    if (entry.risky_address === 1) {
      found.push({
        code: "flagged-address",
        classification: "counterparty address flagged as risky",
        address: entry.address,
      });
    }
  };
  const changes = result.asset_changes;
  for (const entry of changes?.sol_changes ?? []) {
    riskyAddress(entry);
  }
  for (const token of [...(changes?.token_changes ?? []), ...(changes?.nft_changes ?? [])]) {
    for (const entry of token.change_detail ?? []) {
      riskyAddress(entry);
    }
  }
  for (const change of result.ownership_changes ?? []) {
    if (change.risky_post_owner === 1) {
      found.push({
        code: "flagged-address",
        classification: "account ownership passes to a flagged address",
        address: change.post_owner,
      });
    }
  }
  for (const upgrade of result.allowance_upgrades ?? []) {
    for (const allowance of upgrade.new_allowances ?? []) {
      if (allowance.risky_spender === 1) {
        found.push({
          code: "flagged-address",
          classification: "an allowance is raised for a flagged spender",
          address: allowance.spender,
        });
      }
    }
  }
  return found;
};

/** The vendor's answer past the byte cap is its own junk, never the caller's bad request. */
const readText = async (
  http: { readonly text: (maxBytes: number) => Promise<string> },
): Promise<string> => {
  try {
    return await http.text(GOPLUS_MAX_RESPONSE_BYTES);
  } catch (error) {
    if (error instanceof ResponseTooLarge) {
      throw new ProviderFailure("too-large", false);
    }
    throw error;
  }
};

/**
 * The GoPlus scanner: EVM transaction simulation on Ethereum, BSC and Base, Solana pre-execution
 * on mainnet. Auth headers come from the provider's resolved `auth` — the token flow never bills
 * the scan budget, so it is not a scan. A non-1 `code`, `is_simulated: false`, a Solana `error` or
 * a shape mismatch is the vendor's own answer problem — a `ProviderFailure`, never an outage.
 */
export function goplusScanner(provider: ResolvedProvider): RiskScanner {
  return {
    provider,
    covers: (network) =>
      network.id === SOLANA_MAINNET ||
      (network.family === "evm" && Number(network.id.split(":")[1]) in EVM_CHAINS),
    scan: async (send, network: ScannerNetwork, request) => {
      if (request.kind === "evm") {
        const chainId = EVM_CHAINS[Number(network.id.split(":")[1])];
        if (chainId === undefined) {
          throw new ProviderFailure("uncovered", true);
        }
        const http = await send({
          url: `${GOPLUS_API}/api/v1/transaction_simulation`,
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            chain_id: chainId,
            from: request.from,
            ...(request.to === undefined ? {} : { to: request.to }),
            // The API reads hex quantities; the contract carries decimal.
            value: `0x${BigInt(request.value).toString(16)}`,
            data: request.data,
          }),
          cost: requestCost(provider.costs),
        });
        const text = await readText(http);
        if (!http.ok) {
          throw new ProviderFailure(`status-${String(http.status)}`, false);
        }
        let json: unknown;
        try {
          json = JSON.parse(text);
        } catch {
          throw new ProviderFailure("malformed", false);
        }
        const body = parseWith(evmEnvelope, json);
        if (body === undefined || body.code !== 1 || body.result === null) {
          throw new ProviderFailure("malformed", false);
        }
        if (!body.result.is_simulated) {
          throw new ProviderFailure("not-simulated", false);
        }
        return normalizeFindings([
          ...body.result.flagged.map(evmFlag),
          ...body.result.suspicious_addresses.map((entry) => ({
            code: "flagged-address" as const,
            classification: (entry.labels ?? []).join(", ") || "flagged address",
            address: entry.address,
          })),
        ]);
      }
      if (network.id !== SOLANA_MAINNET) {
        throw new ProviderFailure("uncovered", true);
      }
      const http = await send({
        url: `${GOPLUS_API}/pis/api/v1/solana/pre_execution`,
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ encoded_transaction: request.transaction }),
        cost: requestCost(provider.costs),
      });
      const text = await readText(http);
      if (!http.ok) {
        throw new ProviderFailure(`status-${String(http.status)}`, false);
      }
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        throw new ProviderFailure("malformed", false);
      }
      const body = parseWith(solanaEnvelope, json);
      if (body === undefined || body.code !== 1 || body.result === null) {
        throw new ProviderFailure("malformed", false);
      }
      if (body.result.error !== null) {
        throw new ProviderFailure("simulation-error", false);
      }
      const risky = String(body.result.risky_txn ?? "0") === "1";
      return normalizeFindings([
        ...(risky ? solanaTxnFindings(body.result) : []),
        ...solanaAddressFindings(body.result),
      ]);
    },
  };
}
