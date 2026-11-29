// oxlint-disable vitest/no-conditional-in-test -- mutation tables deliberately exercise guard branches
// oxlint-disable typescript/require-await -- protocol exchange fakes answer synchronously
/**
 * ERC-20 clear-signing descriptor binding and the Ledger driver path it opens. The committed CAL
 * payloads are real production descriptors: their signatures are verified here against the key
 * compiled into the pinned app, while every mutation must be dropped before any APDU is sent.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { secp256k1 } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { describe, expect, it } from "vite-plus/test";

import type { KeyPath, TaskKey } from "@qntx/wallet-chains";
import {
  decodeEvm,
  evmAddressFromPublicKey,
  evmSigningPreimage,
  parseTypedData,
  planEvm,
  typedDataSchemaHash,
} from "@qntx/wallet-chains/evm";
import type {
  ChainSignRequest,
  ChainTemplate,
  LedgerCalldataDescriptor,
  LedgerDescriptors,
  LedgerTypedDataFilters,
} from "@qntx/wallet/protocol";

import type { HardwarePin, SignContext } from "../src/modules/signers/driver.ts";
import { bindLedger, parseTokenDescriptor } from "../src/modules/signers/ledger/clear.ts";
import { LEDGER_DRIVER } from "../src/modules/signers/ledger/driver.ts";
import { encodePath } from "../src/modules/signers/ledger/protocol/bytes.ts";
import { LedgerError } from "../src/modules/signers/ledger/protocol/errors.ts";
import {
  ethProvideTokenInformation,
  ethSignCalldataTransaction,
  ethSignTypedData,
} from "../src/modules/signers/ledger/protocol/ethereum.ts";
import { nodeAt, testIntent } from "./signers-fake.ts";
import {
  hex,
  ok,
  publicKeyAt,
  scriptedLedger,
  SEED,
  unhex,
  vectorCase,
} from "./signers-ledger-fake.ts";

const H = 0x80_00_00_00;
const ACCOUNT_44: KeyPath = [H + 44, H, H];
const ETH_PATH: KeyPath = [H + 44, H + 60, H, 0, 0];
const EVM_KEY: TaskKey = { path: ETH_PATH, publicKey: publicKeyAt(ETH_PATH) };
const FINGERPRINT = unhex(vectorCase("bitcoin", "fingerprint").result as string);
const pin: HardwarePin = {
  fingerprint: FINGERPRINT,
  nodes: [nodeAt(SEED, ACCOUNT_44)],
  ed25519: [],
};

type TokenRow = { readonly chainId: number; readonly address: string; readonly descriptor: string };
const tokenRows = ((): ReadonlyArray<TokenRow> => {
  const parsed: unknown = JSON.parse(
    readFileSync(
      fileURLToPath(new URL("../../../vectors/ledger/cal/tokens.json", import.meta.url)),
      "utf8",
    ),
  );
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("tokens" in parsed) ||
    !Array.isArray(parsed.tokens)
  ) {
    throw new Error("CAL token vector has no tokens");
  }
  return parsed.tokens as ReadonlyArray<TokenRow>;
})();

const token = (chainId: number, address: string): Uint8Array => {
  const row = tokenRows.find((t) => t.chainId === chainId && t.address === address.toLowerCase());
  if (row === undefined) {
    throw new Error("missing CAL token row");
  }
  return unhex(row.descriptor);
};

const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7";
const usdc = token(1, USDC);
const usdt = token(1, USDT);

const PRODUCTION_KEY = unhex(
  "045e6c1020c14dc46442fe89f97c0b68cdb15976dc24f24c316e7b30fe4e8cc76b1489150c21514ebf440ff5dea5393d83de5358cd098fce8fd0f81daa94979183",
);

const word = (hexTail: string): string => hexTail.padStart(64, "0");
const TRANSFER_DATA = `0xa9059cbb${word("00000000000000000000000000000000deadbeef")}${word("12d687")}`;
const APPROVE_DATA = `0x095ea7b3${word("00000000000000000000000000000000deadbeef")}${"f".repeat(64)}`;

const hd = (template: ChainTemplate) => ({
  kind: "hd" as const,
  walletId: "w",
  groupIndex: 0,
  template,
});

const evmTxRequest = (
  data = TRANSFER_DATA,
  to: string | null = USDC,
  value = "0x0",
  network = "eip155:1",
  type: "legacy" | "eip1559" | "eip7702" = "eip1559",
): Extract<ChainSignRequest, { kind: "evm.transaction" }> => {
  const base = {
    chainId: 1,
    nonce: 0,
    gas: "0x5208",
    value,
    data,
    ...(to === null ? {} : { to }),
  };
  const tx =
    type === "legacy"
      ? { ...base, type, gasPrice: "0x77359400" }
      : type === "eip1559"
        ? {
            ...base,
            type,
            maxFeePerGas: "0x77359400",
            maxPriorityFeePerGas: "0x3b9aca00",
            accessList: [],
          }
        : {
            ...base,
            type,
            to: to ?? USDC,
            maxFeePerGas: "0x77359400",
            maxPriorityFeePerGas: "0x3b9aca00",
            accessList: [],
            authorization: { address: USDC },
          };
  return { kind: "evm.transaction", network, account: hd("evm.bip44"), tx };
};

const USDC_ONLY: LedgerDescriptors = { tokens: [usdc] };

const evmIntent = (asset = USDC) =>
  testIntent({
    outflows: [
      {
        to: "0x00000000000000000000000000000000deadbeef",
        amount: { asset, amount: "1" },
        verified: true,
      },
    ],
  });

const boundCase = (
  request = evmTxRequest(),
  descriptors: LedgerDescriptors | null = USDC_ONLY,
  intent = evmIntent(),
) => bindLedger(request, planEvm(request, EVM_KEY), descriptors ?? undefined, intent);

const mutated = (payload: Uint8Array, offset: number, value: number): Uint8Array => {
  const out = Uint8Array.from(payload);
  out[offset] = value;
  return out;
};

const planAndContext = (
  request: Extract<ChainSignRequest, { kind: "evm.transaction" }>,
  descriptors: LedgerDescriptors | undefined,
  displayOverride?: "clear" | "blind",
  intent = evmIntent(),
): SignContext => {
  const stage = planEvm(request, EVM_KEY);
  const shown = LEDGER_DRIVER.display(request, stage, pin, descriptors, intent);
  return {
    request,
    stage,
    pin,
    display: displayOverride ?? (shown === "unsupported" ? "blind" : shown),
    intent,
    random: (length) => new Uint8Array(length).fill(0x42),
    ...(descriptors === undefined ? {} : { descriptors }),
  };
};

const code = async (job: () => Promise<unknown>): Promise<string> => {
  try {
    await job();
  } catch (error) {
    if (error instanceof LedgerError) {
      return error.code;
    }
    if (error instanceof Error && "code" in error && typeof error.code === "string") {
      return error.code;
    }
    throw error;
  }
  throw new Error("expected the call to fail");
};

describe("CAL token vectors", () => {
  it("every committed production signature verifies against the pinned app key", () => {
    expect(tokenRows.length).toBeGreaterThanOrEqual(3);
    for (const row of tokenRows) {
      const payload = unhex(row.descriptor);
      const parsed = parseTokenDescriptor(payload);
      expect(parsed).toBeDefined();
      const fixed = 1 + (payload[0] ?? 0) + 20 + 4 + 4;
      const signed = payload.subarray(1, fixed);
      const signature = secp256k1.Signature.fromBytes(payload.subarray(fixed), "der");
      expect(
        secp256k1.verify(signature.toBytes(), sha256(signed), PRODUCTION_KEY, {
          prehash: false,
          lowS: false,
        }),
      ).toBe(true);
    }
  });
});

describe("parseTokenDescriptor", () => {
  it("parses the real USDC descriptor", () => {
    expect(parseTokenDescriptor(usdc)).toStrictEqual({
      ticker: "USDC",
      address: USDC.slice(2),
      decimals: 6,
      chainId: 1,
    });
  });

  it("rejects every form guard mutation", () => {
    const n = usdc[0] ?? 0;
    const decimalsAt = 1 + n + 20;
    const chainAt = decimalsAt + 4;
    const sigAt = chainAt + 4;
    expect(parseTokenDescriptor(mutated(usdc, 0, 0))).toBeUndefined();
    expect(parseTokenDescriptor(mutated(usdc, 0, 51))).toBeUndefined();
    expect(parseTokenDescriptor(mutated(usdc, 1, 0x7f))).toBeUndefined();
    expect(parseTokenDescriptor(mutated(usdc, 1, 0x1f))).toBeUndefined();
    expect(parseTokenDescriptor(mutated(usdc, decimalsAt, 1))).toBeUndefined(); // 256+
    expect(parseTokenDescriptor(mutated(usdc, chainAt, 0xff))).toBeDefined(); // chain form is u32
    expect(parseTokenDescriptor(mutated(usdc, sigAt, 0x31))).toBeUndefined();
    expect(parseTokenDescriptor(new Uint8Array([...usdc, 0]))).toBeUndefined();
    expect(parseTokenDescriptor(usdc.subarray(0, sigAt))).toBeUndefined();
  });
});

describe("bindLedger", () => {
  it("binds exactly one USDC payload to transfer and approve calldata", () => {
    expect(boundCase()?.tokens).toStrictEqual([usdc]);
    expect(boundCase(evmTxRequest(APPROVE_DATA))?.tokens).toStrictEqual([usdc]);
  });

  it("drops non-binding descriptors instead of failing", () => {
    expect(boundCase(evmTxRequest(), { tokens: [usdt] })).toBeUndefined();
    const wrongChain = mutated(usdc, 1 + 4 + 20 + 4 + 3, 2);
    expect(boundCase(evmTxRequest(), { tokens: [wrongChain] })).toBeUndefined();
    const wrongAddress = mutated(usdc, 1 + 4, (usdc[1 + 4] ?? 0) ^ 1);
    expect(boundCase(evmTxRequest(), { tokens: [wrongAddress] })).toBeUndefined();
  });

  it("enforces the kernel table's ticker and decimals for a listed token", () => {
    const decimalsAt = 1 + 4 + 20;
    const badDecimals = mutated(usdc, decimalsAt + 3, 7);
    expect(boundCase(evmTxRequest(), { tokens: [badDecimals] })).toBeUndefined();
    const badTicker = mutated(usdc, 4, "X".codePointAt(0) ?? 0);
    expect(boundCase(evmTxRequest(), { tokens: [badTicker] })).toBeUndefined();
  });

  it("refuses duplicates for the same token", () => {
    expect(boundCase(evmTxRequest(), { tokens: [usdc, usdc] })).toBeUndefined();
  });

  it("binds an unlisted token on form, chain and address alone", () => {
    const foreign = Uint8Array.from(usdc);
    foreign.fill(0x42, 1 + 4, 1 + 4 + 20);
    foreign[1] = "Z".codePointAt(0) ?? 0;
    foreign[2] = "Z".codePointAt(0) ?? 0;
    foreign[3] = "Z".codePointAt(0) ?? 0;
    foreign[4] = "Z".codePointAt(0) ?? 0;
    const target = `0x${"42".repeat(20)}`;
    expect(
      boundCase(evmTxRequest(TRANSFER_DATA, target), { tokens: [foreign] }, evmIntent(target))
        ?.tokens,
    ).toStrictEqual([foreign]);
  });

  it("rejects every request-shape guard mutation", () => {
    expect(boundCase(evmTxRequest(TRANSFER_DATA, USDC, "0x1"))).toBeUndefined();
    expect(boundCase(evmTxRequest(`${TRANSFER_DATA}00`))).toBeUndefined();
    expect(boundCase(evmTxRequest(TRANSFER_DATA.slice(0, -2)))).toBeUndefined();
    expect(boundCase(evmTxRequest(`0xdeadbeef${TRANSFER_DATA.slice(10)}`))).toBeUndefined();
    expect(boundCase(evmTxRequest(TRANSFER_DATA, null))).toBeUndefined();
    expect(
      boundCase(evmTxRequest(TRANSFER_DATA, USDC, "0x0", "eip155:1", "eip7702")),
    ).toBeUndefined();
    expect(boundCase(evmTxRequest(TRANSFER_DATA, USDC, "0x0", "eip155:8453"))).toBeUndefined();
    expect(boundCase(evmTxRequest(), null)).toBeUndefined();
  });
});

describe("ledger clear-signing driver path", () => {
  const signatureStep = { response: ok(`00${"11".repeat(64)}`) };

  it("display is clear only when the descriptor binds", () => {
    const request = evmTxRequest();
    const stage = planEvm(request, EVM_KEY);
    expect(LEDGER_DRIVER.display(request, stage, pin, { tokens: [usdc] }, evmIntent())).toBe(
      "clear",
    );
    expect(LEDGER_DRIVER.display(request, stage, pin, { tokens: [usdt] }, evmIntent())).toBe(
      "blind",
    );
    expect(LEDGER_DRIVER.display(request, stage, pin, undefined, evmIntent())).toBe("blind");
  });

  it("sends PROVIDE TOKEN before SIGN and never reads the configuration when bound", async () => {
    const request = evmTxRequest();
    const context = planAndContext(request, { tokens: [usdc] });
    expect(context.display).toBe("clear");
    const fake = scriptedLedger("ethereum", [{ response: ok("00") }, signatureStep]);
    const [signature] = await LEDGER_DRIVER.sign(fake.link, context);
    expect(signature).toStrictEqual(unhex("11".repeat(64)));
    expect(fake.sent[1]?.startsWith("e00a0000")).toBe(true);
    expect(fake.sent[1]?.slice(10)).toBe(hex(usdc));
    expect(fake.sent[2]?.startsWith("e0040000")).toBe(true);
    expect(fake.sent.some((apdu) => apdu.startsWith("e0060000"))).toBe(false);
    fake.done();
  });

  it("keeps the configuration read and blind check when no descriptor binds", async () => {
    const request = evmTxRequest();
    const context = planAndContext(request, { tokens: [usdt] });
    expect(context.display).toBe("blind");
    const fake = scriptedLedger("ethereum", [{ response: ok("01011800") }, signatureStep]);
    await LEDGER_DRIVER.sign(fake.link, context);
    expect(fake.sent[1]?.startsWith("e0060000")).toBe(true);
    expect(fake.sent[2]?.startsWith("e0040000")).toBe(true);
    expect(fake.sent.some((apdu) => apdu.startsWith("e00a0000"))).toBe(false);
    fake.done();
  });

  it("fails integrity when the prompt was clear but the sign-stage binding vanished", async () => {
    const request = evmTxRequest();
    const context = planAndContext(request, undefined, "clear");
    const fake = scriptedLedger("ethereum", []);
    await expect(code(async () => LEDGER_DRIVER.sign(fake.link, context))).resolves.toBe(
      "integrity",
    );
    expect(fake.sent.some((apdu) => apdu.startsWith("e00a0000"))).toBe(false);
    fake.done();
  });

  it("a refused bound descriptor fails closed as unsupported before any SIGN APDU", async () => {
    const request = evmTxRequest();
    const context = planAndContext(request, { tokens: [usdc] });
    const fake = scriptedLedger("ethereum", [{ response: "6a80" }]);
    await expect(code(async () => LEDGER_DRIVER.sign(fake.link, context))).resolves.toBe(
      "unsupported",
    );
    expect(fake.sent[1]?.startsWith("e00a0000")).toBe(true);
    expect(fake.sent.some((apdu) => apdu.startsWith("e0040000"))).toBe(false);
    fake.done();
  });

  it("ethProvideTokenInformation requires exactly one reply byte", async () => {
    await expect(ethProvideTokenInformation(async () => unhex(ok("00")), usdc)).resolves.toBe(0);
    await expect(
      code(async () => ethProvideTokenInformation(async () => unhex(ok("0000")), usdc)),
    ).resolves.toBe("invalid-response");
  });
});

/* EIP-712 V1 filtering binding. Payload bytes are dummy forms — the kernel checks binding only;
   the device verifies the signatures. */
