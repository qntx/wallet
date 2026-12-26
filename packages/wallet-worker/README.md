# @qntx/wallet-worker

Web and Node host for [`@qntx/wallet`](https://www.npmjs.com/package/@qntx/wallet): spawns the
wallet kernel in a Worker (`dist/kernel.worker.js` / `dist/kernel.node.js`, bundled), keeps the
encrypted vault in IndexedDB (Web) or a main-thread store server (Node), and runs the WebAuthn
PRF passkey ceremony on the main thread. Peer dependency: the exact `@qntx/wallet` release this
kernel was built against — the host/kernel protocol requires it. `dist/kernel.manifest.json`
records the protocol version, vault format, every pinned kernel dependency's lockfile integrity
and the SHA-256 of each bundle.

```bash
npm install @qntx/wallet-worker @qntx/wallet
```

## Web

`@qntx/wallet-worker/browser`:

```ts
import { verifyEvent } from "@qntx/nostr";
import { createWebWallet } from "@qntx/wallet-worker/browser";

const wallet = await createWebWallet({
  passkey: {
    rpId: "wallet.example.com", // permanent, wallet-only — see Security notes
    rpName: "Example",
    walletSalt: "example/wallet",
    vaultSalt: "example/vault",
    backupSalt: "example/backup",
  },
  autoLock: { platform: "web", idleMinutes: 15 }, // 5 | 15 | 60; max session 12 h
  verifyEvent, // verifies every event the kernel signs; pass your app's verifier
});

const created = await wallet.wallets.createWithPasskey({ name: "Example Wallet" });
await wallet.vault.unlock({ kind: "passkey" });

import { nostr } from "@qntx/wallet/nostr";

const key = await nostr(wallet).deriveKey(created.walletId, 0);
const signer = nostr(wallet).signer(key.ref);
```

## Node (tests and demos)

`@qntx/wallet-worker/node` runs the same kernel in a `node:worker_threads` Worker with an
in-memory vault store. `createSoftwarePasskey(seed)` is a **test-only** WebAuthn stand-in —
deterministic, no authenticator, anyone holding the seed owns the wallet:

```ts
import { verifyEvent } from "@qntx/nostr";
import { createNodeWallet, createSoftwarePasskey } from "@qntx/wallet-worker/node";

// The deterministic seed behind the software passkey — test/dev hosts only.
declare const seed: Uint8Array;

const wallet = await createNodeWallet({
  passkey: {
    rpId: "qntx.test",
    rpName: "test",
    walletSalt: "t/wallet",
    vaultSalt: "t/vault",
    backupSalt: "t/backup",
  },
  autoLock: { platform: "web", idleMinutes: 15 },
  verifyEvent,
  authenticator: createSoftwarePasskey(seed),
});
```

## Electron

Three entries: `@qntx/wallet-worker/electron/main` for the main process,
`@qntx/wallet-worker/electron/preload` for the window preload, and
`@qntx/wallet-worker/electron` for the renderer. The kernel runs in an Electron
`utilityProcess` forked by the main process; the renderer talks to it over a brokered
`MessagePort`. Keep `@qntx/wallet-worker/electron/main` external in the app's main-bundle build so
it resolves `kernel.electron.js` and `spark.wasm` next to itself at runtime, and unpack nothing —
the kernel runs from inside `app.asar`.

The main process installs the host once, after `ready`, and the app must hold the single-instance
lock first — `installWalletHost` throws without it:

```ts
import path from "node:path";

import { app, BrowserWindow } from "electron";

import { installWalletHost } from "@qntx/wallet-worker/electron/main";

if (!app.requestSingleInstanceLock()) {
  app.quit();
}

app.whenReady().then(() => {
  installWalletHost({
    origin: "app://wallet.example",
    deviceFactor: "safeStorage", // optional: opt-in silent device unlock
  });
  const window = new BrowserWindow({
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(import.meta.dirname, "preload.cjs"), // absolute; sandboxed preloads are CJS
    },
  });
  void window.loadURL("app://wallet.example/index.html");
});
```

The preload is bundled to CJS and calls `exposeWalletKernel()` — it throws outside a sandboxed,
context-isolated preload, so a misconfigured window simply never gets a kernel:

```ts
import { exposeWalletKernel } from "@qntx/wallet-worker/electron/preload";

exposeWalletKernel();
```

The renderer creates the wallet like on the Web:

```ts
import { verifyEvent } from "@qntx/nostr";
import { createElectronWallet } from "@qntx/wallet-worker/electron";

const wallet = await createElectronWallet({
  passkey: {
    // WalletOptions requires passkey, but passkey factors answer unsupported on Electron.
    rpId: "wallet.example.com", // permanent, wallet-only — see Security notes
    rpName: "Example",
    walletSalt: "example/wallet",
    vaultSalt: "example/vault",
    backupSalt: "example/backup",
  },
  autoLock: { platform: "web", idleMinutes: 15 }, // 5 | 15 | 60; max session 12 h
  verifyEvent,
});
```

One kernel per app: the first window to ask owns it, every other window's `createElectronWallet`
rejects `unavailable`. The kernel locks on suspend, screen lock (not on Linux — the idle lock
covers it there) and quit, and the vault lives in encrypted files under `userData`. The trust
model is the Web hot-wallet model — the password passes through the renderer; see the Electron
deployment rule in `SECURITY.md` before shipping.

Vaults start password-only. With `deviceFactor: "safeStorage"` installed in main,
`wallet.vault.setAppLock(false, passwordFactor)` enrolls one device row after password
verification, and `wallet.vault.unlock({ kind: "device" })` opens it without a prompt;
`setAppLock(true, passwordFactor)` removes the row and restores the password-only app lock. A
device unlock is convenience only: it cannot verify an operation, cannot create the first factor,
and never replaces the password. `wallet.getSnapshot().deviceFactorAvailable` reports whether the
OS backend is currently usable. Enrollment is refused when Electron has no real secret store —
including Linux `basic_text`, plaintext or unknown backends and the Linux v10 fallback. Windows
and Linux do not isolate the secret from other code running as the same user; macOS relies on the
Keychain ACL of the signed app. Omitting the option disables device enrollment
and unlock. Password unlock and password-verified removal still work if the option is omitted or
the store becomes unavailable. Any configured command approval remains required.

### Command policy

Pass a `CommandPolicy` as `commandPolicy` to `installWalletHost` in the main process.
Omitting it keeps the default host behavior. Installation snapshots the callbacks and the
`methods` table. Use exact protocol method names. Every omitted method returns `unsupported`
on every renderer port, including after a restart. Unknown names, wildcards, invalid rules
and unsupported confirmation methods fail at installation.

- `"allow"` keeps the kernel's normal checks. For `dataKeys.get`, main must also return
  `true` from `allowDataKey(purpose)` for that exact purpose, including on repeated reads.
- `"confirm"` calls `confirm(prompt, signal)` for `vault.reset` (even while locked),
  `vault.setAppLock`, `vault.setBlindSigning`, `wallet.delete`, `chain.sign` or `spark.approve`.
  Approval does not supply a password or enable an unavailable factor.
- `isolatedExports: true` takes precedence over the table. Its private display remains separate.

Import `CommandPolicy` and `CommandPrompt` from `@qntx/wallet-worker/electron/main`.
Match `prompt.ownerId` to the live window's webContents ID. Show the kernel's localized
`title` and `detail`, plus `walletId`, `network` and the setting direction (`enabled`) where
present. Use a native dialog attached to that window, default to Cancel, dismiss on abort
and resolve `true` only on explicit acceptance. The kernel prepares chain and Spark details
before confirmation. A decision covers one request.

On account changes call `cancelPendingConfirmation(wallet)` from
`@qntx/wallet-worker/electron` to cancel pending confirmations and any of the six confirmable
calls still being prepared or queued in the renderer. Other methods keep their place in the queue.
Abort isolated exports through their own signal. Overlapping confirmations return
`conflict`, refusal or expiry after 60 seconds returns `cancelled`, and a broken callback or
private channel returns `unavailable`. Cancellation cannot undo a dispatched operation.

### Isolated secret export

Set `isolatedExports: true` in `installWalletHost` to require a separate local display for
BIP-39 recovery phrases (including the passphrase) and Nostr private keys (nsec). Package
`dist/electron/reveal.html` and `dist/electron/reveal.cjs` beside `main.mjs`. Every utility
then refuses renderer calls to `wallet.exportMnemonic`, `nostr.exportKey`, `keys.export` and
`chain.exportAccount` with `unsupported`. Omitting the option preserves direct exports.

Import `requestExport` and the `ExportTarget` type from `@qntx/wallet-worker/electron`. With the
wallet unlocked, call `await requestExport(wallet, { kind: "phrase", walletId }, signal)` or
`await requestExport(wallet, { kind: "key", ref }, signal)` with a derived `NostrKeyRef`.
A vault mnemonic wallet can also prove a written-down backup with
`await requestExport(wallet, { kind: "receiveQuiz", walletId }, signal)`. Abort the signal on
account or target change and on unmount. The owner sees a native confirmation naming the wallet
ID or public key. Show opens a sandboxed window that takes a fresh password. Consent, password
entry and display each expire after 60 seconds.

Done, closing the window or expiry after a phrase or key display resolves `"shown"`. Earlier
dismissal rejects with `WalletError` code `cancelled`. A receive quiz first shows the phrase (and
any passphrase) only in that window, then removes them and asks for three numbered words. It
resolves `"proven"` only when all three match; it never resolves `"shown"`. Wrong words can be
retried within the same 60-second display deadline. The renderer receives no mnemonic,
passphrase, positions or answers, and the quiz does not mark the wallet backup as exported —
the app owns any durable proof. Concurrent requests fail with `conflict`; a receiveQuiz target
whose wallet is missing fails `not-found`, and other wallet origins or custody fail
`unsupported`. A wrong password consumes a normal verification attempt. Surface the returned
error and require a new user action. Lock, suspend, navigation and process loss end the
request. Nothing resumes on restart.

## Security notes

- Secrets exist only inside the kernel Worker; `vault.lock()` resolves immediately on the host
  and destroys the worker — the vault image (ciphertext + public headers) persists in the store.
- Session limits belong to the worker, not the page: `idleMinutes` accepts 5, 15 or 60 and the
  absolute session cap is a fixed 12 hours, measured on a monotonic clock. On the Web only user
  presence (input events, a tab becoming visible) refreshes the idle timer — background request
  traffic does not; on Node every successful request does.
- `WalletInfo.backup` is `"mnemonic"`, `"passkey"` (a synced passkey — prompt the user to export)
  or `"none"` (a device-bound passkey — survives only on this device). `exportMnemonic` upgrades
  the record to `"mnemonic"`; a receive-backup quiz does not.
- `createSoftwarePasskey(seed, { synced })` — `synced` defaults to `true` and lands in every
  `PrfResult`; pass `{ synced: false }` to exercise the device-bound path.
- The `rpId` scope is the wallet's trust boundary: any origin that may claim the RP id (its
  subdomains, its related origins) can derive a passkey wallet's seed with one passkey prompt.
  Serve the wallet from a domain of its own and use that domain as the `rpId`.
