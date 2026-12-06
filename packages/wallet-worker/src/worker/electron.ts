/**
 * The Electron kernel entry, bundled to dist/kernel.electron.js by `bun build`: the kernel runs on
 * the utility process's parent port and reads spark.wasm from next to the bundle.
 */
import { readFile } from "node:fs/promises";

import type { ParentPortLike } from "./electron-kernel.ts";
import { startElectronKernel } from "./electron-kernel.ts";

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- process.parentPort is Electron's utility-process API, absent from @types/node
const { parentPort } = process as unknown as { readonly parentPort: ParentPortLike };

startElectronKernel(
  parentPort,
  async () => new Uint8Array(await readFile(new URL("spark.wasm", import.meta.url))),
  (code) => process.exit(code),
);
