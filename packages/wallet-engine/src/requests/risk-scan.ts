import { readLimitedBody } from "../body.ts";
import { safeDisplayText } from "../display.ts";
import {
  RISK_SCAN_TEXT_MAX,
  parseWith,
  riskScanPath,
  riskScanResponse,
} from "../gateway/contract/index.ts";
import type { RiskScanCode, RiskScanRequest } from "../gateway/contract/index.ts";
import type { SetTimer } from "../timer.ts";
import type { RiskFinding } from "./risk.ts";

/** What a scan sends the service — exactly the contract's request. */
export type RiskScanSubject = RiskScanRequest;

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

export const RISK_SCAN_TIMEOUT_MS = 5000;
/** The scan answer is small — a hostile gateway answering more is malformed, not big. */
export const RISK_SCAN_RESPONSE_MAX_BYTES = 64 * 1024;

const SERVICE_CODES = new Set<RiskFinding["code"]>([
  "risk-service-malicious",
  "risk-service-flagged-address",
  "risk-service-suspicious",
  "risk-unchecked",
]);

/**
 * The findings one outcome adds, deduplicated by code, danger first. A malicious or flagged verdict
 * is a danger, a suspicion a warning, and an unchecked scan a warning of its own — the user
 * approves without the service input the wallet announced it would have.
 */
export function scanRisk(outcome: RiskScanOutcome): ReadonlyArray<RiskFinding> {
  if (outcome.status === "unchecked") {
    return [{ code: "risk-unchecked", level: "warning" }];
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

const unsupportedError = async (res: Response): Promise<boolean> => {
  try {
    const parsed: unknown = JSON.parse(await readLimitedBody(res, RISK_SCAN_RESPONSE_MAX_BYTES));
    const code =
      typeof parsed === "object" && parsed !== null && "error" in parsed ? parsed.error : undefined;
    return code === "unsupported" || code === "unknown-network";
  } catch {
    return false;
  }
};

/**
 * The scan caller: POSTs the subject to the gateway's risk route and folds every answer into an
 * outcome. Never throws — a transport failure, a non-200, an oversized or malformed body and a
 * timeout are `unchecked` reasons, because a scan that cannot be read is no scan at all. The race
 * is what enforces the prompt-delay bound: even an injected `fetch` that ignores `AbortSignal`
 * cannot hold the pipeline past {@link RISK_SCAN_TIMEOUT_MS}.
 */
export function gatewayRiskScan({
  gateway,
  setTimer,
}: {
  readonly gateway: { readonly url: string; readonly fetch: typeof globalThis.fetch };
  readonly setTimer: SetTimer;
}): (network: string, subject: RiskScanSubject) => Promise<RiskScanOutcome> {
  return async (network, subject) => {
    const controller = new AbortController();
    let cancel: (() => void) | undefined;
    const expired = new Promise<"timeout">((resolve) => {
      cancel = setTimer(RISK_SCAN_TIMEOUT_MS, () => {
        controller.abort();
        resolve("timeout");
      });
    });
    const run = async (): Promise<RiskScanOutcome> => {
      try {
        const res = await gateway.fetch(
          `${gateway.url.replace(/\/+$/, "")}${riskScanPath(network)}`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(subject),
            signal: controller.signal,
          },
        );
        if (res.status === 404) {
          return (await unsupportedError(res))
            ? { status: "unchecked", reason: "unsupported" }
            : { status: "unchecked", reason: "unavailable" };
        }
        if (res.status !== 200) {
          return { status: "unchecked", reason: "unavailable" };
        }
        let text: string;
        try {
          text = await readLimitedBody(res, RISK_SCAN_RESPONSE_MAX_BYTES);
        } catch {
          return { status: "unchecked", reason: "malformed" };
        }
        let body: unknown;
        try {
          body = JSON.parse(text);
        } catch {
          return { status: "unchecked", reason: "malformed" };
        }
        const parsed = parseWith(riskScanResponse, body);
        if (parsed === undefined) {
          return { status: "unchecked", reason: "malformed" };
        }
        return {
          status: "checked",
          provider: parsed.provider,
          findings: parsed.findings.map((finding) => {
            const classification =
              safeDisplayText(finding.classification, RISK_SCAN_TEXT_MAX) ?? "";
            if (finding.address === undefined) {
              return { code: finding.code, classification };
            }
            const address = safeDisplayText(finding.address, 64);
            return address === undefined
              ? { code: finding.code, classification }
              : { code: finding.code, classification, address };
          }),
        };
      } catch {
        return { status: "unchecked", reason: "unavailable" };
      }
    };
    try {
      const outcome = await Promise.race([run(), expired]);
      return outcome === "timeout" ? { status: "unchecked", reason: "timeout" } : outcome;
    } finally {
      cancel?.();
    }
  };
}
