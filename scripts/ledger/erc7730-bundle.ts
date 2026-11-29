/**
 * Generate vectors/ledger/erc7730/bundle.json from the pinned ERC-7730 registry.
 *
 * The generator signs every descriptor with the app-ethereum CAL test keys from the pinned
 * ethereum-calkey clone. It is deterministic: same pins, same bundle bytes.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { secp256k1 } from "@noble/curves/secp256k1.js";
import { sha224, sha256 } from "@noble/hashes/sha2.js";

import apps from "./apps.json" with { type: "json" };
import pins from "./erc7730.json" with { type: "json" };

import { ensureClone } from "./clone.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const cache = resolve(root, ".cache/ledger");
const registryDir = resolve(cache, "erc7730-registry");
const keyDir = resolve(
  cache,
  "src/ethereum-calkey/client/src/ledger_app_clients/ethereum/keychain",
);
const outPath = resolve(root, "vectors/ledger/erc7730/bundle.json");

const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const unhex = (value: string): Uint8Array => {
  const out = new Uint8Array(value.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(value.slice(2 * i, 2 * i + 2), 16);
  }
  return out;
};
const utf8 = (value: string): Uint8Array => new TextEncoder().encode(value);
const concat = (...parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};
const u64be = (value: number): Uint8Array => {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(value));
  return out;
};
const u32be = (value: number): Uint8Array => {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value);
  return out;
};

const privateKey = (file: string): Uint8Array => {
  const pem = readFileSync(join(keyDir, file), "utf8");
  const body = pem
    .split("-----BEGIN EC PRIVATE KEY-----")[1]
    ?.split("-----END EC PRIVATE KEY-----")[0]
    ?.replaceAll(/\s/g, "");
  if (body === undefined) {
    throw new Error(`${file} is not an EC private key PEM`);
  }
  const der = Buffer.from(body, "base64");
  if (der[5] !== 4 || der[6] !== 32) {
    throw new Error(`${file} has an unexpected EC private key encoding`);
  }
  return new Uint8Array(der.subarray(7, 39));
};

const signDer = (preimage: Uint8Array, key: Uint8Array): string => {
  const compact = secp256k1.sign(sha256(preimage), key, { prehash: false, lowS: true });
  return secp256k1.Signature.fromBytes(compact).toHex("der");
};

const run = (cmd: string, args: string[], cwd?: string): void => {
  const result = spawnSync(cmd, args, { stdio: "inherit", cwd });
  if (result.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} exited with ${String(result.status)}`);
  }
};
const capture = (cmd: string, args: string[], cwd?: string): string =>
  execFileSync(cmd, args, { cwd, encoding: "utf8" });

const ensureRegistry = (): void => {
  if (existsSync(join(registryDir, ".git"))) {
    const head = capture("git", ["-C", registryDir, "rev-parse", "HEAD"]).trim();
    if (head === pins.registry.commit) {
      return;
    }
    rmSync(registryDir, { recursive: true, force: true });
  }
  mkdirSync(registryDir, { recursive: true });
  run("git", ["init", registryDir]);
  run("git", [
    "-C",
    registryDir,
    "fetch",
    "--depth",
    "1",
    `https://github.com/${pins.registry.repo}.git`,
    pins.registry.commit,
  ]);
  run("git", ["-C", registryDir, "checkout", "FETCH_HEAD"]);
  const head = capture("git", ["-C", registryDir, "rev-parse", "HEAD"]).trim();
  if (head !== pins.registry.commit) {
    throw new Error(`registry HEAD ${head} != pinned ${pins.registry.commit}`);
  }
};

const erc7730 = (...args: string[]): string =>
  capture("uv", [
    "run",
    "--python",
    pins.python,
    "--with",
    `erc7730==${pins.erc7730}`,
    "erc7730",
    ...args,
  ]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const NAME_TYPES: Record<string, number> = {
  eoa: 1,
  contract: 2,
  smart_contract: 2,
  collection: 3,
  token: 4,
  wallet: 5,
  context_address: 6,
};
const NAME_SOURCES: Record<string, number> = {
  local_address_book: 0,
  crypto_asset_list: 1,
  ens: 2,
  unstoppable_domain: 3,
  freename: 4,
  dns: 5,
  dynamic_resolver: 6,
  multisig_address_book: 7,
};

const sortedSchema = (schema: Record<string, unknown>): string => {
  const entries = Object.entries(schema).toSorted(([a], [b]) => a.localeCompare(b));
  const sorted: Record<string, unknown> = {};
  for (const [name, fields] of entries) {
    if (!Array.isArray(fields)) {
      throw new TypeError("schema fields are malformed");
    }
    sorted[name] = fields.map((field) => {
      if (!isRecord(field)) {
        throw new Error("schema field is malformed");
      }
      return Object.fromEntries(Object.entries(field).toSorted(([a], [b]) => a.localeCompare(b)));
    });
  }
  return JSON.stringify(sorted).replaceAll(/\s/g, "");
};

const schemaHash = (schema: Record<string, unknown>): string =>
  hex(sha224(utf8(sortedSchema(schema))));
const codeUnitSchemaHash = (schema: Record<string, unknown>): string => {
  const entries = Object.entries(schema).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const sorted: Record<string, unknown> = {};
  for (const [name, fields] of entries) {
    sorted[name] = fields;
  }
  return hex(sha224(utf8(JSON.stringify(sorted).replaceAll(/\s/g, ""))));
};

type LegacyField = {
  readonly path: string;
  readonly label: string;
  readonly format: string;
  readonly assetPath?: string;
  readonly nameTypes?: ReadonlyArray<string>;
  readonly nameSources?: ReadonlyArray<string>;
};

type Instruction = Record<string, unknown>;

const filterPreimage = (
  magic: number,
  chainId: number,
  contract: string,
  schema: string,
  parts: ReadonlyArray<Uint8Array>,
): Uint8Array =>
  concat(Uint8Array.of(magic), u64be(chainId), unhex(contract.slice(2)), unhex(schema), ...parts);

const makeEip712Instructions = (
  message: {
    readonly schema: Record<string, unknown>;
    readonly mapper: { readonly label: string; readonly fields: LegacyField[] };
  },
  chainId: number,
  contract: string,
  schema: string,
  key: Uint8Array,
  skipped: string[],
  file: string,
): Instruction[] | undefined => {
  if (message.mapper.fields.some((field) => field.path.includes("[]"))) {
    skipped.push(`${file}: array path in ${message.mapper.label}`);
    return undefined;
  }
  const pre = (magic: number, parts: ReadonlyArray<Uint8Array>): Uint8Array =>
    filterPreimage(magic, chainId, contract, schema, parts);
  const signed = (magic: number, parts: ReadonlyArray<Uint8Array>): { readonly test: string } => ({
    test: signDer(pre(magic, parts), key),
  });
  const coinRefs = new Map<string, number>();
  const instructions: Instruction[] = [];
  for (const field of message.mapper.fields) {
    const path = utf8(field.path);
    const label = utf8(field.label);
    if (field.format === "raw" || field.format === "datetime") {
      instructions.push({
        type: "field",
        format: field.format,
        field_path: field.path,
        display_name: field.label,
        descriptor: "",
        signatures: signed(field.format === "raw" ? 72 : 33, [path, label]),
      });
    } else if (field.format === "amount") {
      let coinRef = 0xff;
      if (field.assetPath !== undefined) {
        coinRef = coinRefs.get(field.assetPath) ?? coinRefs.size;
        coinRefs.set(field.assetPath, coinRef);
        instructions.push({
          type: "field",
          format: "token",
          field_path: field.assetPath,
          coin_ref: coinRef,
          display_name: "Token",
          descriptor: "",
          signatures: signed(11, [utf8(field.assetPath), Uint8Array.of(coinRef)]),
        });
      }
      instructions.push({
        type: "field",
        format: "amount",
        field_path: field.path,
        coin_ref: coinRef,
        display_name: field.label,
        descriptor: "",
        signatures: signed(22, [path, label, Uint8Array.of(coinRef)]),
      });
    } else if (field.format === "trusted-name") {
      const types = field.nameTypes ?? [];
      const sources = field.nameSources ?? [];
      if (
        types.some((type) => NAME_TYPES[type] === undefined) ||
        sources.some((source) => NAME_SOURCES[source] === undefined)
      ) {
        skipped.push(`${file}: unknown trusted-name type/source at ${field.path}`);
        return undefined;
      }
      const typeBytes = Uint8Array.from(types.map((type) => NAME_TYPES[type] ?? 0));
      const sourceBytes = Uint8Array.from(sources.map((source) => NAME_SOURCES[source] ?? 0));
      instructions.push({
        type: "field",
        format: "trusted-name",
        field_path: field.path,
        display_name: field.label,
        name_types: types,
        name_sources: sources,
        descriptor: hex(concat(typeBytes, sourceBytes)),
        signatures: signed(44, [path, label, typeBytes, sourceBytes]),
      });
    } else {
      skipped.push(`${file}: unsupported EIP-712 format ${field.format}`);
      return undefined;
    }
  }
  instructions.unshift({
    type: "message",
    display_name: message.mapper.label,
    field_mappers_count: instructions.length,
    descriptor: "",
    signatures: signed(183, [Uint8Array.of(instructions.length), utf8(message.mapper.label)]),
  });
  return instructions;
};

const isLegacyMessage = (
  value: unknown,
): value is {
  readonly schema: Record<string, unknown>;
  readonly mapper: { readonly label: string; readonly fields: LegacyField[] };
} =>
  isRecord(value) &&
  isRecord(value["schema"]) &&
  isRecord(value["mapper"]) &&
  typeof value["mapper"]["label"] === "string" &&
  Array.isArray(value["mapper"]["fields"]) &&
  value["mapper"]["fields"].every(
    (field) =>
      isRecord(field) &&
      typeof field["path"] === "string" &&
      typeof field["label"] === "string" &&
      typeof field["format"] === "string",
  );

const convertEip712 = (
  file: string,
  calKey: Uint8Array,
  entries: Map<number, Record<string, Record<string, unknown>>>,
  skipped: string[],
): void => {
  const input = resolve(registryDir, file);
  const dir = mkdtempSync(join(tmpdir(), "erc7730-eip712-"));
  try {
    const out = join(dir, "out.json");
    erc7730("convert", "erc7730-to-eip712", input, out);
    for (const chain of pins.chains) {
      const convertedPath = join(dir, `out.${String(chain)}.json`);
      if (!existsSync(convertedPath)) {
        continue;
      }
      const converted: unknown = JSON.parse(readFileSync(convertedPath, "utf8"));
      if (!isRecord(converted) || !Array.isArray(converted["contracts"])) {
        throw new Error(`${file}: malformed converter output`);
      }
      for (const contractValue of converted["contracts"]) {
        if (!isRecord(contractValue) || typeof contractValue["address"] !== "string") {
          continue;
        }
        const contract = contractValue["address"].toLowerCase();
        const { messages } = contractValue;
        if (!Array.isArray(messages)) {
          continue;
        }
        for (const messageValue of messages) {
          if (!isLegacyMessage(messageValue)) {
            continue;
          }
          const hash = schemaHash(messageValue.schema);
          if (hash !== codeUnitSchemaHash(messageValue.schema)) {
            skipped.push(
              `${file}: localeCompare schema order differs for ${messageValue.mapper.label}`,
            );
            continue;
          }
          const instructions = makeEip712Instructions(
            messageValue,
            chain,
            contract,
            hash,
            calKey,
            skipped,
            file,
          );
          if (instructions === undefined) {
            continue;
          }
          const byChain = entries.get(chain) ?? {};
          const byContract = byChain[contract] ?? {};
          byContract[hash] = { instructions };
          byChain[contract] = byContract;
          entries.set(chain, byChain);
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const ALLOWED_FIELD_PARAMS = new Set([
  "RAW",
  "AMOUNT",
  "TOKEN_AMOUNT",
  "DATETIME",
  "DURATION",
  "UNIT",
  "TRUSTED_NAME",
  "TOKEN",
]);

const convertCalldata = (
  file: string,
  calldataKey: Uint8Array,
  entries: Map<number, Record<string, Record<string, unknown>>>,
  skipped: string[],
): void => {
  const output: unknown = JSON.parse(erc7730("calldata", resolve(registryDir, file)));
  if (!Array.isArray(output)) {
    throw new TypeError(`${file}: calldata output is not an array`);
  }
  for (const value of output) {
    if (
      !isRecord(value) ||
      typeof value["chain_id"] !== "number" ||
      !pins.chains.includes(value["chain_id"])
    ) {
      continue;
    }
    const { fields } = value;
    if (!Array.isArray(fields)) {
      continue;
    }
    const bad = fields.some(
      (field) =>
        !isRecord(field) ||
        !isRecord(field["param"]) ||
        typeof field["param"]["type"] !== "string" ||
        !ALLOWED_FIELD_PARAMS.has(field["param"]["type"]),
    );
    if (bad) {
      skipped.push(`${file}: unsupported FIELD param type for ${String(value["selector"])}`);
      continue;
    }
    if (
      !isRecord(value["transaction_info"]) ||
      typeof value["transaction_info"]["descriptor"] !== "string"
    ) {
      continue;
    }
    const unsigned = value["transaction_info"]["descriptor"];
    const signature = signDer(unhex(unsigned), calldataKey);
    const address = String(value["address"]).toLowerCase();
    const selector = String(value["selector"]).toLowerCase();
    const chain = value["chain_id"];
    const descriptor = {
      type: "calldata",
      version: "v1",
      transaction_info: { descriptor: { data: unsigned, signatures: { test: signature } } },
      enums: {},
      fields: fields.filter(isRecord).map((field) => ({
        descriptor: field["descriptor"],
        param: field["param"],
      })),
    };
    const byChain = entries.get(chain) ?? {};
    const byContract = byChain[address] ?? {};
    byContract[selector] = descriptor;
    byChain[address] = byContract;
    entries.set(chain, byChain);
  }
};

const tokenDescriptor = (
  token: {
    readonly chainId: number;
    readonly address: string;
    readonly ticker: string;
    readonly decimals: number;
  },
  key: Uint8Array,
): string => {
  const ticker = utf8(token.ticker);
  const unsigned = concat(
    ticker,
    unhex(token.address.slice(2)),
    u32be(token.decimals),
    u32be(token.chainId),
  );
  const signature = unhex(signDer(unsigned, key));
  return hex(concat(Uint8Array.of(ticker.length), unsigned, signature));
};

const splitCertificate = (
  certificate: string,
): { readonly data: string; readonly signature: string } => {
  const bytes = unhex(certificate);
  for (let at = bytes.length - 3; at >= 0; at -= 1) {
    if (bytes[at] === 0x15 && at + 2 + (bytes[at + 1] ?? 0) === bytes.length) {
      return {
        data: hex(bytes.subarray(0, at)),
        signature: hex(bytes.subarray(at + 2)),
      };
    }
  }
  throw new Error("NANOSP certificate has no trailing signature TLV");
};

// The signing keys live in the pinned app-ethereum clone; CI can hit the ELF cache without ever
// cloning it, so the generator ensures its own checkout instead of relying on the app build.
const calkey = apps.apps["ethereum-calkey" as keyof typeof apps.apps];
ensureClone(resolve(cache, "src/ethereum-calkey"), calkey.repo, calkey.tag, calkey.commit);
if (!existsSync(join(keyDir, "cal.pem")) || !existsSync(join(keyDir, "calldata.pem"))) {
  throw new Error("ethereum-calkey keychain missing in the pinned clone");
}
ensureRegistry();
const calKey = privateKey("cal.pem");
const calldataKey = privateKey("calldata.pem");
const skipped: string[] = [];
const eip712 = new Map<number, Record<string, Record<string, unknown>>>();
const calldata = new Map<number, Record<string, Record<string, unknown>>>();
for (const file of pins.files) {
  if (file.includes("eip712-")) {
    convertEip712(file, calKey, eip712, skipped);
  } else {
    convertCalldata(file, calldataKey, calldata, skipped);
  }
}
const dapps: Record<string, unknown[]> = {};
for (const chain of pins.chains) {
  const entries: unknown[] = [];
  const typed = eip712.get(chain);
  if (typed !== undefined && Object.keys(typed).length > 0) {
    entries.push({ descriptors_eip712: typed });
  }
  const generic = calldata.get(chain);
  if (generic !== undefined && Object.keys(generic).length > 0) {
    entries.push({ descriptors_calldata: generic });
  }
  dapps[String(chain)] = entries;
}
const certificate = splitCertificate(pins.certificates.nanoSP);
const bundle = {
  tokens: pins.tokens.map((token) => ({
    chainId: token.chainId,
    address: token.address.toLowerCase(),
    descriptor: tokenDescriptor(token, calKey),
  })),
  dapps,
  certificates: {
    nanoSP: [
      {
        descriptor: {
          data: certificate.data,
          signatures: { test: certificate.signature },
        },
      },
    ],
  },
};
mkdirSync(resolve(outPath, ".."), { recursive: true });
writeFileSync(outPath, `${JSON.stringify(bundle, null, 2)}\n`);
console.log(`wrote ${outPath}`);
for (const reason of skipped) {
  console.log(`skipped: ${reason}`);
}
