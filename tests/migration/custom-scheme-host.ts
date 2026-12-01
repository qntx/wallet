import type { VaultWalletInfo, Wallet } from "@qntx/wallet";

/**
 * Chromium grants WebAuthn only to https origins, http `localhost`/`*.localhost` and extension
 * pages; an Electron `app://` shell is none of them, so it never offers passkey factors.
 */
export function passkeysAvailable(origin: string): boolean {
  const { protocol, hostname } = new URL(origin);
  return (
    protocol === "https:" ||
    protocol === "chrome-extension:" ||
    (protocol === "http:" && (hostname === "localhost" || hostname.endsWith(".localhost")))
  );
}

/** On a custom scheme the vault is created behind a password factor. */
export async function importOnCustomScheme(
  wallet: Wallet,
  mnemonic: string,
  password: string,
): Promise<VaultWalletInfo> {
  return wallet.wallets.importMnemonic({ mnemonic, factor: { kind: "password", password } });
}
