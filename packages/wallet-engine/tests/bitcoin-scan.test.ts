import { HDKey } from "@scure/bip32";
import { NETWORK, p2pkh, p2wpkh } from "@scure/btc-signer";
import { describe, expect, it } from "vite-plus/test";

import { changeScanReach } from "@qntx/wallet-chains/bitcoin";

import { scripthash, scanChain, scanSourceWithHistory } from "../src/chains/bitcoin-scan.ts";
import { esplora as esploraClient, EsploraError } from "../src/chains/bitcoin.ts";
import type { Esplora, EsploraDeps, EsploraFetch, EsploraResponse } from "../src/chains/bitcoin.ts";
import { esploraDeps } from "./send-helpers.ts";

const XPUB = HDKey.fromMasterSeed(new Uint8Array(64).fill(1));
const ACCOUNT = XPUB.derive("m/84'/0'/0'");
const xpub = ACCOUNT.publicExtendedKey;

const hashOf = (addr: string) => scripthash(addr, NETWORK);

const esplora = (txs: Record<string, unknown[]>): Esplora => ({
  get: async (path) => {
    const m = /^\/scripthash\/([0-9a-f]+)\/(txs|utxo)$/.exec(path);
    if (m !== null) {
      return Promise.resolve(m[2] === "txs" ? (txs[m[1] ?? ""] ?? []) : []);
    }
    return Promise.reject(new Error(`unmocked ${path}`));
  },
  post: async () => Promise.reject(new Error("unmocked")),
});

describe("gap-20 scanning", () => {
  it("stops after a fully unused 20-address gap on the receive chain", async () => {
    const txs: Record<string, unknown[]> = {};
    // /0/3 used keeps window 1 non-empty; window 2 is fully unused → scan ends at 40.
    const used3 = p2wpkh(ACCOUNT.deriveChild(0).deriveChild(3).publicKey!, NETWORK).address;
    txs[hashOf(used3)] = [{ txid: "x" }];
    const addrs = await scanChain(
      esplora(txs),
      xpub,
      "btc.bip84",
      "bip122:000000000019d6689c085ae165831e93",
      NETWORK,
      0,
      -1,
    );
    expect(addrs).toHaveLength(40);
    expect(addrs[3]!.used).toBe(true);
    expect(addrs[39]!.used).toBe(false);
  });

  it("stops at 20 when the first window is entirely unused", async () => {
    const addrs = await scanChain(
      esplora({}),
      xpub,
      "btc.bip84",
      "bip122:000000000019d6689c085ae165831e93",
      NETWORK,
      0,
      -1,
    );
    expect(addrs).toHaveLength(20);
    expect(addrs.every((a) => !a.used)).toBe(true);
  });

  it("extends past the gap when used addresses reach the window edge", async () => {
    const txs: Record<string, unknown[]> = {};
    const used19 = p2wpkh(ACCOUNT.deriveChild(0).deriveChild(19).publicKey!, NETWORK).address;
    txs[hashOf(used19)] = [{ txid: "x" }];
    const addrs = await scanChain(
      esplora(txs),
      xpub,
      "btc.bip84",
      "bip122:000000000019d6689c085ae165831e93",
      NETWORK,
      0,
      -1,
    );
    expect(addrs).toHaveLength(40);
    expect(addrs[19]!.used).toBe(true);
  });

  it("fails closed after 2000 addresses when every address reports history", async () => {
    let queried = 0;
    const lying: Esplora = {
      get: async () => {
        queried += 1;
        return Promise.resolve([{ txid: "x" }]);
      },
      post: async () => Promise.reject(new Error("unmocked")),
    };
    await expect(
      scanChain(
        lying,
        xpub,
        "btc.bip84",
        "bip122:000000000019d6689c085ae165831e93",
        NETWORK,
        0,
        -1,
      ),
    ).rejects.toThrow("bitcoin address scan exceeded 2000 addresses");
    expect(queried).toBe(2000);
    // Deriving 2000 addresses from the xpub dominates; under a loaded full run it exceeds 5 s.
  }, 30_000);
});

