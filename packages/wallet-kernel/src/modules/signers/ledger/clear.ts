/** Ledger descriptor binding: hostile bytes bind only to the approved intent. */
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

const MAX_TICKER_BYTES = 50;

export type ParsedTokenDescriptor = {
  readonly ticker: string;
  /** Lowercase 40-hex-character address, without a `0x` prefix. */
  readonly address: string;
  readonly decimals: number;
  readonly chainId: number;
};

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
  readonly joinTokens?: ReadonlyArray<{ readonly join: number; readonly payload: Uint8Array }>;
};

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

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

const offeredTokens = (
  descriptors: LedgerDescriptors,
  table: EvmTokenTable,
  chainId: number,
  named: ReadonlySet<string>,
): ReadonlyArray<Uint8Array> => {
  const byAddress = new Map<string, { readonly payload: Uint8Array; count: number }>();
  for (const payload of descriptors.tokens ?? []) {
    const parsed = parseTokenDescriptor(payload);
    if (
      parsed === undefined ||
      parsed.chainId !== chainId ||
      !named.has(parsed.address) ||
      !tableMatches(table, chainId, parsed)
    ) {
      continue;
    }
    const prior = byAddress.get(parsed.address);
    byAddress.set(parsed.address, { payload, count: (prior?.count ?? 0) + 1 });
  }
  return [...byAddress.values()].flatMap(({ payload, count }) => (count === 1 ? [payload] : []));
};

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

const bigintOf = (value: Uint8Array): bigint =>
  value.reduce((total, byte) => total * 256n + BigInt(byte), 0n);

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
  const seen = new Set<number>();
  let fieldsHash = false;
  let signature = false;
  let version = false;
  let chain = false;
  let contract = false;
  let selectorMatches = false;
  for (const { tag, value } of tlvs) {
    if (seen.has(tag) || tag === 0x0b || tag === 0x0c) {
      return false;
    }
    seen.add(tag);
    if (tag === 0x00) {
      version = oneByte(value, 0x01);
    } else if (tag === 0x01) {
      chain = value.length > 0 && value.length <= 8 && bigintOf(value) === BigInt(chainId);
    } else if (tag === 0x02) {
      contract = value.length === 20 && bytesToHex(value) === to.slice(2).toLowerCase();
    } else if (tag === 0x03) {
      selectorMatches =
        value.length === 4 && value.every((byte, index) => byte === selector[index]);
    } else if (tag === 0x04) {
      fieldsHash = value.length === 32;
    } else if (tag === 0xff) {
      signature = value.length > 0;
    }
  }
  return version && chain && contract && selectorMatches && fieldsHash && signature;
};

const CALLDATA_PARAM_TYPES = new Set([0x00, 0x01, 0x02, 0x04, 0x05, 0x06, 0x08, 0x0a]);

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

const bindCalldata = (
  request: ChainSignRequest & { readonly kind: "evm.transaction" },
  descriptors: LedgerDescriptors,
  table: EvmTokenTable,
  named: ReadonlySet<string>,
  chainId: number,
): LedgerBinding | undefined => {
  const { tx } = request;
  const descriptor = descriptors.calldata;
  if (
    descriptor === undefined ||
    tx.type === "eip7702" ||
    tx.to === undefined ||
    tx.data.length < 10
  ) {
    return undefined;
  }
  if (!transactionInfoBinds(descriptor.info, chainId, tx.to, hexToBytes(tx.data.slice(2, 10)))) {
    return undefined;
  }
  if (!descriptor.fields.every(fieldBinds)) {
    return undefined;
  }
  return { tokens: offeredTokens(descriptors, table, chainId, named), calldata: descriptor };
};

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
  if (
    chainId !== undefined &&
    tx.type !== "eip7702" &&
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
  return chainId === undefined
    ? undefined
    : bindCalldata(request, descriptors, table, named, chainId);
};