- `passkey.rpId` and the three salts are permanent identifiers: changing them makes existing
  passkey factors and passkey-derived wallets unrecoverable. Moving domains needs WebAuthn
  related origins (`/.well-known/webauthn`); offer `exportMnemonic` for passkey-derived wallets.
- IndexedDB upgrades are never `blocked`: the worker closes its connection on `versionchange`,
  and once the database is newer than this build's schema the vault reports
  `{ status: "unsupported", reason: "newer" }` — update the app, do not reset.
- The Node store's RPC failures surface as `unavailable` and precondition failures as
  `conflict` — neither hangs a kernel call.
- The Web host is a **hot wallet**. CSP needs `worker-src 'self'`. The host spawns the kernel
  with `new Worker(new URL("kernel.worker.js", import.meta.url))`, which bundlers emit as a
  worker entry with its chunks and `spark.wasm`. Consumer setup: Vite —
  `worker: { format: "es" }` (required to keep the Spark backend lazy; the default `"iife"`
  still runs but ships Spark inside the initial worker) and dev-server
  `optimizeDeps.exclude: ["@qntx/wallet-worker"]`; webpack 5 — nothing.
- Trusted Types (`require-trusted-types-for 'script'`) works with a `default` policy that admits
  the bundled kernel worker. Bundlers recognise the worker only in the literal
  `new Worker(new URL(…))` form, so the library cannot pass a named policy's `TrustedScriptURL`
  itself. Add `trusted-types default` to the CSP and install the policy before
  `createWebWallet`:

  ```ts
  trustedTypes?.createPolicy("default", {
    createScriptURL: (input) => {
      const url = new URL(input, location.href);
      if (url.origin !== location.origin || !/\/kernel\.worker[^/]*\.js$/.test(url.pathname)) {
        throw new TypeError(`script URL not allowed: ${input}`);
      }
      return url.href;
    },
  });
  ```

  The Playwright suite runs the whole Web host under exactly this CSP and policy.

- Custom schemes (Electron `app://`): register the scheme `standard`, `secure` and
  `supportFetchAPI` (`protocol.registerSchemesAsPrivileged`) — the vault needs a real origin and
  a secure context, and Spark needs `fetch` of `spark.wasm`. Passkeys are unavailable there:
  Chromium admits WebAuthn only on https, `localhost` and extension origins, so create the vault
  behind a password factor.
- `dist/kernel.manifest.json` pins the artifacts the package was built from. Consumer bundlers
  re-bundle the worker, so the shipped bytes differ from the manifest's; `spark.wasm` is still
  verified by its integrity constant when the kernel loads it.
- `@qntx/wallet/host` is for host packages only — not application API.

## License

MIT OR Apache-2.0
