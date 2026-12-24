import { describe, expect, it, vi } from "vite-plus/test";

import { nobleBackend } from "@qntx/nostr";

import type { KernelPlatform } from "../src/platform.ts";
import { Session } from "../src/session/session.ts";
import type { Draft } from "../src/session/session.ts";
import { createMemoryAnchor } from "../src/vault/anchor.ts";
import { createMemoryStore } from "../src/vault/memory.ts";
import { seededRandom } from "./harness.ts";
import { kernelError, quickArgon2id, subtlePbkdf2 } from "./helpers.ts";

function platform(): KernelPlatform {
  return {
    random: seededRandom(12).random,
    now: () => 0,
    elapsed: () => 0,
    setTimer: () => () => undefined,
    pbkdf2: subtlePbkdf2,
    argon2id: quickArgon2id,
    store: createMemoryStore(),
    anchor: createMemoryAnchor(),
    policy: { maxSessionMs: 0, maxScryptLogN: 20 },
    keystore: undefined,
    device: undefined,
    passkey: undefined,
    card: undefined,
    secureInput: undefined,
    backends: {
      spark: async () => {
        await Promise.resolve();
        throw new Error("no spark backend in this test");
      },
      nostr: nobleBackend,
    },
  };
}

function importDraft(wipe: () => void): Draft {
  return { kind: "slip39-import", state: { wipe } };
}

describe("Session drafts", () => {
  it("wipes and refuses a new draft beyond the bound without evicting existing drafts", () => {
    const session = new Session(platform(), () => undefined);
    const wipes = Array.from({ length: 8 }, () => vi.fn());
    for (const [index, wipe] of wipes.entries()) {
      session.putDraft(`draft-${index}`, importDraft(wipe));
    }
    const refusedWipe = vi.fn();
    expect(kernelError(() => session.putDraft("draft-8", importDraft(refusedWipe)))).toBe(
      "invalid-input",
    );
    expect(refusedWipe).toHaveBeenCalledTimes(1);
    for (const wipe of wipes) {
      expect(wipe).not.toHaveBeenCalled();
    }
    expect(session.getDraft("draft-0", "slip39-import").state.wipe).toBe(wipes[0]);

    const replacementWipe = vi.fn();
    session.putDraft("draft-0", importDraft(replacementWipe));
    expect(wipes[0]).toHaveBeenCalledTimes(1);
    expect(session.getDraft("draft-0", "slip39-import").state.wipe).toBe(replacementWipe);
  });
});
