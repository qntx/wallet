/**
 * `KernelHost` JS wrapper: CBOR frames over a Nitro-host-shaped channel. The host moves bytes only
 * — encode/decode happens in `@qntx/wallet/host` and in the kernel entry — so a malformed inbound
 * frame can never reach the message domain: the port exits `crashed` and the host runtime is
 * destroyed.
 */
import { spawnFrameHost } from "@qntx/wallet/host";
import type { FramePipe, MainPort } from "@qntx/wallet/host";

export type KernelExitReason = "locked" | "crashed" | "integrity" | "background";

/**
 * Structural mirror of the Nitro `KernelHost` spec (W2b registers the real hybrid object; tests
 * drive the same shape over an in-memory frame pipe).
 */
export type KernelHostLike = {
  readonly start: (backgroundLockSeconds: number) => void;
  readonly post: (frame: ArrayBuffer) => void;
  readonly onMessage: (cb: (frame: ArrayBuffer) => void) => void;
  readonly onExit: (cb: (reason: KernelExitReason) => void) => void;
  /** Changes the background lock budget of the live kernel — applied by `setAutoLock`. */
  readonly setBackgroundLock: (seconds: number) => void;
  readonly lock: () => void;
};

export function spawnFromHost(host: KernelHostLike, backgroundLockSeconds: number): MainPort {
  const pipe: FramePipe = {
    post: (frame) => {
      host.post(frame);
    },
    onMessage: (cb) => {
      host.onMessage(cb);
    },
    // The platform locked the enclave in the background — report it honestly so
    // the channel takes the lock path, not the crash path.
    onExit: (cb) => {
      host.onExit((reason) => {
        cb(reason === "background" ? "background" : "crashed");
      });
    },
    close: () => {
      host.lock();
    },
  };
  // The frame host's handlers must be registered before the runtime starts posting,
  // so spawn first and only then start the host.
  const port = spawnFrameHost(pipe);
  host.start(backgroundLockSeconds);
  return port;
}
