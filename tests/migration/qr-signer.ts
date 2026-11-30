import type { Wallet } from "@qntx/wallet";
import type {
  BitcoinPsbtInput,
  EngineOptions,
  PendingRequest,
  RequestOrigin,
  WalletEngine,
} from "@qntx/wallet-engine";
import { requiredAcknowledgement } from "@qntx/wallet-engine";
import {
  createQrScanner,
  inspectQrRequest,
  qrFrames,
  qrSigner,
  readQrRequest,
} from "@qntx/wallet-engine/qr";
import type { QrExport, QrInspection, QrPayload } from "@qntx/wallet-engine/qr";
import type { DeviceIo, HardwareDevice } from "@qntx/wallet/hardware";

/**
 * `RequestOrigin` gains `{ kind: "qr", declared? }` — a request that entered through a scanned UR
 * frame. Every switch on `RequestOrigin["kind"]` must name it: a scanned request is attributed to
 * the counterpart's self-declared `origin` (display-only, untrusted), never to a dApp session.
 */
// oxlint-disable-next-line typescript/consistent-return -- exhaustive switch, no fall-off
export function originBadge(origin: RequestOrigin): string {
  switch (origin.kind) {
    case "internal":
      return "this app";
    case "browser":
      return origin.origin;
    case "walletconnect":
      return origin.name;
    case "app":
      return origin.id;
    case "qr":
      return origin.declared ?? "scanned QR request";
    case "miniapp":
      return origin.url;
  }
}

/**
 * `BitcoinPsbtInput.sign[].template` widened from the two dApp-facing templates to all four — a QR
 * counterpart may ask for `btc.bip44` or `btc.bip49` inputs too. A host that rendered or filtered
 * PSBT inputs by template must expect every member.
 */
// oxlint-disable-next-line typescript/consistent-return -- exhaustive switch, no fall-off
export function psbtTemplateLabel(template: BitcoinPsbtInput["sign"][number]["template"]): string {
  switch (template) {
    case "btc.bip44":
      return "legacy";
    case "btc.bip49":
      return "wrapped segwit";
    case "btc.bip84":
      return "native segwit";
    case "btc.bip86":
      return "taproot";
  }
}

/**
 * `EngineOptions.deviceIo` routes hardware-custody accounts' signatures — for every origin, QR
 * included — through the host's per-device-kind transport, the same `DeviceIo` a `hardware(wallet)`
 * call takes (MIGRATION §32). Without it, hardware wallets fail `unsupported`.
 */
export function engineOptions(
  deviceIo: (device: HardwareDevice) => DeviceIo,
): Pick<EngineOptions, "deviceIo"> {
  return { deviceIo };
}

/**
 * The phone side owns ONE `qrSigner` for the session: `prepare` records every request it bound, so
 * `respond` must run on the instance that prepared it — a second `qrSigner({ engine, wallet })`
 * answers "not prepared by this signer". The host creates one and passes it to every QR call.
 */
export type PhoneQrSigner = ReturnType<typeof qrSigner>;

export function openQrSigner(engine: WalletEngine, wallet: Wallet): PhoneQrSigner {
  return qrSigner({ engine, wallet });
}

/**
 * Decode the counterpart's frames, prepare an ordinary engine request, let the user approve it,
 * answer with the signature frames. Progress on the wire is the scanner's ratio; the request's
 * stage moves `awaiting-approval` → `signed` on its own.
 */
export async function answerQrRequest(
  signer: PhoneQrSigner,
  account: { walletId: string; groupIndex: number },
  readFrame: () => Promise<string>,
): Promise<PendingRequest> {
  const scanner = createQrScanner({ kind: "request", now: () => Date.now() });
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- frames arrive one camera read at a time
    const outcome = scanner.receive(await readFrame());
    if (outcome.status === "complete") {
      const { payload } = outcome;
      return signer.prepare(readQrRequest(payload), account);
    }
  }
}

/**
 * After the user approves `pending.id` through the usual pipeline, `respond` encodes the UR answer;
 * the host animates `qrFrames` until the counterpart has every part.
 */
export async function qrAnswerFrames(
  signer: PhoneQrSigner,
  requestId: string,
): Promise<() => string> {
  const payload = await signer.respond(requestId);
  return qrFrames(payload);
}

/** Show the account export QR: what it discloses belongs in the prompt. */
export async function exportForWatch(
  signer: PhoneQrSigner,
  account: { walletId: string; groupIndex: number },
  verify: { kind: "password"; password: string },
): Promise<{ frames: () => string; discloses: QrExport["discloses"] }> {
  const out = await signer.exportAccount({
    account,
    form: "crypto-multi-accounts",
    families: ["evm", "solana", "tron"],
    verify,
  });
  return { frames: qrFrames(out.payload), discloses: out.discloses };
}

/**
 * A QR sign-in request's `risk` carries the `qr-sign-in-unverified` danger — `approve` refuses it
 * until `acknowledged` names exactly the findings and checks the request carries.
 */
export async function qrSignApproval(
  engine: WalletEngine,
  pending: PendingRequest,
  verify: { kind: "password"; password: string },
): Promise<void> {
  await engine.requests.approve(pending.id, "evm-sign", {
    verify,
    acknowledged: requiredAcknowledgement(pending),
  });
}

/**
 * `inspectQrRequest` decodes the frame without a wallet: `displays` lists one `QrDisplay` per
 * network encoding — a coin-type `1'` PSBT yields a `tb1…` (testnet/signet) and a `bcrt1…`
 * (regtest) display, labelled — and throws `network-ambiguous` on mixed or missing coin types.
 */
export function inspectDisplays(payload: QrPayload): QrInspection["displays"] {
  return inspectQrRequest(readQrRequest(payload)).displays;
}
