/**
 * `AssetsController.isListed` — the one place "listed" is decided: the built-in token table or the
 * network's gateway token list. EVM input normalizes to the checksum the table keys by.
 */
import { describe, expect, it } from "vite-plus/test";

import { AssetsController } from "../src/assets/controller.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";

const controller = (): AssetsController =>
  new AssetsController({
    ownBitcoinTxids: () => new Set(),
    networks: {
      info: (network: string) => {
        if (network === "eip155:1") {
          return { family: "evm", chainId: 1 };
        }
        if (network === "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp") {
          return { family: "solana" };
        }
        if (network === "tron:728126428") {
          return { family: "tron" };
        }
        throw new Error(`unexpected ${network}`);
      },
    } as never,
    chains: undefined as never,
    openStore: async () => Promise.resolve(createMemoryEngineStore()),
    setTimer: () => () => undefined,
    logger: { warn: () => {} },
    gateway: undefined,
    fetch: async () => Promise.reject(new Error("no network in this test")),
    now: () => 0,
  });

const USDC_EVM = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";

describe("AssetsController.isListed", () => {
  it("lists a built-in EVM token, checksummed or lowercase input", async () => {
    const ctl = controller();
    await expect(ctl.isListed("eip155:1", USDC_EVM)).resolves.toBe(true);
    await expect(ctl.isListed("eip155:1", USDC_EVM.toLowerCase())).resolves.toBe(true);
  });

  it("does not list an unknown EVM token without a gateway list", async () => {
    const ctl = controller();
    await expect(
      ctl.isListed("eip155:1", "0x111111111117dC0aa78b770fA6A738034120C302"),
    ).resolves.toBe(false);
  });

  it("lists the built-in Solana and TRON table entries", async () => {
    const ctl = controller();
    await expect(
      ctl.isListed(
        "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      ),
    ).resolves.toBe(true);
    await expect(
      ctl.isListed("tron:728126428", "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t"),
    ).resolves.toBe(true);
  });

  it("does not list table entries of another network", async () => {
    const ctl = controller();
    await expect(
      ctl.isListed(
        "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM",
      ),
    ).resolves.toBe(false);
  });
});