const OWNER = "0x1111111111111111111111111111111111111111";
const SPENDER = "0x2222222222222222222222222222222222222222";
const PERMIT2 = "0x000000000022d473030f116ddee9f6b43ac78ba3";

const permitDoc = (contract = USDC, chainId = 1): string =>
  JSON.stringify({
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" },
        { name: "verifyingContract", type: "address" },
      ],
      Permit: [
        { name: "owner", type: "address" },
        { name: "spender", type: "address" },
        { name: "value", type: "uint256" },
        { name: "nonce", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
    },
    primaryType: "Permit",
    domain: { name: "USD Coin", version: "2", chainId, verifyingContract: contract },
    message: {
      owner: OWNER,
      spender: SPENDER,
      value: "1000000",
      nonce: "0",
      deadline: "1700000000",
    },
  });

const permit2Doc = (): string =>
  JSON.stringify({
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "chainId", type: "uint256" },
        { name: "verifyingContract", type: "address" },
      ],
      PermitDetails: [
        { name: "token", type: "address" },
        { name: "amount", type: "uint160" },
        { name: "expiration", type: "uint48" },
        { name: "nonce", type: "uint48" },
      ],
      PermitSingle: [
        { name: "details", type: "PermitDetails" },
        { name: "spender", type: "address" },
        { name: "sigDeadline", type: "uint256" },
      ],
    },
    primaryType: "PermitSingle",
    domain: { name: "Permit2", chainId: 1, verifyingContract: PERMIT2 },
    message: {
      details: { token: USDC, amount: "1000000", expiration: "1700000000", nonce: "0" },
      spender: SPENDER,
      sigDeadline: "1700000000",
    },
  });

