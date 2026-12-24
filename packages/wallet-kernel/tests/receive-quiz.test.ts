import { utf8ToBytes } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vite-plus/test";

import type { ProtocolValue } from "@qntx/wallet/protocol";

import type { PrivateExport } from "../src/platform.ts";
import { wipe } from "../src/secret/secret.ts";
import { mnemonicBytes } from "../src/seed/mnemonic.ts";
import { createHarness } from "./harness.ts";
import type { Harness, KernelResponse } from "./harness.ts";

const PASSWORD = "correct horse battery staple";

type QuizOutcome = "proven" | "retry" | "closed";
type QuizAnswers = readonly [Uint8Array, Uint8Array, Uint8Array];

type Challenge = {
  readonly mnemonic: Uint8Array;
  readonly passphrase: Uint8Array | undefined;
  readonly originalMnemonic: Uint8Array;
  readonly positions: readonly [number, number, number];
  readonly submit: (answers: QuizAnswers) => QuizOutcome;
  readonly challenges: number;
};

type FakeExport = {
  readonly request: PrivateExport;
  readonly challenge: () => Challenge;
  readonly failures: string[];
  readonly proven: () => number;
  readonly submitPassword: (password: Uint8Array) => void;
  readonly submitQuiz: (answers: QuizAnswers) => QuizOutcome;
};

type QuizWallet = {
  readonly walletId: string;
  readonly mnemonic: string;
  readonly words: 12 | 15 | 18 | 21 | 24;
};

function must<T>(value: T | undefined, what: string): T {
  if (value === undefined) {
    throw new Error(`missing ${what}`);
  }
  return value;
}

function ok(response: KernelResponse): ProtocolValue {
  if ("err" in response) {
    throw new Error(`expected ok, got ${JSON.stringify(response.err)}`);
  }
  return response.ok;
}

function field(value: ProtocolValue, key: string): ProtocolValue {
  if (typeof value !== "object" || value === null || Symbol.iterator in value) {
    throw new Error("expected object");
  }
  const found = value[key];
  if (found === undefined) {
    throw new Error(`missing field ${key}`);
  }
  return found;
}

function strField(value: ProtocolValue, key: string): string {
  const found = field(value, key);
  if (typeof found !== "string") {
    throw new TypeError(`expected string field ${key}`);
  }
  return found;
}

function mnemonicOf(words: 12 | 15 | 18 | 21 | 24): string {
  const entropy = new Uint8Array((words / 3) * 4).map(
    (_byte, index) => (index * 19 + words * 7) % 256,
  );
  const mnemonic = mnemonicBytes(entropy);
  try {
    return new TextDecoder().decode(mnemonic);
  } finally {
    wipe(mnemonic);
  }
}

function fullwidthUppercase(word: string): string {
  return Array.from(word.toUpperCase(), (char) =>
    String.fromCodePoint((char.codePointAt(0) ?? 0) + 0xfee0),
  ).join("");
}

function wordAt(words: ReadonlyArray<string>, position: number): string {
  return must(words[position], "quiz word");
}

function fakeExport(walletId: string): FakeExport {
  let active = true;
  let passwordSubmit: ((password: Uint8Array) => void) | undefined;
  let quiz:
    | {
        readonly submit: (answers: QuizAnswers) => QuizOutcome;
        readonly dispose: () => void;
      }
    | undefined;
  let challenge: Challenge | undefined;
  let challenges = 0;
  let proven = 0;
  const failures: string[] = [];
  const dispose = (): void => {
    quiz?.dispose();
    quiz = undefined;
  };
  const request: PrivateExport = {
    active: () => active,
    prepare: (_status, submit) => {
      passwordSubmit = submit;
      return { kind: "receiveQuiz", walletId };
    },
    show: () => {
      throw new Error("a receive quiz never uses the plain reveal");
    },
    challenge: (result, positions, callbacks) => {
      challenges++;
      quiz = callbacks;
      challenge = {
        mnemonic: new Uint8Array(result.mnemonic),
        passphrase: result.passphrase === undefined ? undefined : new Uint8Array(result.passphrase),
        originalMnemonic: result.mnemonic,
        positions: [...positions],
        submit: callbacks.submit,
        challenges,
      };
    },
    proven: () => {
      proven++;
      active = false;
      dispose();
    },
    fail: (code) => {
      failures.push(code);
      active = false;
      dispose();
    },
  };
  return {
    request,
    challenge: () => must(challenge, "quiz challenge"),
    failures,
    proven: () => proven,
    submitPassword: (password) => {
      must(passwordSubmit, "password submission")(password);
    },
    submitQuiz: (answers) => must(challenge, "quiz challenge").submit(answers),
  };
}

async function startQuiz(h: Harness, walletId: string): Promise<FakeExport> {
  const fake = fakeExport(walletId);
  must(h.privateExport, "private exports")(fake.request);
  ok(await h.call("status"));
  await h.settle();
  ok(await h.call("status"));
  expect(fake.failures).toStrictEqual([]);
  fake.submitPassword(utf8ToBytes(PASSWORD));
  ok(await h.call("status"));
  return fake;
}

