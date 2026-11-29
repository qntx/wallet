/** The one resolution algorithm shared by CAL and offline bundles, with the token-lookup cap. */
import type { ChainSignRequest } from "../../protocol/chains.ts";
import type { LedgerDescriptors } from "../../protocol/hardware.ts";
import { resolveCalldata } from "./calldata.ts";
import { resolveTypedData } from "./typed-data.ts";
import { evmChainId } from "./util.ts";
import type { DescriptorLookup, Mode, TokenLookup } from "./util.ts";

const TRANSFER_OR_APPROVE = /^0x(?:a9059cbb|095ea7b3)/i;

/** The one token descriptor an EVM transfer/approve can use, when the request names one. */
const tokenNeed = (
  request: ChainSignRequest,
): { readonly chainId: number; readonly address: string } | undefined => {
  if (request.kind !== "evm.transaction" || request.tx.to === undefined) {
    return undefined;
  }
  if (!TRANSFER_OR_APPROVE.test(request.tx.data) || request.tx.data.length !== 138) {
    return undefined;
  }
  const chainId = evmChainId(request.network);
  return chainId === undefined ? undefined : { chainId, address: request.tx.to.toLowerCase() };
};

/**
 * Resolves a request against the lookup. Transport failures propagate — the caller logs them and
 * signs on the blind rule; only "no data" or an entry of the wrong shape yields undefined.
 */
export const resolveDescriptors = async (
  request: ChainSignRequest,
  lookup: DescriptorLookup,
  mode: Mode,
): Promise<LedgerDescriptors | undefined> => {
  let tokenCalls = 0;
  const tokenLookup: TokenLookup = async (chainId, address) => {
    if (tokenCalls >= 4) {
      return [];
    }
    tokenCalls += 1;
    return lookup.tokens(chainId, address.toLowerCase());
  };
  const transfer = tokenNeed(request);
  if (transfer !== undefined) {
    const tokens = await tokenLookup(transfer.chainId, transfer.address);
    return tokens.length === 0 ? undefined : { tokens };
  }
  if (request.kind === "evm.typed-data") {
    return resolveTypedData(request, lookup, tokenLookup, mode);
  }
  if (request.kind === "evm.transaction") {
    return resolveCalldata(request, lookup, tokenLookup, mode);
  }
  return undefined;
};
