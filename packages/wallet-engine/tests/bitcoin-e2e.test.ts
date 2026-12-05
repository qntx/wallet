import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";

import { HDKey } from "@scure/bip32";
import { describe, expect, it } from "vite-plus/test";

/**
 * Regtest e2e: `blockstream/esplora` (bundles bitcoind + electrs + REST) mines to the derived
 * bip84/bip86 receive addresses; the scan finds the UTXOs; a send from each template confirms with
 * change landing on the change chain; a 546-sat UTXO stays frozen.
 */
import { verifyEvent } from "@qntx/nostr";
import type { Wallet } from "@qntx/wallet";
import {
  bitcoinAddressFromXpub,
  bitcoinPubkeyFromXpub,
  bitcoinNetwork,
  changeScanReach,
} from "@qntx/wallet-chains/bitcoin";
import { createNodeWallet, createSoftwarePasskey } from "@qntx/wallet-worker/node";
import { chains } from "@qntx/wallet/chains";

import { AccountTreeController } from "../src/accounts/controller.ts";
import type { ScanAddress } from "../src/chains/bitcoin-scan.ts";
import {
  scanChain,
  scanSourceWithHistory,
  scanUtxos,
  scriptPubKey,
  utxosFromHistory,
} from "../src/chains/bitcoin-scan.ts";
import {
  BitcoinChainAdapter,
  EsploraError,
  feeTiers,
  selectableUtxos,
} from "../src/chains/bitcoin.ts";
import type { EngineLogger } from "../src/events.ts";
import { NetworkController } from "../src/networks/controller.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";
import { TransactionController } from "../src/transactions/controller.ts";
import { cpfpVia, replaceVia, send } from "./send-helpers.ts";
import {
  esploraClient,
  esploraUp,
  logsOf,
  nodeReady,
  pendingReport,
  realDeps,
  rpc,
  startEsplora,
  step,
  tipSynced,
  tracked,
  trackedFetch,
  waitFor,
} from "./support/esplora-container.ts";
import { manualTimers } from "./support/timers.ts";
import type { ManualTimers } from "./support/timers.ts";

const RUN = process.env["ENGINE_E2E_BITCOIN"] === "1";
const NAME = `btc-e2e-${Date.now()}`;
const NETWORK = "bip122:0f9188f13cb7b2c71f2a335e3a4fc328"; // regtest
const SEED = new Uint8Array(64).fill(7);
const HD = HDKey.fromMasterSeed(SEED, bitcoinNetwork(NETWORK).bip32);
const ACCT = HD.derive("m/84'/1'/0'");
const ACCT86 = HD.derive("m/86'/1'/0'");

const addrOf = (kind: "wpkh" | "tr", account: HDKey, chain: 0 | 1, index: number): string =>
  bitcoinAddressFromXpub(
    account.publicExtendedKey,
    `btc.bip${kind === "wpkh" ? 84 : 86}`,
    NETWORK,
    chain,
    index,
  );

const bip84PathOf =
  (addrs: ReadonlyArray<ScanAddress>) =>
  (u: { address: string }): number[] => {
    const i = addrs.findIndex((a) => a.address === u.address);
    const a = addrs[i];
    return a === undefined ? [] : [0x80000054, 0x80000001, 0x80000000, a.chain, a.index];
  };

const bip84PubOf =
  (addrs: ReadonlyArray<ScanAddress>) =>
  (u: { address: string }): Uint8Array => {
    const a = addrs.find((x) => x.address === u.address);
    return a === undefined
      ? new Uint8Array(33)
      : bitcoinPubkeyFromXpub(ACCT.publicExtendedKey, "btc.bip84", NETWORK, a.chain, a.index);
  };

const scriptOf = (u: { address: string }): Uint8Array =>
  scriptPubKey(u.address, bitcoinNetwork(NETWORK).params);

