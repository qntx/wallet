import type { InfoConfig } from "@nktkas/hyperliquid/api/info";
import { isHex, keccak256, parseTransaction, toEventSelector } from "viem";
import type { PublicClient } from "viem";
import * as z from "zod/mini";

import { parseDecimal, readJson, timeoutSignal } from "../spi.ts";
import type { AppContext, TrackedTransaction } from "../spi.ts";
import { readLedger } from "./account.ts";
import { HyperliquidError } from "./errors.ts";
import { REQUEST_TIMEOUT_MS } from "./transport.ts";

type EvidenceOptions = Pick<AppContext, "fetch" | "now" | "setTimer"> & {
  readonly networks?: Pick<AppContext["networks"], "client">;
};

/** A depositForBurnWithHook route through Circle's HyperEVM forwarder (not Bridge2). */
export type HyperliquidDepositInfo = {
  /** The CCTP TokenMessengerV2 the deposit burns USDC through. */
  readonly tokenMessenger: string;
  /** The USDC contract the deposit spends. */
  readonly usdc: string;
  /** Mint recipient and destination caller on HyperEVM. */
  readonly forwarder: string;
  /** The signature chain, CAIP-2. */
  readonly network: string;
  readonly destinationDomain: number;
  /** Circle's Fast Transfer threshold. */
  readonly minFinalityThreshold: number;
  readonly dex: "perps" | "spot";
};

/**
 * Registry addresses, not an indication of live availability. Sources:
 *
 * - https://developers.circle.com/cctp/references/contract-addresses
 * - https://developers.circle.com/stablecoins/usdc-contract-addresses
 * - https://developers.circle.com/cctp/references/hypercore-contract-addresses
 */
export const HYPERLIQUID_DEPOSIT: Readonly<Record<"Mainnet" | "Testnet", HyperliquidDepositInfo>> =
  Object.freeze({
    Mainnet: Object.freeze({
      tokenMessenger: "0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d",
      usdc: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
      forwarder: "0xb21D281DEdb17AE5B501F6AA8256fe38C4e45757",
      network: "eip155:42161",
      destinationDomain: 19,
      minFinalityThreshold: 1000,
      dex: "perps",
    }),
    Testnet: Object.freeze({
      tokenMessenger: "0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA",
      usdc: "0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d",
      forwarder: "0x02e39ECb8368b41bF68FF99ff351aC9864e5E2a2",
      network: "eip155:421614",
      destinationDomain: 19,
      minFinalityThreshold: 1000,
      dex: "perps",
    }),
  });
const route = HYPERLIQUID_DEPOSIT.Testnet;

/** A pending source burn is not a perps credit. */
export const HyperliquidCreditStatus = Object.freeze({
  Pending: "pending",
  Credited: "credited",
} as const);

/** Only a finalized, linked perps ledger credit carries an amount (micro-USDC). */
export type HyperliquidCredit =
  | { readonly status: typeof HyperliquidCreditStatus.Pending }
  | { readonly status: typeof HyperliquidCreditStatus.Credited; readonly amount: bigint };

const PROFILE = "v1:eip155:421614/3->eip155:998/19/1000/0";
const WALLET = "0x0b80659a4076e9e93c7dbe0f10675a16a3e5c206";
const CORE_WRITER = "0x3333333333333333333333333333333333333333";
const HASH = /^0x[0-9a-f]{64}$/i;
const ZERO = `0x${"0".repeat(64)}`;
const validHash = (value: string): boolean => HASH.test(value) && value.toLowerCase() !== ZERO;

/**
 * Provider-private trust boundary. A qualified reader attests the deployment, active recipient
 * (including mainnet prerequisite), finalized samples and Core execution.
 */
export type FundingEvidence = {
  readonly policyFloor: bigint;
  readonly transmitter: string;
  readonly destinationMessenger: string;
  readonly destinationUsdc: string;
  readonly eligibility: (owner: string) => Promise<{
    readonly profile: string;
    readonly owner: string;
    readonly observedAt: number;
    readonly active: boolean;
    readonly deduction: bigint;
    readonly remaining: bigint;
  }>;
  readonly timing: () => Promise<{
    readonly profile: string;
    readonly observedAt: number;
    /** Last five independent finalized matches, newest first. */
    readonly samples: ReadonlyArray<{
      readonly burn: string;
      readonly credit: string;
      readonly blockTime: number;
      readonly creditTime: number;
    }>;
  }>;
  readonly execution: (
    mint: string,
    index: number,
  ) => Promise<
    | {
        readonly chainId: number;
        readonly mint: string;
        readonly index: number;
        readonly finalized: boolean;
        readonly success: boolean;
        readonly hash: string;
        readonly time: number;
      }
    | undefined
  >;
};

