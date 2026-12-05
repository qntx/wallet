import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";

/**
 * The system verification prompt for `chain.sign`, rendered from the kernel's own decode of the
 * request (WD-065). A transaction lists every fact the signed bytes prove — outflows, approvals,
 * the fee cap — and says so when other effects may exist (`partial`) or cannot be verified at all
 * (`opaque`). A message shows what is signed: its text, the sign-in it carries, or the typed data's
 * domain and recognised content. Addresses are never truncated — a shortened address is what
 * address poisoning relies on. Text chosen by the requester is shown as a bounded, sanitised
 * excerpt.
 */
import {
  displayExcerpt,
  hasHiddenCharacters,
  messageBlindReason,
  messageTextHazard,
} from "@qntx/wallet-chains";
import type {
  ApprovalChange,
  AssetAmount,
  AccountAuthority,
  TokenAuthorization,
  ChainFamily,
  DisplayIntent,
  Fiat24Action,
  HyperliquidAction,
  MessageContent,
  SafeTransaction,
  PolymarketContent,
  PolymarketCall,
  OffchainOrder,
  SeaportOrder,
  SignInParse,
  StakeAction,
  TronPermission,
} from "@qntx/wallet-chains";
import { ORDER_ITEMS } from "@qntx/wallet-chains/evm";
import { networkMeta } from "@qntx/wallet-chains/networks";
import { tronContractType } from "@qntx/wallet-chains/tron";

import { KernelError } from "../../errors.ts";
import type { ChainText } from "../../locales/table.ts";
import type { KeystorePrompt } from "../../platform.ts";
import {
  codePoints,
  formatUnits,
  joinLines,
  promptFits,
  utcDate,
  utcDateTime,
  PROMPT_TABLES,
} from "../../prompts.ts";
import type { PromptBound, PromptLocale } from "../../prompts.ts";

export type PromptIntent = Pick<
  DisplayIntent,
  | "summary"
  | "outflows"
  | "approvals"
  | "fee"
  | "verifiability"
  | "message"
  | "delegation"
  | "minimumReceived"
  | "platformFees"
  | "settlerFees"
  | "bridge"
  | "hyperliquidDeposit"
  | "fiat24"
  | "polymarket"
  | "contract"
  | "calls"
  | "blind"
  | "programs"
  | "programAuthority"
  | "solana"
  | "tron"
> & {
  /** Decoders always set it; a message without a chain of its own omits it. */
  readonly network?: string;
  readonly family?: ChainFamily;
  readonly warnings?: DisplayIntent["warnings"];
  readonly staking?: DisplayIntent["staking"];
  /** Set only by the chain.sign approve-agent binding: whether this vault holds the agent key. */
  readonly agentHeld?: boolean;
};

/** The prompt intent of an off-chain message: it moves no value and pays no fee. */
export const messagePromptIntent = (message: MessageContent): PromptIntent => {
  const blind = messageBlindReason(message);
  return {
    summary: "message",
    outflows: [],
    approvals: [],
    fee: undefined,
    verifiability: "opaque",
    message,
    ...(blind === undefined ? {} : { blind }),
  };
};

/** How much requester-chosen text one prompt shows. */
const MESSAGE_LINES = 6;
const MESSAGE_CODE_POINTS = 320;
const FIELD_CODE_POINTS = 96;

/**
 * `0.05 ETH` with known decimals (symbol, else the asset id); an amount with no decimals and no
 * tokenId is a token the table did not review, so the raw units are named unverified.
 */
export function formatAmount(catalog: ChainText, amount: AssetAmount): string {
  if (amount.tokenId !== undefined) {
    const base = `${amount.asset} #${amount.tokenId}`;
    return amount.amount === "1" ? base : `${base} ×${amount.amount}`;
  }
  return amount.decimals === undefined
    ? catalog.unverifiedToken(amount.amount, amount.asset)
    : `${formatUnits(amount.amount, amount.decimals)} ${amount.symbol ?? amount.asset}`;
}

/** The network's display name: the registry name, a generic EVM label, or the raw CAIP-2 id. */
const networkLabel = (catalog: ChainText, id: string): string => {
  const meta = networkMeta(id);
  if (meta !== undefined) {
    return meta.name;
  }
  const evm = /^eip155:(\d+)$/.exec(id);
  return evm === null ? id : catalog.unknownEvmChain(Number(evm[1]));
};

function approvalLine(catalog: ChainText, change: ApprovalChange): string {
  if (change.kind === "stake-authority") {
    return catalog.stakeAuthority(change.account, catalog.stakeRole[change.role], change.authority);
  }
  if (change.kind === "approval-cleared") {
    return catalog.clearApproval(change.asset, change.value);
  }
  if (change.kind === "delegate-revoked") {
    return catalog.delegateRevoked(change.account);
  }
  if (change.kind === "operator") {
    return change.approved
      ? catalog.operatorAllow(change.spender, change.asset)
      : catalog.operatorRevoke(change.spender, change.asset);
  }
  const name = change.amount.symbol ?? change.amount.asset;
  let line: string;
  if (change.change === "increase") {
    line = catalog.increase(change.spender, formatAmount(catalog, change.amount));
  } else if (change.change === "decrease") {
    line = catalog.decrease(change.spender, formatAmount(catalog, change.amount));
  } else if (change.change === "transfer") {
    line = catalog.takeOnce(
      change.spender,
      change.unlimited ? catalog.unlimited(name) : formatAmount(catalog, change.amount),
    );
  } else if (change.unlimited) {
    line = catalog.allow(change.spender, catalog.unlimited(name));
  } else if (change.amount.amount === "0") {
    line = catalog.revoke(change.spender, name);
  } else {
    line = catalog.allow(change.spender, formatAmount(catalog, change.amount));
  }
  const via =
    change.via === "permit2"
      ? catalog.viaPermit2
      : change.via === "allowance-holder"
        ? catalog.viaAllowanceHolder
        : "";
  const until =
    change.expiration === undefined || change.expiration === 0
      ? ""
      : catalog.until(utcDate(change.expiration));
  const fiat24 =
    change.fiat24Spender === undefined ? "" : catalog.fiat24Spender[change.fiat24Spender];
  return `${line}${via}${until}${fiat24}`;
}

