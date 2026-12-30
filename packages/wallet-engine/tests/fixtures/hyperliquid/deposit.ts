import {
  encodeAbiParameters,
  encodePacked,
  isHex,
  keccak256,
  pad,
  parseAbiParameters,
  toEventSelector,
  toHex,
} from "viem";
import type { Hex } from "viem";
import { onTestFinished, vi } from "vite-plus/test";

import * as funding from "../../../src/apps/hyperliquid/funding-evidence.ts";
import type { FundingEvidence } from "../../../src/apps/hyperliquid/funding-evidence.ts";
import { hlFetch, manualTimer, restartableStore, world } from "../../apps-helpers.ts";
import type { HlState, World } from "../../apps-helpers.ts";

const profile = "v1:eip155:421614/3->eip155:998/19/1000/0";
export const T = 1_798_000_000_000;
export const gross = 12_345_678n;
export const owner = "0xad014a86ec89981cec131f3a556e2deab86b2940";
const messenger = "0x8fe6b999dc680ccfdd5bf7eb0974218be2542daa";
const usdc = "0x75faf114eafb1bdbe2f0316df893fd58ce46aa4d";
const forwarder = "0x02e39ecb8368b41bf68ff99ff351ac9864e5e2a2";
const wallet = "0x0b80659a4076e9e93c7dbe0f10675a16a3e5c206";
const transmitter = "0x1111111111111111111111111111111111111111";
const token = "0x2222222222222222222222222222222222222222";
const writer = "0x3333333333333333333333333333333333333333";
export const B = "0x1866a356e84361a4849e94937bf9dd910b9e04ba191546eba369c6ff671f10e6";
const M = "0x4444444444444444444444444444444444444444444444444444444444444444";
const N = "0x5555555555555555555555555555555555555555555555555555555555555555";
const C = "0x6666666666666666666666666666666666666666666666666666666666666666";
const blockHash = "0x7777777777777777777777777777777777777777777777777777777777777777";
const mintBlock = "0x8888888888888888888888888888888888888888888888888888888888888888";
const identifier = (n: number): Hex => toHex(n, { size: 32 });

export const evidence = (now: () => number): FundingEvidence => ({
  policyFloor: 2_000_000n,
  transmitter,
  destinationMessenger: messenger,
  destinationUsdc: token,
  eligibility: async (user) => {
    await Promise.resolve();
    return {
      profile,
      owner: user,
      active: true,
      remaining: 900_000_000n,
      deduction: 0n,
      observedAt: now(),
    };
  },
  timing: async () => {
    await Promise.resolve();
    return {
      profile,
      observedAt: now(),
      samples: [18, 29, 24, 20, 21].map((s, i) => ({
        burn: identifier(i + 1),
        credit: identifier(i + 10),
        blockTime: now() - i * 60_000 - s * 1000,
        creditTime: now() - i * 60_000,
      })),
    };
  },
  execution: async () => {
    await Promise.resolve();
    return undefined;
  },
});

export const qualify = (reader: FundingEvidence): ((next?: FundingEvidence) => void) => {
  const mock = vi.spyOn(funding, "qualifiedFunding").mockReturnValue(reader);
  onTestFinished(() => {
    mock.mockRestore();
  });
  return (next) => {
    mock.mockReturnValue(next);
  };
};

const hook = encodePacked(
  ["bytes12", "uint96", "uint32", "uint32", "address", "uint32"],
  [toHex("cctp-forward"), 0n, 0, 24, owner, 0],
);
const payload = (fee: bigint, expiry: bigint) =>
  encodePacked(
    [
      "uint32",
      "bytes32",
      "bytes32",
      "uint256",
      "bytes32",
      "uint256",
      "uint256",
      "uint256",
      "bytes",
    ],
    [1, pad(usdc), pad(forwarder), gross, pad(owner), 200_000n, fee, expiry, hook],
  );
