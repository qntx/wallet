/**
 * The Polymarket relayer (`relayer-v2.polymarket.com`) — deposit-wallet deploys and gasless WALLET
 * batches. Submissions go through the host's authenticated `builder.submit` callback so no
 * `POLY_BUILDER_*` header or secret ever enters the client; confirmation is the unauthenticated
 * `GET /transaction` poll on the injected timer.
 *
 * A lost submit (timeout/network/5xx) is never re-sent — the caller's step stays resumable and
 * reconcile re-reads the facts (`/deployed`, `/v2/approvals`). A `STATE_CONFIRMED` answer whose
 * `proxyAddress` disagrees with our own CREATE2 derivation is refused (`unavailable`): the
 * relayer's address is never adopted over ours.
 */
import type { SetTimer } from "../spi.ts";
import {
  DEPOSIT_WALLET_FACTORY,
  EXCHANGE_CHAIN_ID,
  MAX_FEE_RATE_BPS,
  RELAYER_HOST,
} from "./constants.ts";
import { PolymarketError } from "./errors.ts";
import { REQUEST_TIMEOUT_MS } from "./http.ts";
import type { PolymarketHttp } from "./http.ts";
import { relayerSubmitResponse, relayerTransactions } from "./schemas.ts";
import { PRODUCTION_VENUE } from "./venue.ts";
import type { PolymarketVenue } from "./venue.ts";

/** `/transaction` is polled every 2 s for up to 120 s (docs trading/wallets-auth.md §Deploy). */
const POLL_MS = 2000;
const POLL_TIMEOUT_MS = 120_000;

/** The relayer's stale-nonce refusal (SDK `Ts()` — research.md §1). */
const NONCE_MISMATCH = /batch nonce\s+\d+\s+does not match on-chain nonce\s+\d+/i;

const FORBIDDEN_BUILDER_KEYS = new Set([
  "sign",
  "headers",
  "builderheaders",
  "apikey",
  "apisecret",
  "secret",
  "passphrase",
  "buildersecret",
]);

export type PolymarketRelayerSubmitRequest = {
  readonly method: "POST";
  readonly path: "/submit";
  readonly body: string;
};

export type PolymarketRelayerSubmitResponse = {
  readonly transactionID: string;
  readonly state: string;
};

export type PolymarketBuilderFeeRates = {
  /** Builder fee in basis points when an order executes as maker (0..1000). */
  readonly makerBps: number;
  /** Builder fee in basis points when an order executes as taker (0..1000). */
  readonly takerBps: number;
};

/**
 * The host-authenticated relayer callback: the host's server worker holds the builder secret and
 * performs the `POST /submit` request — client config never carries `POLY_BUILDER_*` headers.
 */
export type PolymarketBuilder = {
  readonly code?: `0x${string}`;
  readonly fees?: PolymarketBuilderFeeRates;
  readonly submit: (
    request: PolymarketRelayerSubmitRequest,
  ) => Promise<PolymarketRelayerSubmitResponse>;
};

const ZERO_BYTES32 = `0x${"0".repeat(64)}`;

const isBps = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  value <= MAX_FEE_RATE_BPS;

export const validateBuilderFees = (fees: unknown, code?: string): void => {
  if (fees === undefined) {
    return;
  }
  if (typeof fees !== "object" || fees === null || Array.isArray(fees)) {
    throw new PolymarketError("invalid-input", "builder.fees must be an object");
  }
  const makerBps: unknown = Reflect.get(fees, "makerBps");
  const takerBps: unknown = Reflect.get(fees, "takerBps");
  if (!isBps(makerBps) || !isBps(takerBps)) {
    throw new PolymarketError(
      "invalid-input",
      `builder fee rates must be integers in 0..${MAX_FEE_RATE_BPS}`,
    );
  }
  if ((makerBps > 0 || takerBps > 0) && (code === undefined || code === ZERO_BYTES32)) {
    throw new PolymarketError(
      "invalid-input",
      "non-zero builder fees require a non-zero 32-byte builder.code",
    );
  }
};

const hasForbiddenKey = (value: unknown): boolean => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  for (const key of Object.keys(value)) {
    const lower = key.toLowerCase();
    if (lower.startsWith("poly_builder_") || FORBIDDEN_BUILDER_KEYS.has(lower)) {
      return true;
    }
  }
  return false;
};

