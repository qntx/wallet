import { KernelError } from "@qntx/wallet-kernel";
import type { PrivateExport, ReceiveQuizAnswers, ReceiveQuizChallenge } from "@qntx/wallet-kernel";
import { arr, bytes, validate } from "@qntx/wallet/protocol";

import { exportTarget } from "../export.ts";
import { MAX_QUIZ_ANSWER_BYTES } from "../shared.ts";

/**
 * Structural slice of Electron's utility `process.parentPort` and `MessagePortMain` — no electron
 * import.
 */
export type ParentPortLike = {
  readonly once: (
    event: "message",
    listener: (event: { data: unknown; ports: ReadonlyArray<MessagePortLike> }) => void,
  ) => void;
};
export type MessagePortLike = {
  // Never a transfer list: MessagePortMain transfers ports only, and a transferred ArrayBuffer
  // arrives null — the synchronous structured-clone copy keeps wipe-after-post correct (S1).
  readonly postMessage: (message: unknown) => void;
  readonly on: (
    event: "message",
    listener: (event: { data: unknown; ports?: ReadonlyArray<MessagePortLike> }) => void,
  ) => void;
  readonly once: (event: "close", listener: () => void) => void;
  readonly close: () => void;
  readonly removeAllListeners: () => void;
  readonly start: () => void;
};

function quizAnswers(value: unknown): ReceiveQuizAnswers | undefined {
  const parsed = validate(arr(bytes(1, MAX_QUIZ_ANSWER_BYTES), 3, 3), value);
  const [first, second, third] = parsed ?? [];
  if (first === undefined || second === undefined || third === undefined) {
    return undefined;
  }
  return [first, second, third];
}

function wipeQuizInput(value: unknown, depth = 0): void {
  if (depth > 4) {
    return;
  }
  if (value instanceof Uint8Array) {
    value.fill(0);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      wipeQuizInput(item, depth + 1);
    }
  }
}

/** Only the utility's parent can supply these control ports. No renderer frame is a command here. */
export function listenExports(
  parent: ParentPortLike,
  accept: (request: PrivateExport) => void,
): void {
  const next = (): void => {
    parent.once("message", ({ data, ports }) => {
      next();
      const [port] = ports;
      const target = validate(exportTarget, data);
      if (ports.length !== 1 || port === undefined || target === undefined) {
        for (const invalid of ports) {
          invalid.close();
        }
        return;
      }
      let messagePort: MessagePortLike | undefined;
      let active = true;
      let quiz: ReceiveQuizChallenge | undefined;
      let quizPhase: "password" | "verifying" | "quiz" | "closed" = "password";
      const close = (): void => {
        if (!active) {
          return;
        }
        active = false;
        quizPhase = "closed";
        quiz?.dispose();
        quiz = undefined;
        messagePort?.removeAllListeners();
        messagePort?.close();
        port.removeAllListeners();
        port.close();
      };
      const fail: PrivateExport["fail"] = (code) => {
        if (!active) {
          return;
        }
        try {
          port.postMessage(code);
        } finally {
          close();
        }
      };
      port.once("close", close);
      port.start();
      accept({
        active: () => active,
        fail,
        prepare(status, submit) {
          if (status.vault.status !== "unlocked") {
            throw new KernelError("unavailable", "vault unavailable");
          }
          let label: string | undefined;
          if (target.kind === "receiveQuiz") {
            const wallet = status.wallets.find(({ walletId }) => walletId === target.walletId);
            if (wallet === undefined) {
              throw new KernelError("not-found", "unknown export target");
            }
            if (wallet.custody !== "vault" || wallet.origin !== "mnemonic") {
              throw new KernelError("unsupported", "receive quiz requires a vault mnemonic wallet");
            }
            label = wallet.walletId;
          } else {
            label =
              target.kind === "phrase"
                ? status.wallets.find(
                    (wallet) =>
                      wallet.walletId === target.walletId &&
                      wallet.custody === "vault" &&
                      wallet.origin !== "slip39",
                  )?.walletId
                : status.nostr.keys.find(
                    ({ ref }) =>
                      ref.walletId === target.ref.walletId && ref.index === target.ref.index,
                  )?.publicKey;
          }
          if (label === undefined) {
            throw new KernelError("not-found", "unknown export target");
          }
          port.on("message", (event) => {
            const [display] = event.ports ?? [];
            if (
              event.data !== "display" ||
              !active ||
              messagePort !== undefined ||
              display === undefined ||
              event.ports?.length !== 1
            ) {
              display?.close();
              fail("unavailable");
              return;
            }
            messagePort = display;
            let submitted = false;
            display.on("message", ({ data: input }) => {
              if (!active) {
                wipeQuizInput(input);
                return;
              }
              if (!submitted) {
                const password = validate(bytes(1, 1024), input);
                if (password === undefined) {
                  if (input instanceof Uint8Array) {
                    input.fill(0);
                  }
                  fail("invalid-input");
                  return;
                }
                submitted = true;
                quizPhase = "verifying";
                submit(password);
                return;
              }
              if (target.kind !== "receiveQuiz") {
                if (input instanceof Uint8Array) {
                  input.fill(0);
                }
                fail("invalid-input");
                return;
              }
              if (quizPhase === "closed") {
                wipeQuizInput(input);
                return;
              }
              if (quizPhase !== "quiz" || quiz === undefined) {
                wipeQuizInput(input);
                fail("invalid-input");
                return;
              }
              const answers = quizAnswers(input);
              if (answers === undefined) {
                wipeQuizInput(input);
                fail("invalid-input");
                return;
              }
              const outcome = quiz.submit(answers);
              if (outcome === "retry" && active && quizPhase === "quiz") {
                // oxlint-disable-next-line unicorn/require-post-message-target-origin -- MessagePortMain, unlike Window, has no target-origin argument
                display.postMessage("retry");
              }
            });
            display.start();
          });
          port.postMessage({ label });
          return target.kind === "phrase" || target.kind === "receiveQuiz"
            ? target
            : { kind: "key", publicKey: label };
        },
        show(result) {
          if (messagePort === undefined) {
            throw new KernelError("unavailable", "display unavailable");
          }
          messagePort.postMessage(result);
        },
        challenge(result, positions, callbacks) {
          if (messagePort === undefined) {
            throw new KernelError("unavailable", "display unavailable");
          }
          quiz = callbacks;
          quizPhase = "quiz";
          messagePort.postMessage({
            mnemonic: result.mnemonic,
            ...(result.passphrase === undefined ? {} : { passphrase: result.passphrase }),
            positions,
          });
        },
        proven() {
          if (!active) {
            return;
          }
          try {
            port.postMessage("proven");
          } finally {
            close();
          }
        },
      });
    });
  };
  next();
}