const permitBatchDoc = (): string =>
  JSON.stringify({
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "chainId", type: "uint256" },
        { name: "verifyingContract", type: "address" },
      ],
      PermitDetails: [
        { name: "token", type: "address" },
        { name: "amount", type: "uint160" },
        { name: "expiration", type: "uint48" },
        { name: "nonce", type: "uint48" },
      ],
      PermitBatch: [
        { name: "details", type: "PermitDetails[]" },
        { name: "spender", type: "address" },
        { name: "sigDeadline", type: "uint256" },
      ],
    },
    primaryType: "PermitBatch",
    domain: { name: "Permit2", chainId: 1, verifyingContract: PERMIT2 },
    message: {
      details: [{ token: USDC, amount: "1000000", expiration: "1700000000", nonce: "0" }],
      spender: SPENDER,
      sigDeadline: "1700000000",
    },
  });

const filt = {
  raw: (name: string): Uint8Array =>
    Uint8Array.from([name.length, ...Array.from(name, (c) => c.codePointAt(0) ?? 0), 1, 0x30]),
  joinToken: (join: number): Uint8Array => Uint8Array.from([join, 1, 0x30]),
  joinValue: (join: number): Uint8Array => Uint8Array.from([1, 0x41, join, 1, 0x30]),
};

const info = (count: number): Uint8Array =>
  Uint8Array.from([4, 0x55, 0x53, 0x44, 0x43, count, 1, 0x30]);

type FilterSpec = {
  readonly path: string;
  readonly kind: 0xfb | 0xfc | 0xfd | 0xfe | 0xff;
  readonly data: Uint8Array;
};