/**
 * Every line of requester-supplied text carries this prefix — a kernel-generated line never does,
 * so a forged "Network:" or fee line inside a message or memo can never read as the prompt's own.
 */
const REQUESTER_LINE = "· ";

/** A line of requester-supplied text marked as such. */
const quoted = (line: string): string => `${REQUESTER_LINE}${line}`;

/**
 * The requester text of a message or memo: each displayed line quoted, plus the kernel's own "… N
 * more" line (unquoted) when the excerpt does not fit.
 */
const requesterText = (catalog: ChainText, text: string): ReadonlyArray<string> => {
  const { lines, omitted } = displayExcerpt(text, MESSAGE_LINES, MESSAGE_CODE_POINTS);
  return [...lines.map(quoted), ...(omitted === 0 ? [] : [catalog.omitted(omitted)])];
};

/**
 * One requester-chosen value on a single line; a dropped remainder is marked with an ellipsis so a
 * second line or tail can never hide inside it.
 */
const field = (raw: string): string => {
  const { lines, omitted } = displayExcerpt(raw, 1, FIELD_CODE_POINTS);
  return `${lines[0] ?? ""}${omitted === 0 ? "" : "…"}`;
};

/** Contract names for the set bits of a TRON permission operations bitmap (hex string). */
function tronOperationNames(operations: string): ReadonlyArray<string> {
  const bytes = hexToBytes(operations.replace(/^0x/i, ""));
  const names: string[] = [];
  for (let i = 0; i < 256; i += 1) {
    // oxlint-disable-next-line no-bitwise -- the operations bitmap is bit-indexed by contract id
    if (((bytes[i >> 3] ?? 0) & (1 << (i & 7))) !== 0) {
      names.push(tronContractType(i)?.name ?? `ContractType ${i}`);
    }
  }
  return names;
}

const tronPermissionLine = (catalog: ChainText, permission: TronPermission): string =>
  catalog.tronPermission(
    catalog.tronPermissionKind[permission.type],
    field(permission.name),
    permission.threshold,
    permission.keys,
    permission.operations === undefined ? undefined : tronOperationNames(permission.operations),
  );

/** Every distinct key address across owner, witness and active permissions, in that order. */
function tronNewKeyAddresses(update: {
  owner: TronPermission;
  witness?: TronPermission;
  actives: ReadonlyArray<TronPermission>;
}): ReadonlyArray<string> {
  const all = [
    update.owner,
    ...(update.witness === undefined ? [] : [update.witness]),
    ...update.actives,
  ];
  return [...new Set(all.flatMap((p) => p.keys.map((k) => k.address)))];
}

/**
 * The contracts an unverifiable transaction runs: its own, or each opaque call of a batch. A blind
 * call leads with why it is blind; the call line itself follows either way.
 */
function contractLines(catalog: ChainText, intent: PromptIntent): ReadonlyArray<string> {
  const calls = intent.calls ?? [intent];
  const lines: string[] = [];
  for (const { contract, verifiability, blind } of calls) {
    if (contract === undefined || verifiability !== "opaque") {
      continue;
    }
    if (blind === "token-function") {
      lines.push(catalog.tokenFunction(contract.symbol ?? contract.address, contract.address));
    }
    if (blind === "fiat24-function") {
      lines.push(catalog.fiat24Function);
    }
    if (blind === "polymarket-function") {
      lines.push(catalog.polymarketFunction);
    }
    if (blind === "account-code") {
      lines.push(catalog.accountCode);
    }
    lines.push(
      contract.selector === undefined
        ? catalog.deployContract(contract.address)
        : catalog.callContract(contract.address, contract.selector),
    );
  }
  return lines;
}

/** What each signer-taking undecoded program can reach; unbounded reaches read as blind lines. */
const programAuthorityLines = (catalog: ChainText, intent: PromptIntent): ReadonlyArray<string> =>
  (intent.programAuthority ?? []).flatMap((entry) => {
    if (intent.blind === "program-authority") {
      return [catalog.programAuthorityUnbounded(entry.program)];
    }
    const items = entry.accounts.map((a) =>
      a.token === undefined
        ? catalog.programAuthorityMaybeYours(a.address)
        : catalog.programAuthorityYours(a.token.symbol, a.address),
    );
    const lines = [catalog.programAuthority(entry.program, entry.sol)];
    if (items.length > 0) {
      lines.push(catalog.programAuthorityAccounts(entry.program, items));
    }
    return lines;
  });

/** One stake action as prompt lines; amounts and the TRON lock window render here, not in the table. */
function stakeLines(
  catalog: ChainText,
  a: StakeAction,
  sol: (lamports: string) => string,
): string[] {
  if (a.kind === "create") {
    return [catalog.stakeCreate(a.account, sol(a.lamports))];
  }
  if (a.kind === "delegate") {
    return [catalog.stakeDelegate(a.account, a.validator)];
  }
  if (a.kind === "deactivate") {
    return [catalog.stakeDeactivate(a.account)];
  }
  if (a.kind === "withdraw") {
    return [catalog.stakeWithdraw(sol(a.lamports), a.account, a.to)];
  }
  if (a.kind === "split") {
    return [catalog.stakeSplit(sol(a.lamports), a.account, a.to)];
  }
  if (a.kind === "lido-submit") {
    return [catalog.lidoSubmit(formatAmount(catalog, a.amount), formatAmount(catalog, a.receive))];
  }
  if (a.kind === "lido-request") {
    return [catalog.lidoRequest(formatAmount(catalog, a.amount), a.owner)];
  }
  if (a.kind === "lido-claim") {
    return [catalog.lidoClaim(a.requestIds.join(", "))];
  }
  if (a.kind === "tron-freeze") {
    return [catalog.tronFreeze(formatAmount(catalog, a.amount), catalog.tronResource[a.resource])];
  }
  if (a.kind === "tron-unfreeze") {
    return [
      catalog.tronUnfreeze(formatAmount(catalog, a.amount), catalog.tronResource[a.resource]),
    ];
  }
  if (a.kind === "tron-delegate") {
    const lock =
      a.lock === undefined
        ? ""
        : a.lock.blocks === "0"
          ? catalog.tronLockDefault
          : catalog.tronLock(a.lock.blocks, ((BigInt(a.lock.blocks) * 3n) / 3600n).toString());
    return [
      catalog.tronDelegateResource(
        catalog.tronResource[a.resource],
        formatAmount(catalog, a.amount),
        a.receiver,
        lock,
      ),
    ];
  }
  if (a.kind === "tron-undelegate") {
    return [
      catalog.tronUndelegateResource(
        catalog.tronResource[a.resource],
        formatAmount(catalog, a.amount),
        a.receiver,
      ),
    ];
  }
  if (a.kind === "tron-withdraw-unfrozen") {
    return [catalog.tronWithdrawUnfrozen];
  }
  if (a.kind === "tron-cancel-unfreeze") {
    return [catalog.tronCancelUnfreeze];
  }
  if (a.kind === "tron-claim-rewards") {
    return [catalog.tronClaimRewards];
  }
  if (a.kind === "tron-vote") {
    return [
      catalog.tronVoteHeader,
      ...a.votes.map((vote) => catalog.tronVote(vote.count, vote.witness)),
    ];
  }
  throw new KernelError("integrity", "unreachable stake action");
}

