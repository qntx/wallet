/// <reference types="node" />
/**
 * Regenerates vectors/chains/polymarket-calls.json — the Polymarket collateral ramp, CTF collateral
 * adapter and V2 Router calls the EVM decoder describes (chain 137), the deposit-wallet Batch
 * documents the engine flows build, the deposit-path transactions, and the near-miss calls that
 * must stay blind (`polymarket-function`).
 *
 * Oracles:
 *
 * - Every protocol calldata comes from the official SDK `@polymarket/client` 0.20.1 encoders
 *   (ctfRedeemPositionsCall, ctfMergePositionsCall, routerRedeemCall, routerMergeCall,
 *   erc20ApprovalCall, erc1155ApprovalForAllCall, erc20TransferCall); wrap/unwrap — which the SDK
 *   does not encode — are built with viem's encodeFunctionData from the docs ABI and asserted
 *   byte-for-byte equal to `cast calldata` (the decoder itself uses ox, so both encoders are
 *   independent of it).
 * - Batch documents are the engine's exact `batchTypedData` shape (docs trading/wallets-auth.md
 *   "Create the Batch Typed Data"); digests come from viem `hashTypedData` cross-checked with
 *
 * @metamask/eth-sig-util, signatures from the fixed test key (vectors/chains/polymarket.json).
 *
 * - The deposit wallet is the owner's beacon derivation (the Solady LibClone formula, copied here
 *   like scripts/vectors/polymarket-wallets.ts — no engine import).
 *
 * Every expected intent and prompt is written by hand here — nothing is captured from the decoder
 * or the prompt code.
 *
 * Run from the repo root: bun scripts/vectors/polymarket-calls.ts
 */
import { writeFileSync } from "node:fs";

import { SignTypedDataVersion, TypedDataUtils } from "@metamask/eth-sig-util";
import type { MessageTypes, TypedMessage } from "@metamask/eth-sig-util";
import {
  ctfMergePositionsCall,
  ctfRedeemPositionsCall,
  erc20ApprovalCall,
  erc20TransferCall,
  erc1155ApprovalForAllCall,
  routerMergeCall,
  routerRedeemCall,
} from "@polymarket/client";
import {
  concat,
  encodeAbiParameters,
  encodeFunctionData,
  getCreate2Address,
  hashTypedData,
  keccak256,
  numberToHex,
  padHex,
  parseAbi,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

// The repo does not depend on @types/bun; declare the used surface.
declare const Bun: {
  spawn: (
    cmd: ReadonlyArray<string>,
    opts: { stdout: "pipe"; stderr: "pipe" },
  ) => {
    stdout: ReadableStream<Uint8Array>;
    stderr: ReadableStream<Uint8Array>;
    exited: Promise<number>;
  };
};

const OUT = "vectors/chains/polymarket-calls.json";

const KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as const;
const ACCOUNT = privateKeyToAccount(KEY);
const OWNER = ACCOUNT.address;
const NONCE = 7;
const DEADLINE = 1796004529;
const DEADLINE_TEXT = "2026-11-30 02:08";

const PUSD = "0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB";
const USDCE = "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174";
const ONRAMP = "0x93070a847efEf7F70739046A929D47a521F5B8ee";
const OFFRAMP = "0x2957922Eb93258b93368531d39fAcCA3B4dC5854";
const CTF_ADAPTER = "0xAdA100Db00Ca00073811820692005400218FcE1f";
const NEGRISK_ADAPTER = "0xadA2005600Dec949baf300f4C6120000bDB6eAab";
const ROUTER = "0x12121212006e4CD160D18e3f00711DA5c3372600";
const CTF = "0x4D97DCd97eC945f40cF65F87097ACe5EA0476045";
const POSITION_MANAGER = "0x006F54F7f9A22e0000CC2AB60031000000ae9fEF";
const COND_CTF = "0x0cd0bd801eeff10e3f329874b298e4b4d277a843eee3a5c8512185534eece2a0";
const COND_CTF_NR = "0x8eb19c67278157b771052c79531c6f8a4665b35abd368016799a4f43d21d74ec";
/* The V2 ids as Gamma serves them — the 31-byte id right-padded with one zero byte. */
const COND_V2 = "0x01b8af8b3df85c502497390fac122c2aca0000000000000000000000000000";
const COND_V2_NR = `0x02${"aa".repeat(30)}00`;
/* What the bytes31 arguments decode to: the first 31 bytes, lowercase. */
const COND_V2_31 = CONDV2slice(COND_V2);
const COND_V2_NR_31 = CONDV2slice(COND_V2_NR);
function CONDV2slice(id: string): string {
  return id.slice(0, 2 + 62).toLowerCase();
}

const NETWORK = "eip155:137";

const assert: (ok: boolean, what: string) => asserts ok = (ok, what) => {
  if (!ok) {
    throw new Error(`polymarket-calls vector oracle mismatch: ${what}`);
  }
};

const run = async (args: ReadonlyArray<string>): Promise<string> => {
  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    throw new Error(`${args.join(" ")} failed (${code}): ${err.trim()}`);
  }
  return out.trim();
};

