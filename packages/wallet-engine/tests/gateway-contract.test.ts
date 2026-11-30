import { describe, expect, it } from "vite-plus/test";
import * as z from "zod/mini";

import {
  BITCOIN_NETWORKS,
  TOKEN_LIST_MAX_ENTRIES,
  ESPLORA_ROUTES,
  EVM_RPC_METHODS,
  NETWORKS,
  RPC_BATCH_MAX,
  accepts,
  applyDiff,
  contains,
  decodeHashList,
  difference,
  encodeHashList,
  hashCount,
  hashList,
  union,
  SOLANA_RPC_METHODS,
  caip2,
  esploraBasePath,
  esploraGet,
  esploraPathAllowed,
  esploraPost,
  evmRpcRequest,
  gatewayError,
  health,
  clientId,
  networkById,
  networksPath,
  PHISHING_MAX_PATH_SEGMENTS,
  phishingCandidates,
  phishingHash,
  phishingKey,
  phishingList,
  phishingListResponse,
  priceHistory,
  priceHistoryPath,
  priceHistoryRequest,
  priceHistoryResponse,
  lidoYield,
  lidoYieldResponse,
  yieldPercent,
  rpc,
  rpcPath,
  rpcRequest,
  rpcResponse,
  servedNetworks,
  swapQuoteRequest,
  swapQuoteResponse,
  swapQuoteSolanaResponse,
  servedNetworksResponse,
  privateSend,
  privateSendRequest,
  privateStatus,
  privateStatusRequest,
  privateStatusResponse,
  privateSendPath,
  privateStatusPath,
  solanaRpcRequest,
  eligibilityResponse,
  tokenList,
  tokenListPath,
  tokenListResponse,
  NFT_DATA_URI_MAX,
  NFT_PAGE_MAX,
  NFT_URL_MAX,
  nftAddressFits,
  nftCollection,
  nftCollectionFits,
  nftCollectionPath,
  nftCollectionResponse,
  nftDetail,
  nftFloor,
  nftFloorPath,
  nftFloorResponse,
  nftItem,
  nftItemFits,
  nftItemPath,
  nftItemSchema,
  nftItems,
  nftItemsPath,
  nftPage,
  nftPageFits,
} from "../src/gateway/contract/index.ts";
import type { HashList, NftCollection, NftItem } from "../src/gateway/contract/index.ts";
import { listOf } from "./phishing-helpers.ts";

const call = (method: string, id: number | string | null = 1, params: unknown[] = []) => ({
  jsonrpc: "2.0" as const,
  id,
  method,
  params,
});
const ok = (schema: z.ZodMiniType, value: unknown): boolean => z.safeParse(schema, value).success;

const HASH = "ab".repeat(32);

const ADDRESS = "0x52908400098527886E0F7030069857D2E4169EE7";
const BLOCK_HASH = `0x${"ab".repeat(32)}`;
const STORAGE_KEY = `0x${"01".repeat(32)}`;
const PUBKEY = "So11111111111111111111111111111111111111112";
const PUBKEY2 = "11111111111111111111111111111111";
const SIGNATURE = "5".repeat(88);

/** Every method whose params may be omitted or `[]`. */
const EVM_NO_ARG: ReadonlySet<string> = new Set([
  "eth_blobBaseFee",
  "eth_blockNumber",
  "eth_chainId",
  "eth_gasPrice",
  "eth_maxPriorityFeePerGas",
  "net_version",
  "web3_clientVersion",
]);

const EVM_ACCEPTED: ReadonlyArray<readonly [string, unknown[]]> = [
  ["eth_getBalance", [ADDRESS]],
  ["eth_getBalance", [ADDRESS, "latest"]],
  ["eth_getBalance", [ADDRESS, "0x10"]],
  ["eth_getBalance", [ADDRESS, { blockHash: BLOCK_HASH }]],
  ["eth_getBalance", [ADDRESS, { blockHash: BLOCK_HASH, requireCanonical: true }]],
  ["eth_getBalance", [ADDRESS, { blockNumber: "0x10" }]],
  ["eth_getCode", [ADDRESS, "pending"]],
  ["eth_getTransactionCount", [ADDRESS, "safe"]],
  ["eth_getStorageAt", [ADDRESS, "0x0"]],
  ["eth_getStorageAt", [ADDRESS, STORAGE_KEY, "finalized"]],
  ["eth_getProof", [ADDRESS, [STORAGE_KEY], "latest"]],
  ["eth_getProof", [ADDRESS, ["0x1"], "0x20"]],
  ["eth_getBlockByHash", [BLOCK_HASH, true]],
  ["eth_getBlockByNumber", ["latest", false]],
  ["eth_getBlockByNumber", ["0x10", true]],
  ["eth_getBlockReceipts", ["0x10"]],
  ["eth_getBlockReceipts", [BLOCK_HASH]],
  ["eth_getBlockReceipts", [{ blockHash: BLOCK_HASH }]],
  ["eth_getBlockTransactionCountByHash", [BLOCK_HASH]],
  ["eth_getBlockTransactionCountByNumber", ["latest"]],
  ["eth_getTransactionByHash", [BLOCK_HASH]],
  ["eth_getTransactionReceipt", [BLOCK_HASH]],
  ["eth_getTransactionByBlockHashAndIndex", [BLOCK_HASH, "0x0"]],
  ["eth_getTransactionByBlockNumberAndIndex", ["latest", "0x0"]],
  ["eth_sendRawTransaction", ["0x02aabb"]],
  ["eth_sendRawTransaction", ["0x"]],
  ["eth_feeHistory", ["0x14", "latest", [10, 50, 90]]],
  ["eth_feeHistory", [4, "latest"]],
  ["eth_feeHistory", ["0x14", "latest", null]],
  ["eth_call", [{ to: ADDRESS, data: "0x" }]],
  ["eth_call", [{ to: ADDRESS }, "latest"]],
  ["eth_call", [{ to: ADDRESS }, "0x10", { [ADDRESS]: { balance: "0x1" } }]],
  ["eth_call", [{ to: null, data: "0x6000" }]],
  ["eth_estimateGas", [{ from: ADDRESS, to: ADDRESS, value: "0x1" }]],
  ["eth_estimateGas", [{ to: ADDRESS }, "pending"]],
  ["eth_createAccessList", [{ to: ADDRESS, data: "0x" }, "latest"]],
  ["eth_simulateV1", [{ blockStateCalls: [] }, "latest"]],
  ["eth_simulateV1", [{ blockStateCalls: [] }]],
  ["eth_getLogs", [{ address: ADDRESS }]],
];

const EVM_REFUSED: ReadonlyArray<readonly [string, unknown[]]> = [
  ["eth_getBalance", []],
  ["eth_getBalance", ["0xzz", "latest"]],
  ["eth_getBalance", [ADDRESS, "noon"]],
  ["eth_getStorageAt", [ADDRESS]],
  ["eth_getProof", [ADDRESS, [STORAGE_KEY]]],
  ["eth_getBlockByNumber", ["latest"]],
  ["eth_getBlockByNumber", [true, "latest"]],
  ["eth_getBlockByHash", [BLOCK_HASH]],
  ["eth_getBlockReceipts", []],
  ["eth_getTransactionByHash", ["0x1234"]],
  ["eth_getTransactionByBlockNumberAndIndex", ["latest"]],
  ["eth_sendRawTransaction", []],
  ["eth_sendRawTransaction", ["0x0"]],
  ["eth_sendRawTransaction", ["raw"]],
  ["eth_feeHistory", ["latest", [10]]],
  ["eth_feeHistory", [-1, "latest"]],
  ["eth_call", []],
  ["eth_call", [{ to: "0xzz" }]],
  ["eth_call", [{ from: "0xzz" }]],
  ["eth_call", ["0x1234"]],
  ["eth_simulateV1", []],
  ["eth_chainId", ["extra"]],
  ["eth_blockNumber", [1]],
];