const typedFilters = (
  doc: string,
  filters: ReadonlyArray<FilterSpec>,
  overrides: Record<string, unknown> = {},
): LedgerTypedDataFilters => {
  const parsed = JSON.parse(doc) as {
    types: Record<string, ReadonlyArray<{ name: string; type: string }>>;
  };
  return {
    chainId: 1,
    verifyingContract: USDC,
    schemaHash: typedDataSchemaHash(parsed.types),
    info: info(filters.length),
    filters,
    ...overrides,
  };
};

const PERMIT_RAW_FILTER: FilterSpec = { path: "spender", kind: 0xff, data: filt.raw("Spender") };
const PERMIT2_RAW_FILTER: FilterSpec = { path: "spender", kind: 0xff, data: filt.raw("Spender") };

const PERMIT_FILTERS: ReadonlyArray<FilterSpec> = [
  PERMIT_RAW_FILTER,
  { path: "value", kind: 0xfe, data: filt.joinValue(0xff) },
  { path: "deadline", kind: 0xfc, data: filt.raw("Deadline") },
];

const PERMIT2_FILTERS: ReadonlyArray<FilterSpec> = [
  PERMIT2_RAW_FILTER,
  { path: "details.token", kind: 0xfd, data: filt.joinToken(0) },
  { path: "details.amount", kind: 0xfe, data: filt.joinValue(0) },
  { path: "details.expiration", kind: 0xfc, data: filt.raw("Expiry") },
];

const typedRequest = (doc: string): Extract<ChainSignRequest, { kind: "evm.typed-data" }> => ({
  kind: "evm.typed-data",
  network: "eip155:1",
  account: hd("evm.bip44"),
  typedData: doc,
});

const boundTyped = (
  doc: string,
  filters: ReadonlyArray<FilterSpec>,
  overrides: Record<string, unknown> = {},
  tokens: ReadonlyArray<Uint8Array> = [usdc],
  intent = evmIntent(),
) => {
  const request = typedRequest(doc);
  const typedData = typedFilters(doc, filters, {
    verifyingContract: (JSON.parse(doc) as { domain: { verifyingContract: string } }).domain
      .verifyingContract,
    ...overrides,
  });
  return bindLedger(request, planEvm(request, EVM_KEY), { tokens, typedData: [typedData] }, intent);
};

describe("bindLedger typed-data filtering", () => {
  it("binds a Permit with join-value 0xff to the verifying contract token", () => {
    const bound = boundTyped(permitDoc(), PERMIT_FILTERS);
    expect(bound?.typedData).toBeDefined();
    expect(bound?.tokens).toHaveLength(1);
    expect(bound?.tokens.at(0)).toBe(usdc);
    const request = typedRequest(permitDoc());
    expect(
      LEDGER_DRIVER.display(
        request,
        planEvm(request, EVM_KEY),
        pin,
        {
          tokens: [usdc],
          typedData: [typedFilters(permitDoc(), PERMIT_FILTERS)],
        },
        evmIntent(),
      ),
    ).toBe("clear");
  });

  it("binds Permit2 join-token 0 through the message value at details.token", () => {
    const bound = boundTyped(permit2Doc(), PERMIT2_FILTERS);
    expect(bound?.typedData).toBeDefined();
    expect(bound?.tokens.at(0)).toBe(usdc);
  });

  it("binds a raw-only filter set with no token requirement", () => {
    const bound = boundTyped(permitDoc(), [PERMIT_RAW_FILTER], {}, []);
    expect(bound?.typedData).toBeDefined();
    expect(bound?.tokens).toHaveLength(0);
  });

  it("drops every claim mutation", () => {
    expect(boundTyped(permitDoc(), PERMIT_FILTERS, { chainId: 2 })).toBeUndefined();
    expect(boundTyped(permitDoc(), PERMIT_FILTERS, { verifyingContract: USDT })).toBeUndefined();
    expect(boundTyped(permitDoc(), PERMIT_FILTERS, { schemaHash: "0".repeat(56) })).toBeUndefined();
    expect(boundTyped(permitDoc(USDC, 2), PERMIT_FILTERS)).toBeUndefined();
  });

  it("drops an info count mismatch and an out-of-bounds count byte", () => {
    expect(boundTyped(permitDoc(), PERMIT_FILTERS, { info: info(4) })).toBeUndefined();
    expect(boundTyped(permitDoc(), PERMIT_FILTERS, { info: new Uint8Array(0) })).toBeUndefined();
    expect(
      boundTyped(permitDoc(), PERMIT_FILTERS, { info: Uint8Array.from([4, 1, 2, 3]) }),
    ).toBeUndefined();
  });

  it("drops duplicate paths, unknown paths, struct leaves and array paths", () => {
    const dupe = [...PERMIT_FILTERS, PERMIT_RAW_FILTER];
    expect(boundTyped(permitDoc(), dupe, { info: info(4) })).toBeUndefined();
    expect(
      boundTyped(permitDoc(), [{ path: "missing", kind: 0xff, data: filt.raw("x") }]),
    ).toBeUndefined();
    expect(
      boundTyped(permit2Doc(), [{ path: "details", kind: 0xff, data: filt.raw("x") }]),
    ).toBeUndefined();
    expect(
      boundTyped(permitBatchDoc(), [
        { path: "details.token", kind: 0xfd, data: filt.joinToken(0) },
      ]),
    ).toBeUndefined();
  });

  it("drops malformed joins and missing join targets", () => {
    const emptyJoinToken: FilterSpec = {
      path: "details.token",
      kind: 0xfd,
      data: new Uint8Array(0),
    };
    expect(boundTyped(permit2Doc(), [PERMIT2_RAW_FILTER, emptyJoinToken])).toBeUndefined();
    const truncatedValue: FilterSpec = { path: "value", kind: 0xfe, data: Uint8Array.from([1]) };
    expect(boundTyped(permitDoc(), [truncatedValue])).toBeUndefined();
    const dangling: FilterSpec = { path: "value", kind: 0xfe, data: filt.joinValue(7) };
    expect(boundTyped(permitDoc(), [dangling])).toBeUndefined();
    const batchAmount: FilterSpec = { path: "details.amount", kind: 0xfe, data: filt.joinValue(0) };
    expect(boundTyped(permit2Doc(), [batchAmount], {}, [])).toBeUndefined();
  });

  it("drops a join-token filter on a non-address leaf", () => {
    const bad: FilterSpec = { path: "details.amount", kind: 0xfd, data: filt.joinToken(0) };
    const amount: FilterSpec = { path: "details.amount", kind: 0xfe, data: filt.joinValue(0) };
    expect(boundTyped(permit2Doc(), [bad, amount])).toBeUndefined();
  });

  it("drops wrong-token and table-mismatched join token descriptors", () => {
    expect(boundTyped(permitDoc(), PERMIT_FILTERS, {}, [usdt])).toBeUndefined();
    const badDecimals = mutated(usdc, 1 + 4 + 20 + 3, 7);
    expect(boundTyped(permitDoc(), PERMIT_FILTERS, {}, [badDecimals])).toBeUndefined();
    expect(boundTyped(permitDoc(), PERMIT_FILTERS, {}, [])).toBeUndefined();
    expect(boundTyped(permitDoc(), PERMIT_FILTERS, {}, [usdc, usdc])).toBeUndefined();
  });

  it("does not bind without typedData descriptors and stays blind", () => {
    const request = typedRequest(permitDoc());
    expect(
      bindLedger(request, planEvm(request, EVM_KEY), { tokens: [usdc] }, evmIntent()),
    ).toBeUndefined();
    expect(
      LEDGER_DRIVER.display(request, planEvm(request, EVM_KEY), pin, undefined, evmIntent()),
    ).toBe("blind");
  });
});

