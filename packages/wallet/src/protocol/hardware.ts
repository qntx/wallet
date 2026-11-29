/**
 * The hardware-signer method table and wire types. `hardware.begin` starts one device operation —
 * pair, accounts, sign or verify-address — and runs it until the device needs a host exchange;
 * `hardware.step` answers the pending exchange and runs to the next one; `hardware.cancel` drops
 * the operation. One operation at a time: a new `begin` discards the previous one.
 *
 * The kernel produces logical requests and parses the answers; the host only moves the frames — a
 * QR payload is a UR type plus CBOR, `message` is one logical message on a byte pipe, `compare`
 * asks the user to check an address on the device itself. Everything a device returns is untrusted
 * and re-validated in the kernel.
 */
import type { HardwareDevice, WalletInfo } from "../types.ts";
import type { ChainAccount, ChainSignRequest, ChainSignResult, ChainTemplate } from "./chains.ts";
import { caip2, chainAccount, signRequest, signResult, template } from "./chains.ts";
import type { MethodSpec, VerifyFactor } from "./core.ts";
import { groupIndex, hardwareDevice, verifier, walletId, walletInfo } from "./core.ts";
import type { NullValue, Validator } from "./validate.ts";
import { arr, bool, bytes, int, literal, nullValue, obj, opt, str, union } from "./validate.ts";

export type { HardwareDevice } from "../types.ts";

export type QrPayload = { readonly type: string; readonly cbor: Uint8Array };

export type DeviceRequest =
  | { readonly kind: "qr"; readonly show?: QrPayload; readonly scan: ReadonlyArray<string> }
  | { readonly kind: "message"; readonly data: Uint8Array }
  | { readonly kind: "compare"; readonly address: string; readonly path: string };

export type DeviceResponse =
  | { readonly kind: "qr"; readonly ur: QrPayload }
  | { readonly kind: "message"; readonly data: Uint8Array }
  | { readonly kind: "compare"; readonly matched: boolean };

export type DeviceDisplay = "clear" | "blind";

/**
 * Vendor-signed Ledger clear-signing descriptors the host fetched (Ledger's CAL or a bundle).
 * Public and hostile: the kernel forwards only what binds to the request it decoded, and the device
 * verifies every signature.
 */
export type LedgerTypedDataFilters = {
  /** Binding claims the kernel checks; the device re-derives them inside every signature. */
  readonly chainId: number;
  readonly verifyingContract: string;
  readonly schemaHash: string;
  /** `E0 1E 00 0F` data. */
  readonly info: Uint8Array;
  readonly filters: ReadonlyArray<{
    readonly path: string;
    readonly kind: 0xfb | 0xfc | 0xfd | 0xfe | 0xff;
    readonly data: Uint8Array;
  }>;
};

/** A generic-calldata clear-signing descriptor: certificate, TRANSACTION_INFO and FIELD TLVs. */
export type LedgerCalldataDescriptor = {
  /** `B0 06 0B 00` data. */
  readonly certificate: Uint8Array;
  /** `E0 26` TRANSACTION_INFO TLV, signature included. */
  readonly info: Uint8Array;
  /** `E0 28` FIELD TLVs in display order. */
  readonly fields: ReadonlyArray<Uint8Array>;
};

export type LedgerDescriptors = {
  /** PROVIDE ERC 20 TOKEN INFORMATION legacy payloads (`E0 0A 00 00` data). */
  readonly tokens?: ReadonlyArray<Uint8Array>;
  /** EIP-712 V1 filtering candidates (`E0 1E`) for one typed-data document. */
  readonly typedData?: ReadonlyArray<LedgerTypedDataFilters>;
  /** Generic calldata descriptor offered for one transaction. */
  readonly calldata?: LedgerCalldataDescriptor;
};

/** The host transport for one device operation. */
export type DeviceIo = {
  /**
   * Carries one kernel-produced exchange: show `request.show` / send `request.data`, then resolve
   * with what the device answered. Rejecting aborts the operation.
   */
  readonly exchange: (
    request: DeviceRequest,
    context: { readonly device: HardwareDevice; readonly display?: DeviceDisplay },
  ) => Promise<DeviceResponse>;
};

export type HardwareOperation =
  | { readonly kind: "pair"; readonly device: HardwareDevice }
  | {
      readonly kind: "accounts";
      readonly walletId: string;
      readonly groupIndex: number;
      readonly templates: ReadonlyArray<ChainTemplate>;
      readonly network: string;
    }
  | {
      readonly kind: "sign";
      readonly request: ChainSignRequest;
      /**
       * Acknowledge sending to a key the device never confirmed on-screen — the prompt shows a
       * danger row for the output. Absent, such a send refuses with `approval-required`.
       */
      readonly acknowledgeUnconfirmed?: true;
      readonly descriptors?: LedgerDescriptors;
    }
  | {
      readonly kind: "verify-address";
      readonly walletId: string;
      readonly groupIndex: number;
      readonly template: ChainTemplate;
      readonly network: string;
      /** The Bitcoin receive-address index; meaningful only for btc.* templates. */
      readonly index?: number;
    };

export type HardwareResult =
  | { readonly kind: "pair"; readonly wallet: WalletInfo }
  | { readonly kind: "accounts"; readonly accounts: ReadonlyArray<ChainAccount> }
  | { readonly kind: "sign"; readonly result: ChainSignResult }
  | {
      readonly kind: "verify-address";
      readonly address: string;
      readonly method: "device" | "compare";
    };