const SOLANA_ACCEPTED: ReadonlyArray<readonly [string, unknown[]]> = [
  ["getAccountInfo", [PUBKEY]],
  ["getAccountInfo", [PUBKEY, { encoding: "base64", commitment: "confirmed" }]],
  ["getAccountInfo", [PUBKEY, { encoding: "jsonParsed" }]],
  ["getBalance", [PUBKEY, { commitment: "confirmed" }]],
  ["getBlockHeight", [{ commitment: "confirmed" }]],
  ["getBlockTime", [500]],
  ["getEpochInfo", []],
  ["getEpochInfo", [{ commitment: "confirmed" }]],
  ["getFeeForMessage", ["AQID"]],
  ["getFirstAvailableBlock", []],
  ["getGenesisHash", []],
  ["getInflationRate", []],
  ["getLatestBlockhash", [{ commitment: "confirmed" }]],
  ["getMinimumBalanceForRentExemption", [250]],
  ["getMultipleAccounts", [[PUBKEY, PUBKEY2], { encoding: "base64", commitment: "confirmed" }]],
  ["getMultipleAccounts", [Array.from({ length: 100 }, () => PUBKEY)]],
  ["getRecentPrioritizationFees", [[PUBKEY, PUBKEY2]]],
  ["getRecentPrioritizationFees", [Array.from({ length: 128 }, () => PUBKEY)]],
  ["getSignatureStatuses", [[SIGNATURE], { searchTransactionHistory: true }]],
  ["getSignatureStatuses", [Array.from({ length: 256 }, () => SIGNATURE)]],
  ["getSignaturesForAddress", [PUBKEY, { limit: 1 }]],
  ["getSlot", []],
  ["getSlot", [{ commitment: "confirmed" }]],
  ["getStakeMinimumDelegation", [{ commitment: "confirmed" }]],
  ["getSupply", [{ excludeNonCirculatingAccountsList: true }]],
  ["getTokenAccountBalance", [PUBKEY]],
  ["getTokenAccountsByOwner", [PUBKEY, { mint: PUBKEY2 }, { encoding: "jsonParsed" }]],
  ["getTokenAccountsByOwner", [PUBKEY, { programId: PUBKEY2 }, { encoding: "jsonParsed" }]],
  ["getTokenSupply", [PUBKEY, { commitment: "confirmed" }]],
  ["getTransaction", [SIGNATURE]],
  ["getTransaction", [SIGNATURE, { encoding: "json", maxSupportedTransactionVersion: 0 }]],
  ["getVersion", []],
  ["getVoteAccounts", []],
  ["getVoteAccounts", [{ commitment: "confirmed" }]],
  ["isBlockhashValid", [PUBKEY, { commitment: "confirmed" }]],
  [
    "sendTransaction",
    [
      "AQID",
      { encoding: "base64", skipPreflight: false, maxRetries: 0, preflightCommitment: "confirmed" },
    ],
  ],
  [
    "simulateTransaction",
    [
      "AQID",
      {
        encoding: "base64",
        sigVerify: false,
        replaceRecentBlockhash: false,
        commitment: "confirmed",
      },
    ],
  ],
];

const SOLANA_REFUSED: ReadonlyArray<readonly [string, unknown[]]> = [
  ["getAccountInfo", []],
  ["getAccountInfo", ["0x1234"]],
  ["getAccountInfo", ["not-a-key!"]],
  ["getBalance", [PUBKEY, "latest"]],
  ["getBlockHeight", ["latest"]],
  ["getBlockTime", []],
  ["getBlockTime", ["500"]],
  ["getFeeForMessage", []],
  ["getFirstAvailableBlock", [1]],
  ["getMinimumBalanceForRentExemption", ["250"]],
  ["getMultipleAccounts", [[]]],
  ["getMultipleAccounts", [Array.from({ length: 101 }, () => PUBKEY)]],
  ["getRecentPrioritizationFees", [Array.from({ length: 129 }, () => PUBKEY)]],
  ["getSignatureStatuses", [[PUBKEY]]],
  ["getSignatureStatuses", [Array.from({ length: 257 }, () => SIGNATURE)]],
  ["getTokenAccountsByOwner", [PUBKEY, { program: PUBKEY2 }]],
  ["getTokenAccountsByOwner", [PUBKEY, { mint: "0x1234" }]],
  ["getTransaction", [PUBKEY]],
  ["getVersion", [{}]],
  ["getGenesisHash", [1]],
  ["sendTransaction", []],
  ["sendTransaction", [""]],
  ["simulateTransaction", [123]],
];

describe("primitives", () => {
  it("clientId is 32 lowercase hex characters", () => {
    expect(ok(clientId, "0123456789abcdef0123456789abcdef")).toBe(true);
    expect(ok(clientId, "0123456789ABCDEF0123456789ABCDEF")).toBe(false);
    expect(ok(clientId, "0123456789abcdef")).toBe(false);
    expect(ok(clientId, "g".repeat(32))).toBe(false);
    expect(ok(clientId, undefined)).toBe(false);
  });

  it("caip2 accepts every registry network and rejects malformed ids", () => {
    for (const n of [...NETWORKS, ...BITCOIN_NETWORKS]) {
      expect(ok(caip2, n.id)).toBe(true);
    }
    for (const bad of ["", "eip155", "eip155:", ":1", "EIP155:1", "eip155:1/2", "a:b c"]) {
      expect(ok(caip2, bad)).toBe(false);
    }
  });

  it("gatewayError carries one known code", () => {
    expect(ok(gatewayError, { error: "unavailable" })).toBe(true);
    expect(ok(gatewayError, { error: "boom" })).toBe(false);
    expect(ok(gatewayError, {})).toBe(false);
  });

  it("networks come from the engine registry", () => {
    expect(networkById("eip155:11155111")?.name).toBe("Sepolia");
  });
});

describe("health", () => {
  it("responds with a literal ok", () => {
    expect(health.method).toBe("GET");
    expect(ok(health.response, { status: "ok" })).toBe(true);
    expect(ok(health.response, { status: "down" })).toBe(false);
  });
});

describe("price history", () => {
  const asset = "eip155:1/slip44:60";
  const point = (at: number, price = "1700.5") => ({ at, price });
  const okBody = {
    asset,
    currency: "usd",
    range: "1d",
    status: "ok",
    points: [point(1000), point(2000, "1701")],
  };

  it("accepts the request and every range", () => {
    for (const range of ["1d", "1w", "1m", "1y"]) {
      expect(ok(priceHistoryRequest, { asset, currency: "usd", range })).toBe(true);
    }
    expect(priceHistory.method).toBe("POST");
    expect(priceHistoryPath("evm")).toBe("/v1/prices/evm/history");
    expect(ok(priceHistoryRequest, { asset, currency: "usd", range: "max" })).toBe(false);
    expect(ok(priceHistoryRequest, { asset, currency: "usd", range: "1d", extra: 1 })).toBe(false);
  });

  it("accepts ok, missing and unsupported answers", () => {
    expect(ok(priceHistoryResponse, okBody)).toBe(true);
    expect(
      ok(priceHistoryResponse, { asset, currency: "usd", range: "1d", status: "missing" }),
    ).toBe(true);
    expect(
      ok(priceHistoryResponse, { asset, currency: "usd", range: "1d", status: "unsupported" }),
    ).toBe(true);
  });

  it("requires strictly increasing points", () => {
    expect(
      ok(priceHistoryResponse, { ...okBody, points: [point(1000), point(1000), point(2000)] }),
    ).toBe(false);
    expect(ok(priceHistoryResponse, { ...okBody, points: [point(2000), point(1000)] })).toBe(false);
  });

  it("bounds a series at 2 through 1000 points", () => {
    expect(ok(priceHistoryResponse, { ...okBody, points: [point(1000)] })).toBe(false);
    expect(
      ok(priceHistoryResponse, {
        ...okBody,
        points: Array.from({ length: 1000 }, (_v, index) => point(index + 1)),
      }),
    ).toBe(true);
    expect(
      ok(priceHistoryResponse, {
        ...okBody,
        points: Array.from({ length: 1001 }, (_v, index) => point(index + 1)),
      }),
    ).toBe(false);
  });

  it("rejects malformed points and loose answer objects", () => {
    expect(ok(priceHistoryResponse, { ...okBody, points: [point(0), point(1)] })).toBe(false);
    expect(ok(priceHistoryResponse, { ...okBody, points: [point(1, "0"), point(2)] })).toBe(false);
    expect(ok(priceHistoryResponse, { ...okBody, extra: true })).toBe(false);
    expect(ok(priceHistoryResponse, { ...okBody, status: "unavailable" })).toBe(false);
  });
});