const CAST = `${process.env["HOME"] ?? ""}/.foundry/bin/cast`;

/** `cast calldata` — the independent encoder wrap/unwrap are checked against. */
const castCalldata = async (signature: string, args: ReadonlyArray<string>): Promise<string> => {
  const encoded = await run([CAST, "calldata", signature, ...args]);
  return encoded.toLowerCase();
};

/* The beacon deposit wallet of the fixed owner — the Solady LibClone CREATE2 formula, copied
   from scripts/vectors/polymarket-wallets.ts so the vectors stay an independent oracle. */
const DEPOSIT_WALLET_FACTORY = "0x00000000000Fb5C9ADea0298D729A0CB3823Cc07";
const DEPOSIT_WALLET_BEACON = "0x7A18EDfe055488A3128f01F563e5B479D92ffc3a";
const BEACON_PREFIX = 0x6100523d8160233d3973n;
const BEACON_RUNTIME: ReadonlyArray<`0x${string}`> = [
  "0x60195155f3363d3d373d3d363d602036600436635c60da",
  "0x1b60e01b36527fa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6c",
  "0xb3582b35133d50545afa5036515af43d6000803e604d573d6000fd5b3d6000f3",
];
const beaconWallet = (signer: `0x${string}`): `0x${string}` => {
  const args = encodeAbiParameters(
    [{ type: "address" }, { type: "bytes32" }],
    [DEPOSIT_WALLET_FACTORY, padHex(signer, { size: 32 })],
  );
  const argsBytes = (args.length - 2) / 2;
  const prefix = numberToHex(BEACON_PREFIX + BigInt(argsBytes) * 0x1_00_00_00_00_00_00_00n, {
    size: 10,
  });
  return getCreate2Address({
    from: DEPOSIT_WALLET_FACTORY,
    salt: keccak256(args),
    bytecodeHash: keccak256(concat([prefix, DEPOSIT_WALLET_BEACON, ...BEACON_RUNTIME, args])),
  });
};
const WALLET = beaconWallet(OWNER);
assert(WALLET === "0xBc0fF067b7740Eff76C1ca93c875Ba6B890d6B50", "beacon derivation is stable");

/* oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the SDK's tagged hex types */
const evm = (x: string) => x as never;
const bigintReplacer = (_key: string, value: unknown) =>
  typeof value === "bigint" ? value.toString(10) : value;

const RAMP_ABI = parseAbi([
  "function wrap(address _asset, address _to, uint256 _amount)",
  "function unwrap(address _asset, address _to, uint256 _amount)",
]);

type Call = {
  readonly target: `0x${string}`;
  readonly value: string;
  readonly data: `0x${string}`;
};
const sdkCall = (call: { to: string; data: string }): Call => ({
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SDK encoder output is always hex
  target: call.to as `0x${string}`,
  value: "0",
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SDK encoder output is always hex
  data: call.data as `0x${string}`,
});

type Field = { readonly name: string; readonly type: string };
type Doc = {
  readonly types: Record<string, ReadonlyArray<Field>>;
  readonly primaryType: string;
  readonly domain: Record<string, unknown>;
  readonly message: Record<string, unknown>;
};

