/** Calldata descriptor resolution and the ERC-7730 binary-path evaluator (gtp_data_path.c). */
import type { ChainSignRequest } from "../../protocol/chains.ts";
import type { LedgerDescriptors } from "../../protocol/hardware.ts";
import {
  ADDRESS,
  dappsEntries,
  evmChainId,
  hex,
  hexBytes,
  isRecord,
  signedPayload,
  unhex,
} from "./util.ts";
import type { DescriptorLookup, Mode, TokenLookup } from "./util.ts";

const uint32 = (word: Uint8Array | undefined): number | undefined => {
  if (word === undefined || word.length !== 32 || word.subarray(0, 28).some((b) => b !== 0)) {
    return undefined;
  }
  return new DataView(word.buffer, word.byteOffset + 28, 4).getUint32(0);
};

const wordAt = (data: Uint8Array, position: number): Uint8Array | undefined =>
  position >= 0 && position + 32 <= data.length
    ? data.subarray(position, position + 32)
    : undefined;

type PathState = { readonly position: number; readonly base: number };

/**
 * Evaluates ERC-7730 binary paths exactly as app-ethereum's gtp_data_path.c, in bytes where the app
 * counts 32-byte chunks: TUPLE re-bases the reference offset at the position it is applied (the
 * tuple head) before advancing; REF resolves an aligned word relative to that base without changing
 * it; ARRAY reads the length word, resolves start/end as a slice (negative counts back from the
 * length, end exclusive, end after start) and re-bases at the first element; the leaf is the static
 * word or the dynamic bytes. Any deviation yields no lookup.
 */
export const evaluateBinaryPath = (
  data: Uint8Array,
  path: unknown,
): ReadonlyArray<string> | undefined => {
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
      if (!Number.isInteger(element["offset"]) || element["offset"] < 0) {
        return undefined;
      }
      states = states.map((state) => ({
        position: state.position + Number(element["offset"]) * 32,
        base: state.position,
      }));
    } else if (element["type"] === "REF") {
      const next: PathState[] = [];
      for (const state of states) {
        const offset = uint32(wordAt(data, state.position));
        if (offset === undefined || offset % 32 !== 0) {
          return undefined;
        }
        next.push({ position: state.base + offset, base: state.base });
      }
      states = next;
    } else if (
      element["type"] === "ARRAY" &&
      typeof element["weight"] === "number" &&
      Number.isInteger(element["weight"]) &&
      element["weight"] > 0
    ) {
      const next: PathState[] = [];
      for (const state of states) {
        const length = uint32(wordAt(data, state.position));
        if (length === undefined || length > 64) {
          return undefined;
        }
        let start = typeof element["start"] === "number" ? element["start"] : 0;
        let end = typeof element["end"] === "number" ? element["end"] : length;
        if (!Number.isInteger(start) || !Number.isInteger(end)) {
          return undefined;
        }
        if (start < 0) {
          start += length;
        }
        if (end < 0) {
          end += length;
        }
        if (start < 0 || end < 0 || start > length || end > length || end <= start) {
          return undefined;
        }
        for (let index = start; index < end; index += 1) {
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
    } else if (element["type"] === "LEAF" && element["leaf_type"] === "DYNAMIC_LEAF") {
      for (const state of states) {
        const length = uint32(wordAt(data, state.position));
        const start = state.position + 32;
        if (length === undefined || length !== 20 || start + length > data.length) {
          return undefined;
        }
        leaves.push(`0x${hex(data.subarray(start, start + length))}`);
      }
    } else {
      return undefined;
    }
  }
  return leaves;
};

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

/** DMK isCalldataDescriptorV1: the entry shape the resolution requires, plus a signature in mode. */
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

export const resolveCalldata = async (
  request: Extract<ChainSignRequest, { kind: "evm.transaction" }>,
  lookup: DescriptorLookup,
  tokenLookup: TokenLookup,
  mode: Mode,
): Promise<LedgerDescriptors | undefined> => {
  const chainId = evmChainId(request.network);
  const { tx } = request;
  if (
    chainId === undefined ||
    tx.to === undefined ||
    tx.data.length < 10 ||
    (tx.data.length === 138 && /^0x(?:a9059cbb|095ea7b3)/i.test(tx.data))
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
