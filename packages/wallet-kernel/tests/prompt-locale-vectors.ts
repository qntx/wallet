// oxlint-disable typescript/no-unsafe-type-assertion -- corpus JSON decoding mirrors the vector tests, whose casts carry the types
/**
 * The builder behind vectors/prompts/locales.json — shared by the generator script and the
 * staleness test so the committed file is recomputed by exactly the code that checks it. The chains
 * section re-renders every case of the six prompt corpora through the same pipeline its kernel
 * vector test uses, in every locale.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { hexToBytes } from "@noble/hashes/utils.js";

import type { DisplayIntent, SignRequest } from "@qntx/wallet-chains";
import { messageContent } from "@qntx/wallet-chains";
import { decodeEvm } from "@qntx/wallet-chains/evm";
import { decodeSolana, normalizeSolana, parseCompiledMessage } from "@qntx/wallet-chains/solana";
import { decodeTron } from "@qntx/wallet-chains/tron";
import type { SparkApprovalSummary } from "@qntx/wallet/protocol";

import {
  accessCodeLabel,
  confirmAccessCodeLabel,
  newAccessCodeLabel,
  shortIdLabel,
  signCardLine,
  tapPrompt,
} from "../src/modules/card/text.ts";
import type { CardOpName } from "../src/modules/card/text.ts";
import { chainPrompt, messagePromptIntent } from "../src/modules/chains/prompt.ts";
import { devicePromptLine } from "../src/modules/signers/prompt.ts";
import { sparkPrompt } from "../src/modules/spark/prompt.ts";
import type { KeystorePrompt } from "../src/platform.ts";
import {
  cardPrompt,
  codePoints,
  corePrompt,
  exportAccountText,
  hardwarePrompt,
  joinLines,
  PROMPT_BOUNDS,
  PROMPT_LOCALES,
  PROMPT_TABLES,
  promptFits,
} from "../src/prompts.ts";
import type { CardPromptKind, CorePromptKind, PromptLocale } from "../src/prompts.ts";
import { renderProbes } from "./prompt-probes.ts";

const VECTOR_DIR = resolve(import.meta.dirname, "../../../vectors/chains");

const load = (name: string) =>
  JSON.parse(readFileSync(resolve(VECTOR_DIR, name), "utf8")) as {
    cases: ReadonlyArray<Record<string, unknown>>;
  };

type PromptOut = {
  readonly title: string;
  readonly description: string;
  readonly codePoints: number;
  readonly fits: { readonly ios: boolean; readonly android: boolean };
};

const promptOut = (prompt: KeystorePrompt): PromptOut => ({
  title: prompt.title,
  description: prompt.description,
  codePoints: codePoints(prompt.description),
  fits: {
    ios: promptFits(prompt, PROMPT_BOUNDS.ios),
    android: promptFits(prompt, PROMPT_BOUNDS.android),
  },
});

/** Every corpus case's intent, decoded exactly like its kernel vector test decodes it. */
function corpusIntents(): ReadonlyArray<{ source: string; intent: DisplayIntent }> {
  const out: Array<{ source: string; intent: DisplayIntent }> = [];

  const sc = load("signing-classes.json") as {
    signers: { evm: string; tron: string; solana: string };
    cases: ReadonlyArray<{
      name: string;
      request: SignRequest & {
        message?: { $bytes: string };
        rawData?: { $bytes: string };
        typedData?: unknown;
      };
    }>;
  };
  for (const v of sc.cases) {
    let req = v.request;
    if (
      v.request.kind === "evm.personal-message" ||
      v.request.kind === "tron.message" ||
      v.request.kind === "solana.transaction" ||
      v.request.kind === "solana.message"
    ) {
      req = { ...req, message: hexToBytes(req.message?.$bytes?.replace(/^0x/, "") ?? "") } as never;
    }
    if (v.request.kind === "evm.typed-data") {
      req = { ...req, typedData: JSON.stringify(v.request.typedData) } as never;
    }
    if (v.request.kind === "tron.transaction") {
      req = { ...req, rawData: hexToBytes(req.rawData?.$bytes?.replace(/^0x/, "") ?? "") } as never;
    }
    let intent: DisplayIntent;
    if (v.request.kind === "solana.message") {
      const message = req as Extract<SignRequest, { kind: "solana.message" }>;
      intent = messagePromptIntent(messageContent(message.message, "solana")) as DisplayIntent;
    } else {
      intent = v.request.kind.startsWith("tron.")
        ? decodeTron(req, sc.signers.tron)
        : v.request.kind.startsWith("solana.")
          ? decodeSolana(req as SignRequest & { kind: "solana.transaction" }, sc.signers.solana)
          : decodeEvm(req, sc.signers.evm);
    }
    out.push({ source: `signing-classes.json#${v.name}`, intent });
  }

  const evmn = load("evm-networks.json") as {
    signer: string;
    cases: ReadonlyArray<{ name: string; request: Parameters<typeof decodeEvm>[0] }>;
  };
  for (const v of evmn.cases) {
    out.push({
      source: `evm-networks.json#${v.name}`,
      intent: decodeEvm(v.request, evmn.signer),
    });
  }

  const sol = load("solana-v1.json") as {
    network: string;
    account: { kind: string };
    cases: ReadonlyArray<{ name: string; message: string; signer: string }>;
  };
  for (const v of sol.cases) {
    const request = {
      kind: "solana.transaction",
      network: sol.network,
      account: sol.account,
      message: hexToBytes(v.message),
    };
    const normalized = normalizeSolana(request, v.signer);
    out.push({
      source: `solana-v1.json#${v.name}`,
      intent: decodeSolana(normalized as never, v.signer),
    });
  }

  const fiat = load("fiat24.json") as {
    cases: ReadonlyArray<{
      name: string;
      signer: string;
      request: SignRequest & { message?: { $bytes: string } };
    }>;
  };
  for (const v of fiat.cases) {
    const req =
      v.request.kind === "evm.personal-message"
        ? ({
            ...v.request,
            message: hexToBytes(v.request.message?.$bytes?.replace(/^0x/, "") ?? ""),
          } as never)
        : v.request;
    out.push({ source: `fiat24.json#${v.name}`, intent: decodeEvm(req, v.signer) });
  }

  const pm = load("polymarket-calls.json") as unknown as {
    owner: string;
    batches: ReadonlyArray<{ name: string; typedData: Record<string, unknown> }>;
    transactions: ReadonlyArray<{ name: string; signer: string; request: SignRequest }>;
  };
  for (const v of pm.batches) {
    const request: SignRequest = {
      kind: "evm.typed-data",
      network: "eip155:137",
      account: { kind: "hd", walletId: "w", groupIndex: 0, template: "evm.bip44" },
      typedData: JSON.stringify(v.typedData),
    };
    out.push({ source: `polymarket-calls.json#${v.name}`, intent: decodeEvm(request, pm.owner) });
  }
  for (const v of pm.transactions) {
    out.push({ source: `polymarket-calls.json#${v.name}`, intent: decodeEvm(v.request, v.signer) });
  }

  const jupiter = JSON.parse(
    readFileSync(resolve(VECTOR_DIR, "solana-jupiter-fee.json"), "utf8"),
  ) as ReadonlyArray<{
    name: string;
    message: string;
    lookupTables: ReadonlyArray<{ address: string; addresses: ReadonlyArray<string> }>;
  }>;
  for (const v of jupiter) {
    const message = Uint8Array.from(Buffer.from(v.message, "base64"));
    const parsed = parseCompiledMessage(message);
    const signers = parsed.staticAccounts.slice(0, parsed.numRequiredSignatures);
    let intent: DisplayIntent | undefined;
    for (const signer of signers) {
      const request = {
        kind: "solana.transaction",
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        account: { kind: "hd", walletId: "w", groupIndex: 0, template: "solana.bip44" },
        message,
        ...(parsed.version === 1 ? {} : { lookupTables: v.lookupTables }),
      };
      const decoded = decodeSolana(normalizeSolana(request, signer) as never, signer);
      if (decoded.summary === "swap") {
        intent = decoded;
        break;
      }
    }
    if (intent === undefined) {
      throw new Error(`solana-jupiter-fee.json#${v.name}: no signer decodes as the swap authority`);
    }
    out.push({ source: `solana-jupiter-fee.json#${v.name}`, intent });
  }

  const zeroxFee = (
    JSON.parse(readFileSync(resolve(VECTOR_DIR, "evm-zerox-fee.json"), "utf8")) as {
      readonly "zerox-fee": ReadonlyArray<{
        name: string;
        network: string;
        tx: Record<string, unknown>;
        trace: { readonly from: string };
      }>;
    }
  )["zerox-fee"];
  for (const v of zeroxFee) {
    const request = {
      kind: "evm.transaction",
      network: v.network,
      account: { kind: "hd", walletId: "w", groupIndex: 0, template: "evm.bip44" },
      tx: v.tx,
    } as SignRequest;
    out.push({ source: `evm-zerox-fee.json#${v.name}`, intent: decodeEvm(request, v.trace.from) });
  }

  return out;
}