/* The exact document shape of the engine's batchTypedData (relayer.ts). */
const batchDoc = (calls: ReadonlyArray<Call>): Doc => ({
  types: {
    EIP712Domain: [
      { name: "name", type: "string" },
      { name: "version", type: "string" },
      { name: "chainId", type: "uint256" },
      { name: "verifyingContract", type: "address" },
    ],
    Batch: [
      { name: "wallet", type: "address" },
      { name: "nonce", type: "uint256" },
      { name: "deadline", type: "uint256" },
      { name: "calls", type: "Call[]" },
    ],
    Call: [
      { name: "target", type: "address" },
      { name: "value", type: "uint256" },
      { name: "data", type: "bytes" },
    ],
  },
  primaryType: "Batch",
  domain: {
    name: "DepositWallet",
    version: "1",
    chainId: 137,
    verifyingContract: WALLET,
  },
  message: {
    wallet: WALLET,
    nonce: NONCE,
    deadline: DEADLINE,
    calls: calls.map((call) => ({
      target: call.target,
      value: Number(call.value),
      data: call.data,
    })),
  },
});

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- identical runtime shape
const asMessage = (doc: Doc): TypedMessage<MessageTypes> => doc as TypedMessage<MessageTypes>;

const digestOf = (doc: Doc): string => {
  const digest = `0x${TypedDataUtils.eip712Hash(asMessage(doc), SignTypedDataVersion.V4).toString("hex")}`;
  const viemDigest = hashTypedData(doc);
  assert(viemDigest === digest, `viem and eth-sig-util disagree on ${doc.primaryType}`);
  return digest;
};

/* ----------------------------------------------------------------------------------------------
 * Hand-written expected decode builders — the spec's shapes, literal; nothing here is captured
 * from the decoder.
 * ------------------------------------------------------------------------------------------- */

const contract = (address: string, selector: string) => ({
  address,
  created: false,
  selector,
});

const tokenContract = (address: string, selector: string, symbol: string) => ({
  ...contract(address, selector),
  symbol,
});

const transferCall = (token: string, to: string, amount: string) => ({
  family: "evm",
  network: NETWORK,
  summary: "transfer",
  outflows: [{ to, amount: { asset: token, amount, decimals: 6, symbol: "pUSD" }, verified: true }],
  approvals: [],
  warnings: [],
  verifiability: "full",
  contract: tokenContract(token, "0xa9059cbb", "pUSD"),
});

const approveCall = (token: string, spender: string, amount: string) => ({
  family: "evm",
  network: NETWORK,
  summary: "approve",
  outflows: [],
  approvals: [
    {
      kind: "allowance",
      spender,
      amount: { asset: token, amount, decimals: 6, symbol: "pUSD" },
      change: "set",
      unlimited: false,
      verified: true,
    },
  ],
  warnings: [],
  verifiability: "partial",
  contract: tokenContract(token, "0x095ea7b3", "pUSD"),
});

const operatorCall = (token: string, spender: string, approved: boolean) => ({
  family: "evm",
  network: NETWORK,
  summary: "approve",
  outflows: [],
  approvals: [{ kind: "operator", asset: token, spender, approved, verified: false }],
  warnings: [],
  verifiability: "partial",
  contract: contract(token, "0xa22cb465"),
});

const rampCall = (
  kind: "wrap" | "unwrap",
  ramp: string,
  inputAsset: string,
  inputSymbol: string,
  outputAsset: string,
  outputSymbol: string,
  amount: string,
  to: string,
  recipient: "self" | "signer" | "other",
) => ({
  family: "evm",
  network: NETWORK,
  summary: "swap",
  outflows: [
    {
      to: PUSD,
      amount: { asset: inputAsset, amount, decimals: 6, symbol: inputSymbol },
      verified: true,
    },
  ],
  approvals: [],
  warnings: [],
  polymarket: {
    kind,
    receive: { asset: outputAsset, amount, decimals: 6, symbol: outputSymbol },
    to,
    recipient,
  },
  verifiability: "full",
  contract: contract(ramp, kind === "wrap" ? "0x62355638" : "0x8cc7104f"),
});

const redeemCtfCall = (adapter: string, negRisk: boolean, conditionId: string) => ({
  family: "evm",
  network: NETWORK,
  summary: "swap",
  outflows: [],
  approvals: [],
  warnings: [],
  polymarket: { kind: "redeem", system: "ctf", negRisk, conditionId, outcomes: [0, 1] },
  verifiability: "partial",
  contract: contract(adapter, "0x01b7037c"),
});

const mergeCtfCall = (adapter: string, negRisk: boolean, conditionId: string, amount: string) => ({
  family: "evm",
  network: NETWORK,
  summary: "swap",
  outflows: [],
  approvals: [],
  warnings: [],
  polymarket: { kind: "merge", system: "ctf", negRisk, conditionId, amount },
  verifiability: "full",
  contract: contract(adapter, "0x9e7212ad"),
});