function effectLines(catalog: ChainText, intent: PromptIntent): ReadonlyArray<string> {
  const sol = (lamports: string): string =>
    `${formatUnits(lamports, 9)} ${networkMeta(intent.network ?? "")?.symbol ?? "SOL"}`;
  const delegation =
    intent.delegation === undefined
      ? []
      : [
          intent.delegation.kind === "set"
            ? catalog.delegateTo(intent.delegation.name, intent.delegation.version)
            : catalog.revokeDelegation,
        ];
  const received =
    intent.bridge === undefined
      ? (intent.minimumReceived ?? []).map((entry) =>
          entry.tokenAccount === undefined
            ? catalog.receiveMin(formatAmount(catalog, entry.amount), entry.to)
            : catalog.receiveMinTokenAccount(entry.amount.amount, entry.tokenAccount),
        )
      : [
          catalog.bridgeLine(
            networkLabel(catalog, intent.bridge.destinationNetwork),
            intent.minimumReceived?.[0] === undefined
              ? "?"
              : formatAmount(catalog, intent.minimumReceived[0].amount),
            intent.minimumReceived?.[0]?.to ?? intent.bridge.refundTo,
            utcDateTime(intent.bridge.fillDeadline),
            intent.bridge.refundTo,
          ),
        ];
  return [
    ...delegation,
    ...contractLines(catalog, intent),
    ...intent.outflows.map((flow) =>
      flow.ownPath === undefined
        ? flow.fiat24 === undefined
          ? flow.tokenAccount === undefined
            ? flow.burn === true && intent.family === "solana"
              ? catalog.burnTokenAccount(formatAmount(catalog, flow.amount), flow.to)
              : flow.burn === true
                ? catalog.burn(formatAmount(catalog, flow.amount))
                : flow.owner === undefined
                  ? catalog.send(formatAmount(catalog, flow.amount), flow.to)
                  : catalog.sendToOwner(formatAmount(catalog, flow.amount), flow.owner, flow.to)
            : catalog.sendTokenAccount(flow.amount.amount, flow.tokenAccount, flow.to)
          : "account" in flow.fiat24
            ? catalog.fiat24SendToAccount(formatAmount(catalog, flow.amount), flow.fiat24.account)
            : catalog.fiat24Payout(formatAmount(catalog, flow.amount))
        : catalog.sendOwnUnusual(formatAmount(catalog, flow.amount), flow.to, flow.ownPath),
    ),
    /* Batch inner calls carry their own Fiat24 action — render each one's lines, not only the
       batch intent's. */
    ...(intent.calls ?? [intent]).flatMap((call) =>
      call.fiat24 === undefined ? [] : fiat24Lines(catalog, call.fiat24),
    ),
    ...(intent.calls ?? [intent]).flatMap((call) =>
      call.polymarket === undefined ? [] : polymarketCallLines(catalog, call.polymarket),
    ),
    ...(intent.staking ?? []).flatMap((action) => stakeLines(catalog, action, sol)),
    ...received,
    ...(intent.hyperliquidDeposit === undefined
      ? []
      : [
          catalog.hyperliquidDeposit(
            intent.outflows[0] === undefined
              ? "?"
              : formatAmount(catalog, intent.outflows[0].amount),
            intent.hyperliquidDeposit.dex,
            intent.hyperliquidDeposit.recipient,
          ),
          catalog.hyperliquidFee(formatAmount(catalog, intent.hyperliquidDeposit.maxFee)),
        ]),
    ...intent.approvals.map((change) => approvalLine(catalog, change)),
  ];
}

/**
 * A rendered prompt as its two row classes: `lead` holds every warning and caveat row the bounded
 * render must keep — TRON takeover, program authorities, verifiability caveats and decoder
 * warnings; `detail` holds everything else — the network, the effects and the fee. A prompt the
 * platform dialog cannot fit keeps the lead whole and counts down the detail rows.
 */
export type RenderedPrompt = {
  readonly title: string;
  readonly lead: ReadonlyArray<string>;
  readonly detail: ReadonlyArray<string>;
};

/** A prompt with no warning rows — its whole description truncates as detail. */
export const rowsOf = (prompt: KeystorePrompt): RenderedPrompt => ({
  title: prompt.title,
  lead: [],
  detail: prompt.description.split("\n"),
});

const flatten = (rendered: RenderedPrompt): KeystorePrompt => ({
  title: rendered.title,
  description: joinLines([...rendered.lead, ...rendered.detail]),
});

/** `ppm` as an exact bps decimal string — at most two decimals, no trailing zeros. */
const bpsOfPpm = (ppm: number): string => {
  const whole = Math.floor(ppm / 100);
  const remainder = ppm % 100;
  if (remainder === 0) {
    return `${whole}`;
  }
  return remainder % 10 === 0
    ? `${whole}.${remainder / 10}`
    : `${whole}.${`${remainder}`.padStart(2, "0")}`;
};

