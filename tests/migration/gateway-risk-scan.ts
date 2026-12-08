import { gatewayRiskScan } from "@qntx/wallet-engine";
import type { RiskScanOutcome, RiskScanSubject, SetTimer } from "@qntx/wallet-engine";

/** `gatewayRiskScan` answers a scanner per network, `undefined` outside the gateway bound. */
export async function scanOnce(
  gateway: { readonly url: string; readonly fetch: typeof globalThis.fetch },
  setTimer: SetTimer,
  bound: ReadonlySet<string>,
  network: string,
  subject: RiskScanSubject,
): Promise<RiskScanOutcome | undefined> {
  const scannerFor = gatewayRiskScan({ gateway, setTimer, withinBound: (id) => bound.has(id) });
  // @ts-expect-error -- 0.17.0 scanned the network and the subject in one call
  void scannerFor(network, subject);
  return scannerFor(network)?.(subject);
}