/* A reactive fake for typed-data filtering: token info answers one byte, SIGN answers the
   signature, everything else an empty 9000 — the scripted fake cannot know which step index a
   token lands on. */
const filteringFake = () => {
  const sent: string[] = [];
  const link = {
    exchange: async (request: {
      readonly kind: string;
      readonly data?: Uint8Array;
    }): Promise<{ readonly kind: "message"; readonly data: Uint8Array }> => {
      const apdu = hex(request.data ?? new Uint8Array(0));
      sent.push(apdu);
      if (apdu === "b001000000") {
        return { kind: "message", data: unhex(ok("0108457468657265756d06312e32342e3000")) };
      }
      if (apdu.startsWith("e006")) {
        return { kind: "message", data: unhex(ok("01011800")) };
      }
      if (apdu.startsWith("e00a")) {
        return { kind: "message", data: unhex(ok("00")) };
      }
      if (apdu.startsWith("e00c") || apdu === "e004000200") {
        return { kind: "message", data: unhex(ok(`00${"11".repeat(64)}`)) };
      }
      return { kind: "message", data: unhex(ok("")) };
    },
  };
  return { link: link as never, sent };
};

const typedContext = (
  doc: string,
  descriptors: LedgerDescriptors | undefined,
  displayOverride?: "clear" | "blind",
  intent = evmIntent(),
): SignContext => {
  const request = typedRequest(doc);
  const stage = planEvm(request, EVM_KEY);
  const shown = LEDGER_DRIVER.display(request, stage, pin, descriptors, intent);
  return {
    request,
    stage,
    pin,
    display: displayOverride ?? (shown === "unsupported" ? "blind" : shown),
    intent,
    random: (length) => new Uint8Array(length).fill(0x42),
    ...(descriptors === undefined ? {} : { descriptors }),
  };
};

const permitDescriptors = (
  doc = permitDoc(),
  filters: ReadonlyArray<FilterSpec> = PERMIT_FILTERS,
): LedgerDescriptors => {
  const parsed = JSON.parse(doc) as {
    types: Record<string, ReadonlyArray<{ name: string; type: string }>>;
    domain: { verifyingContract: string };
  };
  return {
    tokens: [usdc],
    typedData: [
      {
        chainId: 1,
        verifyingContract: parsed.domain.verifyingContract,
        schemaHash: typedDataSchemaHash(parsed.types),
        info: info(filters.length),
        filters,
      },
    ],
  };
};

describe("ledger typed-data filtering driver path", () => {
  it("Permit: activation, info, token before the value filter, no configuration read", async () => {
    const context = typedContext(permitDoc(), permitDescriptors());
    expect(context.display).toBe("clear");
    const fake = filteringFake();
    const [signature] = await LEDGER_DRIVER.sign(fake.link, context);
    expect(signature).toStrictEqual(unhex("11".repeat(64)));
    const at = (prefix: string): number => fake.sent.findIndex((apdu) => apdu.startsWith(prefix));
    expect(at("e01e0000")).toBeGreaterThan(-1);
    expect(at("e01e000f")).toBeGreaterThan(at("e01e0000"));
    const tokenAt = at("e00a0000");
    const valueFilterAt = at("e01e00fe");
    expect(tokenAt).toBeGreaterThan(at("e01e000f"));
    expect(valueFilterAt).toBe(tokenAt + 1);
    expect(fake.sent.some((apdu) => apdu.startsWith("e0060000"))).toBe(false);
    expect(at("e00c0001")).toBe(fake.sent.length - 1);
  });

  it("Permit2: token info immediately before details.token's join-token filter", async () => {
    const context = typedContext(permit2Doc(), permitDescriptors(permit2Doc(), PERMIT2_FILTERS));
    expect(context.display).toBe("clear");
    const fake = filteringFake();
    await LEDGER_DRIVER.sign(fake.link, context);
    const tokenAt = fake.sent.findIndex((apdu) => apdu.startsWith("e00a0000"));
    const joinTokenAt = fake.sent.findIndex((apdu) => apdu.startsWith("e01e00fd"));
    expect(joinTokenAt).toBe(tokenAt + 1);
    expect(fake.sent.filter((apdu) => apdu.startsWith("e00a0000"))).toHaveLength(1);
  });

  it("the stream carries no filtering APDU without descriptors", async () => {
    const context = typedContext(permitDoc(), undefined);
    expect(context.display).toBe("blind");
    const fake = filteringFake();
    await LEDGER_DRIVER.sign(fake.link, context);
    expect(fake.sent.some((apdu) => apdu.startsWith("e01e"))).toBe(false);
    expect(fake.sent.some((apdu) => apdu.startsWith("e00a"))).toBe(false);
    expect(fake.sent[1]?.startsWith("e0060000")).toBe(true);
  });

  it("fails integrity when the prompt was clear but the typed-data binding vanished", async () => {
    const context = typedContext(permitDoc(), undefined, "clear");
    const fake = filteringFake();
    await expect(code(async () => LEDGER_DRIVER.sign(fake.link, context))).resolves.toBe(
      "integrity",
    );
    expect(fake.sent.some((apdu) => apdu.startsWith("e01e"))).toBe(false);
  });

  it("a filter path the walk never reaches refuses before any app APDU", async () => {
    const request = typedRequest(permitDoc());
    const stage = planEvm(request, EVM_KEY);
    const descriptors = permitDescriptors();
    const candidate = descriptors.typedData?.[0];
    if (candidate === undefined) {
      throw new Error("missing typedData");
    }
    const broken: LedgerDescriptors = {
      tokens: [usdc],
      typedData: [{ ...candidate, filters: [{ path: "never", kind: 0xff, data: filt.raw("x") }] }],
    };
    expect(bindLedger(request, stage, broken, evmIntent())).toBeUndefined();
  });

  it("ethSignTypedData refuses a binding whose filter the walk never places, before any APDU", async () => {
    const request = typedRequest(permitDoc());
    const { json } = parseTypedData(request.typedData);
    const descriptors = permitDescriptors();
    const typedData = descriptors.typedData?.[0];
    if (typedData === undefined) {
      throw new Error("missing typedData");
    }
    let apdus = 0;
    const counting = async (): Promise<Uint8Array> => {
      apdus += 1;
      return unhex(ok(""));
    };
    await expect(
      ethSignTypedData(counting, ETH_PATH, json, {
        tokens: [usdc],
        typedData: { ...typedData, filters: [{ path: "never", kind: 0xff, data: filt.raw("x") }] },
        joinTokens: [],
      }),
    ).rejects.toThrow("never impl'd");
    expect(apdus).toBe(0);
  });
});

