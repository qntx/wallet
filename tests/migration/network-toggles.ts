import type { WalletEngine } from "@qntx/wallet-engine";

/** Settings renders one toggle per network the host configured; off means no read client. */
export async function toggleNetwork(
  engine: WalletEngine,
  network: string,
  on: boolean,
): Promise<void> {
  await engine.networks.setEnabled(network, on);
}

/** A custom endpoint the user added can be removed again; host endpoints cannot. */
export async function removeCustomEndpoint(
  engine: WalletEngine,
  network: string,
  url: string,
): Promise<void> {
  await engine.networks.removeRpc(network, url);
}

/** The toggle state comes from the controller state — a disabled network is out of `enabled`. */
export const networkRows = (
  engine: WalletEngine,
  configured: ReadonlyArray<string>,
): ReadonlyArray<{
  readonly network: string;
  readonly on: boolean;
  readonly endpoints: ReadonlyArray<string>;
}> => {
  const { disabled } = engine.networks.getState();
  return configured.map((network) => ({
    network,
    on: !disabled.includes(network),
    endpoints: engine.networks.endpoints(network),
  }));
};
