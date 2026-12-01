/**
 * Web host end-to-end: the real kernel worker against a CDP virtual authenticator (protocol ctap2,
 * internal transport, PRF-capable). Runs against the page built and served by vite-plus from the
 * package's dist output.
 */
import { expect, test } from "@playwright/test";
import type { BrowserContext, Page } from "@playwright/test";

import { npubEncode, verifyEvent } from "@qntx/nostr";
import type { NostrKeyRef, WalletSnapshot } from "@qntx/wallet";

import { readAnchorBytes } from "./anchor-cache.ts";

const PASSWORD = "correct horse battery staple";
const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

async function virtualAuthenticator(context: BrowserContext, page: Page): Promise<void> {
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      hasPrf: true,
    },
  });
}

async function openWalletPage(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  await page.goto("/");
  const created = await page.evaluate(async () => qntx.create());
  if (!created.ok) {
    throw new Error(`createWebWallet failed: ${created.code}`);
  }
  return page;
}

async function snapshot(page: Page): Promise<WalletSnapshot> {
  return page.evaluate(() => qntx.snapshot());
}

async function walletCount(page: Page): Promise<number> {
  return page.evaluate(() => qntx.snapshot().wallets.length);
}

async function backup(page: Page): Promise<string | undefined> {
  return page.evaluate(() => {
    const [w] = qntx.snapshot().wallets;
    return w?.custody === "vault" ? w.backup : undefined;
  });
}

async function spawned(page: Page): Promise<number> {
  return page.evaluate(() => qntx.stats.spawned);
}

async function terminated(page: Page): Promise<number> {
  return page.evaluate(() => qntx.stats.terminated);
}

/**
 * Spark payloads: the spark SDK chunk, the spark-wasm loader chunk, and the wasm itself. Shared
 * non-spark chunks load eagerly with the entry — that is expected. Consumer bundlers keep the
 * bun-emitted chunk basenames and append their own hash (signer-_-h.js, browser-_-h.js), and rename
 * spark.wasm to spark-*-h.wasm — match on those stable prefixes, not a full filename.
 */
function isSparkPayload(url: string): boolean {
  return (
    /spark[^/]*\.wasm/.test(url) || /signer-[^/]*\.js/.test(url) || /browser-[^/]*\.js/.test(url)
  );
}

test("Trusted Types: the page policy admits the kernel worker and nothing else", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "Trusted Types enforcement is asserted on Chromium");
  await page.goto("/");
  const created = await page.evaluate(async () => qntx.create());
  expect(created.ok).toBe(true);
  // A string evaluate: the spec program has Node types, not the page's DOM.
  const other = await page.evaluate(`(() => {
    try {
      new Worker("/not-the-kernel.js").terminate();
      return "spawned";
    } catch (error) {
      return error instanceof TypeError ? "blocked" : String(error);
    }
  })()`);
  expect(other).toBe("blocked");
});

