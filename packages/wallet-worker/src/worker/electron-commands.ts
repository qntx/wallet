import { KernelError } from "@qntx/wallet-kernel";
import type { CommandControl } from "@qntx/wallet-kernel";
import { validate } from "@qntx/wallet/protocol";

import { decision } from "../shared.ts";
import type { CommandRules, CommandResult } from "../shared.ts";
import type { MessagePortLike } from "./electron-export.ts";

/** The private port is fresh per fork. Its ids never come from renderer frames. */
export function commandControl(port: MessagePortLike, rules: CommandRules): CommandControl {
  let sequence = 0;
  let scope = 0;
  let epoch = 0;
  let closed = false;
  let pending:
    | { id: number; kind: "purpose" | "confirmation"; finish: (result: CommandResult) => void }
    | undefined;
  const close = (): void => {
    closed = true;
    pending?.finish("unavailable");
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
  const cancel = (): void => {
    epoch++;
    const current = pending;
    if (current !== undefined) {
      current.finish("cancelled");
      send({ abort: current.id });
    }
  };
  port.on("message", ({ data }) => {
    if (data === "cancel") {
      scope++;
      cancel();
      return;
    }
    const reply = validate(decision, data);
    if (reply === undefined) {
      close();
    } else if (reply.scope === scope && reply.id === pending?.id) {
      pending.finish(reply.result);
    }
  });
  port.once("close", close);
  port.start();
  return {
    ...rules,
    cancel,
    capture() {
      const admitted = epoch;
      const overlap = pending?.kind === "confirmation";
      return () => {
        if (overlap) {
          throw new KernelError("conflict", "confirmation pending");
        }
        if (closed) {
          throw new KernelError("unavailable", "command channel closed");
        }
        if (admitted !== epoch) {
          throw new KernelError("cancelled", "command cancelled");
        }
      };
    },
    async request(prompt) {
      const id = ++sequence;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(cancel, 60_000);
        pending = {
          id,
          kind: "purpose" in prompt ? "purpose" : "confirmation",
          finish(result) {
            clearTimeout(timer);
            pending = undefined;
            if (result === "approved") {
              resolve();
            } else {
              reject(new KernelError(result, "host refused command"));
            }
          },
        };
        send({ id, scope, prompt });
      });
    },
  };
}
