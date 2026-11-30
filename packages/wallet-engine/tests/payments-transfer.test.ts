import { describe, expect, it } from "vite-plus/test";

import { transferPrefill } from "../src/payments/transfer.ts";
import type { TransferDeps } from "../src/payments/transfer.ts";
import type { TransferRequest } from "../src/payments/uri/types.ts";

const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const TRON_USDT = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
const ACCOUNT = {
  kind: "hd" as const,
  walletId: "w",
  groupIndex: 0,
  template: "solana.bip44-change" as const,
};

const NETWORK_INFOS: Readonly<Record<string, Record<string, unknown>>> = {
  "eip155:1": {
    id: "eip155:1",
    family: "evm",
    name: "Ethereum",
    symbol: "ETH",
    decimals: 18,
    testnet: false,
    chainId: 1,
  },
  "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp": {
    id: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    family: "solana",
    name: "Solana",
    symbol: "SOL",
    decimals: 9,
    testnet: false,
    chainId: 0,
  },
  "tron:728126428": {
    id: "tron:728126428",
    family: "tron",
    name: "TRON",
    symbol: "TRX",
    decimals: 6,
    testnet: false,
    chainId: 0,
  },
  "bip122:000000000019d6689c085ae165831e93": {
    id: "bip122:000000000019d6689c085ae165831e93",
    family: "bitcoin",
    name: "Bitcoin",
    symbol: "BTC",
    decimals: 8,
    testnet: false,
    chainId: 0,
  },
};

const mintAccount = (decimals: number, symbol?: string) => ({
  owner: TOKEN_PROGRAM,
  data: {
    parsed: {
      type: "mint",
      info: {
        decimals,
        supply: "1000000",
        ...(symbol === undefined
          ? {}
          : { extensions: [{ extension: "tokenMetadata", state: { symbol } }] }),
      },
    },
  },
});

type Stub = {
  readonly enabled?: ReadonlyArray<string>;
  readonly tokenMeta?: { readonly symbol: string; readonly decimals: number } | Error;
  readonly listed?: boolean;
  readonly mint?: "missing" | { readonly decimals: number; readonly symbol?: string };
};

const deps = (stub: Stub): TransferDeps => {
  const networks = {
    info: (network: string) => {
      const info = NETWORK_INFOS[network];
      if (info === undefined) {
        throw new Error(`unknown network ${network}`);
      }
      return info;
    },
    enabled: (_family: string) => [...(stub.enabled ?? Object.keys(NETWORK_INFOS))],
    solanaRpc: () => ({
      // oxlint-disable-next-line typescript/require-await -- the seam's signature is a promise
      call: async (method: string) => {
        if (method !== "getMultipleAccounts") {
          throw new Error(`unexpected ${method}`);
        }
        if (stub.mint === "missing" || stub.mint === undefined) {
          return { value: [null, null] };
        }
        return { value: [mintAccount(stub.mint.decimals, stub.mint.symbol), null] };
      },
    }),
  };
  const assets = {
    // oxlint-disable-next-line typescript/require-await -- the seam's signature is a promise
    tokenMetadata: async () => {
      if (stub.tokenMeta instanceof Error) {
        throw stub.tokenMeta;
      }
      return stub.tokenMeta ?? { symbol: "TOK", decimals: 6 };
    },
    // oxlint-disable-next-line typescript/require-await -- the seam's signature is a promise
    isListed: async () => stub.listed ?? false,
  };
  return { networks, assets } as unknown as TransferDeps;
};

const evmNative: TransferRequest = {
  format: "eip681",
  family: "evm",
  network: "eip155:1",
  to: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
  asset: { kind: "native" },
  amount: { kind: "base", value: 1000000000000000000n },
};