function correctAnswers(
  words: ReadonlyArray<string>,
  positions: readonly [number, number, number],
): QuizAnswers {
  const answer = (position: number): Uint8Array =>
    utf8ToBytes(` \t${fullwidthUppercase(wordAt(words, position))}  `);
  return [answer(positions[0]), answer(positions[1]), answer(positions[2])];
}

function expectWiped(buffers: ReadonlyArray<Uint8Array>): void {
  for (const buffer of buffers) {
    expect([...buffer]).toStrictEqual(Array.from({ length: buffer.length }, () => 0));
  }
}

async function importWallets(
  h: Harness,
): Promise<{ readonly session: string; readonly wallets: QuizWallet[] }> {
  const cases = [12, 15, 18, 21, 24] as const;
  const wallets: QuizWallet[] = [];
  let session: string | undefined;
  for (const words of cases) {
    const mnemonic = mnemonicOf(words);
    const params =
      session === undefined
        ? {
            mnemonic: utf8ToBytes(mnemonic),
            factor: { kind: "password" as const, password: utf8ToBytes(PASSWORD) },
          }
        : { mnemonic: utf8ToBytes(mnemonic) };
    // oxlint-disable-next-line no-await-in-loop -- imports share one vault and must commit in order
    const created = ok(await h.call("wallet.importMnemonic", params, session));
    session = strField(created, "session");
    wallets.push({ walletId: strField(field(created, "wallet"), "walletId"), mnemonic, words });
  }
  return { session: must(session, "session"), wallets };
}

async function proveWallet(h: Harness, wallet: QuizWallet): Promise<void> {
  const before = await h.store.load();
  const fake = await startQuiz(h, wallet.walletId);
  const challenge = fake.challenge();
  expect(challenge.challenges).toBe(1);
  expect(new Set(challenge.positions)).toHaveLength(3);
  for (const position of challenge.positions) {
    expect(position).toBeGreaterThanOrEqual(0);
    expect(position).toBeLessThan(wallet.words);
  }
  const shown = new TextDecoder().decode(challenge.mnemonic);
  expect(shown).toBe(wallet.mnemonic);
  const words = shown.split(" ");
  expect(new Set(words).size).toBe(words.length);
  const exact = (slot: 0 | 1 | 2): Uint8Array =>
    utf8ToBytes(wordAt(words, must(challenge.positions[slot], "quiz position")));
  const wrongAttempts: ReadonlyArray<() => QuizAnswers> = [
    () => [utf8ToBytes("notaword"), exact(1), exact(2)],
    () => [exact(0), utf8ToBytes("notaword"), exact(2)],
    () => [exact(0), exact(1), utf8ToBytes("notaword")],
  ];
  for (const attempt of wrongAttempts) {
    const wrong = attempt();
    expect(fake.submitQuiz(wrong)).toBe("retry");
    expect(fake.proven()).toBe(0);
    expect(fake.challenge().challenges).toBe(1);
    expectWiped(wrong);
  }
  const swapped: QuizAnswers = [exact(1), exact(0), exact(2)];
  expect(fake.submitQuiz(swapped)).toBe("retry");
  expect(fake.proven()).toBe(0);
  expect(fake.challenge().challenges).toBe(1);
  expectWiped(swapped);

  const correct = correctAnswers(words, challenge.positions);
  expect(fake.submitQuiz(correct)).toBe("proven");
  expect(fake.proven()).toBe(1);
  expectWiped(correct);
  expectWiped([challenge.originalMnemonic]);
  const repeated = correctAnswers(words, challenge.positions);
  expect(fake.submitQuiz(repeated)).toBe("closed");
  expectWiped(repeated);
  expect(fake.proven()).toBe(1);
  challenge.mnemonic.fill(0);
  await h.settle();
  const after = await h.store.load();
  expect(after.meta?.revision).toBe(before.meta?.revision);
}

async function deleteLiveWallet(h: Harness, wallet: QuizWallet, session: string): Promise<void> {
  const fake = await startQuiz(h, wallet.walletId);
  const challenge = fake.challenge();
  const words = new TextDecoder().decode(challenge.mnemonic).split(" ");
  const correct = correctAnswers(words, challenge.positions);
  ok(
    await h.call(
      "wallet.delete",
      {
        walletId: wallet.walletId,
        verify: { kind: "password", password: utf8ToBytes(PASSWORD) },
      },
      session,
    ),
  );
  expect(fake.submitQuiz(correct)).toBe("closed");
  expectWiped(correct);
  expect(fake.proven()).toBe(0);
  expect(fake.failures).toStrictEqual(["cancelled"]);
  challenge.mnemonic.fill(0);
}

describe("receive quiz", () => {
  it("proves only the live wallet after three matching words", async () => {
    const h = createHarness({ isolatedExports: true, seed: 630 });
    await h.settle();
    const { session, wallets } = await importWallets(h);
    expect(wallets).toHaveLength(5);
    for (const wallet of wallets) {
      // oxlint-disable-next-line no-await-in-loop -- one private export may be live at a time
      await proveWallet(h, wallet);
    }
    await deleteLiveWallet(h, must(wallets[0], "wallet"), session);
  });
});