describe("descriptor intent gate and typed-data candidates", () => {
  const blindIntent = { ...evmIntent(), blind: "token-function" as const };
  const opaqueIntent = { ...evmIntent(), verifiability: "opaque" as const };

  it("a blind or opaque intent binds no ERC-20 token descriptor", () => {
    expect(boundCase(evmTxRequest(), USDC_ONLY, blindIntent)).toBeUndefined();
    expect(boundCase(evmTxRequest(), USDC_ONLY, opaqueIntent)).toBeUndefined();
  });

  it("a blind or opaque intent binds no typed-data candidate", () => {
    expect(boundTyped(permitDoc(), PERMIT_FILTERS, {}, [usdc], blindIntent)).toBeUndefined();
    expect(boundTyped(permitDoc(), PERMIT_FILTERS, {}, [usdc], opaqueIntent)).toBeUndefined();
  });

  it("a token the intent does not name never binds", () => {
    expect(boundCase(evmTxRequest(), USDC_ONLY, evmIntent(USDT))).toBeUndefined();
    expect(boundTyped(permitDoc(), PERMIT_FILTERS, {}, [usdc], evmIntent(USDT))).toBeUndefined();
  });

  it("exactly one binding candidate wins; ambiguity never binds", () => {
    const good = typedFilters(permitDoc(), PERMIT_FILTERS, { verifyingContract: USDC });
    const wrongChain = { ...good, chainId: 2 };
    const request = typedRequest(permitDoc());
    const bind = (typedData: ReadonlyArray<LedgerTypedDataFilters>) =>
      bindLedger(request, planEvm(request, EVM_KEY), { tokens: [usdc], typedData }, evmIntent());
    expect(bind([wrongChain, good])?.typedData).toBe(good);
    expect(bind([good, { ...good }])).toBeUndefined();
    expect(bind([wrongChain])).toBeUndefined();
  });

  it("a trusted-name filter requires an address leaf", () => {
    const trusted: FilterSpec = { path: "spender", kind: 0xfb, data: filt.raw("Spender") };
    expect(boundTyped(permitDoc(), [trusted], {}, [])?.typedData).toBeDefined();
    const notAddress: FilterSpec = { path: "value", kind: 0xfb, data: filt.raw("Value") };
    expect(boundTyped(permitDoc(), [notAddress], {}, [])).toBeUndefined();
  });

  it("places a trusted-name filter immediately before its field implementation", async () => {
    const trusted: FilterSpec = { path: "spender", kind: 0xfb, data: filt.raw("Spender") };
    const context = typedContext(permitDoc(), permitDescriptors(permitDoc(), [trusted]));
    expect(context.display).toBe("clear");
    const fake = filteringFake();
    await LEDGER_DRIVER.sign(fake.link, context);
    const at = fake.sent.findIndex((apdu) => apdu.startsWith("e01e00fb"));
    expect(at).toBeGreaterThan(-1);
    expect(fake.sent[at + 1]?.startsWith("e01c00ff")).toBe(true);
  });
});

/* Strict DER TLV builders for synthetic generic-calldata descriptors. Signatures are dummy bytes:
   binding is the kernel's only concern here; the device verifies them. */