const SPARK_WORST: ReadonlyArray<SparkApprovalSummary> = [
  {
    kind: "transfer",
    receivers: [{ identityPublicKey: new Uint8Array(33).fill(0xab), amountSats: 9_999_999_999 }],
  },
  {
    kind: "lightning",
    paymentHash: new Uint8Array(32).fill(0xcd),
    invoiceAmountSats: 9_999_999_999,
    maxFeeSats: 9_999_999,
  },
  {
    kind: "exit",
    amountSats: 9_999_999_999,
    address: `bc1q${"x".repeat(90)}`,
    maxFeeSats: 9_999_999,
  },
  {
    kind: "onchain",
    address: `bc1q${"x".repeat(90)}`,
    amountSats: 9_999_999_999,
    maxFeeSats: 9_999_999,
  },
  {
    kind: "token",
    tokenIdentifier: new Uint8Array(32).fill(0xef),
    receivers: [{ ownerPublicKey: new Uint8Array(33).fill(0xab), amount: "9".repeat(30) }],
  },
];

const CORE_KINDS: ReadonlyArray<CorePromptKind> = [
  "unlock",
  "create",
  "export-mnemonic",
  "export-private-key",
  "delete-wallet",
  "remove-private-key",
  "backup",
  "disable-backup",
  "manage-factors",
  "app-lock",
  "enable-blind-signing",
  "disable-blind-signing",
  "reset",
];
const CARD_KINDS: ReadonlyArray<CardPromptKind> = [
  "card-add",
  "card-change-access",
  "card-erase",
  "card-create",
  "card-transfer",
  "card-reseal",
  "card-forget-access",
];
const CARD_OPS: ReadonlyArray<CardOpName> = [
  "status",
  "add",
  "accounts",
  "health",
  "change-access",
  "erase",
  "create",
  "transfer",
  "reseal",
  "sign",
];

