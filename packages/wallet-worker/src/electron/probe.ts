/**
 * The device-factor capability handshake: main probes safeStorage after the kernel fork and answers
 * on the window with the spawn id it serves. The answer is refused when it belongs to another
 * generation, comes from another source, or arrives past the contract's 30 seconds.
 */
import type { SetTimer } from "./reveal.ts";

export const DEVICE_PROBE_MS = 30_000;

/** The window surface the probe listens on — structurally the renderer `window`. */
export type DeviceProbeEvents = {
  readonly addEventListener: (type: "message", listener: (event: MessageEvent) => void) => void;
  readonly removeEventListener: (type: "message", listener: (event: MessageEvent) => void) => void;
};

export async function waitForDeviceFactor(
  id: number,
  events: DeviceProbeEvents,
  lifetime: AbortSignal,
  setTimer: SetTimer,
): Promise<boolean> {
  return new Promise((resolve) => {
    const finish = (available: boolean): void => {
      cancelTimer();
      lifetime.removeEventListener("abort", retire);
      events.removeEventListener("message", onWindowMessage);
      resolve(available);
    };
    const onWindowMessage = (event: MessageEvent): void => {
      if (event.source !== (events as unknown)) {
        return;
      }
      const data: unknown = event.data;
      if (
        typeof data !== "object" ||
        data === null ||
        Array.isArray(data) ||
        Object.keys(data).sort().join(",") !== "available,id,t" ||
        (data as { t?: unknown }).t !== "qntx-wallet:device" ||
        (data as { id?: unknown }).id !== id
      ) {
        return;
      }
      finish((data as { available?: unknown }).available === true);
    };
    const retire = (): void => finish(false);
    lifetime.addEventListener("abort", retire);
    const cancelTimer = setTimer(DEVICE_PROBE_MS, () => {
      finish(false);
    });
    events.addEventListener("message", onWindowMessage);
  });
}