const redeemV2Call = (conditionId: string, outcome: 0 | 1, shares: string) => ({
  family: "evm",
  network: NETWORK,
  summary: "swap",
  outflows: [],
  approvals: [],
  warnings: [],
  polymarket: {
    kind: "redeem",
    system: "v2",
    negRisk: conditionId.slice(2, 4) === "02",
    conditionId,
    outcomes: [outcome],
    shares,
  },
  verifiability: "partial",
  contract: contract(ROUTER, "0xd217a3cc"),
});

const mergeV2Call = (conditionId: string, amount: string) => ({
  family: "evm",
  network: NETWORK,
  summary: "swap",
  outflows: [],
  approvals: [],
  warnings: [],
  polymarket: {
    kind: "merge",
    system: "v2",
    negRisk: conditionId.slice(2, 4) === "02",
    conditionId,
    amount,
  },
  verifiability: "full",
  contract: contract(ROUTER, "0x5b63685e"),
});

const batchContent = (calls: ReadonlyArray<unknown>) => ({
  kind: "batch",
  wallet: WALLET,
  nonce: String(NONCE),
  deadline: DEADLINE,
  calls,
});

/* ----------------------------------------------------------------------------------------------
 * Hand-written prompt lines.
 * ------------------------------------------------------------------------------------------- */

const HEADER_EN = `Network: Polygon\nPolymarket deposit wallet ${WALLET}, batch ${NONCE}, valid until ${DEADLINE_TEXT} (UTC)`;
const HEADER_ZH = `网络：Polygon\nPolymarket 存款钱包 ${WALLET} 的第 ${NONCE} 批调用，有效期至 ${DEADLINE_TEXT}（UTC）`;
const PAYOUT_EN =
  "The pUSD payout is set by the market's on-chain resolution and paid to this wallet; this signature does not fix its amount";
const PAYOUT_ZH = "pUSD 赔付金额由市场的链上决议决定，支付到本钱包；此签名不固定其金额";

const batchPrompt = (enLines: ReadonlyArray<string>, zhLines: ReadonlyArray<string>) => ({
  en: ["Confirm batch", HEADER_EN, ...enLines].join("\n"),
  "zh-Hans": ["确认批量交易", HEADER_ZH, ...zhLines].join("\n"),
});

const blindPrompt = (to: string, data: string, sendNative: boolean) => {
  const selector = data.slice(0, 10);
  return {
    en: [
      "Confirm blind signing",
      "Network: Polygon",
      "The wallet cannot describe this Polymarket call: an unrecognised function or off-shape arguments of a pinned Polymarket collateral ramp, adapter or V2 Router",
      `Call contract ${to}, function ${selector}`,
      ...(sendNative ? [`Send 0.000000000000000001 POL to ${to}`] : []),
      "Max fee 0.001 POL",
    ].join("\n"),
    "zh-Hans": [
      "确认盲签",
      "网络：Polygon",
      "钱包无法描述此 Polymarket 调用：Polymarket 抵押通道、抵押适配器或 V2 Router 的未识别函数或不合规参数",
      `调用合约 ${to}，函数 ${selector}`,
      ...(sendNative ? [`发送 0.000000000000000001 POL 到 ${to}`] : []),
      "最高手续费 0.001 POL",
    ].join("\n"),
  };
};

/* Section 2 — the engine flow batches. */
const batchCase = (
  name: string,
  calls: ReadonlyArray<Call>,
  expected: unknown,
  verifiability: string,
  prompt: { readonly en: string; readonly "zh-Hans": string },
) => {
  const typedData = batchDoc(calls);
  return {
    name,
    typedData,
    digest: digestOf(typedData),
    expected,
    verifiability,
    blind: null,
    prompt,
  };
};

const nearMiss = (entry: {
  readonly name: string;
  readonly to: string;
  readonly data: string;
  readonly value?: string;
}) => ({
  ...entry,
  prompt: blindPrompt(entry.to, entry.data, entry.value !== undefined && entry.value !== "0x0"),
});

const tx = (to: string, data: string) => ({
  type: "eip1559",
  chainId: 137,
  nonce: 0,
  gas: "0xc350",
  to,
  value: "0x0",
  data,
  accessList: [],
  maxFeePerGas: "0x4a817c800",
  maxPriorityFeePerGas: "0x1",
});

