/**
 * Block explorer URL templates keyed by the CAIP-2 ids of `BUILT_IN_NETWORKS`. Each template is an
 * https URL with exactly one `{id}` placeholder — the transaction hash, address or token contract
 * to substitute. Every entry was checked against the chain's official documentation (source URL per
 * entry, the same network-information pages networks.ts cites) or, for the canonical
 * Etherscan-family explorers, against the explorer itself; the path shapes were probed against the
 * live explorers (2026-12-05). A network with no official or canonical explorer (Bitcoin Regtest)
 * or whose testnet explorer could not be verified (HyperEVM Testnet) has no entry.
 */

export type NetworkExplorer = {
  readonly name: string;
  readonly tx: string;
  readonly address: string;
  readonly token?: string;
};

/** The block explorer of each built-in network that has an official or canonical one. */
export const NETWORK_EXPLORERS: Readonly<Record<string, NetworkExplorer>> =
  /* @__PURE__ */ Object.freeze({
    // https://ethereum.org/en/developers/docs/networks/
    "eip155:1": {
      name: "Etherscan",
      tx: "https://etherscan.io/tx/{id}",
      address: "https://etherscan.io/address/{id}",
      token: "https://etherscan.io/token/{id}",
    },
    // https://docs.base.org/docs/network-information
    "eip155:8453": {
      name: "Basescan",
      tx: "https://basescan.org/tx/{id}",
      address: "https://basescan.org/address/{id}",
      token: "https://basescan.org/token/{id}",
    },
    // https://docs.arbitrum.io/for-devs/dev-tools-and-resources/chain-info
    "eip155:42161": {
      name: "Arbiscan",
      tx: "https://arbiscan.io/tx/{id}",
      address: "https://arbiscan.io/address/{id}",
      token: "https://arbiscan.io/token/{id}",
    },
    // https://optimistic.etherscan.io — the canonical Etherscan-family explorer for OP Mainnet
    "eip155:10": {
      name: "Optimistic Etherscan",
      tx: "https://optimistic.etherscan.io/tx/{id}",
      address: "https://optimistic.etherscan.io/address/{id}",
      token: "https://optimistic.etherscan.io/token/{id}",
    },
    // https://docs.polygon.technology/pos/reference/rpc-endpoints/
    "eip155:137": {
      name: "Polygonscan",
      tx: "https://polygonscan.com/tx/{id}",
      address: "https://polygonscan.com/address/{id}",
      token: "https://polygonscan.com/token/{id}",
    },
    // https://bscscan.com — the canonical Etherscan-family explorer for BNB Smart Chain
    "eip155:56": {
      name: "BscScan",
      tx: "https://bscscan.com/tx/{id}",
      address: "https://bscscan.com/address/{id}",
      token: "https://bscscan.com/token/{id}",
    },
    // https://hyperliquid.gitbook.io/hyperliquid-docs/builder-tools/hyperevm-tools
    "eip155:999": {
      name: "HyperEVMScan",
      tx: "https://hyperevmscan.io/tx/{id}",
      address: "https://hyperevmscan.io/address/{id}",
      token: "https://hyperevmscan.io/token/{id}",
    },
    // https://build.avax.network/docs/tooling/rpc-providers
    "eip155:43114": {
      name: "SnowScan",
      tx: "https://snowscan.xyz/tx/{id}",
      address: "https://snowscan.xyz/address/{id}",
      token: "https://snowscan.xyz/token/{id}",
    },
    // https://docs.robinhood.com/chain/connecting/
    "eip155:4663": {
      name: "Blockscout",
      tx: "https://robinhoodchain.blockscout.com/tx/{id}",
      address: "https://robinhoodchain.blockscout.com/address/{id}",
      token: "https://robinhoodchain.blockscout.com/token/{id}",
    },
    // https://docs.monad.xyz/developer-essentials/network-information
    "eip155:143": {
      name: "Monadscan",
      tx: "https://monadscan.com/tx/{id}",
      address: "https://monadscan.com/address/{id}",
      token: "https://monadscan.com/token/{id}",
    },
    // https://docs.arc.network/arc/references/connect-to-arc
    "eip155:5042": {
      name: "Arc Explorer",
      tx: "https://explorer.arc.io/tx/{id}",
      address: "https://explorer.arc.io/address/{id}",
      token: "https://explorer.arc.io/token/{id}",
    },
    // https://www.plasma.org/docs/plasma-chain/network-information/connect-to-plasma
    "eip155:9745": {
      name: "Plasmascan",
      tx: "https://plasmascan.to/tx/{id}",
      address: "https://plasmascan.to/address/{id}",
      token: "https://plasmascan.to/token/{id}",
    },
    // https://web3.okx.com/onchainos/dev-docs/xlayer/developer/build-on-xlayer/network-information
    "eip155:196": {
      name: "OKX Explorer",
      tx: "https://www.okx.com/web3/explorer/xlayer/tx/{id}",
      address: "https://www.okx.com/web3/explorer/xlayer/address/{id}",
      token: "https://www.okx.com/web3/explorer/xlayer/token/{id}",
    },
    // https://docs.pharos.xyz/getting-started/network/pacific-mainnet
    "eip155:1672": {
      name: "Pharosscan",
      tx: "https://pharosscan.xyz/tx/{id}",
      address: "https://pharosscan.xyz/address/{id}",
      token: "https://pharosscan.xyz/token/{id}",
    },
    // https://docs.mantle.xyz/network/for-developers/quick-access
    "eip155:5000": {
      name: "Mantlescan",
      tx: "https://mantlescan.xyz/tx/{id}",
      address: "https://mantlescan.xyz/address/{id}",
      token: "https://mantlescan.xyz/token/{id}",
    },
    // https://docs.cronos.com/introduction/introduction
    "eip155:25": {
      name: "Cronos Explorer",
      tx: "https://explorer.cronos.com/tx/{id}",
      address: "https://explorer.cronos.com/address/{id}",
      token: "https://explorer.cronos.com/token/{id}",
    },
    // https://docs.gnosischain.com/about/networks/
    "eip155:100": {
      name: "Gnosisscan",
      tx: "https://gnosisscan.io/tx/{id}",
      address: "https://gnosisscan.io/address/{id}",
      token: "https://gnosisscan.io/token/{id}",
    },
    // https://docs.stable.xyz/en/reference/mainnet-information
    "eip155:988": {
      name: "StableScan",
      tx: "https://stablescan.xyz/tx/{id}",
      address: "https://stablescan.xyz/address/{id}",
      token: "https://stablescan.xyz/token/{id}",
    },
    // https://docs.katana.network/katana/technical-reference/network-information/
    "eip155:747474": {
      name: "Katanascan",
      tx: "https://katanascan.com/tx/{id}",
      address: "https://katanascan.com/address/{id}",
      token: "https://katanascan.com/token/{id}",
    },
    // https://docs.berachain.com/general/introduction/connect-to-berachain
    "eip155:80094": {
      name: "Berascan",
      tx: "https://berascan.com/tx/{id}",
      address: "https://berascan.com/address/{id}",
      token: "https://berascan.com/token/{id}",
    },
    // https://docs.world.org/world-chain/quick-start/info
    "eip155:480": {
      name: "Worldscan",
      tx: "https://worldscan.org/tx/{id}",
      address: "https://worldscan.org/address/{id}",
      token: "https://worldscan.org/token/{id}",
    },
    // https://docs.unichain.org/docs/technical-information/network-information
    "eip155:130": {
      name: "Uniscan",
      tx: "https://uniscan.xyz/tx/{id}",
      address: "https://uniscan.xyz/address/{id}",
      token: "https://uniscan.xyz/token/{id}",
    },
    // https://docs.sei.io/evm/networks
    "eip155:1329": {
      name: "Seiscan",
      tx: "https://seiscan.io/tx/{id}",
      address: "https://seiscan.io/address/{id}",
      token: "https://seiscan.io/token/{id}",
    },
    // https://docs.linea.build/get-started/build/network-info
    "eip155:59144": {
      name: "Lineascan",
      tx: "https://lineascan.build/tx/{id}",
      address: "https://lineascan.build/address/{id}",
      token: "https://lineascan.build/token/{id}",
    },
    // https://docs.celo.org/network
    "eip155:42220": {
      name: "Celoscan",
      tx: "https://celoscan.io/tx/{id}",
      address: "https://celoscan.io/address/{id}",
      token: "https://celoscan.io/token/{id}",
    },
    // https://docs.soniclabs.com/sonic/build-on-sonic/getting-started
    "eip155:146": {
      name: "Sonicscan",
      tx: "https://sonicscan.org/tx/{id}",
      address: "https://sonicscan.org/address/{id}",
      token: "https://sonicscan.org/token/{id}",
    },
    // https://docs.zksync.io/zksync-network/zksync-era/network-details
    "eip155:324": {
      name: "ZKsync Era Explorer",
      tx: "https://explorer.zksync.io/tx/{id}",
      address: "https://explorer.zksync.io/address/{id}",
      token: "https://explorer.zksync.io/token/{id}",
    },
    // https://docs.soneium.org/docs/builders/overview
    "eip155:1868": {
      name: "Blockscout",
      tx: "https://soneium.blockscout.com/tx/{id}",
      address: "https://soneium.blockscout.com/address/{id}",
      token: "https://soneium.blockscout.com/token/{id}",
    },
    // https://docs.megaeth.com/user-guide/connect
    "eip155:4326": {
      name: "Etherscan",
      tx: "https://mega.etherscan.io/tx/{id}",
      address: "https://mega.etherscan.io/address/{id}",
      token: "https://mega.etherscan.io/token/{id}",
    },
    // https://docs.kaia.io/references/public-en/
    "eip155:8217": {
      name: "Kaiascan",
      tx: "https://kaiascan.io/tx/{id}",
      address: "https://kaiascan.io/address/{id}",
      token: "https://kaiascan.io/token/{id}",
    },
    // https://docs.apechain.com/metamask
    "eip155:33139": {
      name: "Apescan",
      tx: "https://apescan.io/tx/{id}",
      address: "https://apescan.io/address/{id}",
      token: "https://apescan.io/token/{id}",
    },
    // https://docs.inkonchain.com/general/network-information
    "eip155:57073": {
      name: "Ink Explorer",
      tx: "https://explorer.inkonchain.com/tx/{id}",
      address: "https://explorer.inkonchain.com/address/{id}",
      token: "https://explorer.inkonchain.com/token/{id}",
    },
    // https://docs.frax.com/fraxtal/network/network-information
    "eip155:252": {
      name: "Fraxscan",
      tx: "https://fraxscan.com/tx/{id}",
      address: "https://fraxscan.com/address/{id}",
      token: "https://fraxscan.com/token/{id}",
    },
    // https://docs.roninchain.com/apps/ronin-explorer
    "eip155:2020": {
      name: "Ronin Explorer",
      tx: "https://explorer.roninchain.com/tx/{id}",
      address: "https://explorer.roninchain.com/address/{id}",
      token: "https://explorer.roninchain.com/token/{id}",
    },
    // https://docs.scroll.io/en/developers/
    "eip155:534352": {
      name: "Scrollscan",
      tx: "https://scrollscan.com/tx/{id}",
      address: "https://scrollscan.com/address/{id}",
      token: "https://scrollscan.com/token/{id}",
    },
    // https://github.com/ethereum-optimism/superchain-registry/blob/main/chainList.json
    "eip155:60808": {
      name: "BOB Explorer",
      tx: "https://explorer.gobob.xyz/tx/{id}",
      address: "https://explorer.gobob.xyz/address/{id}",
      token: "https://explorer.gobob.xyz/token/{id}",
    },
    // https://docs.bnbchain.org/bnb-opbnb/get-started/network-info/
    "eip155:204": {
      name: "opBNBScan",
      tx: "https://opbnbscan.com/tx/{id}",
      address: "https://opbnbscan.com/address/{id}",
      token: "https://opbnbscan.com/token/{id}",
    },
    // https://docs.arbitrum.io/for-devs/dev-tools-and-resources/chain-info
    "eip155:42170": {
      name: "Arbiscan",
      tx: "https://nova.arbiscan.io/tx/{id}",
      address: "https://nova.arbiscan.io/address/{id}",
      token: "https://nova.arbiscan.io/token/{id}",
    },
    // https://docs.taiko.xyz/quickstart/connect
    "eip155:167000": {
      name: "Taikoscan",
      tx: "https://taikoscan.io/tx/{id}",
      address: "https://taikoscan.io/address/{id}",
      token: "https://taikoscan.io/token/{id}",
    },
    // https://dev.flare.network/network/overview
    "eip155:14": {
      name: "Flare Explorer",
      tx: "https://flare-explorer.flare.network/tx/{id}",
      address: "https://flare-explorer.flare.network/address/{id}",
      token: "https://flare-explorer.flare.network/token/{id}",
    },
    // https://github.com/ethereum-optimism/superchain-registry/blob/main/chainList.json
    "eip155:7777777": {
      name: "Zora Explorer",
      tx: "https://explorer.zora.energy/tx/{id}",
      address: "https://explorer.zora.energy/address/{id}",
      token: "https://explorer.zora.energy/token/{id}",
    },
    // https://ethereum.org/en/developers/docs/networks/
    "eip155:11155111": {
      name: "Etherscan",
      tx: "https://sepolia.etherscan.io/tx/{id}",
      address: "https://sepolia.etherscan.io/address/{id}",
      token: "https://sepolia.etherscan.io/token/{id}",
    },
    // https://docs.base.org/docs/network-information
    "eip155:84532": {
      name: "Basescan",
      tx: "https://sepolia.basescan.org/tx/{id}",
      address: "https://sepolia.basescan.org/address/{id}",
      token: "https://sepolia.basescan.org/token/{id}",
    },
    // https://docs.arbitrum.io/for-devs/dev-tools-and-resources/chain-info
    "eip155:421614": {
      name: "Arbiscan",
      tx: "https://sepolia.arbiscan.io/tx/{id}",
      address: "https://sepolia.arbiscan.io/address/{id}",
      token: "https://sepolia.arbiscan.io/token/{id}",
    },
    // https://ethereum.org/en/developers/docs/networks/
    "eip155:11155420": {
      name: "Optimistic Etherscan",
      tx: "https://sepolia-optimistic.etherscan.io/tx/{id}",
      address: "https://sepolia-optimistic.etherscan.io/address/{id}",
      token: "https://sepolia-optimistic.etherscan.io/token/{id}",
    },
    // https://docs.polygon.technology/pos/reference/rpc-endpoints/
    "eip155:80002": {
      name: "Polygonscan",
      tx: "https://amoy.polygonscan.com/tx/{id}",
      address: "https://amoy.polygonscan.com/address/{id}",
      token: "https://amoy.polygonscan.com/token/{id}",
    },
    // https://testnet.bscscan.com — the canonical Etherscan-family explorer for the BSC testnet
    "eip155:97": {
      name: "BscScan",
      tx: "https://testnet.bscscan.com/tx/{id}",
      address: "https://testnet.bscscan.com/address/{id}",
      token: "https://testnet.bscscan.com/token/{id}",
    },
    // https://testnet.snowtrace.io — powered by Avalanche, the Fuji C-Chain explorer
    "eip155:43113": {
      name: "Snowtrace",
      tx: "https://testnet.snowtrace.io/tx/{id}",
      address: "https://testnet.snowtrace.io/address/{id}",
      token: "https://testnet.snowtrace.io/token/{id}",
    },
    // https://docs.robinhood.com/chain/connecting/
    "eip155:46630": {
      name: "Robinhood Chain Explorer",
      tx: "https://explorer.testnet.chain.robinhood.com/tx/{id}",
      address: "https://explorer.testnet.chain.robinhood.com/address/{id}",
      token: "https://explorer.testnet.chain.robinhood.com/token/{id}",
    },
    // https://docs.monad.xyz/developer-essentials/testnet
    "eip155:10143": {
      name: "Monadscan",
      tx: "https://testnet.monadscan.com/tx/{id}",
      address: "https://testnet.monadscan.com/address/{id}",
      token: "https://testnet.monadscan.com/token/{id}",
    },
    // https://docs.arc.network/arc/references/connect-to-arc
    "eip155:5042002": {
      name: "Arc Explorer",
      tx: "https://explorer.testnet.arc.io/tx/{id}",
      address: "https://explorer.testnet.arc.io/address/{id}",
      token: "https://explorer.testnet.arc.io/token/{id}",
    },
    // https://web3.okx.com/onchainos/dev-docs/xlayer/developer/build-on-xlayer/network-information
    "eip155:1952": {
      name: "OKX Explorer",
      tx: "https://www.okx.com/web3/explorer/xlayer-test/tx/{id}",
      address: "https://www.okx.com/web3/explorer/xlayer-test/address/{id}",
      token: "https://www.okx.com/web3/explorer/xlayer-test/token/{id}",
    },
    // https://docs.mantle.xyz/network/for-developers/quick-access
    "eip155:5003": {
      name: "Mantlescan",
      tx: "https://sepolia.mantlescan.xyz/tx/{id}",
      address: "https://sepolia.mantlescan.xyz/address/{id}",
      token: "https://sepolia.mantlescan.xyz/token/{id}",
    },
    // https://docs.gnosischain.com/about/networks/chiado
    "eip155:10200": {
      name: "Blockscout",
      tx: "https://gnosis-chiado.blockscout.com/tx/{id}",
      address: "https://gnosis-chiado.blockscout.com/address/{id}",
      token: "https://gnosis-chiado.blockscout.com/token/{id}",
    },
    // https://docs.unichain.org/docs/technical-information/network-information
    "eip155:1301": {
      name: "Uniscan",
      tx: "https://sepolia.uniscan.xyz/tx/{id}",
      address: "https://sepolia.uniscan.xyz/address/{id}",
      token: "https://sepolia.uniscan.xyz/token/{id}",
    },
    // https://docs.sei.io/evm/networks
    "eip155:1328": {
      name: "Seiscan",
      tx: "https://testnet.seiscan.io/tx/{id}",
      address: "https://testnet.seiscan.io/address/{id}",
      token: "https://testnet.seiscan.io/token/{id}",
    },
    // https://docs.linea.build/get-started/build/network-info
    "eip155:59141": {
      name: "Lineascan",
      tx: "https://sepolia.lineascan.build/tx/{id}",
      address: "https://sepolia.lineascan.build/address/{id}",
      token: "https://sepolia.lineascan.build/token/{id}",
    },
    // https://docs.celo.org/network
    "eip155:11142220": {
      name: "Blockscout",
      tx: "https://celo-sepolia.blockscout.com/tx/{id}",
      address: "https://celo-sepolia.blockscout.com/address/{id}",
      token: "https://celo-sepolia.blockscout.com/token/{id}",
    },
    // https://docs.soniclabs.com/sonic/build-on-sonic/getting-started
    "eip155:14601": {
      name: "Sonicscan",
      tx: "https://testnet.sonicscan.org/tx/{id}",
      address: "https://testnet.sonicscan.org/address/{id}",
      token: "https://testnet.sonicscan.org/token/{id}",
    },
    // https://docs.zksync.io/zksync-network/zksync-era/network-details
    "eip155:300": {
      name: "ZKsync Era Explorer",
      tx: "https://sepolia.explorer.zksync.io/tx/{id}",
      address: "https://sepolia.explorer.zksync.io/address/{id}",
      token: "https://sepolia.explorer.zksync.io/token/{id}",
    },
    // https://docs.soneium.org/docs/builders/overview
    "eip155:1946": {
      name: "Blockscout",
      tx: "https://soneium-minato.blockscout.com/tx/{id}",
      address: "https://soneium-minato.blockscout.com/address/{id}",
      token: "https://soneium-minato.blockscout.com/token/{id}",
    },
    // https://docs.apechain.com/metamask
    "eip155:33111": {
      name: "Apescan",
      tx: "https://curtis.apescan.io/tx/{id}",
      address: "https://curtis.apescan.io/address/{id}",
      token: "https://curtis.apescan.io/token/{id}",
    },
    // https://docs.inkonchain.com/general/network-information
    "eip155:763373": {
      name: "Ink Explorer",
      tx: "https://explorer-sepolia.inkonchain.com/tx/{id}",
      address: "https://explorer-sepolia.inkonchain.com/address/{id}",
      token: "https://explorer-sepolia.inkonchain.com/token/{id}",
    },
    // https://docs.frax.com/fraxtal/network/network-information
    "eip155:2523": {
      name: "Fraxscan",
      tx: "https://hoodi.fraxscan.com/tx/{id}",
      address: "https://hoodi.fraxscan.com/address/{id}",
      token: "https://hoodi.fraxscan.com/token/{id}",
    },
    // https://docs.bnbchain.org/bnb-opbnb/get-started/network-info/
    "eip155:5611": {
      name: "opBNBScan",
      tx: "https://testnet.opbnbscan.com/tx/{id}",
      address: "https://testnet.opbnbscan.com/address/{id}",
      token: "https://testnet.opbnbscan.com/token/{id}",
    },
    // https://github.com/ethereum-optimism/superchain-registry/blob/main/chainList.json
    "eip155:999999999": {
      name: "Zora Explorer",
      tx: "https://sepolia.explorer.zora.energy/tx/{id}",
      address: "https://sepolia.explorer.zora.energy/address/{id}",
      token: "https://sepolia.explorer.zora.energy/token/{id}",
    },
    // https://mempool.space — the canonical Bitcoin explorer
    "bip122:000000000019d6689c085ae165831e93": {
      name: "mempool.space",
      tx: "https://mempool.space/tx/{id}",
      address: "https://mempool.space/address/{id}",
    },
    // https://mempool.space/testnet4 — live instance verified against its API
    "bip122:00000000da84f2bafbbc53dee25a72ae": {
      name: "mempool.space",
      tx: "https://mempool.space/testnet4/tx/{id}",
      address: "https://mempool.space/testnet4/address/{id}",
    },
    // https://mempool.space/signet — live instance verified against its API
    "bip122:00000008819873e925422c1ff0f99f7c": {
      name: "mempool.space",
      tx: "https://mempool.space/signet/tx/{id}",
      address: "https://mempool.space/signet/address/{id}",
    },
    // https://docs.solscan.io/solscan-api/solscan-endpoint-showcase
    "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp": {
      name: "Solscan",
      tx: "https://solscan.io/tx/{id}",
      address: "https://solscan.io/account/{id}",
      token: "https://solscan.io/token/{id}",
    },
    // https://docs.solscan.io/solscan-api/solscan-endpoint-showcase — devnet via ?cluster=devnet
    "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1": {
      name: "Solscan",
      tx: "https://solscan.io/tx/{id}?cluster=devnet",
      address: "https://solscan.io/account/{id}?cluster=devnet",
      token: "https://solscan.io/token/{id}?cluster=devnet",
    },
    // https://developers.tron.network/docs/data-and-analysis-blockchain-browser
    "tron:728126428": {
      name: "TRONSCAN",
      tx: "https://tronscan.org/#/transaction/{id}",
      address: "https://tronscan.org/#/address/{id}",
      token: "https://tronscan.org/#/token20/{id}",
    },
    // https://developers.tron.network/docs/data-and-analysis-blockchain-browser
    "tron:2494104990": {
      name: "TRONSCAN",
      tx: "https://shasta.tronscan.org/#/transaction/{id}",
      address: "https://shasta.tronscan.org/#/address/{id}",
      token: "https://shasta.tronscan.org/#/token20/{id}",
    },
    // https://developers.tron.network/docs/data-and-analysis-blockchain-browser
    "tron:3448148188": {
      name: "TRONSCAN",
      tx: "https://nile.tronscan.org/#/transaction/{id}",
      address: "https://nile.tronscan.org/#/address/{id}",
      token: "https://nile.tronscan.org/#/token20/{id}",
    },
  });
