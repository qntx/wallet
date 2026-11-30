import type { Slip39Draft, VaultWalletInfo, Wallet } from "@qntx/wallet";

/** Render the backup state without assuming every vault wallet is BIP-39. */
export function backupLabel(info: VaultWalletInfo): string {
  if (info.backup === "none") {
    return "only on this device";
  }
  if (info.origin === "slip39") {
    return "backed up as SLIP-39 shares";
  }
  return info.backup === "mnemonic" ? "backed up as a BIP-39 mnemonic" : "backed up by passkey";
}

/** A single-group 2-of-3 SLIP-39 wallet; every share must be shown in group/member order. */
export async function createTwoOfThree(wallet: Wallet): Promise<Slip39Draft> {
  return wallet.wallets.createSlip39({
    words: 20,
    groupThreshold: 1,
    groups: [{ threshold: 2, count: 3 }],
  });
}

/** Incremental import: stop at the first typed rejection and show the exact reason. */
export async function importShares(
  wallet: Wallet,
  shares: ReadonlyArray<string>,
  passphrase?: string,
): Promise<VaultWalletInfo> {
  const draft = wallet.wallets.importSlip39();
  for (const share of shares) {
    // oxlint-disable-next-line no-await-in-loop -- each outcome describes the draft the next share joins
    const outcome = await draft.add(share);
    if (outcome.status === "rejected") {
      throw new Error(`share rejected: ${outcome.reason}`);
    }
  }
  return draft.finish(passphrase === undefined ? {} : { passphrase });
}
