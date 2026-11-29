/** Shared primitives for descriptor resolution. */
export type Mode = "prod" | "test";

export type DappsOutput = "descriptors_eip712" | "descriptors_calldata";

/** The lookup interface both sources resolve over: CAL-shaped answers or undefined for no data. */
export type DescriptorLookup = {
  readonly tokens: (chainId: number, address: string) => Promise<ReadonlyArray<Uint8Array>>;
  readonly dapps: (chainId: number, address: string, output: DappsOutput) => Promise<unknown>;
  readonly certificate: () => Promise<Uint8Array | undefined>;
};

export type TokenLookup = (chainId: number, address: string) => Promise<ReadonlyArray<Uint8Array>>;

// oxlint-disable-next-line typescript/no-inferrable-types -- isolatedDeclarations needs the annotation
export const HEX: RegExp = /^(?:[0-9a-fA-F]{2})*$/;
// oxlint-disable-next-line typescript/no-inferrable-types -- isolatedDeclarations needs the annotation
export const ADDRESS: RegExp = /^0x[0-9a-fA-F]{40}$/;

export const unhex = (value: string): Uint8Array | undefined => {
  if (!HEX.test(value)) {
    return undefined;
  }
  const out = new Uint8Array(value.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(value.slice(2 * i, 2 * i + 2), 16);
  }
  return out;
};

export const hexBytes = (value: unknown): Uint8Array | undefined =>
  typeof value === "string" ? unhex(value) : undefined;

export const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  !(value instanceof Uint8Array);

export const evmChainId = (network: string): number | undefined => {
  const [family, reference] = network.split(":", 2);
  if (family !== "eip155" || reference === undefined || !/^[0-9]+$/.test(reference)) {
    return undefined;
  }
  const chainId = Number(reference);
  return Number.isSafeInteger(chainId) && chainId >= 0 && chainId <= 0xffffffff
    ? chainId
    : undefined;
};

export const concatBytes = (...parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

export const utf8 = (value: string): Uint8Array => new TextEncoder().encode(value);

export const withName = (name: string, tail: ReadonlyArray<Uint8Array>): Uint8Array | undefined => {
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

export const signedTail = (signature: Uint8Array): Uint8Array => {
  const out = new Uint8Array(1 + signature.length);
  out[0] = signature.length;
  out.set(signature, 1);
  return out;
};

/** DMK HexStringUtils.appendSignatureToPayload: data ‖ tag ‖ len ‖ signature. */
export const appendSignature = (
  data: Uint8Array,
  signature: Uint8Array,
  tag: string,
): Uint8Array => {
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

export const signedPayload = (value: unknown, mode: Mode, tag: string): Uint8Array | undefined => {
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

/** Strict top-level admission of a CAL `/dapps` answer; entries of a wrong shape are dropped. */
export const dappsEntries = (body: unknown): ReadonlyArray<Record<string, unknown>> => {
  if (!Array.isArray(body)) {
    throw new TypeError("CAL dapps answer is not an array");
  }
  return body.filter(isRecord);
};
