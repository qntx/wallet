// oxlint-disable no-console -- e2e step timings are part of the diagnostic output
import { execFileSync, spawnSync } from "node:child_process";

import type { Esplora, EsploraDeps, EsploraResponse } from "../../src/chains/bitcoin.ts";
import { esplora } from "../../src/chains/bitcoin.ts";

export const ESPLORA_IMAGE =
  "blockstream/esplora@sha256:ef092138f7fcd5f3988441adf056632d64a7b95908896c471355c750a18f4541";

export const docker = (args: string[]): string => execFileSync("docker", args).toString().trim();

/** The container's last log lines (electrs and bitcoind write to both streams). */
export const logsOf = (name: string): string => {
  const out = spawnSync("docker", ["logs", name, "--tail", "80"], { encoding: "utf8" });
  return `${out.stdout}${out.stderr}`;
};

export const removeContainer = (name: string): void => {
  spawnSync("docker", ["rm", "-f", name]);
};

/** Starts an esplora container on a Docker-assigned loopback port and returns its API base. */
export const startEsplora = (name: string): string => {
  const run = spawnSync(
    "docker",
    [
      "run",
      "-d",
      "--name",
      name,
      "-p",
      "127.0.0.1::80",
      "-e",
      "NO_REGTEST_MINING=1",
      ESPLORA_IMAGE,
      "bash",
      "-c",
      "/srv/explorer/run.sh bitcoin-regtest explorer",
    ],
    { encoding: "utf8" },
  );
  if (run.status !== 0) {
    throw new Error(`docker run ${name} failed: ${run.stderr}`);
  }
  const mapped = docker(["port", name, "80/tcp"]).split("\n")[0] ?? "";
  return `http://${mapped}/regtest/api`;
};

/** Operations a flow has started but not finished, for near-timeout diagnostics. */
const pending = new Map<number, { readonly what: string; readonly since: number }>();
let nextPending = 0;
export const tracked = async <T>(what: string, run: () => Promise<T>): Promise<T> => {
  const id = nextPending++;
  pending.set(id, { what, since: Date.now() });
  try {
    return await run();
  } finally {
    pending.delete(id);
  }
};
export const pendingReport = (): string =>
  [...pending.values()]
    .map((p) => `${Math.round((Date.now() - p.since) / 1000)}s ${p.what}`)
    .join("\n");
export const trackedFetch: typeof fetch = async (input, init) =>
  tracked(`fetch ${input instanceof Request ? input.url : String(input)}`, async () =>
    fetch(input, init),
  );

/** Runs one flow step and logs its duration, so a CI timeout shows where the time went. */
export const step = async <T>(label: string, run: () => Promise<T>): Promise<T> => {
  const started = Date.now();
  try {
    return await run();
  } finally {
    console.info(`[bitcoin-e2e] ${label}: ${Date.now() - started} ms`);
  }
};

export const sleep = async (ms: number): Promise<void> =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

export const realDeps: EsploraDeps = {
  setTimer: (ms, fn) => {
    const id = setTimeout(() => {
      fn();
    }, ms);
    return () => {
      clearTimeout(id);
    };
  },
  random: (n) => new Uint8Array(n),
};

export const esploraClient = (base: string): Esplora =>
  esplora(
    [base],
    async (url, init): Promise<EsploraResponse> => {
      const r = await fetch(url, init);
      return {
        ok: r.ok,
        status: r.status,
        headers: { get: (n: string) => r.headers.get(n) ?? undefined },
        json: async () => r.json(),
        text: async () => r.text(),
      };
    },
    realDeps,
  );

export const rpc = (
  container: string,
  method: string,
  params: ReadonlyArray<unknown> = [],
): unknown => {
  const out = docker([
    "exec",
    container,
    "/srv/explorer/bitcoin-30.2/bin/bitcoin-cli",
    "-regtest",
    "-datadir=/data/bitcoin",
    method,
    ...params.map(String),
  ]);
  try {
    return JSON.parse(out) as unknown;
  } catch {
    return out;
  }
};

export const waitFor = async (
  ready: () => Promise<boolean>,
  sleepMs: number,
  deadline: number,
  onTimeout: () => never,
): Promise<void> => {
  if (await ready()) {
    return;
  }
  if (Date.now() > deadline) {
    onTimeout();
  }
  await sleep(sleepMs);
  await waitFor(ready, sleepMs, deadline, onTimeout);
};

export const esploraUp = (base: string) => async (): Promise<boolean> => {
  try {
    const r = await fetch(`${base}/blocks/tip/height`, { signal: AbortSignal.timeout(5000) });
    return r.ok;
  } catch {
    return false;
  }
};

/**
 * `bitcoin-cli getblockchaininfo` exiting 0 — proves the regtest cookie exists and the RPC left its
 * warm-up state (-28). Without it the image's createwallet/mine cli calls, and ours, can race.
 */
export const nodeUp = (name: string): boolean =>
  spawnSync(
    "docker",
    [
      "exec",
      name,
      "/srv/explorer/bitcoin-30.2/bin/bitcoin-cli",
      "-regtest",
      "-datadir=/data/bitcoin",
      "getblockchaininfo",
    ],
    { encoding: "utf8" },
  ).status === 0;

export const nodeReady = (name: string) => async (): Promise<boolean> => {
  const up = await Promise.resolve(nodeUp(name));
  return up;
};

export const tipSynced = (base: string, tip: number) => async (): Promise<boolean> => {
  const r = await fetch(`${base}/blocks/tip/height`, { signal: AbortSignal.timeout(5000) });
  const text = await r.text();
  return r.ok && Number(text) >= tip;
};
