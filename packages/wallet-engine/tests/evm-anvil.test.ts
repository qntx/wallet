import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

import { createPublicClient, getAddress, http } from "viem";
import type { PublicClient } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { describe, expect, it } from "vite-plus/test";

import { verifyEvent } from "@qntx/nostr";
import type { Wallet } from "@qntx/wallet";
import { EVM_DELEGATOR } from "@qntx/wallet-chains/evm";
import { createNodeWallet, createSoftwarePasskey } from "@qntx/wallet-worker/node";
import { chains } from "@qntx/wallet/chains";

import { AccountTreeController } from "../src/accounts/controller.ts";
import { EvmChainAdapter } from "../src/chains/evm.ts";
import { ConnectionController } from "../src/connect/controller.ts";
import { Eip1193Handler } from "../src/connect/eip1193.ts";
import type { EngineLogger } from "../src/events.ts";
import { NetworkController } from "../src/networks/controller.ts";
import { RequestController } from "../src/requests/controller.ts";
import type { SparkController } from "../src/spark/controller.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";
import { STUCK_AFTER_MS } from "../src/transactions/broadcast.ts";
import { TransactionController } from "../src/transactions/controller.ts";
import { approval } from "./approval.ts";
import {
  bookDeps,
  idleNetworkDeps,
  replaceVia,
  send,
  simulateSolanaStub,
  tokensStub,
  txKey,
} from "./send-helpers.ts";
import { manualTimers } from "./support/timers.ts";
import type { ManualTimers } from "./support/timers.ts";

const NOSTR_PUBKEY = "a".repeat(64);
const RECIPIENT2 = "0x000000000000000000000000000000000000dead";
const RUN = process.env["ENGINE_E2E_ANVIL"] === "1";
const DELEGATOR_CODE = readFileSync(
  new URL("fixtures/eip7702-stateless-delegator-1.3.0.hex", import.meta.url).pathname,
  "utf8",
).trim();

const anvil = (): string => {
  const local = `${process.env["HOME"] ?? ""}/.foundry/bin/anvil`;
  return existsSync(local) ? local : execFileSync("which", ["anvil"]).toString().trim();
};
const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const account = mnemonicToAccount(MNEMONIC, { accountIndex: 0 });
const RECIPIENT = "0x00000000000000000000000000000000deadbeef";

const rpcCall = async (url: string, method: string, params: unknown[]): Promise<unknown> => {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = (await res.json()) as { result?: unknown; error?: { message: string } };
  if (body.error !== undefined) {
    throw new Error(body.error.message);
  }
  return body.result;
};

