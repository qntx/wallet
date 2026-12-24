import { equalBytes } from "@noble/ciphers/utils.js";
import { utf8ToBytes } from "@noble/hashes/utils.js";

import { KernelError } from "../errors.ts";
import type { KernelPlatform, ReceiveQuizAnswers, ReceiveQuizOutcome } from "../platform.ts";
import { wipe } from "../secret/secret.ts";
import { splitMnemonic } from "../seed/mnemonic.ts";
import { quizPositions } from "./wallets.ts";

export type ReceiveQuiz = {
  /** Zero-based positions in the phrase, exactly three and distinct. */
  readonly positions: readonly [number, number, number];
  /**
   * Consumes `answers` (they are wiped even when malformed or wrong). A correct triple consumes the
   * challenge; a wrong one leaves the same challenge open for another try.
   */
  readonly submit: (answers: ReceiveQuizAnswers) => ReceiveQuizOutcome;
  /** Wipes the three expected words. Idempotent. */
  readonly dispose: () => void;
};

function normalizedWord(answer: Uint8Array): Uint8Array {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(answer);
  return utf8ToBytes(text.normalize("NFKD").trim().toLowerCase());
}

/**
 * The three-word receive-backup challenge. Only copies of the expected words outlive this call; the
 * mnemonic itself stays owned by the caller.
 */
export function createReceiveQuiz(
  random: KernelPlatform["random"],
  mnemonic: Uint8Array,
): ReceiveQuiz {
  const words = splitMnemonic(mnemonic);
  const positions = quizPositions(random, words.length);
  let expected: [Uint8Array, Uint8Array, Uint8Array] | undefined = [
    Uint8Array.from(words[positions[0]] ?? []),
    Uint8Array.from(words[positions[1]] ?? []),
    Uint8Array.from(words[positions[2]] ?? []),
  ];
  const dispose = (): void => {
    const current = expected;
    expected = undefined;
    if (current !== undefined) {
      wipe(...current);
    }
  };
  return {
    positions,
    dispose,
    submit: (answers) => {
      const current = expected;
      if (current === undefined) {
        for (const answer of answers) {
          wipe(answer);
        }
        return "closed";
      }
      try {
        let allMatch = true;
        for (let index = 0; index < 3; index++) {
          const answer = answers[index];
          const expectedWord = current[index];
          if (answer === undefined || expectedWord === undefined) {
            throw new KernelError("integrity", "unreachable: incomplete quiz answer");
          }
          let normalized: Uint8Array;
          try {
            normalized = normalizedWord(answer);
          } catch {
            dispose();
            throw new KernelError("invalid-input", "quiz answer is not valid UTF-8");
          }
          try {
            const matches =
              normalized.length === expectedWord.length && equalBytes(normalized, expectedWord);
            allMatch = matches && allMatch;
          } finally {
            wipe(normalized);
          }
        }
        if (allMatch) {
          dispose();
          return "proven";
        }
        return "retry";
      } finally {
        for (const answer of answers) {
          wipe(answer);
        }
      }
    },
  };
}