/** Reject client-side builder headers, secrets, legacy `sign`, or invalid `code` synchronously. */
export const validatePolymarketBuilder = (config: unknown, builder: unknown): void => {
  if (hasForbiddenKey(config) || hasForbiddenKey(builder)) {
    throw new PolymarketError(
      "invalid-input",
      "client-side builder headers or secrets are forbidden; use builder.submit",
    );
  }
  if (builder === undefined) {
    return;
  }
  if (typeof builder !== "object" || builder === null) {
    throw new PolymarketError("invalid-input", "polymarket builder must be an object");
  }
  const code = Reflect.get(builder, "code") as unknown;
  if (code !== undefined && (typeof code !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(code))) {
    throw new PolymarketError(
      "invalid-input",
      "polymarket builder.code must be a 32-byte hex string",
    );
  }
  const submit = Reflect.get(builder, "submit") as unknown;
  if (typeof submit !== "function") {
    throw new PolymarketError("invalid-input", "polymarket builder.submit must be a function");
  }
  validateBuilderFees(
    Reflect.get(builder, "fees") as unknown,
    typeof code === "string" ? code : undefined,
  );
};

/** The `evm.bip44` account reference every Polymarket request signs for. */
export const accountRef = (group: {
  readonly walletId: string;
  readonly groupIndex: number;
}): {
  readonly kind: "hd";
  readonly walletId: string;
  readonly groupIndex: number;
  readonly template: "evm.bip44";
} => ({
  kind: "hd",
  walletId: group.walletId,
  groupIndex: group.groupIndex,
  template: "evm.bip44",
});

export type RelayerCall = {
  readonly target: `0x${string}`;
  readonly value: string;
  readonly data: `0x${string}`;
};

export type PolymarketRelayer = {
  /* No nonce read: the batch nonce is a chain fact (`chain.ts` `walletNonce`), never an
     unauthenticated relayer answer. */
  /**
   * `WALLET-CREATE` then poll until `STATE_CONFIRMED` — the confirmed `proxyAddress` must equal
   * `expected` (our beacon derivation) or the answer is refused.
   */
  readonly deploy: (signer: `0x${string}`, expected: `0x${string}`) => Promise<void>;
  /**
   * A `WALLET` batch: the owner's raw `Batch` signature, then poll to `STATE_CONFIRMED`. A 400
   * nonce mismatch is `rejected` — the caller retries the whole step, never re-signs here.
   */
  readonly submitBatch: (input: {
    readonly signer: `0x${string}`;
    readonly wallet: `0x${string}`;
    readonly calls: ReadonlyArray<RelayerCall>;
    /** The owner's 65-byte `Batch` signature, 0x-prefixed. */
    readonly signature: `0x${string}`;
    readonly nonce: bigint;
    readonly deadline: number;
    readonly metadata: string;
  }) => Promise<void>;
};

