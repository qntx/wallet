import type { EngineOptions } from "@qntx/wallet-engine";
import { bundleDescriptorSource, calDescriptorSource } from "@qntx/wallet/hardware";
import type { LedgerDescriptorBundle, LedgerDescriptorSource } from "@qntx/wallet/hardware";

/**
 * The engine's default, spelled out: CAL token descriptors for a Ledger wallet's ERC-20
 * transfer/approve, fetched through the engine's `fetch` — Ledger learns the token contract and
 * chain of every such sign.
 */
export const calTokens = (fetch: typeof globalThis.fetch): EngineOptions["ledgerDescriptors"] =>
  calDescriptorSource({ fetch });

/**
 * Registry EIP-712 messages and generic calldata also need CAL's origin token (`/dapps`) and the
 * paired device's DMK model id (`/certificates`, for the calldata certificate).
 */
export const calClearSigning = (
  fetch: typeof globalThis.fetch,
  originToken: string,
  targetDevice: "nanoS" | "nanoSP" | "nanoX" | "stax" | "flex" | "apexp",
): EngineOptions["ledgerDescriptors"] => calDescriptorSource({ fetch, originToken, targetDevice });

/** Offline: host-shipped descriptors in CAL's answer shapes; no lookup leaves the app. */
export const offlineDescriptors = (
  bundle: LedgerDescriptorBundle,
  targetDevice: string,
): LedgerDescriptorSource => bundleDescriptorSource(bundle, { targetDevice });

/** No descriptors: every Ledger EVM request follows the blind-signing rule, as in 0.14.1. */
// oxlint-disable-next-line typescript/require-await -- the source contract is async even without descriptors
export const noDescriptors: LedgerDescriptorSource = async () => undefined;
