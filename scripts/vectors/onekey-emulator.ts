/// <reference types="node" />
/* oxlint-disable typescript/no-unsafe-type-assertion -- the JSON signing-plan oracle is untyped */
/**
 * Records a live OneKey emulator session into vectors/onekey/emulator-<model>.json (default) or,
 * with --driver, the driver-level sessions into vectors/onekey/driver-<model>.json: the raw
 * request/response byte streams of (1) Initialize on a fresh device, (2) LoadDevice of the public
 * test mnemonic — the device asks a button confirm that the debug link answers — and (3) Initialize
 * again once the wallet is loaded. Replayed offline by tests/onekey-emulator.test.ts, so this
 * script deliberately uses the client's own framing and codec (the recording is the oracle, not a
 * second implementation).
 *
 * Run against a running emulator container:
 * docker run -d --name onekey-emu-classic1s-rec\
 * -p 127.0.0.1:54945-54946:54935-54936/udp onekey-emu-classic1s
 * bun scripts/vectors/onekey-emulator.ts --port 54945 --debug-port 54946
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";

import type { EvmTransaction } from "../../packages/wallet-chains/src/index.ts";
import {
  decodeTronContract,
  decodeTronRawData,
  encodeTronContract,
  encodeTronRawData,
} from "../../packages/wallet-chains/src/tron/index.ts";
import type { PromptIntent } from "../../packages/wallet-kernel/src/modules/chains/prompt.ts";
import type {
  DeviceIdentity,
  DeviceLink,
  SignContext,
} from "../../packages/wallet-kernel/src/modules/signers/driver.ts";
import { ONEKEY_DRIVER } from "../../packages/wallet-kernel/src/modules/signers/onekey/driver.ts";
import {
  bitcoinPrepare,
  signBitcoinMessage,
  signBitcoinTransaction,
} from "../../packages/wallet-kernel/src/modules/signers/onekey/protocol/bitcoin.ts";
import { initialize } from "../../packages/wallet-kernel/src/modules/signers/onekey/protocol/device.ts";
import { OneKeyError } from "../../packages/wallet-kernel/src/modules/signers/onekey/protocol/errors.ts";
import { signTypedData } from "../../packages/wallet-kernel/src/modules/signers/onekey/protocol/evm-typed-data.ts";
import {
  signEvmPersonalMessage,
  signEvmTransaction,
} from "../../packages/wallet-kernel/src/modules/signers/onekey/protocol/evm.ts";
import {
  decodeMessage,
  encodeMessage,
} from "../../packages/wallet-kernel/src/modules/signers/onekey/protocol/frame.ts";
import {
  address,
  evmPublicNode,
  publicNode,
  solanaPublicKey,
} from "../../packages/wallet-kernel/src/modules/signers/onekey/protocol/keys.ts";
import { Initialize } from "../../packages/wallet-kernel/src/modules/signers/onekey/protocol/messages.ts";
import { encode } from "../../packages/wallet-kernel/src/modules/signers/onekey/protocol/proto.ts";
import type { Exchange } from "../../packages/wallet-kernel/src/modules/signers/onekey/protocol/session.ts";
import {
  signSolanaRawMessage,
  signSolanaTransaction,
} from "../../packages/wallet-kernel/src/modules/signers/onekey/protocol/solana.ts";
import {
  signTronMessage,
  signTronTransaction,
} from "../../packages/wallet-kernel/src/modules/signers/onekey/protocol/tron.ts";
import {
  buildChangePsbt,
  buildMixedPsbt,
} from "../../packages/wallet-kernel/tests/onekey-emulator/bitcoin-fixtures.ts";
import {
  assembleEvm,
  driverAccountsNeed,
  driverSignCases,
  driverVerifyTargets,
  eip7702Case,
} from "../../packages/wallet-kernel/tests/onekey-emulator/driver-cases.ts";
import {
  LoadDevice,
  TEST_MNEMONIC,
  debugYes,
  udpExchange,
} from "../../packages/wallet-kernel/tests/onekey-emulator/index.ts";
import type { ChainTemplate } from "../../packages/wallet/src/protocol/chains.ts";
import type { DeviceIo, DeviceRequest } from "../../packages/wallet/src/protocol/hardware.ts";
import type { Wallet } from "../../packages/wallet/src/types.ts";

function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? fallback : (process.argv[at + 1] ?? fallback);
}

const HOST = arg("host", "127.0.0.1");
const PORT = Number(arg("port", "54935"));
const DEBUG_PORT = Number(arg("debug-port", "54936"));
const DEVICE = arg("model", "classic1s");
const DRIVER_MODE = process.argv.includes("--driver");
const ENGINE_MODE = process.argv.includes("--engine");
const OUT = resolve(
  arg("out", resolve(import.meta.dirname, "../../vectors/onekey")),
  ENGINE_MODE
    ? `engine-${DEVICE}.json`
    : DRIVER_MODE
      ? `driver-${DEVICE}.json`
      : `emulator-${DEVICE}.json`,
);

const exchange = udpExchange(HOST, PORT);

type Step = { request: string; response: string };
const sessions: Array<{ name: string; exchanges: Step[] }> = [];

async function step(session: { exchanges: Step[] }, data: Uint8Array): Promise<Uint8Array> {
  const response = await exchange(data);
  session.exchanges.push({ request: bytesToHex(data), response: bytesToHex(response) });
  return response;
}

const initializeRequest = (): Uint8Array =>
  encodeMessage(Initialize.typeId, encode(Initialize, {}));

const uninitialized = { name: "uninitialized", exchanges: [] as Step[] };
const first = decodeMessage(await step(uninitialized, initializeRequest()));
if (first.type !== 17) {
  throw new Error(`expected Features, got message type ${first.type}`);
}

const load = { name: "load-device", exchanges: [] as Step[] };
const buttonRequest = decodeMessage(
  await step(
    load,
    encodeMessage(
      LoadDevice.typeId,
      encode(LoadDevice, { mnemonics: [TEST_MNEMONIC], label: "OneKey" }),
    ),
  ),
);
if (buttonRequest.type !== 26) {
  throw new Error(`expected ButtonRequest, got message type ${buttonRequest.type}`);
}
// The device waits for the physical confirm; the debug link presses YES while the ButtonAck
// exchange is open on the main link.
const pending = exchange(encodeMessage(27, new Uint8Array()));
await debugYes(HOST, DEBUG_PORT);
const success = await pending;
load.exchanges.push({
  request: bytesToHex(encodeMessage(27, new Uint8Array())),
  response: bytesToHex(success),
});
if (decodeMessage(success).type !== 2) {
  throw new Error(`expected Success, got message type ${decodeMessage(success).type}`);
}

const initialized = { name: "initialized", exchanges: [] as Step[] };
const last = decodeMessage(await step(initialized, initializeRequest()));
if (last.type !== 17) {
  throw new Error(`expected Features, got message type ${last.type}`);
}

sessions.push(uninitialized, load, initialized);

// Public nodes and addresses through the keys.ts API. Every exchange is recorded;
// while one is open the recorder keeps pressing YES on the debug link, which is what both a
// ButtonAck-gated protectButton and an ack-round-gated protectWaitKey consume.
const H = 0x80_00_00_00;
const recording = (session: { exchanges: Step[] }): Exchange => {
  return async (data: Uint8Array): Promise<Uint8Array> => {
    // Press YES on the debug link while every exchange is open: on the Classic 1S the signing
    // wizards wait in protectWaitKey inside whichever ack round precedes the screen — typed-data
    // value acks, tx acks — not only ButtonAck, and a stray press queues in msg_tiny until the
    // next key wait consumes it, which is exactly a user pressing early.
    const presser = setInterval(() => {
      void debugYes(HOST, DEBUG_PORT);
    }, 200);
    try {
      const response = await exchange(data);
      session.exchanges.push({ request: bytesToHex(data), response: bytesToHex(response) });
      return response;
    } finally {
      clearInterval(presser);
    }
  };
};

// --driver: record the generic Driver against the live device. The sessions mirror what the
// kernel asks — pair, accounts, host-initiated address display, one sign per family case —
// and the replay test rebuilds the same requests/plans from driver-cases.ts.
const recordDriverSessions = async (): Promise<void> => {
  const linkOf = (session: { exchanges: Step[] }): DeviceLink => ({
    exchange: async (request) => {
      if (request.kind !== "message") {
        throw new Error("the driver sent a non-message request");
      }
      return { kind: "message", data: await recording(session)(request.data) };
    },
  });
  const context = (
    session: { exchanges: Step[] },
    request: SignContext["request"],
    stage: SignContext["stage"],
    pin: SignContext["pin"],
    identity: DeviceIdentity,
  ): { link: DeviceLink; context: SignContext } => {
    const intent: PromptIntent = {
      summary: "transfer",
      outflows: [],
      approvals: [],
      fee: undefined,
      verifiability: "full",
    };
    const shown = ONEKEY_DRIVER.display(request, stage, identity, undefined, intent);
    return {
      link: linkOf(session),
      context: {
        request,
        stage,
        pin,
        display: shown === "unsupported" ? "clear" : shown,
        random: (n) => new Uint8Array(n),
        intent,
      },
    };
  };

  const pairSession = { name: "driver-pair", exchanges: [] as Step[] };
  const pairing = await ONEKEY_DRIVER.pair(linkOf(pairSession));
  sessions.push(pairSession);
  const identity: DeviceIdentity = {
    fingerprint: pairing.fingerprint,
    ...(pairing.model === undefined ? {} : { model: pairing.model }),
    ...(pairing.firmware === undefined ? {} : { firmware: pairing.firmware }),
  };
  const pin = {
    fingerprint: pairing.fingerprint,
    nodes: pairing.nodes,
    ed25519: pairing.ed25519,
  };
  console.log(
    `driver-pair: model=${pairing.model ?? "?"} firmware=${pairing.firmware ?? "?"} ` +
      `nodes=${pairing.nodes.length} ed25519=${pairing.ed25519.length}`,
  );

  const accountsSession = { name: "driver-accounts", exchanges: [] as Step[] };
  await ONEKEY_DRIVER.accounts(linkOf(accountsSession), driverAccountsNeed, pin);
  sessions.push(accountsSession);
  console.log(`driver-accounts: ${accountsSession.exchanges.length} exchanges`);

  // Host-initiated display only completes on the Pro emulator (see the showDisplay note above).
  if (DEVICE === "pro") {
    for (const { name, target } of driverVerifyTargets()) {
      const session = { name, exchanges: [] as Step[] };
      // oxlint-disable-next-line eslint/no-await-in-loop -- the device serializes exchanges
      const verdict = await ONEKEY_DRIVER.verifyAddress(linkOf(session), target, pin);
      sessions.push(session);
      console.log(`${name}: ${verdict.method} matched=${String(verdict.matched)}`);
    }
  }

  for (const item of driverSignCases()) {
    const session = { name: item.name, exchanges: [] as Step[] };
    sessions.push(session);
    const { link, context: ctx } = context(session, item.request, item.stage(), pin, identity);
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- the device serializes exchanges
      const signatures = await ONEKEY_DRIVER.sign(link, ctx);
      console.log(
        `${item.name}: ${signatures.length} sig(s) (${session.exchanges.length} exchanges)`,
      );
    } catch (error) {
      console.log(`${item.name}: refused ${String(error)}`);
    }
  }

  // EIP-7702: stage 1's returned r‖s feeds assembleEvm → the stage-2 plan carries the
  // authorization signature the device re-embeds without re-signing it.
  {
    const { request, stage } = eip7702Case();
    const plan1 = stage();
    const stage1 = { name: "driver-sign-evm-eip7702-stage1", exchanges: [] as Step[] };
    const one = context(stage1, request, plan1, pin, identity);
    const sig1 = await ONEKEY_DRIVER.sign(one.link, one.context);
    sessions.push(stage1);
    const next = assembleEvm(plan1, sig1);
    if (next.kind !== "next") {
      throw new Error("eip7702 stage 1 did not produce a stage-2 plan");
    }
    const stage2 = { name: "driver-sign-evm-eip7702-stage2", exchanges: [] as Step[] };
    const two = context(stage2, request, next.plan, pin, identity);
    const sig2 = await ONEKEY_DRIVER.sign(two.link, two.context);
    sessions.push(stage2);
    console.log(`driver-sign-evm-eip7702: ${sig1.length}+${sig2.length} sigs`);
  }
};
/**
 * --engine: record the whole engine send flow against the live device — the same DeviceIo the
 * kernel talks to, over the UDP link — one session per phase (`engine-pair`, then one
 * `engine-send-<family>` per send) so the replay test can assert request bytes phase by phase. The
 * harness builds the real engine over its hermetic stub upstreams, so every request byte the kernel
 * produces is deterministic: fixed clock, fill-7 platform random, fixed stub answers.
 */
