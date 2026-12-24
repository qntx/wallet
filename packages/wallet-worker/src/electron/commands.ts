import {
  FRAME_MAX_BYTES,
  bool,
  literal,
  obj,
  opt,
  str,
  union,
  validate,
} from "@qntx/wallet/protocol";
import type { MethodName, Validator } from "@qntx/wallet/protocol";

import { commandId, commandScope } from "../shared.ts";
import type { CommandResult } from "../shared.ts";
import type { SetTimer } from "./reveal.ts";

type Action =
  | { readonly method: "vault.reset" }
  | { readonly method: "vault.setBlindSigning" | "vault.setAppLock"; readonly enabled: boolean }
  | { readonly method: "wallet.delete"; readonly walletId: string }
  | { readonly method: "chain.sign"; readonly network: string; readonly walletId?: string }
  | { readonly method: "spark.approve"; readonly network: string; readonly walletId: string };

/** Kernel-rendered approval text and public identifiers for one operation. */
export type CommandPrompt = Action & {
  readonly ownerId: number;
  readonly title: string;
  readonly detail: string;
};

/** Omitted methods are disabled. Only an explicit true authorizes the pending operation. */
export type CommandPolicy = {
  readonly methods: Readonly<Partial<Record<MethodName, "allow" | "confirm">>>;
  readonly allowDataKey: (purpose: string) => boolean;
  readonly confirm: (prompt: CommandPrompt, signal: AbortSignal) => Promise<boolean>;
};

type ControlPort = {
  readonly on: (event: "message", listener: (event: { data: unknown }) => void) => void;
  readonly once: (event: "close", listener: () => void) => void;
  readonly postMessage: (message: unknown) => void;
  readonly start: () => void;
  readonly close: () => void;
  readonly removeAllListeners: () => void;
};
export type CommandHost = {
  readonly policy: CommandPolicy;
  readonly locale: string;
  readonly channel: () => { port1: ControlPort; port2: unknown };
};

const walletId = str(16, /^[a-f0-9]{16}$/);
const text = { title: str(FRAME_MAX_BYTES, /./), detail: str(FRAME_MAX_BYTES, /./) };
const prompt: Validator<(Action & Pick<CommandPrompt, "title" | "detail">) | { purpose: string }> =
  union(
    obj({ method: literal("vault.reset"), ...text }),
    obj({
      method: union(literal("vault.setBlindSigning"), literal("vault.setAppLock")),
      enabled: bool,
      ...text,
    }),
    obj({ method: literal("wallet.delete"), walletId, ...text }),
    obj({
      method: literal("chain.sign"),
      network: str(200, /./),
      walletId: opt(walletId),
      ...text,
    }),
    obj({
      method: literal("spark.approve"),
      network: union(literal("mainnet"), literal("regtest")),
      walletId,
      ...text,
    }),
    obj({ purpose: str(32, /^[a-z0-9-]{1,32}$/) }),
  );
const request = obj({ id: commandId, scope: commandScope, prompt });
const abort = obj({ abort: commandId });

export type CommandChannel = {
  readonly busy: () => boolean;
  readonly cancel: () => void;
  readonly close: () => void;
};

export function listenCommands(
  port: ControlPort,
  policy: Pick<CommandPolicy, "allowDataKey" | "confirm">,
  owner: () => number | undefined,
  exporting: () => boolean,
  timer: SetTimer,
): CommandChannel {
  let scope = 0;
  let last = 0;
  let pending: { id: number; stop: () => void } | undefined;
  const close = (): void => {
    pending?.stop();
    port.removeAllListeners();
    port.close();
  };
  const send = (message: unknown): void => {
    try {
      port.postMessage(message);
    } catch {
      close();
    }
  };
  const receive = async (data: unknown): Promise<void> => {
    const cancelled = validate(abort, data);
    if (cancelled !== undefined) {
      if (pending?.id === cancelled.abort) {
        pending.stop();
      }
      return;
    }
    const parsed = validate(request, data);
    if (parsed === undefined || parsed.id <= last) {
      close();
      return;
    }
    const { id, prompt: input } = parsed;
    last = id;
    const reply = (result: CommandResult): void => send({ id, scope: parsed.scope, result });
    const ownerId = owner();
    if (ownerId === undefined || scope !== parsed.scope) {
      reply("cancelled");
      return;
    }
    if ("purpose" in input) {
      try {
        reply(bool(policy.allowDataKey(input.purpose)) ? "approved" : "unsupported");
      } catch {
        reply("unavailable");
      }
      return;
    }
    if (pending !== undefined || exporting()) {
      reply("conflict");
      return;
    }
    const controller = new AbortController();
    const stop = (): void => {
      pending = undefined;
      clear();
      controller.abort();
    };
    const clear = timer(60_000, () => {
      stop();
      reply("cancelled");
    });
    pending = { id, stop };
    let answer: boolean;
    try {
      answer = bool(await policy.confirm({ ...input, ownerId }, controller.signal));
    } catch {
      if (!controller.signal.aborted) {
        stop();
        reply("unavailable");
      }
      return;
    }
    if (!controller.signal.aborted) {
      pending = undefined;
      clear();
      reply(answer && owner() === ownerId ? "approved" : "cancelled");
    }
  };
  port.on("message", ({ data }) => {
    void receive(data);
  });
  port.once("close", close);
  port.start();
  return {
    busy: () => pending !== undefined,
    cancel() {
      scope++;
      pending?.stop();
      send("cancel");
    },
    close,
  };
}
