import { readLimitedBody } from "../body.ts";
import { safeDisplayText } from "../display.ts";
import { parseWith } from "../gateway/contract/endpoint.ts";
import {
  RISK_SCAN_TEXT_MAX,
  riskScanPath,
  riskScanResponse,
} from "../gateway/contract/risk-scan.ts";
import type { SetTimer } from "../timer.ts";
import type { RiskScanOutcome, RiskScanSubject, RiskScanner } from "./risk-scan.ts";

export const RISK_SCAN_TIMEOUT_MS = 5000;
/** The scan answer is small — a hostile gateway answering more is malformed, not big. */
export const RISK_SCAN_RESPONSE_MAX_BYTES = 64 * 1024;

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
 * cannot hold the pipeline past {@link RISK_SCAN_TIMEOUT_MS}. A network outside `withinBound` has
 * no scanner, so its requests are not scanned, as without a gateway.
 */
export function gatewayRiskScan({
  gateway,
  setTimer,
  withinBound,
}: {
  readonly gateway: { readonly url: string; readonly fetch: typeof globalThis.fetch };
  readonly setTimer: SetTimer;
  readonly withinBound: (network: string) => boolean;
}): (network: string) => RiskScanner | undefined {
  const scan = async (network: string, subject: RiskScanSubject): Promise<RiskScanOutcome> => {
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
  return (network) =>
    withinBound(network) ? async (subject) => scan(network, subject) : undefined;
}