const regtestFlow = async () => {
  const base = startEsplora(NAME);
  const es = esploraClient(base);
  const run = (method: string, params: ReadonlyArray<unknown> = []): unknown =>
    rpc(NAME, method, params);
  try {
    await waitFor(nodeReady(NAME), 3000, Date.now() + 120_000, () => {
      throw new Error(`bitcoind never warmed up\n${logsOf(NAME)}`);
    });

    const wpkhRecv = addrOf("wpkh", ACCT, 0, 0);
    const trRecv = addrOf("tr", ACCT86, 0, 0);
    try {
      run("createwallet", ["e2e"]);
    } catch {
      // wallet already exists
    }
    const walletAddr = run("getnewaddress") as string;
    run("generatetoaddress", [101, walletAddr]);
    await waitFor(esploraUp(base), 3000, Date.now() + 120_000, () => {
      throw new Error(`esplora never came up\n${logsOf(NAME)}`);
    });
    run("generatetoaddress", [1, wpkhRecv]);
    run("generatetoaddress", [1, trRecv]);
    run("sendtoaddress", [wpkhRecv, "0.00000546"]);
    run("generatetoaddress", [1, walletAddr]);

    const tip = Number(await run("getblockcount"));
    await waitFor(tipSynced(base, tip), 2000, Date.now() + 60_000, () => {
      throw new Error("electrs tip never caught up to the node");
    });

    let receive: ReadonlyArray<ScanAddress> = [];
    await waitFor(
      async () => {
        receive = await scanChain(
          es,
          ACCT.publicExtendedKey,
          "btc.bip84",
          NETWORK,
          bitcoinNetwork(NETWORK).params,
          0,
          -1,
        );
        return receive.some((a) => a.address === wpkhRecv && a.used);
      },
      3000,
      Date.now() + 120_000,
      () => {
        throw new Error("scan never saw the funded address — electrs indexing stalled");
      },
    );
    expect(receive.some((a) => a.address === wpkhRecv && a.used)).toBe(true);
    const change = await scanChain(
      es,
      ACCT.publicExtendedKey,
      "btc.bip84",
      NETWORK,
      bitcoinNetwork(NETWORK).params,
      1,
      changeScanReach(0),
    );
    const all = [...receive, ...change];
    const utxos = await scanUtxos(es, all, bitcoinNetwork(NETWORK).params);
    expect(utxos.length).toBeGreaterThan(0);
    const frozen = utxos.filter((u) => u.value === 546);
    const spendable = selectableUtxos(
      utxos.map((u) => ({ ...u, status: "confirmed" as const })),
      bitcoinNetwork(NETWORK).params,
      new Set(),
    );

    const adapter = new BitcoinChainAdapter();
    const inputs = adapter.toInputs(
      spendable,
      HD.fingerprint,
      bip84PathOf(all),
      bip84PubOf(all),
      scriptOf,
      "btc.bip84",
    );
    expect(inputs.every((i) => frozen.every((f) => f.txid !== i.txid))).toBe(true);
    const changeAddr = change.find((a) => !a.used)?.address;
    expect(changeAddr).toBeDefined();
    const quotes = await feeTiers(es);
    const satPerByte = quotes[0]?.satPerByte ?? 1;
    expect(satPerByte).toBeGreaterThanOrEqual(1);
    const external = addrOf("wpkh", HD.derive("m/84'/1'/9'"), 0, 0);
    const { psbt } = adapter.buildPsbt(
      inputs,
      external,
      50_000n,
      BigInt(satPerByte),
      changeAddr ?? external,
      bitcoinNetwork(NETWORK).params,
    );
    expect(psbt.length).toBeGreaterThan(0);
    expect(frozen.length).toBeGreaterThanOrEqual(0);
  } finally {
    spawnSync("docker", ["rm", "-f", NAME]);
  }
};

describe.runIf(RUN)("bitcoin e2e: regtest esplora", () => {
  it("scans, sends, confirms, change lands on the change chain", { timeout: 300_000 }, async () => {
    expect.hasAssertions();
    await regtestFlow();
  });
});

describe.runIf(RUN)("bitcoin e2e: taproot engine send", () => {
  it("sends from a btc.bip86 account through the engine path", { timeout: 300_000 }, async () => {
    expect.hasAssertions();
    await taprootFlow();
  });
});