function transactionPrompt(catalog: ChainText, intent: PromptIntent): RenderedPrompt {
  const { tron } = intent;
  const network =
    intent.network === undefined
      ? []
      : [catalog.networkLine(networkLabel(catalog, intent.network))];
  const caveat =
    intent.blind === "tron-contract" && tron !== undefined
      ? [catalog.tronContract(tron.contractType)]
      : intent.blind === "tron-field"
        ? [catalog.tronField]
        : intent.blind === undefined
          ? intent.verifiability === "opaque"
            ? intent.family === "solana"
              ? [
                  catalog.solanaPrograms((intent.programs ?? []).join(", ")),
                  catalog.solanaProgramsWarning,
                ]
              : intent.family === "bitcoin"
                ? [catalog.externalInputs]
                : [catalog.unverifiedEffects]
            : intent.verifiability === "partial"
              ? [catalog.otherOutflows]
              : []
          : /* A blind Solana transaction still names the programs it cannot decode — the blind
               title carries the refusal reason, the program list is what the signature reaches. */
            intent.family === "solana" && intent.verifiability === "opaque"
            ? [
                ...(intent.blind === "lookup-table-account" ? [catalog.solanaLookupTable] : []),
                ...(intent.programs === undefined || intent.programs.length === 0
                  ? []
                  : [
                      catalog.solanaPrograms(intent.programs.join(", ")),
                      catalog.solanaProgramsWarning,
                    ]),
              ]
            : [];
  const warnings = intent.warnings ?? [];
  const permissions =
    tron?.permissionUpdate === undefined
      ? []
      : [
          tronPermissionLine(catalog, tron.permissionUpdate.owner),
          ...(tron.permissionUpdate.witness === undefined
            ? []
            : [tronPermissionLine(catalog, tron.permissionUpdate.witness)]),
          ...tron.permissionUpdate.actives.map((p) => tronPermissionLine(catalog, p)),
        ];
  const memoLines = (
    memo:
      | { readonly kind: "text"; readonly text: string }
      | { readonly kind: "bytes"; readonly hex: string },
  ): ReadonlyArray<string> =>
    memo.kind === "text"
      ? [catalog.memoHeading, ...requesterText(catalog, memo.text)]
      : memo.hex.length - "0x".length <= 128
        ? [catalog.memoData(memo.hex)]
        : [catalog.memoLength((memo.hex.length - "0x".length) / 2)];
  const memo = tron?.memo === undefined ? [] : memoLines(tron.memo);
  const solanaMemos = (intent.solana?.memos ?? []).flatMap((m) => memoLines(m));
  return {
    title: intent.blind === undefined ? catalog.titles[intent.summary] : catalog.blindTitle,
    lead: [
      ...(tron?.permissionUpdate === undefined
        ? []
        : [catalog.tronTakeover(tronNewKeyAddresses(tron.permissionUpdate))]),
      ...programAuthorityLines(catalog, intent),
      ...caveat,
      ...(intent.platformFees ?? []).map((fee) =>
        catalog.platformFee(fee.bps, fee.account === "" ? "?" : fee.account),
      ),
      ...(intent.settlerFees ?? []).map((fee) =>
        catalog.settlerFee(bpsOfPpm(fee.ppm), fee.symbol ?? fee.asset, fee.recipient),
      ),
      ...warningLines(catalog, warnings),
    ],
    detail: [
      ...network,
      ...effectLines(catalog, intent),
      ...permissions,
      ...(tron?.permissionId === undefined ? [] : [catalog.tronPermissionId(tron.permissionId)]),
      ...solanaMemos,
      ...memo,
      ...(tron === undefined
        ? []
        : [catalog.tronExpires(utcDateTime(Math.floor(tron.expiration / 1000)))]),
      intent.family === "tron"
        ? intent.fee === undefined
          ? catalog.tronBandwidthFee
          : catalog.tronFeeLimit(formatAmount(catalog, intent.fee.max))
        : intent.fee === undefined
          ? catalog.feeUnknown
          : catalog.maxFee(formatAmount(catalog, intent.fee.max)),
    ],
  };
}

/** The lines a recognized Fiat24 action adds to a call's effects. */
const fiat24Lines = (catalog: ChainText, action: Fiat24Action): ReadonlyArray<string> => {
  if (action.kind === "exchange") {
    return action.side === "exact-in"
      ? [catalog.fiat24ReceiveAtRate(action.receive.symbol)]
      : [catalog.fiat24ExactOut(formatAmount(catalog, action.receive), action.pay.symbol)];
  }
  /* The payout's requester-supplied strings only display through field(), requester-marked —
     the payee id and the bank-transfer reference are text, never a person. */
  if (action.kind === "payout") {
    return [
      quoted(catalog.fiat24PayoutPayee(field(action.contactId))),
      ...(action.purposeId === undefined
        ? []
        : [quoted(catalog.fiat24PayoutPurpose(field(action.purposeId)))]),
      ...(action.ref === undefined
        ? []
        : [quoted(catalog.fiat24PayoutReference(field(action.ref)))]),
    ];
  }
  /* A top-up receives the cash token at the issuer's rate — the same fact an exact-in swap
     states; opening an account links the address to the verified identity. */
  if (action.kind === "top-up") {
    return [catalog.fiat24ReceiveAtRate(action.receive.symbol)];
  }
  if (action.kind === "open-account") {
    return [catalog.fiat24OpenAccount(action.account)];
  }
  return [];
};

/* The market system label shared by the redeem/merge lines: CTF or V2, neg-risk marked. */
const pmSystem = (system: "ctf" | "v2", negRisk: boolean): string =>
  `${system === "ctf" ? "CTF" : "V2"}${negRisk ? " neg-risk" : ""}`;