describe("lido yield", () => {
  it("bounds yieldPercent to 0.00 through 99.99 with exactly two decimals", () => {
    for (const value of ["0.00", "0.01", "2.31", "99.99"]) {
      expect(ok(yieldPercent, value)).toBe(true);
    }
    for (const value of ["100.00", "2.3", "2.312", "00.10", "-1.00", 2.31]) {
      expect(ok(yieldPercent, value)).toBe(false);
    }
  });

  it("rejects a zero Lido APR and accepts the service endpoint answer", () => {
    expect(lidoYield.method).toBe("GET");
    expect(lidoYield.path).toBe("/v1/yields/lido");
    expect(ok(lidoYieldResponse, { apr: "2.31", at: 1795954919000 })).toBe(true);
    expect(ok(lidoYieldResponse, { apr: "0.00", at: 1795954919000 })).toBe(false);
    expect(ok(lidoYieldResponse, { apr: "2.31", at: 1795954919000, extra: 1 })).toBe(false);
  });
});

describe("rpc requests", () => {
  it("accepts a single call and a batch up to the cap", () => {
    expect(ok(rpcRequest, call("anything"))).toBe(true);
    expect(ok(rpcRequest, [call("a"), call("b", "x"), call("c", 3)])).toBe(true);
    expect(
      ok(
        rpcRequest,
        Array.from({ length: RPC_BATCH_MAX }, () => call("a")),
      ),
    ).toBe(true);
  });

  it("accepts int and short-string request ids, rejects the rest", () => {
    expect(ok(rpcRequest, call("a", 0))).toBe(true);
    expect(ok(rpcRequest, call("a", "req-42"))).toBe(true);
    expect(ok(rpcRequest, call("a", "x".repeat(64)))).toBe(true);
    for (const id of [null, 1.5, "x".repeat(65), true, {}]) {
      expect(ok(rpcRequest, { jsonrpc: "2.0", id, method: "a", params: [] })).toBe(false);
    }
    // Error responses legitimately answer with `id: null` — that id is response-only.
    expect(
      ok(rpcResponse, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "x" } }),
    ).toBe(true);
  });

  it("rejects empty batches, oversized batches and malformed calls", () => {
    expect(ok(rpcRequest, [])).toBe(false);
    expect(
      ok(
        rpcRequest,
        Array.from({ length: RPC_BATCH_MAX + 1 }, () => call("a")),
      ),
    ).toBe(false);
    expect(ok(rpcRequest, { ...call("a"), jsonrpc: "1.0" })).toBe(false);
    expect(ok(rpcRequest, { jsonrpc: "2.0", method: "a" })).toBe(false);
    expect(ok(rpcRequest, { ...call("a"), params: "nope" })).toBe(false);
    expect(ok(rpcRequest, "text")).toBe(false);
  });

  it("evm allow-list: no-arg methods take omitted or empty params", () => {
    for (const m of EVM_RPC_METHODS.filter((method) => EVM_NO_ARG.has(method))) {
      expect(ok(evmRpcRequest, call(m))).toBe(true);
      expect(ok(evmRpcRequest, { jsonrpc: "2.0", id: 1, method: m })).toBe(true);
    }
    expect(EVM_RPC_METHODS).toContain("eth_sendRawTransaction");
    expect(EVM_RPC_METHODS).toContain("eth_simulateV1");
  });

  it.each(EVM_ACCEPTED)("accepts %s params %j", (method, params) => {
    expect(ok(evmRpcRequest, call(method, 1, params))).toBe(true);
  });

  it.each(EVM_REFUSED)("rejects %s params %j", (method, params) => {
    expect(ok(evmRpcRequest, call(method, 1, params))).toBe(false);
  });

  it("rejects signing, admin and unknown evm methods whatever the params", () => {
    for (const m of [
      "eth_sign",
      "personal_sign",
      "eth_signTypedData",
      "eth_signTypedData_v4",
      "eth_sendTransaction",
      "eth_signTransaction",
      "eth_accounts",
      "eth_newFilter",
      "eth_subscribe",
      "admin_peers",
      "debug_traceTransaction",
      "txpool_content",
      "miner_start",
      "getBalance",
      "eth_*",
      "",
    ]) {
      expect(ok(evmRpcRequest, call(m))).toBe(false);
    }
  });

  it("the param matrices cover every allow-listed method", () => {
    expect(new Set([...EVM_ACCEPTED.map(([m]) => m), ...EVM_NO_ARG])).toStrictEqual(
      new Set(EVM_RPC_METHODS),
    );
    expect(new Set(SOLANA_ACCEPTED.map(([m]) => m))).toStrictEqual(new Set(SOLANA_RPC_METHODS));
  });

  it.each(SOLANA_ACCEPTED)("accepts %s params %j", (method, params) => {
    expect(ok(solanaRpcRequest, call(method, 1, params))).toBe(true);
  });

  it.each(SOLANA_REFUSED)("rejects %s params %j", (method, params) => {
    expect(ok(solanaRpcRequest, call(method, 1, params))).toBe(false);
  });

  it("rejects unlisted solana methods whatever the params", () => {
    for (const m of [
      "requestAirdrop",
      "getProgramAccounts",
      "eth_chainId",
      "getBalances",
      "sendBundle",
      "get",
    ]) {
      expect(ok(solanaRpcRequest, call(m))).toBe(false);
    }
    expect(SOLANA_RPC_METHODS).toContain("sendTransaction");
  });

  it("one forbidden call rejects the whole batch", () => {
    expect(ok(evmRpcRequest, [call("eth_chainId"), call("eth_sign")])).toBe(false);
    expect(ok(solanaRpcRequest, [call("getSlot"), call("requestAirdrop")])).toBe(false);
  });

  it("allow-lists contain no wildcards or duplicates", () => {
    for (const list of [EVM_RPC_METHODS, SOLANA_RPC_METHODS]) {
      expect(new Set(list).size).toBe(list.length);
      for (const m of list) {
        expect(m).toMatch(/^[A-Za-z0-9_]+$/);
      }
    }
  });
});

describe("rpc responses", () => {
  it("accepts results, errors and batches of both", () => {
    expect(ok(rpcResponse, { jsonrpc: "2.0", id: 1, result: "0x1" })).toBe(true);
    expect(ok(rpcResponse, { jsonrpc: "2.0", id: 1, result: null })).toBe(true);
    expect(
      ok(rpcResponse, { jsonrpc: "2.0", id: "a", error: { code: -32000, message: "x" } }),
    ).toBe(true);
    expect(
      ok(rpcResponse, [
        { jsonrpc: "2.0", id: 1, result: 1 },
        { jsonrpc: "2.0", id: 2, error: { code: 3, message: "m", data: { a: 1 } } },
      ]),
    ).toBe(true);
    expect(rpc.path).toBe("/v1/rpc/:caip2");
  });

  it("rejects bodies that are neither", () => {
    expect(ok(rpcResponse, { jsonrpc: "2.0", id: 1 })).toBe(false);
    expect(ok(rpcResponse, { jsonrpc: "2.0", id: 1, error: { code: 1.5, message: "x" } })).toBe(
      false,
    );
    expect(ok(rpcResponse, { id: 1, result: 1 })).toBe(false);
    expect(ok(rpcResponse, "<html>")).toBe(false);
  });
});