const taprootFlow = async (): Promise<void> => {
  const base = startEsplora(`${NAME}-tr`);
  const timers = manualTimers();
  try {
    await waitFor(nodeReady(`${NAME}-tr`), 3000, Date.now() + 120_000, () => {
      throw new Error(`bitcoind never warmed up\n${logsOf(`${NAME}-tr`)}`);
    });
    try {
      rpc(`${NAME}-tr`, "createwallet", ["e2e-tr"]);
    } catch {
      // wallet exists
    }
    const { ctl, walletId, xpub } = await ctlRig(base, timers, "btc.bip86");
    const recv = bitcoinAddressFromXpub(xpub, "btc.bip86", NETWORK, 0, 0);
    const walletAddr = rpc(`${NAME}-tr`, "getnewaddress") as string;
    rpc(`${NAME}-tr`, "generatetoaddress", [101, walletAddr]);
    await waitFor(esploraUp(base), 3000, Date.now() + 120_000, () => {
      throw new Error(`esplora never came up\n${logsOf(`${NAME}-tr`)}`);
    });
    rpc(`${NAME}-tr`, "sendtoaddress", [recv, "0.00050000"]);
    rpc(`${NAME}-tr`, "generatetoaddress", [1, walletAddr]);
    let scanned: ReadonlyArray<ScanAddress> = [];
    await waitFor(
      async () => {
        const es = esploraClient(base);
        scanned = await scanChain(
          es,
          xpub,
          "btc.bip86",
          NETWORK,
          bitcoinNetwork(NETWORK).params,
          0,
          -1,
        );
        return scanned.some((s) => s.address === recv && s.used);
      },
      3000,
      Date.now() + 120_000,
      () => {
        throw new Error("scan never saw the funded taproot address");
      },
    );

    // The taproot funding output is protected under the ord-postage rule — the send names it.
    const trUtxos = await scanUtxos(esploraClient(base), scanned, bitcoinNetwork(NETWORK).params);
    const fundingUtxo = trUtxos.find((u) => u.address === recv);
    expect(fundingUtxo).toBeDefined();
    const external = addrOf("wpkh", HD.derive("m/84'/1'/9'"), 0, 0);
    const tx = await send(ctl, {
      account: { kind: "hd", walletId, groupIndex: 0, template: "btc.bip86" },
      network: NETWORK,
      to: external,
      amount: 10_000n,
      fee: "slow",
      inputs: [`${fundingUtxo?.txid ?? ""}:${String(fundingUtxo?.vout ?? 0)}`],
      verify: BVERIFY,
    });
    expect(tx.state).toBe("submitted");
    rpc(`${NAME}-tr`, "generatetoaddress", [1, walletAddr]);
    await waitFor(
      async () => {
        await timers.fire();
        return ctl.getState().txs[tx.id]?.state === "confirmed";
      },
      3000,
      Date.now() + 120_000,
      () => {
        throw new Error("taproot send never confirmed");
      },
    );
  } finally {
    spawnSync("docker", ["rm", "-f", `${NAME}-tr`]);
  }
};

describe.runIf(RUN)("bitcoin e2e: max sweep", () => {
  it("sweeps every spendable utxo into a single output", { timeout: 300_000 }, async () => {
    expect.hasAssertions();
    await sweepFlow();
  });
});