/** The lines a recognized Polymarket collateral/position call adds to a call's effects. */
function polymarketCallLines(catalog: ChainText, call: PolymarketCall): ReadonlyArray<string> {
  if (call.kind === "redeem") {
    const system = pmSystem(call.system, call.negRisk);
    return [
      ...(call.system === "ctf"
        ? [catalog.pmRedeemWhole(system, call.conditionId)]
        : call.outcomes.map((outcome) =>
            catalog.pmRedeemShares(
              pmUnits(call.shares ?? "0"),
              outcome.toString(10),
              system,
              call.conditionId,
            ),
          )),
      catalog.pmRedeemPayout,
    ];
  }
  if (call.kind === "merge") {
    const system = pmSystem(call.system, call.negRisk);
    return [catalog.pmMergeShares(pmUnits(call.amount), system, call.conditionId)];
  }
  return [catalog.pmReceiveAt(formatAmount(catalog, call.receive), call.to, call.recipient)];
}
/** Every decoder warning line, in the order the decoder raised them. */
const warningLines = (
  catalog: ChainText,
  warnings: PromptIntent["warnings"],
): ReadonlyArray<string> => (warnings ?? []).map((w) => catalog.warnings[w.kind](w.message));

function signInLines(catalog: ChainText, signIn: SignInParse): ReadonlyArray<string> {
  if (signIn.status === "malformed") {
    return [catalog.signInMalformed];
  }
  const { domain, address, chainId, uri } = signIn.fields;
  return [
    catalog.signInTo(field(domain)),
    catalog.signInAccount(field(address)),
    catalog.networkLine(
      /^\d+$/.test(chainId) ? networkLabel(catalog, `eip155:${chainId}`) : field(chainId),
    ),
    catalog.signInUri(field(uri)),
  ];
}

function textLines(catalog: ChainText, text: string): ReadonlyArray<string> {
  return [catalog.messageHeading, ...requesterText(catalog, text)];
}

const CONTROL_CHAR = /\p{Cc}/u;

/** Every code point prints plainly: no control characters, nothing hidden or reordering. */
const isPlainText = (text: string): boolean =>
  !CONTROL_CHAR.test(text) && !hasHiddenCharacters(text);

/** The zero address in an order's `zone`: no zone contract gates fulfilment. */
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

function orderLines(catalog: ChainText, order: SeaportOrder): ReadonlyArray<string> {
  const amount = (item: SeaportOrder["offer"][number]): string => {
    if (item.kind === "erc721-criteria" || item.kind === "erc1155-criteria") {
      // A criteria identifier of 0 means any token of the collection; otherwise it is the Merkle
      // root of the allowed set. The count is a number of tokens, not an asset amount.
      const base =
        item.identifier === "0"
          ? catalog.anyTokenOf(item.token)
          : catalog.tokenInSet(
              item.token,
              `0x${BigInt(item.identifier).toString(16).padStart(64, "0")}`,
            );
      const count =
        item.startAmount.amount === item.endAmount.amount
          ? item.startAmount.amount
          : `${item.startAmount.amount} → ${item.endAmount.amount}`;
      return count === "1" ? base : `${base} ×${count}`;
    }
    const start = formatAmount(catalog, item.startAmount);
    const end = formatAmount(catalog, item.endAmount);
    return start === end ? start : `${start} → ${end}`;
  };
  const capped = (lines: ReadonlyArray<string>): ReadonlyArray<string> =>
    lines.length > ORDER_ITEMS
      ? [...lines.slice(0, ORDER_ITEMS), catalog.moreItems(lines.length - ORDER_ITEMS)]
      : lines;
  return [
    ...capped(order.offer.map((item) => catalog.orderGive(amount(item)))),
    ...capped(
      order.consideration.map((item) => catalog.orderReceive(item.recipient, amount(item))),
    ),
    ...(order.zone === ZERO_ADDRESS ? [] : [catalog.zoneRestriction(order.zone)]),
  ];
}

const ORDER_PROTOCOL_NAME: Readonly<Record<OffchainOrder["protocol"], string>> = {
  "1inch": "1inch",
  uniswapx: "UniswapX",
  cow: "CoW Protocol",
  "0x": "0x",
};

/** The lines of a recognised off-chain order: header, the most it gives, the least each gets. */
function offchainOrderLines(catalog: ChainText, order: OffchainOrder): ReadonlyArray<string> {
  return [
    catalog.orderHeader(ORDER_PROTOCOL_NAME[order.protocol], order.maker),
    catalog.orderGiveAtMost(formatAmount(catalog, order.give)),
    ...order.receive.map((leg) =>
      catalog.orderReceiveAtLeast(leg.recipient, formatAmount(catalog, leg.amount)),
    ),
    order.expiry === undefined
      ? catalog.orderNoExpiry
      : catalog.orderExpiry(utcDateTime(order.expiry)),
    ...(order.partialFill ? [catalog.orderPartialFill] : []),
    ...(order.allowedSender === undefined ? [] : [catalog.orderAllowedSender(order.allowedSender)]),
    ...(order.exclusiveFiller === undefined
      ? []
      : [catalog.orderExclusiveFiller(order.exclusiveFiller)]),
  ];
}

function safeLines(catalog: ChainText, safe: SafeTransaction): ReadonlyArray<string> {
  return [
    catalog.safeTransaction(safe.safe, safe.nonce),
    ...(safe.operation === "delegatecall" ? [catalog.safeDelegatecall(safe.to)] : []),
    ...safe.calls.flatMap((call) => [
      ...(call.verifiability === "opaque" ? [catalog.unverifiedEffects] : []),
      ...effectLines(catalog, call),
      ...warningLines(catalog, call.warnings),
    ]),
    ...(safe.refund === undefined
      ? []
      : [
          catalog.safeRefund(
            safe.refund.receiver,
            formatAmount(catalog, safe.refund.amount),
            formatAmount(catalog, safe.refund.gasPrice),
          ),
        ]),
  ];
}

