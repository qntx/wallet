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
 * Requests the kernel may hold unanswered before the utility exits — the same cap as the native
 * runtime's `kMaxInboundFrames`, above the host channel's `MAX_IN_FLIGHT` (32) so an honest
 * renderer never reaches it. Counted on the kernel's decoded Port: each delivered message takes a
 * slot, each response the transport accepted releases one. The kernel answers every delivered
 * message exactly once (a refused response is re-answered as integrity) and events carry no id, so
 * the count is exactly the requests still unanswered — a flooding renderer only denies service to
 * itself.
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
        isolatedExports: init.isolatedExports === true,
      },
      backends: {
        nostr: nobleBackend,
        spark: async () => loadSparkBackend(readSparkWasm),
      },
    };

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
          cb(event.data);
        });
      },
    });

    let unanswered = 0;
    const port: Port = {
      post: (message, transfer) => {
        kernelPort.post(message, transfer);
        // Only a response the transport accepted releases its request's slot — a refused one
        // throws above and the kernel answers the same id again as integrity. Events and other
        // outbound traffic carry no numeric id and never counted.
        if (
          typeof message === "object" &&
          message !== null &&
          "id" in message &&
          typeof message["id"] === "number"
        ) {
          unanswered -= 1;
        }
      },
      listen: (handler) =>
        kernelPort.listen((message) => {
          unanswered += 1;
          if (unanswered > MAX_UNANSWERED_FRAMES) {
            exit(1);
          }
          handler(message);
        }),
    };

    messagePort.start();
    startKernel(platform, port);
  });
}