type EngineSendParams = {
  readonly account: {
    readonly kind: "hd";
    readonly walletId: string;
    readonly groupIndex: number;
    readonly template: ChainTemplate;
  };
  readonly network: string;
  readonly to: string;
  readonly amount: bigint;
  readonly fee: "normal";
};

/* The slice of tests/signers-e2e/harness.ts the recorder uses. It is typed structurally here
 * because the harness is engine test code: imported statically it would pull the engine's src —
 * exempt from isolatedDeclarations — into this tsconfig's compile. */
type EngineHarness = {
  readonly BTC_NETWORK: string;
  readonly BTC_TO: string;
  readonly EVM_NETWORK: string;
  readonly EVM_TO: string;
  readonly SOL_NETWORK: string;
  readonly SOL_TO: string;
  readonly TRON_NETWORK: string;
  readonly TRON_TO: string;
  readonly btcAddressFromXpub: (xpub: string) => string;
  readonly e2eWorld: (options: {
    readonly deviceIo: () => DeviceIo;
    readonly wallet?: { wallet: Wallet; walletId: string };
  }) => Promise<E2eShape>;
  readonly sendOnce: (
    w: { readonly wallet: Wallet },
    params: EngineSendParams,
  ) => Promise<{ readonly state: string }>;
  readonly matrixAccount: (
    w: E2eShape["w"],
    walletId: string,
    groupIndex?: number,
  ) => Promise<MatrixAccountShape>;
  readonly dappConnect: (
    e2e: E2eShape,
    account: MatrixAccountShape,
    family: string,
  ) => Promise<void>;
  readonly dappOnce: (
    e2e: E2eShape,
    account: MatrixAccountShape,
    family: string,
    verify: { readonly kind: "password"; readonly password: string },
  ) => Promise<void>;
  readonly qrOnce: (
    e2e: E2eShape,
    account: MatrixAccountShape,
    family: string,
    verify: { readonly kind: "password"; readonly password: string },
  ) => Promise<unknown>;
};

