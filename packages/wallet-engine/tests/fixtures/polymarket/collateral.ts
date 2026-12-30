import { createPublicClient, custom, toHex } from "viem";

import { PUSD } from "../../../src/apps/polymarket/constants.ts";
import { derivePolymarketWallets } from "../../../src/apps/polymarket/wallets.ts";
import type { AppNetworks } from "../../../src/apps/types.ts";
import { pmChainCode } from "../../apps-helpers.ts";

export const NOW = 1_800_000_000_000;
export const HASH = `0x${"ab".repeat(32)}` as const;
export const ORDERS = "/data/wallet-open-orders";
export const spender = "0x1234567890123456789012345678901234567890";

export function collateralFixture(
  signer: `0x${string}`,
): ReturnType<typeof feeds> & { networks: AppNetworks } {
  const wallet = derivePolymarketWallets(signer).beacon;
  const deployed = (address: string, type: string) =>
    type === "WALLET" && address === wallet.toLowerCase();
  const code = pmChainCode(deployed, signer);
  const state = feeds(wallet, signer, deployed);
  const { node } = state;
  const client = createPublicClient({
    transport: custom(
      {
        request: async ({
          method,
          params: [arg, block],
        }: {
          method: string;
          params: unknown[];
        }) => {
          await Promise.resolve();
          switch (method) {
            case "eth_getCode":
              return code(String(arg));
            case "eth_chainId":
              return node.chain;
            case "eth_getBlockByNumber":
              if (arg === "latest" || arg === "0x123") {
                return { number: "0x123", hash: arg === "latest" ? HASH : node.canonical };
              }
              break;
            case "eth_call":
              if (
                typeof arg === "object" &&
                arg !== null &&
                "to" in arg &&
                arg.to === PUSD &&
                "data" in arg &&
                arg.data === `0x70a08231${wallet.slice(2).toLowerCase().padStart(64, "0")}`
              ) {
                node.calls.push(block);
                if (node.error !== undefined) {
                  throw node.error;
                }
                return toHex(block === "latest" ? node.latest : node.total, { size: 32 });
              }
              break;
            default:
              break;
          }
          throw new Error("unexpected collateral RPC");
        },
      },
      { retryCount: 0 },
    ),
  });
  return {
    ...state,
    networks: { client: () => client, independentClient: () => ({ kind: "not-needed" }) },
  };
}

function feeds(
  wallet: `0x${string}`,
  signer: `0x${string}`,
  deployed: (address: string, type: string) => boolean,
) {
  const ledger = {
    network: "eip155:137" as const,
    wallet,
    signer,
    blockHash: HASH,
    revision: 1,
    observedAt: NOW,
    signerChangedAt: NOW - 5000,
    status: "settled" as const,
  };
  const node: {
    total: bigint;
    latest: bigint;
    canonical: string;
    chain: string;
    calls: unknown[];
    error?: Error;
  } = {
    total: 10_000_000n,
    latest: 10_000_000n,
    canonical: HASH,
    chain: "0x89",
    calls: new Array<unknown>(),
  };
  const buy = {
    id: `0x${"11".repeat(32)}`,
    status: "LIVE",
    maker_address: wallet,
    signer: "0x9999999999999999999999999999999999999999",
    owner: "other-key",
    market: `0x${"22".repeat(32)}`,
    asset_id: "42",
    side: "BUY",
    price: "0.50",
    original_size: "6",
    size_matched: "0",
    order_type: "GTD",
    expiration: "1",
    created_at: 1,
  };
  const sell = {
    ...buy,
    id: `0x${"33".repeat(32)}`,
    market: `0x${"44".repeat(32)}`,
    signer,
    asset_id: "81",
    side: "SELL",
    original_size: "100",
  };
  const balance = { balance: "10000000", allowances: { [spender]: "0" } };
  const page = (data: Array<typeof buy>, next_cursor = "") => ({
    data,
    next_cursor,
    count: data.length,
    limit: 500,
  });
  const venue = {
    now: NOW,
    settlement: (): typeof ledger | undefined => ledger,
    page: (cursor: string | undefined): unknown =>
      cursor === undefined ? page([sell], "LTE=") : page([buy]),
    balance: (): unknown => balance,
  };
  return {
    node,
    ledger,
    buy,
    sell,
    balance,
    page,
    venue,
    deployed,
  };
}