const text = (value: string): { text: string; codePoints: number } => ({
  text: value,
  codePoints: codePoints(value),
});

function fixedPrompts(locale: PromptLocale): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const kind of CORE_KINDS) {
    out[`core.${kind}`] = promptOut(corePrompt(locale, kind));
  }
  for (const kind of CARD_KINDS) {
    out[`card.${kind}`] = promptOut(cardPrompt(locale, kind, ["ABCD-1234"]));
  }
  for (const device of ["keystone", "ledger", "onekey"] as const) {
    out[`hardware.hardware-pair.${device}`] = promptOut(
      hardwarePrompt(locale, "hardware-pair", device),
    );
    out[`hardware.hardware-accounts.${device}`] = promptOut(
      hardwarePrompt(locale, "hardware-accounts", device, 2147483647),
    );
  }
  for (const [label, value] of Object.entries(PROMPT_TABLES[locale].backupPassword)) {
    out[`backupPassword.${label}`] = text(value);
  }
  out["backupCredentialName"] = text(PROMPT_TABLES[locale].backupCredentialName);
  out["sessionApprovalCode"] = text(PROMPT_TABLES[locale].sessionApprovalCode("4728"));
  const CARD = "ABCD-EFGH-JKLM-NPQRS-TU";
  for (const op of CARD_OPS) {
    for (const reason of ["any", "retry"] as const) {
      out[`cardText.tap.${op}.${reason}`] = text(tapPrompt(locale, op, reason, CARD));
    }
  }
  out["cardText.accessCode.plain"] = text(accessCodeLabel(locale, CARD, undefined));
  out["cardText.accessCode.lastAttempt"] = text(accessCodeLabel(locale, CARD, 1));
  out["cardText.accessCode.remaining"] = text(accessCodeLabel(locale, CARD, 5));
  out["cardText.newAccessCode"] = text(newAccessCodeLabel(locale, CARD));
  out["cardText.confirm.short"] = text(confirmAccessCodeLabel(locale, CARD, true));
  out["cardText.confirm.again"] = text(confirmAccessCodeLabel(locale, CARD, false));
  out["cardText.shortId"] = text(shortIdLabel(locale));
  out["cardText.sign.any"] = text(signCardLine(locale, []));
  out["cardText.sign.card"] = text(signCardLine(locale, [CARD]));
  for (const device of ["keystone", "ledger", "onekey"] as const) {
    for (const display of ["clear", "blind"] as const) {
      out[`device.${device}.${display}`] = text(devicePromptLine(locale, display, device));
    }
  }
  for (const summary of SPARK_WORST) {
    out[`spark.${summary.kind}`] = promptOut(sparkPrompt(locale, summary));
  }
  const exportText = exportAccountText(locale);
  out["exportAccount.worst"] = promptOut({
    title: exportText.title,
    description: joinLines([
      exportText.share(0),
      exportText.evmAccount("m/44'/60'/0'"),
      exportText.btcAccount(
        exportText.btcTemplate["btc.bip84"],
        "Bitcoin Testnet4",
        0,
        "m/84'/1'/0'",
      ),
      exportText.btcAccount(exportText.btcTemplate["btc.bip86"], "Bitcoin", 0, "m/86'/0'/0'"),
      exportText.leaf("Solana", 0, "m/44'/501'/0'/0'"),
    ]),
  });
  return out;
}

const sortKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, sortKeys(v)]),
    );
  }
  return value;
};

/** The full contents of vectors/prompts/locales.json, recomputed from the live tables. */
export function buildPromptLocaleVectors(): string {
  const table: Record<string, unknown> = {};
  const fixed: Record<string, unknown> = {};
  for (const locale of PROMPT_LOCALES) {
    table[locale] = renderProbes(locale).map(({ key, args, text: value }) => ({
      key,
      args,
      text: value,
    }));
    fixed[locale] = fixedPrompts(locale);
  }
  const chains = corpusIntents().map(({ source, intent }) => {
    const row: Record<string, unknown> = { source };
    for (const locale of PROMPT_LOCALES) {
      row[locale] = promptOut(chainPrompt(locale, intent));
    }
    return row;
  });
  const document = {
    locales: [...PROMPT_LOCALES],
    table,
    fixed,
    chains,
  };
  return `${JSON.stringify(sortKeys(document), null, 2)}\n`;
}