describe("esplora allow-list", () => {
  it("passes exactly the engine's read surface plus broadcast posts", () => {
    for (const path of [
      "/block-height/0",
      "/block-height/123456",
      "/blocks/tip/height",
      "/fee-estimates",
      `/scripthash/${HASH}/txs`,
      `/scripthash/${HASH}/utxo`,
      `/tx/${HASH}`,
      `/tx/${HASH}/hex`,
      `/tx/${HASH}/outspends`,
    ]) {
      expect(esploraPathAllowed("GET", path)).toBe(true);
    }
    expect(esploraPathAllowed("POST", "/tx")).toBe(true);
    expect(esploraPathAllowed("POST", "/txs/package")).toBe(true);
    expect(ESPLORA_ROUTES).toHaveLength(11);
  });

  it("rejects other paths, verbs, traversal and malformed hashes", () => {
    for (const path of [
      "/",
      "/blocks",
      "/block-height/abc",
      "/block-height/0/extra",
      "/address/bc1qxyz/txs",
      `/scripthash/${HASH}`,
      `/scripthash/${HASH}/txs/chain`,
      `/scripthash/${"AB".repeat(32)}/txs`,
      `/scripthash/${"ab".repeat(31)}/txs`,
      `/tx/${HASH}/status`,
      `/tx/${HASH}/raw`,
      `/tx/${HASH}/hex/`,
      `/../tx/${HASH}/hex`,
      `/tx/${HASH}/hex?x=1`,
      "/tx",
      "/mempool",
    ]) {
      expect(esploraPathAllowed("GET", path)).toBe(false);
    }
    expect(esploraPathAllowed("POST", `/tx/${HASH}/hex`)).toBe(false);
    expect(esploraPathAllowed("POST", "/fee-estimates")).toBe(false);
    expect(esploraPathAllowed("GET", "/txs/package")).toBe(false);
    expect(esploraPathAllowed("GET", "/tx/")).toBe(false);
    expect(esploraPathAllowed("DELETE", "/tx")).toBe(false);
  });
});

describe("private broadcast contract", () => {
  it("accepts exactly one eth_sendRawTransaction call", () => {
    const body = {
      jsonrpc: "2.0",
      id: 1,
      method: "eth_sendRawTransaction",
      params: [`0x${"ab".repeat(64)}`],
    };
    expect(ok(privateSendRequest, body)).toBe(true);
    expect(privateSend.method).toBe("POST");
    expect(privateSend.path).toBe("/v1/private/:caip2/send");
    expect(privateSendPath("eip155:1")).toBe("/v1/private/eip155:1/send");
  });

  it("rejects batches, other methods and malformed raw transactions", () => {
    const body = {
      jsonrpc: "2.0",
      id: 1,
      method: "eth_sendRawTransaction",
      params: [`0x${"ab".repeat(64)}`],
    };
    expect(ok(privateSendRequest, [body])).toBe(false);
    expect(ok(privateSendRequest, { ...body, method: "eth_chainId" })).toBe(false);
    expect(ok(privateSendRequest, { ...body, params: ["0x123"] })).toBe(false);
    expect(ok(privateSendRequest, { ...body, extra: true })).toBe(false);
  });

  it("validates status requests and answers", () => {
    const hash = `0x${"ab".repeat(32)}`;
    expect(ok(privateStatusRequest, { hash })).toBe(true);
    expect(ok(privateStatusRequest, { hash, relay: "flashbots" })).toBe(true);
    expect(ok(privateStatusRequest, { hash, relay: "FLASHBOTS" })).toBe(false);
    expect(ok(privateStatusRequest, { hash, extra: 1 })).toBe(false);
    for (const status of ["pending", "included", "failed", "cancelled", "unknown"]) {
      expect(ok(privateStatusResponse, { status })).toBe(true);
    }
    expect(ok(privateStatusResponse, { status: "PENDING" })).toBe(false);
    expect(privateStatus.method).toBe("POST");
    expect(privateStatusPath("eip155:1")).toBe("/v1/private/eip155:1/status");
  });
});

describe("served networks", () => {
  it("answers with a list of CAIP-2 ids", () => {
    expect(servedNetworks.method).toBe("GET");
    expect(ok(servedNetworksResponse, { networks: [], private: [] })).toBe(true);
    expect(
      ok(servedNetworksResponse, {
        networks: ["eip155:1", "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"],
        private: ["eip155:1"],
      }),
    ).toBe(true);
  });

  it("rejects malformed answers", () => {
    expect(ok(servedNetworksResponse, {})).toBe(false);
    expect(ok(servedNetworksResponse, { networks: "eip155:1", private: [] })).toBe(false);
    expect(ok(servedNetworksResponse, { networks: [], private: "eip155:1" })).toBe(false);
    expect(ok(servedNetworksResponse, { networks: [], private: ["not a caip2"] })).toBe(false);
    expect(ok(servedNetworksResponse, { networks: ["not a caip2"] })).toBe(false);
    expect(ok(servedNetworksResponse, ["eip155:1"])).toBe(false);
  });
});

describe("path helpers", () => {
  it("match the endpoint templates", () => {
    const id = "eip155:11155111";
    expect(rpcPath(id)).toBe("/v1/rpc/eip155:11155111");
    expect(privateSendPath(id)).toBe("/v1/private/eip155:11155111/send");
    expect(privateStatusPath(id)).toBe("/v1/private/eip155:11155111/status");
    expect(rpc.path.replace(":caip2", id)).toBe(rpcPath(id));
    expect(esploraBasePath("bip122:00000008819873e925422c1ff0f99f7c")).toBe(
      "/v1/esplora/bip122:00000008819873e925422c1ff0f99f7c",
    );
    expect(`${esploraBasePath(id)}/*`).toBe(esploraGet.path.replace(":caip2", id));
    expect(esploraPost.path.replace(":caip2", id)).toBe(`${esploraBasePath(id)}/tx`);
    expect(networksPath).toBe(servedNetworks.path);
    expect(networksPath).toBe("/v1/networks");
  });
});