const envelope = (nonce: Hex, threshold: number, body: Hex) =>
  encodePacked(
    [
      "uint32",
      "uint32",
      "uint32",
      "bytes32",
      "bytes32",
      "bytes32",
      "bytes32",
      "uint32",
      "uint32",
      "bytes",
    ],
    [1, 3, 19, nonce, pad(messenger), pad(messenger), pad(forwarder), 1000, threshold, body],
  );
const log = (index: number, address: string, signature: string, topics: Hex[], data: Hex) => ({
  logIndex: toHex(index),
  address,
  topics: [toEventSelector(signature), ...topics],
  data,
  removed: false,
});

const proofs = (fee = 200_000n, net = 12_145_678n) => {
  const body = payload(fee, 1000n);
  const message = envelope(N, 1000, body);
  const action = encodePacked(
    ["uint32", "bytes"],
    [
      0x0100000d,
      encodeAbiParameters(parseAbiParameters("address,address,uint32,uint32,uint64,uint64"), [
        owner,
        "0x0000000000000000000000000000000000000000",
        0xffffffff,
        0,
        0n,
        net * 100n,
      ]),
    ],
  );
  const source = { transactionHash: B, blockHash, blockNumber: "0x10" };
  const mint = { transactionHash: M, blockHash: mintBlock, blockNumber: "0x20" };
  const burnLogs = [
    log(
      2,
      transmitter,
      "MessageSent(bytes)",
      [],
      encodeAbiParameters([{ type: "bytes" }], [envelope(identifier(0), 0, payload(0n, 0n))]),
    ),
    log(
      3,
      messenger,
      "DepositForBurn(address,uint256,address,bytes32,uint32,bytes32,bytes32,uint256,uint32,bytes)",
      [pad(usdc), pad(owner), identifier(1000)],
      encodeAbiParameters(
        parseAbiParameters("uint256,bytes32,uint32,bytes32,bytes32,uint256,bytes"),
        [gross, pad(forwarder), 19, pad(messenger), pad(forwarder), 200_000n, hook],
      ),
    ),
  ];
  const mintLogs = [
    log(
      2,
      transmitter,
      "MessageReceived(address,uint32,bytes32,bytes32,uint32,bytes)",
      [pad(forwarder), N],
      encodeAbiParameters(parseAbiParameters("uint32,bytes32,uint32,bytes"), [
        3,
        pad(messenger),
        1000,
        body,
      ]),
    ),
    log(
      4,
      writer,
      "RawAction(address,bytes)",
      [pad(wallet)],
      encodeAbiParameters([{ type: "bytes" }], [action]),
    ),
    log(
      5,
      wallet,
      "SendAsset(address,uint64,uint32)",
      [pad(owner)],
      encodeAbiParameters(parseAbiParameters("uint64,uint32"), [net * 100n, 0]),
    ),
    log(
      6,
      forwarder,
      "MintAndForward(address,address,address,uint32,uint256)",
      [pad(owner), pad(wallet), pad(token)],
      encodeAbiParameters(parseAbiParameters("uint32,uint256"), [0, net]),
    ),
  ];
  return {
    burn: {
      ...source,
      status: "0x1",
      from: owner,
      to: messenger,
      logs: burnLogs.map((entry) => Object.assign(entry, source)),
    },
    mint: {
      ...mint,
      status: "0x1",
      from: forwarder,
      to: forwarder,
      logs: mintLogs.map((entry) => Object.assign(entry, mint)),
    },
    row: {
      transactionHash: B,
      logIndex: 2,
      status: "complete",
      eventNonce: N,
      attestation: `0x${"ab".repeat(65)}`,
      message,
      destinationMintTxHash: M,
    },
    link: {
      chainId: 998,
      mint: M,
      index: 4,
      hash: C,
      time: T,
      finalized: true,
      success: true,
    },
    ledger: {
      hash: C,
      time: T,
      delta: {
        type: "send",
        user: wallet,
        destination: owner,
        sourceDex: "spot",
        destinationDex: "",
        token: "USDC",
        amount: "12.145678",
        fee: "0",
      },
    },
  };
};

