import type { CORE_METHODS, MethodName } from "@qntx/wallet/protocol";

import * as backupCommands from "./backup.ts";
import type { Handler } from "./context.ts";
import * as keysCommands from "./keys.ts";
import * as secretsCommands from "./secrets.ts";
import * as slip39Commands from "./slip39.ts";
import * as vaultCommands from "./vault.ts";
import * as walletCommands from "./wallets.ts";

/**
 * One typed entry per core protocol method; `ParamsOf`/`ResultOf` come from the METHODS validators,
 * so a handler whose shape drifts from the table fails to typecheck. kernel.ts composes this with
 * `status` (whose result validator composes every module) and each module's table.
 */
export const CORE_HANDLERS: {
  [M in keyof typeof CORE_METHODS & MethodName]: Handler<M>;
} = {
  "session.touch": (ctx, _params, session) => {
    ctx.session.require(session);
    return null;
  },
  "vault.unlock": async (ctx, params, _session, _consent, deviceCancelled) =>
    vaultCommands.unlockVault(ctx, params, deviceCancelled),
  "vault.reset": async (ctx, _params, session, consent) =>
    vaultCommands.resetVault(ctx, session, consent),
  "vault.addFactor": async (ctx, params, session) => vaultCommands.addFactor(ctx, params, session),
  "vault.removeFactor": async (ctx, params, session) =>
    vaultCommands.removeFactor(ctx, params, session),
  "vault.enrolVerification": async (ctx, params, session) =>
    vaultCommands.enrolVerification(ctx, params, session),
  "vault.setAppLock": async (ctx, params, session, consent, deviceCancelled) =>
    vaultCommands.setAppLock(ctx, params, session, consent, deviceCancelled),
  "vault.setBlindSigning": async (ctx, params, session, consent) =>
    vaultCommands.setBlindSigning(ctx, params, session, consent),
  "wallet.createWithPasskey": async (ctx, params, session) =>
    walletCommands.createWithPasskey(ctx, params, session),
  "wallet.restoreWithPasskey": async (ctx, params, session) =>
    walletCommands.createWithPasskey(ctx, params, session),
  "wallet.createMnemonic": async (ctx, params, session) =>
    walletCommands.createMnemonic(ctx, params, session),
  "wallet.confirmMnemonic": async (ctx, params) => walletCommands.confirmMnemonic(ctx, params),
  "wallet.createSlip39": async (ctx, params, session) =>
    slip39Commands.createSlip39(ctx, params, session),
  "wallet.confirmSlip39": async (ctx, params) => slip39Commands.confirmSlip39(ctx, params),
  "wallet.addSlip39Share": (ctx, params, session) =>
    slip39Commands.addSlip39Share(ctx, params, session),
  "wallet.importSlip39": async (ctx, params, session) =>
    slip39Commands.importSlip39(ctx, params, session),
  "wallet.discardDraft": (ctx, params) => walletCommands.discardDraft(ctx, params),
  "backup.enable": async (ctx, params, session) =>
    backupCommands.enableBackup(ctx, params, session),
  "backup.update": (ctx, params, session) => backupCommands.updateBackup(ctx, params, session),
  "backup.disable": async (ctx, params, session) =>
    backupCommands.disableBackup(ctx, params, session),
  "backup.restore": async (ctx, params, session) =>
    backupCommands.restoreBackup(ctx, params, session),
  "wallet.importMnemonic": async (ctx, params, session) =>
    walletCommands.importMnemonic(ctx, params, session),
  "wallet.delete": async (ctx, params, session, consent) =>
    walletCommands.deleteWallet(ctx, params, session, consent),
  "wallet.exportMnemonic": async (ctx, params, session) =>
    secretsCommands.exportMnemonic(ctx, params, session),
  "dataKeys.get": async (ctx, params, session, consent) =>
    secretsCommands.getDataKey(ctx, params, session, consent),
  "keys.import": async (ctx, params, session) => keysCommands.importKey(ctx, params, session),
  "keys.list": (ctx, _params, session) => {
    ctx.session.require(session);
    return keysCommands.listKeys(ctx);
  },
  "keys.remove": async (ctx, params, session) => keysCommands.removeKey(ctx, params, session),
  "keys.export": async (ctx, params, session) => keysCommands.exportKey(ctx, params, session),
};
