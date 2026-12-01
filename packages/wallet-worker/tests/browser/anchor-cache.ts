import type { Page } from "@playwright/test";

const CACHE_NAME = "qntx-wallet-anchor";
const ENTRY_URL = "https://qntx-wallet.invalid/anchor";

export async function anchorCacheKeys(page: Page): Promise<ReadonlyArray<string>> {
  return page.evaluate(async (cacheName) => {
    const cache = await caches.open(cacheName);
    const keys = await cache.keys();
    return keys.map((request) => request.url);
  }, CACHE_NAME);
}

// oxlint-disable-next-line typescript/no-restricted-types -- the test distinguishes an absent cache entry as null.
export async function readAnchorBytes(page: Page): Promise<ReadonlyArray<number> | null> {
  return page.evaluate(
    async ([cacheName, entryUrl]) => {
      const cache = await caches.open(cacheName);
      const response = await cache.match(entryUrl);
      return response === undefined ? null : [...new Uint8Array(await response.arrayBuffer())];
    },
    [CACHE_NAME, ENTRY_URL] as const,
  );
}
