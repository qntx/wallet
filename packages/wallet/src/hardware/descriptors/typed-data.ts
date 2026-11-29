/** EIP-712 instruction-to-filter mapping (DMK HttpTypedDataDataSource) and typed-data resolution. */
import type { ChainSignRequest } from "../../protocol/chains.ts";
import type { LedgerDescriptors, LedgerTypedDataFilters } from "../../protocol/hardware.ts";
import {
  ADDRESS,
  concatBytes,
  dappsEntries,
  evmChainId,
  hexBytes,
  isRecord,
  signedTail,
  withName,
} from "./util.ts";
import type { DescriptorLookup, Mode, TokenLookup } from "./util.ts";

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

const instructionSignature = (
  instruction: Record<string, unknown>,
  mode: Mode,
): Uint8Array | undefined => {
  if (!isRecord(instruction["signatures"])) {
    return undefined;
  }
  const signature = instruction["signatures"][mode];
  return typeof signature === "string" ? hexBytes(signature) : undefined;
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
    if (value["type"] !== "field" || typeof value["field_path"] !== "string") {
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

export const resolveTypedData = async (
  request: Extract<ChainSignRequest, { kind: "evm.typed-data" }>,
  lookup: DescriptorLookup,
  tokenLookup: TokenLookup,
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
