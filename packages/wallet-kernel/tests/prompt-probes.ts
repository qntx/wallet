// oxlint-disable typescript/no-unsafe-type-assertion, typescript/no-restricted-types -- the probe machinery is type-erased by design; null is the mapped-type sentinel for probeless string leaves
/**
 * The probe table every prompt-locale invariant test renders: one or more sentinel argument tuples
 * for every template function of `PromptTable`, typed so a key added to the table without a probe
 * fails typecheck. Sentinels are unique per argument — strings as `⟦name⟧`, numbers in the 73xx
 * range — so a locale dropping, duplicating or altering a passed-through value shows as a multiset
 * mismatch against en. Closed-enum arguments that a locale legitimately translates (the Hyperliquid
 * deposit dex, `hlDex`'s "" and "spot") probe their realistic values, not sentinels.
 */
import type { PromptTable } from "../src/locales/table.ts";
import { PROMPT_TABLES } from "../src/prompts.ts";
import type { PromptLocale } from "../src/prompts.ts";

export type Probes<T> = {
  [K in keyof T]: T[K] extends (...a: infer A) => unknown
    ? ReadonlyArray<A>
    : T[K] extends string
      ? null
      : Probes<T[K]>;
};

const KP = { title: null, description: null } as const;

export const PROBES: Probes<PromptTable> = {
  core: {
    unlock: KP,
    create: KP,
    "export-mnemonic": KP,
    "export-private-key": KP,
    "delete-wallet": KP,
    "remove-private-key": KP,
    backup: KP,
    "disable-backup": KP,
    "manage-factors": KP,
    "app-lock": KP,
    "enable-blind-signing": KP,
    "disable-blind-signing": KP,
    reset: KP,
  },
  card: {
    "card-add": [["⟦card.cards⟧"]],
    "card-change-access": [["⟦card.cards⟧"]],
    "card-erase": [["⟦card.cards⟧"]],
    "card-create": [["⟦card.cards⟧"]],
    "card-transfer": [["⟦card.cards⟧"]],
    "card-reseal": [["⟦card.cards⟧"]],
    "card-forget-access": [["⟦card.cards⟧"]],
  },
  hardware: {
    "hardware-pair": [["⟦hw.device⟧", 7301]],
    "hardware-accounts": [["⟦hw.device⟧", 7302]],
  },
  exportAccount: {
    title: null,
    share: [[7303]],
    unconfirmed: [["⟦ea.path⟧"]],
    evmAccount: [["⟦ea.evmpath⟧"]],
    leaf: [
      ["EVM", 7304, "⟦ea.leafpath⟧"],
      ["TRON", 7305, "⟦ea.leafpath2⟧"],
      ["Solana", 7306, "⟦ea.leafpath3⟧"],
    ],
    btcAccount: [["⟦ea.template⟧", "⟦ea.network⟧", 7307, "⟦ea.btcpath⟧"]],
    btcTemplate: {
      "btc.bip44": null,
      "btc.bip49": null,
      "btc.bip84": null,
      "btc.bip86": null,
    },
  },
  backupPassword: {
    choose: null,
    again: null,
    mismatch: null,
    short: null,
    enter: null,
  },
  backupCredentialName: null,
  sessionApprovalCode: [["⟦session.code⟧"]],
  chain: {
    titles: {
      transfer: null,
      approve: null,
      "contract-call": null,
      swap: null,
      message: null,
      authorization: null,
      batch: null,
      stake: null,
      bridge: null,
      payout: null,
    },
    blindTitle: null,
    blindBytes: null,
    textHazard: {
      "digest-length": null,
      "hidden-characters": null,
      "encoded-bytes": null,
    },
    bytesData: [["⟦bytes.hex⟧"]],
    bytesLength: [[7308]],
    otherOutflows: null,
    unverifiedEffects: null,
    externalInputs: null,
    solanaPrograms: [["⟦sol.ids⟧"]],
    solanaProgramsWarning: null,
    solanaLookupTable: null,
    programAuthority: [
      ["⟦pa.program⟧", true],
      ["⟦pa.program⟧", false],
    ],
    programAuthorityAccounts: [
      ["⟦pa.program2⟧", ["⟦pa.item1⟧"]],
      ["⟦pa.program2⟧", ["⟦pa.item1⟧", "⟦pa.item2⟧"]],
    ],
    programAuthorityYours: [["⟦pa.symbol⟧", "⟦pa.address⟧"]],
    programAuthorityMaybeYours: [["⟦pa.maybeaddr⟧"]],
    programAuthorityUnbounded: [["⟦pa.program3⟧"]],
    tokenFunction: [["⟦tf.symbol⟧", "⟦tf.address⟧"]],
    accountCode: null,
    callContract: [["⟦cc.address⟧", "⟦cc.selector⟧"]],
    deployContract: [["⟦dc.address⟧"]],
    signInTitle: null,
    signInTo: [["⟦si.domain⟧"]],
    signInAccount: [["⟦si.address⟧"]],
    signInUri: [["⟦si.uri⟧"]],
    signInMalformed: null,
    messageHeading: null,
    omitted: [[7309]],
    typedApp: [["⟦td.name⟧"]],
    typedContract: [["⟦td.address⟧"]],
    typedType: [["⟦td.type⟧"]],
    typedUnverified: null,
    typedField: [["⟦td.path⟧", "⟦td.value⟧"]],
    typedCommitment: null,
    typedVariant: null,
    typedOversize: null,
    orderGive: [["⟦og.amount⟧"]],
    orderReceive: [["⟦or.recipient⟧", "⟦or.amount⟧"]],
    anyTokenOf: [["⟦at.token⟧"]],
    tokenInSet: [["⟦ts.token⟧", "⟦ts.root⟧"]],
    zoneRestriction: [["⟦zr.zone⟧"]],
    moreItems: [[7310]],
    moreLines: [[7311]],
    orderHeader: [["⟦oh.name⟧", "⟦oh.maker⟧"]],
    orderGiveAtMost: [["⟦oga.amount⟧"]],
    orderReceiveAtLeast: [["⟦ora.recipient⟧", "⟦ora.amount⟧"]],
    orderExpiry: [["⟦oe.date⟧"]],
    orderNoExpiry: null,
    orderPartialFill: null,
    orderAllowedSender: [["⟦oas.suffix⟧"]],
    orderExclusiveFiller: [["⟦oef.filler⟧"]],
    safeTransaction: [["⟦st.safe⟧", "⟦st.nonce⟧"]],
    safeDelegatecall: [["⟦sd.target⟧"]],
    safeRefund: [
      ["⟦sr.receiver⟧", "⟦sr.amount⟧", "⟦sr.price⟧"],
      [undefined, "⟦sr.amount2⟧", "⟦sr.price2⟧"],
    ],
    send: [["⟦send.amount⟧", "⟦send.to⟧"]],
    sendTokenAccount: [["⟦sta.amount⟧", "⟦sta.tokenAccount⟧", "⟦sta.to⟧"]],
    sendToOwner: [["⟦sto.amount⟧", "⟦sto.owner⟧", "⟦sto.tokenAccount⟧"]],
    sendOwnUnusual: [["⟦sou.amount⟧", "⟦sou.to⟧", "⟦sou.path⟧"]],
    burn: [["⟦burn.amount⟧"]],
    burnTokenAccount: [["⟦bta.amount⟧", "⟦bta.account⟧"]],
    allow: [["⟦allow.spender⟧", "⟦allow.amount⟧"]],
    unlimited: [["⟦unl.asset⟧"]],
    revoke: [["⟦rev.spender⟧", "⟦rev.asset⟧"]],
    increase: [["⟦inc.spender⟧", "⟦inc.amount⟧"]],
    decrease: [["⟦dec.spender⟧", "⟦dec.amount⟧"]],
    takeOnce: [["⟦to.spender⟧", "⟦to.amount⟧"]],
    viaPermit2: null,
    viaAllowanceHolder: null,
    receiveMin: [["⟦rm.amount⟧", "⟦rm.to⟧"]],
    platformFee: [[7318, "⟦pf.account⟧"]],
    settlerFee: [["⟦sf.bps⟧", "⟦sf.asset⟧", "⟦sf.recipient⟧"]],
    receiveMinTokenAccount: [["⟦rmt.amount⟧", "⟦rmt.tokenAccount⟧"]],
    hyperliquidDeposit: [
      ["⟦hld.amount⟧", "perps", "⟦hld.recipient⟧"],
      ["⟦hld.amount2⟧", "spot", "⟦hld.recipient2⟧"],
    ],
    hyperliquidFee: [["⟦hlf.amount⟧"]],
    until: [["⟦until.date⟧"]],
    operatorAllow: [["⟦oa.spender⟧", "⟦oa.asset⟧"]],
    operatorRevoke: [["⟦orv.spender⟧", "⟦orv.asset⟧"]],
    maxFee: [["⟦mf.fee⟧"]],
    feeUnknown: null,
    networkLine: [["⟦nl.label⟧"]],
    unknownEvmChain: [[7312]],
    unverifiedToken: [["⟦ut.amount⟧", "⟦ut.asset⟧"]],
    delegateTo: [["⟦dt.name⟧", "⟦dt.version⟧"]],
    revokeDelegation: null,
    stakeCreate: [["⟦sc.account⟧", "⟦sc.amount⟧"]],
    stakeDelegate: [["⟦sd.account⟧", "⟦sd.validator⟧"]],
    stakeDeactivate: [["⟦sde.account⟧"]],
    stakeWithdraw: [["⟦sw.amount⟧", "⟦sw.account⟧", "⟦sw.to⟧"]],
    stakeSplit: [["⟦ss.amount⟧", "⟦ss.account⟧", "⟦ss.to⟧"]],
    lidoSubmit: [["⟦ls.amount⟧", "⟦ls.receive⟧"]],
    lidoRequest: [["⟦lr.amount⟧", "⟦lr.owner⟧"]],
    lidoClaim: [["⟦lc.ids⟧"]],
    tronFreeze: [["⟦tf.amount⟧", "⟦tf.resource⟧"]],
    tronUnfreeze: [["⟦tu.amount⟧", "⟦tu.resource⟧"]],
    tronDelegateResource: [
      ["⟦tdr.resource⟧", "⟦tdr.amount⟧", "⟦tdr.receiver⟧", ""],
      ["⟦tdr.resource⟧", "⟦tdr.amount⟧", "⟦tdr.receiver⟧", "⟦tdr.lock⟧"],
    ],
    tronLockDefault: null,
    tronLock: [["⟦tl.blocks⟧", "⟦tl.hours⟧"]],
    tronUndelegateResource: [["⟦tur.resource⟧", "⟦tur.amount⟧", "⟦tur.receiver⟧"]],
    tronWithdrawUnfrozen: null,
    tronCancelUnfreeze: null,
    tronClaimRewards: null,
    tronVoteHeader: null,
    tronVote: [["⟦tv.count⟧", "⟦tv.witness⟧"]],
    tronTakeover: [[["⟦tt.addr1⟧"]], [["⟦tt.addr1⟧", "⟦tt.addr2⟧"]]],
    tronContract: [["⟦tc.name⟧"]],
    tronField: null,
    tronPermissionKind: { owner: null, witness: null, active: null },
    tronPermission: [
      [
        "⟦tp.kind⟧",
        "⟦tp.name⟧",
        "⟦tp.threshold⟧",
        [{ address: "⟦tp.keyaddr⟧", weight: "⟦tp.weight⟧" }],
        undefined,
      ],
      [
        "⟦tp.kind⟧",
        "⟦tp.name⟧",
        "⟦tp.threshold⟧",
        [{ address: "⟦tp.keyaddr⟧", weight: "⟦tp.weight⟧" }],
        [],
      ],
      [
        "⟦tp.kind⟧",
        "⟦tp.name⟧",
        "⟦tp.threshold⟧",
        [{ address: "⟦tp.keyaddr⟧", weight: "⟦tp.weight⟧" }],
        ["⟦tp.op1⟧", "⟦tp.op2⟧"],
      ],
    ],
    tronPermissionId: [[7313]],
    memoHeading: null,
    memoData: [["⟦tmd.hex⟧"]],
    memoLength: [[7314]],
    tronExpires: [["⟦te.datetime⟧"]],
    tronFeeLimit: [["⟦tfl.fee⟧"]],
    tronBandwidthFee: null,
    tronResource: { bandwidth: null, energy: null, "tron-power": null },
    warnings: {
      "stake-lockup": [["⟦w.message⟧"]],
      "sighash-single-anyonecanpay": [["⟦w.message⟧"]],
      "permit2-witness": [["⟦w.message⟧"]],
      "delegation-replaced": [["⟦w.message⟧"]],
      "token-2022-transfer-fee": [["⟦w.message⟧"]],
      "token-2022-extension": [["⟦w.message⟧"]],
      "fiat24-internal-account": [["⟦w.message⟧"]],
      "fiat24-card-pull": [["⟦w.message⟧"]],
      "fiat24-unlimited-approval": [["card"], ["deposit"]],
      "fiat24-issuer-rate": [["⟦w.message⟧"]],
      "fiat24-exact-out-unbounded": [["⟦w.message⟧"]],
      "fiat24-payee-offchain": [["⟦w.message⟧"]],
      "fiat24-swap-quote": [["⟦w.message⟧"]],
      "fiat24-account-link": [["⟦w.message⟧"]],
      "fiat24-account-move": [["⟦w.message⟧"]],
      "fiat24-account-burn": [["⟦w.message⟧"]],
      "unusual-own-output": [["⟦w.message⟧"]],
      "unconfirmed-signer-output": [["⟦w.message⟧"]],
    },
    bridgeLine: [["⟦bl.network⟧", "⟦bl.amount⟧", "⟦bl.to⟧", "⟦bl.deadline⟧", "⟦bl.refundTo⟧"]],
    stakeAuthority: [["⟦sa.account⟧", "⟦sa.role⟧", "⟦sa.authority⟧"]],
    stakeRole: { staker: null, withdrawer: null },
    hlChain: { Mainnet: null, Testnet: null },
    hlUsdSend: [["⟦hl.amount⟧", "⟦hl.destination⟧"]],
    hlWithdraw: [["⟦hl.amount⟧", "⟦hl.destination⟧"]],
    hlWithdrawFee: null,
    hlSpotSend: [["⟦hl.amount⟧", "⟦hl.token⟧", "⟦hl.destination⟧"]],
    hlTokenId: null,
    hlClassTransfer: [
      ["⟦hl.amount⟧", true],
      ["⟦hl.amount⟧", false],
    ],
    hlDex: [[""], ["spot"], ["⟦hl.dex⟧"]],
    hlSendAsset: [
      ["⟦hl.amount⟧", "⟦hl.token⟧", "⟦hl.sourceDex⟧", "⟦hl.destination⟧", "⟦hl.destinationDex⟧"],
    ],
    hlSubAccount: [["⟦hl.address⟧"]],
    hlStakeDeposit: [["⟦hl.hype⟧"]],
    hlStakeWithdraw: [["⟦hl.hype⟧"]],
    hlDelegate: [["⟦hl.hype⟧", "⟦hl.validator⟧"]],
    hlUndelegate: [["⟦hl.hype⟧", "⟦hl.validator⟧"]],
    hlApproveAgent: [
      ["⟦hl.agent⟧", undefined],
      ["⟦hl.agent⟧", "⟦hl.agentname⟧"],
    ],
    hlAgentExpiry: [["⟦hl.date⟧"]],
    hlAgentNoExpiry: null,
    hlAgentHeld: null,
    hlAgentNotHeld: null,
    hlAgentPowers: null,
    hlBuilderFee: [["⟦hl.builder⟧", "⟦hl.rate⟧"]],
    pmOrderTitle: null,
    pmExchange: [["⟦pm.name⟧", "⟦pm.address⟧"]],
    pmProxyFunds: [["⟦pm.maker⟧"]],
    pmSafeFunds: [["⟦pm.maker⟧"]],
    pmDepositFunds: [["⟦pm.maker⟧"]],
    pmBuyShares: [["⟦pm.shares⟧", "⟦pm.tokenId⟧"]],
    pmPayMax: [["⟦pm.pusd⟧", "⟦pm.price⟧"]],
    pmSellShares: [["⟦pm.shares⟧", "⟦pm.tokenId⟧"]],
    pmReceiveMin: [["⟦pm.pusd⟧", "⟦pm.price⟧"]],
    pmFeeSetAtMatch: null,
    pmBuilder: [["⟦pm.hex⟧"]],
    pmMetadata: [["⟦pm.hex⟧"]],
    pmAuthFor: [["⟦pm.address⟧"]],
    pmAuthTime: [["⟦pm.date⟧"]],
    pmAuthNonce: [["⟦pm.nonce⟧"]],
    pmAuthScope: null,
    pmBatchHeader: [["⟦pm.wallet⟧", "⟦pm.nonce⟧", "⟦pm.deadline⟧"]],
    pmReceiveAt: [
      ["⟦pmr.amount⟧", "⟦pmr.to⟧", "self"],
      ["⟦pmr.amount2⟧", "⟦pmr.to2⟧", "signer"],
      ["⟦pmr.amount3⟧", "⟦pmr.to3⟧", "other"],
    ],
    pmRedeemWhole: [["⟦pmw.system⟧", "⟦pmw.condition⟧"]],
    pmRedeemShares: [["⟦pms.shares⟧", "⟦pms.outcome⟧", "⟦pms.system⟧", "⟦pms.condition⟧"]],
    pmRedeemPayout: null,
    pmMergeShares: [["⟦pmm.amount⟧", "⟦pmm.system⟧", "⟦pmm.condition⟧"]],
    polymarketFunction: null,
    authAnyone: null,
    authOnlyRecipient: [["⟦auth.to⟧"]],
    authWindow: [
      ["⟦auth.after⟧", "⟦auth.before⟧"],
      ["⟦auth.after⟧", undefined],
      [undefined, "⟦auth.before⟧"],
      [undefined, undefined],
    ],
    authCancel: [["⟦auth.nonce⟧"]],
    morphoGrant: [["⟦mg.x⟧"]],
    morphoRevoke: [["⟦mr.x⟧"]],
    aaveCredit: [["⟦ac.x⟧", "⟦ac.amount⟧"]],
    aaveRevoke: [["⟦ar.x⟧", "⟦ar.asset⟧"]],
    authorityUnverified: [["⟦au.c⟧"]],
    snapshotAlias: [["⟦sa.x⟧"]],
    signatureDeadline: [["⟦sd.date⟧"]],
    fcAddKey: [["⟦fc.key⟧", "⟦fc.fid⟧"]],
    fcKeyRequest: [["⟦fc.fid⟧", "⟦fc.key⟧"]],
    fiat24SendToAccount: [["⟦f24.amount⟧", "⟦f24.account⟧"]],
    fiat24Spender: { card: null, deposit: null },
    fiat24Function: null,
    fiat24ReceiveAtRate: [["⟦f24.symbol⟧"]],
    fiat24ExactOut: [["⟦f24.amount⟧", "⟦f24.pay⟧"]],
    fiat24Payout: [["⟦f24.amount⟧"]],
    fiat24PayoutPayee: [["⟦f24.payee⟧"]],
    fiat24PayoutPurpose: [["⟦f24.purposeId⟧"]],
    fiat24PayoutReference: [["⟦f24.ref⟧"]],
    fiat24OpenAccount: [["⟦f24.account⟧"]],
    fiat24Grant: null,
    fiat24SessionTitle: null,
    fiat24SessionBearer: [["⟦f24.date⟧"]],
    fiat24SessionPower: null,
    fiat24SessionSigns: [["⟦f24.message⟧"]],
    clearApproval: [["⟦ca.asset⟧", "⟦ca.id⟧"]],
    delegateRevoked: [["⟦dr.account⟧"]],
  },
  spark: {
    titles: {
      transfer: null,
      lightning: null,
      exit: null,
      onchain: null,
      token: null,
    },
    send: [[7315, "⟦sp.to⟧"]],
    pay: [[7316, "⟦sp.hash⟧"]],
    payOpen: [["⟦sp.hash⟧"]],
    withdraw: [[7317, "⟦sp.address⟧"]],
    maxFee: [[7319]],
    sendToken: [["⟦sp.amount⟧", "⟦sp.token⟧", "⟦sp.to⟧"]],
  },
  device: { clear: null, blind: null },
  cardText: {
    opName: {
      status: null,
      add: null,
      accounts: null,
      health: null,
      "change-access": null,
      erase: null,
      create: null,
      transfer: null,
      reseal: null,
      sign: null,
    },
    tapRetry: [["⟦ct.name⟧"]],
    tapRetryCard: [["⟦ct.name⟧", "⟦ct.card⟧"]],
    tapHold: [["⟦ct.name⟧"]],
    tapHoldCard: [["⟦ct.name⟧", "⟦ct.card⟧"]],
    accessCode: null,
    accessCodeCard: [["⟦ct.card⟧"]],
    lastAttempt: [["⟦ct.base⟧"]],
    attemptsLeft: [
      ["⟦ct.base⟧", 1],
      ["⟦ct.base⟧", 7320],
    ],
    newAccessCode: null,
    confirmShort: null,
    confirmAgain: null,
    shortId: null,
    signAny: null,
    signCard: [["⟦ct.card⟧"]],
    tampered: null,
    unchanged: null,
  },
  hyperliquidAgent: {
    title: null,
    agent: [["⟦ha.name⟧", "⟦ha.scope⟧"]],
    validUntil: [["⟦ha.day⟧"]],
    budget: [["⟦ha.notional⟧"]],
    leverage: [["⟦ha.max⟧"]],
    capPerp: null,
    capSpot: null,
    sells: null,
    remaining: [["⟦ha.left⟧"]],
  },
};