/** What recognised typed data does; unrecognised content is named as not shown. */
function typedContentLines(
  catalog: ChainText,
  intent: PromptIntent,
  message: Extract<MessageContent, { kind: "typed-data" }>,
): ReadonlyArray<string> {
  if (message.order !== undefined) {
    return [
      ...intent.approvals.map((change) => approvalLine(catalog, change)),
      ...offchainOrderLines(catalog, message.order),
    ];
  }
  if (message.seaport !== undefined) {
    return orderLines(catalog, message.seaport);
  }
  if (message.safe !== undefined) {
    return safeLines(catalog, message.safe);
  }
  if (message.authorization !== undefined) {
    return authorizationLines(catalog, message.authorization);
  }
  if (message.authority !== undefined) {
    return authorityLines(catalog, message.authority);
  }
  if (message.farcaster !== undefined) {
    return [
      ...(message.farcaster.kind === "add"
        ? [catalog.fcAddKey(message.farcaster.key, message.farcaster.requestFid)]
        : [catalog.fcKeyRequest(message.farcaster.requestFid, message.farcaster.key)]),
      ...(message.farcaster.deadline === undefined
        ? []
        : [catalog.signatureDeadline(utcDateTime(message.farcaster.deadline))]),
    ];
  }
  if (intent.approvals.length > 0) {
    return [
      catalog.otherOutflows,
      ...effectLines(catalog, intent),
      ...(intent.blind === "typed-data-commitment" ? [catalog.typedCommitment] : []),
      ...(intent.blind === "typed-data-oversize" ? [catalog.typedOversize] : []),
      ...(message.fields ?? []).map((leaf) => quoted(catalog.typedField(leaf.path, leaf.value))),
    ];
  }
  if (message.fields !== undefined) {
    return [
      ...(intent.blind === "typed-data-variant" ? [catalog.typedVariant] : []),
      ...(intent.blind === "typed-data-commitment" ? [catalog.typedCommitment] : []),
      catalog.typedUnverified,
      ...message.fields.map((leaf) => quoted(catalog.typedField(leaf.path, leaf.value))),
    ];
  }
  if (intent.blind === "typed-data-variant") {
    return [catalog.typedVariant, catalog.typedOversize];
  }
  if (intent.blind === "typed-data-oversize") {
    return [catalog.typedOversize];
  }
  throw new KernelError(
    "integrity",
    "unreachable: typed data is neither recognised, shown nor blind",
  );
}

/** The lines of a recognised EIP-3009 authorization: who can submit it, and its validity. */
function authorizationLines(
  catalog: ChainText,
  authorization: TokenAuthorization,
): ReadonlyArray<string> {
  if (authorization.kind === "cancel") {
    return [catalog.authCancel(authorization.nonce)];
  }
  const window = catalog.authWindow(
    authorization.validAfter === 0 ? undefined : utcDateTime(authorization.validAfter),
    authorization.validBefore === undefined ? undefined : utcDateTime(authorization.validBefore),
  );
  return [
    catalog.send(formatAmount(catalog, authorization.amount), authorization.to),
    authorization.kind === "transfer"
      ? catalog.authAnyone
      : catalog.authOnlyRecipient(authorization.to),
    window,
  ];
}

/** The lines of a recognised account-authority document: the delegatee's power, then warnings. */
function authorityLines(catalog: ChainText, authority: AccountAuthority): ReadonlyArray<string> {
  if (authority.kind === "snapshot-alias") {
    return [catalog.snapshotAlias(authority.alias)];
  }
  if (authority.kind === "morpho") {
    return [
      authority.grant
        ? catalog.morphoGrant(authority.authorized)
        : catalog.morphoRevoke(authority.authorized),
      ...(authority.verified ? [] : [catalog.authorityUnverified(authority.contract)]),
      ...(authority.deadline === undefined
        ? []
        : [catalog.signatureDeadline(utcDateTime(authority.deadline))]),
    ];
  }
  const asset = authority.amount.symbol ?? authority.amount.asset;
  return [
    authority.unlimited
      ? catalog.aaveCredit(authority.delegatee, catalog.unlimited(asset))
      : authority.amount.amount === "0"
        ? catalog.aaveRevoke(authority.delegatee, asset)
        : catalog.aaveCredit(authority.delegatee, formatAmount(catalog, authority.amount)),
    ...(authority.verified ? [] : [catalog.authorityUnverified(authority.contract)]),
    ...(authority.deadline === undefined
      ? []
      : [catalog.signatureDeadline(utcDateTime(authority.deadline))]),
  ];
}

/** HYPE amounts are 8-decimal wei strings (the exchange's staking fields). */
const hype = (wei: string): string => formatUnits(wei, 8);

/**
 * The lines of a recognized Hyperliquid user-signed action; requester text is sanitised. The switch
 * is exhaustive over the action union; a trailing return is unreachable code (TS7027).
 */
// oxlint-disable-next-line typescript/consistent-return
function hyperliquidLines(
  catalog: ChainText,
  action: HyperliquidAction,
  agentHeld?: boolean,
): ReadonlyArray<string> {
  switch (action.kind) {
    case "usd-send":
      return [catalog.hlUsdSend(action.amount, action.destination)];
    case "withdraw":
      return [catalog.hlWithdraw(action.amount, action.destination), catalog.hlWithdrawFee];
    case "spot-send":
      return [
        catalog.hlSpotSend(action.amount, field(action.token), action.destination),
        catalog.hlTokenId,
      ];
    case "usd-class-transfer":
      return [catalog.hlClassTransfer(action.amount, action.toPerp)];
    case "send-asset":
      return [
        catalog.hlSendAsset(
          action.amount,
          field(action.token),
          catalog.hlDex(field(action.sourceDex)),
          action.destination,
          catalog.hlDex(field(action.destinationDex)),
        ),
        ...(action.fromSubAccount === undefined
          ? []
          : [catalog.hlSubAccount(action.fromSubAccount)]),
        catalog.hlTokenId,
      ];
    case "staking-deposit":
      return [catalog.hlStakeDeposit(hype(action.wei))];
    case "staking-withdraw":
      return [catalog.hlStakeWithdraw(hype(action.wei))];
    case "token-delegate":
      return [
        action.undelegate
          ? catalog.hlUndelegate(hype(action.wei), action.validator)
          : catalog.hlDelegate(hype(action.wei), action.validator),
      ];
    case "approve-agent":
      return [
        catalog.hlApproveAgent(action.agent, action.name === "" ? undefined : field(action.name)),
        ...(agentHeld === undefined
          ? []
          : [agentHeld ? catalog.hlAgentHeld : catalog.hlAgentNotHeld]),
        action.validUntil === undefined
          ? catalog.hlAgentNoExpiry
          : catalog.hlAgentExpiry(utcDateTime(Math.floor(action.validUntil / 1000))),
        catalog.hlAgentPowers,
      ];
    case "approve-builder-fee":
      return [catalog.hlBuilderFee(action.builder, action.maxFeeRate)];
  }
}