describe("phishing list contract", () => {
  it.each([
    ["Example.COM", "example.com"],
    ["  example.com  ", "example.com"],
    ["*.example.com", "example.com"],
    ["example.com.", "example.com"],
    ["example.com/", "example.com"],
    ["bücher.example", "xn--bcher-kva.example"],
    ["coinbase_prologin1.godaddysites.com", "coinbase_prologin1.godaddysites.com"],
    [
      "sites.google.com/view/launch-trezor-desktop-app",
      "sites.google.com/view/launch-trezor-desktop-app",
    ],
    ["Sites.Google.com/View/Case/", "sites.google.com/View/Case"],
    ["a.com//b///c", "a.com/b/c"],
  ])("normalizes %s to %s", (entry, key) => {
    expect(phishingKey(entry)).toBe(key);
  });

  it.each([
    "https://example.com",
    "http://example.com",
    "example.com:8080",
    "example.com:443/path",
    "example.com?x=1",
    "example.com/path?x=1",
    "example.com#top",
    "user@example.com",
    "exa mple.com",
    String.raw`example.com\path`,
    "localhost",
    "",
    "*.",
    "a..com",
    `example.com/${Array.from({ length: PHISHING_MAX_PATH_SEGMENTS + 1 }, () => "s").join("/")}`,
  ])("drops the entry %j", (entry) => {
    expect(phishingKey(entry)).toBeUndefined();
  });

  it("keeps a path of exactly the segment limit", () => {
    const path = Array.from({ length: PHISHING_MAX_PATH_SEGMENTS }, () => "s").join("/");
    expect(phishingKey(`example.com/${path}`)).toBe(`example.com/${path}`);
  });

  it("hashes to the first 8 bytes of SHA-256 over the key", () => {
    expect(phishingHash("example.com")).toStrictEqual(
      Uint8Array.from([0xa3, 0x79, 0xa6, 0xf6, 0xee, 0xaf, 0xb9, 0xa5]),
    );
    expect(phishingHash("sites.google.com/view/launch-trezor-desktop-app")).toStrictEqual(
      Uint8Array.from([0x7b, 0x65, 0x7d, 0xc5, 0x38, 0x28, 0x1f, 0xe9]),
    );
  });

  it("lists candidates from the deepest path to the registrable parents", () => {
    expect(phishingCandidates("https://Sites.Google.com/view/x/y?q=1#f")).toStrictEqual([
      "sites.google.com/view/x/y",
      "sites.google.com/view/x",
      "sites.google.com/view",
      "sites.google.com",
      "google.com",
    ]);
    expect(phishingCandidates("https://a.b.example.co.uk./")).toStrictEqual([
      "a.b.example.co.uk",
      "b.example.co.uk",
      "example.co.uk",
      "co.uk",
    ]);
    expect(phishingCandidates("http://example.com")).toStrictEqual(["example.com"]);
  });

  it("caps candidate paths at the segment limit", () => {
    const segments = Array.from(
      { length: PHISHING_MAX_PATH_SEGMENTS + 3 },
      (_, i) => `s${String(i)}`,
    );
    const candidates = phishingCandidates(`https://example.com/${segments.join("/")}`);
    expect(candidates[0]).toBe(
      `example.com/${segments.slice(0, PHISHING_MAX_PATH_SEGMENTS).join("/")}`,
    );
    expect(candidates).toHaveLength(PHISHING_MAX_PATH_SEGMENTS + 1);
  });

  it("gives an IP address only its full host", () => {
    expect(phishingCandidates("http://192.168.1.10/login")).toStrictEqual(["192.168.1.10"]);
    expect(phishingCandidates("http://[2001:db8::1]/login")).toStrictEqual(["[2001:db8::1]"]);
  });

  it.each(["ftp://example.com", "file:///etc/hosts", "data:text/html,x", "not a url", ""])(
    "gives %j no candidates",
    (url) => {
      expect(phishingCandidates(url)).toStrictEqual([]);
    },
  );

  it("accepts the three response kinds and rejects malformed ones", () => {
    const hashes = "AAAAAAAAAAA=";
    const delta = { add: hashes, remove: "" };
    for (const body of [
      { kind: "current", version: 1 },
      { kind: "diff", from: 1, version: 2, deny: delta, allow: delta },
      { kind: "snapshot", version: 2, deny: hashes, allow: "" },
    ]) {
      expect(accepts(phishingListResponse, body)).toBe(true);
    }
    for (const body of [
      { kind: "current" },
      { kind: "current", version: -1 },
      { kind: "current", version: 1.5 },
      { kind: "snapshot", version: 1, deny: "not base64!", allow: "" },
      { kind: "diff", from: 1, version: 2, deny: delta },
      { kind: "other", version: 1 },
    ]) {
      expect(accepts(phishingListResponse, body)).toBe(false);
    }
  });

  it("takes an optional decimal since", () => {
    expect(accepts(phishingList.request, {})).toBe(true);
    expect(accepts(phishingList.request, { since: "1700000000000" })).toBe(true);
    for (const since of ["", "-1", "1.5", "abc", "1234567890123456"]) {
      expect(accepts(phishingList.request, { since })).toBe(false);
    }
  });
});

const keysIn = (list: HashList, candidates: ReadonlyArray<string>): string[] =>
  candidates.filter((key) => contains(list, phishingHash(key)));

describe("hash lists", () => {
  it("round-trips a sorted list through base64", () => {
    const list = listOf(["a.com", "b.com", "c.com"]);
    expect(decodeHashList(encodeHashList(list))).toStrictEqual(list);
  });

  it("treats the empty string as an empty list", () => {
    expect(decodeHashList("")).toStrictEqual(new Uint8Array());
    expect(contains(new Uint8Array(), phishingHash("a.com"))).toBe(false);
  });

  it("rejects a length that is not a multiple of 8", () => {
    expect(decodeHashList(encodeHashList(new Uint8Array(12)))).toBeUndefined();
    expect(decodeHashList(encodeHashList(new Uint8Array([1, 2, 3])))).toBeUndefined();
  });

  it("rejects unsorted, duplicated and non-base64 input", () => {
    const sorted = listOf(["a.com", "b.com"]);
    const swapped = new Uint8Array([...sorted.subarray(8), ...sorted.subarray(0, 8)]);
    const duplicated = new Uint8Array([...sorted.subarray(0, 8), ...sorted.subarray(0, 8)]);
    expect(decodeHashList(encodeHashList(swapped))).toBeUndefined();
    expect(decodeHashList(encodeHashList(duplicated))).toBeUndefined();
    expect(decodeHashList("not base64!")).toBeUndefined();
  });

  it("finds exactly the members", () => {
    const keys = Array.from({ length: 200 }, (_, i) => `host${String(i)}.com`);
    const list = listOf(keys);
    expect(keysIn(list, keys)).toHaveLength(200);
    expect(keysIn(list, ["other.com", "host200.com", "host.com"])).toStrictEqual([]);
  });

  it("applies a diff as (list - remove) + add, keeping order", () => {
    const list = listOf(["a.com", "b.com", "c.com"]);
    const next = applyDiff(list, listOf(["d.com", "b.com"]), listOf(["a.com", "missing.com"]));
    expect(next).toStrictEqual(listOf(["b.com", "c.com", "d.com"]));
    expect(decodeHashList(encodeHashList(next))).toStrictEqual(next);
  });

  it("builds a sorted, deduplicated set from any order", () => {
    const hashes = ["c.com", "a.com", "b.com", "a.com"].map((key) => phishingHash(key));
    const list = hashList(hashes);
    expect(list).toHaveLength(24);
    expect(hashCount(list)).toBe(3);
    expect(decodeHashList(encodeHashList(list))).toStrictEqual(list);
    expect(hashList([])).toStrictEqual(new Uint8Array());
  });

  it("takes the union of two sets", () => {
    expect(union(listOf(["a.com", "b.com"]), listOf(["b.com", "c.com"]))).toStrictEqual(
      listOf(["a.com", "b.com", "c.com"]),
    );
    expect(union(listOf(["a.com"]), new Uint8Array())).toStrictEqual(listOf(["a.com"]));
  });

  it("takes the difference of two sets", () => {
    expect(
      difference(listOf(["a.com", "b.com", "c.com"]), listOf(["b.com", "x.com"])),
    ).toStrictEqual(listOf(["a.com", "c.com"]));
    expect(difference(listOf(["a.com"]), listOf(["a.com"]))).toStrictEqual(new Uint8Array());
    expect(difference(new Uint8Array(), listOf(["a.com"]))).toStrictEqual(new Uint8Array());
  });

  it("applies empty diffs as the identity", () => {
    const list = listOf(["a.com"]);
    expect(applyDiff(list, new Uint8Array(), new Uint8Array())).toStrictEqual(list);
    expect(applyDiff(new Uint8Array(), listOf(["a.com"]), new Uint8Array())).toStrictEqual(list);
  });
});

const hexOf = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

/** The pre-fast-path normalization: every entry through `new URL`. */
function referenceKey(entry: string): string | undefined {
  let raw = entry.trim();
  if (raw.startsWith("*.")) {
    raw = raw.slice(2);
  }
  if (raw === "" || /:\/\/|[?#@\\\s]/.test(raw)) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(`https://${raw}`);
  } catch {
    return undefined;
  }
  if ((raw.split("/")[0] ?? "").includes(":")) {
    return undefined;
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const labels = host.split(".");
  if (host.length > 253 || labels.length < 2 || labels.includes("")) {
    return undefined;
  }
  const segments = url.pathname.split("/").filter((segment) => segment !== "");
  if (segments.length === 0) {
    return host;
  }
  return segments.length > PHISHING_MAX_PATH_SEGMENTS ? undefined : `${host}/${segments.join("/")}`;
}

function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) % 4_294_967_296;
    return Math.abs(state) / 4_294_967_296;
  };
}

