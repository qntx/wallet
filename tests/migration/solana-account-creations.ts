/**
 * A pending Solana request may carry `solana.accountCreations`: each entry is an account the
 * transaction creates with the signer's lamports, with its owner, mint, owning program and the
 * rent-exempt minimum as a `lamports` amount. Hosts may surface the rent as a cost line of the
 * review.
 */
import type { PendingRequest } from "@qntx/wallet-engine";

export const rentLines = (request: PendingRequest): ReadonlyArray<string> =>
  (request.solana?.accountCreations ?? []).map(
    (creation) => `${creation.rent.amount} lamports → ${creation.account}`,
  );
