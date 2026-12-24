import { obj, str, validate, walletErrorCode } from "@qntx/wallet/protocol";
import type { WalletErrorCode } from "@qntx/wallet/protocol";

import type { ExportTarget } from "../export.ts";

type SendControl = (message: unknown, transfer: ReadonlyArray<unknown>) => void;
export type SetTimer = (ms: number, fn: () => void) => () => void;

export type ReplyPort = {
  readonly listen: (abort: () => void) => void;
  readonly postMessage: (result: WalletErrorCode | "shown" | "proven") => void;
  readonly close: () => void;
};

type Display = {
  readonly open: (shown: () => void, dismissed: () => void) => Promise<void>;
  readonly close: () => void;
};

export type ExportHost = {
  readonly confirm: (
    ownerId: number,
    kind: ExportTarget["kind"],
    label: string,
    signal: AbortSignal,
  ) => Promise<boolean>;
  readonly connect: (
    send: SendControl,
    target: ExportTarget,
    notify: (message: unknown) => void,
  ) => Display;
};

export function complete(port: ReplyPort, result: WalletErrorCode | "shown" | "proven"): void {
  try {
    port.postMessage(result);
  } finally {
    port.close();
  }
}

export function reveal(
  host: ExportHost,
  ownerId: number,
  send: SendControl,
  target: ExportTarget,
  reply: ReplyPort,
  timer: SetTimer,
  release: () => void,
): (() => void) | undefined {
  const consent = new AbortController();
  let phase: "checking" | "confirming" | "verifying" | "showing" | "closed" = "checking";
  let display: Display | undefined;
  let clear: (() => void) | undefined;

  const finish = (result: WalletErrorCode | "shown" | "proven"): void => {
    if (phase === "closed") {
      return;
    }
    phase = "closed";
    release();
    clear?.();
    consent.abort();
    display?.close();
    complete(reply, result);
  };
  const abort = (): void => finish("cancelled");
  const dismiss = (): void =>
    finish(target.kind !== "receiveQuiz" && phase === "showing" ? "shown" : "cancelled");
  const deadline = (): void => {
    clear?.();
    clear = timer(60_000, dismiss);
  };
  const shown = (): void => {
    if (phase !== "verifying") {
      return;
    }
    phase = "showing";
    deadline();
  };
  const confirm = async (label: string): Promise<void> => {
    phase = "confirming";
    deadline();
    try {
      const accepted = await host.confirm(ownerId, target.kind, label, consent.signal);
      if (consent.signal.aborted) {
        return;
      }
      if (!accepted) {
        abort();
        return;
      }
      phase = "verifying";
      deadline();
      await display?.open(shown, dismiss);
    } catch {
      finish("unavailable");
    }
  };
  const notify = (message: unknown): void => {
    const ready = validate(obj({ label: str(64, /^(?:[0-9a-f]{16}|[0-9a-f]{64})$/) }), message);
    if (ready !== undefined) {
      if (phase === "checking") {
        void confirm(ready.label);
      }
      return;
    }
    if (message === "proven") {
      finish(target.kind === "receiveQuiz" && phase === "showing" ? "proven" : "unavailable");
      return;
    }
    finish(validate(walletErrorCode, message) ?? "unavailable");
  };

  reply.listen(abort);
  deadline();
  try {
    display = host.connect(send, target, notify);
  } catch {
    finish("unavailable");
    return undefined;
  }
  return abort;
}
