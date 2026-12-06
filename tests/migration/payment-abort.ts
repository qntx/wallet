/**
 * Aborting payment resolution: `engine.payments.resolve` takes `{ signal }` as a second argument.
 * An already aborted signal rejects before any network fetch, and an abort while the LNURL fetch is
 * in flight rejects with the signal's reason rather than `PaymentError("network")`.
 */
import type { PaymentParse, WalletEngine } from "@qntx/wallet-engine";

export const resolvePayment = async (
  engine: WalletEngine,
  input: string,
  showPayment: (resolved: PaymentParse) => void,
  showResolutionError: (error: unknown) => void,
): Promise<void> => {
  const controller = new AbortController();
  try {
    const resolved = await engine.payments.resolve(input, { signal: controller.signal });
    showPayment(resolved);
  } catch (error) {
    if (!controller.signal.aborted) {
      showResolutionError(error);
    }
  }
};