/** Shares and pUSD are both 6-decimal (clob-client-v2 config.ts). */
const pmUnits = (amount: string): string => formatUnits(amount, 6);

/** PUSD per share; `≈ ` marks a price that does not divide exactly. */
const pmPrice = (price: { amount: string; exact: boolean }): string =>
  `${price.exact ? "" : "≈ "}${formatUnits(price.amount, 6)}`;

function polymarketOrderLines(
  catalog: ChainText,
  intent: PromptIntent,
  order: Extract<PolymarketContent, { kind: "order" }>,
): ReadonlyArray<string> {
  const buy = order.side === "buy";
  const shares = pmUnits(buy ? order.receive.amount : order.give.amount);
  const pusd = pmUnits(buy ? order.give.amount : order.receive.amount);
  const price = pmPrice(order.price);
  return [
    catalog.pmExchange(order.exchange.name, order.exchange.address),
    ...(intent.network === undefined
      ? []
      : [catalog.networkLine(networkLabel(catalog, intent.network))]),
    ...(order.wallet === "proxy"
      ? [catalog.pmProxyFunds(order.maker)]
      : order.wallet === "safe"
        ? [catalog.pmSafeFunds(order.maker)]
        : order.wallet === "deposit-wallet"
          ? [catalog.pmDepositFunds(order.maker)]
          : []),
    buy ? catalog.pmBuyShares(shares, order.tokenId) : catalog.pmSellShares(shares, order.tokenId),
    buy ? catalog.pmPayMax(pusd, price) : catalog.pmReceiveMin(pusd, price),
    catalog.pmFeeSetAtMatch,
    ...(order.builder === undefined ? [] : [catalog.pmBuilder(order.builder)]),
    ...(order.metadata === undefined ? [] : [catalog.pmMetadata(order.metadata)]),
  ];
}

function polymarketAuthLines(
  catalog: ChainText,
  intent: PromptIntent,
  auth: Extract<PolymarketContent, { kind: "auth" }>,
): ReadonlyArray<string> {
  return [
    ...(intent.network === undefined
      ? []
      : [catalog.networkLine(networkLabel(catalog, intent.network))]),
    catalog.pmAuthFor(auth.address),
    catalog.pmAuthTime(utcDateTime(auth.timestamp)),
    catalog.pmAuthNonce(auth.nonce),
    catalog.pmAuthScope,
  ];
}

/** A deposit-wallet batch shows every decoded call, like a Safe's — never truncated. */
function polymarketBatchLines(
  catalog: ChainText,
  intent: PromptIntent,
  batch: Extract<PolymarketContent, { kind: "batch" }>,
): ReadonlyArray<string> {
  return [
    ...(intent.network === undefined
      ? []
      : [catalog.networkLine(networkLabel(catalog, intent.network))]),
    catalog.pmBatchHeader(batch.wallet, batch.nonce, utcDateTime(batch.deadline)),
    ...(batch.calls.length === 0
      ? [catalog.typedOversize]
      : batch.calls.flatMap((call) => [
          ...(call.verifiability === "opaque" ? [catalog.unverifiedEffects] : []),
          ...effectLines(catalog, call),
        ])),
  ];
}

/**
 * The lines of a recognized Polymarket document; replaces the App/Network/Contract/Type lines. The
 * switch is exhaustive over the content union; a trailing return is unreachable (TS7027).
 */
// oxlint-disable-next-line typescript/consistent-return
function polymarketLines(
  catalog: ChainText,
  intent: PromptIntent,
  content: PolymarketContent,
): ReadonlyArray<string> {
  switch (content.kind) {
    case "order":
      return polymarketOrderLines(catalog, intent, content);
    case "auth":
      return polymarketAuthLines(catalog, intent, content);
    case "batch":
      return polymarketBatchLines(catalog, intent, content);
  }
}

function typedDataRows(
  catalog: ChainText,
  intent: PromptIntent,
  message: Extract<MessageContent, { kind: "typed-data" }>,
): Pick<RenderedPrompt, "lead" | "detail"> {
  const { name, chainId, verifyingContract } = message.domain;
  /* A document blind because a string leaf carries hidden characters gets the same hazard line
     a hazardous text message does — a lead row ahead of every family branch. */
  const lead = [
    ...(intent.blind === "message-bytes" ? [catalog.textHazard["hidden-characters"]] : []),
    ...warningLines(catalog, intent.warnings),
  ];
  if (message.hyperliquid !== undefined) {
    /* The domain's chain id is only the wallet's signing chain; the environment the action
       targets is `hyperliquidChain`, so it replaces the App/Network/Verifying contract lines. */
    return {
      lead,
      detail: [
        catalog.hlChain[message.hyperliquid.chain],
        ...hyperliquidLines(catalog, message.hyperliquid, intent.agentHeld),
      ],
    };
  }
  /* A Polymarket document is its own description — before the generic branches, because a
     deposit-wallet batch also carries approvals and outflows. */
  if (message.polymarket !== undefined) {
    return { lead, detail: polymarketLines(catalog, intent, message.polymarket) };
  }
  /* For TRON the domain chainId is the network's CAIP-2 reference — already checked against
     `intent.network` at normalize — so the network line is the network itself, not eip155. */
  const network =
    intent.family === "tron"
      ? intent.network
      : chainId === undefined
        ? intent.network
        : `eip155:${chainId}`;
  return {
    lead,
    detail: [
      ...(name === undefined ? [] : [catalog.typedApp(field(name))]),
      ...(network === undefined ? [] : [catalog.networkLine(networkLabel(catalog, network))]),
      ...(verifyingContract === undefined ? [] : [catalog.typedContract(verifyingContract)]),
      catalog.typedType(field(message.primaryType)),
      ...typedContentLines(catalog, intent, message),
    ],
  };
}