/* apps-helpers carries `freshNodeWallet`; the same dynamic-import URL trick as the harness so
   both load the one module instance the engine's dist resolves. */
type AppsHelpers = {
  readonly freshNodeWallet: () => Promise<{ wallet: Wallet; walletId: string }>;
};

type MatrixAccountShape = {
  readonly walletId: string;
  readonly groupIndex: number;
  readonly fingerprint: number;
  readonly evm: string;
  readonly solana: string;
  readonly tron: string;
  readonly bitcoinXpub: string;
};

type E2eShape = {
  readonly w: {
    readonly wallet: Wallet;
    readonly destroy: () => Promise<void>;
  };
  readonly fund: (
    address: string,
    sats: number,
  ) => {
    readonly txid: string;
    readonly vout: number;
    readonly value: number;
    readonly address: string;
  };
  readonly dapp: unknown;
  readonly signer: unknown;
  readonly caught: unknown[];
};

const recordEngineSessions = async (): Promise<void> => {
  const harness = (await import(
    new URL("../../packages/wallet-engine/tests/signers-e2e/harness.ts", import.meta.url).href
  )) as EngineHarness;
  /* Same dist modules the engine resolves — a second instance would split the Wallet internals
     WeakMap ("not a Wallet from @qntx/wallet"). */
  const { chains } = await import("../../packages/wallet/dist/chains.mjs");
  const { hardware } = await import("../../packages/wallet/dist/hardware.mjs");

  let session = { name: "engine-pair", exchanges: [] as Step[] };
  sessions.push(session);
  const io = {
    exchange: async (request: DeviceRequest) => {
      if (request.kind !== "message") {
        throw new Error(`the onekey driver sent a non-message request (${request.kind})`);
      }
      return { kind: "message" as const, data: await recording(session)(request.data) };
    },
  };

  const e2e = await harness.e2eWorld({ deviceIo: () => io });
  const { w, fund } = e2e;
  const verify = { kind: "password" as const, password: "correct horse battery staple" };
  try {
    const result = await hardware(w.wallet).start(
      { kind: "pair", device: "onekey" },
      { io, verify },
    ).result;
    if (result.kind !== "pair" || result.wallet.custody !== "hardware") {
      throw new Error("pair did not return a hardware wallet");
    }
    const hwId = result.wallet.walletId;
    console.log(`engine-pair: ${session.exchanges.length} exchanges`);

    const accountRef = (template: ChainTemplate) =>
      ({ kind: "hd", walletId: hwId, groupIndex: 0, template }) as const;
    const address = async (template: ChainTemplate, network: string): Promise<string> => {
      const account = await chains(w.wallet).account({
        walletId: hwId,
        groupIndex: 0,
        template,
        network,
      });
      if ("address" in account) {
        return account.address;
      }
      return harness.btcAddressFromXpub(account.xpub);
    };

    const funded = fund(await address("btc.bip84", harness.BTC_NETWORK), 100_000);
    console.log(`funded ${funded.txid}:${funded.vout} sats=${funded.value}`);

    const sends: ReadonlyArray<readonly [string, EngineSendParams]> = [
      [
        "engine-send-evm",
        {
          account: accountRef("evm.bip44"),
          network: harness.EVM_NETWORK,
          to: harness.EVM_TO,
          amount: 1_000_000_000_000_000n,
          fee: "normal",
        },
      ],
      [
        "engine-send-bitcoin",
        {
          account: accountRef("btc.bip84"),
          network: harness.BTC_NETWORK,
          to: harness.BTC_TO,
          amount: 20_000n,
          fee: "normal",
        },
      ],
      [
        "engine-send-solana",
        {
          account: accountRef("solana.bip44-change"),
          network: harness.SOL_NETWORK,
          to: harness.SOL_TO,
          amount: 1_000_000n,
          fee: "normal",
        },
      ],
      [
        "engine-send-tron",
        {
          account: accountRef("tron.bip44"),
          network: harness.TRON_NETWORK,
          to: harness.TRON_TO,
          amount: 5_000_000n,
          fee: "normal",
        },
      ],
    ];
    for (const [name, params] of sends) {
      session = { name, exchanges: [] as Step[] };
      sessions.push(session);
      // oxlint-disable-next-line eslint/no-await-in-loop -- the device serializes exchanges
      const tx = await harness.sendOnce(w, params);
      if (tx.state === "failed") {
        throw new Error(`${name}: engine send failed`);
      }
      console.log(`${name}: state=${tx.state} exchanges=${session.exchanges.length}`);
    }
  } finally {
    await w.destroy();
    /* The engine's destroy unwinds its controllers; the node wallet's kernel worker would keep
       this process alive — a recorder must exit when the transcript is written. */
    await w.wallet.destroy();
  }

  /* The dApp and QR cells on a SECOND fresh world: the matrix replays every cell on a fresh
     world too, and the engine raises a family's next nonce after it broadcasts — a dApp cell
     recorded behind the send sessions would carry nonce 1 where a fresh world sends 0. The
     second pair replays the same deterministic exchanges; they go into a throwaway session so
     `engine-pair` stays the single recorded pair. */
  session = { name: "engine-pair", exchanges: [] as Step[] };
  const { freshNodeWallet } = (await import(
    new URL("../../packages/wallet-engine/tests/apps-helpers.ts", import.meta.url).href
  )) as AppsHelpers;
  /* e2eWorld falls back to a shared node wallet that the send world's destroy already tore
     down — the dApp/QR world gets its own. */
  const e2e2 = await harness.e2eWorld({
    deviceIo: () => io,
    wallet: await freshNodeWallet(),
  });
  const w2 = e2e2.w;
  try {
    const result2 = await hardware(w2.wallet).start(
      { kind: "pair", device: "onekey" },
      { io, verify },
    ).result;
    if (result2.kind !== "pair" || result2.wallet.custody !== "hardware") {
      throw new Error("pair did not return a hardware wallet");
    }
    const account = await harness.matrixAccount(w2, result2.wallet.walletId);
    for (const family of ["evm", "bitcoin", "solana", "tron"] as const) {
      session = { name: `engine-dapp-${family}`, exchanges: [] as Step[] };
      sessions.push(session);
      // oxlint-disable-next-line eslint/no-await-in-loop -- the device serializes exchanges
      await harness.dappConnect(e2e2, account, family);
      // oxlint-disable-next-line eslint/no-await-in-loop -- the device serializes exchanges
      await harness.dappOnce(e2e2, account, family, verify);
      console.log(`engine-dapp-${family}: ${session.exchanges.length} exchanges`);
    }
    for (const family of ["evm", "bitcoin", "solana", "tron"] as const) {
      session = { name: `engine-qr-${family}`, exchanges: [] as Step[] };
      sessions.push(session);
      // oxlint-disable-next-line eslint/no-await-in-loop -- the device serializes exchanges
      await harness.qrOnce(e2e2, account, family, verify);
      console.log(`engine-qr-${family}: ${session.exchanges.length} exchanges`);
    }
  } finally {
    await w2.destroy();
    await w2.wallet.destroy();
  }
};

