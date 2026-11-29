/**
 * Kernel-owned card text (design §10): reader prompts and secure-input labels embed only kernel
 * data — short IDs, counts, op names, remaining attempts. The main runtime never supplies or edits
 * these strings; a reader prompt that cannot be built within the byte cap is a `card-unsupported`
 * in runTap, never truncated.
 */
import type { CardTapReason } from "@qntx/wallet/protocol";

import type { CardOpName } from "../../locales/table.ts";
import type { PromptLocale } from "../../prompts.ts";
import { PROMPT_TABLES } from "../../prompts.ts";

export type { CardOpName } from "../../locales/table.ts";

/** Reader sheet text for a tap step: the op name plus the card's short ID when known. */
export function tapPrompt(
  locale: PromptLocale,
  op: CardOpName,
  reason: CardTapReason,
  card: string | undefined,
): string {
  const text = PROMPT_TABLES[locale].cardText;
  const name = text.opName[op];
  if (reason === "retry") {
    return card === undefined ? text.tapRetry(name) : text.tapRetryCard(name, card);
  }
  return card === undefined ? text.tapHold(name) : text.tapHoldCard(name, card);
}

const codeFor = (locale: PromptLocale, card: string | undefined): string => {
  const text = PROMPT_TABLES[locale].cardText;
  return card === undefined ? text.accessCode : text.accessCodeCard(card);
};

/** Secure-input label for an access-code ask; `remaining` is the card's attempts left. */
export function accessCodeLabel(
  locale: PromptLocale,
  card: string | undefined,
  remaining: number | undefined,
): string {
  const text = PROMPT_TABLES[locale].cardText;
  const base = codeFor(locale, card);
  if (remaining === undefined) {
    return base;
  }
  if (remaining === 1) {
    return text.lastAttempt(base);
  }
  return text.attemptsLeft(base, remaining);
}

/** Secure-input label for a new access code. */
export function newAccessCodeLabel(locale: PromptLocale, card: string | undefined): string {
  void card;
  return PROMPT_TABLES[locale].cardText.newAccessCode;
}

/** Secure-input label for the confirmation entry of a new access code. */
export function confirmAccessCodeLabel(
  locale: PromptLocale,
  card: string | undefined,
  short: boolean,
): string {
  void card;
  const text = PROMPT_TABLES[locale].cardText;
  return short ? text.confirmShort : text.confirmAgain;
}

/** Secure-input label for the short ID printed on a card. */
export function shortIdLabel(locale: PromptLocale): string {
  return PROMPT_TABLES[locale].cardText.shortId;
}

/**
 * The card line under a rendered signing intent on the reader (design §8): the pinned member's
 * short ID when the wallet has one, else an untargeted tap ask.
 */
export function signCardLine(locale: PromptLocale, cards: ReadonlyArray<string>): string {
  const text = PROMPT_TABLES[locale].cardText;
  const [card] = cards;
  return card === undefined ? text.signAny : text.signCard(card);
}
