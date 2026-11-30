/**
 * Kernel-owned verification prompt text (WD-065). The keystore shows these strings in the system
 * verification UI; the main runtime can neither choose nor alter them. The language follows the
 * platform's preferred locale, read natively and negotiated kernel-side against the tables in
 * `locales/`: Chinese tags pick a script by the CLDR likely-subtags rule (an explicit script
 * decides; without one, a Traditional region picks zh-Hant), every other tag matches on its primary
 * language subtag, and anything without a table is English.
 */
import type { HardwareDevice } from "@qntx/wallet/protocol";

import { en } from "./locales/en.ts";
import { es } from "./locales/es.ts";
import { ja } from "./locales/ja.ts";
import { ko } from "./locales/ko.ts";
import type {
  BackupPasswordLabel,
  CardPromptKind,
  CorePromptKind,
  ExportAccountText,
  HardwarePromptKind,
  PromptTable,
} from "./locales/table.ts";
import { zhHans } from "./locales/zh-Hans.ts";
import { zhHant } from "./locales/zh-Hant.ts";
import type { KeystorePrompt } from "./platform.ts";

export type {
  BackupPasswordLabel,
  CardPromptKind,
  CorePromptKind,
  ExportAccountText,
  HardwarePromptKind,
  PromptTable,
} from "./locales/table.ts";

/** Every locale the kernel ships a prompt table for — adding one entry is the whole wiring. */
export const PROMPT_LOCALES = ["en", "zh-Hans", "zh-Hant", "ja", "ko", "es"] as const;

export type PromptLocale = (typeof PROMPT_LOCALES)[number];

export const PROMPT_TABLES: Readonly<Record<PromptLocale, PromptTable>> = {
  en,
  "zh-Hans": zhHans,
  "zh-Hant": zhHant,
  ja,
  ko,
  es,
};

export function promptLocale(tag: string): PromptLocale {
  // BCP-47, case-insensitive. Chinese is maximised the CLDR likely-subtags way: an explicit
  // script decides; without one, the Traditional regions pick zh-Hant. Every other tag looks up
  // its primary language subtag. A candidate without a table falls back to English.
  const [language = "", ...subtags] = tag.toLowerCase().split("-");
  let candidate: string;
  if (language === "zh") {
    const script = subtags.find((s) => /^[a-z]{4}$/.test(s));
    if (script === undefined) {
      const region = subtags.find((s) => /^[a-z]{2}$/.test(s) || /^[0-9]{3}$/.test(s));
      candidate = region === "tw" || region === "hk" || region === "mo" ? "zh-Hant" : "zh-Hans";
    } else {
      candidate = script === "hans" ? "zh-Hans" : script === "hant" ? "zh-Hant" : "en";
    }
  } else {
    candidate = (PROMPT_LOCALES as ReadonlyArray<string>).includes(language) ? language : "en";
  }
  return PROMPT_LOCALES.find((locale) => locale === candidate) ?? "en";
}

export function corePrompt(locale: PromptLocale, kind: CorePromptKind): KeystorePrompt {
  return PROMPT_TABLES[locale].core[kind];
}

export function cardPrompt(
  locale: PromptLocale,
  kind: CardPromptKind,
  cards: ReadonlyArray<string>,
): KeystorePrompt {
  return PROMPT_TABLES[locale].card[kind](cards.join(", "));
}

/** The display name of a hardware device kind — the user-facing word in device prompts. */
export const HARDWARE_DEVICE_NAME: Readonly<Record<HardwareDevice, string>> = {
  keystone: "Keystone",
  ledger: "Ledger",
  onekey: "OneKey",
};

export function hardwarePrompt(
  locale: PromptLocale,
  kind: HardwarePromptKind,
  device: HardwareDevice,
  groupIndex = 0,
): KeystorePrompt {
  return PROMPT_TABLES[locale].hardware[kind](HARDWARE_DEVICE_NAME[device], groupIndex);
}

/** A prompt thunk for a card operation — locale and the card list resolve only when it runs. */
export const cardPromptFor =
  (
    keystore: { readonly locale: string } | undefined,
    kind: CardPromptKind,
    cards: () => ReadonlyArray<string>,
  ) =>
  (): KeystorePrompt =>
    cardPrompt(promptLocale(keystore?.locale ?? "en"), kind, cards());

