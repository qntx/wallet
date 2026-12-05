import { PrepareRefusedError } from "@qntx/wallet-engine";
import type { PendingRequest } from "@qntx/wallet-engine";

/** Every send-prepare refusal is a `PrepareRefusedError`; branch on `reason`, never the message. */
export async function sendOrExplainRefusal(
  prepare: () => Promise<PendingRequest>,
): Promise<PendingRequest | string> {
  try {
    return await prepare();
  } catch (error) {
    // before: error instanceof NftTransferError — the class is removed with NftRefusal
    if (error instanceof PrepareRefusedError) {
      switch (error.reason) {
        case "insufficient-funds":
          return "the balance does not cover the send and the fee";
        case "no-fee-quote":
          return "no fee quote — try again";
        case "input-frozen":
          return "a named input is frozen";
        default:
          return "the send cannot be prepared";
      }
    }
    throw error;
  }
}
