/**
 * Ledger clear-signing descriptor sources. A source is host code: it may fetch Ledger's CAL or read
 * an offline bundle, but it only supplies public vendor-signed payloads — the kernel decides
 * whether one binds to the request, and the device verifies its signature.
 */
import type { ChainSignRequest } from "../../protocol/chains.ts";
import type { LedgerDescriptors } from "../../protocol/hardware.ts";
import { readBounded } from "./http.ts";
import { resolveDescriptors } from "./resolve.ts";
import { HEX, isRecord, signedPayload, unhex } from "./util.ts";
import type { DescriptorLookup, Mode } from "./util.ts";

export { evaluateBinaryPath } from "./calldata.ts";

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