describe("phishingKey fast path", () => {
  it("returns exactly what the URL parser path returns", () => {
    const random = seeded(7);
    const alphabet = "abcdeXYZ019-_.. :/*~xn";
    const pick = (): string => alphabet.charAt(Math.floor(random() * alphabet.length));
    const generated = Array.from({ length: 20_000 }, () =>
      Array.from({ length: 1 + Math.floor(random() * 24) }, pick).join(""),
    );
    const fixed = [
      "example.com",
      "a.b.c.example.co.uk",
      "example.com.",
      "EXAMPLE.com",
      "1.2.3.4",
      "1.2.3",
      "0x7f.1",
      "999.1.1.1",
      "a.1",
      "1.example",
      "xn--bcher-kva.example",
      "xn--zz.example",
      "-a-.com",
      "a_b.com",
      "a..com",
      ".com",
      "com",
      `${"x".repeat(250)}.com`,
      `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(63)}.com`,
      "tld-with-hyphen.a-b",
      "coinbase_prologin1.godaddysites.com",
    ];
    const mismatches = [...fixed, ...generated].filter(
      (entry) => phishingKey(entry) !== referenceKey(entry),
    );
    expect(mismatches).toStrictEqual([]);
  });
});

function shuffle(items: Uint8Array[], random: () => number): void {
  for (let i = items.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    const swap = items[i]!;
    items[i] = items[j]!;
    items[j] = swap;
  }
}

describe("hashList at scale", () => {
  it("matches a naive sort-and-dedupe over a large shuffled input with duplicates", () => {
    const random = seeded(11);
    const count = 20_000;
    const hashes = Array.from({ length: count }, (_, i) => {
      const hash = new Uint8Array(8);
      for (let k = 0; k < 8; k += 1) {
        hash[k] = Math.floor(random() * 256);
      }
      // Force collisions on the high bytes so the radix passes see long equal runs.
      hash[0] = i % 7;
      hash[1] = i % 3;
      return hash;
    });
    const duplicated = [...hashes, ...hashes.filter((_, i) => i % 5 === 0)];
    shuffle(duplicated, random);
    const expected = [...new Set(duplicated.map(hexOf))].toSorted();
    const list = hashList(duplicated);
    expect(hashCount(list)).toBe(expected.length);
    expect(
      Array.from({ length: hashCount(list) }, (_, i) => hexOf(list.subarray(i * 8, i * 8 + 8))),
    ).toStrictEqual(expected);
    expect(decodeHashList(encodeHashList(list))).toStrictEqual(list);
  });
});

describe("swapQuote", () => {
  const AH = "0x0000000000001fF3684f28c67538d4D072C22734";
  const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
  const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
  const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
  const TAKER = "0x8f3796aa4dB3f47E0fE0D19f9c3c96a51aD5f0F8";

  it("a Jupiter response's slippage stays within 0-10000 bps", () => {
    const ix = { programId: "11111111111111111111111111111111", accounts: [], data: "" };
    const filled = {
      liquidity: true,
      provider: "jupiter",
      inputMint: "So11111111111111111111111111111111111111112",
      outputMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      inAmount: "1000",
      outAmount: "900",
      otherAmountThreshold: "890",
      slippageBps: 100,
      setup: [],
      swap: ix,
      cleanup: null,
      lookupTables: [],
    };
    expect(accepts(swapQuoteSolanaResponse, filled)).toBe(true);
    expect(accepts(swapQuoteSolanaResponse, { ...filled, slippageBps: 10_000 })).toBe(true);
    expect(accepts(swapQuoteSolanaResponse, { ...filled, slippageBps: 10_001 })).toBe(false);
    expect(accepts(swapQuoteSolanaResponse, { ...filled, slippageBps: -1 })).toBe(false);
  });

  it("validates the request: an eip155 network, hex tokens, a positive sellAmount, bps 1-5000", () => {
    const good = {
      network: "eip155:1",
      sellToken: USDC,
      buyToken: NATIVE,
      sellAmount: "1000000",
      taker: TAKER,
      slippageBps: 100,
    };
    expect(accepts(swapQuoteRequest, good)).toBe(true);
    expect(accepts(swapQuoteRequest, { ...good, network: "bip122:x" })).toBe(false);
    expect(accepts(swapQuoteRequest, { ...good, sellToken: "usdc" })).toBe(false);
    expect(accepts(swapQuoteRequest, { ...good, sellAmount: "0" })).toBe(false);
    expect(accepts(swapQuoteRequest, { ...good, slippageBps: 0 })).toBe(false);
    expect(accepts(swapQuoteRequest, { ...good, slippageBps: 5001 })).toBe(false);
    expect(accepts(swapQuoteRequest, { ...good, slippageBps: 1.5 })).toBe(false);
  });

  it("a filled response carries the exec calldata and the quote's terms", () => {
    const filled = {
      liquidity: true,
      provider: "0x",
      sellToken: USDC,
      buyToken: WETH,
      sellAmount: "1000000",
      buyAmount: "400000000000000",
      minBuyAmount: "380000000000000",
      allowanceTarget: AH,
      transaction: { to: AH, data: "0x2213bc0b00", value: "0", gas: "210000" },
      fees: { integrator: null, zeroEx: { token: USDC, amount: "500" } },
      blockNumber: "21000000",
    };
    expect(accepts(swapQuoteResponse, filled)).toBe(true);
    expect(accepts(swapQuoteResponse, { liquidity: false })).toBe(true);
    /* `transaction.gas` may be null; a non-hex address or a bad data string is rejected. */
    expect(
      accepts(swapQuoteResponse, {
        ...filled,
        transaction: { ...filled.transaction, gas: null },
      }),
    ).toBe(true);
    expect(
      accepts(swapQuoteResponse, { ...filled, transaction: { ...filled.transaction, data: "zz" } }),
    ).toBe(false);
    expect(accepts(swapQuoteResponse, { ...filled, allowanceTarget: "nope" })).toBe(false);
  });
});

