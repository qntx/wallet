/**
 * Runs the real Web host on a chrome-extension://<id> origin — a standard, secure, non-http(s)
 * scheme and the closest Playwright can get to an Electron app:// host. Cache Storage only accepts
 * http(s) request URLs, so the vault anchor must not derive its Cache request key from the page
 * origin.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { chromium, expect, test } from "@playwright/test";

import { anchorCacheKeys } from "./anchor-cache.ts";
import { buildPage, ensureSparkWasm } from "./build-page.ts";

const PASSWORD = "correct horse battery staple";
const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

let extensionDir: string;

// oxlint-disable-next-line eslint/no-empty-pattern -- Playwright passes the fixture object positionally.
test.beforeAll(async ({}, testInfo) => {
  testInfo.setTimeout(300_000);
  if (testInfo.project.name !== "chromium") {
    return;
  }
  ensureSparkWasm();
  extensionDir = mkdtempSync(join(tmpdir(), "qntx-wallet-extension-"));
  await buildPage(extensionDir);
  writeFileSync(
    join(extensionDir, "manifest.json"),
    JSON.stringify({
      manifest_version: 3,
      name: "qntx-515",
      version: "1",
      background: { service_worker: "sw.js" },
    }),
  );
  writeFileSync(
    join(extensionDir, "sw.js"),
    "self.addEventListener('install', () => self.skipWaiting());\n",
  );
});

// oxlint-disable-next-line eslint/no-empty-pattern -- Playwright passes the fixture object positionally.
test("the vault anchor works on a chrome-extension origin", async ({}, testInfo) => {
  test.skip(
    testInfo.project.name !== "chromium",
    "the spec launches its own persistent Chromium context",
  );
  const context = await chromium.launchPersistentContext("", {
    channel: "chromium",
    headless: true,
    args: [`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`],
  });
  try {
    const serviceWorker =
      context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
    const extensionId = new URL(serviceWorker.url()).host;
    const page = await context.newPage();
    await page.goto(`chrome-extension://${extensionId}/index.html`);
    await page.waitForFunction(() => "qntx" in globalThis);

    const created = await page.evaluate(async () => qntx.create());
    expect(created.ok).toBe(true);
    const imported = await page.evaluate(
      async ([mnemonic, password]) => qntx.importMnemonic(mnemonic, password),
      [MNEMONIC, PASSWORD] as const,
    );
    if (!imported.ok) {
      throw new Error(`importMnemonic failed: ${imported.code}`);
    }
    expect(await page.evaluate(() => qntx.snapshot().vault.status)).toBe("unlocked");
    const keys = await anchorCacheKeys(page);
    expect(keys).toStrictEqual(["https://qntx-wallet.invalid/anchor"]);

    const locked = await page.evaluate(async () => qntx.lock());
    expect(locked.ok).toBe(true);
    const unlocked = await page.evaluate(
      async (password) => qntx.unlockPassword(password),
      PASSWORD,
    );
    expect(unlocked.ok).toBe(true);
    expect(await page.evaluate(() => qntx.snapshot().vault.status)).toBe("unlocked");
  } finally {
    await context.close();
  }
});
