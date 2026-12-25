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
import { CANCEL_METHOD } from "@qntx/wallet/protocol";

import { MAX_SESSION_MS, idleMsOf, parseElectronKernelInit } from "../shared.ts";
import { privateControl } from "./electron-commands.ts";
import { listenExports } from "./electron-export.ts";
import type { ParentPortLike } from "./electron-export.ts";
import { fileAnchor, fileOf } from "./files.ts";
import { basePlatform } from "./platform.ts";
import { loadSparkBackend } from "./spark.ts";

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
    const init = parseElectronKernelInit(data);
    if (init === undefined || !isAbsolute(init.dir)) {
      exit(1);
    }
    const controlChannel = init.commands !== undefined || init.deviceFactor !== undefined;
    if (ports.length !== (controlChannel ? 2 : 1)) {
      exit(1);
    }
    const [messagePort, controlPort] = ports;
    if (messagePort === undefined) {
      exit(1);
    }

    const base = basePlatform();
    const control = controlChannel
      ? privateControl(
          controlPort ?? exit(1),
          init.commands,
          init.deviceFactor !== undefined,
          base.setTimer,
        )
      : undefined;
    const platform: KernelPlatform = {
      ...base,
      desktop: true,
      ...(control?.commands === undefined ? {} : { commands: control.commands }),
      ...(control?.device === undefined ? {} : { device: control.device }),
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

    if (control !== undefined) {
      messagePort.once("close", control.cancel);
    }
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
      ...(init.isolatedExports ? { listenExports: listenExports.bind(undefined, parent) } : {}),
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
          // The out-of-band cancellation is never answered by design: it intercepts in the
          // kernel's read path and returns before respond. It must not consume a request slot.
          const unanswered01 =
            typeof message === "object" &&
            message !== null &&
            "method" in message &&
            message.method === CANCEL_METHOD
              ? 0
              : 1;
          unanswered += unanswered01;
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