const sleep = async (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const realTimer = (ms: number, fn: () => unknown): (() => void) => {
  const id = setTimeout(fn, ms);
  return () => {
    clearTimeout(id);
  };
};

const waitFor = async (
  adapter: EvmChainAdapter,
  client: PublicClient,
  hash: string,
  deadline: number,
): Promise<"pending" | "confirmed" | "failed" | "finalized"> => {
  const found = await adapter.receipt(client, hash);
  if (found !== undefined) {
    if (found.failed) {
      return "failed";
    }
    return found.block.height <= (await adapter.finalizedHeight(client))
      ? "finalized"
      : "confirmed";
  }
  if (Date.now() >= deadline) {
    return "pending";
  }
  await sleep(300);
  return waitFor(adapter, client, hash, deadline);
};

const sendOne = async (
  adapter: EvmChainAdapter,
  client: PublicClient,
  nonce: number,
  amount: bigint,
): Promise<void> => {
  const tx = await adapter.build(
    client,
    "eip155:31337",
    account.address,
    {
      kind: "native",
      to: RECIPIENT,
      value: amount,
    },
    nonce,
  );
  expect(tx.nonce).toBe(nonce);
  const signed = await account.signTransaction({
    chainId: 31337,
    nonce: tx.nonce,
    gas: tx.gas,
    to: RECIPIENT,
    value: amount,
    maxFeePerGas: 2n * 10n ** 9n,
    maxPriorityFeePerGas: 10n ** 8n,
  });
  const hash = await adapter.broadcast(client, signed);
  const state = await waitFor(adapter, client, hash, Date.now() + 15_000);
  expect(["confirmed", "finalized"]).toContain(state);
};

describe.runIf(RUN)("anvil e2e: native transfer", () => {
  it("sends two sequential transfers, nonces n and n+1, and the recipient balance doubles", async () => {
    const port = 18545;
    const proc = execFile(anvil(), ["--port", String(port), "--silent"]);
    await sleep(1500);
    try {
      const url = `http://127.0.0.1:${port}`;
      await rpcCall(url, "anvil_setBalance", [account.address, "0xde0b6b3a7640000"]);
      const client = createPublicClient({ transport: http(url) });
      const adapter = new EvmChainAdapter();
      const amount = 10n ** 15n;
      await expect(
        adapter.simulate(
          client,
          31337,
          account.address,
          { to: RECIPIENT, value: amount, data: "0x" },
          realTimer,
        ),
      ).resolves.toStrictEqual({
        status: "success",
        changes: [{ asset: "native", amount: (-amount).toString(), verified: true }],
      });
      await sendOne(adapter, client, 0, amount);
      await sendOne(adapter, client, 1, amount);
      const balance = BigInt(
        (await rpcCall(url, "eth_getBalance", [RECIPIENT, "latest"])) as string,
      );
      expect(balance).toBe(2n * amount);
    } finally {
      proc.kill();
    }
  }, 30_000);
});

const forge = (): string => {
  const local = `${process.env["HOME"] ?? ""}/.foundry/bin/forge`;
  return existsSync(local) ? local : execFileSync("which", ["forge"]).toString().trim();
};

const compileToken = (): string => {
  const dir = execFileSync("mktemp", ["-d"]).toString().trim();
  execFileSync(forge(), ["init", "--no-commit", dir]);
  execFileSync("cp", ["tests/fixtures/TestToken.sol", `${dir}/src/TestToken.sol`]);
  execFileSync(forge(), ["build", "--root", dir]);
  const artifact = JSON.parse(
    execFileSync("cat", [`${dir}/out/TestToken.sol/TestToken.json`]).toString(),
  ) as { bytecode: { object: string } };
  return artifact.bytecode.object;
};

const pad32 = (v: bigint): string => v.toString(16).padStart(64, "0");
const nonZero = (v: bigint | undefined): bigint => v ?? 0n;

describe.runIf(RUN)("anvil e2e: erc20 transfer", () => {
  it("deploys TestToken, transfers erc20 via the adapter, recipient balance grows; intent is partial", async () => {
    const port = 18546;
    const proc = execFile(anvil(), ["--port", String(port), "--silent"]);
    await sleep(1500);
    try {
      const url = `http://127.0.0.1:${port}`;
      await rpcCall(url, "anvil_setBalance", [account.address, "0xde0b6b3a7640000"]);
      const client = createPublicClient({ transport: http(url) });
      const adapter = new EvmChainAdapter();
      const supply = 1_000_000n * 10n ** 18n;
      const initcode = `${compileToken()}${pad32(supply)}`;
      const deploySigned = await account.signTransaction({
        chainId: 31337,
        nonce: 0,
        gas: 1_500_000n,
        data: initcode as `0x${string}`,
        maxFeePerGas: 2n * 10n ** 9n,
        maxPriorityFeePerGas: 10n ** 8n,
      });
      const deployHash = await adapter.broadcast(client, deploySigned);
      expect(["confirmed", "finalized"]).toContain(
        await waitFor(adapter, client, deployHash, Date.now() + 15_000),
      );
      const receipt = (await rpcCall(url, "eth_getTransactionReceipt", [deployHash])) as {
        contractAddress: string;
      };
      const token = receipt.contractAddress as `0x${string}`;

      const amount = 500n * 10n ** 18n;
      const tx = await adapter.build(
        client,
        "eip155:31337",
        account.address,
        {
          kind: "erc20",
          token,
          to: RECIPIENT,
          value: amount,
        },
        await adapter.pendingCount(client, account.address),
      );
      expect(tx.to).toBe(getAddress(token));
      expect(tx.value).toBe(0n);
      expect(tx.data.startsWith("0xa9059cbb")).toBe(true);
      const simulated = await adapter.simulate(
        client,
        31337,
        account.address,
        { to: token, value: 0n, data: tx.data },
        realTimer,
      );
      expect(simulated).toMatchObject({
        status: "success",
        changes: [{ asset: getAddress(token), amount: (-amount).toString(), verified: false }],
      });
      const signed = await account.signTransaction({
        chainId: 31337,
        nonce: tx.nonce,
        gas: tx.gas,
        to: token,
        value: 0n,
        data: tx.data as `0x${string}`,
        maxFeePerGas: 2n * 10n ** 9n,
        maxPriorityFeePerGas: 10n ** 8n,
      });
      const hash = await adapter.broadcast(client, signed);
      expect(["confirmed", "finalized"]).toContain(
        await waitFor(adapter, client, hash, Date.now() + 15_000),
      );
      const balCall = `0x70a08231${"0".repeat(24)}${RECIPIENT.slice(2).toLowerCase()}`;
      const balance = BigInt(
        (await rpcCall(url, "eth_call", [{ to: token, data: balCall }, "latest"])) as string,
      );
      expect(balance).toBe(amount);
    } finally {
      proc.kill();
    }
  }, 60_000);
});

describe.runIf(RUN)("anvil e2e: evm replace", () => {
  it("speed-up confirms the replacement and marks the original replaced", async () => {
    const port = 18548;
    const proc = execFile(anvil(), ["--port", String(port), "--silent"]);
    await sleep(1500);
    try {
      const url = `http://127.0.0.1:${port}`;
      await rpcCall(url, "anvil_setBalance", [account.address, "0xde0b6b3a7640000"]);
      await rpcCall(url, "evm_setAutomine", [false]);
      const client = createPublicClient({ transport: http(url) });
      const adapter = new EvmChainAdapter();
      // low-fee original
      const unsigned = await adapter.build(
        client,
        "eip155:31337",
        account.address,
        {
          kind: "native",
          to: RECIPIENT,
          value: 10n ** 15n,
        },
        await adapter.pendingCount(client, account.address),
      );
      const feed = adapter.applyFee(unsigned, {
        tier: "slow",
        wei: 10n ** 9n,
        maxFeePerGas: 10n ** 9n,
        maxPriorityFeePerGas: 10n ** 8n,
      });
      const signed = await account.signTransaction({
        chainId: 31337,
        nonce: feed.nonce,
        gas: feed.gas,
        to: feed.to as `0x${string}`,

        value: feed.value,
        data: feed.data as `0x${string}`,
        maxFeePerGas: nonZero(feed.maxFeePerGas),
        maxPriorityFeePerGas: nonZero(feed.maxPriorityFeePerGas),
      });
      const hash = await adapter.broadcast(client, signed);
      // speed-up: same nonce, fee × ~1.5 → lands in the block first
      const bumped = {
        ...feed,
        maxFeePerGas: 15n * 10n ** 8n,
        maxPriorityFeePerGas: 15n * 10n ** 7n,
      };
      const bumpedSigned = await account.signTransaction({
        chainId: 31337,
        nonce: bumped.nonce,
        gas: bumped.gas,
        to: bumped.to as `0x${string}`,
        value: bumped.value,
        data: bumped.data as `0x${string}`,
        maxFeePerGas: nonZero(bumped.maxFeePerGas),
        maxPriorityFeePerGas: nonZero(bumped.maxPriorityFeePerGas),
      });
      const bumpHash = await adapter.broadcast(client, bumpedSigned);
      await rpcCall(url, "evm_mine", [{ blocks: 1 }]);
      const bumpReceipt = await adapter.receipt(client, bumpHash);
      const orig = await adapter.receipt(client, hash);
      expect(bumpReceipt?.failed).toBe(false);
      expect([undefined, true]).toContain(orig?.failed);
    } finally {
      proc.kill();
    }
  }, 30_000);
});

const anvilLogger: EngineLogger = { warn: () => {} };

const KERNEL_URL = new URL("../../wallet-worker/dist/kernel.node.js", import.meta.url);
const PASSWORD = "correct horse battery staple";
const VERIFY = { kind: "password" as const, password: PASSWORD };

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
    mnemonic: MNEMONIC,
    factor: { kind: "password", password: PASSWORD },
  });
  return { wallet, walletId: info.walletId };
};