if (ENGINE_MODE) {
  await recordEngineSessions();
} else if (DRIVER_MODE) {
  await recordDriverSessions();
} else {
  for (const [name, path, scriptType] of [
    ["node-bip44", [H + 44, H, H], 0],
    ["node-bip49", [H + 49, H, H], 4],
    ["node-bip84", [H + 84, H, H], 3],
    ["node-bip86", [H + 86, H, H], 5],
    ["node-tron", [H + 44, H + 195, H], undefined],
  ] as const) {
    const session = { name, exchanges: [] as Step[] };
    // oxlint-disable-next-line eslint/no-await-in-loop -- the device serializes exchanges
    const node = await publicNode(
      recording(session),
      path,
      scriptType === undefined ? undefined : { scriptType },
    );
    sessions.push(session);
    console.log(
      `${name}: pub=${bytesToHex(node.publicKey)} chain=${bytesToHex(node.chainCode)} ` +
        `parent=${bytesToHex(node.parent)} root=${node.rootFingerprint === undefined ? "none" : bytesToHex(node.rootFingerprint)}`,
    );
  }
  {
    const session = { name: "node-evm", exchanges: [] as Step[] };
    const node = await evmPublicNode(recording(session), [H + 44, H + 60, H]);
    sessions.push(session);
    console.log(
      `node-evm: pub=${bytesToHex(node.publicKey)} chain=${bytesToHex(node.chainCode)} ` +
        `parent=${bytesToHex(node.parent)}`,
    );
  }
  // showDisplay is false: on the Classic 1S emulator a shown address runs a multi-screen loop on
  // protectWaitKey/keyScan (SDL arrow keys), which DebugLinkDecision cannot service — only the
  // initial ButtonRequest round honours it — so a display call can never complete headlessly.
  for (const [name, family, path, extra] of [
    ["addr-bip84", "bitcoin", [H + 84, H, H, 0, 0], { scriptType: 3 }],
    ["addr-evm", "evm", [H + 44, H + 60, H, 0, 0], { chainId: 1n }],
    ["addr-tron", "tron", [H + 44, H + 195, H, 0, 0], {}],
  ] as const) {
    const session = { name, exchanges: [] as Step[] };
    // oxlint-disable-next-line eslint/no-await-in-loop -- the device serializes exchanges
    const value = await address(recording(session), family, path, { showDisplay: false, ...extra });
    sessions.push(session);
    console.log(`${name}: ${value}`);
  }
  for (const [name, path] of [
    ["sol-account0", [H + 44, H + 501, H, H]],
    ["sol-account1", [H + 44, H + 501, H + 1, H]],
  ] as const) {
    const session = { name, exchanges: [] as Step[] };
    // oxlint-disable-next-line eslint/no-await-in-loop -- the device serializes exchanges
    const key = await solanaPublicKey(recording(session), path, false);
    sessions.push(session);
    console.log(`${name}: pub=${bytesToHex(key)}`);
  }
  // Rule 2: a first-use address must be confirmable on the device itself. The same calls with
  // showDisplay: true — each raises ButtonRequest rounds the DebugLink answers (type-26 responses
  // in the transcript prove the device asked). Only on Pro: the Classic 1S emulator acknowledges
  // the first ButtonRequest but then runs a multi-screen protectWaitKey/keyScan loop that needs
  // SDL arrow-key events DebugLink cannot inject, so its shown-address exchanges never complete.
  if (DEVICE === "pro") {
    for (const [name, family, path, extra] of [
      ["addr-bip84-show", "bitcoin", [H + 84, H, H, 0, 0], { scriptType: 3 }],
      ["addr-evm-show", "evm", [H + 44, H + 60, H, 0, 0], { chainId: 1n }],
      ["addr-tron-show", "tron", [H + 44, H + 195, H, 0, 0], {}],
    ] as const) {
      const session = { name, exchanges: [] as Step[] };
      // oxlint-disable-next-line eslint/no-await-in-loop -- the device serializes exchanges
      const value = await address(recording(session), family, path, {
        showDisplay: true,
        ...extra,
      });
      sessions.push(session);
      console.log(`${name}: ${value}`);
    }
    {
      const session = { name: "sol-account0-show", exchanges: [] as Step[] };
      const key = await solanaPublicKey(recording(session), [H + 44, H + 501, H, H], true);
      sessions.push(session);
      console.log(`sol-account0-show: pub=${bytesToHex(key)}`);
    }
  }
  // EVM signing. Plan inputs come from vectors/chains/signing-plans.json so the
  // replayed signatures verify against the plan digests; the big-data, contract-creation,
  // unregistered-delegator and array/nested typed-data sessions are extras the tests verify
  // independently. On the Classic 1S each signing wizard consumes one DebugLink YES per
  // protectWaitKey screen, so the ButtonAck-open poll inside recording() walks the device
  // through its multi-screen confirmation and back to the signature.
  {
    const initSession = { name: "evm-init", exchanges: [] as Step[] };
    const info = await initialize(recording(initSession));
    sessions.push(initSession);
    console.log(`evm-init: ${info.model} ${info.firmware.join(".")}`);

    type PlanRequest = { tx?: EvmTransaction; message?: string; typedData?: string };
    const plans = JSON.parse(
      readFileSync(resolve(import.meta.dirname, "../../vectors/chains/signing-plans.json"), "utf8"),
    ) as { cases: Array<{ name: string; key: { path: number[] }; request: PlanRequest }> };
    const planCase = (name: string) => {
      const found = plans.cases.find((c) => c.name === name);
      if (found === undefined) {
        throw new Error(`plan case ${name} missing from signing-plans.json`);
      }
      return found;
    };
    const evmPath = planCase("evm-legacy").key.path;
    const planTx = (name: string): EvmTransaction => {
      const { tx } = planCase(name).request;
      if (tx === undefined) {
        throw new Error(`plan case ${name} carries no transaction`);
      }
      return tx;
    };

    for (const name of ["evm-legacy", "evm-eip1559", "evm-eip1559-data"] as const) {
      const session = { name, exchanges: [] as Step[] };
      // oxlint-disable-next-line eslint/no-await-in-loop -- the device serializes exchanges
      const result = await signEvmTransaction(recording(session), info, evmPath, planTx(name));
      sessions.push(session);
      console.log(`${name}: sig=${bytesToHex(result.signature).slice(0, 24)}…`);
    }

    // eip2930 has no OneKey message — `unsupported` before any exchange, so this session
    // records an empty exchange list on purpose.
    {
      const session = { name: "evm-eip2930", exchanges: [] as Step[] };
      try {
        await signEvmTransaction(recording(session), info, evmPath, planTx("evm-eip2930"));
        console.log("evm-eip2930: unexpectedly signed");
      } catch (error) {
        console.log(`evm-eip2930: ${error instanceof OneKeyError ? error.code : String(error)}`);
      }
      sessions.push(session);
    }

    // 2100 bytes of calldata: initial chunk 1024, then two TxRequest/TxAck rounds.
    {
      const session = { name: "evm-legacy-bigdata", exchanges: [] as Step[] };
      const result = await signEvmTransaction(recording(session), info, evmPath, {
        type: "legacy",
        chainId: 1,
        to: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
        value: "0x0",
        nonce: 10,
        gas: "0x40000",
        gasPrice: "0x3b9aca00",
        data: `0x${"ab".repeat(2100)}`,
      });
      sessions.push(session);
      console.log(
        `evm-legacy-bigdata: sig=${bytesToHex(result.signature).slice(0, 24)}… (${session.exchanges.length} exchanges)`,
      );
    }

    // Contract creation: `to` omitted, data is init code.
    {
      const session = { name: "evm-create", exchanges: [] as Step[] };
      const result = await signEvmTransaction(recording(session), info, evmPath, {
        type: "legacy",
        chainId: 1,
        value: "0x0",
        nonce: 11,
        gas: "0x100000",
        gasPrice: "0x3b9aca00",
        data: `0x${"6080604052".repeat(8)}`,
      });
      sessions.push(session);
      console.log(`evm-create: sig=${bytesToHex(result.signature).slice(0, 24)}…`);
    }

    // Two-stage EIP-7702: stage 1 returns the authorization signature, stage 2 passes it
    // back in `options.authorization` — the firmware skips re-signing and echoes it.
    for (const planName of ["evm-eip7702-upgrade", "evm-eip7702-revoke"] as const) {
      const stage1 = { name: `${planName}-stage1`, exchanges: [] as Step[] };
      // oxlint-disable-next-line eslint/no-await-in-loop -- the device serializes exchanges
      const r1 = await signEvmTransaction(recording(stage1), info, evmPath, planTx(planName));
      sessions.push(stage1);
      const stage2 = { name: `${planName}-stage2`, exchanges: [] as Step[] };
      // oxlint-disable-next-line eslint/no-await-in-loop -- the device serializes exchanges
      const r2 = await signEvmTransaction(
        recording(stage2),
        info,
        evmPath,
        planTx(planName),
        r1.authorization === undefined ? {} : { authorization: r1.authorization },
      );
      sessions.push(stage2);
      console.log(
        `${planName}: auth=${r1.authorization === undefined ? "none" : bytesToHex(r1.authorization.r).slice(0, 16)}… ` +
          `env=${bytesToHex(r2.signature).slice(0, 16)}…`,
      );
    }

    // An unregistered delegator: the device must refuse with Failure_DataError, mapped to
    // `unsupported` — the refusal exchange is part of the recording.
    {
      const session = { name: "evm-eip7702-unregistered", exchanges: [] as Step[] };
      const upgrade = planTx("evm-eip7702-upgrade");
      if (upgrade.type !== "eip7702") {
        throw new Error("evm-eip7702-upgrade is not an eip7702 transaction");
      }
      try {
        await signEvmTransaction(recording(session), info, evmPath, {
          ...upgrade,
          authorization: {
            address: "0x00000000000000000000000000000000dEaDbEEF",
          },
        });
        console.log("evm-eip7702-unregistered: unexpectedly signed");
      } catch (error) {
        console.log(
          `evm-eip7702-unregistered: ${error instanceof OneKeyError ? error.code : String(error)}`,
        );
      }
      sessions.push(session);
    }

    {
      const session = { name: "evm-personal-message", exchanges: [] as Step[] };
      const sig = await signEvmPersonalMessage(
        recording(session),
        evmPath,
        new Uint8Array(Buffer.from(planCase("evm-personal-message").request.message ?? "", "hex")),
      );
      sessions.push(session);
      console.log(`evm-personal-message: sig=${bytesToHex(sig).slice(0, 24)}…`);
    }

    // EIP-712: the plan's Mail document (stream mode), an array-of-structs + fixed-array
    // document (still stream), and a nested-array document (hash mode).
    const typedDocs: Array<[string, string]> = [
      ["evm-typed-data-mail", planCase("evm-typed-data-mail").request.typedData ?? ""],
      [
        "evm-typed-data-arrays",
        JSON.stringify({
          types: {
            EIP712Domain: [
              { name: "name", type: "string" },
              { name: "chainId", type: "uint256" },
            ],
            Item: [
              { name: "id", type: "uint256" },
              { name: "owner", type: "address" },
            ],
            Batch: [
              { name: "items", type: "Item[]" },
              { name: "flags", type: "uint256[3]" },
              { name: "note", type: "string" },
            ],
          },
          primaryType: "Batch",
          domain: { name: "BatchTest", chainId: 1 },
          message: {
            items: [
              { id: "7", owner: "0xCD2a3d9F938E13CD947Ec05AbC7FE734Df8DD826" },
              { id: "8", owner: "0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB" },
            ],
            flags: ["1", "2", "3"],
            note: "two items",
          },
        }),
      ],
      [
        "evm-typed-data-nested",
        JSON.stringify({
          types: {
            EIP712Domain: [{ name: "name", type: "string" }],
            Grid: [{ name: "cells", type: "uint256[][]" }],
          },
          primaryType: "Grid",
          domain: { name: "GridTest" },
          message: { cells: [["1", "2"], ["3"]] },
        }),
      ],
    ];
    for (const [name, typedData] of typedDocs) {
      const session = { name, exchanges: [] as Step[] };
      // oxlint-disable-next-line eslint/no-await-in-loop -- the device serializes exchanges
      const sig = await signTypedData(recording(session), info, evmPath, typedData);
      sessions.push(session);
      console.log(
        `${name}: sig=${bytesToHex(sig).slice(0, 24)}… (${session.exchanges.length} exchanges)`,
      );
    }
  }

  // Solana + TRON. The solana plan cases carry a fee payer that is not the
  // device's key (GmaDrppBC7…), so the plan vectors are refusal recordings; the self-payer
  // variants patch the payer to the device's ed25519 key and produce real signatures. Both
  // firmwares refuse version 1 — the client makes that `unsupported` before any exchange,
  // so its session is intentionally empty. The tron plan case's contract owner is not the
  // device key either: the firmware rebuilds raw_data with its own owner, so serialized_tx
  // differs and the client raises device-fault — the refusal is what we record; the self
  // variants swap the contract owner to the device address and verify end to end.
  {
    const initSession = { name: "l4-init", exchanges: [] as Step[] };
    const info = await initialize(recording(initSession));
    sessions.push(initSession);
    console.log(`l4-init: ${info.model} ${info.firmware.join(".")}`);

    type L4Request = { message?: string; rawData?: string };
    const l4plans = JSON.parse(
      readFileSync(resolve(import.meta.dirname, "../../vectors/chains/signing-plans.json"), "utf8"),
    ) as {
      cases: Array<{
        name: string;
        key: { path: number[]; publicKey: string };
        request: L4Request;
      }>;
    };
    const l4Case = (name: string) => {
      const found = l4plans.cases.find((c) => c.name === name);
      if (found === undefined) {
        throw new Error(`plan case ${name} missing from signing-plans.json`);
      }
      return found;
    };
    const solPath = l4Case("solana-transaction-legacy-single-signer").key.path;
    const tronPath = l4Case("tron-transaction-trx-transfer").key.path;
    const solKey = l4Case("solana-transaction-legacy-single-signer").key;
    const OUR_SOL = solKey.publicKey;
    const THEIR_SOL = "ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c";
    const solMessage = (name: string, self: boolean): Uint8Array => {
      const hex = l4Case(name).request.message ?? "";
      return hexToBytes(self ? hex.replace(THEIR_SOL, OUR_SOL) : hex);
    };

    for (const [name, self] of [
      ["solana-transaction-legacy-single-signer", false],
      ["solana-transaction-legacy-self", true],
      ["solana-transaction-v0-single-signer", false],
      ["solana-transaction-v0-self", true],
    ] as const) {
      const session = { name, exchanges: [] as Step[] };
      try {
        const plan = self
          ? `solana-transaction-${
              name === "solana-transaction-legacy-self" ? "legacy" : "v0"
            }-single-signer`
          : name;
        // oxlint-disable-next-line eslint/no-await-in-loop -- the device serializes exchanges
        const sig = await signSolanaTransaction(
          recording(session),
          solPath,
          solMessage(plan, self),
          hexToBytes(l4Case(plan).key.publicKey),
        );
        console.log(`${name}: sig=${bytesToHex(sig).slice(0, 24)}…`);
      } catch (error) {
        console.log(`${name}: ${error instanceof OneKeyError ? error.code : String(error)}`);
      }
      sessions.push(session);
    }

    // Both firmwares refuse version 1 — `unsupported` before any exchange (empty session).
    {
      const session = { name: "solana-transaction-v1-single-signer", exchanges: [] as Step[] };
      try {
        await signSolanaTransaction(
          recording(session),
          solPath,
          solMessage("solana-transaction-v1-single-signer", false),
          hexToBytes(l4Case("solana-transaction-v1-single-signer").key.publicKey),
        );
        console.log("solana-transaction-v1-single-signer: unexpectedly signed");
      } catch (error) {
        console.log(
          `solana-transaction-v1-single-signer: ${error instanceof OneKeyError ? error.code : String(error)}`,
        );
      }
      sessions.push(session);
    }

    {
      const session = { name: "solana-message-raw", exchanges: [] as Step[] };
      const sig = await signSolanaRawMessage(
        recording(session),
        solPath,
        solMessage("solana-message-raw", false),
      );
      sessions.push(session);
      console.log(`solana-message-raw: sig=${bytesToHex(sig).slice(0, 24)}…`);
    }

    // TRON: rebuild raw_data with the device address as contract owner — the firmware's
    // serialize() substitutes its own owner, so serialized_tx matches only that rebuild.
    const OUR_TRON = "TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH";
    const tronSelf = (rawHex: string): Uint8Array => {
      const raw = decodeTronRawData(hexToBytes(rawHex));
      const decoded = decodeTronContract(raw.contract.typeId, raw.contract.value);
      if (decoded === undefined) {
        throw new Error("tron.json case is not decodable");
      }
      const value = encodeTronContract({ ...decoded.contract, owner: OUR_TRON });
      return encodeTronRawData({
        ...raw,
        contract: { ...raw.contract, value },
      });
    };
    const tronJson = JSON.parse(
      readFileSync(resolve(import.meta.dirname, "../../vectors/chains/tron.json"), "utf8"),
    ) as { transactions: Array<{ name: string; rawDataHex: string }> };
    const tronVector = (name: string): string => {
      const found = tronJson.transactions.find((t) => t.name === name);
      if (found === undefined) {
        throw new Error(`tron vector ${name} missing`);
      }
      return found.rawDataHex;
    };

    for (const [name, rawData] of [
      [
        "tron-transaction-trx-transfer",
        hexToBytes(l4Case("tron-transaction-trx-transfer").request.rawData ?? ""),
      ],
      [
        "tron-transfer-self",
        tronSelf(l4Case("tron-transaction-trx-transfer").request.rawData ?? ""),
      ],
      ["tron-trc20-transfer", tronSelf(tronVector("trc20-transfer"))],
      ["tron-delegate-energy", tronSelf(tronVector("delegate-energy"))],
    ] as const) {
      const session = { name, exchanges: [] as Step[] };
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- the device serializes exchanges
        const sig = await signTronTransaction(
          recording(session),
          tronPath,
          rawData,
          hexToBytes(l4Case("tron-message").key.publicKey),
        );
        console.log(`${name}: sig=${bytesToHex(sig).slice(0, 24)}…`);
      } catch (error) {
        console.log(`${name}: ${error instanceof OneKeyError ? error.code : String(error)}`);
      }
      sessions.push(session);
    }

    {
      const session = { name: "tron-message", exchanges: [] as Step[] };
      const sig = await signTronMessage(
        recording(session),
        info,
        tronPath,
        hexToBytes(l4Case("tron-message").request.message ?? ""),
      );
      sessions.push(session);
      console.log(`tron-message: sig=${bytesToHex(sig).slice(0, 24)}…`);
    }
  }

  // Bitcoin. The `bitcoin-psbt-every-template` plan vector mixes a taproot input
  // that carries only witness_utxo — but in a mixed transaction both firmwares verify EVERY
  // input against its full previous transaction (core bitcoin.py step3_verify_inputs /
  // legacy signing.c), so the client refuses it `unsupported` before any exchange (empty
  // session). `bitcoin-psbt-mixed-prevtxs` rebuilds the same spend with a synthesized
  // non_witness_utxo for the taproot input — a real four-template signing session.
  // `bitcoin-psbt-single-anyonecanpay` uses SIGHASH_ANYONECANPAY → `unsupported`, no exchange.
  // `bitcoin-psbt-change` declares one change output the device derives itself.
  {
    const initSession = { name: "l5-init", exchanges: [] as Step[] };
    const info = await initialize(recording(initSession));
    sessions.push(initSession);
    console.log(`l5-init: ${info.model} ${info.firmware.join(".")}`);

    const l5plans = JSON.parse(
      readFileSync(resolve(import.meta.dirname, "../../vectors/chains/signing-plans.json"), "utf8"),
    ) as {
      cases: Array<{
        name: string;
        key: { path: number[]; publicKey: string };
        request: {
          kind: string;
          psbt?: string;
          message?: string;
          format?: string;
          inputs?: Array<{ index: number; path: number[]; publicKey: string }>;
        };
        stages: Array<Array<{ path: number[]; publicKey: string }>>;
      }>;
    };
    const l5Case = (name: string) => {
      const found = l5plans.cases.find((c) => c.name === name);
      if (found === undefined) {
        throw new Error(`plan case ${name} missing from signing-plans.json`);
      }
      return found;
    };
    const H = 0x80_00_00_00;
    const scriptTypes = { 44: 0, 49: 4, 84: 3, 86: 5 } as Record<number, number>;
    const signPlan = (
      name: string,
    ): Array<{ index: number; path: number[]; scriptType: number }> => {
      const [stage] = l5Case(name).stages;
      if (stage === undefined) {
        throw new Error(`plan case ${name} has no stages`);
      }
      return stage.map((task, index) => {
        const [purpose] = task.path;
        if (purpose === undefined) {
          throw new Error(`plan task ${name} has an empty path`);
        }
        return { index, path: task.path, scriptType: scriptTypes[purpose - H] ?? -1 };
      });
    };

    const mixedPsbt = buildMixedPsbt(
      l5Case("bitcoin-psbt-every-template").request.psbt ?? "",
      l5Case("bitcoin-psbt-every-template").request.inputs?.[3]?.publicKey ?? "",
    ).psbt;
    const changePsbt = buildChangePsbt(
      l5Case("bitcoin-psbt-every-template").request.psbt ?? "",
    ).psbt;

    for (const [name, psbt, change] of [
      [
        "bitcoin-psbt-every-template",
        hexToBytes(l5Case("bitcoin-psbt-every-template").request.psbt ?? ""),
        [],
      ],
      [
        "bitcoin-psbt-single-anyonecanpay",
        hexToBytes(l5Case("bitcoin-psbt-single-anyonecanpay").request.psbt ?? ""),
        [],
      ],
      ["bitcoin-psbt-mixed-prevtxs", mixedPsbt, []],
      [
        "bitcoin-psbt-change",
        changePsbt,
        [{ index: 1, path: [H + 84, H, H, 1, 0], scriptType: 3 }],
      ],
    ] as const) {
      const session = { name, exchanges: [] as Step[] };
      sessions.push(session);
      try {
        const sign =
          name === "bitcoin-psbt-change"
            ? [{ index: 0, path: [H + 84, H, H, 0, 0], scriptType: 3 }]
            : signPlan(
                name === "bitcoin-psbt-mixed-prevtxs" ? "bitcoin-psbt-every-template" : name,
              );
        const prepared = bitcoinPrepare(psbt, sign, "mainnet", change);
        // oxlint-disable-next-line eslint/no-await-in-loop -- the device serializes exchanges
        const sigs = await signBitcoinTransaction(recording(session), info, prepared);
        const [first] = sigs;
        console.log(
          `${name}: ${sigs.length} sigs, first=${first === undefined ? "-" : bytesToHex(first).slice(0, 24)}…`,
        );
      } catch (error) {
        console.log(`${name}: ${error instanceof OneKeyError ? error.code : String(error)}`);
      }
    }

    for (const [name, format, scriptType] of [
      ["bitcoin-message-legacy", "legacy", 0],
      ["bitcoin-message-bip322-p2wpkh", "bip322-simple", 3],
      ["bitcoin-message-bip322-p2tr", "bip322-simple", 5],
    ] as const) {
      const session = { name, exchanges: [] as Step[] };
      sessions.push(session);
      try {
        const plan = l5Case(name);
        // oxlint-disable-next-line eslint/no-await-in-loop -- the device serializes exchanges
        const sig = await signBitcoinMessage(
          recording(session),
          info,
          plan.key.path,
          new TextEncoder().encode(plan.request.message ?? ""),
          { format, scriptType, network: "mainnet" },
        );
        console.log(`${name}: sig=${bytesToHex(sig).slice(0, 24)}…`);
      } catch (error) {
        console.log(`${name}: ${error instanceof OneKeyError ? error.code : String(error)}`);
      }
    }
  }
} // !DRIVER_MODE

