/**
 * The frame-channel host port: CBOR frames over a byte pipe the platform host provides. The pipe
 * moves bytes only — encode/decode happens here and in the kernel entry — so a malformed inbound
 * frame can never reach the message domain: the port exits `crashed` and the host runtime is
 * destroyed.
 */
import type { MainPort, PortExit } from "./channel.ts";
import { CborError, decodeFrame, encodeFrame } from "./protocol/frames.ts";
import type { ProtocolValue } from "./protocol/validate.ts";
import { WalletError } from "./types.ts";

/** Frame-level channel a platform host (Nitro hybrid, in-memory test pipe) hands the host port. */
export type FramePipe = {
  readonly post: (frame: ArrayBuffer) => void;
  readonly onMessage: (cb: (frame: ArrayBuffer) => void) => void;
  readonly onExit: (cb: (reason: PortExit) => void) => void;
  readonly close: () => void;
};

export function spawnFrameHost(pipe: FramePipe): MainPort {
  const exitHandlers = new Set<(reason: PortExit) => void>();
  let exited = false;

  const exit = (reason: PortExit): void => {
    if (exited) {
      return;
    }
    exited = true;
    for (const handler of exitHandlers) {
      handler(reason);
    }
    pipe.close();
  };

  pipe.onMessage((frame) => {
    let message: ProtocolValue;
    try {
      message = decodeFrame(frame);
    } catch {
      exit("crashed");
      return;
    } finally {
      // The frame's bytes are decode-copied or dead either way — never leave the
      // encoded form resident past dispatch.
      new Uint8Array(frame).fill(0);
    }
    dispatch(message);
  });

  pipe.onExit((reason) => {
    exit(reason);
  });

  const messageHandlers = new Set<(message: unknown) => void>();
  const dispatch = (message: unknown): void => {
    for (const handler of messageHandlers) {
      handler(message);
    }
  };

  return {
    post: (message, transfer) => {
      // Structured clone would neuter transferred buffers on the web; the main↔kernel
      // contract is the same here — the caller's buffers hold secrets (passwords, PRF
      // output) and are zeroed once their bytes are inside the frame. The frame itself
      // is wiped on every path after the pipe took its copy — success or a throwing
      // pipe.post alike.
      let frame: ArrayBuffer | undefined;
      try {
        frame = encodeFrame(message);
        pipe.post(frame);
      } catch (error) {
        if (error instanceof CborError) {
          throw new WalletError("invalid-input", `request cannot be encoded: ${error.message}`);
        }
        throw error;
      } finally {
        if (frame !== undefined) {
          new Uint8Array(frame).fill(0);
        }
        for (const buffer of transfer) {
          new Uint8Array(buffer).fill(0);
        }
      }
    },
    listen: (handler) => {
      messageHandlers.add(handler);
      return () => {
        messageHandlers.delete(handler);
      };
    },
    onExit: (handler) => {
      exitHandlers.add(handler);
      return () => {
        exitHandlers.delete(handler);
      };
    },
    terminate: () => {
      exit("crashed");
    },
  };
}
