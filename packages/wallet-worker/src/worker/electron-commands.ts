import { KernelError } from "@qntx/wallet-kernel";
import type { CommandControl, DeviceFactorStore } from "@qntx/wallet-kernel";
import { validate } from "@qntx/wallet/protocol";

import { deviceReply } from "../device-wire.ts";
import type { DeviceReply } from "../device-wire.ts";
import { decision } from "../shared.ts";
import type { CommandResult, CommandRules } from "../shared.ts";
import type { MessagePortLike } from "./electron-export.ts";

type SetTimer = (delayMs: number, fn: () => void) => () => void;

const DEVICE_OPERATION_MS = 30_000;
const COMMAND_OPERATION_MS = 60_000;

export type PrivateControl = {
  readonly commands: CommandControl | undefined;
  readonly device: DeviceFactorStore | undefined;
  readonly cancel: () => void;
};

/** Best-effort wipe of the plaintext key inside any device reply, valid or malformed. */
const wipeReplyKey = (data: unknown): void => {
  if (
    typeof data === "object" &&
    data !== null &&
    !Array.isArray(data) &&
    "key" in data &&
    data.key instanceof Uint8Array
  ) {
    data.key.fill(0);
  }
};

/** The private port is fresh per fork. Its ids never come from renderer frames. */
export function privateControl(
  port: MessagePortLike,
  rules: CommandRules | undefined,
  deviceEnabled: boolean,
  setTimer: SetTimer,
): PrivateControl {
  let sequence = 0;
  let scope = 0;
  let epoch = 0;
  let closed = false;
  let pendingCommand:
    | { id: number; kind: "purpose" | "confirmation"; finish: (result: CommandResult) => void }
    | undefined;
  let pendingDevice:
    | {
        id: number;
        finish: (reply: DeviceReply | "unavailable") => void;
      }
    | undefined;

  const finishCommand = (result: CommandResult): void => {
    const current = pendingCommand;
    if (current !== undefined) {
      current.finish(result);
    }
  };
  const finishDevice = (reply: DeviceReply | "unavailable"): void => {
    const current = pendingDevice;
    if (current !== undefined) {
      current.finish(reply);
    }
  };
  const close = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    finishCommand("unavailable");
    finishDevice("unavailable");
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
  const captureGeneration = (): (() => void) => {
    const admitted = epoch;
    return () => {
      if (closed) {
        throw new KernelError("unavailable", "device channel closed");
      }
      if (admitted !== epoch) {
        throw new KernelError("cancelled", "device operation cancelled");
      }
    };
  };
  const cancel = (): void => {
    epoch++;
    const command = pendingCommand;
    if (command !== undefined) {
      command.finish("cancelled");
      send({ abort: command.id });
    }
    const device = pendingDevice;
    if (device !== undefined) {
      device.finish("unavailable");
      send({ abort: device.id });
    }
  };

  port.on("message", ({ data }) => {
    if (data === "cancel") {
      scope++;
      cancel();
      return;
    }
    if (
      typeof data === "object" &&
      data !== null &&
      !Array.isArray(data) &&
      ("sealed" in data || "key" in data || "failed" in data)
    ) {
      const reply = validate(deviceReply, data);
      if (reply === undefined) {
        wipeReplyKey(data);
        close();
        return;
      }
      if (reply.scope === scope && reply.id === pendingDevice?.id) {
        pendingDevice.finish(reply);
      } else {
        wipeReplyKey(reply);
      }
      return;
    }
    const reply = validate(decision, data);
    if (reply === undefined) {
      close();
    } else if (reply.scope === scope && reply.id === pendingCommand?.id) {
      pendingCommand.finish(reply.result);
    }
  });
  port.once("close", close);
  port.start();

  const commands: CommandControl | undefined =
    rules === undefined
      ? undefined
      : {
          ...rules,
          cancel,
          capture() {
            const generation = captureGeneration();
            const overlap = pendingCommand?.kind === "confirmation";
            return () => {
              if (overlap) {
                throw new KernelError("conflict", "confirmation pending");
              }
              generation();
            };
          },
          async request(prompt) {
            if (closed) {
              throw new KernelError("unavailable", "command channel closed");
            }
            const id = ++sequence;
            await new Promise<void>((resolve, reject) => {
              const cancelTimer = setTimer(COMMAND_OPERATION_MS, cancel);
              pendingCommand = {
                id,
                kind: "purpose" in prompt ? "purpose" : "confirmation",
                finish(result) {
                  cancelTimer();
                  pendingCommand = undefined;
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

  const deviceOperation = (
    operation: "seal" | "open",
    factorId: string,
    bytes: Uint8Array,
  ): Promise<Uint8Array> => {
    if (closed) {
      return Promise.reject(new KernelError("unavailable", "device channel closed"));
    }
    if (pendingDevice !== undefined) {
      return Promise.reject(new KernelError("conflict", "device operation pending"));
    }
    const id = ++sequence;
    return new Promise<Uint8Array>((resolve, reject) => {
      const timeout = setTimer(DEVICE_OPERATION_MS, () => {
        finishDevice("unavailable");
        send({ abort: id });
      });
      pendingDevice = {
        id,
        finish(reply) {
          timeout();
          pendingDevice = undefined;
          if (reply === "unavailable" || "failed" in reply) {
            reject(
              new KernelError(
                reply === "unavailable" ? "unavailable" : reply.failed,
                "device factor operation failed",
              ),
            );
            return;
          }
          if (
            (operation === "seal" && !("sealed" in reply)) ||
            (operation === "open" && !("key" in reply))
          ) {
            wipeReplyKey(reply);
            close();
            reject(new KernelError("unavailable", "device channel answered the wrong operation"));
            return;
          }
          resolve("sealed" in reply ? reply.sealed : reply.key);
        },
      };
      send(
        operation === "seal"
          ? { id, scope, seal: { factorId, key: bytes } }
          : { id, scope, open: { factorId, sealed: bytes } },
      );
    });
  };

  const device: DeviceFactorStore | undefined = deviceEnabled
    ? {
        seal: (factorId, key) => deviceOperation("seal", factorId, key),
        open: (factorId, sealed) => deviceOperation("open", factorId, sealed),
        cancel,
        capture: captureGeneration,
      }
    : undefined;

  return { commands, device, cancel };
}