export function exportAccountText(locale: PromptLocale): ExportAccountText {
  return PROMPT_TABLES[locale].exportAccount;
}

/**
 * The secure-input labels of the kernel's backup-password ceremony: enable asks for the new
 * password, then a repeat; a mismatch or a too-short entry is re-asked with the reason in the
 * title; restore asks once.
 */
export function backupPasswordLabel(locale: PromptLocale, kind: BackupPasswordLabel): string {
  return PROMPT_TABLES[locale].backupPassword[kind];
}

/**
 * The display name of a backup protection credential, chosen by the kernel so password managers
 * list it apart from the user's wallet passkeys (the RP and app name are shown next to it).
 */
export function backupCredentialName(locale: PromptLocale): string {
  return PROMPT_TABLES[locale].backupCredentialName;
}

/**
 * The last line of a `session-approval` label — always last, so a clipped label drops the code line
 * first and a submitted code proves the lines above it were on screen.
 */
export function sessionApprovalCode(locale: PromptLocale, code: string): string {
  return PROMPT_TABLES[locale].sessionApprovalCode(code);
}

/** A prompt thunk for a core operation — the keystore locale is read only when it runs. */
export const corePromptFor =
  (keystore: { readonly locale: string } | undefined, kind: CorePromptKind) => (): KeystorePrompt =>
    corePrompt(promptLocale(keystore?.locale ?? "en"), kind);

/**
 * How much prompt text the system verification dialog can show. These are policy values, not
 * platform facts — neither OS documents a limit — and docs/device-checklist.md is what confirms
 * them on real devices; lowering a value is always the safe direction. iOS renders only the
 * description, so it has no title bound. `lines` counts `description.split("\n")`, `characters`
 * counts Unicode code points (not UTF-16 units).
 */
export type PromptBound = {
  readonly title?: number | undefined;
  readonly lines: number;
  readonly characters: number;
};

export const PROMPT_BOUNDS: Readonly<Record<"ios" | "android", PromptBound>> = {
  ios: { lines: 8, characters: 400 },
  android: { title: 60, lines: 12, characters: 640 },
};

/** Unicode code points of `text` — what the platform dialog measures, not UTF-16 units. */
export function codePoints(text: string): number {
  // oxlint-disable-next-line typescript/no-misused-spread -- counts code points; grapheme clusters must not merge
  return [...text].length;
}

/** Whether the rendered prompt fits the platform bound the keystore reports. */
export function promptFits(prompt: KeystorePrompt, bound: PromptBound): boolean {
  return (
    (bound.title === undefined || codePoints(prompt.title) <= bound.title) &&
    prompt.description.split("\n").length <= bound.lines &&
    codePoints(prompt.description) <= bound.characters
  );
}

/**
 * An integer amount in smallest units rendered at `decimals` places with bigint arithmetic — no
 * float rounding — and trailing fractional zeros trimmed. `amount` is a canonical decimal string.
 */
export function formatUnits(amount: string, decimals: number): string {
  const value = BigInt(amount);
  if (decimals === 0) {
    return value.toString();
  }
  const scale = 10n ** BigInt(decimals);
  const whole = value / scale;
  const fraction = (value % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return fraction.length === 0 ? whole.toString() : `${whole}.${fraction}`;
}

/** The prompt lines joined for the system UI: one fact per line. */
export function joinLines(lines: ReadonlyArray<string>): string {
  return lines.join("\n");
}

/** `YYYY-MM-DD` of a Unix-seconds instant in UTC (civil-from-days; no `Date` in the enclave). */
export function utcDate(seconds: number): string {
  const z = Math.floor(seconds / 86_400) + 719_468;
  const era = Math.floor(z / 146_097);
  const doe = z - era * 146_097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365,
  );
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  const year = yoe + era * 400 + (month <= 2 ? 1 : 0);
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** `YYYY-MM-DD HH:MM` of a Unix-seconds instant in UTC. */
export const utcDateTime = (seconds: number): string =>
  `${utcDate(seconds)} ${String(Math.floor(seconds / 3600) % 24).padStart(2, "0")}:${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}`;
