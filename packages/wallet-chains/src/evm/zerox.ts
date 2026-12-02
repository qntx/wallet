import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import * as AbiFunction from "ox/AbiFunction";
import * as AbiParameters from "ox/AbiParameters";

import type {
  ApprovalChange,
  AssetAmount,
  AssetFlow,
  DisplayIntent,
  OffchainOrder,
  SettlerFee,
} from "../index.ts";
import { checksumEvmAddress } from "./address.ts";
import { MAX_UINT256, allowanceChange } from "./approval.ts";
import { EVM_NATIVE_ASSET } from "./assets.ts";
import { orderAmount } from "./order.ts";
import type { EvmTokenTable } from "./tokens.ts";
import { lookupEvmToken } from "./tokens.ts";
import { assertHex } from "./transaction.ts";
import {
  MAX_UINT48,
  domainChainId,
  isTypedDataMessage,
  sameFields,
  typedDataAddress,
  typedDataBytes,
  typedDataUint,
} from "./typed-data.ts";
import type { TypedDataInput } from "./typed-data.ts";

/**
 * The 0x AllowanceHolder (`exec`) is deployed at the same address on every chain the taker Settler
 * supports. `exec` grants the caller a one-time allowance of `amount` of `token` to `operator`,
 * then calls `target` with `data` (forwarding `msg.value`).
 */
export const ALLOWANCE_HOLDER = "0x0000000000001fF3684f28c67538d4D072C22734";

/** Chains whose AllowanceHolder + Settler deployment this decoder recognises. */
export const ZEROX_CHAINS: ReadonlySet<number> = new Set([
  1, 10, 56, 137, 8453, 999, 42161, 43114, 11155111,
]);

const ZEROX_DEPLOYER = "0x00000000000004533Fe15556B1E086BB1A72cEae";
const SHIM_INIT_CODE_HASH = "0x3bf3f97f0be1e2c00023033eefeb4fc062ac552ff36778b17060d90b6764902f";

/** The native-token sentinel 0x uses in `exec`, and the bare zero address (same meaning). */
const NATIVE_SENTINEL = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

const EXEC: AbiFunction.AbiFunction = AbiFunction.from(
  "function exec(address operator, address token, uint256 amount, address payable target, bytes data)",
);
const SETTLER_EXECUTE: AbiFunction.AbiFunction = AbiFunction.from(
  "function execute((address recipient, address buyToken, uint256 minAmountOut) slippage, bytes[] actions, bytes32 zid)",
);

const last20 = (hex: string): string => `0x${hex.slice(-40)}`;

const addressBytes = (address: string): Uint8Array => hexToBytes(address.slice(2));

const bigIntBytes32 = (value: bigint): Uint8Array =>
  hexToBytes(value.toString(16).padStart(64, "0"));

const keccakHex = (parts: ReadonlyArray<Uint8Array>): string => {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const flat = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    flat.set(part, offset);
    offset += part.length;
  }
  return `0x${bytesToHex(keccak_256(flat))}`;
};

const FEATURE_TAKER = 2n;
const FEATURE_METATXN = 3n;

/**
 * Whether `address` is a `feature` 0x Settler on `chainId` — 2 taker, 3 MetaTxn (Deployer.sol's
 * `ownerOf(tokenId)`). Settlers deploy as a CREATE2 shim whose CREATE child is the contract: `salt
 * = (feature << 128) | (chainId << 64) | nonce`, `shim = CREATE2(deployer, salt, initHash)`,
 * `settler = CREATE(shim, 1)`. Settler is redeployed roughly monthly, so nonces 1..256 leave
 * decades of headroom; the loop runs 512 keccaks and is only reached for an AllowanceHolder `exec`
 * or a Permit2 `slippageAndActions` witness. Feature 5 (bridge) is deliberately not matched.
 */
