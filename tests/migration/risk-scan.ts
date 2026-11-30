import type { EngineOptions, PendingRequest, RiskFinding } from "@qntx/wallet-engine";

/** The scan is opt-in host configuration; leaving `riskScan` unset sends nothing to a vendor. */
export const scannedGateway = (url: string): NonNullable<EngineOptions["gateway"]> => ({
  url,
  riskScan: true,
});

/** The four service codes an exhaustive `switch` over `RiskFinding["code"]` now needs. */
// oxlint-disable-next-line typescript/consistent-return -- exhaustive switch, no fall-off
export function serviceRiskLabel(code: Extract<RiskFinding["code"], `risk-${string}`>): string {
  switch (code) {
    case "risk-service-malicious":
      return "The risk service flags this transaction as malicious";
    case "risk-service-flagged-address":
      return "The risk service flags an address in this transaction";
    case "risk-service-suspicious":
      return "The risk service finds this transaction suspicious";
    case "risk-unchecked":
      return "The risk service could not check this transaction";
  }
}

/**
 * The scan outcome for display. An `unsupported` subject adds no finding — the service does not
 * cover that network or request shape — so a host that wants to say so reads `riskScan` itself.
 */
export function riskScanNote(request: PendingRequest): string | undefined {
  const scan = request.riskScan;
  if (scan === undefined) {
    return undefined;
  }
  if (scan.status === "checked") {
    return `Checked by ${scan.provider}`;
  }
  return scan.reason === "unsupported" ? "Not covered by the risk service" : undefined;
}