const SOURCES = {
  classic1s: {
    repository: "https://github.com/OneKeyHQ/firmware-classic1s",
    commit: "be08c78d2230f11028bca55ae65469e64ad45e4a",
    tag: "v3.21.0",
    emulator:
      "onekey-emu-classic1s docker image (tests/onekey-emulator/Dockerfile.classic1s): EMULATOR=1 DEBUG_LINK=1 PRODUCTION=0 cibuild, SDL_VIDEODRIVER=dummy, UDP 54935 main / 54936 debug link; LoadDevice confirmed via DebugLinkDecision YES on the debug link",
    recorder: "bun scripts/vectors/onekey-emulator.ts",
  },
  pro: {
    repository: "https://github.com/OneKeyHQ/firmware-pro",
    commit: "251a1b762065357059f80f32b28cb502609510d3",
    tag: "v4.21.0",
    emulator:
      "onekey-emu-pro docker image (tests/onekey-emulator/Dockerfile.pro): PYOPT=0 make build_unix, SDL_VIDEODRIVER=dummy, TREZOR_UDP_IP=0.0.0.0, -X heapsize=32M, UDP 54935 main / 54936 debug link; LoadDevice confirmed via DebugLinkDecision YES on the debug link",
    recorder: "bun scripts/vectors/onekey-emulator.ts --model pro",
  },
} as const;
if (DEVICE !== "classic1s" && DEVICE !== "pro") {
  throw new Error(`unknown --model ${DEVICE}`);
}
const transcript = {
  source: SOURCES[DEVICE],
  sessions,
};
mkdirSync(resolve(OUT, ".."), { recursive: true });
writeFileSync(OUT, `${JSON.stringify(transcript, null, 1)}\n`);
console.log(`wrote ${OUT}`);
exchange.close();