describe("tokenListResponse", () => {
  const evmToken = (address: string, extra: Record<string, unknown> = {}) => ({
    address,
    symbol: "USDC",
    name: "USD Coin",
    decimals: 6,
    ...extra,
  });
  const doc = (tokens: unknown[] = [evmToken("0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48")]) => ({
    network: "eip155:1",
    version: 1,
    sources: ["uniswap"],
    tokens,
  });
  const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  const solAddress = (i: number): string => {
    let v = i + 1;
    let out = "";
    while (v > 0) {
      out = (BASE58[v % 58] ?? "1") + out;
      v = Math.floor(v / 58);
    }
    return `${"1".repeat(Math.max(0, 44 - out.length))}${out}`;
  };
  const solDoc = (tokens: unknown[]) => ({
    network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    version: 1,
    sources: ["jupiter"],
    tokens,
  });

  it("accepts a canonical sorted list and builds the route path", () => {
    expect(accepts(tokenListResponse, doc())).toBe(true);
    expect(
      accepts(
        tokenListResponse,
        doc([
          evmToken("0x0000000000000000000000000000000000000001"),
          evmToken("0x0000000000000000000000000000000000000002"),
        ]),
      ),
    ).toBe(true);
    expect(tokenList.path).toBe("/v1/tokens/:caip2");
    expect(tokenListPath("eip155:1")).toBe("/v1/tokens/eip155:1");
  });

  it("requires the address shape of the network's namespace", () => {
    expect(
      accepts(tokenListResponse, doc([evmToken("0xA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48")])),
    ).toBe(false);
    expect(
      accepts(tokenListResponse, doc([evmToken("0xnothex00000000000000000000000000000000ab")])),
    ).toBe(false);
    expect(
      accepts(
        tokenListResponse,
        solDoc([{ ...evmToken("So11111111111111111111111111111111111111112") }]),
      ),
    ).toBe(true);
    expect(
      accepts(tokenListResponse, solDoc([evmToken("0O000000000000000000000000000000000000000")])),
    ).toBe(false);
    expect(accepts(tokenListResponse, solDoc([evmToken("tooshort")]))).toBe(false);
    expect(
      accepts(tokenListResponse, { ...doc(), network: "bip122:000000000019d6689c085ae165831e93" }),
    ).toBe(false);
  });

  it("demands strictly ascending unique addresses", () => {
    const a = "0x0000000000000000000000000000000000000001";
    const b = "0x0000000000000000000000000000000000000002";
    expect(accepts(tokenListResponse, doc([evmToken(b), evmToken(a)]))).toBe(false);
    expect(accepts(tokenListResponse, doc([evmToken(a), evmToken(a)]))).toBe(false);
  });

  it("enforces the per-family entry caps", () => {
    const evmTokens = Array.from({ length: TOKEN_LIST_MAX_ENTRIES.evm + 1 }, (_, i) =>
      evmToken(`0x${i.toString(16).padStart(40, "0")}`),
    );
    expect(accepts(tokenListResponse, doc(evmTokens))).toBe(false);
    const evmMax = evmTokens.slice(0, TOKEN_LIST_MAX_ENTRIES.evm);
    expect(accepts(tokenListResponse, doc(evmMax))).toBe(true);
    const solTokens = Array.from({ length: TOKEN_LIST_MAX_ENTRIES.solana + 1 }, (_, i) =>
      evmToken(solAddress(i)),
    );
    expect(accepts(tokenListResponse, solDoc(solTokens))).toBe(false);
    expect(
      accepts(tokenListResponse, solDoc(solTokens.slice(0, TOKEN_LIST_MAX_ENTRIES.solana))),
    ).toBe(true);
  });

  it("bounds display text: no control characters, no outer whitespace", () => {
    const a = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
    expect(accepts(tokenListResponse, doc([evmToken(a, { symbol: "EVIL" })]))).toBe(false);
    expect(accepts(tokenListResponse, doc([evmToken(a, { symbol: "EVIL​" })]))).toBe(false);
    expect(accepts(tokenListResponse, doc([evmToken(a, { symbol: " USDC" })]))).toBe(false);
    expect(accepts(tokenListResponse, doc([evmToken(a, { name: "Coin " })]))).toBe(false);
    expect(accepts(tokenListResponse, doc([evmToken(a, { symbol: "" })]))).toBe(false);
    expect(accepts(tokenListResponse, doc([evmToken(a, { symbol: "X".repeat(21) })]))).toBe(false);
    expect(accepts(tokenListResponse, doc([evmToken(a, { name: "n".repeat(65) })]))).toBe(false);
    expect(
      accepts(
        tokenListResponse,
        doc([evmToken(a, { symbol: "X".repeat(20), name: "n".repeat(64) })]),
      ),
    ).toBe(true);
  });

  it("bounds decimals to integers 0-255", () => {
    const a = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
    expect(accepts(tokenListResponse, doc([evmToken(a, { decimals: -1 })]))).toBe(false);
    expect(accepts(tokenListResponse, doc([evmToken(a, { decimals: 256 })]))).toBe(false);
    expect(accepts(tokenListResponse, doc([evmToken(a, { decimals: 6.5 })]))).toBe(false);
    expect(accepts(tokenListResponse, doc([evmToken(a, { decimals: "6" })]))).toBe(false);
    expect(accepts(tokenListResponse, doc([evmToken(a, { decimals: 0 })]))).toBe(true);
    expect(accepts(tokenListResponse, doc([evmToken(a, { decimals: 255 })]))).toBe(true);
  });
});

