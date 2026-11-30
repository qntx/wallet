import { base58 } from "@scure/base";
import * as z from "zod/mini";

import { endpoint } from "./endpoint.ts";

export const RISK_SCAN_CODES = ["malicious", "suspicious", "flagged-address"] as const;
export const RISK_SCAN_FINDINGS_MAX = 16;
export const RISK_SCAN_TEXT_MAX = 200;
/** The scan's Solana wire cap — legacy/v0's network MTU; larger v1 wires are unsupported. */
export const RISK_SCAN_TRANSACTION_MAX_BYTES = 1232;
/** Base58 inflates 1232 bytes to at most ~1688 characters; 1700 bounds the string before decoding. */
export const RISK_SCAN_TRANSACTION_MAX_CHARS = 1700;

const evmAddress = z.string().check(z.regex(/^0x[0-9a-fA-F]{40}$/));

/** A decimal uint256 — no leading zeros, floats, signs or hex. */
const uint256 = z.string().check(
  z.regex(/^(0|[1-9][0-9]*)$/),
  z.refine((value) => BigInt(value) <= 2n ** 256n - 1n),
);

/** Even-length hex calldata, at most 64 KiB of bytes. */
const calldata = z.string().check(z.regex(/^0x([0-9a-fA-F]{2})*$/), z.maxLength(2 + 2 * 65536));

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]+$/;

/** A base58-encoded 32-byte Solana address. */
const solanaAddress = z.string().check(
  z.regex(BASE58),
  z.maxLength(44),
  z.refine((value) => {
    try {
      return base58.decode(value).length === 32;
    } catch {
      return false;
    }
  }),
);

/** A base58 wire transaction — charset- and length-bound before the exact decode check. */
const solanaTransaction = z.string().check(
  z.regex(BASE58),
  z.maxLength(RISK_SCAN_TRANSACTION_MAX_CHARS),
  z.refine((value) => {
    try {
      return base58.decode(value).length <= RISK_SCAN_TRANSACTION_MAX_BYTES;
    } catch {
      return false;
    }
  }),
);

/**
 * What a scan discloses — the transaction's minimum public content, never the nonce, gas, fees or
 * any identifier. `kind` must equal the network's family.
 */
export const riskScanRequest = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("evm"),
    from: evmAddress,
    to: z.optional(evmAddress),
    value: uint256,
    data: calldata,
  }),
  z.strictObject({
    kind: z.literal("solana"),
    from: solanaAddress,
    transaction: solanaTransaction,
  }),
]);

export const riskScanCode = z.enum(RISK_SCAN_CODES);

export const riskScanResponse = z.strictObject({
  provider: z.string().check(z.regex(/^[a-z0-9-]{1,32}$/)),
  findings: z
    .array(
      z.strictObject({
        code: riskScanCode,
        classification: z.string().check(z.maxLength(RISK_SCAN_TEXT_MAX)),
        address: z.optional(z.string().check(z.maxLength(64))),
      }),
    )
    .check(z.maxLength(RISK_SCAN_FINDINGS_MAX)),
});

export const riskScan = endpoint(
  "POST",
  "/v1/risk/transaction/:caip2",
  riskScanRequest,
  riskScanResponse,
);

/** The risk scan path for one network. */
export const riskScanPath = (caip2: string): string => riskScan.path.replace(":caip2", caip2);

export type RiskScanRequest = z.infer<typeof riskScanRequest>;
export type RiskScanResponse = z.infer<typeof riskScanResponse>;
export type RiskScanCode = z.infer<typeof riskScanCode>;
