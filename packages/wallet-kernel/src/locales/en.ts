import type { PromptTable } from "./table.ts";

export const en: PromptTable = {
  core: {
    unlock: { title: "Unlock wallet", description: "Verify your identity to unlock the wallet" },
    create: {
      title: "Protect wallet",
      description: "Verify your identity to protect the wallet with this device",
    },
    "export-mnemonic": {
      title: "Export recovery phrase",
      description: "Verify your identity to reveal the recovery phrase",
    },
    "export-private-key": {
      title: "Export private key",
      description: "Verify your identity to export the private key",
    },
    "delete-wallet": {
      title: "Delete wallet",
      description: "Verify your identity to delete this wallet from this device",
    },
    "remove-private-key": {
      title: "Remove key",
      description: "Verify your identity to remove this key",
    },
    backup: {
      title: "Turn on cloud backup",
      description: "Verify your identity to turn on cloud backup",
    },
    "disable-backup": {
      title: "Turn off cloud backup",
      description: "Verify your identity to turn off cloud backup",
    },
    "manage-factors": {
      title: "Manage unlock methods",
      description: "Verify your identity to change how the wallet unlocks",
    },
    "app-lock": {
      title: "App lock",
      description: "Verify your identity to change the app lock",
    },
    "enable-blind-signing": {
      title: "Allow blind signing",
      description:
        "Verify your identity to allow signing requests whose content the wallet cannot show",
    },
    "disable-blind-signing": {
      title: "Turn off blind signing",
      description: "Verify your identity to stop signing requests the wallet cannot show",
    },
    reset: {
      title: "Reset wallet",
      description: "Verify you own this device to erase all wallet data on it",
    },
  },
  card: {
    "card-change-access": (cards) => ({
      title: "Change card access code",
      description: `Verify your identity to change the access code on ${cards}`,
    }),
    "card-erase": (cards) => ({
      title: "Erase the card's wallet",
      description: `Verify your identity to erase the wallet on ${cards}`,
    }),
    "card-create": (cards) => ({
      title: "Create card wallet",
      description: `Verify your identity to move the wallet onto ${cards}`,
    }),
    "card-transfer": (cards) => ({
      title: "Provision member card",
      description: `Verify your identity to write the wallet onto ${cards}`,
    }),
    "card-reseal": (cards) => ({
      title: "Reseal card",
      description: `Verify your identity to set a new access code on ${cards}`,
    }),
    "card-forget-access": (cards) => ({
      title: "Forget card access code",
      description: `Verify your identity to delete the saved access code for ${cards}`,
    }),
    "card-add": () => ({
      title: "Add card wallet",
      description: "Verify your identity to add the wallet on a card to this device",
    }),
  },
  hardware: {
    "hardware-pair": (device) => ({
      title: `Pair ${device}`,
      description: `Verify your identity to pair this ${device} — its public keys get pinned`,
    }),
    "hardware-accounts": (device, g) => ({
      title: `Fetch ${device} keys`,
      description: `Verify your identity to fetch the public keys of account ${g} from this ${device}`,
    }),
  },
  exportAccount: {
    title: "Connect watch-only wallet",
    share: (g) => `Share public keys of account ${g} — never a private key`,
    unconfirmed: (path) =>
      `⚠ Not confirmed on the device — check an address of this account on the device first: ${path}`,
    evmAccount: (path) => `EVM: the addresses of every account of this wallet (${path})`,
    leaf: (family, g, path) => `${family} address of account ${g} (${path})`,
    btcAccount: (template, network, g, path) =>
      `Bitcoin ${template} on ${network}: every address of account ${g} (${path})`,
    btcTemplate: {
      "btc.bip44": "Legacy (BIP-44)",
      "btc.bip49": "Wrapped SegWit (BIP-49)",
      "btc.bip84": "Native SegWit (BIP-84)",
      "btc.bip86": "Taproot (BIP-86)",
    },
  },
  backupPassword: {
    choose: "Choose a cloud backup password",
    again: "Enter the password again",
    mismatch: "The passwords did not match — choose a cloud backup password",
    short: "Use at least 12 characters — choose a cloud backup password",
    enter: "Enter the cloud backup password",
  },
  backupCredentialName: "Cloud backup key",
  sessionApprovalCode: (code) => `Type ${code} below to approve these limits`,
  chain: {
    titles: {
      transfer: "Confirm transfer",
      approve: "Confirm approval",
      "contract-call": "Confirm contract call",
      swap: "Confirm swap",
      message: "Confirm signature",
      authorization: "Confirm account authorization",
      batch: "Confirm batch",
      stake: "Confirm staking",
      bridge: "Confirm bridge",
      payout: "Confirm payout",
    },
    blindTitle: "Confirm blind signing",
    blindBytes: "The wallet cannot show what this signs. Sign only if you fully trust the app.",
    textHazard: {
      "digest-length":
        "This 32-byte message could be a hash: signing it may authorise whatever the hash commits to",
      "hidden-characters":
        "This text contains hidden or reordering characters (shown as �); what you read may differ from what is signed",
      "encoded-bytes": "This text encodes raw bytes; the wallet cannot see what they authorise",
    },
    bytesData: (hex) => `Data ${hex}`,
    bytesLength: (bytes) => `${bytes} bytes`,
    otherOutflows: "There may be other outflows",
    unverifiedEffects: "The wallet cannot verify what this call does",
    externalInputs: "Includes inputs from other signers; the fee cannot be verified",
    solanaPrograms: (ids) => `Program calls the wallet cannot decode: ${ids}`,
    solanaProgramsWarning: "These programs can move assets from the accounts in this transaction",
    solanaLookupTable:
      "An account this prompt would name is loaded from an address lookup table the device cannot verify",
    programAuthority: (program, sol) =>
      sol
        ? `Program ${program} receives this account's signature: it can move ALL SOL in this account`
        : `Program ${program} receives this account's signature`,
    programAuthorityAccounts: (program, items) =>
      `Program ${program} can act with this account's authority on: ${items.join("; ")}`,
    programAuthorityYours: (symbol, address) => `your ${symbol} account ${address}`,
    programAuthorityMaybeYours: (address) => `${address} (may be yours)`,
    programAuthorityUnbounded: (program) =>
      `Program ${program} receives this account's signature and can reach accounts the wallet cannot list`,
    tokenFunction: (symbol, address) =>
      `An unrecognised function of token ${symbol} ${address} can move this token`,
    accountCode: "Runs this account's own code with full authority",
    callContract: (address, selector) => `Call contract ${address}, function ${selector}`,
    deployContract: (address) => `Deploy contract ${address}`,
    signInTitle: "Confirm sign-in",
    signInTo: (domain) => `Sign in to ${domain}`,
    signInAccount: (address) => `Account ${address}`,
    signInUri: (uri) => `URI ${uri}`,
    signInMalformed: "This looks like a sign-in request but is not a valid one",
    messageHeading: "Message:",
    omitted: (count) => `… ${count} more characters not shown`,
    typedApp: (name) => `App: ${name}`,
    typedContract: (address) => `Verifying contract ${address}`,
    typedType: (name) => `Type: ${name}`,
    typedUnverified: "The wallet cannot verify what this signature authorises",
    typedField: (path, value) => `${path} = ${value}`,
    typedCommitment: "It signs a hash or raw bytes; the wallet cannot see what they commit to",
    typedVariant:
      "The wallet recognises this kind of signature but not this form of it; it may authorise moving assets",
    typedOversize: "This typed data is too large to show in full",
    orderGive: (amount) => `Give ${amount}`,
    orderReceive: (recipient, amount) => `${recipient} receives ${amount}`,
    anyTokenOf: (token) => `any token of ${token}`,
    tokenInSet: (token, root) => `a token of ${token} from the set with Merkle root ${root}`,
    zoneRestriction: (zone) => `Zone ${zone} can restrict or cancel this order`,
    moreItems: (count) => `… ${count} more items not shown`,
    moreLines: (count) => `… ${count} more lines not shown`,
    orderHeader: (name, maker) => `${name} order by ${maker}`,
    orderGiveAtMost: (amount) => `Give at most ${amount}`,
    orderReceiveAtLeast: (recipient, amount) => `${recipient} receives at least ${amount}`,
    orderExpiry: (date) => `Valid until ${date} (UTC)`,
    orderNoExpiry: "No expiry",
    orderPartialFill: "Can be filled in parts at the same rate",
    orderAllowedSender: (suffix) => `Only a taker whose address ends in ${suffix} can fill it`,
    orderExclusiveFiller: (filler) => `${filler} has the exclusive right to fill it first`,
    safeTransaction: (safe, nonce) => `Safe ${safe}, transaction ${nonce}`,
    safeDelegatecall: (target) =>
      `Runs the code of ${target} with the Safe's full authority (delegatecall)`,
    safeRefund: (receiver, amount, price) =>
      `Pays ${receiver ?? "whoever executes it"} a gas refund of up to ${amount}, plus ${price} per gas of call overhead`,
    send: (amount, to) => `Send ${amount} to ${to}`,
    sendTokenAccount: (amount, tokenAccount, to) =>
      `Send ${amount} base units of the token in account ${tokenAccount} to ${to}`,
    sendToOwner: (amount, owner, tokenAccount) =>
      `Send ${amount} to ${owner} (token account ${tokenAccount})`,
    sendOwnUnusual: (amount, to, path) =>
      `Send ${amount} to your own address ${to} at unusual path ${path}`,
    burn: (amount) => `Burn ${amount}: it goes to an unspendable output and is lost`,
    burnTokenAccount: (amount, account) =>
      `Burn ${amount} from token account ${account}; it is destroyed`,
    allow: (spender, amount) => `Allow ${spender} to spend ${amount}`,
    unlimited: (asset) => `unlimited ${asset}`,
    revoke: (spender, asset) => `Revoke ${spender}'s allowance for ${asset}`,
    increase: (spender, amount) => `Allow ${spender} to spend ${amount} more`,
    decrease: (spender, amount) => `Reduce ${spender}'s allowance by ${amount}`,
    takeOnce: (spender, amount) => `Allow ${spender} to take ${amount} once`,
    viaPermit2: " via Permit2",
    viaAllowanceHolder: " via AllowanceHolder",
    receiveMin: (amount, to) => `Receive at least ${amount} at ${to}`,
    platformFee: (bps, account) => `Jupiter platform fee: ${bps} bps to token account ${account}`,
    settlerFee: (bps, asset, recipient) => `0x fee: ${bps} bps of ${asset} to ${recipient}`,
    receiveMinTokenAccount: (amount, tokenAccount) =>
      `Receive at least ${amount} base units of the token in account ${tokenAccount}`,
    hyperliquidDeposit: (amount, dex, recipient) =>
      `Deposit ${amount} to your Hyperliquid ${dex} account ${recipient}`,
    hyperliquidFee: (amount) => `Circle fee at most ${amount}`,
    until: (date) => ` until ${date} (UTC)`,
    operatorAllow: (spender, asset) => `Allow ${spender} to transfer all tokens of ${asset}`,
    operatorRevoke: (spender, asset) => `Revoke ${spender}'s access to all tokens of ${asset}`,
    maxFee: (fee) => `Max fee ${fee}`,
    feeUnknown: "Fee unknown",
    networkLine: (label) => `Network: ${label}`,
    unknownEvmChain: (chainId) => `EVM chain ${chainId}`,
    unverifiedToken: (amount, asset) => `${amount} base units of unverified token ${asset}`,
    warnings: {
      "stake-lockup": () =>
        "The stake account is locked: its funds cannot move until the lockup expires",
      "sighash-single-anyonecanpay": () =>
        "Signed inputs bind only their same-index outputs; the rest of the transaction can change",
      "permit2-witness": () => "This permit carries further terms (a witness)",
      "delegation-replaced": (message) => message,
      "token-2022-transfer-fee": (message) => message,
      "token-2022-extension": (message) => message,
      "fiat24-internal-account": (message) =>
        `Fiat24 account #${message} is an issuer-only account (first digit 9), not a client account — this is not a payment to a person`,
      "fiat24-card-pull": () =>
        "The Fiat24 card contract can take up to this allowance at any time, without asking you, whenever the issuer authorises a card payment",
      "fiat24-unlimited-approval": (role) =>
        `Danger: an unlimited allowance lets the Fiat24 ${role === "card" ? "card" : "top-up and exchange"} contract take your entire balance of this token`,
      "fiat24-issuer-rate": () =>
        "Fiat24 sets the rate when the transaction runs; there is no minimum you will receive",
      "fiat24-exact-out-unbounded": () =>
        "What you pay is bounded only by your allowance for the Fiat24 top-up and exchange contract",
      "fiat24-payee-offchain": () =>
        "Fiat24 picks the receiving bank account off-chain from this payee; the wallet cannot verify who receives the payout",
      "fiat24-swap-quote": () =>
        "The swap to USDC is priced inside the transaction itself; you set no slippage limit",
      "fiat24-account-link": () =>
        "Opening the account permanently links this address to the identity you verify with Fiat24",
      "fiat24-account-move": (message) =>
        `Danger: this moves control of Fiat24 account ${message} — its money and the identity verified for it`,
      "fiat24-account-burn": () =>
        "Opening the account burns F24 at the price Fiat24 sets for this account number — up to your F24 allowance for the Fiat24 account contract",
      "unusual-own-output": () =>
        "Funds sent to your own address at an unusual path may not appear in this wallet",
      "unconfirmed-signer-output": (message) =>
        `Danger: the device never confirmed the key behind ${message} — it may not be yours. Check an address of this account on the device before sending to it`,
    },
    bridgeLine: (network, amount, to, deadline, refundTo) =>
      `Bridge to ${network}: receive at least ${amount} at ${to}; refunded to ${refundTo} if not filled by ${deadline} (UTC)`,
    delegateTo: (name, version) =>
      `Delegate this account to ${name} v${version}; the contract can execute calls on its behalf`,
    revokeDelegation: "Revoke this account's contract delegation",
    stakeRole: { staker: "staker", withdrawer: "withdrawer" },
    stakeAuthority: (account, role, authority) =>
      `Give ${authority} the ${role} authority over stake account ${account}`,
    hlChain: { Mainnet: "Hyperliquid Mainnet", Testnet: "Hyperliquid Testnet" },
    hlUsdSend: (amount, destination) => `Send ${amount} USDC to ${destination} on Hyperliquid`,
    hlWithdraw: (amount, destination) =>
      `Withdraw ${amount} USDC from Hyperliquid to ${destination} through the Hyperliquid bridge`,
    hlWithdrawFee: "Hyperliquid charges a withdrawal fee",
    hlSpotSend: (amount, token, destination) =>
      `Send ${amount} of token ${token} to ${destination} on Hyperliquid`,
    hlTokenId: "The wallet cannot verify the token's name; check its id",
    hlClassTransfer: (amount, toPerp) =>
      toPerp
        ? `Move ${amount} USDC from your Hyperliquid spot balance to perps`
        : `Move ${amount} USDC from your Hyperliquid perps balance to spot`,
    hlDex: (dex) => (dex === "" ? "perps" : dex === "spot" ? "spot" : `DEX ${dex}`),
    hlSendAsset: (amount, token, sourceDex, destination, destinationDex) =>
      `Send ${amount} of token ${token} from ${sourceDex} to ${destinationDex} of ${destination}`,
    hlSubAccount: (address) => `From sub-account ${address}`,
    hlStakeDeposit: (hype) => `Move ${hype} HYPE from your spot balance into staking`,
    hlStakeWithdraw: (hype) =>
      `Move ${hype} HYPE from staking to your spot balance; it arrives after Hyperliquid's 7-day unstaking queue`,
    hlDelegate: (hype, validator) => `Delegate ${hype} HYPE to validator ${validator}`,
    hlUndelegate: (hype, validator) => `Undelegate ${hype} HYPE from validator ${validator}`,
    hlApproveAgent: (agent, name) =>
      name === undefined
        ? `Approve agent ${agent} (unnamed)`
        : `Approve agent ${agent} named "${name}"`,
    hlAgentExpiry: (date) => `Valid until ${date} (UTC)`,
    hlAgentNoExpiry: "No expiry in the name: Hyperliquid's default applies",
    hlAgentHeld: "The agent key is held by this wallet",
    hlAgentNotHeld:
      "The agent key is not held by this wallet: whoever holds it can trade this account",
    hlAgentPowers:
      "The agent can trade for this account and its sub-accounts and move funds inside Hyperliquid, including into vaults, without asking you. It cannot withdraw or send funds to other accounts.",
    hlBuilderFee: (builder, rate) =>
      `Allow builder ${builder} to charge up to ${rate} of each order's value`,
    pmOrderTitle: "Confirm order",
    pmExchange: (name, address) => `Polymarket ${name} ${address}`,
    pmProxyFunds: (maker) => `Funds from your Polymarket proxy wallet ${maker}`,
    pmSafeFunds: (maker) => `Funds from your Polymarket Safe ${maker}`,
    pmDepositFunds: (maker) =>
      `Funds from deposit wallet ${maker}; only its owner's signature makes this order valid`,
    pmBuyShares: (shares, tokenId) => `Buy at least ${shares} shares of outcome token ${tokenId}`,
    pmPayMax: (pusd, price) => `Pay at most ${pusd} pUSD (price ${price} pUSD per share)`,
    pmSellShares: (shares, tokenId) => `Sell ${shares} shares of outcome token ${tokenId}`,
    pmReceiveMin: (pusd, price) =>
      `Receive at least ${pusd} pUSD before fees (price ${price} pUSD per share)`,
    pmFeeSetAtMatch:
      "Polymarket sets the trading fee when the order is matched; this signature does not cap it",
    pmBuilder: (hex) => `Builder code ${hex}`,
    pmMetadata: (hex) => `Order metadata ${hex}`,
    pmAuthFor: (address) => `Create or derive Polymarket API credentials for ${address}`,
    pmAuthTime: (date) => `Time ${date} (UTC)`,
    pmAuthNonce: (nonce) => `Credential nonce ${nonce}`,
    pmAuthScope:
      "The credentials authenticate account requests such as cancelling orders; every order still needs your signature",
    pmBatchHeader: (wallet, nonce, deadline) =>
      `Polymarket deposit wallet ${wallet}, batch ${nonce}, valid until ${deadline} (UTC)`,
    pmReceiveAt: (amount, to, recipient) =>
      `Receive ${amount} at ${to}${recipient === "self" ? " (this wallet)" : recipient === "signer" ? " (your account)" : ""}`,
    pmRedeemWhole: (system, conditionId) =>
      `Redeem your whole outcome 0 and outcome 1 balance of Polymarket ${system} condition ${conditionId}`,
    pmRedeemShares: (shares, outcome, system, conditionId) =>
      `Redeem ${shares} shares of outcome ${outcome} of Polymarket ${system} condition ${conditionId}`,
    pmRedeemPayout:
      "The pUSD payout is set by the market's on-chain resolution and paid to this wallet; this signature does not fix its amount",
    pmMergeShares: (amount, system, conditionId) =>
      `Merge ${amount} shares each of outcome 0 and outcome 1 of Polymarket ${system} condition ${conditionId} into ${amount} pUSD, paid to this wallet`,
    polymarketFunction:
      "The wallet cannot describe this Polymarket call: an unrecognised function or off-shape arguments of a pinned Polymarket collateral ramp, adapter or V2 Router",
    stakeCreate: (account, amount) => `Create stake account ${account} with ${amount}`,
    stakeDelegate: (account, validator) =>
      `Delegate stake account ${account} to validator ${validator}`,
    stakeDeactivate: (account) => `Deactivate stake ${account}`,
    stakeWithdraw: (amount, account, to) => `Withdraw ${amount} from ${account} to ${to}`,
    stakeSplit: (amount, account, to) => `Split ${amount} from stake account ${account} into ${to}`,
    lidoSubmit: (amount, receive) => `Stake ${amount} with Lido, receive about ${receive}`,
    lidoRequest: (amount, owner) =>
      `Request withdrawal of ${amount}; the claim NFT goes to ${owner}`,
    lidoClaim: (ids) => `Claim Lido withdrawals ${ids}`,
    tronFreeze: (amount, resource) => `Stake ${amount} for ${resource}`,
    tronUnfreeze: (amount, resource) =>
      `Unstake ${amount} of ${resource}; it can be withdrawn after the network's waiting period`,
    tronDelegateResource: (resource, amount, receiver, lock) =>
      `Delegate the ${resource} of ${amount} staked to ${receiver}${lock}`,
    tronLockDefault: ", locked for the default 86400 blocks (about 72 h)",
    tronLock: (blocks, hours) => `, locked for ${blocks} blocks (about ${hours} h)`,
    tronUndelegateResource: (resource, amount, receiver) =>
      `Reclaim the ${resource} of ${amount} staked from ${receiver}`,
    tronWithdrawUnfrozen: "Withdraw all unstaked TRX whose waiting period has ended",
    tronCancelUnfreeze:
      "Cancel all pending unstakes, re-staking them, and withdraw those already expired",
    tronClaimRewards: "Claim voting rewards to this account",
    tronVoteHeader: "Replace all current votes of this account with:",
    tronVote: (count, witness) => `${count} votes for super representative ${witness}`,
    tronTakeover: (addresses) =>
      `Account takeover: this gives control of this account to ${addresses.join(", ")}. Whoever holds these keys can move all of its assets.`,
    tronContract: (name) =>
      `The wallet does not support the TRON contract ${name} and cannot show what it does`,
    tronField: "This transaction carries fields the wallet cannot show",
    tronPermissionKind: { owner: "Owner", witness: "Witness", active: "Active" },
    tronPermission: (kind, name, threshold, keys, operations) =>
      `${kind} permission "${name}": threshold ${threshold}; keys ${keys.map((k) => `${k.address} (weight ${k.weight})`).join(", ")}${operations === undefined ? "" : operations.length === 0 ? "; allows no transactions" : `; allows ${operations.join(", ")}`}`,
    tronPermissionId: (id) => `Signs under permission ${id} of this account`,
    memoHeading: "Memo:",
    memoData: (hex) => `Memo data ${hex}`,
    memoLength: (n) => `Memo of ${n} bytes`,
    tronExpires: (datetime) => `Expires ${datetime} (UTC)`,
    tronFeeLimit: (fee) => `Max fee ${fee} for energy; bandwidth fees may be charged in addition`,
    tronBandwidthFee: "Bandwidth or account-activation fees may be charged",
    tronResource: { bandwidth: "Bandwidth", energy: "Energy", "tron-power": "TRON Power" },
    authAnyone: "Anyone holding this signature can submit the transfer",
    authOnlyRecipient: (to) => `Only ${to} can submit the transfer`,
    authWindow: (after, before) =>
      after !== undefined && before !== undefined
        ? `Valid after ${after} and before ${before} (UTC)`
        : before === undefined
          ? after === undefined
            ? "No expiry"
            : `Valid after ${after} (UTC); no expiry`
          : `Valid before ${before} (UTC)`,
    authCancel: (nonce) => `Cancel the unused transfer authorization ${nonce}; no funds move`,
    morphoGrant: (x) =>
      `Let ${x} manage your Morpho positions: it can withdraw your supplied assets and collateral and borrow against your collateral, sending the funds anywhere`,
    morphoRevoke: (x) => `Revoke ${x}'s authority over your Morpho positions`,
    aaveCredit: (x, amount) =>
      `Let ${x} borrow up to ${amount} on your Aave credit: you owe the debt and your collateral backs it`,
    aaveRevoke: (x, asset) => `Revoke ${x}'s Aave borrowing allowance for ${asset}`,
    authorityUnverified: (c) => `The wallet does not know contract ${c}; it may grant other powers`,
    snapshotAlias: (x) => `Let ${x} vote, create proposals and act on Snapshot as you`,
    signatureDeadline: (date) => `This signature can be used until ${date} (UTC)`,
    fcAddKey: (key, fid) =>
      `Add signer key ${key} to your Farcaster account, requested by app fid ${fid}; until you remove it, it can publish posts, reactions and follows as you`,
    fcKeyRequest: (fid, key) => `As app fid ${fid}, request signer key ${key} for a Farcaster user`,
    fiat24SendToAccount: (amount, account) =>
      `Send ${amount} to Fiat24 account #${account} (whoever holds it when the transaction runs)`,
    fiat24Spender: { card: " (Fiat24 card)", deposit: " (Fiat24 top-up and exchange)" },
    fiat24Function:
      "The wallet cannot describe this Fiat24 call: an unrecognised function of a Fiat24 contract, or a Fiat24 function sent to another contract or network",
    fiat24ReceiveAtRate: (symbol) =>
      `Receive ${symbol} at the rate Fiat24 sets when the transaction runs — no minimum`,
    fiat24ExactOut: (amount, pay) => `Receive ${amount}; pay ${pay} at the rate Fiat24 sets`,
    fiat24Payout: (amount) => `Pay out ${amount} by bank transfer to a Fiat24 payee`,
    fiat24PayoutPayee: (payee) => `Fiat24 payee ${payee}`,
    fiat24PayoutPurpose: (purposeId) => `Purpose ${purposeId}`,
    fiat24PayoutReference: (ref) => `Fiat24 reference ${ref}`,
    fiat24OpenAccount: (account) => `Open Fiat24 account #${account} for this address`,
    fiat24Grant:
      "This is a Fiat24 account access grant: until it expires, anyone holding the signature can read your profile and card details and change cards, payees and your email. The wallet signs Fiat24 grants only when it builds them itself.",
    fiat24SessionTitle: "Allow Fiat24 account access",
    fiat24SessionBearer: (date) =>
      `A bearer grant for the Fiat24 account of the signing address, valid until ${date} (UTC)`,
    fiat24SessionPower:
      "Until then, the holder can read your Fiat24 profile, contact data and card details, and create or change cards, payees and your email — the card one-time-password channel",
    fiat24SessionSigns: (message) => `Signs: ${message}`,
    clearApproval: (asset, id) => `Clear the approval on ${asset} #${id}`,
    delegateRevoked: (account) => `Revoke the delegate of token account ${account}`,
  },
  spark: {
    titles: {
      transfer: "Confirm Spark transfer",
      lightning: "Confirm Lightning payment",
      exit: "Confirm withdrawal",
      onchain: "Confirm on-chain send",
      token: "Confirm token transfer",
    },
    send: (sats, to) => `Send ${sats} sats to ${to}`,
    pay: (sats, hash) => `Pay ${sats} sats, payment hash ${hash}`,
    payOpen: (hash) => `Pay a Lightning invoice, payment hash ${hash}`,
    withdraw: (sats, address) => `Withdraw ${sats} sats to ${address}`,
    maxFee: (maxFee) => `Max fee ${maxFee} sats`,
    sendToken: (amount, token, to) => `Send ${amount} of token ${token} to ${to}`,
  },
  device: {
    clear: "the device shows the full request — check it on the device",
    blind: "the device cannot show this request in full — signing is blind",
  },
  cardText: {
    opName: {
      status: "Card status",
      add: "Add card",
      accounts: "Load accounts",
      health: "Card check",
      "change-access": "Change access code",
      erase: "Erase card",
      create: "Create card wallet",
      transfer: "Provision card",
      reseal: "Reseal card",
      sign: "Sign",
    },
    tapRetry: (name) => `${name} — tap the card again to continue`,
    tapRetryCard: (name, card) => `${name} — tap card ${card} again to continue`,
    tapHold: (name) => `${name} — hold a qntx card to the reader`,
    tapHoldCard: (name, card) => `${name} — hold card ${card} to the reader`,
    accessCode: "Enter this card's access code",
    accessCodeCard: (card) => `Enter the access code for card ${card}`,
    lastAttempt: (base) => `${base} — last attempt, a wrong code erases this card`,
    attemptsLeft: (base, remaining) => `${base} — ${remaining} left`,
    newAccessCode: "Choose a new access code (8–64 printable characters; 6–7 needs a second entry)",
    confirmShort: "The code is short — enter it again to confirm",
    confirmAgain: "Enter the new access code again",
    shortId: "Enter the short ID printed on the card",
    signAny: "Tap a qntx card to sign",
    signCard: (card) => `Tap card ${card} to sign`,
    tampered: "Someone else tried codes on this card",
    unchanged: "Access code not changed — the old code still applies",
  },
  hyperliquidAgent: {
    title: "Approve Hyperliquid agent",
    agent: (name, scope) => `Hyperliquid trading agent "${name}" on ${scope}`,
    validUntil: (day) => `Valid until ${day}`,
    budget: (notional) => `Buy budget: ${notional} (sum of price × size of buys, quote currency)`,
    leverage: (max) => `Max leverage: ${max}x`,
    capPerp: "Max size, buys and sells — perp: ",
    capSpot: "Max size, buys and sells — spot: ",
    sells: "Sells may fill at any price the exchange accepts",
    remaining: (left) => `Remaining buy budget: ${left}`,
  },
};
