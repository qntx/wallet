import { KernelError } from "@qntx/wallet-kernel";
import type { PrivateExport } from "@qntx/wallet-kernel";
import { bytes, validate } from "@qntx/wallet/protocol";

import { exportTarget } from "../export.ts";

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
      const close = (): void => {
        active = false;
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
          const label =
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
              const password = validate(bytes(1, 1024), input);
              if (submitted || !active || password === undefined) {
                if (input instanceof Uint8Array) {
                  input.fill(0);
                }
                fail("invalid-input");
                return;
              }
              submitted = true;
              submit(password);
            });
            display.start();
          });
          port.postMessage({ label });
          return target.kind === "phrase" ? target : { kind: "key", publicKey: label };
        },
        show(result) {
          if (messagePort === undefined) {
            throw new KernelError("unavailable", "display unavailable");
          }
          messagePort.postMessage(result);
        },
      });
    });
  };
  next();
}