export function createPolymarketRelayer(options: {
  readonly http: PolymarketHttp;
  readonly builder?: PolymarketBuilder;
  readonly now: () => number;
  readonly setTimer: SetTimer;
  readonly venue?: PolymarketVenue;
}): PolymarketRelayer {
  validatePolymarketBuilder(undefined, options.builder);
  const venue = options.venue ?? PRODUCTION_VENUE;
  const relayerHost = venue.isTest ? venue.hosts.relayer : RELAYER_HOST;
  const factory = venue.isTest ? venue.contracts.depositWalletFactory : DEPOSIT_WALLET_FACTORY;

  const sleep = async (ms: number): Promise<void> =>
    new Promise((resolve) => {
      options.setTimer(ms, resolve);
    });

  /** Dispatch `/submit` through the host-authenticated callback — zero client builder headers. */
  const submit = async (body: string): Promise<PolymarketRelayerSubmitResponse> => {
    if (options.builder === undefined) {
      throw new PolymarketError("builder-required", "relayer needs builder signer");
    }
    let raw: unknown;
    let cancel: (() => void) | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      cancel = options.setTimer(REQUEST_TIMEOUT_MS, () => {
        reject(
          new PolymarketError("timeout", "relayer submission uncertain; reconcile before retrying"),
        );
      });
    });
    try {
      raw = await Promise.race([
        options.builder.submit({ method: "POST", path: "/submit", body }),
        timeout,
      ]);
    } catch (error) {
      if (error instanceof PolymarketError) {
        if (
          error.category === "unavailable" &&
          error.status === 400 &&
          typeof error.body?.["error"] === "string" &&
          NONCE_MISMATCH.test(error.body["error"])
        ) {
          throw new PolymarketError("rejected", error.body["error"], { cause: error });
        }
        throw error;
      }
      if (typeof error === "object" && error !== null) {
        const status = Reflect.get(error, "status") as unknown;
        const msg = Reflect.get(error, "message") as unknown;
        if (status === 400 && typeof msg === "string" && NONCE_MISMATCH.test(msg)) {
          throw new PolymarketError("rejected", msg, { cause: error });
        }
      }
      throw new PolymarketError("unavailable", "the relayer submit callback failed");
    } finally {
      cancel?.();
    }
    const parsed = relayerSubmitResponse.safeParse(raw);
    if (!parsed.success) {
      throw new PolymarketError(
        "malformed",
        "the relayer submit callback returned a malformed response",
      );
    }
    return parsed.data;
  };

  /** Poll `GET /transaction?id=` to a terminal state; a lapse is `unavailable` (resumable). */
  const confirm = async (
    transactionID: string,
  ): Promise<{ state: string; proxyAddress?: string | undefined }> => {
    const deadline = options.now() + POLL_TIMEOUT_MS;
    for (;;) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- the poll is deliberately sequential.
      const rows = await options.http.request(
        {
          host: relayerHost,
          method: "GET",
          path: "/transaction",
          query: { id: transactionID },
        },
        relayerTransactions,
      );
      const row = rows.find((r) => r.transactionID === transactionID);
      if (row !== undefined && row.state === "STATE_CONFIRMED") {
        return row;
      }
      if (row !== undefined && (row.state === "STATE_FAILED" || row.state === "STATE_INVALID")) {
        throw new PolymarketError(
          "rejected",
          `the relayer ${row.state === "STATE_FAILED" ? "failed" : "invalidated"} the transaction`,
        );
      }
      if (options.now() >= deadline) {
        throw new PolymarketError(
          "unavailable",
          "the relayer transaction did not confirm in time — retry to resume",
        );
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- the poll is deliberately sequential.
      await sleep(POLL_MS);
    }
  };

  return {
    deploy: async (signer, expected) => {
      /* Serialized once — the builder HMACs this exact string (docs trading/wallets-auth.md
         §Deploy a Deposit Wallet). */
      const body = JSON.stringify({
        type: "WALLET-CREATE",
        from: signer,
        to: factory,
        metadata: "Deploy Deposit Wallet",
      });
      const { transactionID } = await submit(body);
      const confirmed = await confirm(transactionID);
      if (confirmed.proxyAddress?.toLowerCase() !== expected.toLowerCase()) {
        throw new PolymarketError(
          "unavailable",
          "the relayer reported a different deposit wallet than our derivation — refusing it",
        );
      }
    },

    submitBatch: async (input) => {
      const body = JSON.stringify({
        type: "WALLET",
        from: input.signer,
        to: factory,
        nonce: input.nonce.toString(10),
        signature: input.signature,
        metadata: input.metadata,
        depositWalletParams: {
          depositWallet: input.wallet,
          deadline: String(input.deadline),
          calls: input.calls.map((call) => ({
            target: call.target,
            value: call.value,
            data: call.data,
          })),
        },
      });
      const { transactionID } = await submit(body);
      await confirm(transactionID);
    },
  };
}

/**
 * The `DepositWallet` `Batch` typed-data document the owner signs — the exact shape the kernel's
 * `polymarket` recognizer describes (vectors/chains/polymarket.json Batch cases; docs
 * trading/wallets-auth.md "Create the Batch Typed Data").
 */
export const batchTypedData = (input: {
  readonly wallet: `0x${string}`;
  readonly nonce: bigint;
  readonly deadline: number;
  readonly calls: ReadonlyArray<RelayerCall>;
  readonly chainId?: number;
}): string => {
  const chainId = input.chainId ?? EXCHANGE_CHAIN_ID;
  return JSON.stringify({
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" },
        { name: "verifyingContract", type: "address" },
      ],
      Batch: [
        { name: "wallet", type: "address" },
        { name: "nonce", type: "uint256" },
        { name: "deadline", type: "uint256" },
        { name: "calls", type: "Call[]" },
      ],
      Call: [
        { name: "target", type: "address" },
        { name: "value", type: "uint256" },
        { name: "data", type: "bytes" },
      ],
    },
    primaryType: "Batch",
    domain: {
      name: "DepositWallet",
      version: "1",
      chainId,
      verifyingContract: input.wallet,
    },
    message: {
      wallet: input.wallet,
      nonce: Number(input.nonce),
      deadline: input.deadline,
      calls: input.calls.map((call) => ({
        target: call.target,
        value: Number(call.value),
        data: call.data,
      })),
    },
  });
};
