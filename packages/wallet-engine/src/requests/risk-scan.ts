import type { RiskScanCode, RiskScanRequest } from "../gateway/contract/risk-scan.ts";
import type { RiskFinding } from "./risk.ts";

/** What a scan sends the service — exactly the contract's request. */
export type RiskScanSubject = RiskScanRequest;

export type RiskScanner = (subject: RiskScanSubject) => Promise<RiskScanOutcome>;

/**
 * The scan's verdict. `checked` carries the provider's normalized findings; `unchecked` says why no
 * verdict exists — never an error, never a fabricated clean answer.
 */
export type RiskScanOutcome =
  | {
      readonly status: "checked";
      readonly provider: string;
      readonly findings: ReadonlyArray<{
        readonly code: RiskScanCode;
        readonly classification: string;
        readonly address?: string;
      }>;
    }
  | {
      readonly status: "unchecked";
      readonly reason: "unsupported" | "unavailable" | "timeout" | "malformed";
    };

const SERVICE_CODES = new Set<RiskFinding["code"]>([
  "risk-service-malicious",
  "risk-service-flagged-address",
  "risk-service-suspicious",
  "risk-unchecked",
]);

/**
 * The findings one outcome adds, deduplicated by code, danger first. A malicious or flagged verdict
 * is a danger, a suspicion a warning, and a scan that failed (unavailable, timed out, malformed) a
 * warning of its own — the user approves without the service input the wallet announced it would
 * have. An unsupported subject adds nothing: no scan was announced for a network or request shape
 * the service does not cover, and a warning on every such request would train users to ignore it.
 */
export function scanRisk(outcome: RiskScanOutcome): ReadonlyArray<RiskFinding> {
  if (outcome.status === "unchecked") {
    return outcome.reason === "unsupported" ? [] : [{ code: "risk-unchecked", level: "warning" }];
  }
  const found = new Map<RiskFinding["code"], RiskFinding>();
  for (const finding of outcome.findings) {
    if (finding.code === "malicious") {
      found.set("risk-service-malicious", { code: "risk-service-malicious", level: "danger" });
    } else if (finding.code === "flagged-address") {
      found.set("risk-service-flagged-address", {
        code: "risk-service-flagged-address",
        level: "danger",
      });
    } else {
      found.set("risk-service-suspicious", { code: "risk-service-suspicious", level: "warning" });
    }
  }
  return [...found.values()].sort(
    (a, b) => Number(b.level === "danger") - Number(a.level === "danger"),
  );
}

/**
 * `local` plus the service findings — the only merge service verdicts may use. A service code
 * already present is kept (first writer wins); everything else appends after the local findings in
 * danger-first order, leaving the local relative order untouched. The scan is add-only: no service
 * finding ever displaces or reorders what the wallet itself found.
 */
export function addServiceRisk(
  local: ReadonlyArray<RiskFinding>,
  service: ReadonlyArray<RiskFinding>,
): ReadonlyArray<RiskFinding> {
  const present = new Set(local.map((finding) => finding.code));
  const additions = service.filter(
    (finding) => SERVICE_CODES.has(finding.code) && !present.has(finding.code),
  );
  const danger = additions.filter((finding) => finding.level === "danger");
  const warning = additions.filter((finding) => finding.level !== "danger");
  return [...local, ...danger, ...warning];
}