const zeroExSettlerNonce = (
  chainId: number,
  address: string,
  feature: bigint = FEATURE_TAKER,
): number | undefined => {
  const want = address.toLowerCase();
  const deployer = addressBytes(ZEROX_DEPLOYER);
  const initHash = hexToBytes(SHIM_INIT_CODE_HASH.slice(2));
  for (let nonce = 1; nonce <= 256; nonce++) {
    const salt = bigIntBytes32(feature * 2n ** 128n + BigInt(chainId) * 2n ** 64n + BigInt(nonce));
    const shim = addressBytes(
      last20(keccakHex([new Uint8Array([0xff]), deployer, salt, initHash])),
    );
    const settler = last20(keccakHex([new Uint8Array([0xd6, 0x94]), shim, new Uint8Array([0x01])]));
    if (settler === want) {
      return nonce;
    }
  }
  return undefined;
};

export const isZeroExSettler = (
  chainId: number,
  address: string,
  feature: bigint = FEATURE_TAKER,
): boolean => zeroExSettlerNonce(chainId, address, feature) !== undefined;

/**
 * The first taker Settler nonce per chain whose runtime code dispatches the 5-argument
 * POSITIVE_SLIPPAGE selector `0x5f80abae` (0x-settler 2026-10-09+), so its proportional arguments
 * are parts per million (0x-settler switched every proportional argument from bps to ppm on
 * 2026-09-03; every older nonce carries the 4-argument `0x34ee90ca`), probed with `eth_getCode` on
 * 2026-12-01. A taker-Settler swap is recognised only when its nonce is at least the floor — below
 * it the units of the encoded shares are unknown.
 */
export const ZEROX_PPM_SETTLER_NONCE: Readonly<Record<number, number>> = {
  1: 20,
  10: 20,
  56: 22,
  137: 19,
  8453: 21,
  999: 11,
  42161: 19,
  43114: 19,
  11155111: 19,
};

type ExecArgs = {
  readonly operator: string;
  readonly token: string;
  readonly amount: bigint;
  readonly target: string;
  readonly data: string;
};

/**
 * The canonical-decoded `exec` arguments, or `undefined` (selector mismatch or non-canonical).
 * Trailing bytes beyond the canonical encoding are tolerated, not interpreted: AllowanceHolder
 * reads every argument at its fixed offset or length-delimited span and never validates
 * calldatasize (0x-settler `AllowanceHolderBase`), so real transactions carry inert integrator
 * suffixes the execution cannot observe.
 */
const decodeExec = (data: string): ExecArgs | undefined => {
  if (!data.toLowerCase().startsWith("0x2213bc0b")) {
    return undefined;
  }
  try {
    assertHex(data, "data");
    const args: unknown = AbiFunction.decodeData(EXEC, data);
    if (!Array.isArray(args) || args.length !== 5) {
      return undefined;
    }
    const reencoded = AbiFunction.encodeData(EXEC, args);
    if (!data.toLowerCase().startsWith(reencoded.toLowerCase())) {
      return undefined;
    }
    const list: ReadonlyArray<unknown> = args;
    const [operator, token, amount, target, inner] = list;
    if (
      typeof operator !== "string" ||
      typeof token !== "string" ||
      typeof amount !== "bigint" ||
      typeof target !== "string" ||
      typeof inner !== "string"
    ) {
      return undefined;
    }
    return { operator, token, amount, target, data: inner };
  } catch {
    return undefined;
  }
};

type SettlerSlippage = {
  readonly recipient: string;
  readonly buyToken: string;
  readonly minAmountOut: bigint;
};

const isSlippage = (value: unknown): value is SettlerSlippage =>
  typeof value === "object" &&
  value !== null &&
  "recipient" in value &&
  typeof value.recipient === "string" &&
  "buyToken" in value &&
  typeof value.buyToken === "string" &&
  "minAmountOut" in value &&
  typeof value.minAmountOut === "bigint";

/**
 * The canonical-decoded `execute` slippage tuple and action bytes, or `undefined` when the call is
 * not a Settler execute.
 */