const rig = async (
  url: string,
  timers: ManualTimers,
  fetch: typeof globalThis.fetch = globalThis.fetch.bind(globalThis),
  now: () => number = () => 1000,
) => {
  const { wallet, walletId } = await realWallet();
  const acct = {
    kind: "hd" as const,
    walletId,
    groupIndex: 0,
    template: "evm.bip44" as const,
  };
  const evmAccount = await chains(wallet).account({
    walletId,
    groupIndex: 0,
    template: "evm.bip44",
    network: "eip155:1",
  });
  const from = "address" in evmAccount ? evmAccount.address : "";
  await rpcCall(url, "anvil_setBalance", [from, "0xde0b6b3a7640000"]);
  await rpcCall(url, "evm_setAutomine", [false]);
  const ctl = new TransactionController({
    wallet,
    chains: chains(wallet),
    networks: new NetworkController({
      ...idleNetworkDeps,
      fetch,
      rpc: { "eip155:1": [url] },
      openStore: async () => Promise.resolve(createMemoryEngineStore()),
      logger: anvilLogger,
    }),
    openStore: async () => Promise.resolve(createMemoryEngineStore()),
    random: taggedRandom(),
    setTimer: timers.setTimer,
    now,
    logger: anvilLogger,
    pollMs: 1,
  });
  await ctl.init();
  return { ctl, acct, from };
};

describe.runIf(RUN)("anvil e2e: engine.transactions replace", () => {
  it("speed-up confirms the replacement and marks the original replaced", async () => {
    const port = 18551;
    const proc = execFile(anvil(), ["--port", String(port), "--chain-id", "1", "--silent"]);
    await sleep(1500);
    const timers = manualTimers();
    try {
      const url = `http://127.0.0.1:${port}`;
      const { ctl, acct } = await rig(url, timers);
      const original = await send(ctl, {
        account: acct,
        network: "eip155:1",
        to: RECIPIENT,
        amount: 10n ** 15n,
        fee: "slow",
        verify: VERIFY,
      });
      expect(original.state).toBe("submitted");
      const bumped = await replaceVia(ctl, original.id, "speed-up", VERIFY);
      expect(bumped.state).toBe("submitted");
      expect(bumped.nonce).toBe(original.nonce);
      await rpcCall(url, "evm_mine", [{ blocks: 1 }]);
      await timers.fire();
      const { txs } = ctl.getState();
      expect(txs[bumped.id]?.state).toBe("confirmed");
      expect(txs[original.id]?.state).toBe("replaced");
    } finally {
      proc.kill();
    }
  }, 60_000);

  it("a max send's speed-up mines at the reduced value and replaces the original", async () => {
    const port = 18563;
    const proc = execFile(anvil(), ["--port", String(port), "--chain-id", "1", "--silent"]);
    await sleep(1500);
    const timers = manualTimers();
    try {
      const url = `http://127.0.0.1:${port}`;
      const { ctl, acct } = await rig(url, timers);
      const original = await send(ctl, {
        account: acct,
        network: "eip155:1",
        to: RECIPIENT,
        amount: "max",
        fee: { maxFeePerGas: 2n * 10n ** 9n, maxPriorityFeePerGas: 10n ** 8n },
        verify: VERIFY,
      });
      expect(original.state).toBe("submitted");
      const originalWire = (await rpcCall(url, "eth_getTransactionByHash", [original.hash])) as {
        readonly value: string;
      } | null;
      expect(originalWire).toMatchObject({ value: expect.any(String) });

      const bumped = await replaceVia(ctl, original.id, "speed-up", VERIFY);
      expect(bumped.state).toBe("submitted");
      const bumpedWire = (await rpcCall(url, "eth_getTransactionByHash", [bumped.hash])) as {
        readonly value: string;
      } | null;
      expect(bumpedWire).toMatchObject({ value: expect.any(String) });
      expect(BigInt((bumpedWire as { value: string }).value)).toBeLessThan(
        BigInt((originalWire as { value: string }).value),
      );

      await rpcCall(url, "evm_mine", [{ blocks: 1 }]);
      await timers.fire();
      const { txs } = ctl.getState();
      expect(txs[bumped.id]?.state).toBe("confirmed");
      expect(txs[original.id]?.state).toBe("replaced");
      const recipient = BigInt(
        (await rpcCall(url, "eth_getBalance", [RECIPIENT, "latest"])) as string,
      );
      expect(recipient).toBe(BigInt((bumpedWire as { value: string }).value));
    } finally {
      proc.kill();
    }
  }, 60_000);

  it("cancel confirms a self-transfer; the original is replaced and the recipient gets nothing", async () => {
    const port = 18552;
    const proc = execFile(anvil(), ["--port", String(port), "--chain-id", "1", "--silent"]);
    await sleep(1500);
    const timers = manualTimers();
    try {
      const url = `http://127.0.0.1:${port}`;
      const { ctl, acct } = await rig(url, timers);
      const original = await send(ctl, {
        account: acct,
        network: "eip155:1",
        to: RECIPIENT,
        amount: 10n ** 15n,
        fee: "slow",
        verify: VERIFY,
      });
      const cancelled = await replaceVia(ctl, original.id, "cancel", VERIFY);
      expect(cancelled.state).toBe("submitted");
      await rpcCall(url, "evm_mine", [{ blocks: 1 }]);
      await timers.fire();
      const { txs } = ctl.getState();
      expect(txs[cancelled.id]?.state).toBe("confirmed");
      expect(txs[original.id]?.state).toBe("replaced");
      const balance = BigInt(
        (await rpcCall(url, "eth_getBalance", [RECIPIENT, "latest"])) as string,
      );
      expect(balance).toBe(0n);
    } finally {
      proc.kill();
    }
  }, 60_000);

  it("rebroadcasts a dropped transaction until it is mined", async () => {
    const port = 18553;
    const proc = execFile(anvil(), ["--port", String(port), "--chain-id", "1", "--silent"]);
    await sleep(1500);
    const timers = manualTimers();
    const pollAll = async () => {
      await timers.fire();
    };
    try {
      const url = `http://127.0.0.1:${port}`;
      const { ctl, acct } = await rig(url, timers);
      const original = await send(ctl, {
        account: acct,
        network: "eip155:1",
        to: RECIPIENT,
        amount: 10n ** 15n,
        fee: "slow",
        verify: VERIFY,
      });
      const hash = String(original.hash);
      await expect(rpcCall(url, "eth_getTransactionByHash", [hash])).resolves.not.toBeNull();
      await rpcCall(url, "anvil_dropTransaction", [hash]);
      await expect(rpcCall(url, "eth_getTransactionByHash", [hash])).resolves.toBeNull();
      await pollAll();
      await expect(rpcCall(url, "eth_getTransactionByHash", [hash])).resolves.not.toBeNull();
      expect(ctl.getState().txs[original.id]?.state).toBe("submitted");
      await rpcCall(url, "evm_mine", [{ blocks: 1 }]);
      await pollAll();
      expect(ctl.getState().txs[original.id]?.state).toBe("confirmed");
    } finally {
      proc.kill();
    }
  }, 60_000);
});