function messagePrompt(
  catalog: ChainText,
  intent: PromptIntent,
  message: MessageContent,
): RenderedPrompt {
  if (message.kind === "bytes") {
    const bytes = (message.hex.length - "0x".length) / 2;
    return {
      title: catalog.blindTitle,
      lead: [],
      detail: [
        catalog.blindBytes,
        bytes <= 64 ? catalog.bytesData(message.hex) : catalog.bytesLength(bytes),
      ],
    };
  }
  if (message.kind === "typed-data") {
    const title =
      intent.blind === undefined
        ? message.polymarket?.kind === "order"
          ? catalog.pmOrderTitle
          : message.polymarket?.kind === "auth"
            ? catalog.signInTitle
            : catalog.titles[intent.summary]
        : catalog.blindTitle;
    return { title, ...typedDataRows(catalog, intent, message) };
  }
  if (message.kind === "text" && intent.fiat24?.kind === "session-grant") {
    /* The wallet built this grant from structured fields, so the prompt describes the session
       it opens — a bearer grant until the expiry and the powers it hands to the signature's
       holder. The Fiat24 server binds nothing in the signed label, so the prompt never claims
       chain or account pinning. */
    const grant = intent.fiat24;
    return {
      title: catalog.fiat24SessionTitle,
      lead: [],
      detail: [
        catalog.fiat24SessionBearer(utcDateTime(grant.deadline)),
        catalog.fiat24SessionPower,
        catalog.fiat24SessionSigns(message.text),
      ],
    };
  }
  if (intent.blind === undefined && message.signIn?.status === "valid") {
    return {
      title: catalog.signInTitle,
      lead: [],
      detail: signInLines(catalog, message.signIn),
    };
  }
  const hazard = intent.blind === undefined ? undefined : messageTextHazard(message.text);
  /* A digest-length text shows the signed bytes it could be a hash of, then the text only when
     every code point prints plainly — a digest hiding control or invisible characters does not
     get to pose as a message. */
  const digest =
    hazard === "digest-length" ? `0x${bytesToHex(utf8ToBytes(message.text))}` : undefined;
  return {
    title: intent.blind === undefined ? catalog.titles.message : catalog.blindTitle,
    /* Blind text still shows its sanitised excerpt under the hazard line — never a sign-in
       rendering, whose chrome would present the request as legitimate. */
    lead:
      intent.blind === undefined
        ? []
        : intent.blind === "fiat24-session-grant"
          ? [catalog.fiat24Grant, ...(hazard === undefined ? [] : [catalog.textHazard[hazard]])]
          : hazard === undefined
            ? []
            : [catalog.textHazard[hazard]],
    detail: [
      ...(intent.blind === undefined && message.signIn !== undefined
        ? signInLines(catalog, message.signIn)
        : []),
      ...(digest === undefined ? [] : [catalog.bytesData(digest)]),
      ...(digest !== undefined && !isPlainText(message.text)
        ? []
        : textLines(catalog, message.text)),
    ],
  };
}

const renderPrompt = (locale: PromptLocale, intent: PromptIntent): RenderedPrompt => {
  const catalog = PROMPT_TABLES[locale].chain;
  return intent.message === undefined
    ? transactionPrompt(catalog, intent)
    : messagePrompt(catalog, intent, intent.message);
};

export function chainPrompt(locale: PromptLocale, intent: PromptIntent): KeystorePrompt {
  return flatten(renderPrompt(locale, intent));
}

/**
 * The rendered prompt bounded to what the platform's verification dialog can show. An over-long
 * prompt counts as blind — the caller gates `oversize` like a decoder blind reason — and the
 * returned prompt shows the blind title with every lead row whole, the longest detail prefix that
 * leaves room for one closing "more lines not shown" line: the kernel truncates, never the OS. A
 * prompt whose warnings alone cannot fit is refused, whatever the blind policy.
 */
export function boundChainPrompt(
  locale: PromptLocale,
  intent: PromptIntent,
  bound: PromptBound,
): { readonly prompt: KeystorePrompt; readonly oversize: boolean } {
  return boundPrompt(locale, renderPrompt(locale, intent), bound);
}

/**
 * The same bound applied to a rendered prompt from outside the chains module (Spark approvals share
 * the blind rendering: the chains catalog owns the blind title and the count line).
 */
export function boundPrompt(
  locale: PromptLocale,
  rendered: RenderedPrompt,
  bound: PromptBound,
): { readonly prompt: KeystorePrompt; readonly oversize: boolean } {
  const catalog = PROMPT_TABLES[locale].chain;
  const flat = flatten(rendered);
  if (promptFits(flat, bound)) {
    return { prompt: flat, oversize: false };
  }
  /* The blind title is the shortest heading the prompt can fall back to — when even it exceeds
     the title bound no dialog can carry the warnings, so the request is refused outright. */
  if (bound.title !== undefined && codePoints(catalog.blindTitle) > bound.title) {
    throw new KernelError("unsupported", "the prompt's warnings do not fit the dialog");
  }
  /* Lead rows are never dropped — at least one detail line is withheld, so the closing line always
     counts down from a nonzero remainder. When the lead rows and the closing line alone cannot
     fit the signature is refused rather than shown without its warnings. */
  let keep = Math.min(rendered.detail.length - 1, bound.lines - rendered.lead.length - 1);
  for (;;) {
    /* Defence in depth: `keep` counts down while detail lines give way to the closing line, so
       keep = -1 would only be reached if even lead + closing overflowed — a bound the prompts
       this renders never produce (the closing line always fits after the lead rows shrank). */
    if (keep < 0) {
      throw new KernelError("unsupported", "the prompt's warnings do not fit the dialog");
    }
    const candidate = joinLines([
      ...rendered.lead,
      ...rendered.detail.slice(0, keep),
      catalog.moreLines(rendered.detail.length - keep),
    ]);
    if (codePoints(candidate) <= bound.characters) {
      return { prompt: { title: catalog.blindTitle, description: candidate }, oversize: true };
    }
    keep -= 1;
  }
}