const decodeSettlerExecute = (
  data: string,
): { readonly slippage: SettlerSlippage; readonly actions: ReadonlyArray<string> } | undefined => {
  if (!data.toLowerCase().startsWith("0x1fff991f")) {
    return undefined;
  }
  try {
    assertHex(data, "data");
    const args: unknown = AbiFunction.decodeData(SETTLER_EXECUTE, data);
    if (!Array.isArray(args) || args.length !== 3) {
      return undefined;
    }
    const reencoded = AbiFunction.encodeData(SETTLER_EXECUTE, args);
    if (reencoded.toLowerCase() !== data.toLowerCase()) {
      return undefined;
    }
    const list: ReadonlyArray<unknown> = args;
    const [slippage, actions] = list;
    if (
      !isSlippage(slippage) ||
      !Array.isArray(actions) ||
      actions.some((action) => typeof action !== "string")
    ) {
      return undefined;
    }
    return { slippage, actions: actions as ReadonlyArray<string> };
  } catch {
    return undefined;
  }
};

const BASIC_SELECTOR = "0x38c9c147";
const BASIC_PUSH_SELECTOR = "0xa9354553";
const SELECT_SELECTOR = "0x42032aef";
const TRANSFER_SELECTOR = "0xa9059cbb";

const BASIC_PARAMETERS = AbiParameters.from([
  { type: "address" },
  { type: "uint256" },
  { type: "address" },
  { type: "uint256" },
  { type: "bytes" },
]);
const SELECT_PARAMETERS = AbiParameters.from([
  { type: "uint256" },
  { type: "address" },
  { type: "uint256[]" },
  { type: "bytes[][]" },
]);

type BasicAction = {
  readonly sellToken: string;
  readonly ppm: bigint;
  readonly pool: string;
  readonly offset: bigint;
  readonly data: string;
};

/**
 * The canonically decoded arguments of one action's bytes (4-byte selector + ABI-encoded
 * arguments), or `undefined` when the bytes are not the selector's canonical encoding.
 */
const decodeActionArgs = (
  action: string,
  selector: string,
  parameters: AbiParameters.AbiParameters,
): ReadonlyArray<unknown> | undefined => {
  const lower = action.toLowerCase();
  if (!lower.startsWith(selector)) {
    return undefined;
  }
  try {
    assertHex(action, "action");
    const decoded: unknown = AbiParameters.decode(parameters, `0x${lower.slice(10)}`);
    if (!Array.isArray(decoded)) {
      return undefined;
    }
    const reencoded = `${selector}${AbiParameters.encode(parameters, decoded).slice(2)}`;
    if (reencoded.toLowerCase() !== lower) {
      return undefined;
    }
    return decoded.map((v: unknown) => v);
  } catch {
    return undefined;
  }
};

const decodeBasicAction = (action: string): BasicAction | "invalid" | undefined => {
  const lower = action.toLowerCase();
  const selector = lower.startsWith(BASIC_SELECTOR)
    ? BASIC_SELECTOR
    : lower.startsWith(BASIC_PUSH_SELECTOR)
      ? BASIC_PUSH_SELECTOR
      : undefined;
  if (selector === undefined) {
    return undefined;
  }
  const args = decodeActionArgs(action, selector, BASIC_PARAMETERS);
  if (args === undefined || args.length !== 5) {
    return "invalid";
  }
  const [sellToken, ppm, pool, offset, data] = args;
  if (
    typeof sellToken !== "string" ||
    typeof ppm !== "bigint" ||
    typeof pool !== "string" ||
    typeof offset !== "bigint" ||
    typeof data !== "string"
  ) {
    return "invalid";
  }
  return { sellToken, ppm, pool, offset, data };
};

const isTransferPayoutClass = (basic: BasicAction): boolean =>
  basic.sellToken.toLowerCase() === basic.pool.toLowerCase() &&
  basic.data.toLowerCase().startsWith(TRANSFER_SELECTOR);

const isNativePayoutClass = (basic: BasicAction): boolean =>
  basic.sellToken.toLowerCase() === NATIVE_SENTINEL && basic.data === "0x";