describe.runIf(RUN)("anvil e2e: custom fees", () => {
  it("a custom-fee send lands with an effective gas price at most the custom maxFeePerGas", async () => {
    const port = 18560;
    const proc = execFile(anvil(), ["--port", String(port), "--chain-id", "1", "--silent"]);
    await sleep(1500);
    const timers = manualTimers();
    try {
      const url = `http://127.0.0.1:${port}`;
      const { ctl, acct } = await rig(url, timers);
      const maxFeePerGas = 2n * 10n ** 9n;
      const tx = await send(ctl, {
        account: acct,
        network: "eip155:1",
        to: RECIPIENT,
        amount: 10n ** 15n,
        fee: { maxFeePerGas, maxPriorityFeePerGas: 10n ** 8n },
        verify: VERIFY,
      });
      expect(tx.state).toBe("submitted");
      await rpcCall(url, "evm_mine", [{ blocks: 1 }]);
      await timers.fire();
      expect(ctl.getState().txs[tx.id]?.state).toBe("confirmed");
      const receipt = (await rpcCall(url, "eth_getTransactionReceipt", [String(tx.hash)])) as {
        effectiveGasPrice: string;
      };
      expect(BigInt(receipt.effectiveGasPrice)).toBeLessThanOrEqual(maxFeePerGas);
      const balance = BigInt(
        (await rpcCall(url, "eth_getBalance", [RECIPIENT, "latest"])) as string,
      );
      expect(balance).toBe(10n ** 15n);
    } finally {
      proc.kill();
    }
  }, 60_000);

  it("a native max send lands and leaves exactly the refunded headroom", async () => {
    const port = 18562;
    const proc = execFile(anvil(), ["--port", String(port), "--chain-id", "1", "--silent"]);
    await sleep(1500);
    const timers = manualTimers();
    try {
      const url = `http://127.0.0.1:${port}`;
      const { ctl, acct, from } = await rig(url, timers);
      const before = BigInt((await rpcCall(url, "eth_getBalance", [from, "latest"])) as string);
      const maxFeePerGas = 2n * 10n ** 9n;
      const tx = await send(ctl, {
        account: acct,
        network: "eip155:1",
        to: RECIPIENT,
        amount: "max",
        fee: { maxFeePerGas, maxPriorityFeePerGas: 10n ** 8n },
        verify: VERIFY,
      });
      expect(tx.state).toBe("submitted");
      await rpcCall(url, "evm_mine", [{ blocks: 1 }]);
      await timers.fire();
      expect(ctl.getState().txs[tx.id]?.state).toBe("confirmed");
      const receipt = (await rpcCall(url, "eth_getTransactionReceipt", [String(tx.hash)])) as {
        effectiveGasPrice: string;
        gasUsed: string;
      };
      const after = BigInt((await rpcCall(url, "eth_getBalance", [from, "latest"])) as string);
      /* The build prices the transaction's gas limit at maxFeePerGas; what comes back is that
         worst-case fee minus what the mined transaction actually burned. */
      const txRow = (await rpcCall(url, "eth_getTransactionByHash", [String(tx.hash)])) as {
        gas: string;
      };
      const expected =
        BigInt(txRow.gas) * maxFeePerGas -
        BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice);
      expect(after).toBe(expected);
      // The recipient gets exactly the resolved value: the balance minus the worst-case fee.
      const recipient = BigInt(
        (await rpcCall(url, "eth_getBalance", [RECIPIENT, "latest"])) as string,
      );
      expect(recipient).toBe(before - BigInt(txRow.gas) * maxFeePerGas);
    } finally {
      proc.kill();
    }
  }, 60_000);

  it("a speed-up with a custom fee lands the replacement", async () => {
    const port = 18561;
    const proc = execFile(anvil(), ["--port", String(port), "--chain-id", "1", "--silent"]);
    await sleep(1500);
    const timers = manualTimers();
    try {
      const url = `http://127.0.0.1:${port}`;
      const { ctl, acct } = await rig(url, timers);
      const original = await send(ctl, {
        account: acct,
        network: "eip155:1",
        to: RECIPIENT,
        amount: 10n ** 15n,
        fee: "slow",
        verify: VERIFY,
      });
      expect(original.state).toBe("submitted");
      const bumped = await replaceVia(ctl, original.id, "speed-up", VERIFY, {
        fee: { maxFeePerGas: 4n * 10n ** 9n, maxPriorityFeePerGas: 10n ** 9n },
      });
      expect(bumped.state).toBe("submitted");
      expect(bumped.nonce).toBe(original.nonce);
      await rpcCall(url, "evm_mine", [{ blocks: 1 }]);
      await timers.fire();
      const { txs } = ctl.getState();
      expect(txs[bumped.id]?.state).toBe("confirmed");
      expect(txs[original.id]?.state).toBe("replaced");
      const receipt = (await rpcCall(url, "eth_getTransactionReceipt", [String(bumped.hash)])) as {
        effectiveGasPrice: string;
      };
      expect(BigInt(receipt.effectiveGasPrice)).toBeLessThanOrEqual(4n * 10n ** 9n);
    } finally {
      proc.kill();
    }
  }, 60_000);
});