test.describe("web host", () => {
  test("passkey wallet: create, lock terminates the worker, unlock, sign @webauthn", async ({
    context,
    page,
  }) => {
    await virtualAuthenticator(context, page);
    await page.goto("/");
    const connected = await page.evaluate(async () => qntx.create());
    expect(connected.ok).toBe(true);

    const created = await page.evaluate(async () => qntx.createPasskey());
    if (!created.ok) {
      throw new Error(`createWithPasskey failed: ${created.code}`);
    }
    const derived = await page.evaluate(
      async (walletId) => qntx.deriveKey(walletId, 0),
      created.value.walletId,
    );
    if (!derived.ok) {
      throw new Error(`deriveKey failed: ${derived.code}`);
    }
    let snap = await snapshot(page);
    expect(snap.vault.status).toBe("unlocked");
    expect(snap.wallets[0]?.walletId).toBe(created.value.walletId);
    expect(snap.nostr.keys[0]?.publicKey).toBe(derived.value.publicKey);
    expect(npubEncode(derived.value.publicKey)).toMatch(/^npub1/);

    // Lock destroys the enclave: the worker is terminated, a fresh one spawns, identities stay.
    const locked = await page.evaluate(async () => qntx.lock());
    expect(locked.ok).toBe(true);
    await expect.poll(async () => terminated(page)).toBeGreaterThanOrEqual(1);
    await expect.poll(async () => spawned(page)).toBeGreaterThanOrEqual(2);
    snap = await snapshot(page);
    expect(snap.vault.status).toBe("locked");
    expect(snap.wallets[0]?.walletId).toBe(created.value.walletId);

    const unlockedNow = await page.evaluate(async () => qntx.unlockPasskey());
    expect(unlockedNow.ok).toBe(true);
    const { ref, publicKey } = derived.value;
    const signed = await page.evaluate(
      async (input: { keyRef: NostrKeyRef; pubkey: string }) => {
        return qntx.sign(input.keyRef, {
          pubkey: input.pubkey,
          kind: 1,
          created_at: 1_700_000_000,
          tags: [],
          content: "hello from the browser worker",
        });
      },
      { keyRef: ref, pubkey: publicKey },
    );
    if (!signed.ok) {
      throw new Error(`signEvent failed: ${signed.code}`);
    }
    expect(signed.value.pubkey).toBe(publicKey);
    expect(verifyEvent(signed.value)).toBe(true);
  });

  test("backup: enable, update, restore into a fresh vault @webauthn", async ({
    context,
    page,
  }) => {
    await virtualAuthenticator(context, page);
    await page.goto("/");
    const connected = await page.evaluate(async () => qntx.create());
    expect(connected.ok).toBe(true);

    const created = await page.evaluate(async () => qntx.createPasskey());
    if (!created.ok) {
      throw new Error(`createWithPasskey failed: ${created.code}`);
    }

    // enable retains the BEK: the assert ceremony supplies PRF(backupSalt) for the
    // passkey backup factor and PRF(vaultSalt) to re-verify; update seals the envelope.
    const enabled = await page.evaluate(async () => qntx.backupEnable());
    if (!enabled.ok) {
      throw new Error(`backup.enable failed: ${enabled.code}`);
    }
    const backup = await page.evaluate(async () => qntx.backupUpdate());
    if (!backup.ok) {
      throw new Error(`backup.update failed: ${backup.code}`);
    }
    const envelope = backup.value;
    expect(envelope.length).toBeGreaterThan(0);

    const reset = await page.evaluate(async () => qntx.reset());
    expect(reset.ok).toBe(true);
    let snap = await snapshot(page);
    expect(snap.vault.status).toBe("uninitialized");
    expect(snap.wallets).toHaveLength(0);

    // restore unwraps the BEK with the password backup factor and establishes the vault.
    const restored = await page.evaluate(async (env) => qntx.backupRestore(env), envelope);
    if (!restored.ok) {
      throw new Error(`backup.restore failed: ${restored.code}`);
    }
    expect(restored.value.wallets[0]?.walletId).toBe(created.value.walletId);

    snap = await snapshot(page);
    expect(snap.vault.status).toBe("unlocked");
    expect(snap.wallets[0]?.walletId).toBe(created.value.walletId);
  });

  test("the fixed anchor key is partitioned by origin", async ({ context, page: pageA }) => {
    await pageA.goto("/");
    const connectedA = await pageA.evaluate(async () => qntx.create());
    expect(connectedA.ok).toBe(true);
    const createdA = await pageA.evaluate(
      async ([mnemonic, password]) => qntx.importMnemonic(mnemonic, password),
      [MNEMONIC, PASSWORD] as const,
    );
    expect(createdA.ok).toBe(true);
    const firstA = await readAnchorBytes(pageA);
    expect(firstA).not.toBeNull();

    const urlB = new URL(pageA.url());
    urlB.hostname = "127.0.0.1";
    const pageB = await context.newPage();
    await pageB.goto(urlB.href);
    expect(await readAnchorBytes(pageB)).toBeNull();

    const connectedB = await pageB.evaluate(async () => qntx.create());
    expect(connectedB.ok).toBe(true);
    const createdB = await pageB.evaluate(
      async ([mnemonic, password]) => qntx.importMnemonic(mnemonic, password),
      [MNEMONIC, PASSWORD] as const,
    );
    expect(createdB.ok).toBe(true);
    const firstB = await readAnchorBytes(pageB);
    expect(firstB).not.toBeNull();

    const locked = await pageB.evaluate(async () => qntx.lock());
    expect(locked.ok).toBe(true);
    const wrong = await pageB.evaluate(async () => qntx.unlockPassword("wrong password"));
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) {
      expect(wrong.code).toBe("wrong-password");
    }
    expect(await readAnchorBytes(pageB)).not.toStrictEqual(firstB);
    expect(await readAnchorBytes(pageA)).toStrictEqual(firstA);
  });

  test("password vault: mnemonic ceremony, reload, unlock with password", async ({ page }) => {
    await page.goto("/");
    await page.evaluate(async () => qntx.create());
    const draft = await page.evaluate(async (p) => qntx.createMnemonic(p), PASSWORD);
    if (!draft.ok) {
      throw new Error(`createMnemonic failed: ${draft.code}`);
    }
    const answers = draft.value.quiz.map((position) => {
      const word = draft.value.words[position];
      if (word === undefined) {
        throw new Error("quiz position out of range");
      }
      return word;
    });
    const confirmed = await page.evaluate(async (a) => qntx.confirm(a), answers);
    expect(confirmed.ok).toBe(true);

    // The vault lives in the worker's IndexedDB — a reload boots a fresh kernel against it.
    await page.reload();
    await page.evaluate(async () => qntx.create());
    const snap = await snapshot(page);
    expect(snap.vault.status).toBe("locked");
    expect(snap.lockReason).toBe("cold-start");
    expect(snap.wallets).toHaveLength(1);

    const unlockedWith = await page.evaluate(async (p) => qntx.unlockPassword(p), PASSWORD);
    expect(unlockedWith.ok).toBe(true);
    const unlocked = await page.evaluate(() => qntx.snapshot().vault.status);
    expect(unlocked).toBe("unlocked");
  });

  test("a second page sees the wallet without reload @webauthn", async ({ context, page }) => {
    await virtualAuthenticator(context, page);
    await page.goto("/");
    await page.evaluate(async () => qntx.create());
    const pageB = await openWalletPage(context);
    expect(await walletCount(pageB)).toBe(0);

    // Page A commits; the BroadcastChannel notice makes B's worker reload and repost status.
    const made = await page.evaluate(async () => qntx.createPasskey());
    if (!made.ok) {
      throw new Error(`createWithPasskey failed: ${made.code}`);
    }
    const derived = await page.evaluate(
      async (walletId) => qntx.deriveKey(walletId, 0),
      made.value.walletId,
    );
    expect(derived.ok).toBe(true);
    await expect.poll(async () => walletCount(pageB)).toBe(1);
    const nostrKeys = await pageB.evaluate(() => qntx.snapshot().nostr.keys.length);
    expect(nostrKeys).toBe(1);
  });

  test("a tampered record header fails unlock with integrity @webauthn", async ({
    context,
    page,
  }) => {
    await virtualAuthenticator(context, page);
    await page.goto("/");
    await page.evaluate(async () => qntx.create());
    const made = await page.evaluate(async () => qntx.createPasskey());
    expect(made.ok).toBe(true);
    // The CDP virtual authenticator never sets the BE/BS flags, so its credentials are
    // device-bound: backup reports "none".
    expect(await backup(page)).toBe("none");

    // Flip backup in the entropy record's header and poke the store watch channel: the kernel
    // reloads the tampered image into the live worker, so the next unlock re-authenticates it.
    const tampered = await page.evaluate(async () => qntx.tamperBackup());
    expect(tampered.flipped).toBe(true);
    await expect.poll(async () => backup(page)).toBe("passkey");
    const unlocked = await page.evaluate(async () => qntx.unlockPasskey());
    expect(unlocked).toEqual({ ok: false, code: "integrity" });

    // The DEK opened but a record failed authentication: the vault reports corrupted, every
    // method except status/reset answers integrity, and reset clears the vault.
    await expect
      .poll(async () => page.evaluate(() => qntx.snapshot().vault.status))
      .toBe("corrupted");
    const reset = await page.evaluate(async () => qntx.reset());
    expect(reset.ok).toBe(true);
    await expect
      .poll(async () => page.evaluate(() => qntx.snapshot().vault.status))
      .toBe("uninitialized");
  });

  test("a malformed stored row fails integrity without a respawn loop", async ({ page }) => {
    await page.goto("/");
    await page.evaluate(async () => qntx.create());
    const draft = await page.evaluate(async (p) => qntx.createMnemonic(p), PASSWORD);
    if (!draft.ok) {
      throw new Error(`createMnemonic failed: ${draft.code}`);
    }
    const answers = draft.value.quiz.map((position) => {
      const word = draft.value.words[position];
      if (word === undefined) {
        throw new Error("quiz position out of range");
      }
      return word;
    });
    const confirmed = await page.evaluate(async (a) => qntx.confirm(a), answers);
    expect(confirmed.ok).toBe(true);

    // A row with `sealed` as a string, written around the store watch channel: the running
    // kernel keeps its committed image; the next boot loads the poisoned store.
    const tampered = await page.evaluate(async () => qntx.tamperSealed());
    expect(tampered.written).toBe(true);

    const locked = await page.evaluate(async () => qntx.lock());
    expect(locked.ok).toBe(true);
    await expect.poll(async () => terminated(page)).toBeGreaterThanOrEqual(1);
    await expect.poll(async () => spawned(page)).toBe(2);

    // The respawned worker hit the malformed row on its first load: it keeps serving and
    // reports the vault corrupted instead of crashing into a respawn loop. The status event
    // lands after the Worker constructor, so poll rather than read once.
    await expect
      .poll(async () => page.evaluate(() => qntx.snapshot().vault.status))
      .toBe("corrupted");
    const unlocked = await page.evaluate(async (p) => qntx.unlockPassword(p), PASSWORD);
    expect(unlocked).toEqual({ ok: false, code: "integrity" });

    // No respawn loop: the worker count stays put after the integrity failure.
    await page.waitForTimeout(500);
    expect(await spawned(page)).toBe(2);
    expect(await terminated(page)).toBe(1);

    // vault.reset is the recovery path: the corrupted vault clears to uninitialized.
    const reset = await page.evaluate(async () => qntx.reset());
    expect(reset.ok).toBe(true);
    await expect
      .poll(async () => page.evaluate(() => qntx.snapshot().vault.status))
      .toBe("uninitialized");
    expect(await spawned(page)).toBe(2);
  });

  test("a newer-version open is not blocked — the worker's connection closes on versionchange", async ({
    page,
  }) => {
    await page.goto("/");
    await page.evaluate(async () => qntx.create());
    const draft = await page.evaluate(async (p) => qntx.createMnemonic(p), PASSWORD);
    if (!draft.ok) {
      throw new Error(`createMnemonic failed: ${draft.code}`);
    }
    const answers = draft.value.quiz.map((position) => {
      const word = draft.value.words[position];
      if (word === undefined) {
        throw new Error("quiz position out of range");
      }
      return word;
    });
    const confirmed = await page.evaluate(async (a) => qntx.confirm(a), answers);
    expect(confirmed.ok).toBe(true);

    // Another tab (here, the main thread) opens the DB at a newer version: the worker's
    // versionchange handler closes its connection, so the upgrade proceeds — upgradeneeded and
    // success fire, never blocked.
    const opened = await page.evaluate(async () => qntx.openNewerDb());
    expect(opened).toEqual({ upgraded: true, blocked: false, success: true });

    // The vault database is now newer than this build's schema: the worker's next store access
    // fails VersionError → the vault reports unsupported, not corrupted, and stays untouched.
    const unlocked = await page.evaluate(async (p) => qntx.unlockPassword(p), PASSWORD);
    expect(unlocked).toEqual({ ok: false, code: "unsupported" });
    await expect
      .poll(async () => page.evaluate(() => qntx.snapshot().vault))
      .toStrictEqual({ status: "unsupported", reason: "newer" });
  });

  for (const [format, reason] of [
    [5, "older"],
    [7, "newer"],
  ] as const) {
    test(`a vault image at format ${format} reports unsupported/${reason} and is left untouched`, async ({
      page,
    }) => {
      await page.goto("/");
      // A vault database seeded as an older/newer build would have left it — before create.
      const seeded = await page.evaluate(async (f) => qntx.seedVaultFormat(f), format);
      expect(seeded.seeded).toBe(true);
      const created = await page.evaluate(async () => qntx.create());
      expect(created.ok).toBe(true);

      // The kernel's first load refused the seeded format; the direction rides the status.
      await expect
        .poll(async () => page.evaluate(() => qntx.snapshot().vault))
        .toStrictEqual({ status: "unsupported", reason });
      const unlocked = await page.evaluate(async (p) => qntx.unlockPassword(p), PASSWORD);
      expect(unlocked).toEqual({ ok: false, code: "unsupported" });

      // The meta row still carries the seeded format — the refused open never wiped it.
      expect(await page.evaluate(async () => qntx.vaultMetaFormat())).toBe(format);
    });
  }

  test("a vault image at an older format yields only to the explicit reset", async ({ page }) => {
    await page.goto("/");
    await page.evaluate(async (f) => qntx.seedVaultFormat(f), 5);
    await page.evaluate(async () => qntx.create());
    await expect
      .poll(async () => page.evaluate(() => qntx.snapshot().vault))
      .toStrictEqual({ status: "unsupported", reason: "older" });
    const reset = await page.evaluate(async () => qntx.reset());
    expect(reset.ok).toBe(true);
    await expect
      .poll(async () => page.evaluate(() => qntx.snapshot().vault))
      .toStrictEqual({ status: "uninitialized" });
    // The clear went through the same store: the seeded meta row is gone.
    expect(await page.evaluate(async () => qntx.vaultMetaFormat())).toBeUndefined();
  });

  test("a failed passkey ceremony surfaces as cancelled @webauthn", async ({ context, page }) => {
    // isUserVerified: false — the authenticator cannot satisfy userVerification:"required",
    // so Chromium rejects the create with NotAllowedError, the same DOMException a real
    // user-cancel produces; the ceremony maps it to "cancelled".
    const cdp = await context.newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: {
        protocol: "ctap2",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: false,
        hasPrf: true,
      },
    });
    await page.goto("/");
    await page.evaluate(async () => qntx.create());

    const result = await page.evaluate(async () => qntx.createPasskey());
    expect(result).toEqual({ ok: false, code: "cancelled" });
  });

  test("spark: lazy load — a nostr-only session fetches neither the spark chunk nor spark.wasm", async ({
    page,
  }) => {
    const requests: string[] = [];
    page.on("request", (r) => {
      requests.push(r.url());
    });
    await page.goto("/");
    await page.evaluate(async () => qntx.create());
    const imported = await page.evaluate(
      async (args) => qntx.importMnemonic(args.mnemonic, args.password),
      {
        mnemonic: MNEMONIC,
        password: PASSWORD,
      },
    );
    if (!imported.ok) {
      throw new Error(`importMnemonic failed: ${imported.code}`);
    }
    expect(requests.filter(isSparkPayload)).toStrictEqual([]);
    const identity = await page.evaluate(
      async (walletId) => qntx.sparkIdentity(walletId, 0, "regtest"),
      imported.value.walletId,
    );
    if (!identity.ok) {
      throw new Error(`sparkIdentity failed: ${identity.code}`);
    }
    const sparkPayloads = requests.filter(isSparkPayload);
    expect(sparkPayloads.some((u) => /spark[^/]*\.wasm/.test(u))).toBe(true);
    expect(sparkPayloads.some((u) => /signer-[^/]*\.js/.test(u))).toBe(true);
  });

  test("spark: the worker fetches spark.wasm, verifies it and returns the identity key", async ({
    page,
  }) => {
    await page.goto("/");
    await page.evaluate(async () => qntx.create());
    // The public test mnemonic — the vector value is computed by the real signer (regtest group 0).
    const imported = await page.evaluate(
      async (args) => qntx.importMnemonic(args.mnemonic, args.password),
      {
        mnemonic: MNEMONIC,
        password: PASSWORD,
      },
    );
    if (!imported.ok) {
      throw new Error(`importMnemonic failed: ${imported.code}`);
    }
    const identity = await page.evaluate(
      async (walletId) => qntx.sparkIdentity(walletId, 0, "regtest"),
      imported.value.walletId,
    );
    if (!identity.ok) {
      throw new Error(`sparkIdentity failed: ${identity.code}`);
    }
    expect(identity.value.identity).toBe(
      "02698b27ac308b275671b3ca25436346469d04a5bba578ae39feba1d65897a6abc",
    );
  });
});