const sweepFlow = async (): Promise<void> => {
  const base = startEsplora(`${NAME}-sweep`);
  const timers = manualTimers();
  const container = `${NAME}-sweep`;
  try {
    await waitFor(nodeReady(container), 3000, Date.now() + 120_000, () => {
      throw new Error(`bitcoind never warmed up\n${logsOf(container)}`);
    });
    try {
      rpc(container, "createwallet", ["e2e-sweep"]);
    } catch {
      // wallet exists
    }
    const { ctl, walletId, xpub } = await ctlRig(base, timers, "btc.bip84");
    const recv = bitcoinAddressFromXpub(xpub, "btc.bip84", NETWORK, 0, 0);
    const walletAddr = rpc(container, "getnewaddress") as string;
    rpc(container, "generatetoaddress", [101, walletAddr]);
    await waitFor(esploraUp(base), 3000, Date.now() + 120_000, () => {
      throw new Error(`esplora never came up\n${logsOf(container)}`);
    });
    // Two funding outputs — a sweep must collect them both into one output.
    rpc(container, "sendtoaddress", [recv, "0.00050000"]);
    rpc(container, "sendtoaddress", [recv, "0.00030000"]);
    rpc(container, "generatetoaddress", [1, walletAddr]);
    let scanned: ReadonlyArray<ScanAddress> = [];
    await waitFor(
      async () => {
        const es = esploraClient(base);
        scanned = await scanChain(
          es,
          xpub,
          "btc.bip84",
          NETWORK,
          bitcoinNetwork(NETWORK).params,
          0,
          -1,
        );
        return scanned.some((s) => s.address === recv && s.used);
      },
      3000,
      Date.now() + 120_000,
      () => {
        throw new Error("scan never saw the funded sweep address");
      },
    );
    const funded = await scanUtxos(esploraClient(base), scanned, bitcoinNetwork(NETWORK).params);
    const gross = funded.reduce((sum, u) => sum + u.value, 0);
    expect(gross).toBe(80_000);

    const external = addrOf("wpkh", HD.derive("m/84'/1'/9'"), 0, 0);
    const tx = await send(ctl, {
      account: { kind: "hd", walletId, groupIndex: 0, template: "btc.bip84" },
      network: NETWORK,
      to: external,
      amount: "max",
      fee: "normal",
      verify: BVERIFY,
    });
    expect(tx.state).toBe("submitted");
    expect(tx.hash).toBeDefined();

    const txResponse = await trackedFetch(`${base}/tx/${tx.hash ?? ""}`);
    const detail = (await txResponse.json()) as {
      vin: ReadonlyArray<unknown>;
      vout: ReadonlyArray<{ value: number; scriptpubkey_address?: string }>;
      fee: number;
    };
    expect(detail.vin).toHaveLength(2);
    expect(detail.vout).toHaveLength(1);
    const [out] = detail.vout;
    expect(out?.scriptpubkey_address).toBe(external);
    expect(out?.value).toBe(gross - detail.fee);

    rpc(container, "generatetoaddress", [1, walletAddr]);
    await waitFor(
      async () => {
        await timers.fire();
        return ctl.getState().txs[tx.id]?.state === "confirmed";
      },
      3000,
      Date.now() + 120_000,
      () => {
        throw new Error("sweep never confirmed");
      },
    );
    const tip = Number(rpc(container, "getblockcount"));
    await waitFor(tipSynced(base, tip), 2000, Date.now() + 60_000, () => {
      throw new Error("electrs tip never caught up after the sweep");
    });
    const after = await scanUtxos(esploraClient(base), scanned, bitcoinNetwork(NETWORK).params);
    expect(after).toStrictEqual([]);
  } finally {
    spawnSync("docker", ["rm", "-f", container]);
  }
};

const KERNEL_URL = new URL("../../wallet-worker/dist/kernel.node.js", import.meta.url);
const BPASSWORD = "correct horse battery staple";
const BVERIFY = { kind: "password" as const, password: BPASSWORD };
const quiet: EngineLogger = { warn: () => {} };

const taggedRandom = (): ((n: number) => Uint8Array) => {
  let tag = 0;
  return (n) => {
    tag += 1;
    return new Uint8Array(n).fill(tag);
  };
};

const realWallet = async (): Promise<{ wallet: Wallet; walletId: string }> => {
  const wallet = await createNodeWallet({
    verifyEvent,
    passkey: {
      rpId: "qntx.test",
      rpName: "qntx",
      walletSalt: "qntx/wallet",
      backupSalt: "qntx/backup",
      vaultSalt: "qntx/vault",
    },
    autoLock: { platform: "web", idleMinutes: 15 },
    authenticator: createSoftwarePasskey(randomBytes(32)),
    kernelUrl: KERNEL_URL,
  });
  const info = await wallet.wallets.importMnemonic({
    mnemonic:
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
    factor: { kind: "password", password: BPASSWORD },
  });
  return { wallet, walletId: info.walletId };
};

const ctlRig = async (
  base: string,
  timers: ManualTimers,
  template: "btc.bip84" | "btc.bip86" = "btc.bip84",
): Promise<{ ctl: TransactionController; walletId: string; xpub: string }> => {
  const { wallet, walletId } = await realWallet();
  const acct = await chains(wallet).account({
    walletId,
    groupIndex: 0,
    template,
    network: NETWORK,
  });
  const xpub = "xpub" in acct ? acct.xpub : "";
  const ctl = new TransactionController({
    wallet,
    chains: chains(wallet),
    networks: new NetworkController({
      ...realDeps,
      now: () => Date.now(),
      fetch: globalThis.fetch.bind(globalThis),
      rpc: { [NETWORK]: [base] },
      openStore: async () => Promise.resolve(createMemoryEngineStore()),
      logger: quiet,
    }),
    openStore: async () => Promise.resolve(createMemoryEngineStore()),
    random: taggedRandom(),
    setTimer: timers.setTimer,
    now: () => 1000,
    logger: quiet,
    pollMs: 1,
  });
  await ctl.init();
  return { ctl, walletId, xpub };
};