describe.runIf(RUN)("anvil e2e: reorg and finality", () => {
  it("a reorged send returns to submitted, rebroadcasts, re-mines and finalizes", async () => {
    const port = 18554;
    const proc = execFile(anvil(), ["--port", String(port), "--chain-id", "1", "--silent"]);
    await sleep(1500);
    const timers = manualTimers();
    try {
      const url = `http://127.0.0.1:${port}`;
      const { ctl, acct } = await rig(url, timers);
      const tx = await send(ctl, {
        account: acct,
        network: "eip155:1",
        to: RECIPIENT,
        amount: 10n ** 15n,
        fee: "slow",
        verify: VERIFY,
      });
      await rpcCall(url, "anvil_mine", [1]);
      await timers.fire();
      const mined = ctl.getState().txs[tx.id];
      expect(mined?.state).toBe("confirmed");
      const firstBlock = mined?.block;
      expect(firstBlock?.hash).toMatch(/^0x[0-9a-f]{64}$/);
      expect(mined?.final).toBe(false);

      /* One-block reorg: the receipt is gone and the block at that height carries another hash. */
      await rpcCall(url, "anvil_reorg", [1, []]);
      await timers.fire();
      const back = ctl.getState().txs[tx.id];
      expect(back?.state).toBe("submitted");
      expect(back?.block).toBeUndefined();
      expect(back?.final).toBeUndefined();

      /* The live poll rebroadcasts the persisted raw; the next mine lands a new block record. */
      await timers.fire();
      await rpcCall(url, "anvil_mine", [1]);
      await timers.fire();
      const again = ctl.getState().txs[tx.id];
      expect(again?.state).toBe("confirmed");
      expect(again?.final).toBe(false);
      expect(again?.block?.hash?.toLowerCase()).not.toBe(firstBlock?.hash?.toLowerCase());

      /* Anvil's finalized tag trails the head by 64: mine past it and the row goes final. */
      await rpcCall(url, "anvil_mine", [65]);
      await timers.fire();
      const done = ctl.getState().txs[tx.id];
      expect(done?.state).toBe("confirmed");
      expect(done?.final).toBe(true);
      expect(timers.armed()).toBe(0);
    } finally {
      proc.kill();
    }
  }, 60_000);
});

const groupAt = (
  ctl: AccountTreeController,
  walletId: string,
  index: number,
): { readonly used?: Readonly<Record<string, boolean>> } => {
  const groups = ctl.getState().groups[walletId];
  const g = groups === undefined ? undefined : groups.find((x) => x.index === index);
  if (g === undefined) {
    throw new Error(`group ${index} missing`);
  }
  return g;
};
const evmUsedAt = (ctl: AccountTreeController, walletId: string, index: number): boolean =>
  groupAt(ctl, walletId, index).used?.["evm"] ?? false;

const g1AddressOf = (acct: unknown): string => {
  const a =
    typeof acct === "object" && acct !== null && "address" in acct ? acct.address : undefined;
  if (typeof a !== "string") {
    throw new TypeError("no evm address");
  }
  return a;
};

describe.runIf(RUN)("anvil e2e: account discovery", () => {
  it("finds group 1 used on EVM only and stops after two unused", { timeout: 60_000 }, async () => {
    const port = 18556;
    const proc = execFile(anvil(), ["--port", String(port), "--chain-id", "1", "--silent"]);
    await sleep(1500);
    try {
      const url = `http://127.0.0.1:${port}`;
      const { wallet, walletId } = await realWallet();
      const g1 = await chains(wallet).account({
        walletId,
        groupIndex: 1,
        template: "evm.bip44",
        network: "eip155:1",
      });
      const g1Addr = g1AddressOf(g1);
      await rpcCall(url, "anvil_setBalance", [g1Addr, "0xde0b6b3a7640000"]);
      const spark = {
        store: { subscribe: () => () => {} },
        inspect: async () => Promise.resolve({ balanceSats: 0, used: false }),
        setAccounts: () => {},
        setStore: () => {},
      } as never;
      const ctl = new AccountTreeController({
        setTimer: () => () => undefined,
        wallet,
        chains: { account: async (params) => chains(wallet).account(params) },
        spark: { controller: spark, network: "regtest" },
        networks: new NetworkController({
          ...idleNetworkDeps,
          fetch: globalThis.fetch.bind(globalThis),
          rpc: { "eip155:1": [url] },
          openStore: async () => Promise.resolve(createMemoryEngineStore()),
          logger: anvilLogger,
        }),
        logger: anvilLogger,
        now: () => 0,
      });
      await ctl.init();
      const found = await ctl.discoverGroups(walletId);
      expect(found).toStrictEqual([0, 1]);
      expect(evmUsedAt(ctl, walletId, 1)).toBe(true);
    } finally {
      proc.kill();
    }
  });
});

