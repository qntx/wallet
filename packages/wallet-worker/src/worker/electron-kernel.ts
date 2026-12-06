/**
 * The Electron kernel: every platform capability wired onto the utility process's parent port — the
 * vault in files the main process placed under userData, subtle PBKDF2, timers through
 * platform.setTimer, the Web session policy. `kernel.electron.js` runs this inside an Electron
 * utility process. Nothing here imports electron: the entry types `process.parentPort`
 * structurally, so this file is fully testable in plain Node.
 */
import { isAbsolute, join } from "node:path";

import { nobleBackend } from "@qntx/nostr";
import { createFileStore, createKernelPort, startKernel } from "@qntx/wallet-kernel";
import type { KernelPlatform, Port } from "@qntx/wallet-kernel";

import { MAX_SESSION_MS, idleMsOf, isElectronKernelInit } from "../shared.ts";
import { fileAnchor, fileOf } from "./files.ts";
import { basePlatform } from "./platform.ts";
import { loadSparkBackend } from "./spark.ts";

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
  readonly on: (event: "message", listener: (event: { data: unknown }) => void) => void;
  readonly start: () => void;
};

/**
 * Inbound frames a flood leaves unanswered before the kernel process exits — mirrors the native
 * runtime's `kMaxInboundFrames`. The kernel answers every request exactly once, so the count is
 * balanced by outbound responses; a flooding renderer only DoSes itself.
 */
export const MAX_UNANSWERED_FRAMES = 64;

export function startElectronKernel(
  parent: ParentPortLike,
  readSparkWasm: () => Promise<Uint8Array>,
  exit: (code: number) => never,
): void {
  parent.once("message", ({ data, ports }) => {
    // Fail closed: an init that is not exactly the validated shape — or does not carry exactly
    // one port — never starts a kernel.
    if (!isElectronKernelInit(data) || !isAbsolute(data.dir) || ports.length !== 1) {
      exit(1);
    }
    const init = data;
    const [messagePort] = ports;
    if (messagePort === undefined) {
      exit(1);
    }

    const platform: KernelPlatform = {
      ...basePlatform(),
      store: createFileStore(fileOf(join(init.dir, "vault.cbor"))),
      anchor: fileAnchor(fileOf(join(init.dir, "anchor.bin"))),
      // Session limits are owned here, not by the host: idle from the validated init, the fixed
      // maximum, and the Web scrypt ceiling. Presence counts as activity, as on the Web host.
      policy: {
        idle: { ms: idleMsOf(init.idleMinutes), activity: "presence" },
        maxSessionMs: MAX_SESSION_MS,
        maxScryptLogN: 18,
      },
      backends: {
        nostr: nobleBackend,
        spark: async () => loadSparkBackend(readSparkWasm),
      },
    };

    let unanswered = 0;
    const kernelPort = createKernelPort({
      post: (frame) => {
        messagePort.postMessage(frame);
      },
      onMessage: (cb) => {
        messagePort.on("message", (event) => {
          if (!(event.data instanceof ArrayBuffer)) {
            // Transport violation — frames are the only legal payload on this channel.
            exit(1);
          }
          unanswered += 1;
          if (unanswered > MAX_UNANSWERED_FRAMES) {
            exit(1);
          }
          cb(event.data);
        });
      },
    });

    const port: Port = {
      post: (message, transfer) => {
        // Responses carry the request's numeric id; each one balances one inbound frame.
        // Events and other outbound traffic carry no id and do not count.
        if (
          typeof message === "object" &&
          message !== null &&
          "id" in message &&
          typeof message["id"] === "number"
        ) {
          unanswered -= 1;
        }
        kernelPort.post(message, transfer);
      },
      listen: (handler) => kernelPort.listen(handler),
    };

    messagePort.start();
    startKernel(platform, port);
  });
}
