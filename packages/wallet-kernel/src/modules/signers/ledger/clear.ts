/**
 * Ledger clear-signing descriptor binding. Descriptors are hostile public bytes: parse their form,
 * bind only what matches the decoded request and approved intent, drop anything else. A binding
 * exists only for a request the kernel's own decoder decoded; the device re-verifies every vendor
 * signature.
 */
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";

import {
  checksumEvmAddress,
  domainChainId,
  evmTokenTable,
  lookupEvmToken,
  networkChainId,
  parseTypedData,
  typedDataLeaf,
  typedDataSchemaHash,
} from "@qntx/wallet-chains/evm";
import type { EvmTokenTable } from "@qntx/wallet-chains/evm";
import type {
  ChainSignRequest,
  LedgerCalldataDescriptor,
  LedgerDescriptors,
  LedgerTypedDataFilters,
} from "@qntx/wallet/protocol";

import type { PromptIntent } from "../../chains/prompt.ts";
import type { ChainPlan } from "../../chains/run.ts";

/* app-ethereum's MAX_TICKER_LEN is 51 including the trailing NUL (tests/unit/src/
   test_cmd_provide_token_info.c), so the wire ticker is at most 50 bytes. */
const MAX_TICKER_BYTES = 50;

export type ParsedTokenDescriptor = {
  readonly ticker: string;
  /** Lowercase 40-hex-character address, without a `0x` prefix. */
  readonly address: string;
  readonly decimals: number;
  readonly chainId: number;
};

/** Parses the legacy token payload (`E0 0A` data), strict on layout, ticker, decimals and DER. */
export const parseTokenDescriptor = (payload: Uint8Array): ParsedTokenDescriptor | undefined => {
  const [tickerLength] = payload;
  if (tickerLength === undefined || tickerLength < 1 || tickerLength > MAX_TICKER_BYTES) {
    return undefined;
  }
  const fixed = 1 + tickerLength + 20 + 4 + 4;
  if (payload.length <= fixed) {
    return undefined;
  }
  if (!payload.subarray(1, 1 + tickerLength).every((b) => b >= 0x20 && b <= 0x7e)) {
    return undefined;
  }
  const ticker = new TextDecoder().decode(payload.subarray(1, 1 + tickerLength));
  const addressOffset = 1 + tickerLength;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const decimals = view.getUint32(addressOffset + 20);
  if (decimals > 0xff) {
    return undefined;
  }
  try {
    secp256k1.Signature.fromBytes(payload.subarray(fixed), "der");
  } catch {
    return undefined;
  }
  return {
    ticker,
    address: bytesToHex(payload.subarray(addressOffset, addressOffset + 20)),
    decimals,
    chainId: view.getUint32(addressOffset + 24),
  };
};

export type LedgerBinding = {
  readonly tokens: ReadonlyArray<Uint8Array>;
  readonly typedData?: LedgerTypedDataFilters;
  readonly calldata?: LedgerCalldataDescriptor;
  /** Token payload serving each amount join id (0xff = the verifying contract). */
  readonly joinTokens?: ReadonlyArray<{ readonly join: number; readonly payload: Uint8Array }>;
};

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** Lowercase token addresses the approved intent names (invariant 6). */
const namedAssets = (intent: PromptIntent): ReadonlySet<string> => {
  const named = new Set<string>();
  const add = (asset: string): void => {
    if (ADDRESS.test(asset)) {
      named.add(asset.slice(2).toLowerCase());
    }
  };
  for (const outflow of intent.outflows) {
    add(outflow.amount.asset);
  }
  for (const approval of intent.approvals) {
    if ("amount" in approval) {
      add(approval.amount.asset);
    }
  }
  for (const received of intent.minimumReceived ?? []) {
    add(received.amount.asset);
  }
  return named;
};

const tableMatches = (
  table: EvmTokenTable,
  chainId: number,
  parsed: ParsedTokenDescriptor,
): boolean => {
  const listed = lookupEvmToken(table, chainId, checksumEvmAddress(`0x${parsed.address}`));
  return (
    listed === undefined || (listed.decimals === parsed.decimals && listed.symbol === parsed.ticker)
  );
};

/** Exactly one token payload binding chain/address/table/named, else undefined. */
const bindToken = (
  descriptors: LedgerDescriptors,
  table: EvmTokenTable,
  chainId: number,
  target: string,
  named: ReadonlySet<string>,
): Uint8Array | undefined => {
  if (!named.has(target)) {
    return undefined;
  }
  const matches: Uint8Array[] = [];
  for (const payload of descriptors.tokens ?? []) {
    const parsed = parseTokenDescriptor(payload);
    if (
      parsed !== undefined &&
      parsed.chainId === chainId &&
      parsed.address === target &&
      tableMatches(table, chainId, parsed)
    ) {
      matches.push(payload);
    }
  }
  const [match] = matches;
  return matches.length === 1 ? match : undefined;
};