describe.runIf(RUN)("anvil e2e: dApp eth_sendTransaction", () => {
  it("rebuilds nonce and fees, keeps the dApp's gas as a floor, and broadcasts after approval", async () => {
    const port = 18552;
    const proc = execFile(anvil(), ["--port", String(port), "--silent", "--chain-id", "1"]);
    await sleep(1500);
    try {
      const url = `http://127.0.0.1:${port}`;
      const { wallet, walletId } = await realWallet();
      const evmAccount = await chains(wallet).account({
        walletId,
        groupIndex: 0,
        template: "evm.bip44",
        network: "eip155:1",
      });
      const from = addressOfAccount(evmAccount);
      await rpcCall(url, "anvil_setBalance", [from, "0xde0b6b3a7640000"]);
      const random = taggedRandom();
      const networks = new NetworkController({
        ...idleNetworkDeps,
        fetch: globalThis.fetch.bind(globalThis),
        rpc: { "eip155:1": [url] },
        openStore: async () => Promise.resolve(createMemoryEngineStore()),
        logger: anvilLogger,
      });
      const timers = manualTimers();
      const transactions = new TransactionController({
        wallet,
        chains: chains(wallet),
        networks,
        openStore: async () => Promise.resolve(createMemoryEngineStore()),
        random,
        setTimer: timers.setTimer,
        now: () => 1000,
        logger: anvilLogger,
        pollMs: 1,
      });
      await transactions.init();
      const requests = new RequestController({
        phishing: { check: () => "clear" },
        blindSigning: () => false,
        simulateSolana: simulateSolanaStub,
        tokens: tokensStub,
        transactions,
        ...bookDeps(),
        spark: {} as SparkController,
        nostrSign: async () => Promise.reject(new Error("nostr-sign is not wired in this test")),
        bitcoinPrepare: async () => Promise.reject(new Error("unused")),
        bitcoinSignPsbts: async () => Promise.reject(new Error("unused")),
        bitcoinSign: async () => Promise.reject(new Error("unused")),
        solanaSign: async () => {
          await Promise.resolve();
          throw new Error("solana-sign is not wired in this test");
        },
        fetch: globalThis.fetch.bind(globalThis),
        random,
        now: () => 1000,
        setTimer: () => () => {},
        logger: anvilLogger,
      });
      await requests.init();
      const connections = new ConnectionController({
        phishing: { check: () => "clear" },
        setTimer: () => () => {},
        openStore: async () => Promise.resolve(createMemoryEngineStore()),
        random,
        now: () => 1000,
        logger: anvilLogger,
        allowLocalhost: false,
        selectedGroup: () => ({ walletId, groupIndex: 0 }),
        onSelectedGroup: () => () => undefined,
        invalidateAll: () => undefined,
        evmAddress: async () => Promise.resolve(from),
        bitcoinAddress: async () => Promise.resolve("bc1qunused"),
        solanaAddress: async () => Promise.resolve(from),
        tronAddress: async () => Promise.resolve(from),
        enabledNetworks: () => ["eip155:1"],
        nostrPubkey: async () => Promise.resolve(NOSTR_PUBKEY),
        invalidate: (origin) => {
          requests.invalidateOrigin(origin);
        },
      });
      await connections.init();
      const handler = new Eip1193Handler({
        connections,
        requests,
        networks,
        defaultNetwork: () => "eip155:1",
        isTracked: () => false,
        delegationState: async () => {
          await Promise.resolve();
          return { supported: true, state: "none" };
        },
        batches: {
          record: async () => {
            await Promise.resolve();
          },
          get: () => undefined,
        },
        txById: () => undefined,
        showCallsStatus: () => undefined,
        now: () => 0,
        random: (n) => new Uint8Array(n),
      });
      const site = "https://app.example";
      const connecting = handler.handle(site, { method: "eth_requestAccounts" });
      await waitUntil(() => connections.pending().length === 1);
      await connections.approveConnection(soleId(connections.pending()), {
        accounts: [from],
        network: "eip155:1",
      });
      await connecting;

      const before = BigInt(
        (await rpcCall(url, "eth_getBalance", [RECIPIENT, "latest"])) as string,
      );
      const sending = handler.handle(site, {
        method: "eth_sendTransaction",
        params: [
          {
            from,
            to: RECIPIENT,
            value: "0x38d7ea4c68000",
            gas: "0x30d40",
            nonce: "0x63",
            maxFeePerGas: "0x1",
            maxPriorityFeePerGas: "0x1",
          },
        ],
      });
      await waitUntil(() => Object.values(requests.getState().requests).length === 1);
      const pending = soleRequest(requests.getState().requests);
      expect(pending.origin).toStrictEqual({ kind: "browser", origin: site });
      expect(pending.simulation).toStrictEqual({
        status: "success",
        changes: [{ asset: "native", amount: (-0x38d7ea4c68000n).toString(), verified: true }],
      });
      expect(pending.checks).not.toContain("simulation-unavailable");
      await requests.approve(pending.id, "evm-sign", approval(pending, VERIFY));
      const hash = (await sending) as string;

      const state = await waitFor(
        new EvmChainAdapter(),
        createPublicClient({ transport: http(url) }),
        hash,
        Date.now() + 15_000,
      );
      expect(["confirmed", "finalized"]).toContain(state);
      const mined = (await rpcCall(url, "eth_getTransactionByHash", [hash])) as {
        nonce: string;
        gas: string;
        maxFeePerGas: string;
      };
      expect(BigInt(mined.nonce)).toBe(0n);
      expect(BigInt(mined.gas)).toBeGreaterThanOrEqual(0x30d40n);
      expect(BigInt(mined.maxFeePerGas)).toBeGreaterThan(1n);
      const after = BigInt((await rpcCall(url, "eth_getBalance", [RECIPIENT, "latest"])) as string);
      expect(after - before).toBe(0x38d7ea4c68000n);
      await wallet.destroy();
    } finally {
      proc.kill();
    }
  }, 60_000);
});

