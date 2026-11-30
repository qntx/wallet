/**
 * A payment-request URI parsed into a chain transfer the host pre-fills a `send` with. Pure data:
 * no resolution, no chain reads — `engine.payments.transfer` does those.
 */
export type TransferRequest = {
  readonly format: "bip21" | "eip681" | "solana-pay" | "tron";
  readonly family: "bitcoin" | "evm" | "solana" | "tron";
  /** CAIP-2 the URI binds: EIP-681 `@chain_id`, a BIP-21 address's network; absent otherwise. */
  readonly network?: string;
  /** Canonical address, or an EIP-681 ENS name left unresolved for the send pipeline. */
  readonly to: string;
  readonly asset:
    | { readonly kind: "native" }
    | { readonly kind: "token"; readonly address: string }
    | { readonly kind: "unspecified" };
  readonly amount?:
    | { readonly kind: "base"; readonly value: bigint }
    | { readonly kind: "decimal"; readonly value: string };
  readonly label?: string;
  readonly message?: string;
  readonly memo?: string;
  readonly references?: ReadonlyArray<string>;
};

/** `buildPaymentUri` input: one per format. */
export type PaymentUriSpec =
  | {
      readonly format: "bip21";
      readonly network: string;
      readonly address: string;
      readonly amountSats?: number;
      readonly label?: string;
      readonly message?: string;
      readonly lightning?: string;
      readonly spark?: string;
    }
  | {
      readonly format: "eip681";
      readonly network: string;
      readonly to: string;
      readonly token?: string;
      readonly amount?: bigint;
    }
  | {
      readonly format: "solana-pay";
      readonly to: string;
      readonly token?: { readonly mint: string; readonly decimals: number };
      readonly amount?: bigint;
      readonly references?: ReadonlyArray<string>;
      readonly label?: string;
      readonly message?: string;
      readonly memo?: string;
    }
  | {
      readonly format: "tron";
      readonly to: string;
      readonly amountSun?: bigint;
      readonly label?: string;
      readonly message?: string;
    };
