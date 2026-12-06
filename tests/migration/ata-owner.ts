/**
 * Show `owner` as the recipient when an outflow carries it: a Solana `transferChecked` whose
 * destination token account the same signed message creates through the Associated Token Account
 * program is provably that owner's ATA, so `owner` is the recipient a user means and `to` stays the
 * token account.
 */
import type { AssetFlow } from "@qntx/wallet-chains";

export const recipientOf = (flow: AssetFlow): { recipient: string; tokenAccount?: string } =>
  flow.owner === undefined
    ? { recipient: flow.to }
    : { recipient: flow.owner, tokenAccount: flow.to };