describe.runIf(RUN)("anvil e2e: wallet_sendCalls", () => {
  // @spec WE-SENDCALLS-RESERVE
  it("a two-call batch upgrades the account and reports 200 with one receipt", async () => {
    const port = 18557;
    const proc = execFile(anvil(), [
      "--port",
      String(port),
      "--silent",
      "--chain-id",
      "1",
      "--hardfork",
      "prague",
    ]);
    await sleep(1500);
    try {
      const url = `http://127.0.0.1:${port}`;
      const { wallet, walletId } = await realWallet();
      const evmAccount = await chains(wallet).account({
        walletId,
        groupIndex: 0,
        template: "evm.bip44",
        network: "eip155:1",
      });
      const from = addressOfAccount(evmAccount);
      /* Two 1-ether calls plus gas and the 7702 intrinsic — give the account headroom. */
      await rpcCall(url, "anvil_setBalance", [from, "0x8ac7230489e80000"]);
      await rpcCall(url, "anvil_setCode", [EVM_DELEGATOR.address, DELEGATOR_CODE]);
      const random = taggedRandom();
      const networks = new NetworkController({
        ...idleNetworkDeps,
        fetch: globalThis.fetch.bind(globalThis),
        rpc: { "eip155:1": [url] },
        openStore: async () => Promise.resolve(createMemoryEngineStore()),
        logger: anvilLogger,
      });
      const timers = manualTimers();
      const transactions = new TransactionController({
        wallet,
        chains: chains(wallet),
        networks,
        openStore: async () => Promise.resolve(createMemoryEngineStore()),
        random,
        setTimer: timers.setTimer,
        now: () => 1000,
        logger: anvilLogger,
        pollMs: 1,
      });
      await transactions.init();
      const requests = new RequestController({
        phishing: { check: () => "clear" },
        blindSigning: () => false,
        simulateSolana: simulateSolanaStub,
        tokens: tokensStub,
        transactions,
        ...bookDeps(),
        spark: {} as SparkController,
        nostrSign: async () => Promise.reject(new Error("nostr-sign is not wired in this test")),
        bitcoinPrepare: async () => Promise.reject(new Error("unused")),
        bitcoinSignPsbts: async () => Promise.reject(new Error("unused")),
        bitcoinSign: async () => Promise.reject(new Error("unused")),
        solanaSign: async () => Promise.reject(new Error("unused")),
        fetch: globalThis.fetch.bind(globalThis),
        random,
        now: () => 1000,
        setTimer: () => () => {},
        logger: anvilLogger,
      });
      await requests.init();
      const connections = new ConnectionController({
        phishing: { check: () => "clear" },
        setTimer: () => () => {},
        openStore: async () => Promise.resolve(createMemoryEngineStore()),
        random,
        now: () => 1000,
        logger: anvilLogger,
        allowLocalhost: false,
        selectedGroup: () => ({ walletId, groupIndex: 0 }),
        onSelectedGroup: () => () => undefined,
        invalidateAll: () => undefined,
        evmAddress: async () => Promise.resolve(from),
        bitcoinAddress: async () => Promise.resolve("bc1qunused"),
        solanaAddress: async () => Promise.resolve(from),
        tronAddress: async () => Promise.resolve(from),
        enabledNetworks: () => ["eip155:1"],
        nostrPubkey: async () => Promise.resolve(NOSTR_PUBKEY),
        invalidate: (origin) => {
          requests.invalidateOrigin(origin);
        },
      });
      await connections.init();
      const handler = new Eip1193Handler({
        connections,
        requests,
        networks,
        defaultNetwork: () => "eip155:1",
        isTracked: () => false,
        delegationState: async (account, network) => transactions.delegationState(account, network),
        batches: {
          record: async (record) => transactions.recordBatch(record),
          get: (origin, id) => transactions.batchById(origin, id),
        },
        txById: (id) => transactions.txById(id),
        showCallsStatus: () => undefined,
        now: () => 0,
        random,
      });
      const site = "https://app.example";
      const connecting = handler.handle(site, { method: "eth_requestAccounts" });
      await waitUntil(() => connections.pending().length === 1);
      await connections.approveConnection(soleId(connections.pending()), {
        accounts: [from],
        network: "eip155:1",
      });
      await connecting;

      const sendCalls = async () => {
        const pending_ = handler.handle(site, {
          method: "wallet_sendCalls",
          params: [
            {
              version: "2.0.0",
              chainId: "0x1",
              atomicRequired: true,
              calls: [
                { to: RECIPIENT, value: "0xde0b6b3a7640000" },
                { to: RECIPIENT2, value: "0xde0b6b3a7640000" },
              ],
            },
          ],
        });
        await waitUntil(() =>
          Object.values(requests.getState().requests).some((r) => r.stage === "awaiting-approval"),
        );
        const pending = Object.values(requests.getState().requests).find(
          (r) => r.stage === "awaiting-approval",
        );
        // oxlint-disable-next-line unicorn/prefer-ternary, vitest/no-conditional-in-test -- dispatch on the pending method
        if (pending?.method === "evm-batch") {
          await requests.approve(pending.id, "evm-batch", approval(pending, VERIFY));
        } else {
          // oxlint-disable-next-line vitest/no-conditional-in-test -- narrowing find
          await requests.approve(pending?.id ?? "", "evm-sign", approval(pending, VERIFY));
        }
        return (await pending_) as { id: string };
      };
      const first = await sendCalls();
      const batchTx = Object.values(transactions.getState().txs).find((tx) =>
        transactions.batchById(site, first.id)?.txIds.includes(tx.id),
      );
      expect(batchTx?.hash).toBeDefined();
      const parsed = await rpcCall(url, "eth_getTransactionByHash", [batchTx?.hash]);
      expect((parsed as { type: string }).type).toBe("0x4");
      const reply = (await handler.handle(site, {
        method: "wallet_getCallsStatus",
        params: [first.id],
      })) as { status: number; atomic: boolean; receipts?: unknown[] };
      expect(reply.atomic).toBe(true);
      await rpcCall(url, "evm_mine", [{ blocks: 1 }]);
      await timers.fire();
      const reply2 = (await handler.handle(site, {
        method: "wallet_getCallsStatus",
        params: [first.id],
      })) as { status: number; receipts?: unknown[] };
      expect(reply2.status).toBe(200);
      expect(reply2.receipts).toHaveLength(1);
      const balances = await Promise.all(
        [RECIPIENT, RECIPIENT2].map(async (target) =>
          BigInt((await rpcCall(url, "eth_getBalance", [target, "latest"])) as string),
        ),
      );
      for (const balance of balances) {
        expect(balance).toBe(0xde0b6b3a7640000n);
      }
      /* The account is now delegated: the same batch is a plain eip1559 self-call. */
      const second = await sendCalls();
      expect(second.id).not.toBe(first.id);
      const batchTx2 = Object.values(transactions.getState().txs).find((tx) =>
        transactions.batchById(site, second.id)?.txIds.includes(tx.id),
      );
      const parsed2 = await rpcCall(url, "eth_getTransactionByHash", [batchTx2?.hash]);
      expect((parsed2 as { type: string }).type).toBe("0x2");
      await rpcCall(url, "evm_mine", [{ blocks: 1 }]);
      await timers.fire();
      const reply3 = (await handler.handle(site, {
        method: "wallet_getCallsStatus",
        params: [second.id],
      })) as { status: number };
      expect(reply3.status).toBe(200);
      await wallet.destroy();
    } finally {
      proc.kill();
    }
  }, 120_000);
});

const addressOfAccount = (account: object): string =>
  "address" in account && typeof account.address === "string" ? account.address : "";

const soleId = (list: ReadonlyArray<{ readonly id: string }>): string => {
  const [first] = list;
  if (first === undefined) {
    throw new Error("nothing pending");
  }
  return first.id;
};

const soleRequest = <T extends { readonly id: string }>(requests: Record<string, T>): T => {
  const [first] = Object.values(requests);
  if (first === undefined) {
    throw new Error("no request");
  }
  return first;
};

const waitUntil = async (check: () => boolean, deadline = Date.now() + 10_000): Promise<void> => {
  if (check()) {
    return;
  }
  if (Date.now() >= deadline) {
    throw new Error("timed out");
  }
  await sleep(50);
  return waitUntil(check, deadline);
};

/* Parks every eth_sendRawTransaction until release(); parked calls then answer in arrival
   order — refuseFirst(n) gives the first n a JSON-RPC error (a refused send), setDrop(true)
   makes a send's outcome vanish into the network (an unknown send). */
const sendGate = () => {
  const arrived: number[] = [];
  let releaseGate = (): void => {};
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  let refused = 0;
  let drop = false;
  const fetch = (async (...args: Parameters<typeof globalThis.fetch>) => {
    const [, init] = args;
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as { method?: string; id?: unknown })
        : {};
    if (body.method === "eth_sendRawTransaction") {
      const slot = arrived.length;
      arrived.push(slot);
      await gate;
      if (slot < refused) {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id ?? null,
          error: { code: -32000, message: "insufficient funds for gas * price + value" },
        });
      }
      if (drop) {
        throw new TypeError("fetch failed");
      }
    }
    return globalThis.fetch(...args);
  }) as typeof globalThis.fetch;
  return {
    fetch,
    arrived,
    release: releaseGate,
    refuseFirst: (n: number) => {
      refused = n;
    },
    setDrop: (value: boolean) => {
      drop = value;
    },
  };
};