const cat = (...parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

const derComponent = (value: number): Uint8Array => {
  if (value < 0x80) {
    return Uint8Array.of(value);
  }
  const bytes: number[] = [];
  for (let rest = value; rest > 0; rest = Math.floor(rest / 256)) {
    bytes.unshift(rest % 256);
  }
  return Uint8Array.of(0x80 + bytes.length, ...bytes);
};

const tlv = (tag: number, value: Uint8Array): Uint8Array =>
  cat(derComponent(tag), derComponent(value.length), value);

type TlvEntry = { readonly tag: number; readonly value: Uint8Array };
const entry = (tag: number, value: ReadonlyArray<number> | Uint8Array): TlvEntry => ({
  tag,
  value: value instanceof Uint8Array ? value : Uint8Array.from(value),
});
const encodeTlvs = (entries: ReadonlyArray<TlvEntry>): Uint8Array =>
  cat(...entries.map(({ tag, value }) => tlv(tag, value)));

const be = (value: number, length = 0): Uint8Array => {
  const bytes: number[] = [];
  for (let rest = value; rest > 0; rest = Math.floor(rest / 256)) {
    bytes.unshift(rest % 256);
  }
  while (bytes.length < length) {
    bytes.unshift(0);
  }
  return Uint8Array.from(bytes);
};

const PERMIT2_APPROVE_DATA = `0x87517c45${word(USDC.slice(2))}${word(SPENDER.slice(2))}${word("a")}${word("b")}`;
const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";

const infoEntries = (contract = PERMIT2, selector = "87517c45", chainId = 1): TlvEntry[] => [
  entry(0x00, [0x01]),
  entry(0x01, be(chainId)),
  entry(0x02, unhex(contract.slice(2))),
  entry(0x03, unhex(selector)),
  entry(0x04, new Uint8Array(32).fill(4)),
  entry(0xff, [0x30]),
];

const fieldEntries = (paramType = 0x02): TlvEntry[] => [
  entry(0x00, [0x01]),
  entry(0x02, [paramType]),
];

const permit2Request = (): ReturnType<typeof evmTxRequest> =>
  evmTxRequest(PERMIT2_APPROVE_DATA, PERMIT2);

const permit2Intent = (request: ReturnType<typeof evmTxRequest>) =>
  decodeEvm(request, evmAddressFromPublicKey(EVM_KEY.publicKey));

type CalldataCase = {
  readonly request: ReturnType<typeof evmTxRequest>;
  readonly intent: Parameters<typeof bindLedger>[3];
  readonly info: Uint8Array;
  readonly fields: ReadonlyArray<Uint8Array>;
  readonly tokens: ReadonlyArray<Uint8Array>;
};

const calldataCase = (
  mutate: (base: CalldataCase) => CalldataCase = (base) => base,
): ReturnType<typeof bindLedger> => {
  const request = permit2Request();
  const base: CalldataCase = {
    request,
    intent: permit2Intent(request),
    info: encodeTlvs(infoEntries()),
    fields: [encodeTlvs(fieldEntries())],
    tokens: [usdc],
  };
  const c = mutate(base);
  const calldata: LedgerCalldataDescriptor = {
    certificate: new Uint8Array(16).fill(7),
    info: c.info,
    fields: c.fields,
  };
  return bindLedger(
    c.request,
    planEvm(c.request, EVM_KEY),
    { tokens: c.tokens, calldata },
    c.intent,
  );
};

describe("bindLedger generic calldata", () => {
  it("binds a Permit2 approve descriptor decoded through the real EVM intent path", () => {
    const request = permit2Request();
    const intent = permit2Intent(request);
    expect(intent.blind).toBeUndefined();
    expect(intent.verifiability).not.toBe("opaque");
    expect(intent.approvals[0]?.kind).toBe("allowance");
    const bound = calldataCase();
    expect(bound?.calldata).toBeDefined();
    expect(bound?.tokens).toStrictEqual([usdc]);
    expect(
      LEDGER_DRIVER.display(
        request,
        planEvm(request, EVM_KEY),
        pin,
        {
          tokens: [usdc],
          calldata: {
            certificate: new Uint8Array(16),
            info: encodeTlvs(infoEntries()),
            fields: [encodeTlvs(fieldEntries())],
          },
        },
        intent,
      ),
    ).toBe("clear");
  });

  it("accepts unknown info and field tags as the device's business", () => {
    const bound = calldataCase((base) => ({
      ...base,
      info: encodeTlvs([...infoEntries(), entry(0x20, [1, 2, 3])]),
      fields: [encodeTlvs([...fieldEntries(), entry(0x21, [1])])],
    }));
    expect(bound?.calldata).toBeDefined();
  });

  it("drops every TRANSACTION_INFO guard mutation", () => {
    const replace = (base: CalldataCase, entries: ReadonlyArray<TlvEntry>): CalldataCase => ({
      ...base,
      info: encodeTlvs(entries),
    });
    const canonical = infoEntries();
    const cases: ReadonlyArray<[string, (base: CalldataCase) => CalldataCase]> = [
      ["version byte", (base) => replace(base, [entry(0x00, [0x02]), ...canonical.slice(1)])],
      ["chain id value", (base) => replace(base, infoEntries(PERMIT2, "87517c45", 2))],
      [
        "chain id over eight bytes",
        (base) =>
          replace(base, [
            canonical[0] ?? entry(0, [1]),
            entry(0x01, new Uint8Array(9).fill(1)),
            ...canonical.slice(2),
          ]),
      ],
      ["contract", (base) => replace(base, infoEntries(USDC))],
      ["selector", (base) => replace(base, infoEntries(PERMIT2, "2e1a7d4d"))],
      [
        "missing fields hash",
        (base) =>
          replace(
            base,
            canonical.filter(({ tag }) => tag !== 0x04),
          ),
      ],
      [
        "missing signature",
        (base) =>
          replace(
            base,
            canonical.filter(({ tag }) => tag !== 0xff),
          ),
      ],
      [
        "empty signature",
        (base) =>
          replace(
            base,
            canonical.map((e) => (e.tag === 0xff ? entry(0xff, []) : e)),
          ),
      ],
      ["duplicate tag", (base) => replace(base, [canonical[0] ?? entry(0, [1]), ...canonical])],
      ["domain separator tag", (base) => replace(base, [...canonical, entry(0x0b, [1])])],
    ];
    for (const [, mutate] of cases) {
      expect(calldataCase(mutate)).toBeUndefined();
    }
    const truncated = encodeTlvs(canonical).slice(0, -1);
    expect(calldataCase((base) => ({ ...base, info: truncated }))).toBeUndefined();
    expect(
      calldataCase((base) => ({ ...base, info: cat(encodeTlvs(canonical), Uint8Array.of(0)) })),
    ).toBeUndefined();
  });

  it("drops every FIELD guard mutation", () => {
    const canonical = fieldEntries();
    const withField =
      (entries: ReadonlyArray<TlvEntry>) =>
      (base: CalldataCase): CalldataCase => ({
        ...base,
        fields: [encodeTlvs(entries)],
      });
    const cases: ReadonlyArray<[string, (base: CalldataCase) => CalldataCase]> = [
      ["version byte", withField([entry(0x00, [0x02]), ...canonical.slice(1)])],
      ["missing param type", withField(canonical.filter(({ tag }) => tag !== 0x02))],
      [
        "duplicate param type",
        withField([...canonical, entry(0x02, [canonical[1]?.value[0] ?? 0x02])]),
      ],
      ["missing version", withField(canonical.filter(({ tag }) => tag !== 0x00))],
      ["duplicate version", withField([canonical[0] ?? entry(0, [1]), ...canonical])],
    ];
    for (const [, mutate] of cases) {
      expect(calldataCase(mutate)).toBeUndefined();
    }
    for (const paramType of [0x03, 0x07, 0x09, 0x0b, 0x0c]) {
      expect(calldataCase(withField(fieldEntries(paramType)))).toBeUndefined();
    }
    expect(
      calldataCase((base) => ({ ...base, fields: [encodeTlvs(canonical).slice(0, -1)] })),
    ).toBeUndefined();
  });

  it("drops the descriptor for a blind or opaque intent and never binds eip7702", () => {
    const blind = { ...permit2Intent(permit2Request()), blind: "token-function" as const };
    const opaque = { ...permit2Intent(permit2Request()), verifiability: "opaque" as const };
    expect(calldataCase((base) => ({ ...base, intent: blind }))).toBeUndefined();
    expect(calldataCase((base) => ({ ...base, intent: opaque }))).toBeUndefined();
    expect(
      calldataCase((base) => ({
        ...base,
        request: evmTxRequest(PERMIT2_APPROVE_DATA, PERMIT2, "0x0", "eip155:1", "eip7702"),
      })),
    ).toBeUndefined();
  });

  it("forwards only exactly-one offered payloads for token contracts the intent names", () => {
    const unnamed = testIntent({
      outflows: [
        {
          to: SPENDER,
          amount: { asset: USDT, amount: "1" },
          verified: true,
        },
      ],
    });
    const noNamed = calldataCase((base) => ({ ...base, intent: unnamed }));
    expect(noNamed?.calldata).toBeDefined();
    expect(noNamed?.tokens).toStrictEqual([]);
    expect(calldataCase((base) => ({ ...base, tokens: [usdt] }))?.tokens).toStrictEqual([]);
    expect(calldataCase((base) => ({ ...base, tokens: [usdc, usdc] }))?.tokens).toStrictEqual([]);
  });

  it("does not bind a WETH withdraw descriptor to another contract or malformed network", () => {
    const withdrawData = `0x2e1a7d4d${word("a")}`;
    const request = evmTxRequest(withdrawData, WETH);
    const info = encodeTlvs(infoEntries(WETH, "2e1a7d4d"));
    const calldata: LedgerCalldataDescriptor = {
      certificate: new Uint8Array(16),
      info,
      fields: [encodeTlvs(fieldEntries(0x01))],
    };
    const intent = decodeEvm(request, evmAddressFromPublicKey(EVM_KEY.publicKey));
    expect(
      bindLedger(request, planEvm(request, EVM_KEY), { calldata }, intent)?.calldata,
    ).toBeDefined();
    expect(
      bindLedger(
        evmTxRequest(withdrawData, WETH, "0x0", "eip155:8453"),
        planEvm(request, EVM_KEY),
        { calldata },
        intent,
      ),
    ).toBeUndefined();
  });
});

describe("ledger generic-calldata APDU stream", () => {
  const apdu = (cla: number, ins: number, p1: number, p2: number, data: Uint8Array): string =>
    hex(cat(Uint8Array.of(cla, ins, p1, p2, data.length), data));

  const gcsApdus = (ins: number, struct: Uint8Array): string[] => {
    const framed = cat(be(struct.length, 2), struct);
    const out: string[] = [];
    for (let at = 0; at < framed.length; at += 255) {
      out.push(apdu(0xe0, ins, at === 0 ? 1 : 0, 0, framed.subarray(at, at + 255)));
    }
    return out;
  };

  const storeApdus = (request: ReturnType<typeof evmTxRequest>): string[] => {
    const payload = cat(encodePath(ETH_PATH, 10), evmSigningPreimage(request.tx));
    const out: string[] = [];
    for (let at = 0; at < payload.length; at += 255) {
      out.push(apdu(0xe0, 0x04, at === 0 ? 0 : 0x80, 1, payload.subarray(at, at + 255)));
    }
    return out;
  };

  const streamCase = (info: Uint8Array) => {
    const request = permit2Request();
    const field = encodeTlvs(fieldEntries());
    const certificate = new Uint8Array(16).fill(7);
    return {
      request,
      field,
      certificate,
      binding: {
        tokens: [usdc],
        calldata: { certificate, info, fields: [field] },
      },
    };
  };

  const exchangeFake = (refusePrefix?: string) => {
    const sent: string[] = [];
    const exchange = async (bytes: Uint8Array): Promise<Uint8Array> => {
      const text = hex(bytes);
      sent.push(text);
      if (refusePrefix !== undefined && text.startsWith(refusePrefix)) {
        return unhex("6a80");
      }
      if (text === "e004000200") {
        return unhex(ok(`00${"11".repeat(64)}`));
      }
      if (text.startsWith("e00a")) {
        return unhex(ok("00"));
      }
      return unhex(ok(""));
    };
    return { exchange, sent };
  };

  it("sends store-only SIGN, certificate, chunked info, tokens, fields and SIGN start in order", async () => {
    const longInfo = encodeTlvs([...infoEntries(), entry(0x20, new Uint8Array(280).fill(9))]);
    const { request, field, certificate, binding } = streamCase(longInfo);
    const fake = exchangeFake();
    const signature = await ethSignCalldataTransaction(
      fake.exchange,
      ETH_PATH,
      evmSigningPreimage(request.tx),
      binding,
    );
    expect(signature).toStrictEqual(unhex("11".repeat(64)));
    expect(fake.sent).toStrictEqual([
      ...storeApdus(request),
      apdu(0xb0, 0x06, 0x0b, 0x00, certificate),
      ...gcsApdus(0x26, longInfo),
      apdu(0xe0, 0x0a, 0, 0, usdc),
      ...gcsApdus(0x28, field),
      "e004000200",
    ]);
    expect(longInfo.length).toBeGreaterThan(253);
    expect(fake.sent.filter((x) => x.startsWith("e0260100"))).toHaveLength(1);
    expect(fake.sent.filter((x) => x.startsWith("e0260000"))).toHaveLength(1);
  });

  it("a refused OPERATION INFO fails the operation before SIGN start", async () => {
    const { request, binding } = streamCase(encodeTlvs(infoEntries()));
    const fake = exchangeFake("e026");
    await expect(
      code(async () =>
        ethSignCalldataTransaction(
          fake.exchange,
          ETH_PATH,
          evmSigningPreimage(request.tx),
          binding,
        ),
      ),
    ).resolves.toBe("device-fault");
    expect(fake.sent.some((x) => x === "e004000200")).toBe(false);
  });

  it("the driver uses the calldata flow without a configuration read", async () => {
    const request = permit2Request();
    const info = encodeTlvs(infoEntries());
    const descriptors: LedgerDescriptors = {
      tokens: [usdc],
      calldata: {
        certificate: new Uint8Array(16),
        info,
        fields: [encodeTlvs(fieldEntries())],
      },
    };
    const intent = permit2Intent(request);
    const context = planAndContext(request, descriptors, undefined, intent);
    expect(context.display).toBe("clear");
    const fake = filteringFake();
    const [signature] = await LEDGER_DRIVER.sign(fake.link, context);
    expect(signature).toStrictEqual(unhex("11".repeat(64)));
    expect(fake.sent.some((x) => x.startsWith("e0060000"))).toBe(false);
    expect(fake.sent.findIndex((x) => x.startsWith("b0060b00"))).toBeGreaterThan(-1);
    expect(fake.sent.at(-1)).toBe("e004000200");
  });
});