/**
 * The exact-shape fee a payout-class BASIC action encodes, or `"invalid"`: an ERC-20 payout is
 * `transfer(recipient, 0)` to the token itself with the amount word written at offset 36 — the data
 * exactly 68 bytes, the address word's top 12 bytes zero; a native payout sends the share to `pool`
 * with empty data at offset 0. The share is 1..1e6 ppm.
 */
const exactFee = (
  basic: BasicAction,
  chainId: number,
  table: EvmTokenTable,
): SettlerFee | "invalid" => {
  if (basic.ppm < 1n || basic.ppm > 1_000_000n) {
    return "invalid";
  }
  const ppm = Number(basic.ppm);
  if (isNativePayoutClass(basic)) {
    if (basic.offset !== 0n) {
      return "invalid";
    }
    return { asset: EVM_NATIVE_ASSET, ppm, recipient: checksumEvmAddress(basic.pool) };
  }
  if (basic.offset !== 36n) {
    return "invalid";
  }
  const data = basic.data.toLowerCase();
  if (data.length !== 2 + 68 * 2 || data.slice(10, 34) !== "0".repeat(24)) {
    return "invalid";
  }
  const recipient = checksumEvmAddress(`0x${data.slice(34, 74)}`);
  const known = lookupEvmToken(table, chainId, basic.sellToken);
  return {
    asset: checksumEvmAddress(basic.sellToken),
    ...(known === undefined ? {} : { symbol: known.symbol }),
    ppm,
    recipient,
  };
};

type ScanResult = { readonly fees: ReadonlyArray<SettlerFee> } | "invalid";

/**
 * Scans one level of Settler actions: every BASIC/BASIC_PUSH/SELECT must decode canonically (the
 * Settler accepts non-strict encodings, so what cannot be read exactly must not be skipped), no
 * SELECT candidate at any depth may hold a payout-class action (which candidate runs is decided on
 * chain by a gas trial), and a top-level payout-class action must be in the exact fee shape.
 */
const scanActions = (
  actions: ReadonlyArray<string>,
  depth: number,
  chainId: number,
  table: EvmTokenTable,
): ScanResult => {
  const fees: SettlerFee[] = [];
  for (const action of actions) {
    const lower = action.toLowerCase();
    if (lower.startsWith(BASIC_SELECTOR) || lower.startsWith(BASIC_PUSH_SELECTOR)) {
      const basic = decodeBasicAction(action);
      if (basic === "invalid" || basic === undefined) {
        return "invalid";
      }
      if (!isTransferPayoutClass(basic) && !isNativePayoutClass(basic)) {
        continue;
      }
      if (depth > 0) {
        return "invalid";
      }
      const fee = exactFee(basic, chainId, table);
      if (fee === "invalid") {
        return "invalid";
      }
      fees.push(fee);
      continue;
    }
    if (lower.startsWith(SELECT_SELECTOR)) {
      const args = decodeActionArgs(action, SELECT_SELECTOR, SELECT_PARAMETERS);
      if (args === undefined || args.length !== 4 || !Array.isArray(args[3])) {
        return "invalid";
      }
      const candidates: ReadonlyArray<unknown> = args[3];
      for (const candidate of candidates) {
        if (!Array.isArray(candidate) || candidate.some((a) => typeof a !== "string")) {
          return "invalid";
        }
        if (
          scanActions(candidate as ReadonlyArray<string>, depth + 1, chainId, table) === "invalid"
        ) {
          return "invalid";
        }
      }
    }
  }
  return { fees };
};

const isNativeToken = (token: string): boolean =>
  token.toLowerCase() === NATIVE_SENTINEL || token.toLowerCase() === ZERO_ADDRESS;

const tokenAmount = (
  token: string,
  amount: bigint,
  chainId: number,
  table: EvmTokenTable,
): AssetAmount => {
  const known = lookupEvmToken(table, chainId, token);
  return {
    asset: checksumEvmAddress(token),
    amount: amount.toString(10),
    ...(known === undefined ? {} : { symbol: known.symbol, decimals: known.decimals }),
  };
};

