import { RequestEndedError } from "../spi.ts";
import type { AppFlow, AppGroup, AppRequests } from "../spi.ts";
import { PolymarketError } from "./errors.ts";
import { typedDataSignDocument } from "./orders.ts";
import type { PolymarketExchangeDomain, PolymarketOrderDraft } from "./orders.ts";
import { accountRef, batchTypedData } from "./relayer.ts";
import type { RelayerCall } from "./relayer.ts";
import { PRODUCTION_VENUE } from "./venue.ts";
import type { PolymarketVenue } from "./venue.ts";
import type { PolymarketAccount } from "./wallets.ts";

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const bad = (message = "review mismatch"): never => {
  throw new PolymarketError("invalid-input", message);
};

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
  assertActive?: AppFlow["assertActive"],
  venue: PolymarketVenue = PRODUCTION_VENUE,
): ReturnType<AppRequests["prepare"]> => {
  assertActive?.();
  const account = accountRef(group);
  const typedData =
    action.kind === "auth"
      ? action.typedData
      : action.kind === "batch"
        ? batchTypedData({ wallet, chainId: venue.chainId, ...action })
        : typedDataSignDocument(action.draft, action.domain);
  return requests.prepare(
    {
      method: "evm-sign",
      account: { ...account },
      network: venue.network,
      request: {
        kind: "evm.typed-data",
        account: { ...account },
        network: venue.network,
        typedData,
      },
    },
    (request) => {
      assertActive?.(request);
      const { display, account: selected, appTypedData } = request;
      const msg =
        "family" in display &&
        display.family === "evm" &&
        display.blind === undefined &&
        display.verifiability !== "opaque"
          ? display.message
          : undefined;
      if (
        request.network !== venue.network ||
        !appTypedData ||
        !eq(appTypedData.signer, signer) ||
        !("kind" in selected) ||
        selected.kind !== "hd" ||
        !("template" in selected) ||
        selected.template !== account.template ||
        selected.walletId !== account.walletId ||
        selected.groupIndex !== account.groupIndex ||
        msg?.kind !== "typed-data" ||
        msg.domain.chainId !== venue.chainId ||
        appTypedData.source !== typedData
      ) {
        bad();
        return;
      }
      const c = msg.polymarket;
      const ok =
        action.kind === "order"
          ? c?.kind === "order" &&
            c.wallet === "deposit-wallet" &&
            eq(c.maker, wallet) &&
            eq(c.exchange.address, action.domain.verifyingContract) &&
            c.exchange.version === action.domain.version
          : action.kind === "auth"
            ? c?.kind === "auth" &&
              eq(c.address, signer) &&
              c.nonce === "0" &&
              msg.data["timestamp"] === action.timestamp
            : c?.kind === "batch" &&
              eq(c.wallet, wallet) &&
              c.nonce === action.nonce.toString() &&
              c.deadline === action.deadline &&
              c.calls.length === action.calls.length;
      if (!ok) {
        bad();
      }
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
      throw new PolymarketError("unavailable", "malformed signature");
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
