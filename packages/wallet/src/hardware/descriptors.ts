/**
 * Ledger clear-signing descriptor sources. A source is host code: it may fetch Ledger's CAL or read
 * an offline bundle, but it only supplies public vendor-signed payloads — the kernel decides
 * whether one binds to the request, and the device verifies its signature.
 */
import type { ChainSignRequest } from "../protocol/chains.ts";
import type { LedgerDescriptors, LedgerTypedDataFilters } from "../protocol/hardware.ts";

export const LEDGER_CAL_URL = "https://global.api.prd.ledger.com/cal/v1";

export type LedgerDescriptorSource = (
  request: ChainSignRequest,
) => Promise<LedgerDescriptors | undefined>;

export type LedgerDescriptorBundle = {
  readonly tokens?: ReadonlyArray<{
    readonly chainId: number;
    readonly address: string;
    /** Hex of the legacy `E0 0A 00 00` payload, without a `0x` prefix. */
    readonly descriptor: string;
  }>;
  /** CAL `/dapps` answer entries by decimal chain id. */
  readonly dapps?: Readonly<Record<string, ReadonlyArray<unknown>>>;
  /** CAL `/certificates` answer entries by DMK target device id. */
  readonly certificates?: Readonly<Record<string, ReadonlyArray<unknown>>>;
};

type Mode = "prod" | "test";
type DappsOutput = "descriptors_eip712" | "descriptors_calldata";

type DescriptorLookup = {
  readonly tokens: (chainId: number, address: string) => Promise<ReadonlyArray<Uint8Array>>;
  readonly dapps: (chainId: number, address: string, output: DappsOutput) => Promise<unknown>;
  readonly certificate: () => Promise<Uint8Array | undefined>;
};

type TokenNeed = { readonly chainId: number; readonly address: string };

const TRANSFER_OR_APPROVE = /^0x(?:a9059cbb|095ea7b3)/i;
const HEX = /^(?:[0-9a-fA-F]{2})*$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

const unhex = (value: string): Uint8Array | undefined => {
  if (!HEX.test(value)) {
    return undefined;
  }
  const out = new Uint8Array(value.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(value.slice(2 * i, 2 * i + 2), 16);
  }
  return out;
};

const hexBytes = (value: unknown): Uint8Array | undefined =>
  typeof value === "string" ? unhex(value) : undefined;

const evmChainId = (network: string): number | undefined => {
  const [family, reference] = network.split(":", 2);
  if (family !== "eip155" || reference === undefined || !/^[0-9]+$/.test(reference)) {
    return undefined;
  }
  const chainId = Number(reference);
  return Number.isSafeInteger(chainId) && chainId >= 0 && chainId <= 0xffffffff
    ? chainId
    : undefined;
};