/**
 * No live deployment or independent CoreWriter join is qualified. The protocol itself adds no gross
 * floor; a policy floor belongs to the qualified profile only.
 */
export const qualifiedFunding = (): FundingEvidence | undefined => undefined;

export const unavailable = (): HyperliquidError =>
  new HyperliquidError("unavailable", "fresh, verified CCTP route evidence is unavailable");

export const fresh = (observed: number, now: number): boolean =>
  Number.isSafeInteger(observed) && observed <= now && now - observed <= 30_000;

export const routeTerms = async (
  reader: FundingEvidence,
  owner: string,
  now: () => number,
): Promise<{ remaining: bigint; expectedSeconds: number; observedAt: number }> => {
  const [eligibility, timing] = await Promise.all([reader.eligibility(owner), reader.timing()]);
  const at = now();
  const { samples } = timing;
  if (
    eligibility.profile !== PROFILE ||
    eligibility.owner !== owner ||
    !eligibility.active ||
    eligibility.deduction !== 0n ||
    typeof eligibility.remaining !== "bigint" ||
    eligibility.remaining < 0n ||
    eligibility.remaining > 1_000_000_000n ||
    !fresh(eligibility.observedAt, at) ||
    timing.profile !== PROFILE ||
    !fresh(timing.observedAt, at) ||
    samples.length !== 5 ||
    new Set(samples.map((s) => s.burn.toLowerCase())).size !== 5 ||
    new Set(samples.map((s) => s.credit.toLowerCase())).size !== 5 ||
    typeof reader.policyFloor !== "bigint" ||
    reader.policyFloor < 0n
  ) {
    throw unavailable();
  }
  const intervals = samples.map(({ burn, credit, blockTime, creditTime }) => {
    const elapsed = creditTime - blockTime;
    if (
      !validHash(burn) ||
      !validHash(credit) ||
      !Number.isSafeInteger(blockTime) ||
      !Number.isSafeInteger(creditTime) ||
      creditTime > timing.observedAt ||
      at - creditTime > 86_400_000 ||
      elapsed < 1000 ||
      elapsed > 3_600_000
    ) {
      throw unavailable();
    }
    return elapsed;
  });
  const median = intervals.sort((a, b) => a - b).at(2);
  if (median === undefined) {
    throw unavailable();
  }
  return {
    remaining: eligibility.remaining,
    expectedSeconds: Math.ceil(median / 1000),
    observedAt: Math.min(eligibility.observedAt, timing.observedAt),
  };
};

export const iris = async (options: EvidenceOptions, path: string): Promise<unknown> => {
  const bound = timeoutSignal(REQUEST_TIMEOUT_MS, options.setTimer);
  try {
    const response = await options.fetch(`https://iris-api-sandbox.circle.com/v2/${path}`, {
      signal: bound.signal,
      redirect: "error",
      cache: "no-store",
    });
    const date = response.headers.get("date");
    if (!response.ok || (date !== null && !fresh(Date.parse(date), options.now()))) {
      throw unavailable();
    }
    // Only a single transfer (or a short fee table) is ever requested. Some native fetch
    // implementations expose only the already-buffered body.
    const limit = 65_536;
    const stream = response.body?.getReader();
    if (stream === undefined) {
      const data = new Uint8Array(await response.arrayBuffer());
      return data.length <= limit ? readJson(data) : undefined;
    }
    const data = new Uint8Array(limit);
    let length = 0;
    for (;;) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one bounded response stream.
      const chunk = await stream.read();
      if (chunk.done) {
        return readJson(data.subarray(0, length));
      }
      const bytes: unknown = chunk.value;
      if (!(bytes instanceof Uint8Array) || length + bytes.length > limit) {
        break;
      }
      data.set(bytes, length);
      length += bytes.length;
    }
    await stream.cancel();
    throw unavailable();
  } finally {
    bound.cancel();
  }
};