type Rendered = {
  readonly key: string;
  readonly args: number;
  readonly text: string;
  /** The sentinels of this probe tuple — every `⟦…⟧` string and each number as decimal. */
  readonly sentinels: ReadonlyArray<string>;
};

const isPrompt = (value: unknown): value is { title: string; description: string } =>
  typeof value === "object" && value !== null && "title" in value && "description" in value;

const renderValue = (value: unknown): string => {
  if (typeof value === "string") {
    return value;
  }
  if (isPrompt(value)) {
    return `${value.title}\n${value.description}`;
  }
  throw new Error(`probe rendered an unexpected value: ${String(value)}`);
};

/**
 * Every probe rendering of one locale: `{ key, args, text }` where `key` is the dotted path into
 * the table, `args` the index of the probe tuple (0 for plain strings) and `text` the rendered
 * output — a KeystorePrompt as title and description joined with a newline.
 */
export function renderProbes(locale: PromptLocale): ReadonlyArray<Rendered> {
  const out: Rendered[] = [];
  const walk = (table: unknown, probes: unknown, path: string): void => {
    if (typeof table === "string") {
      out.push({ key: path, args: 0, text: table, sentinels: [] });
      return;
    }
    if (typeof table === "function") {
      const tuples = probes as ReadonlyArray<ReadonlyArray<unknown>>;
      for (const [index, tuple] of tuples.entries()) {
        const result = (table as (...a: ReadonlyArray<unknown>) => unknown)(...tuple);
        out.push({
          key: path,
          args: index,
          text: renderValue(result),
          sentinels: sentinelsOf(tuple),
        });
      }
      return;
    }
    for (const [name, value] of Object.entries(table as Record<string, unknown>)) {
      walk(
        value,
        (probes as Record<string, unknown>)[name],
        path === "" ? name : `${path}.${name}`,
      );
    }
  };
  walk(PROMPT_TABLES[locale], PROBES, "");
  return out;
}

/** Every sentinel of one probe tuple: `⟦…⟧` strings and numbers as decimal strings. */
export function sentinelsOf(args: unknown): ReadonlyArray<string> {
  const out: string[] = [];
  const walk = (value: unknown): void => {
    if (typeof value === "string") {
      const matches = value.match(/⟦[^⟧]*⟧/g);
      if (matches !== null) {
        out.push(...matches);
      }
      return;
    }
    if (typeof value === "number") {
      out.push(String(value));
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        walk(item);
      }
      return;
    }
    if (value !== null && typeof value === "object") {
      for (const item of Object.values(value)) {
        walk(item);
      }
    }
  };
  walk(args);
  return out;
}