describe("change-mark reach scanning", () => {
  const reachScan = async (txs: Record<string, unknown[]>, reach: number) =>
    scanChain(
      esplora(txs),
      xpub,
      "btc.bip84",
      "bip122:000000000019d6689c085ae165831e93",
      NETWORK,
      1,
      reach,
    );

  it("mark 0 walks the change chain to index 20 even with nothing used", async () => {
    const addrs = await reachScan({}, changeScanReach(0));
    expect(addrs).toHaveLength(21);
    expect(addrs.every((a) => a.chain === 1)).toBe(true);
    expect(addrs.every((a) => !a.used)).toBe(true);
    expect(addrs[20]!.index).toBe(20);
  });

  it("mark 100 walks the change chain to index 120 in tail windows", async () => {
    const addrs = await reachScan({}, changeScanReach(100));
    expect(addrs).toHaveLength(121);
    expect(addrs[120]!.index).toBe(120);
  });

  it("a used address in the tail resumes the gap rule from there", async () => {
    const txs: Record<string, unknown[]> = {};
    const used105 = p2wpkh(ACCOUNT.deriveChild(1).deriveChild(105).publicKey!, NETWORK).address;
    txs[hashOf(used105)] = [{ txid: "x" }];
    // Reach 120 covers index 105 in the tail — the found history then re-arms gap-20, so the
    // scan continues one full window past the reach: 120 tail rows + window [120, 140).
    const addrs = await reachScan(txs, changeScanReach(100));
    expect(addrs).toHaveLength(140);
    expect(addrs[105]!.used).toBe(true);
    expect(addrs[139]!.index).toBe(139);
  });

  it("the reach is capped at the scan limit — a huge mark walks to index 1999 only", async () => {
    const addrs = await reachScan({}, changeScanReach(5000));
    expect(addrs).toHaveLength(2000);
    expect(addrs[1999]!.index).toBe(1999);
  }, 30_000);

  it("scanSourceWithHistory walks a bip44 change chain under an unused receive chain", async () => {
    const ACCOUNT44 = XPUB.derive("m/44'/0'/0'");
    const xpub44 = ACCOUNT44.publicExtendedKey;
    const txs: Record<string, unknown[]> = {};
    // A receipt only on the bip44 change chain — the wallet's own hidden change.
    const change5 = p2pkh(ACCOUNT44.deriveChild(1).deriveChild(5).publicKey!, NETWORK).address;
    txs[hashOf(change5)] = [{ txid: "x" }];
    const scanned = await scanSourceWithHistory(
      esplora(txs),
      { kind: "xpub", template: "btc.bip44", xpub: xpub44, changeMark: 0 },
      "bip122:000000000019d6689c085ae165831e93",
      NETWORK,
    );
    const change = scanned.filter((a) => a.chain === 1);
    // The receive chain is fully unused (20 rows); the change chain is still walked — index 5
    // is found used, which re-arms gap-20 and the scan ends after one all-unused window.
    expect(scanned.filter((a) => a.chain === 0)).toHaveLength(20);
    expect(change).toHaveLength(40);
    expect(change.find((a) => a.index === 5)?.used).toBe(true);
  });

  it("scanSourceWithHistory reaches past the source's own change mark", async () => {
    /* A mark of 100 means the wallet may have hidden change up to index 120 — dropping the
       reach to the default 20 would scan past none of it. */
    const txs: Record<string, unknown[]> = {};
    const change118 = p2wpkh(ACCOUNT.deriveChild(1).deriveChild(118).publicKey!, NETWORK).address;
    txs[hashOf(change118)] = [{ txid: "x" }];
    const scanned = await scanSourceWithHistory(
      esplora(txs),
      { kind: "xpub", template: "btc.bip84", xpub, changeMark: 100 },
      "bip122:000000000019d6689c085ae165831e93",
      NETWORK,
    );
    const change = scanned.filter((a) => a.chain === 1);
    // Reach 120 covers index 118 in the tail; the hit re-arms gap-20 and the window ends at 140.
    expect(change).toHaveLength(140);
    expect(change.find((a) => a.index === 118)?.used).toBe(true);
    expect(change[139]?.index).toBe(139);
  });
});

/** Real request timeouts, immediate backoff — pass retries keep their ordering without waiting. */
const timeoutDeps = (timeoutMs: number): EsploraDeps => ({
  setTimer: (ms, fn) => {
    const id = setTimeout(fn, ms === timeoutMs ? ms : 0);
    return () => {
      clearTimeout(id);
    };
  },
  random: (n) => new Uint8Array(n),
});

const resp = (status: number): EsploraResponse => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: () => undefined },
  json: async () => Promise.resolve({}),
  text: async () => Promise.resolve(""),
});

const hang: EsploraFetch = async (_url, init) => {
  const sig = init?.signal;
  if (sig === undefined) {
    return new Promise<EsploraResponse>(() => {});
  }
  return new Promise<EsploraResponse>((_resolve, reject) => {
    sig.addEventListener("abort", () => {
      reject(new DOMException("aborted", "AbortError"));
    });
  });
};