const hash = z.string().check(z.regex(HASH));
const address = z.string().check(z.regex(/^0x[0-9a-f]{40}$/i));
const quantity = z.string().check(z.regex(/^0x(?:0|[1-9a-f][0-9a-f]{0,12})$/i));
const logSchema = z.object({
  address,
  logIndex: quantity,
  transactionHash: hash,
  blockHash: hash,
  blockNumber: quantity,
  removed: z.literal(false),
  topics: z.array(hash).check(z.maxLength(4)),
  data: z.string().check(z.maxLength(8194), z.regex(/^0x(?:[0-9a-f]{2})*$/i)),
});
type Log = z.infer<typeof logSchema>;
const receiptSchema = z.object({
  transactionHash: hash,
  blockHash: hash,
  blockNumber: quantity,
  status: z.literal("0x1"),
  from: address,
  to: address,
  logs: z.array(logSchema).check(z.maxLength(128)),
});
const block = z.object({ number: quantity, hash });
const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

const finalized = async (client: PublicClient, chain: number, tx: string) => {
  const rpc = async (method: string, ...params: unknown[]): Promise<unknown> =>
    client.transport.request({ method, params });
  const receipt = receiptSchema.parse(await rpc("eth_getTransactionReceipt", tx));
  const { blockHash, blockNumber, logs } = receipt;
  const tip = block.parse(await rpc("eth_getBlockByNumber", "finalized", false));
  const canonical = block.parse(await rpc("eth_getBlockByNumber", blockNumber, false));
  if (
    !validHash(tip.hash) ||
    (await rpc("eth_chainId")) !== `0x${chain.toString(16)}` ||
    !same(receipt.transactionHash, tx) ||
    !validHash(blockHash) ||
    canonical.number !== blockNumber ||
    !same(canonical.hash, blockHash) ||
    BigInt(tip.number) < BigInt(blockNumber) ||
    (tip.number === blockNumber && !same(tip.hash, blockHash)) ||
    new Set(logs.map((log) => Number(log.logIndex))).size !== logs.length ||
    logs.some(
      (log) =>
        !same(log.transactionHash, tx) ||
        !same(log.blockHash, blockHash) ||
        log.blockNumber !== blockNumber,
    )
  ) {
    throw unavailable();
  }
  return receipt;
};

const event = (logs: Log[], emitter: string, signature: string): Log => {
  const topic = toEventSelector(signature);
  const matches = logs.filter(
    (log) => same(log.address, emitter) && log.topics[0]?.toLowerCase() === topic,
  );
  const [match] = matches;
  if (matches.length !== 1 || match === undefined) {
    throw unavailable();
  }
  return match;
};

export const word = (value: string | bigint): string =>
  (typeof value === "string" ? value.slice(2).toLowerCase() : value.toString(16)).padStart(64, "0");
const checkEvent = (log: Log, indexed: Array<string | bigint>, data: string): void => {
  if (
    log.topics.length !== indexed.length + 1 ||
    indexed.some((v, i) => log.topics[i + 1]?.toLowerCase() !== `0x${word(v)}`) ||
    !same(log.data, `0x${data}`)
  ) {
    throw unavailable();
  }
};
const bytes = (hex: string): string =>
  word(BigInt(hex.length / 2)) + hex.padEnd(Math.ceil(hex.length / 64) * 64, "0");

const messages = z.object({
  messages: z.tuple([
    z.object({
      status: z.literal("complete"),
      eventNonce: hash,
      destinationMintTxHash: hash,
      attestation: z.string().check(z.regex(/^0x(?:[a-f0-9]{130})+$/i)),
      message: z.string().check(z.regex(/^0x[a-f0-9]{864}$/i)),
      transactionHash: z.optional(hash),
      logIndex: z.optional(z.int()),
    }),
  ]),
});

type Burn = {
  readonly owner: string;
  readonly amount: bigint;
  readonly maxFee: bigint;
  readonly tx: TrackedTransaction & { readonly hash: string };
};