describe("nfts contract", () => {
  /* Shapes the gateway adapter produces from the captured Alchemy/DAS answers. */
  const evmItem: NftItem = {
    contract: "0x0000000000696760e15f265e828db644a0c242eb",
    tokenId: "34454361969670104802583458346517400542074712368450903800518897101070583190115",
    standard: "erc721",
    balance: "1",
    name: "vitalik.wei",
    image: { url: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=", mime: "image/svg+xml" },
    animation: null,
    collection: {
      id: "0x0000000000696760e15f265e828db644a0c242eb",
      name: "Wei Name Service",
      verified: true,
    },
    spam: false,
  };
  const evm1155: NftItem = {
    ...evmItem,
    tokenId: "44",
    standard: "erc1155",
    balance: "3",
    name: null,
    image: null,
    collection: null,
    spam: true,
  };
  const solanaItem: NftItem = {
    contract: "SMBtHCCC6RYRutFEPb4gZqeBLUZbMNhRKaMKZZLHi7W",
    tokenId: null,
    standard: "metaplex-programmable",
    balance: "1",
    name: "SMB Gen2",
    image: null,
    animation: null,
    collection: null,
    spam: false,
  };

  it("accepts mapped items, pages, details, collections and floors", () => {
    expect(accepts(nftItemSchema, evmItem)).toBe(true);
    expect(accepts(nftItemSchema, evm1155)).toBe(true);
    expect(accepts(nftItemSchema, solanaItem)).toBe(true);
    expect(
      accepts(nftPage, { items: [evmItem, evm1155], cursor: "c864816d-9b0e-4c8d-ab0b:2" }),
    ).toBe(true);
    expect(accepts(nftPage, { items: [], cursor: null })).toBe(true);
    expect(
      accepts(nftDetail, {
        item: evmItem,
        description: "World of Women is a collection of 10,000 NFTs.",
        attributes: [
          { trait: "Eyes", value: "Green To The Left" },
          { trait: "Level", value: "7" },
        ],
        externalUrl: "https://www.worldofwomen.xyz/",
      }),
    ).toBe(true);
    expect(
      accepts(nftCollectionResponse, {
        id: "0xe785e82358879f061bc3dcac6f0444462d4b5330",
        name: "World of Women",
        symbol: "WOW",
        description: null,
        image: {
          url: "https://i2c.seadn.io/admin-uploads/20e55f17e6d30cc82f8fcd35347339.png",
          mime: null,
        },
        totalSupply: "10000",
        standard: "erc721",
        spam: false,
        verified: true,
      }),
    ).toBe(true);
    expect(
      accepts(nftFloorResponse, {
        floors: [
          {
            marketplace: "opensea",
            amount: "6.03",
            currency: "ETH",
            retrievedAt: Date.parse("2026-11-23T03:35:32.348Z"),
          },
          {
            marketplace: "looksrare",
            amount: "69",
            currency: "ETH",
            retrievedAt: null,
          },
        ],
      }),
    ).toBe(true);
    expect(
      accepts(nftFloorResponse, {
        floors: [{ marketplace: "opensea", amount: "0.000055", currency: "ETH", retrievedAt: 0 }],
      }),
    ).toBe(true);
  });

  it("rejects over-long strings and overflowing or leading-zero ids", () => {
    expect(accepts(nftItemSchema, { ...evmItem, tokenId: "01" })).toBe(false);
    expect(accepts(nftItemSchema, { ...evmItem, tokenId: (2n ** 256n).toString(10) })).toBe(false);
    expect(accepts(nftItemSchema, { ...evmItem, tokenId: (2n ** 256n - 1n).toString(10) })).toBe(
      true,
    );
    expect(accepts(nftItemSchema, { ...evmItem, balance: "0" })).toBe(false);
    expect(accepts(nftItemSchema, { ...evmItem, balance: "007" })).toBe(false);
    expect(accepts(nftItemSchema, { ...evmItem, name: "n".repeat(201) })).toBe(false);
    expect(accepts(nftItemSchema, { ...evmItem, contract: "c".repeat(65) })).toBe(false);
    expect(accepts(nftItemSchema, { ...evmItem, extra: 1 })).toBe(false);
    const items = Array.from({ length: NFT_PAGE_MAX + 1 }, () => evmItem);
    expect(accepts(nftPage, { items, cursor: null })).toBe(false);
  });

  it("bounds media refs: data URIs to 64 KiB, remote URLs to 2048", () => {
    const image = (url: string) => ({ ...evmItem, image: { url, mime: null } });
    expect(accepts(nftItemSchema, image(`data:${"a".repeat(NFT_DATA_URI_MAX - 5)}`))).toBe(true);
    expect(accepts(nftItemSchema, image(`data:${"a".repeat(NFT_DATA_URI_MAX - 4)}`))).toBe(false);
    expect(accepts(nftItemSchema, image(`https://x.test/${"a".repeat(NFT_URL_MAX - 15)}`))).toBe(
      true,
    );
    expect(accepts(nftItemSchema, image(`https://x.test/${"a".repeat(NFT_URL_MAX - 14)}`))).toBe(
      false,
    );
    expect(accepts(nftItemSchema, image(""))).toBe(false);
    expect(
      accepts(nftItemSchema, {
        ...evmItem,
        image: { url: "https://x.test/i.png", mime: "m".repeat(65) },
      }),
    ).toBe(false);
  });

  it("rejects floor amounts with trailing zeros or exponents", () => {
    const floor = (amount: string) => ({
      floors: [{ marketplace: "opensea", amount, currency: "ETH", retrievedAt: null }],
    });
    expect(accepts(nftFloorResponse, floor("6.03"))).toBe(true);
    expect(accepts(nftFloorResponse, floor("69.0"))).toBe(false);
    expect(accepts(nftFloorResponse, floor("5.5e-5"))).toBe(false);
    expect(accepts(nftFloorResponse, floor("0.10"))).toBe(false);
    expect(accepts(nftFloorResponse, floor("0.0000000000000000001"))).toBe(false);
    expect(accepts(nftFloorResponse, floor("1.50"))).toBe(false);
    expect(accepts(nftFloorResponse, floor("0"))).toBe(true);
    const currency = (c: string) => ({
      floors: [{ marketplace: "looksrare", amount: "1", currency: c, retrievedAt: 0 }],
    });
    expect(accepts(nftFloorResponse, currency("USDC"))).toBe(true);
    expect(accepts(nftFloorResponse, currency("usdc"))).toBe(false);
  });

  it("maps the four endpoints to their paths with the network last", () => {
    expect(nftItems.path).toBe("/v1/nfts/items/:caip2");
    expect(nftItem.path).toBe("/v1/nfts/item/:caip2");
    expect(nftCollection.path).toBe("/v1/nfts/collection/:caip2");
    expect(nftFloor.path).toBe("/v1/nfts/floor/:caip2");
    expect(nftItemsPath("eip155:1")).toBe("/v1/nfts/items/eip155:1");
    expect(nftItemPath("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp")).toBe(
      "/v1/nfts/item/solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    );
    expect(nftCollectionPath("eip155:1")).toBe("/v1/nfts/collection/eip155:1");
    expect(nftFloorPath("eip155:1")).toBe("/v1/nfts/floor/eip155:1");
  });

  it("nftAddressFits pins the address shape to the namespace", () => {
    expect(nftAddressFits("eip155:1", evmItem.contract)).toBe(true);
    expect(nftAddressFits("eip155:1", evmItem.contract.toUpperCase().replace("0X", "0x"))).toBe(
      false,
    );
    expect(nftAddressFits("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", solanaItem.contract)).toBe(
      true,
    );
    expect(
      nftAddressFits("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "0OIl_not_base58_xxxxxxxxxx"),
    ).toBe(false);
    expect(nftAddressFits("bip122:000000000019d6689c085ae165831e93", evmItem.contract)).toBe(false);
  });

  it("nftItemFits applies the family's token id, standard and balance rules", () => {
    expect(nftItemFits("eip155:1", evmItem)).toBe(true);
    expect(nftItemFits("eip155:1", evm1155)).toBe(true);
    // An uppercase EVM contract never fits.
    expect(
      nftItemFits("eip155:1", {
        ...evmItem,
        contract: "0x0000000000696760E15f265e828DB644A0c242EB",
      }),
    ).toBe(false);
    expect(nftItemFits("eip155:1", { ...evmItem, tokenId: null })).toBe(false);
    expect(nftItemFits("eip155:1", { ...evmItem, balance: "2" })).toBe(false);
    expect(nftItemFits("eip155:1", { ...evm1155, balance: "2" })).toBe(true);
    expect(nftItemFits("eip155:1", { ...evmItem, standard: "metaplex" })).toBe(false);
    expect(nftItemFits("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", solanaItem)).toBe(true);
    expect(
      nftItemFits("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", { ...solanaItem, tokenId: "1" }),
    ).toBe(false);
    expect(
      nftItemFits("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", {
        ...solanaItem,
        standard: "erc721",
      }),
    ).toBe(false);
    // A collection ref must name an address of the same family.
    expect(
      nftItemFits("eip155:1", {
        ...evmItem,
        collection: { id: solanaItem.contract, name: null, verified: false },
      }),
    ).toBe(false);
    expect(
      nftItemFits("eip155:1", {
        ...evmItem,
        collection: { id: null, name: null, verified: false },
      }),
    ).toBe(true);
    expect(nftItemFits("bip122:000000000019d6689c085ae165831e93", evmItem)).toBe(false);
  });

  it("nftPageFits rejects duplicate (contract, tokenId) pairs", () => {
    expect(nftPageFits("eip155:1", { items: [evmItem], cursor: null })).toBe(true);
    expect(nftPageFits("eip155:1", { items: [evmItem, evm1155], cursor: null })).toBe(true);
    expect(nftPageFits("eip155:1", { items: [evmItem, evmItem], cursor: null })).toBe(false);
    expect(
      nftPageFits("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", {
        items: [solanaItem, solanaItem],
        cursor: null,
      }),
    ).toBe(false);
    // A page containing an item that does not fit fails whole.
    expect(nftPageFits("eip155:1", { items: [evmItem, solanaItem], cursor: null })).toBe(false);
  });

  it("nftCollectionFits pins the id to the network and the standard to the family", () => {
    const evmCollection: NftCollection = {
      id: "0xe785e82358879f061bc3dcac6f0444462d4b5330",
      name: "World of Women",
      symbol: "WOW",
      description: null,
      image: null,
      totalSupply: "10000",
      standard: "erc721",
      spam: false,
      verified: true,
    };
    expect(nftCollectionFits("eip155:1", evmCollection)).toBe(true);
    expect(nftCollectionFits("eip155:1", { ...evmCollection, standard: null })).toBe(true);
    expect(nftCollectionFits("eip155:1", { ...evmCollection, standard: "metaplex" })).toBe(false);
    expect(
      nftCollectionFits("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", {
        ...evmCollection,
        id: solanaItem.contract,
        standard: "metaplex-core",
      }),
    ).toBe(true);
  });
});

describe("eligibilityResponse", () => {
  const row = (apps: unknown): unknown => ({ country: "FR", region: null, apps });

  it("accepts any configured app id", () => {
    expect(ok(eligibilityResponse, row({ hyperliquid: "available" }))).toBe(true);
    expect(ok(eligibilityResponse, row({ "future-app-9": "close-only" }))).toBe(true);
    expect(ok(eligibilityResponse, row({}))).toBe(true);
  });

  it("rejects a malformed app id or availability", () => {
    expect(ok(eligibilityResponse, row({ "Bad id": "available" }))).toBe(false);
    expect(ok(eligibilityResponse, row({ x: "available" }))).toBe(false);
    expect(ok(eligibilityResponse, row({ hyperliquid: "yes" }))).toBe(false);
    expect(ok(eligibilityResponse, row({ hyperliquid: 1 }))).toBe(false);
  });
});