/* Binding checks only — the device re-verifies chain, contract, schema hash, paths and payload
   forms inside every filter signature it checks (eip712_v1_filtering.c). */
const bindTypedData = (
  request: ChainSignRequest & { readonly kind: "evm.typed-data" },
  descriptors: LedgerDescriptors,
  table: EvmTokenTable,
  td: LedgerTypedDataFilters,
  named: ReadonlySet<string>,
): LedgerBinding | undefined => {
  let json;
  let chainId: number;
  try {
    ({ json } = parseTypedData(request.typedData));
    chainId = networkChainId(request.network);
  } catch {
    return undefined;
  }
  const { verifyingContract } = json.domain;
  const [infoNameLength] = td.info;
  if (
    td.chainId !== chainId ||
    domainChainId(json.domain) !== chainId ||
    typeof verifyingContract !== "string" ||
    verifyingContract.toLowerCase() !== td.verifyingContract.toLowerCase() ||
    typedDataSchemaHash(json.types) !== td.schemaHash ||
    td.info[1 + (infoNameLength ?? 0)] !== td.filters.length
  ) {
    return undefined;
  }
  const paths = new Set<string>();
  const joins = new Map<number, string>();
  const amounts: number[] = [];
  for (const filter of td.filters) {
    const resolved = typedDataLeaf(json, filter.path);
    if (paths.has(filter.path) || resolved === undefined) {
      return undefined;
    }
    paths.add(filter.path);
    if (filter.kind === 0xfb || filter.kind === 0xfd) {
      if (typeof resolved.value !== "string" || !ADDRESS.test(resolved.value)) {
        return undefined;
      }
      if (filter.kind === 0xfd) {
        const [join] = filter.data;
        if (join === undefined) {
          return undefined;
        }
        joins.set(join, resolved.value.toLowerCase());
      }
    }
    if (filter.kind === 0xfe) {
      const [valueNameLength] = filter.data;
      const join = filter.data[1 + (valueNameLength ?? 0)];
      if (join === undefined) {
        return undefined;
      }
      amounts.push(join);
    }
  }
  const byAddress = new Map<string, Uint8Array>();
  const joinTokens: Array<{ readonly join: number; readonly payload: Uint8Array }> = [];
  const seenJoins = new Set<number>();
  for (const join of amounts) {
    const address = join === 0xff ? td.verifyingContract.toLowerCase() : joins.get(join);
    if (address === undefined) {
      return undefined;
    }
    let payload = byAddress.get(address);
    if (payload === undefined) {
      payload = bindToken(descriptors, table, chainId, address.slice(2), named);
      if (payload === undefined) {
        return undefined;
      }
      byAddress.set(address, payload);
    }
    if (!seenJoins.has(join)) {
      seenJoins.add(join);
      joinTokens.push({ join, payload });
    }
  }
  return { tokens: [...byAddress.values()], typedData: td, joinTokens };
};

type Tlv = { readonly tag: number; readonly value: Uint8Array };

/** One DER tag/length component (Ledger SDK tlv_library.c). */
const derComponent = (
  bytes: Uint8Array,
  at: number,
): { value: number; next: number } | undefined => {
  const first = bytes[at];
  if (first === undefined) {
    return undefined;
  }
  if (first < 0x80) {
    return { value: first, next: at + 1 };
  }
  const count = first - 0x80;
  if (count < 1 || count > 4 || at + 1 + count > bytes.length || bytes[at + 1] === 0) {
    return undefined;
  }
  let value = 0;
  for (let index = 0; index < count; index += 1) {
    value = value * 256 + (bytes[at + 1 + index] ?? 0);
  }
  return value < 0x80 ? undefined : { value, next: at + 1 + count };
};

/** Strict DER TLV sequence: no truncation and no trailing byte (tlv_library.c). */
const parseTlvs = (bytes: Uint8Array): ReadonlyArray<Tlv> | undefined => {
  const out: Tlv[] = [];
  let at = 0;
  while (at < bytes.length) {
    const tag = derComponent(bytes, at);
    const length = tag === undefined ? undefined : derComponent(bytes, tag.next);
    if (tag === undefined || length === undefined || length.next + length.value > bytes.length) {
      return undefined;
    }
    out.push({ tag: tag.value, value: bytes.subarray(length.next, length.next + length.value) });
    at = length.next + length.value;
  }
  return at === bytes.length ? out : undefined;
};

const oneByte = (value: Uint8Array | undefined, byte: number): boolean =>
  value?.length === 1 && value[0] === byte;

const bigintOf = (value: Uint8Array): bigint => BigInt(`0x${bytesToHex(value)}`);