/**
 * Packed V2 header (148 bytes) + BurnMessageV2 (228) + perps hook (56). Only the nonce, executed
 * finality, executed fee and expiry change at attestation.
 */
const attestedBurn = async (
  options: EvidenceOptions,
  reader: FundingEvidence,
  client: PublicClient,
  { owner, amount, maxFee, tx }: Burn,
) => {
  const { tokenMessenger, usdc, forwarder } = route;
  const receipt = await finalized(client, 421614, tx.hash);
  if (
    !same(receipt.from, owner) ||
    !same(receipt.to, tokenMessenger) ||
    (tx.block !== undefined &&
      (receipt.blockHash !== tx.block.hash || Number(receipt.blockNumber) !== tx.block.height))
  ) {
    throw unavailable();
  }
  const hook = `636374702d666f7277617264${"00".repeat(16)}00000018${owner.slice(2)}00000000`;
  const args =
    word(amount) +
    word(19n) +
    word(forwarder) +
    word(usdc) +
    word(forwarder) +
    word(maxFee) +
    word(1000n) +
    word(256n) +
    bytes(hook);
  if (!isHex(tx.raw) || tx.raw.length > 4096 || !same(keccak256(tx.raw), tx.hash)) {
    throw unavailable();
  }
  const signed = parseTransaction(tx.raw);
  if (
    signed.chainId !== 421614 ||
    !same(signed.to ?? "", tokenMessenger) ||
    (signed.value ?? 0n) !== 0n ||
    signed.data !== `0x779b432d${args}`
  ) {
    throw unavailable();
  }
  const burn = event(
    receipt.logs,
    tokenMessenger,
    "DepositForBurn(address,uint256,address,bytes32,uint32,bytes32,bytes32,uint256,uint32,bytes)",
  );
  checkEvent(
    burn,
    [usdc, owner, 1000n],
    word(amount) +
      word(forwarder) +
      word(19n) +
      word(reader.destinationMessenger) +
      word(forwarder) +
      word(maxFee) +
      word(224n) +
      bytes(hook),
  );
  const sent = event(receipt.logs, reader.transmitter, "MessageSent(bytes)");
  const header = "000000010000000300000013";
  const endpoints = `${word(tokenMessenger)}${word(reader.destinationMessenger)}${word(forwarder)}000003e8`;
  const body = `00000001${word(usdc)}${word(forwarder)}${word(amount)}${word(owner)}${word(maxFee)}`;
  const zero = word(0n);
  const original = `${header}${zero}${endpoints}00000000${body}${zero}${zero}${hook}`;
  checkEvent(sent, [], word(32n) + bytes(original));
  // Exactly one MessageSent and one result in the transaction-scoped Iris ordering.
  const {
    messages: [row],
  } = messages.parse(await iris(options, `messages/3?transactionHash=${tx.hash}`));
  const message = row.message.slice(2).toLowerCase();
  const nonce = row.eventNonce;
  const finality = BigInt(`0x${message.slice(288, 296)}`);
  const fee = BigInt(`0x${message.slice(624, 688)}`);
  if (
    !validHash(nonce) ||
    !validHash(row.destinationMintTxHash) ||
    (row.transactionHash !== undefined && !same(row.transactionHash, tx.hash)) ||
    (row.logIndex !== undefined && row.logIndex !== Number(sent.logIndex)) ||
    !message.startsWith(header + word(nonce) + endpoints) ||
    !message.startsWith(body, 296) ||
    !message.endsWith(hook) ||
    finality < 1000n ||
    fee > maxFee
  ) {
    throw unavailable();
  }
  return {
    mint: row.destinationMintTxHash,
    nonce,
    finality,
    messageBody: message.slice(296),
    net: amount - fee,
  };
};