export type HardwareStep =
  | {
      readonly kind: "exchange";
      readonly device: HardwareDevice;
      readonly request: DeviceRequest;
      readonly display?: DeviceDisplay;
    }
  | { readonly kind: "done"; readonly result: HardwareResult };

const UR_TYPE = /^[a-z0-9-]{1,64}$/;
const DERIVATION_PATH = /^m(\/[0-9]+'?){1,10}$/;

const qrPayload: Validator<QrPayload> = obj({
  type: str(64, UR_TYPE),
  cbor: bytes(1, 262_144),
});

const deviceRequest: Validator<DeviceRequest> = union(
  obj({ kind: literal("qr"), show: opt(qrPayload), scan: arr(str(64, UR_TYPE), 4, 1) }),
  obj({ kind: literal("message"), data: bytes(1, 65_536) }),
  obj({
    kind: literal("compare"),
    address: str(128, /^.+$/),
    path: str(128, DERIVATION_PATH),
  }),
);

const deviceResponse: Validator<DeviceResponse> = union(
  obj({ kind: literal("qr"), ur: qrPayload }),
  obj({ kind: literal("message"), data: bytes(1, 65_536) }),
  obj({ kind: literal("compare"), matched: bool }),
);

const deviceDisplay: Validator<DeviceDisplay> = union(literal("clear"), literal("blind"));

/* Legacy token descriptor: u8 ticker length ‖ ticker ‖ address[20] ‖ decimals u32be ‖ chainId
   u32be ‖ strict DER secp256k1 signature. The app's ticker buffer is MAX_TICKER_LEN 51 including
   its NUL, so a payload is 38..151 bytes. */
/* Filtering payloads per doc/apdu.md "EIP712 FILTERING": info = u8 n ‖ name[n] ‖ u8 filtersCount
   ‖ u8 sigLen ‖ sig; raw/datetime = u8 n ‖ name ‖ u8 sigLen ‖ sig; join-token = u8 join ‖ u8
   sigLen ‖ sig; join-value = u8 n ‖ name ‖ u8 join ‖ u8 sigLen ‖ sig. Names ≤ 255, DER sig ≤ 72. */
const FILTER_PATH = /^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*)*$/;
const ledgerTypedDataFilters: Validator<LedgerTypedDataFilters> = obj({
  chainId: int(0, 0xffffffff),
  verifyingContract: str(42, /^0x[0-9a-fA-F]{40}$/),
  schemaHash: str(56, /^[0-9a-f]{56}$/),
  info: bytes(5, 330),
  filters: arr(
    obj({
      path: str(255, FILTER_PATH),
      kind: union(literal(0xfb), literal(0xfc), literal(0xfd), literal(0xfe), literal(0xff)),
      data: bytes(3, 330),
    }),
    32,
    1,
  ),
});

const ledgerCalldataDescriptor: Validator<LedgerCalldataDescriptor> = obj({
  certificate: bytes(16, 255),
  info: bytes(8, 1024),
  fields: arr(bytes(4, 1024), 32, 1),
});

const ledgerDescriptors: Validator<LedgerDescriptors> = obj({
  tokens: opt(arr(bytes(38, 151), 16)),
  typedData: opt(arr(ledgerTypedDataFilters, 8, 1)),
  calldata: opt(ledgerCalldataDescriptor),
});

const hardwareOperation: Validator<HardwareOperation> = union(
  obj({ kind: literal("pair"), device: hardwareDevice }),
  obj({
    kind: literal("accounts"),
    walletId,
    groupIndex,
    templates: arr(template, 7, 1),
    network: caip2,
  }),
  obj({
    kind: literal("sign"),
    request: signRequest,
    acknowledgeUnconfirmed: opt(literal(true)),
    descriptors: opt(ledgerDescriptors),
  }),
  obj({
    kind: literal("verify-address"),
    walletId,
    groupIndex,
    template,
    network: caip2,
    index: opt(int(0, 0x7fffffff)),
  }),
);

const hardwareResult: Validator<HardwareResult> = union(
  obj({ kind: literal("pair"), wallet: walletInfo }),
  obj({ kind: literal("accounts"), accounts: arr(chainAccount, 64) }),
  obj({ kind: literal("sign"), result: signResult }),
  obj({
    kind: literal("verify-address"),
    address: str(128, /^.+$/),
    method: union(literal("device"), literal("compare")),
  }),
);

const hardwareStep: Validator<HardwareStep> = union(
  obj({
    kind: literal("exchange"),
    device: hardwareDevice,
    request: deviceRequest,
    display: opt(deviceDisplay),
  }),
  obj({ kind: literal("done"), result: hardwareResult }),
);

const opId: Validator<string> = str(32, /^[0-9a-f]{32}$/);

export const HARDWARE_METHODS: {
  readonly "hardware.begin": MethodSpec<
    { readonly op: HardwareOperation; readonly verify?: VerifyFactor },
    { readonly opId: string; readonly step: HardwareStep }
  >;
  readonly "hardware.step": MethodSpec<
    { readonly opId: string; readonly response: DeviceResponse },
    HardwareStep
  >;
  readonly "hardware.cancel": MethodSpec<{ readonly opId: string }, NullValue>;
} = {
  "hardware.begin": {
    session: true,
    presence: true,
    params: obj({ op: hardwareOperation, verify: opt(verifier) }),
    result: obj({ opId, step: hardwareStep }),
  },
  "hardware.step": {
    session: true,
    presence: true,
    params: obj({ opId, response: deviceResponse }),
    result: hardwareStep,
  },
  "hardware.cancel": {
    session: true,
    presence: false,
    params: obj({ opId }),
    result: nullValue,
  },
};
