/**
 * The harness preload: the production `exposeWalletKernel` plus a harness report/command channel
 * for the test driver. The harness channel is exposed FIRST — when the production preload refuses
 * (an unsandboxed window), the throw must not silence the harness report that proves it.
 */
import { contextBridge, ipcRenderer } from "electron";

import { exposeWalletKernel } from "../../dist/electron/preload.mjs";

contextBridge.exposeInMainWorld("harness", {
  report: (type: string, data: unknown) => {
    ipcRenderer.send("harness-report", { type, data });
  },
  onCommand: (cb: (command: { readonly t: string }) => void) => {
    ipcRenderer.on("harness-command", (_event, command: { readonly t: string }) => {
      cb(command);
    });
  },
});

exposeWalletKernel();
