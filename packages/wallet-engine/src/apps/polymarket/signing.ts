import { RequestEndedError } from "../spi.ts";
import type { AppGroup, AppRequests } from "../spi.ts";
import { PolymarketError } from "./errors.ts";
import { orderMessage, typedDataSignDocument } from "./orders.ts";
import type { PolymarketExchangeDomain, PolymarketOrderDraft } from "./orders.ts";
import { accountRef, batchCalls, batchTypedData } from "./relayer.ts";
import type { RelayerCall } from "./relayer.ts";
import type { PolymarketAccount } from "./wallets.ts";

const NETWORK = "eip155:137";

export type OwnerAction =
  | {
      readonly kind: "order";
      readonly draft: PolymarketOrderDraft;
      readonly domain: PolymarketExchangeDomain;
    }
  | { readonly kind: "auth"; readonly typedData: string; readonly timestamp: string }
  | {
      readonly kind: "batch";
      readonly nonce: bigint;
      readonly deadline: number;
      readonly calls: ReadonlyArray<RelayerCall>;
    };

/** Bind both the signing key and the decoded operation before the host sees a prompt. */
export const prepareOwner = async (
  requests: Pick<AppRequests, "prepare">,
  group: AppGroup,
  { signer, wallet }: PolymarketAccount,
  action: OwnerAction,
): ReturnType<AppRequests["prepare"]> => {
  const account = accountRef(group);
  const typedData =
    action.kind === "auth"
      ? action.typedData
      : action.kind === "batch"
        ? batchTypedData({ wallet, ...action })
        : typedDataSignDocument(action.draft, action.domain);
  return requests.prepare(
    {
      method: "evm-sign",
      account: { ...account },
      network: NETWORK,
      request: { kind: "evm.typed-data", account: { ...account }, network: NETWORK, typedData },
    },
    (request) => {
      const { display, account: selected } = request;
      const message =
        "family" in display &&
        display.family === "evm" &&
        display.blind === undefined &&
        display.verifiability !== "opaque"
          ? display.message
          : undefined;
      if (
        request.network !== NETWORK ||
        request.signer?.toLowerCase() !== signer.toLowerCase() ||
        !("kind" in selected) ||
        selected.kind !== "hd" ||
        !("template" in selected) ||
        selected.template !== account.template ||
        selected.walletId !== account.walletId ||
        selected.groupIndex !== account.groupIndex ||
        message?.kind !== "typed-data" ||
        message.domain.chainId !== 137
      ) {
        throw new PolymarketError(
          "invalid-input",
          "the signing request does not match the selected Polygon account",
        );
      }
      const content = message.polymarket;
      // Compare every field of the frozen draft hashed by polymarketOrderId, including salt and
      // timestamp, which the order summary omits. The recognizer binds maker and signer to the envelope.
      if (
        action.kind === "order" &&
        content?.kind === "order" &&
        content.wallet === "deposit-wallet" &&
        content.maker.toLowerCase() === wallet.toLowerCase() &&
        content.exchange.address.toLowerCase() === action.domain.verifyingContract.toLowerCase() &&
        content.exchange.version === action.domain.version &&
        JSON.stringify(message.data["contents"]) === JSON.stringify(orderMessage(action.draft))
      ) {
        return;
      }
      if (
        action.kind === "auth" &&
        content?.kind === "auth" &&
        content.address.toLowerCase() === signer.toLowerCase() &&
        content.nonce === "0" &&
        message.data["timestamp"] === action.timestamp
      ) {
        return;
      }
      if (
        action.kind === "batch" &&
        content?.kind === "batch" &&
        content.wallet.toLowerCase() === wallet.toLowerCase() &&
        content.nonce === action.nonce.toString() &&
        content.deadline === action.deadline &&
        content.calls.length === action.calls.length &&
        JSON.stringify(message.data["calls"]) === JSON.stringify(batchCalls(action.calls))
      ) {
        return;
      }
      throw new PolymarketError("invalid-input", "the review does not match the Polymarket action");
    },
  );
};

export const ownerSignature = async (
  requests: Pick<AppRequests, "outcome">,
  id: string,
): Promise<Uint8Array> => {
  try {
    const result = await requests.outcome(id);
    if (!("kind" in result) || result.kind !== "evm.typed-data" || result.signature.length !== 65) {
      throw new PolymarketError(
        "unavailable",
        "the request resolved without a typed-data signature",
      );
    }
    return result.signature;
  } catch (error) {
    if (error instanceof RequestEndedError) {
      throw new PolymarketError("approval-rejected", `the request was ${error.stage}`, {
        cause: error,
      });
    }
    throw error;
  }
};