const sendE2e = async (
  ctl: TransactionController,
  acct: { kind: "hd"; walletId: string; groupIndex: number; template: "evm.bip44" },
) =>
  send(ctl, {
    account: acct,
    network: "eip155:1",
    to: RECIPIENT,
    amount: 10n ** 15n,
    fee: "slow",
    verify: VERIFY,
  });

describe.runIf(RUN)("anvil e2e: a released lower nonce is re-filled", () => {
  it("a refused send frees its nonce: the next send signs it, not one above", async () => {
    const port = 18560;
    const proc = execFile(anvil(), ["--port", String(port), "--chain-id", "1", "--silent"]);
    await sleep(1500);
    const timers = manualTimers();
    const gate = sendGate();
    try {
      const url = `http://127.0.0.1:${port}`;
      const { ctl, acct, from } = await rig(url, timers, gate.fetch);
      const aSend = sendE2e(ctl, acct);
      void aSend.catch(() => undefined);
      await waitUntil(() => gate.arrived.length === 1);
      const [a] = Object.values(ctl.getState().txs);
      const bSend = sendE2e(ctl, acct);
      await waitUntil(() => gate.arrived.length === 2);
      gate.refuseFirst(1);
      gate.release();
      await expect(aSend).rejects.toThrow(/insufficient funds/);
      const b = await bSend;
      expect(b.state).toBe("submitted");
      expect(b.nonce).toBe(1);
      expect(ctl.getState().txs[txKey(a)]?.state).toBe("failed");
      const c = await sendE2e(ctl, acct);
      expect(c.state).toBe("submitted");
      expect(c.nonce).toBe(0);
      await rpcCall(url, "evm_mine", [{ blocks: 1 }]);
      await timers.fire();
      const { txs } = ctl.getState();
      expect(txs[b.id]?.state).toBe("confirmed");
      expect(txs[c.id]?.state).toBe("confirmed");
      const count = await rpcCall(url, "eth_getTransactionCount", [from, "latest"]);
      expect(Number(BigInt(String(count)))).toBe(2);
    } finally {
      proc.kill();
    }
  }, 120_000);

  it("a lost send stuck after the window keeps its nonce — speed-up is the way through", async () => {
    const port = 18561;
    const proc = execFile(anvil(), ["--port", String(port), "--chain-id", "1", "--silent"]);
    await sleep(1500);
    const timers = manualTimers();
    const gate = sendGate();
    gate.release();
    const clock = { t: 1000 };
    try {
      const url = `http://127.0.0.1:${port}`;
      const { ctl, acct, from } = await rig(url, timers, gate.fetch, () => clock.t);
      gate.setDrop(true);
      const a = await sendE2e(ctl, acct);
      expect(a.state).toBe("submitted");
      expect(a.nonce).toBe(0);
      gate.setDrop(false);
      const b = await sendE2e(ctl, acct);
      expect(b.state).toBe("submitted");
      expect(b.nonce).toBe(1);
      gate.setDrop(true);
      await timers.fire();
      clock.t += STUCK_AFTER_MS + 1000;
      await timers.fire();
      // Never terminal on a timer: A marks stuck and keeps holding nonce 0, so C signs 2.
      expect(ctl.getState().txs[a.id]?.state).toBe("submitted");
      expect(ctl.getState().txs[a.id]?.stuck).toBe(true);
      gate.setDrop(false);
      const c = await sendE2e(ctl, acct);
      expect(c.state).toBe("submitted");
      expect(c.nonce).toBe(2);
      // The remedy is explicit: a speed-up signs nonce 0 again and outbids whatever pool copy
      // may exist; it lands and the original is replaced.
      const bumped = await replaceVia(ctl, a.id, "speed-up", VERIFY);
      expect(bumped.state).toBe("submitted");
      expect(bumped.nonce).toBe(0);
      await rpcCall(url, "evm_mine", [{ blocks: 1 }]);
      await timers.fire();
      const { txs } = ctl.getState();
      expect(txs[bumped.id]?.state).toBe("confirmed");
      expect(txs[a.id]?.state).toBe("replaced");
      expect(txs[b.id]?.state).toBe("confirmed");
      expect(txs[c.id]?.state).toBe("confirmed");
      const count = await rpcCall(url, "eth_getTransactionCount", [from, "latest"]);
      expect(Number(BigInt(String(count)))).toBe(3);
    } finally {
      proc.kill();
    }
  }, 120_000);

  it("a send stuck above a gap carries the note until a new send fills it", async () => {
    const port = 18562;
    const proc = execFile(anvil(), ["--port", String(port), "--chain-id", "1", "--silent"]);
    await sleep(1500);
    const timers = manualTimers();
    const gate = sendGate();
    try {
      const url = `http://127.0.0.1:${port}`;
      const { ctl, acct } = await rig(url, timers, gate.fetch);
      const aSend = sendE2e(ctl, acct);
      void aSend.catch(() => undefined);
      await waitUntil(() => gate.arrived.length === 1);
      const [a] = Object.values(ctl.getState().txs);
      const bSend = sendE2e(ctl, acct);
      await waitUntil(() => gate.arrived.length === 2);
      gate.refuseFirst(1);
      gate.release();
      await expect(aSend).rejects.toThrow(/insufficient funds/);
      const b = await bSend;
      expect(b.state).toBe("submitted");
      expect(ctl.getState().txs[txKey(a)]?.state).toBe("failed");
      await timers.fire();
      const note =
        "nonce 0 below this transaction was never sent — the next send from this account fills it";
      expect(ctl.getState().txs[b.id]?.error).toBe(note);
      const c = await sendE2e(ctl, acct);
      expect(c.nonce).toBe(0);
      await timers.fire();
      expect(ctl.getState().txs[b.id]?.error).toBeUndefined();
      await rpcCall(url, "evm_mine", [{ blocks: 1 }]);
      await timers.fire();
      const { txs } = ctl.getState();
      expect(txs[b.id]?.state).toBe("confirmed");
      expect(txs[c.id]?.state).toBe("confirmed");
    } finally {
      proc.kill();
    }
  }, 120_000);
});