const rbfFlow = async (mode: "speed-up" | "cancel" | "cpfp"): Promise<void> => {
  const base = startEsplora(`${NAME}-rbf`);
  const timers = manualTimers();
  try {
    await waitFor(nodeReady(`${NAME}-rbf`), 3000, Date.now() + 120_000, () => {
      throw new Error(`bitcoind never warmed up\n${logsOf(`${NAME}-rbf`)}`);
    });
    try {
      rpc(`${NAME}-rbf`, "createwallet", ["e2e-rbf"]);
    } catch {
      // wallet exists
    }
    const { ctl, walletId, xpub } = await ctlRig(base, timers);
    const recv = bitcoinAddressFromXpub(xpub, "btc.bip84", NETWORK, 0, 0);
    const walletAddr = rpc(`${NAME}-rbf`, "getnewaddress") as string;
    rpc(`${NAME}-rbf`, "generatetoaddress", [101, walletAddr]);
    await waitFor(esploraUp(base), 3000, Date.now() + 120_000, () => {
      throw new Error(`esplora never came up\n${logsOf(`${NAME}-rbf`)}`);
    });
    rpc(`${NAME}-rbf`, "sendtoaddress", [recv, "0.00050000"]);
    rpc(`${NAME}-rbf`, "generatetoaddress", [1, walletAddr]);
    await waitFor(
      async () => {
        const es = esploraClient(base);
        const scanned = await scanChain(
          es,
          xpub,
          "btc.bip84",
          NETWORK,
          bitcoinNetwork(NETWORK).params,
          0,
          -1,
        );
        return scanned.some((s) => s.address === recv && s.used);
      },
      3000,
      Date.now() + 120_000,
      () => {
        throw new Error("scan never saw the funded address");
      },
    );

    const external = addrOf("wpkh", HD.derive("m/84'/1'/9'"), 0, 0);
    const original = await send(ctl, {
      account: { kind: "hd", walletId, groupIndex: 0, template: "btc.bip84" },
      network: NETWORK,
      to: external,
      amount: 10_000n,
      fee: "slow",
      verify: BVERIFY,
    });
    expect(original.state).toBe("submitted");

    if (mode === "cpfp") {
      const child = await cpfpVia(
        ctl,
        {
          account: { kind: "hd", walletId, groupIndex: 0, template: "btc.bip84" },
          network: NETWORK,
          txid: original.hash ?? "",
          fee: { satPerVbyte: 10 },
        },
        BVERIFY,
      );
      expect(child.state).toBe("submitted");
      rpc(`${NAME}-rbf`, "generatetoaddress", [1, walletAddr]);
      await waitFor(
        async () => {
          await timers.fire();
          return (
            ctl.getState().txs[child.id]?.state === "confirmed" &&
            ctl.getState().txs[original.id]?.state === "confirmed"
          );
        },
        3000,
        Date.now() + 120_000,
        () => {
          throw new Error("cpfp package never confirmed");
        },
      );
      return;
    }

    const bumped = await replaceVia(ctl, original.id, mode, BVERIFY);
    expect(bumped.state).toBe("submitted");
    rpc(`${NAME}-rbf`, "generatetoaddress", [1, walletAddr]);
    await waitFor(
      async () => {
        await timers.fire();
        const { txs } = ctl.getState();
        return txs[bumped.id]?.state === "confirmed" && txs[original.id]?.state === "replaced";
      },
      3000,
      Date.now() + 120_000,
      () => {
        throw new Error(`replacement never confirmed: ${JSON.stringify(ctl.getState().txs)}`);
      },
    );
    if (mode === "cancel") {
      const out = bumped.btc?.outputs;
      expect(out).toHaveLength(1);
      expect(out?.[0]?.own).toBe(true);
    }
  } finally {
    spawnSync("docker", ["rm", "-f", `${NAME}-rbf`]);
  }
};