const main = async () => {
  /* Section 1 — reference calldata. The wrap/unwrap encodings are asserted byte-equal to
     `cast calldata`; the SDK encoders are the oracle for everything else. */
  const wrapData = encodeFunctionData({
    abi: RAMP_ABI,
    functionName: "wrap",
    args: [USDCE, WALLET, 25_000_000n],
  });
  const unwrapData = encodeFunctionData({
    abi: RAMP_ABI,
    functionName: "unwrap",
    args: [USDCE, OWNER, 25_000_000n],
  });
  assert(
    wrapData.toLowerCase() ===
      (await castCalldata("wrap(address,address,uint256)", [USDCE, WALLET, "25000000"])),
    "wrap calldata matches cast",
  );
  assert(
    unwrapData.toLowerCase() ===
      (await castCalldata("unwrap(address,address,uint256)", [USDCE, OWNER, "25000000"])),
    "unwrap calldata matches cast",
  );

  const cd = {
    wrap: { to: ONRAMP, data: wrapData },
    unwrap: { to: OFFRAMP, data: unwrapData },
    "ctf-redeem": ctfRedeemPositionsCall(evm(CTF_ADAPTER), evm(PUSD), evm(COND_CTF)),
    "ctf-merge": ctfMergePositionsCall(evm(CTF_ADAPTER), evm(PUSD), evm(COND_CTF), 4_000_000n),
    "ctf-redeem-negrisk": ctfRedeemPositionsCall(evm(NEGRISK_ADAPTER), evm(PUSD), evm(COND_CTF_NR)),
    "router-redeem-0": routerRedeemCall(evm(ROUTER), evm(COND_V2), 0, 3_000_000n),
    "router-redeem-1": routerRedeemCall(evm(ROUTER), evm(COND_V2), 1, 5_000_000n),
    "router-merge-negrisk": routerMergeCall(evm(ROUTER), evm(COND_V2_NR), 2_000_000n),
    "pusd-approve-offramp": erc20ApprovalCall(evm(PUSD), evm(OFFRAMP), 25_000_000n),
    "usdce-approve-onramp": erc20ApprovalCall(evm(USDCE), evm(ONRAMP), 25_000_000n),
    "pusd-transfer-owner": erc20TransferCall(evm(PUSD), evm(OWNER), 25_000_000n),
    "ctf-operator-true": erc1155ApprovalForAllCall(evm(CTF), evm(CTF_ADAPTER), true),
    "ctf-operator-false": erc1155ApprovalForAllCall(evm(CTF), evm(CTF_ADAPTER), false),
    "pm-operator-true": erc1155ApprovalForAllCall(evm(POSITION_MANAGER), evm(ROUTER), true),
    "pm-operator-false": erc1155ApprovalForAllCall(evm(POSITION_MANAGER), evm(ROUTER), false),
  };
  const calldata = Object.fromEntries(
    Object.entries(cd).map(([name, call]) => [
      name,
      JSON.parse(JSON.stringify({ to: call.to, data: call.data }, bigintReplacer)),
    ]),
  );

  /* Section 2 — the engine flow batches. */
  const signAll = async (
    entries: ReadonlyArray<ReturnType<typeof batchCase>>,
  ): Promise<ReadonlyArray<unknown>> =>
    Promise.all(
      entries.map(async (entry) => ({
        ...entry,
        signature: await ACCOUNT.signTypedData(entry.typedData),
      })),
    );

  const batches = await signAll([
    batchCase(
      "withdraw-pusd",
      [sdkCall(cd["pusd-transfer-owner"])],
      batchContent([transferCall(PUSD, OWNER, "25000000")]),
      "full",
      batchPrompt([`Send 25 pUSD to ${OWNER}`], [`发送 25 pUSD 到 ${OWNER}`]),
    ),
    batchCase(
      "withdraw-usdce",
      [sdkCall(cd["pusd-approve-offramp"]), sdkCall(cd.unwrap)],
      batchContent([
        approveCall(PUSD, OFFRAMP, "25000000"),
        rampCall("unwrap", OFFRAMP, PUSD, "pUSD", USDCE, "USDC.e", "25000000", OWNER, "signer"),
      ]),
      "partial",
      batchPrompt(
        [
          `Allow ${OFFRAMP} to spend 25 pUSD`,
          `Send 25 pUSD to ${PUSD}`,
          `Receive 25 USDC.e at ${OWNER} (your account)`,
        ],
        [
          `授权 ${OFFRAMP} 使用 25 pUSD`,
          `发送 25 pUSD 到 ${PUSD}`,
          `在 ${OWNER}（你的账户）收到 25 USDC.e`,
        ],
      ),
    ),
    batchCase(
      "redeem-ctf-standard-bracketed",
      [
        sdkCall(cd["ctf-operator-true"]),
        sdkCall(cd["ctf-redeem"]),
        sdkCall(cd["ctf-operator-false"]),
      ],
      batchContent([
        operatorCall(CTF, CTF_ADAPTER, true),
        redeemCtfCall(CTF_ADAPTER, false, COND_CTF),
        operatorCall(CTF, CTF_ADAPTER, false),
      ]),
      "partial",
      batchPrompt(
        [
          `Allow ${CTF_ADAPTER} to transfer all tokens of ${CTF}`,
          `Redeem your whole outcome 0 and outcome 1 balance of Polymarket CTF condition ${COND_CTF}`,
          PAYOUT_EN,
          `Revoke ${CTF_ADAPTER}'s access to all tokens of ${CTF}`,
        ],
        [
          `授权 ${CTF_ADAPTER} 转走 ${CTF} 的全部代币`,
          `赎回你在 Polymarket CTF 条件市场 ${COND_CTF} 的结果 0 与结果 1 的全部余额`,
          PAYOUT_ZH,
          `撤销 ${CTF_ADAPTER} 对 ${CTF} 全部代币的授权`,
        ],
      ),
    ),
    batchCase(
      "redeem-ctf-negrisk",
      [sdkCall(cd["ctf-redeem-negrisk"])],
      batchContent([redeemCtfCall(NEGRISK_ADAPTER, true, COND_CTF_NR)]),
      "partial",
      batchPrompt(
        [
          `Redeem your whole outcome 0 and outcome 1 balance of Polymarket CTF neg-risk condition ${COND_CTF_NR}`,
          PAYOUT_EN,
        ],
        [
          `赎回你在 Polymarket CTF neg-risk 条件市场 ${COND_CTF_NR} 的结果 0 与结果 1 的全部余额`,
          PAYOUT_ZH,
        ],
      ),
    ),
    batchCase(
      "redeem-v2-bracketed",
      [
        sdkCall(cd["pm-operator-true"]),
        sdkCall(cd["router-redeem-0"]),
        sdkCall(cd["router-redeem-1"]),
        sdkCall(cd["pm-operator-false"]),
      ],
      batchContent([
        operatorCall(POSITION_MANAGER, ROUTER, true),
        redeemV2Call(COND_V2_31, 0, "3000000"),
        redeemV2Call(COND_V2_31, 1, "5000000"),
        operatorCall(POSITION_MANAGER, ROUTER, false),
      ]),
      "partial",
      batchPrompt(
        [
          `Allow ${ROUTER} to transfer all tokens of ${POSITION_MANAGER}`,
          `Redeem 3 shares of outcome 0 of Polymarket V2 condition ${COND_V2_31}`,
          PAYOUT_EN,
          `Redeem 5 shares of outcome 1 of Polymarket V2 condition ${COND_V2_31}`,
          PAYOUT_EN,
          `Revoke ${ROUTER}'s access to all tokens of ${POSITION_MANAGER}`,
        ],
        [
          `授权 ${ROUTER} 转走 ${POSITION_MANAGER} 的全部代币`,
          `赎回 Polymarket V2 条件市场 ${COND_V2_31} 结果 0 的 3 份`,
          PAYOUT_ZH,
          `赎回 Polymarket V2 条件市场 ${COND_V2_31} 结果 1 的 5 份`,
          PAYOUT_ZH,
          `撤销 ${ROUTER} 对 ${POSITION_MANAGER} 全部代币的授权`,
        ],
      ),
    ),
    batchCase(
      "merge-ctf",
      [sdkCall(cd["ctf-merge"])],
      batchContent([mergeCtfCall(CTF_ADAPTER, false, COND_CTF, "4000000")]),
      "full",
      batchPrompt(
        [
          `Merge 4 shares each of outcome 0 and outcome 1 of Polymarket CTF condition ${COND_CTF} into 4 pUSD, paid to this wallet`,
        ],
        [
          `将 Polymarket CTF 条件市场 ${COND_CTF} 的结果 0 与结果 1 各 4 份合并为 4 pUSD，支付到本钱包`,
        ],
      ),
    ),
    batchCase(
      "merge-v2-negrisk",
      [sdkCall(cd["router-merge-negrisk"])],
      batchContent([mergeV2Call(COND_V2_NR_31, "2000000")]),
      "full",
      batchPrompt(
        [
          `Merge 2 shares each of outcome 0 and outcome 1 of Polymarket V2 neg-risk condition ${COND_V2_NR_31} into 2 pUSD, paid to this wallet`,
        ],
        [
          `将 Polymarket V2 neg-risk 条件市场 ${COND_V2_NR_31} 的结果 0 与结果 1 各 2 份合并为 2 pUSD，支付到本钱包`,
        ],
      ),
    ),
  ]);

  /* Section 3 — the deposit-path transactions from the owner EOA. */
  const account = { kind: "hd", walletId: "w", groupIndex: 0, template: "evm.bip44" };
  const transaction = (
    name: string,
    to: string,
    data: string,
    expected: unknown,
    verifiability: string,
    prompt: { readonly en: string; readonly "zh-Hans": string },
  ) => ({
    name,
    signer: OWNER,
    request: { kind: "evm.transaction", network: NETWORK, account, tx: tx(to, data) },
    expected,
    verifiability,
    blind: null,
    prompt,
  });
  const transactions = [
    transaction(
      "deposit-wrap-eoa",
      ONRAMP,
      wrapData,
      {
        family: "evm",
        network: NETWORK,
        summary: "swap",
        outflows: [
          {
            to: PUSD,
            amount: { asset: USDCE, amount: "25000000", decimals: 6, symbol: "USDC.e" },
            verified: true,
          },
        ],
        approvals: [],
        warnings: [],
        polymarket: {
          kind: "wrap",
          receive: { asset: PUSD, amount: "25000000", decimals: 6, symbol: "pUSD" },
          to: WALLET,
          recipient: "other",
        },
        fee: { max: { asset: "native", amount: "1000000000000000", decimals: 18, symbol: "POL" } },
        verifiability: "full",
        contract: contract(ONRAMP, "0x62355638"),
      },
      "full",
      {
        en: [
          "Confirm swap",
          "Network: Polygon",
          `Send 25 USDC.e to ${PUSD}`,
          `Receive 25 pUSD at ${WALLET}`,
          "Max fee 0.001 POL",
        ].join("\n"),
        "zh-Hans": [
          "确认兑换",
          "网络：Polygon",
          `发送 25 USDC.e 到 ${PUSD}`,
          `在 ${WALLET}收到 25 pUSD`,
          "最高手续费 0.001 POL",
        ].join("\n"),
      },
    ),
    transaction(
      "deposit-approve-usdce",
      USDCE,
      cd["usdce-approve-onramp"].data,
      {
        family: "evm",
        network: NETWORK,
        summary: "approve",
        outflows: [],
        approvals: [
          {
            kind: "allowance",
            spender: ONRAMP,
            amount: { asset: USDCE, amount: "25000000", decimals: 6, symbol: "USDC.e" },
            change: "set",
            unlimited: false,
            verified: true,
          },
        ],
        warnings: [],
        fee: { max: { asset: "native", amount: "1000000000000000", decimals: 18, symbol: "POL" } },
        verifiability: "partial",
        contract: tokenContract(USDCE, "0x095ea7b3", "USDC.e"),
      },
      "partial",
      {
        en: [
          "Confirm approval",
          "There may be other outflows",
          "Network: Polygon",
          `Allow ${ONRAMP} to spend 25 USDC.e`,
          "Max fee 0.001 POL",
        ].join("\n"),
        "zh-Hans": [
          "确认授权",
          "可能还有其他转出",
          "网络：Polygon",
          `授权 ${ONRAMP} 使用 25 USDC.e`,
          "最高手续费 0.001 POL",
        ].join("\n"),
      },
    ),
  ];

  /* Section 4 — near misses, all blind `polymarket-function`. */
  const RAMP_FULL_ABI = parseAbi([
    "function wrap(address _asset, address _to, uint256 _amount)",
    "function redeemPositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] indexSets)",
    "function mergePositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] partition, uint256 amount)",
    "function redeem(bytes31 conditionId, uint256 outcomeIndex, uint256 amount)",
    "function merge(bytes31 conditionId, uint256 amount)",
  ]);
  const zero32: `0x${string}` = `0x${"0".repeat(64)}`;
  const DAI = "0x8f3Cf7ad23Cd3CaDbD9735AFf958023239c6A063";
  const nearMisses = [
    ...[ONRAMP, OFFRAMP, CTF_ADAPTER, NEGRISK_ADAPTER, ROUTER].map((target) =>
      nearMiss({
        name: `unknown-selector-${target.slice(2, 8).toLowerCase()}`,
        to: target,
        data: "0xdeadbeef",
      }),
    ),
    nearMiss({
      name: "wrap-non-usdc-asset",
      to: ONRAMP,
      data: encodeFunctionData({
        abi: RAMP_FULL_ABI,
        functionName: "wrap",
        args: [DAI, WALLET, 25_000_000n],
      }),
    }),
    nearMiss({
      name: "redeem-collateral-not-pusd",
      to: CTF_ADAPTER,
      data: encodeFunctionData({
        abi: RAMP_FULL_ABI,
        functionName: "redeemPositions",
        args: [USDCE, zero32, COND_CTF as `0x${string}`, [1n, 2n]],
      }),
    }),
    nearMiss({
      name: "redeem-indexsets-one",
      to: CTF_ADAPTER,
      data: encodeFunctionData({
        abi: RAMP_FULL_ABI,
        functionName: "redeemPositions",
        args: [PUSD, zero32, COND_CTF as `0x${string}`, [1n]],
      }),
    }),
    nearMiss({
      name: "merge-partition-reversed",
      to: CTF_ADAPTER,
      data: encodeFunctionData({
        abi: RAMP_FULL_ABI,
        functionName: "mergePositions",
        args: [PUSD, zero32, COND_CTF as `0x${string}`, [2n, 1n], 4_000_000n],
      }),
    }),
    nearMiss({
      name: "redeem-parent-nonzero",
      to: CTF_ADAPTER,
      data: encodeFunctionData({
        abi: RAMP_FULL_ABI,
        functionName: "redeemPositions",
        args: [PUSD, `0x${"0".repeat(63)}1` as `0x${string}`, COND_CTF as `0x${string}`, [1n, 2n]],
      }),
    }),
    nearMiss({
      name: "router-redeem-outcome-2",
      to: ROUTER,
      data: encodeFunctionData({
        abi: RAMP_FULL_ABI,
        functionName: "redeem",
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the slice is 31 bytes of hex
        args: [COND_V2_31 as `0x${string}`, 2n, 3_000_000n],
      }),
    }),
    nearMiss({
      name: "router-merge-module-3",
      to: ROUTER,
      data: encodeFunctionData({
        abi: RAMP_FULL_ABI,
        functionName: "merge",
        args: [`0x03${"aa".repeat(30)}` as `0x${string}`, 2_000_000n],
      }),
    }),
    nearMiss({
      name: "dirty-address-word",
      to: ONRAMP,
      data: `${wrapData.slice(0, 10)}01${wrapData.slice(12)}`,
    }),
    nearMiss({
      name: "wrap-zero-amount",
      to: ONRAMP,
      data: encodeFunctionData({
        abi: RAMP_FULL_ABI,
        functionName: "wrap",
        args: [USDCE, WALLET, 0n],
      }),
    }),
    nearMiss({
      name: "nonzero-value",
      to: ONRAMP,
      data: wrapData,
      value: "0x1",
    }),
    nearMiss({
      name: "trailing-bytes",
      to: ONRAMP,
      data: `${wrapData}00`,
    }),
  ];

  const file = {
    schema: 1,
    capability: {
      kind: "reference",
      name: "polymarket-client+cast+viem",
      version: "1.0.0",
      evidence:
        "calldata via @polymarket/client 0.20.1 encoders; wrap/unwrap via viem encodeFunctionData asserted byte-equal to `cast calldata`; Batch digests viem hashTypedData cross-checked @metamask/eth-sig-util; signatures by the fixed test key of vectors/chains/polymarket.json; deposit wallet is the owner's beacon CREATE2 derivation; expected intents and prompts written by hand in the generator",
      generator: "scripts/vectors/polymarket-calls.ts",
    },
    privateKey: KEY,
    owner: OWNER,
    wallet: WALLET,
    calldata,
    batches,
    transactions,
    nearMisses,
  };
  writeFileSync(OUT, `${JSON.stringify(file, null, 1)}\n`);
  console.log(
    `wrote ${OUT}: ${batches.length} batches, ${transactions.length} transactions, ${nearMisses.length} near misses`,
  );
};

await main();
