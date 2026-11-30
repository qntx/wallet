/**
 * `@qntx/wallet-engine/connect` — the in-app-browser provider injection and message bridge.
 * Platform-neutral: the injected script is a plain string the host runs in the WebView; the bridge
 * lives in the main runtime and speaks `postMessage`/`injectJavaScript` through the host's `inject`
 * hook. No WebView or DOM types cross this boundary.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

import { PROVIDER_SCRIPT } from "./inject.generated.ts";

export type { ConnectionController, ConnectionSession } from "./controller.ts";
export type { Eip1193Handler, Eip1193Request, Eip1193Event } from "./eip1193.ts";
export type { Nip07Request } from "./nip07.ts";
export type { WeblnRequest } from "./webln.ts";
export type { SolanaRequest, SolanaEvent, SolanaWalletAccount } from "./solana.ts";
export { SolanaWalletHandler, SOLANA_CHAIN_IDS } from "./solana.ts";
export type { TronRequest, TronEvent, TronProviderState, TronProviderAddress } from "./tron.ts";
export { TronWalletHandler } from "./tron.ts";
export type { BitcoinRequest, BitcoinEvent, BitcoinWalletAccount } from "./bitcoin.ts";
export { BitcoinWalletHandler, BITCOIN_CHAIN_IDS } from "./bitcoin.ts";
export { WeblnHandler } from "./webln.ts";
export { Nip07Handler } from "./nip07.ts";
export type { NostrPolicy } from "./controller.ts";
export { ProviderError } from "./errors.ts";
export type { BrowserBridge, BrowserBridgeOptions } from "./bridge.ts";
export { createBrowserBridge } from "./bridge.ts";
export type { MiniApp, MiniAppBridge, MiniAppBridgeOptions } from "./bridge.ts";
export { createMiniAppBridge, miniAppDeliveryScript } from "./bridge.ts";
export type { MiniAppOrigin } from "../requests/types.ts";
export { MAX_MESSAGE_BYTES } from "./protocol.ts";

/** The EIP-6963 provider identity the host stamps into the injected script. */
export type ProviderInfo = {
  /** 1–64 characters. */
  readonly name: string;
  /** `data:image/(png|svg+xml|webp);base64,…`, ≤ 64 KiB of base64. */
  readonly icon: string;
  /** Lowercase reverse-DNS, e.g. `xyz.meowl`. */
  readonly rdns: string;
};

const ICON_PREFIX = /^data:image\/(png|svg\+xml|webp);base64,/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const RDNS_LABEL = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
const MAX_ICON_B64 = 64 * 1024;

const bad = (message: string): Error => new Error(`ProviderInfo: ${message}`);

function checkInfo(info: ProviderInfo): void {
  if (typeof info !== "object" || info === null) {
    throw bad("not an object");
  }
  if (typeof info.name !== "string" || info.name.length === 0 || info.name.length > 64) {
    throw bad("name must be 1–64 characters");
  }
  const iconMatch = ICON_PREFIX.exec(info.icon);
  if (iconMatch === null) {
    throw bad("icon is not a png/svg+xml/webp data URL");
  }
  const base64 = info.icon.slice(iconMatch[0].length);
  if (base64.length > MAX_ICON_B64 || !BASE64.test(base64)) {
    throw bad("icon base64 is empty or over 64 KiB");
  }
  if (
    typeof info.rdns !== "string" ||
    info.rdns.length === 0 ||
    !info.rdns.split(".").every((label) => RDNS_LABEL.test(label)) ||
    info.rdns.split(".").length < 2
  ) {
    throw bad("rdns is not lowercase reverse-DNS labels");
  }
}

/**
 * The script the host injects into the page: the fixed provider body plus one
 * `qntxProvider.install` call carrying `info` — the script itself generates the EIP-6963 uuid per
 * document. `info` is strictly validated — an invalid field throws before the script is produced,
 * so a misconfigured host fails before anything reaches the page.
 */
export function injectedScript(info: ProviderInfo): string {
  checkInfo(info);
  return `${PROVIDER_SCRIPT}\nqntxProvider.install(${JSON.stringify(info)});`;
}

/** SHA-256 (hex) of the fixed provider script — no install call — for the CI freshness check. */
export const PROVIDER_SCRIPT_SHA256: string = bytesToHex(sha256(utf8ToBytes(PROVIDER_SCRIPT)));