/** The one token descriptor an EVM transfer/approve can use, when the request names one. */
const tokenNeed = (request: ChainSignRequest): TokenNeed | undefined => {
  if (request.kind !== "evm.transaction" || request.tx.to === undefined) {
    return undefined;
  }
  if (!TRANSFER_OR_APPROVE.test(request.tx.data) || request.tx.data.length !== 138) {
    return undefined;
  }
  const chainId = evmChainId(request.network);
  return chainId === undefined ? undefined : { chainId, address: request.tx.to.toLowerCase() };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  !(value instanceof Uint8Array);

type CalToken = { readonly data: string; readonly signatures: Record<string, unknown> };

/** Strict shape admission of CAL's token answer; malformed metadata is a source failure. */
const calTokens = (body: unknown): ReadonlyArray<CalToken> => {
  if (!Array.isArray(body) || body.length > 16) {
    throw new Error("CAL token answer is not a bounded array");
  }
  return body.map((entry): CalToken => {
    if (!isRecord(entry) || !isRecord(entry["descriptor"])) {
      throw new Error("CAL token entry has an unexpected shape");
    }
    const { data, descriptorType, signatures } = entry["descriptor"];
    if (
      typeof data !== "string" ||
      !HEX.test(data) ||
      (descriptorType !== undefined && descriptorType !== "token") ||
      !isRecord(signatures)
    ) {
      throw new Error("CAL token descriptor fields are malformed");
    }
    return { data, signatures };
  });
};

/** Builds the legacy payload exactly as DMK's HttpTokenDataSource does. */
const tokenPayload = ({ data, signatures }: CalToken, mode: Mode): Uint8Array | undefined => {
  const signatureHex = signatures[mode];
  const descriptor = unhex(data);
  const signature = typeof signatureHex === "string" ? unhex(signatureHex) : undefined;
  if (descriptor === undefined || signature === undefined || descriptor.length < 29) {
    return undefined;
  }
  const tickerLength = descriptor.length - 28;
  if (tickerLength < 1 || tickerLength > 50) {
    return undefined;
  }
  const payload = new Uint8Array(1 + descriptor.length + signature.length);
  payload[0] = tickerLength;
  payload.set(descriptor, 1);
  payload.set(signature, 1 + descriptor.length);
  return payload;
};

const appendSignature = (data: Uint8Array, signature: Uint8Array, tag: string): Uint8Array => {
  if (signature.length === 0 || signature.length > 255) {
    throw new Error("descriptor signature length is out of range");
  }
  const tagBytes = unhex(tag);
  if (tagBytes === undefined) {
    throw new Error("descriptor signature tag is malformed");
  }
  const out = new Uint8Array(data.length + tagBytes.length + 1 + signature.length);
  out.set(data);
  out.set(tagBytes, data.length);
  out[data.length + tagBytes.length] = signature.length;
  out.set(signature, data.length + tagBytes.length + 1);
  return out;
};

const signedPayload = (value: unknown, mode: Mode, tag: string): Uint8Array | undefined => {
  if (!isRecord(value) || !isRecord(value["signatures"])) {
    return undefined;
  }
  const data = hexBytes(value["data"]);
  const signatureHex = value["signatures"][mode];
  const signature = typeof signatureHex === "string" ? unhex(signatureHex) : undefined;
  return data === undefined || signature === undefined
    ? undefined
    : appendSignature(data, signature, tag);
};

const utf8 = (value: string): Uint8Array => new TextEncoder().encode(value);

const withName = (name: string, tail: ReadonlyArray<Uint8Array>): Uint8Array | undefined => {
  const encoded = utf8(name);
  if (encoded.length > 255) {
    return undefined;
  }
  const length = tail.reduce((total, part) => total + part.length, 1 + encoded.length);
  const out = new Uint8Array(length);
  out[0] = encoded.length;
  out.set(encoded, 1);
  let offset = 1 + encoded.length;
  for (const part of tail) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

const signedTail = (signature: Uint8Array): Uint8Array => {
  const out = new Uint8Array(1 + signature.length);
  out[0] = signature.length;
  out.set(signature, 1);
  return out;
};

const instructionSignature = (
  instruction: Record<string, unknown>,
  mode: Mode,
): Uint8Array | undefined => {
  if (!isRecord(instruction["signatures"])) {
    return undefined;
  }
  const signature = instruction["signatures"][mode];
  return typeof signature === "string" ? unhex(signature) : undefined;
};

/** DMK HttpTypedDataDataSource.formatTrustedNameTypesAndSources. */
const trustedNameTypesAndSources = (
  instruction: Record<string, unknown>,
): Uint8Array | undefined => {
  const types = instruction["name_types"];
  const sources = instruction["name_sources"];
  const descriptor = hexBytes(instruction["descriptor"]);
  if (
    !Array.isArray(types) ||
    !Array.isArray(sources) ||
    !types.every((x) => typeof x === "string") ||
    !sources.every((x) => typeof x === "string") ||
    descriptor === undefined ||
    types.length > 255 ||
    sources.length > 255
  ) {
    return undefined;
  }
  const typesHexLength = types.length + sources.length;
  const start = descriptor.length - typesHexLength;
  const sourceStart = descriptor.length - sources.length;
  if (start < 0 || sourceStart < start) {
    return undefined;
  }
  const out = new Uint8Array(2 + types.length + sources.length);
  out[0] = types.length;
  out.set(descriptor.subarray(start, sourceStart), 1);
  out[1 + types.length] = sources.length;
  out.set(descriptor.subarray(sourceStart), 2 + types.length);
  return out;
};

type TypedCandidate = {
  readonly info: Uint8Array;
  readonly filters: LedgerTypedDataFilters["filters"];
  readonly tokenPaths: ReadonlyArray<{ readonly path: string; readonly join: number }>;
};

/**
 * Converts one CAL schema entry to the kernel's wire filter candidate; one bad instruction drops
 * it.
 */
const typedCandidate = (entry: unknown, mode: Mode): TypedCandidate | undefined => {
  if (!isRecord(entry) || !Array.isArray(entry["instructions"])) {
    return undefined;
  }
  let messageInfo: Uint8Array | undefined;
  const filters: Array<LedgerTypedDataFilters["filters"][number]> = [];
  const tokenPaths: Array<{ readonly path: string; readonly join: number }> = [];
  for (const value of entry["instructions"]) {
    if (!isRecord(value) || typeof value["display_name"] !== "string") {
      return undefined;
    }
    const signature = instructionSignature(value, mode);
    if (signature === undefined || signature.length > 255) {
      return undefined;
    }
    if (value["type"] === "message" && typeof value["field_mappers_count"] === "number") {
      const tail = [Uint8Array.of(value["field_mappers_count"]), signedTail(signature)];
      const info = withName(value["display_name"], tail);
      if (info === undefined || messageInfo !== undefined) {
        return undefined;
      }
      messageInfo = info;
      continue;
    }
    if (typeof value["field_path"] !== "string") {
      return undefined;
    }
    const path = value["field_path"];
    const { format } = value;
    if (format === "raw" || format === undefined) {
      const data = withName(value["display_name"], [signedTail(signature)]);
      if (data === undefined) {
        return undefined;
      }
      filters.push({ path, kind: 0xff, data });
    } else if (format === "datetime") {
      const data = withName(value["display_name"], [signedTail(signature)]);
      if (data === undefined) {
        return undefined;
      }
      filters.push({ path, kind: 0xfc, data });
    } else if (format === "token" && typeof value["coin_ref"] === "number") {
      const join = value["coin_ref"];
      if (!Number.isInteger(join) || join < 0 || join > 255) {
        return undefined;
      }
      filters.push({
        path,
        kind: 0xfd,
        data: concatBytes(Uint8Array.of(join), signedTail(signature)),
      });
      tokenPaths.push({ path, join });
    } else if (format === "amount" && typeof value["coin_ref"] === "number") {
      const join = value["coin_ref"];
      if (!Number.isInteger(join) || join < 0 || join > 255) {
        return undefined;
      }
      const data = withName(value["display_name"], [Uint8Array.of(join), signedTail(signature)]);
      if (data === undefined) {
        return undefined;
      }
      filters.push({ path, kind: 0xfe, data });
      if (join === 0xff) {
        tokenPaths.push({ path, join });
      }
    } else if (format === "trusted-name") {
      const typesAndSources = trustedNameTypesAndSources(value);
      if (typesAndSources === undefined) {
        return undefined;
      }
      const data = withName(value["display_name"], [typesAndSources, signedTail(signature)]);
      if (data === undefined) {
        return undefined;
      }
      filters.push({ path, kind: 0xfb, data });
    } else {
      return undefined;
    }
  }
  if (messageInfo === undefined) {
    return undefined;
  }
  return { info: messageInfo, filters, tokenPaths };
};

const concatBytes = (...parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

const valueAtPath = (value: unknown, path: string): unknown => {
  let current = value;
  for (const part of path.split(".")) {
    if (!isRecord(current)) {
      return undefined;
    }
    current = current[part];
  }
  return current;
};

const parseTypedRequest = (
  request: Extract<ChainSignRequest, { kind: "evm.typed-data" }>,
):
  | { readonly chainId: number; readonly contract: string; readonly message: unknown }
  | undefined => {
  const chainId = evmChainId(request.network);
  try {
    const json: unknown = JSON.parse(request.typedData);
    if (!isRecord(json) || !isRecord(json["domain"])) {
      return undefined;
    }
    const contract = json["domain"]["verifyingContract"];
    return chainId === undefined || typeof contract !== "string" || !ADDRESS.test(contract)
      ? undefined
      : { chainId, contract: contract.toLowerCase(), message: json["message"] };
  } catch {
    return undefined;
  }
};

const dappsEntries = (body: unknown): ReadonlyArray<Record<string, unknown>> => {
  if (!Array.isArray(body)) {
    throw new TypeError("CAL dapps answer is not an array");
  }
  if (!body.every(isRecord)) {
    throw new Error("CAL dapps entry has an unexpected shape");
  }
  return body;
};

const resolveTypedData = async (
  request: Extract<ChainSignRequest, { kind: "evm.typed-data" }>,
  lookup: DescriptorLookup,
  tokenLookup: (chainId: number, address: string) => Promise<ReadonlyArray<Uint8Array>>,
  mode: Mode,
): Promise<LedgerDescriptors | undefined> => {
  const parsed = parseTypedRequest(request);
  if (parsed === undefined) {
    return undefined;
  }
  const body = await lookup.dapps(parsed.chainId, parsed.contract, "descriptors_eip712");
  if (body === undefined) {
    return undefined;
  }
  const candidates: LedgerTypedDataFilters[] = [];
  const tokenAddresses = new Set<string>();
  for (const answer of dappsEntries(body)) {
    if (!isRecord(answer["descriptors_eip712"])) {
      continue;
    }
    const byContract = answer["descriptors_eip712"][parsed.contract];
    if (!isRecord(byContract)) {
      continue;
    }
    for (const [schemaHash, schemaEntry] of Object.entries(byContract)) {
      if (!/^[0-9a-f]{56}$/.test(schemaHash)) {
        continue;
      }
      const converted = typedCandidate(schemaEntry, mode);
      if (converted === undefined) {
        continue;
      }
      candidates.push({
        chainId: parsed.chainId,
        verifyingContract: parsed.contract,
        schemaHash,
        info: converted.info,
        filters: converted.filters,
      });
      for (const { path, join } of converted.tokenPaths) {
        if (join === 0xff) {
          tokenAddresses.add(parsed.contract);
        } else {
          const value = valueAtPath(parsed.message, path);
          if (typeof value === "string" && ADDRESS.test(value)) {
            tokenAddresses.add(value.toLowerCase());
          }
        }
      }
    }
  }
  if (candidates.length === 0) {
    return undefined;
  }
  const tokenGroups = await Promise.all(
    [...tokenAddresses].map(async (address) => tokenLookup(parsed.chainId, address)),
  );
  const tokens = tokenGroups.flat();
  return {
    typedData: candidates.slice(0, 8),
    ...(tokens.length === 0 ? {} : { tokens }),
  };
};

const uint32 = (word: Uint8Array): number | undefined => {
  if (word.length !== 32 || word.subarray(0, 28).some((byte) => byte !== 0)) {
    return undefined;
  }
  return new DataView(word.buffer, word.byteOffset + 28, 4).getUint32(0);
};

type PathState = { readonly position: number; readonly base: number };

const wordAt = (data: Uint8Array, position: number): Uint8Array | undefined =>
  position >= 0 && position + 32 <= data.length
    ? data.subarray(position, position + 32)
    : undefined;

/** Evaluates the static/address subset of ERC-7730 binary paths on calldata after the selector. */
const evaluateBinaryPath = (data: Uint8Array, path: unknown): ReadonlyArray<string> | undefined => {
  if (!isRecord(path) || path["type"] !== "DATA" || !Array.isArray(path["elements"])) {
    return undefined;
  }
  let states: PathState[] = [{ position: 0, base: 0 }];
  const leaves: string[] = [];
  for (const element of path["elements"]) {
    if (!isRecord(element)) {
      return undefined;
    }
    if (element["type"] === "TUPLE" && typeof element["offset"] === "number") {
      states = states.map((state) => ({
        ...state,
        position: state.position + Number(element["offset"]) * 32,
      }));
    } else if (element["type"] === "REF") {
      const next: PathState[] = [];
      for (const state of states) {
        const offset = uint32(wordAt(data, state.position) ?? new Uint8Array(0));
        if (offset === undefined) {
          return undefined;
        }
        next.push({ position: state.base + offset, base: state.base });
      }
      states = next;
    } else if (
      element["type"] === "ARRAY" &&
      typeof element["weight"] === "number" &&
      element["weight"] > 0
    ) {
      const next: PathState[] = [];
      for (const state of states) {
        const length = uint32(wordAt(data, state.position) ?? new Uint8Array(0));
        if (length === undefined || length > 64) {
          return undefined;
        }
        const start = typeof element["start"] === "number" ? element["start"] : 0;
        const end = typeof element["end"] === "number" ? element["end"] : length - 1;
        for (let index = start; index <= end && index < length; index += 1) {
          next.push({
            position: state.position + 32 + index * element["weight"] * 32,
            base: state.position + 32,
          });
        }
      }
      states = next;
    } else if (element["type"] === "LEAF" && element["leaf_type"] === "STATIC_LEAF") {
      for (const state of states) {
        const word = wordAt(data, state.position);
        if (word === undefined) {
          return undefined;
        }
        leaves.push(`0x${hex(word.subarray(12))}`);
      }
    } else {
      return undefined;
    }
  }
  return leaves;
};

const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const tokenReference = (
  value: unknown,
  tx: Extract<ChainSignRequest, { kind: "evm.transaction" }>["tx"],
): ReadonlyArray<string> | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  if (
    value["type"] === "constant" &&
    typeof value["value"] === "string" &&
    ADDRESS.test(value["value"])
  ) {
    return [value["value"].toLowerCase()];
  }
  if (value["type"] !== "path" || !isRecord(value["binary_path"])) {
    return undefined;
  }
  const path = value["binary_path"];
  if (path["type"] === "CONTAINER") {
    return path["value"] === "TO" && tx.to !== undefined ? [tx.to.toLowerCase()] : undefined;
  }
  const data = unhex(tx.data.slice(10));
  return data === undefined ? undefined : evaluateBinaryPath(data, path);
};

const tokenReferences = (
  fields: ReadonlyArray<Record<string, unknown>>,
  tx: Extract<ChainSignRequest, { kind: "evm.transaction" }>["tx"],
): ReadonlyArray<string> | undefined => {
  const addresses = new Set<string>();
  for (const field of fields) {
    if (!isRecord(field["param"])) {
      return undefined;
    }
    const { param } = field;
    const reference =
      param["type"] === "TOKEN_AMOUNT" && param["token"] !== undefined
        ? param["token"]
        : param["type"] === "TOKEN"
          ? param["value"]
          : undefined;
    if (reference === undefined) {
      continue;
    }
    const found = tokenReference(reference, tx);
    if (found === undefined) {
      return undefined;
    }
    for (const address of found) {
      if (ADDRESS.test(address)) {
        addresses.add(address.toLowerCase());
      }
    }
  }
  return [...addresses];
};

const isCalldataDescriptor = (
  value: unknown,
  mode: Mode,
): value is {
  readonly transaction_info: { readonly descriptor: Record<string, unknown> };
  readonly fields: ReadonlyArray<Record<string, unknown>>;
} =>
  isRecord(value) &&
  value["type"] === "calldata" &&
  value["version"] === "v1" &&
  isRecord(value["transaction_info"]) &&
  isRecord(value["transaction_info"]["descriptor"]) &&
  isRecord(value["transaction_info"]["descriptor"]["signatures"]) &&
  typeof value["transaction_info"]["descriptor"]["signatures"][mode] === "string" &&
  Array.isArray(value["fields"]) &&
  value["fields"].every(
    (field) =>
      isRecord(field) && typeof field["descriptor"] === "string" && isRecord(field["param"]),
  );

const resolveCalldata = async (
  request: Extract<ChainSignRequest, { kind: "evm.transaction" }>,
  lookup: DescriptorLookup,
  tokenLookup: (chainId: number, address: string) => Promise<ReadonlyArray<Uint8Array>>,
  mode: Mode,
): Promise<LedgerDescriptors | undefined> => {
  const chainId = evmChainId(request.network);
  const { tx } = request;
  if (
    chainId === undefined ||
    tx.to === undefined ||
    tx.data.length < 10 ||
    (tx.data.length === 138 && TRANSFER_OR_APPROVE.test(tx.data))
  ) {
    return undefined;
  }
  const contract = tx.to.toLowerCase();
  const body = await lookup.dapps(chainId, contract, "descriptors_calldata");
  if (body === undefined) {
    return undefined;
  }
  const selector = `0x${tx.data.slice(2, 10).toLowerCase()}`;
  let descriptor;
  for (const answer of dappsEntries(body)) {
    if (!isRecord(answer["descriptors_calldata"])) {
      continue;
    }
    const byContract = answer["descriptors_calldata"][contract];
    if (!isRecord(byContract)) {
      continue;
    }
    const candidate = byContract[selector];
    if (isCalldataDescriptor(candidate, mode)) {
      descriptor = candidate;
      break;
    }
  }
  if (descriptor === undefined) {
    return undefined;
  }
  const [certificate, infoPayload] = [
    await lookup.certificate(),
    signedPayload(descriptor.transaction_info.descriptor, mode, "81ff"),
  ];
  if (certificate === undefined || infoPayload === undefined) {
    return undefined;
  }
  const fields: Uint8Array[] = [];
  for (const field of descriptor.fields) {
    const bytes = hexBytes(field["descriptor"]);
    if (bytes === undefined) {
      return undefined;
    }
    fields.push(bytes);
  }
  const references = tokenReferences(descriptor.fields, tx);
  const tokenGroups =
    references === undefined
      ? []
      : await Promise.all(references.map(async (address) => tokenLookup(chainId, address)));
  const tokens = tokenGroups.flat();
  return {
    calldata: { certificate, info: infoPayload, fields },
    ...(tokens.length === 0 ? {} : { tokens }),
  };
};

/** The one resolution algorithm shared by CAL and offline bundles. */
const resolveDescriptors = async (
  request: ChainSignRequest,
  lookup: DescriptorLookup,
  mode: Mode,
): Promise<LedgerDescriptors | undefined> => {
  let tokenCalls = 0;
  const tokenLookup = async (
    chainId: number,
    address: string,
  ): Promise<ReadonlyArray<Uint8Array>> => {
    if (tokenCalls >= 4) {
      return [];
    }
    tokenCalls += 1;
    return lookup.tokens(chainId, address.toLowerCase());
  };
  const transfer = tokenNeed(request);
  if (transfer !== undefined) {
    const tokens = await tokenLookup(transfer.chainId, transfer.address);
    return tokens.length === 0 ? undefined : { tokens };
  }
  try {
    if (request.kind === "evm.typed-data") {
      return await resolveTypedData(request, lookup, tokenLookup, mode);
    }
    if (request.kind === "evm.transaction") {
      return await resolveCalldata(request, lookup, tokenLookup, mode);
    }
  } catch {
    return undefined;
  }
  return undefined;
};

type StreamChunk = { readonly done: boolean; readonly value?: Uint8Array };

const isStreamChunk = (value: unknown): value is StreamChunk =>
  typeof value === "object" &&
  value !== null &&
  "done" in value &&
  typeof value.done === "boolean" &&
  (!("value" in value) || value.value === undefined || value.value instanceof Uint8Array);

const readBounded = async (response: Response, maxBytes: number): Promise<Uint8Array> => {
  const declared = response.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    throw new Error("CAL response exceeds the byte bound");
  }
  const reader = response.body?.getReader();
  if (reader === undefined) {
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (buffer.length > maxBytes) {
      throw new Error("CAL response exceeds the byte bound");
    }
    return buffer;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- a response stream is sequential
    const chunk: unknown = await reader.read();
    if (!isStreamChunk(chunk)) {
      throw new Error("CAL response stream is malformed");
    }
    if (chunk.done) {
      break;
    }
    if (chunk.value === undefined) {
      throw new Error("CAL response stream chunk carries no bytes");
    }
    total += chunk.value.length;
    if (total > maxBytes) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- cancellation is part of the sequential read
      await reader.cancel();
      throw new Error("CAL response exceeds the byte bound");
    }
    chunks.push(chunk.value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
};

/** Ledger's CAL source. `/dapps` requires an origin token; `/certificates` requires a target device. */
export function calDescriptorSource(options: {
  readonly fetch: typeof globalThis.fetch;
  readonly url?: string;
  /** Sent as X-Ledger-Client-Origin; CAL `/dapps` requires one. */
  readonly originToken?: string;
  /** DMK model id (`nanoS`, `nanoSP`, `nanoX`, `stax`, `flex`, `apexp`). */
  readonly targetDevice?: string;
  readonly mode?: Mode;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}): LedgerDescriptorSource {
  const base = options.url ?? LEDGER_CAL_URL;
  const timeoutMs = options.timeoutMs ?? 5000;
  const maxBytes = options.maxBytes ?? 65_536;
  const mode = options.mode ?? "prod";
  return async (request) => {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const headers: Record<string, string> = {};
    if (options.originToken !== undefined) {
      headers["X-Ledger-Client-Origin"] = options.originToken;
    }
    const getJson = async (url: URL): Promise<unknown> => {
      const response = await options.fetch(url, { headers, signal: controller.signal });
      if (!response.ok) {
        throw new Error(`CAL answered HTTP ${String(response.status)}`);
      }
      const bytes = await readBounded(response, maxBytes);
      return JSON.parse(new TextDecoder().decode(bytes));
    };
    try {
      const lookup: DescriptorLookup = {
        tokens: async (chainId, address) => {
          const url = new URL(`${base}/tokens`);
          url.searchParams.set("contract_address", address);
          url.searchParams.set("chain_id", String(chainId));
          url.searchParams.set("output", "descriptor");
          url.searchParams.set("ref", "branch:main");
          const entries = calTokens(await getJson(url));
          if (
            entries.length > 0 &&
            entries.every((entry) => tokenPayload(entry, mode) === undefined)
          ) {
            throw new Error("CAL token payload is malformed");
          }
          const first = entries
            .map((entry) => tokenPayload(entry, mode))
            .find((payload) => payload !== undefined);
          return first === undefined ? [] : [first];
        },
        dapps: async (chainId, address, output) => {
          if (options.originToken === undefined) {
            return undefined;
          }
          const url = new URL(`${base}/dapps`);
          url.searchParams.set("contracts", address);
          url.searchParams.set("chain_id", String(chainId));
          url.searchParams.set("output", output);
          if (output === "descriptors_eip712") {
            url.searchParams.set("descriptors_eip712_version", "v2");
            url.searchParams.set("descriptors_eip712", "<set>");
          } else {
            url.searchParams.set("contract_address", address);
          }
          url.searchParams.set("ref", "branch:main");
          return getJson(url);
        },
        certificate: async () => {
          if (options.targetDevice === undefined) {
            return undefined;
          }
          const url = new URL(`${base}/certificates`);
          url.searchParams.set("output", "descriptor");
          url.searchParams.set("target_device", options.targetDevice);
          url.searchParams.set("latest", "true");
          url.searchParams.set("public_key_id", "cal_calldata_key");
          url.searchParams.set("public_key_usage", "calldata");
          const body = await getJson(url);
          if (!Array.isArray(body)) {
            throw new TypeError("CAL certificate answer is not an array");
          }
          for (const entry of body) {
            if (!isRecord(entry)) {
              throw new Error("CAL certificate entry has an unexpected shape");
            }
            const payload = signedPayload(entry["descriptor"], mode, "15");
            if (payload !== undefined) {
              return payload;
            }
          }
          return undefined;
        },
      };
      return await resolveDescriptors(request, lookup, mode);
    } catch (error) {
      if (timedOut) {
        throw new Error("CAL descriptor fetch timed out", { cause: error });
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };
}

const validateBundle = (bundle: LedgerDescriptorBundle, mode: Mode): void => {
  for (const entry of bundle.tokens ?? []) {
    if (unhex(entry.descriptor) === undefined) {
      throw new Error("bundle token descriptor is not hex");
    }
  }
  for (const entries of Object.values(bundle.dapps ?? {})) {
    if (!Array.isArray(entries) || !entries.every(isRecord)) {
      throw new Error("bundle dapps entries are malformed");
    }
  }
  for (const entries of Object.values(bundle.certificates ?? {})) {
    if (!Array.isArray(entries)) {
      throw new TypeError("bundle certificate entries are malformed");
    }
    for (const entry of entries) {
      if (!isRecord(entry) || signedPayload(entry["descriptor"], mode, "15") === undefined) {
        throw new Error("bundle certificate entry is malformed");
      }
    }
  }
};

/** Offline source for host-shipped or test-signed descriptors in CAL's answer shapes. */
export function bundleDescriptorSource(
  bundle: LedgerDescriptorBundle,
  options: { readonly mode?: Mode; readonly targetDevice?: string } = {},
): LedgerDescriptorSource {
  const mode = options.mode ?? "prod";
  validateBundle(bundle, mode);
  const tokens = (bundle.tokens ?? []).map((entry) => ({
    chainId: entry.chainId,
    address: entry.address.toLowerCase(),
    payload: unhex(entry.descriptor) ?? new Uint8Array(0),
  }));
  const lookup: DescriptorLookup = {
    // oxlint-disable-next-line typescript/require-await -- the lookup contract is async even for local bytes
    tokens: async (chainId, address) =>
      tokens
        .filter((entry) => entry.chainId === chainId && entry.address === address.toLowerCase())
        .map((entry) => entry.payload),
    // oxlint-disable-next-line typescript/require-await -- the lookup contract is async even for local bytes
    dapps: async (chainId) => bundle.dapps?.[String(chainId)],
    // oxlint-disable-next-line typescript/require-await -- the lookup contract is async even for local bytes
    certificate: async () => {
      if (options.targetDevice === undefined) {
        return undefined;
      }
      for (const entry of bundle.certificates?.[options.targetDevice] ?? []) {
        if (isRecord(entry)) {
          const payload = signedPayload(entry["descriptor"], mode, "15");
          if (payload !== undefined) {
            return payload;
          }
        }
      }
      return undefined;
    },
  };
  return async (request) => resolveDescriptors(request, lookup, mode);
}