const nativeMinimum = (amount: bigint): AssetAmount => ({
  asset: EVM_NATIVE_ASSET,
  amount: amount.toString(10),
});

/**
 * The `DisplayIntent` for a call to AllowanceHolder `exec` on a chain this decoder covers: a swap
 * when the operator calls the taker Settler's own `execute` (operator == target, an on-chain
 * Settler, a canonical inner call) and a generic one-time allowance otherwise. `undefined` when the
 * call is not to AllowanceHolder or not `exec`.
 */
export const decodeZeroX = (
  chainId: number,
  call: { readonly to: string | undefined; readonly value: bigint; readonly data: string },
  table: EvmTokenTable,
):
  | (Pick<DisplayIntent, "summary" | "outflows" | "approvals" | "verifiability"> & {
      readonly minimumReceived?: DisplayIntent["minimumReceived"];
      readonly settlerFees?: DisplayIntent["settlerFees"];
    })
  | undefined => {
  if (
    call.to === undefined ||
    call.to.toLowerCase() !== ALLOWANCE_HOLDER.toLowerCase() ||
    !ZEROX_CHAINS.has(chainId)
  ) {
    return undefined;
  }
  const exec = decodeExec(call.data);
  if (exec === undefined) {
    return undefined;
  }
  const { operator, token, amount, target, data: inner } = exec;

  const execute = decodeSettlerExecute(inner);
  const nonce =
    operator.toLowerCase() === target.toLowerCase()
      ? zeroExSettlerNonce(chainId, target)
      : undefined;
  const floor = ZEROX_PPM_SETTLER_NONCE[chainId];
  const scan = execute === undefined ? "invalid" : scanActions(execute.actions, 0, chainId, table);
  const isSettlerSwap =
    execute !== undefined &&
    nonce !== undefined &&
    floor !== undefined &&
    nonce >= floor &&
    scan !== "invalid";

  if (isSettlerSwap) {
    const { slippage } = execute;
    let outflow: AssetFlow | undefined;
    if (isNativeToken(token)) {
      /* A native sell must forward exactly `amount` as `msg.value`. */
      if (amount === call.value && call.value > 0n) {
        outflow = {
          to: target,
          amount: { asset: EVM_NATIVE_ASSET, amount: call.value.toString(10) },
          verified: true,
        };
      }
    } else if (call.value === 0n) {
      outflow = {
        to: target,
        amount: tokenAmount(token, amount, chainId, table),
        verified: lookupEvmToken(table, chainId, token) !== undefined,
      };
    }
    if (outflow !== undefined) {
      const buyNative = isNativeToken(slippage.buyToken);
      return {
        summary: "swap",
        outflows: [outflow],
        approvals: [],
        minimumReceived: [
          {
            to: slippage.recipient,
            amount: buyNative
              ? nativeMinimum(slippage.minAmountOut)
              : tokenAmount(slippage.buyToken, slippage.minAmountOut, chainId, table),
          },
        ],
        ...(scan.fees.length === 0 ? {} : { settlerFees: scan.fees }),
        verifiability: "partial",
      };
    }
  }

  const approvals: ApprovalChange[] = isNativeToken(token)
    ? []
    : [
        allowanceChange(
          checksumEvmAddress(token),
          operator,
          amount,
          "transfer",
          MAX_UINT256,
          chainId,
          table,
          { via: "allowance-holder" },
        ),
      ];
  const outflows: ReadonlyArray<AssetFlow> =
    call.value === 0n
      ? []
      : [
          {
            to: target,
            amount: { asset: EVM_NATIVE_ASSET, amount: call.value.toString(10) },
            verified: true,
          },
        ];
  return {
    summary: "contract-call",
    outflows,
    approvals,
    verifiability: "partial",
  };
};