/** TRANSACTION_INFO claims the kernel checks before offering it (doc/tlv_structs.md). */
const transactionInfoBinds = (
  info: Uint8Array,
  chainId: number,
  to: string,
  selector: Uint8Array,
): boolean => {
  const tlvs = parseTlvs(info);
  if (tlvs === undefined) {
    return false;
  }
  const values = new Map<number, Uint8Array>();
  for (const { tag, value } of tlvs) {
    if (values.has(tag) || tag === 0x0b || tag === 0x0c) {
      return false;
    }
    values.set(tag, value);
  }
  const chain = values.get(0x01);
  const contract = values.get(0x02);
  const selectorValue = values.get(0x03);
  return (
    oneByte(values.get(0x00), 0x01) &&
    chain !== undefined &&
    chain.length > 0 &&
    chain.length <= 8 &&
    bigintOf(chain) === BigInt(chainId) &&
    contract !== undefined &&
    bytesToHex(contract) === to.slice(2).toLowerCase() &&
    selectorValue?.length === 4 &&
    selectorValue.every((byte, index) => byte === selector[index]) &&
    values.get(0x04)?.length === 32 &&
    (values.get(0xff)?.length ?? 0) > 0
  );
};

const CALLDATA_PARAM_TYPES = new Set([0x00, 0x01, 0x02, 0x04, 0x05, 0x06, 0x08, 0x0a]);

/**
 * FIELD version and parameter type admit only formats the kernel can provision
 * (doc/tlv_structs.md).
 */
const fieldBinds = (field: Uint8Array): boolean => {
  const tlvs = parseTlvs(field);
  if (tlvs === undefined) {
    return false;
  }
  let versions = 0;
  let params = 0;
  for (const { tag, value } of tlvs) {
    if (tag === 0x00) {
      versions += 1;
      if (!oneByte(value, 0x01)) {
        return false;
      }
    }
    if (tag === 0x02) {
      params += 1;
      const [param] = value;
      if (value.length !== 1 || param === undefined || !CALLDATA_PARAM_TYPES.has(param)) {
        return false;
      }
    }
  }
  return versions === 1 && params === 1;
};

/** Binds a generic calldata descriptor to the exact chain, contract and selector. */
const bindCalldata = (
  request: ChainSignRequest & { readonly kind: "evm.transaction" },
  descriptors: LedgerDescriptors,
  table: EvmTokenTable,
  named: ReadonlySet<string>,
  chainId: number,
): LedgerBinding | undefined => {
  const { tx } = request;
  const descriptor = descriptors.calldata;
  if (descriptor === undefined || tx.to === undefined || tx.data.length < 10) {
    return undefined;
  }
  if (!transactionInfoBinds(descriptor.info, chainId, tx.to, hexToBytes(tx.data.slice(2, 10)))) {
    return undefined;
  }
  if (!descriptor.fields.every(fieldBinds)) {
    return undefined;
  }
  return {
    tokens: [...named].flatMap(
      (address) => bindToken(descriptors, table, chainId, address, named) ?? [],
    ),
    calldata: descriptor,
  };
};

/** Bind only the descriptor set that exactly matches the approved decode; ambiguity binds nothing. */
export const bindLedger = (
  request: ChainSignRequest,
  plan: ChainPlan,
  descriptors: LedgerDescriptors | undefined,
  intent: PromptIntent,
  table: EvmTokenTable = evmTokenTable,
): LedgerBinding | undefined => {
  if (
    descriptors === undefined ||
    intent.blind !== undefined ||
    intent.verifiability === "opaque"
  ) {
    return undefined;
  }
  const named = namedAssets(intent);
  if (request.kind === "evm.typed-data" && plan.kind === "evm.typed-data") {
    const bound = (descriptors.typedData ?? [])
      .map((candidate) => bindTypedData(request, descriptors, table, candidate, named))
      .filter((binding) => binding !== undefined);
    return bound.length === 1 ? bound[0] : undefined;
  }
  if (request.kind !== "evm.transaction" || plan.kind !== "evm.transaction") {
    return undefined;
  }
  const { tx } = request;
  let chainId: number | undefined;
  try {
    chainId = networkChainId(request.network);
  } catch {
    chainId = undefined;
  }
  if (chainId === undefined) {
    return undefined;
  }
  if (
    tx.to !== undefined &&
    tx.value === "0x0" &&
    tx.data.length === 138 &&
    (tx.data.slice(2, 10) === "a9059cbb" || tx.data.slice(2, 10) === "095ea7b3")
  ) {
    const match = bindToken(descriptors, table, chainId, tx.to.slice(2).toLowerCase(), named);
    if (match !== undefined) {
      return { tokens: [match] };
    }
  }
  return bindCalldata(request, descriptors, table, named, chainId);
};