describe("esplora client timeout", () => {
  it("rejects a stalled request with a transient EsploraError", async () => {
    const es = esploraClient(["http://electrs.test"], hang, timeoutDeps(20), 20);
    await expect(es.get("/blocks/tip/height")).rejects.toThrow(EsploraError);
    await expect(es.get("/blocks/tip/height")).rejects.toMatchObject({ transient: true });
  });

  it("rejects a body that outlives the timeout with a transient EsploraError", async () => {
    /* The abort fires while `res.text()` is awaited — the same signal bounds the body read, so
       the failure surfaces as a transient EsploraError like the fetch failure above, never a
       raw AbortError a caller cannot tell apart from a node refusal. */
    const bodyHangs: EsploraFetch = async (_url, init) =>
      Promise.resolve({
        ok: true,
        status: 200,
        headers: { get: () => undefined },
        json: async () => new Promise<unknown>(() => {}),
        text: async () =>
          new Promise<string>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(new DOMException("aborted", "AbortError"));
            });
          }),
      });
    const es = esploraClient(["http://electrs.test"], bodyHangs, timeoutDeps(20), 20);
    await expect(es.get("/tx/aa/hex")).rejects.toMatchObject({
      name: "EsploraError",
      transient: true,
    });
  });

  it("maps a 5xx to transient and a 4xx to permanent", async () => {
    let fiveHundreds = 0;
    const statuses = [500, 200];
    const es500 = esploraClient(
      ["http://electrs.test"],
      async () => {
        // oxlint-disable-next-line vitest/no-conditional-in-test -- indexed sequence fixture
        const status = statuses[Math.min(fiveHundreds, statuses.length - 1)] ?? 200;
        fiveHundreds += 1;
        return Promise.resolve(resp(status));
      },
      esploraDeps(),
    );
    await expect(es500.get("/x")).resolves.toBe("");
    expect(fiveHundreds).toBe(2);
    const permanent = esploraClient(
      ["http://electrs.test"],
      async () => Promise.resolve(resp(404)),
      esploraDeps(),
    );
    await expect(permanent.get("/x")).rejects.toMatchObject({ transient: false });
  });
});

describe("esplora client pass retries", () => {
  const ok: EsploraFetch = async () => Promise.resolve(resp(200));

  it("retries a single-endpoint GET network failure and resolves", async () => {
    let fetches = 0;
    const outcomes = [
      async () => Promise.reject(new TypeError("fetch failed")),
      async () => ok("", undefined),
    ];
    const fetcher: EsploraFetch = async () => {
      // oxlint-disable-next-line vitest/no-conditional-in-test -- indexed outcome sequence fixture
      const outcome = outcomes[Math.min(fetches, outcomes.length - 1)] ?? outcomes[0]!;
      fetches += 1;
      return outcome();
    };
    const es = esploraClient(["http://electrs.test"], fetcher, esploraDeps());
    await expect(es.get("/x")).resolves.toBe("");
    expect(fetches).toBe(2);
  });

  it("rejects a persistent GET network failure after four fetches as transient", async () => {
    let fetches = 0;
    const fetcher: EsploraFetch = async () => {
      fetches += 1;
      return Promise.reject(new TypeError("fetch failed"));
    };
    const es = esploraClient(["http://electrs.test"], fetcher, esploraDeps());
    await expect(es.get("/x")).rejects.toMatchObject({ transient: true });
    expect(fetches).toBe(4);
  });

  it("never retries a POST network failure", async () => {
    let fetches = 0;
    const fetcher: EsploraFetch = async () => {
      fetches += 1;
      return Promise.reject(new TypeError("fetch failed"));
    };
    const es = esploraClient(["http://electrs.test"], fetcher, esploraDeps());
    await expect(es.post("/tx", "00")).rejects.toMatchObject({ transient: true });
    expect(fetches).toBe(1);
  });

  it("never retries a 404", async () => {
    let fetches = 0;
    const fetcher: EsploraFetch = async () => {
      fetches += 1;
      return Promise.resolve(resp(404));
    };
    const es = esploraClient(["http://electrs.test"], fetcher, esploraDeps());
    await expect(es.get("/x")).rejects.toMatchObject({ transient: false });
    expect(fetches).toBe(1);
  });

  it("fails over to the secondary inside one pass without arming pass backoff", async () => {
    const waits: number[] = [];
    const deps: EsploraDeps = {
      setTimer: (ms, fn) => {
        // oxlint-disable-next-line vitest/no-conditional-in-test -- the timeout timer is not backoff
        if (ms !== 1234) {
          waits.push(ms);
        }
        const id = setTimeout(fn);
        return () => {
          clearTimeout(id);
        };
      },
      random: (n) => new Uint8Array(n),
    };
    const seen: string[] = [];
    const fetcher: EsploraFetch = async (url) => {
      seen.push(url);
      // oxlint-disable-next-line vitest/no-conditional-in-test -- endpoint failover is the fixture
      if (url.startsWith("http://primary")) {
        return Promise.reject(new TypeError("fetch failed"));
      }
      return ok("", undefined);
    };
    const es = esploraClient(["http://primary", "http://secondary"], fetcher, deps, 1234);
    await expect(es.get("/x")).resolves.toBe("");
    expect(seen).toStrictEqual(["http://primary/x", "http://secondary/x"]);
    expect(waits).toStrictEqual([]);
  });

  it("does not pass-retry a per-endpoint 429 retry budget already spent", async () => {
    let fetches = 0;
    const fetcher: EsploraFetch = async () => {
      fetches += 1;
      return Promise.resolve(resp(429));
    };
    const es = esploraClient(["http://electrs.test"], fetcher, esploraDeps());
    await expect(es.get("/x")).rejects.toMatchObject({ transient: true });
    expect(fetches).toBe(4);
  });
});