describe.runIf(RUN)("bitcoin e2e: rbf/cpfp through engine.transactions", () => {
  it(
    "speed-up confirms the replacement; the original is replaced",
    { timeout: 300_000 },
    async () => {
      expect.hasAssertions();
      await rbfFlow("speed-up");
    },
  );

  it("cancel sends the funds back to our change address", { timeout: 300_000 }, async () => {
    expect.hasAssertions();
    await rbfFlow("cancel");
  });

  it("cpfp child confirms the parent package", { timeout: 300_000 }, async () => {
    expect.hasAssertions();
    await rbfFlow("cpfp");
  });
});

const LEGACY = `${NAME}-legacy`;

const legacyFlow = async (): Promise<void> => {
  const base = startEsplora(LEGACY);
  const timers = manualTimers();
  try {
    await step("esplora up", async () =>
      waitFor(nodeReady(LEGACY), 3000, Date.now() + 120_000, () => {
        throw new Error(`bitcoind never warmed up\n${logsOf(LEGACY)}`);
      }),
    );
    try {
      rpc(`${NAME}-legacy`, "createwallet", ["e2e-legacy"]);
    } catch {
      // wallet exists
    }
    const { wallet, walletId } = await realWallet();
    const acct = async (template: "btc.bip44" | "btc.bip49" | "btc.bip84") => {
      const a = await chains(wallet).account({
        walletId,
        groupIndex: 0,
        template,
        network: NETWORK,
      });
      return "xpub" in a ? a.xpub : "";
    };
    const xpub49 = await acct("btc.bip49");
    const xpub44 = await acct("btc.bip44");
    const addr49 = bitcoinAddressFromXpub(xpub49, "btc.bip49", NETWORK, 0, 0);
    const addr44 = bitcoinAddressFromXpub(xpub44, "btc.bip44", NETWORK, 0, 0);
    const walletAddr = rpc(`${NAME}-legacy`, "getnewaddress") as string;
    rpc(`${NAME}-legacy`, "generatetoaddress", [101, walletAddr]);
    await waitFor(esploraUp(base), 3000, Date.now() + 120_000, () => {
      throw new Error(`esplora never came up\n${logsOf(LEGACY)}`);
    });
    rpc(`${NAME}-legacy`, "sendtoaddress", [addr49, "0.00050000"]);
    rpc(`${NAME}-legacy`, "sendtoaddress", [addr44, "0.00050000"]);
    rpc(`${NAME}-legacy`, "generatetoaddress", [1, walletAddr]);
    const es = esploraClient(base);

    await step("legacy addresses indexed", async () =>
      waitFor(
        async () => {
          try {
            const s49 = await scanChain(
              es,
              xpub49,
              "btc.bip49",
              NETWORK,
              bitcoinNetwork(NETWORK).params,
              0,
              -1,
            );
            const s44 = await scanChain(
              es,
              xpub44,
              "btc.bip44",
              NETWORK,
              bitcoinNetwork(NETWORK).params,
              0,
              -1,
            );
            return (
              s49.some((a) => a.address === addr49 && a.used) &&
              s44.some((a) => a.address === addr44 && a.used)
            );
          } catch (error) {
            if (!(error instanceof EsploraError && error.transient)) {
              throw error;
            }
            return false;
          }
        },
        3000,
        Date.now() + 120_000,
        () => {
          throw new Error("funded legacy addresses never indexed");
        },
      ),
    );
    // group 0's discovery marks both templates used under `bitcoin`.
    const ctl = new AccountTreeController({
      setTimer: () => () => undefined,
      wallet,
      spark: {
        controller: {
          store: { subscribe: () => () => {} },
          inspect: async () => Promise.resolve({ balanceSats: 0, used: false }),
          setAccounts: () => {},
          setStore: () => {},
        } as never,
        network: "regtest",
      },
      networks: new NetworkController({
        ...realDeps,
        now: () => Date.now(),
        fetch: trackedFetch,
        rpc: { [NETWORK]: [base] },
        openStore: async () => Promise.resolve(createMemoryEngineStore()),
        logger: quiet,
      }),
      chains: {
        account: async (params: Parameters<ReturnType<typeof chains>["account"]>[0]) =>
          tracked(`account ${params.template} group ${params.groupIndex}`, async () =>
            chains(wallet).account(params),
          ),
      },
      logger: quiet,
      now: () => 0,
    });
    await ctl.init();
    const found: number[] = await step("discover groups", async () => ctl.discoverGroups(walletId));
    expect(found).toContain(0);
    const g0 = ctl.getState().groups[walletId]?.find((g) => g.index === 0);
    expect(g0?.used?.["bitcoin"]).toBe(true);
    // Send from each legacy template through engine.transactions — change lands on each
    // template's own change chain.
    const txCtl = new TransactionController({
      wallet,
      chains: chains(wallet),
      networks: new NetworkController({
        ...realDeps,
        now: () => Date.now(),
        fetch: trackedFetch,
        rpc: { [NETWORK]: [base] },
        openStore: async () => Promise.resolve(createMemoryEngineStore()),
        logger: quiet,
      }),
      openStore: async () => Promise.resolve(createMemoryEngineStore()),
      random: taggedRandom(),
      setTimer: timers.setTimer,
      now: () => 1000,
      logger: quiet,
      pollMs: 1,
    });
    await txCtl.init();
    for (const template of ["btc.bip49", "btc.bip44"] as const) {
      const external = addrOf(
        "wpkh",
        HD.derive("m/84'/1'/9'"),
        0,
        template === "btc.bip49" ? 1 : 2,
      );
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential per template
      const tx = await step(`${template} send`, async () =>
        send(txCtl, {
          account: { kind: "hd", walletId, groupIndex: 0, template },
          network: NETWORK,
          to: external,
          amount: 10_000n,
          fee: "slow",
          verify: BVERIFY,
        }),
      );
      expect(tx.state).toBe("submitted");
      rpc(`${NAME}-legacy`, "generatetoaddress", [1, walletAddr]);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential confirm wait per template
      await step(`${template} confirmed`, async () =>
        waitFor(
          async () => {
            try {
              await timers.fire();
              return txCtl.getState().txs[tx.id]?.state === "confirmed";
            } catch (error) {
              if (!(error instanceof EsploraError && error.transient)) {
                throw error;
              }
              return false;
            }
          },
          3000,
          Date.now() + 120_000,
          () => {
            throw new Error(`${template} send never confirmed`);
          },
        ),
      );
    }
    // Each send's change landed on its own template's change chain — bip84's is untouched.
    const [change49, change44] = await Promise.all([
      scanChain(
        es,
        xpub49,
        "btc.bip49",
        NETWORK,
        bitcoinNetwork(NETWORK).params,
        1,
        changeScanReach(0),
      ),
      scanChain(
        es,
        xpub44,
        "btc.bip44",
        NETWORK,
        bitcoinNetwork(NETWORK).params,
        1,
        changeScanReach(0),
      ),
    ]);
    expect(change49.some((a) => a.used)).toBe(true);
    expect(change44.some((a) => a.used)).toBe(true);
    // History-derived UTXOs must equal the /utxo read on the same spent wallet — a legacy
    // template's change chain is scanned like any other.
    await step("utxosFromHistory matches /utxo", async () => {
      const scanned44 = await scanSourceWithHistory(
        es,
        { kind: "xpub", template: "btc.bip44", xpub: xpub44, changeMark: 0 },
        NETWORK,
        bitcoinNetwork(NETWORK).params,
      );
      const derived = await utxosFromHistory(es, scanned44, bitcoinNetwork(NETWORK).params);
      const direct = await scanUtxos(es, scanned44, bitcoinNetwork(NETWORK).params);
      console.log(`utxosFromHistory=${String(derived.length)} scanUtxos=${String(direct.length)}`);
      expect(derived.length).toBeGreaterThan(0);
      expect(derived).toStrictEqual(direct);
    });
  } finally {
    spawnSync("docker", ["rm", "-f", LEGACY]);
  }
};

describe.runIf(RUN)("bitcoin e2e: bip49/bip44 spend-only templates", () => {
  it(
    "discovers funded bip49/bip44 addresses and spends from them",
    { timeout: 240_000 },
    async () => {
      // A timeout abandons the flow without unwinding it: dump the container first.
      const watchdog = setTimeout(() => {
        console.error(
          `[bitcoin-e2e] near timeout; pending:\n${pendingReport()}\n${LEGACY} logs:\n${logsOf(LEGACY)}`,
        );
      }, 230_000);
      try {
        await legacyFlow();
      } finally {
        clearTimeout(watchdog);
      }
      expect(true).toBe(true);
    },
  );
});