const METATXN_DOMAIN = ["string name", "uint256 chainId", "address verifyingContract"] as const;
const METATXN_PERMIT = [
  "TokenPermissions permitted",
  "address spender",
  "uint256 nonce",
  "uint256 deadline",
  "SlippageAndActions slippageAndActions",
] as const;
const METATXN_SLIPPAGE = [
  "address recipient",
  "address buyToken",
  "uint256 minAmountOut",
  "bytes[] actions",
] as const;

/**
 * The gasless order a 0x Settler MetaTxn Permit2 witness signs (0xProject/0x-settler@ad7c844
 * `src/SettlerMetaTxn.sol` + `src/core/Permit2Payment.sol`): the meta-transaction's first action
 * must consume this witness's Permit2 transfer, and `_checkSlippageAndTransfer` requires the
 * Settler to hold at least `minAmountOut` of `buyToken` and sends its whole balance to `recipient`
 * — `minAmountOut` is the least the recipient gets (a 0 bound skips the check only together with a
 * zero `buyToken`, and would bind nothing, so the decoder requires a positive bound). `spender`
 * must be the MetaTxn-feature Settler of the request's chain — `permit.ts` is already gated to the
 * Permit2 verifying contract.
 */
export const recognizeZeroXMetaTxn = (
  json: TypedDataInput,
  signer: string,
  chainId: number,
  table: EvmTokenTable,
): OffchainOrder | undefined => {
  const { types, primaryType, domain, message } = json;
  if (
    primaryType !== "PermitWitnessTransferFrom" ||
    Object.keys(types).length !== 4 ||
    !sameFields(types, "EIP712Domain", METATXN_DOMAIN) ||
    !sameFields(types, "TokenPermissions", ["address token", "uint256 amount"]) ||
    !sameFields(types, "SlippageAndActions", METATXN_SLIPPAGE) ||
    !sameFields(types, "PermitWitnessTransferFrom", METATXN_PERMIT) ||
    !ZEROX_CHAINS.has(chainId) ||
    domainChainId(domain) !== chainId
  ) {
    return undefined;
  }
  const { permitted, slippageAndActions } = message;
  const spender = typedDataAddress(message["spender"]);
  const permittedToken = isTypedDataMessage(permitted)
    ? typedDataAddress(permitted["token"])
    : undefined;
  const permittedAmount = isTypedDataMessage(permitted)
    ? typedDataUint(permitted["amount"], MAX_UINT256)
    : undefined;
  const nonce = typedDataUint(message["nonce"], MAX_UINT256);
  const deadline = typedDataUint(message["deadline"], MAX_UINT256);
  const recipient = isTypedDataMessage(slippageAndActions)
    ? typedDataAddress(slippageAndActions["recipient"])
    : undefined;
  const buyToken = isTypedDataMessage(slippageAndActions)
    ? typedDataAddress(slippageAndActions["buyToken"])
    : undefined;
  const minAmountOut = isTypedDataMessage(slippageAndActions)
    ? typedDataUint(slippageAndActions["minAmountOut"], MAX_UINT256)
    : undefined;
  const actions = isTypedDataMessage(slippageAndActions)
    ? slippageAndActions["actions"]
    : undefined;
  if (
    spender === undefined ||
    !isZeroExSettler(chainId, spender, FEATURE_METATXN) ||
    permittedToken === undefined ||
    permittedAmount === undefined ||
    nonce === undefined ||
    deadline === undefined ||
    recipient === undefined ||
    buyToken === undefined ||
    minAmountOut === undefined ||
    minAmountOut === 0n ||
    !Array.isArray(actions) ||
    actions.some((action) => typedDataBytes(action) === undefined)
  ) {
    return undefined;
  }
  return {
    protocol: "0x",
    maker: checksumEvmAddress(signer),
    give: orderAmount(permittedToken, permittedAmount, chainId, table),
    receive: [
      {
        recipient,
        amount: orderAmount(buyToken, minAmountOut, chainId, table, NATIVE_SENTINEL),
      },
    ],
    ...(deadline <= MAX_UINT48 ? { expiry: Number(deadline) } : {}),
    partialFill: false,
  };
};
