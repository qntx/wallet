import {
  RISK_SCAN_FINDINGS_MAX,
  RISK_SCAN_TEXT_MAX,
} from "@qntx/wallet-engine/gateway/contract";
import type { RiskScanCode, RiskScanResponse } from "@qntx/wallet-engine/gateway/contract";

export type { RiskScanner } from "../types.ts";


export type RawFinding = {
  readonly code: RiskScanCode;
  readonly classification: string;
  readonly address?: string;
};

/** Malice before address flags before suspicion — the display order of one scan's findings. */
const ORDER: Readonly<Record<RiskScanCode, number>> = {
  malicious: 0,
  "flagged-address": 1,
  suspicious: 2,
};

/**
 * One scanner's raw findings normalized: classification text truncated to the contract cap (a
 * finding with no text left is dropped), entries deduplicated on code+address+text, ordered
 * malicious, flagged-address, suspicious, capped at the contract's 16.
 */
export function normalizeFindings(
  raw: ReadonlyArray<RawFinding>,
): RiskScanResponse["findings"] {
  const seen = new Set<string>();
  const out: RiskScanResponse["findings"][number][] = [];
  for (const finding of raw) {
    const classification = finding.classification.slice(0, RISK_SCAN_TEXT_MAX);
    if (classification === "") {
      continue;
    }
    const key = `${finding.code} ${finding.address ?? ""} ${classification}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push({
      code: finding.code,
      classification,
      ...(finding.address === undefined ? {} : { address: finding.address.slice(0, 64) }),
    });
  }
  out.sort((a, b) => (ORDER[a.code] ?? 0) - (ORDER[b.code] ?? 0));
  return out.slice(0, RISK_SCAN_FINDINGS_MAX);
}