const depositState = () => ({
  proof: proofs(),
  mined: false,
  linked: false,
  drop: false,
  sends: new Array<string>(),
  reorg: 0,
  ledger: new Array<unknown>(),
  fees: 0,
  messages: 0,
  fee: 200_000,
  bps: 0,
  writable: true,
  afterSend: async (): Promise<void> => {
    await Promise.resolve();
  },
});

export const depositWorld = (): {
  open: () => Promise<World>;
  state: ReturnType<typeof depositState>;
  reader: FundingEvidence;
  mock: ReturnType<typeof qualify>;
  proofs: typeof proofs;
  fetch: typeof globalThis.fetch;
} => {
  const state = depositState();
  const timers = manualTimer(T);
  const store = restartableStore();
  const transactionStore = async () => {
    const session = await store();
    return {
      ...session,
      collection: (name: string) => {
        const rows = session.collection(name);
        return {
          ...rows,
          put: async (key: string, value: Uint8Array) => {
            if (!state.writable) {
              throw new Error("storage unavailable");
            }
            await rows.put(key, value);
          },
        };
      },
    };
  };
  let sequence = 0;
  const reader = {
    ...evidence(timers.now),
    execution: async () => {
      await Promise.resolve();
      return state.linked ? state.proof.link : undefined;
    },
  };
  const mock = qualify(reader);
  const hl: HlState = {
    listed: new Map(),
    maxBuilderFee: 0,
    role: "user",
    arb: { burnLimit: 500_000_000n },
    info: (body) =>
      body["type"] === "userNonFundingLedgerUpdates" && body["user"] === owner
        ? state.ledger
        : undefined,
    rpc: async (chain, method, params) => {
      const [first] = params;
      if (method === "eth_chainId") {
        return toHex(chain);
      }
      if (method === "eth_gasPrice") {
        return "0x3b9aca00";
      }
      if (method === "eth_getCode") {
        return "0x";
      }
      if (method === "eth_estimateGas") {
        return "0x30d40";
      }
      if (method === "eth_sendRawTransaction" && isHex(first)) {
        const hash = keccak256(first);
        state.sends.push(hash);
        await state.afterSend();
        if (state.drop) {
          throw new Error("lost response");
        }
        return hash;
      }
      if (method === "eth_getTransactionReceipt") {
        if (first === state.sends[0]) {
          return state.mined
            ? { transactionHash: first, blockNumber: "0x1", blockHash, status: "0x1" }
            : null;
        }
        if (first === B && chain === 421614) {
          return state.proof.burn;
        }
        if (first === M && chain === 998) {
          return state.proof.mint;
        }
        return null;
      }
      if (method === "eth_getBlockByNumber") {
        return {
          number: first === "finalized" ? "0x30" : first,
          hash: state.reorg === chain ? C : chain === 998 ? mintBlock : blockHash,
        };
      }
      return undefined;
    },
  };
  const fallback = hlFetch([], timers, hl);
  const fetch: typeof globalThis.fetch = async (input, init) => {
    if (
      input ===
      "https://iris-api-sandbox.circle.com/v2/burn/USDC/fees/3/19?forward=true&hyperCoreDeposit=true"
    ) {
      state.fees++;
      return Response.json([
        { finalityThreshold: 1000, minimumFee: state.bps, forwardFee: { high: state.fee } },
      ]);
    }
    if (input === `https://iris-api-sandbox.circle.com/v2/messages/3?transactionHash=${B}`) {
      state.messages++;
      return Response.json({ messages: [state.proof.row] });
    }
    return fallback(input, init);
  };
  const open = async () =>
    world(65, {
      timers,
      hl,
      transactionStore,
      random: (n) => new Uint8Array(n).fill(++sequence),
      rpc: { "eip155:998": ["https://hyper-evm.test/rpc"] },
      fetch,
    });
  return { state, open, mock, reader, proofs, fetch };
};