describe("transferPrefill", () => {
  it("refuses a family mismatch", async () => {
    await expect(
      transferPrefill(deps({}), evmNative, {
        account: ACCOUNT,
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
      }),
    ).rejects.toMatchObject({ reason: "family-mismatch" });
  });

  it("refuses a network mismatch", async () => {
    await expect(
      transferPrefill(deps({}), evmNative, { account: ACCOUNT, network: "eip155:1" }).then(
        () => undefined,
      ),
    ).resolves.toBeUndefined();
    const otherChain: TransferRequest = { ...evmNative, network: "eip155:137" };
    await expect(
      transferPrefill(deps({}), otherChain, { account: ACCOUNT, network: "eip155:1" }),
    ).rejects.toMatchObject({ reason: "network-mismatch" });
  });

  it("refuses a disabled or unknown network", async () => {
    await expect(
      transferPrefill(deps({ enabled: ["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"] }), evmNative, {
        account: ACCOUNT,
        network: "eip155:1",
      }),
    ).rejects.toMatchObject({ reason: "network-disabled" });
    await expect(
      transferPrefill(deps({}), evmNative, { account: ACCOUNT, network: "eip155:999" }),
    ).rejects.toMatchObject({ reason: "network-disabled" });
  });

  it("accepts any enabled family network for a chainless request", async () => {
    const { network: _drop, ...rest } = evmNative;
    const chainless: TransferRequest = rest;
    const out = await transferPrefill(deps({}), chainless, {
      account: ACCOUNT,
      network: "eip155:1",
    });
    expect(out.send.network).toBe("eip155:1");
  });

  it("refuses a token override on a non-unspecified asset", async () => {
    await expect(
      transferPrefill(deps({}), evmNative, {
        account: ACCOUNT,
        network: "eip155:1",
        token: TRON_USDT,
      }),
    ).rejects.toMatchObject({ reason: "token-not-allowed" });
  });

  it("pre-fills a native EVM send with base amounts passed through", async () => {
    const out = await transferPrefill(deps({}), evmNative, {
      account: ACCOUNT,
      network: "eip155:1",
    });
    expect(out.send).toMatchObject({
      method: "send",
      account: ACCOUNT,
      network: "eip155:1",
      to: evmNative.to,
      amount: 1000000000000000000n,
    });
    expect(out.send.token).toBeUndefined();
    expect(out.send.decimals).toBeUndefined();
    expect(out.asset).toMatchObject({ symbol: "ETH", decimals: 18, listed: true });
    expect(out.findings).toStrictEqual([]);
  });

  it("scales decimal amounts exactly and refuses excess precision", async () => {
    const sol: TransferRequest = {
      format: "solana-pay",
      family: "solana",
      to: MINT,
      asset: { kind: "native" },
      amount: { kind: "decimal", value: "1.23456789" },
    };
    const network = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
    const out = await transferPrefill(deps({}), sol, { account: ACCOUNT, network });
    expect(out.send.amount).toBe(1234567890n);
    expect(out.asset).toMatchObject({ symbol: "SOL", decimals: 9 });
    const tooFine: TransferRequest = {
      ...sol,
      amount: { kind: "decimal", value: "0.0000000001" },
    };
    await expect(
      transferPrefill(deps({}), tooFine, { account: ACCOUNT, network }),
    ).rejects.toMatchObject({ reason: "amount-precision" });
  });

  it("reads ERC-20 metadata from the chain and warns on unlisted tokens", async () => {
    const token: TransferRequest = {
      format: "eip681",
      family: "evm",
      network: "eip155:1",
      to: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
      asset: { kind: "token", address: "0x111111111117dC0aa78b770fA6A738034120C302" },
      amount: { kind: "base", value: 5n },
    };
    const out = await transferPrefill(deps({ tokenMeta: { symbol: "X", decimals: 8 } }), token, {
      account: ACCOUNT,
      network: "eip155:1",
    });
    expect(out.send.token).toBe("0x111111111117dC0aa78b770fA6A738034120C302");
    expect(out.send.decimals).toBeUndefined();
    expect(out.asset).toMatchObject({ symbol: "X", decimals: 8, listed: false });
    expect(out.findings).toStrictEqual([{ code: "token-unlisted", level: "warning" }]);
  });

  it("takes the listed verdict from assets.isListed — the single place that decides it", async () => {
    const usdc: TransferRequest = {
      format: "eip681",
      family: "evm",
      network: "eip155:1",
      to: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
      asset: { kind: "token", address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" },
    };
    const listed = await transferPrefill(deps({ listed: true }), usdc, {
      account: ACCOUNT,
      network: "eip155:1",
    });
    expect(listed.asset.listed).toBe(true);
    expect(listed.findings).toStrictEqual([]);
    const unlisted = await transferPrefill(deps({ listed: false }), usdc, {
      account: ACCOUNT,
      network: "eip155:1",
    });
    expect(unlisted.asset.listed).toBe(false);
    expect(unlisted.findings).toStrictEqual([{ code: "token-unlisted", level: "warning" }]);
  });

  it("maps unreadable tokens to token-unreadable", async () => {
    const token: TransferRequest = {
      format: "eip681",
      family: "evm",
      network: "eip155:1",
      to: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
      asset: { kind: "token", address: "0x111111111117dC0aa78b770fA6A738034120C302" },
    };
    await expect(
      transferPrefill(deps({ tokenMeta: new TypeError("nope") }), token, {
        account: ACCOUNT,
        network: "eip155:1",
      }),
    ).rejects.toMatchObject({ reason: "token-unreadable" });
  });

  it("reads SPL mints with owner check and sets decimals on the send", async () => {
    const spl: TransferRequest = {
      format: "solana-pay",
      family: "solana",
      to: "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM",
      asset: { kind: "token", address: MINT },
      amount: { kind: "decimal", value: "1.5" },
    };
    const network = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
    const out = await transferPrefill(deps({ mint: { decimals: 6, symbol: "USDC" } }), spl, {
      account: ACCOUNT,
      network,
    });
    expect(out.send.token).toBe(MINT);
    expect(out.send.decimals).toBe(6);
    expect(out.send.amount).toBe(1500000n);
    expect(out.asset).toMatchObject({ symbol: "USDC", decimals: 6 });
    await expect(
      transferPrefill(deps({ mint: "missing" }), spl, { account: ACCOUNT, network }),
    ).rejects.toMatchObject({ reason: "token-unreadable" });
  });

  it("passes memo, references, label and message through", async () => {
    const sol: TransferRequest = {
      format: "solana-pay",
      family: "solana",
      to: MINT,
      asset: { kind: "native" },
      memo: "order 1",
      references: [MINT],
      label: "shop",
      message: "thanks",
    };
    const network = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
    const out = await transferPrefill(deps({}), sol, { account: ACCOUNT, network });
    expect(out.send.memo).toBe("order 1");
    expect(out.send.references).toStrictEqual([MINT]);
    expect(out.label).toBe("shop");
    expect(out.message).toBe("thanks");
  });

  it("keeps ENS names in `to` unresolved", async () => {
    const named: TransferRequest = { ...evmNative, to: "vitalik.eth" };
    const out = await transferPrefill(deps({}), named, { account: ACCOUNT, network: "eip155:1" });
    expect(out.send.to).toBe("vitalik.eth");
  });

  it("applies a TRC-20 override to a tron unspecified asset and defaults to TRX", async () => {
    const tron: TransferRequest = {
      format: "tron",
      family: "tron",
      to: "TCFLL5dx5ZJdKnWuesXxi1VPwjLVmWZZy9",
      asset: { kind: "unspecified" },
    };
    const network = "tron:728126428";
    const trx = await transferPrefill(deps({}), tron, { account: ACCOUNT, network });
    expect(trx.send.token).toBeUndefined();
    expect(trx.asset).toMatchObject({ symbol: "TRX", decimals: 6 });
    const usdt = await transferPrefill(
      deps({ tokenMeta: { symbol: "USDT", decimals: 6 }, listed: true }),
      tron,
      {
        account: ACCOUNT,
        network,
        token: TRON_USDT,
      },
    );
    expect(usdt.send.token).toBe(TRON_USDT);
    expect(usdt.asset).toMatchObject({ symbol: "USDT", decimals: 6, listed: true });
    await expect(
      transferPrefill(deps({}), tron, { account: ACCOUNT, network, token: "not-an-address" }),
    ).rejects.toMatchObject({ reason: "token-unreadable" });
  });

  it("pre-fills a bitcoin bip21 transfer at 8 decimals", async () => {
    const btc: TransferRequest = {
      format: "bip21",
      family: "bitcoin",
      network: "bip122:000000000019d6689c085ae165831e93",
      to: "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa",
      asset: { kind: "native" },
      amount: { kind: "base", value: 2100n },
    };
    const network = "bip122:000000000019d6689c085ae165831e93";
    const out = await transferPrefill(deps({}), btc, { account: ACCOUNT, network });
    expect(out.send.amount).toBe(2100n);
    expect(out.asset).toMatchObject({ symbol: "BTC", decimals: 8 });
  });
});