const linkedCredit = async (
  reader: FundingEvidence,
  client: PublicClient,
  burn: Burn,
  { mint, nonce, finality, messageBody, net }: Awaited<ReturnType<typeof attestedBurn>>,
) => {
  const { owner } = burn;
  const { logs } = await finalized(client, 998, mint);
  const received = event(
    logs,
    reader.transmitter,
    "MessageReceived(address,uint32,bytes32,bytes32,uint32,bytes)",
  );
  checkEvent(
    received,
    [route.forwarder, nonce],
    word(3n) + word(route.tokenMessenger) + word(finality) + word(128n) + bytes(messageBody),
  );
  const forwarded = event(
    logs,
    route.forwarder,
    "MintAndForward(address,address,address,uint32,uint256)",
  );
  checkEvent(forwarded, [owner, WALLET, reader.destinationUsdc], word(0n) + word(net));
  const sent = event(logs, WALLET, "SendAsset(address,uint64,uint32)");
  checkEvent(sent, [owner], word(net * 100n) + word(0n));
  // No other wallet event (notably NewCoreAccountFeeApplied) can accompany a no-deduction send.
  if (logs.some((log) => same(log.address, WALLET) && log !== sent)) {
    throw unavailable();
  }
  const action = event(logs, CORE_WRITER, "RawAction(address,bytes)");
  // CoreWriter v1 sendAsset (13): destination, no sub-account, spot to perps,
  // USDC token index 0, eight-decimal units. Bind the execution to these exact bytes.
  const send = `0100000d${word(owner)}${word(0n)}${word(0xffffffffn)}${word(0n)}${word(0n)}${word(net * 100n)}`;
  checkEvent(action, [WALLET], word(32n) + bytes(send));
  const index = Number(action.logIndex);
  const link = await reader.execution(mint, index);
  if (
    link === undefined ||
    link.chainId !== 998 ||
    !same(link.mint, mint) ||
    link.index !== index ||
    !validHash(link.hash) ||
    !link.finalized ||
    !link.success ||
    !Number.isSafeInteger(link.time) ||
    link.time <= 0
  ) {
    throw unavailable();
  }
  return link;
};

export const depositCredit = async (
  options: EvidenceOptions,
  config: InfoConfig,
  reader: FundingEvidence,
  owner: string,
  tx: TrackedTransaction,
): Promise<HyperliquidCredit> => {
  const pending = { status: HyperliquidCreditStatus.Pending } as const;
  const { networks } = options;
  if (networks === undefined || tx.hash === undefined || !validHash(tx.hash)) {
    return pending;
  }
  try {
    const deposit = tx.intent?.hyperliquidDeposit;
    const flow = tx.intent?.outflows[0];
    if (
      deposit?.dex !== "perps" ||
      !same(deposit.recipient, owner) ||
      flow?.verified !== true ||
      !same(flow.to, route.tokenMessenger) ||
      !same(deposit.maxFee.asset, route.usdc) ||
      !same(flow.amount.asset, route.usdc) ||
      !/^\d{1,10}$/.test(flow.amount.amount) ||
      !/^\d{1,10}$/.test(deposit.maxFee.amount)
    ) {
      return pending;
    }
    const amount = BigInt(flow.amount.amount);
    const maxFee = BigInt(deposit.maxFee.amount);
    if (maxFee >= amount || amount > 1_000_000_000n) {
      return pending;
    }
    const burn = { owner, amount, maxFee, tx: { ...tx, hash: tx.hash } };
    const proof = await attestedBurn(options, reader, networks.client(route.network), burn);
    const link = await linkedCredit(reader, networks.client("eip155:998"), burn, proof);
    const rows = await readLedger(config, owner, link.time);
    if (!Array.isArray(rows) || rows.length > 2000) {
      return pending;
    }
    const matches = rows.filter((row) => same(row.hash, link.hash));
    // Replays of the same linked send settle once. Conflicting rows for its hash are ambiguous.
    if (matches.length === 0) {
      return pending;
    }
    for (const { time, delta } of matches) {
      if (
        time !== link.time ||
        delta.type !== "send" ||
        !same(delta.user, WALLET) ||
        !same(delta.destination, owner) ||
        delta.token !== "USDC" ||
        delta.destinationDex !== "" ||
        typeof delta.amount !== "string" ||
        !/^\d{1,10}(?:\.\d{1,8})?$/.test(delta.amount)
      ) {
        return pending;
      }
      const { units, scale } = parseDecimal(delta.amount);
      if (units * 1_000_000n !== proof.net * 10n ** BigInt(scale)) {
        return pending;
      }
    }
    return { status: HyperliquidCreditStatus.Credited, amount: proof.net };
  } catch {
    // A malformed or incomplete proof never changes the tracked send or implies non-delivery.
    return pending;
  }
};
