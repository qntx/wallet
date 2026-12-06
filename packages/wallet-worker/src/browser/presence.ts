/**
 * The browser's user-presence source shared by the Web and Electron renderer hosts: direct input on
 * the page, or returning to a visible tab. Capture-phase passive listeners do a single boolean
 * check per event — high-frequency signals (scroll, pointermove) cost nothing. Returns the
 * unsubscribe the wallet owns.
 */
const LISTENER_OPTIONS = { capture: true, passive: true };
const ACTIVITY_EVENTS = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"];

export function subscribePresence(onActivity: () => void): () => void {
  for (const type of ACTIVITY_EVENTS) {
    globalThis.addEventListener(type, onActivity, LISTENER_OPTIONS);
  }
  const onVisible = (): void => {
    if (document.visibilityState === "visible") {
      onActivity();
    }
  };
  document.addEventListener("visibilitychange", onVisible);
  return () => {
    for (const type of ACTIVITY_EVENTS) {
      globalThis.removeEventListener(type, onActivity, LISTENER_OPTIONS);
    }
    document.removeEventListener("visibilitychange", onVisible);
  };
}

export async function bestEffort(task: () => Promise<unknown>): Promise<void> {
  try {
    await task();
  } catch {
    // Lifecycle hooks and persistence hints must never surface failures.
  }
}
