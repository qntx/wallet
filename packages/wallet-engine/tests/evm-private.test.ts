// oxlint-disable vitest/no-conditional-in-test -- relay simulator answers vary per scripted hash and recovery rows need narrowing

import { keccak256 } from "viem";
import type { Hex } from "viem";
import { describe, expect, it } from "vite-plus/test";

import {
  PrivateBroadcastUndeliveredError,
  PrivateBroadcastUnavailableError,
} from "../src/errors.ts";
import { STUCK_AFTER_MS } from "../src/transactions/broadcast.ts";
import {
  PRIVATE_EXPIRED_NOTE,
  PRIVATE_EXPIRY_MS,
  PRIVATE_STATUS_MS,
  PRIVATE_STATUS_TIMEOUT_MS,
  PRIVATE_UNDELIVERED_NOTE,
} from "../src/transactions/evm-private.ts";
import { DROP_CONFIRMATIONS } from "../src/transactions/evm.ts";
import { hashOf, persistedTxSure, rowOf, world, writePersistedTx } from "./evm-private-harness.ts";
import { replaceVia, requestsFor, send } from "./send-helpers.ts";
import { flush } from "./support/btc-world.ts";
import type { ManualTimers } from "./support/timers.ts";

const POLL = 4000;
const FINALITY = 60_000;
const ACCOUNT = {
  kind: "hd" as const,
  walletId: "w",
  groupIndex: 0,
  template: "evm.bip44" as const,
};
const VERIFY = { kind: "password" as const, password: "pw" };
const TO = "0x00000000000000000000000000000000deadbeef";
const PREPARE_SEND = {
  account: ACCOUNT,
  network: "eip155:1",
  to: TO,
  amount: 1n,
  fee: "normal" as const,
};
const SEND = { ...PREPARE_SEND, verify: VERIFY, broadcast: "private" as const };
const RECEIPT = { status: "0x1", blockNumber: "0x1", blockHash: `0x${"11".repeat(32)}` };

const polls = async (timers: ManualTimers, n = 1): Promise<void> => {
  for (let i = 0; i < n; i += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each fired poll re-arms the next
    await timers.fire();
    // oxlint-disable-next-line eslint/no-await-in-loop -- each fired poll re-arms the next
    await flush();
  }
};

const until = async (probe: () => boolean, what: string): Promise<void> => {
  for (let i = 0; i < 500; i += 1) {
    if (probe()) {
      return;
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- a fixed-interval probe stays sequential
    await new Promise((resolve) => {
      setTimeout(resolve, 2);
    });
  }
  throw new Error(`timed out waiting for ${what}`);
};

describe("private EVM broadcast", () => {
  it("marks an accepted row offered with its relay and confirms it by receipt", async () => {
    const w = world({ gateway: true });
    const { ctl, timers } = await w.boot();
    const tx = await send(ctl, SEND);

    expect(rowOf(ctl, tx.id).private).toStrictEqual({ status: "offered", relay: "flashbots" });
    expect(w.relay.sent).toHaveLength(1);
    expect(w.primary.sent).toHaveLength(0);

    w.primary.receipts.set(hashOf(tx), RECEIPT);
    w.primary.latest = 1;
    await timers.fire(POLL);
    expect(rowOf(ctl, tx.id).state).toBe("confirmed");
    expect(w.primary.sent).toHaveLength(0);
  });

  it("a hash-bearing answer without a relay name is outcome-unknown and holds the nonce", async () => {
    const w = world({ gateway: true });
    const { ctl } = await w.boot();
    w.relay.sendResponse = () =>
      Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: keccak256(w.relay.sent[0] as Hex),
      });

    const tx = await send(ctl, SEND);

    expect(tx.state).toBe("submitted");
    expect(rowOf(ctl, tx.id).private).toStrictEqual({ status: "offered" });
    expect(w.warnings.some((message) => message.includes("broadcast outcome unknown"))).toBe(true);
    expect(
      w.warningErrors.some(
        (error) => error instanceof Error && error.message.includes("did not name its relay"),
      ),
    ).toBe(true);
    const next = await send(ctl, { ...SEND, amount: 2n });
    expect(next.nonce).toBe(tx.nonce + 1);
    expect(w.primary.sent).toHaveLength(0);
  });

  it("a relay reporting a different hash is tracked by the local hash, with a warning", async () => {
    const w = world({ gateway: true });
    const { ctl, timers } = await w.boot();
    w.relay.send = "other-hash";
    const reported = `0x${"cd".repeat(32)}`;

    const tx = await send(ctl, SEND);

    const localHash = keccak256(w.relay.sent[0] as Hex);
    expect(tx.state).toBe("submitted");
    expect(hashOf(tx)).toBe(localHash);
    expect(localHash).not.toBe(reported);
    expect(rowOf(ctl, tx.id).private).toStrictEqual({ status: "offered", relay: "flashbots" });
    expect(w.warnings.some((message) => message.includes("broadcast outcome unknown"))).toBe(true);

    await timers.fire(POLL);
    expect(w.relay.statuses.length).toBeGreaterThan(0);
    expect(w.relay.statuses.every(({ hash }) => hash === localHash)).toBe(true);

    w.primary.receipts.set(localHash, RECEIPT);
    w.primary.latest = 1;
    await timers.fire(POLL);
    expect(rowOf(ctl, tx.id).state).toBe("confirmed");
    expect(w.primary.sent).toHaveLength(0);
  });

  it("a relay failed answer expires the row and releases its nonce", async () => {
    const w = world({ gateway: true });
    const { ctl, timers } = await w.boot();
    const first = await send(ctl, SEND);
    w.relay.status = "failed";

    await timers.fire(POLL);

    const row = rowOf(ctl, first.id);
    expect(row.private?.status).toBe("expired");
    expect(row.stuck).toBe(true);
    expect(row.error).toBe(PRIVATE_EXPIRED_NOTE);
    const next = await send(ctl, { ...SEND, amount: 2n });
    expect(next.nonce).toBe(first.nonce);
    expect(w.primary.sent).toHaveLength(0);
  });

  it("a relay cancelled answer expires the row and releases its nonce", async () => {
    const w = world({ gateway: true });
    const { ctl, timers } = await w.boot();
    const first = await send(ctl, SEND);
    w.relay.status = "cancelled";

    await timers.fire(POLL);

    expect(rowOf(ctl, first.id).private?.status).toBe("expired");
    const next = await send(ctl, { ...SEND, amount: 2n });
    expect(next.nonce).toBe(first.nonce);
    expect(w.primary.sent).toHaveLength(0);
  });

  it("the send reusing an expired nonce ends the original replaced once its receipt lands", async () => {
    const w = world({ gateway: true });
    const { ctl, timers } = await w.boot();
    const first = await send(ctl, SEND);
    w.relay.status = "failed";
    await timers.fire(POLL);
    expect(rowOf(ctl, first.id).private?.status).toBe("expired");

    const next = await send(ctl, { ...SEND, amount: 2n });
    expect(next.nonce).toBe(first.nonce);
    w.relay.status = "pending";
    w.primary.receipts.set(hashOf(next), RECEIPT);
    w.primary.latest = first.nonce + 1;
    await polls(timers, DROP_CONFIRMATIONS);

    expect(rowOf(ctl, first.id).state).toBe("replaced");
    expect(w.primary.sent).toHaveLength(0);
  });

  it("a live replacement never wipes the original's expired note or stuck mark", async () => {
    const w = world({ gateway: true });
    const { ctl, timers } = await w.boot();
    const original = await send(ctl, SEND);
    w.relay.status = "failed";
    await timers.fire(POLL);
    expect(rowOf(ctl, original.id).private?.status).toBe("expired");

    const replacement = await replaceVia(ctl, original.id, "speed-up", VERIFY);
    w.relay.status = "pending";
    await timers.fire(POLL);
    await flush();

    const row = rowOf(ctl, original.id);
    expect(row.private?.status).toBe("expired");
    expect(row.stuck).toBe(true);
    expect(row.error).toBe(PRIVATE_EXPIRED_NOTE);
    expect(rowOf(ctl, replacement.id).private?.status).toBe("offered");
    expect(w.primary.sent).toHaveLength(0);
  });

  it("unknown waits before ten minutes, expires after it, and reads at most once per twelve seconds", async () => {
    const w = world({ gateway: true });
    const { ctl, timers } = await w.boot();
    const tx = await send(ctl, SEND);
    w.relay.status = "unknown";
    w.clock.t += PRIVATE_EXPIRY_MS - 1;

    await timers.fire(POLL);
    expect(rowOf(ctl, tx.id).private?.status).toBe("offered");
    expect(w.relay.statuses).toHaveLength(1);
    await timers.fire(POLL);
    expect(w.relay.statuses).toHaveLength(1);

    w.clock.t += PRIVATE_STATUS_MS + 2;
    await timers.fire(POLL);
    expect(rowOf(ctl, tx.id).private?.status).toBe("expired");
    expect(w.relay.statuses).toHaveLength(2);
    expect(w.primary.sent).toHaveLength(0);
  });

  it("a status-read gateway error changes nothing and keeps the nonce held", async () => {
    const w = world({ gateway: true });
    const { ctl, timers } = await w.boot();
    const first = await send(ctl, SEND);
    w.relay.status = "error";
    w.clock.t += STUCK_AFTER_MS - 1;

    await timers.fire(POLL);

    const row = rowOf(ctl, first.id);
    expect(row.private?.status).toBe("offered");
    expect(row.error).toBeUndefined();
    expect(row.stuck).toBeUndefined();
    const next = await send(ctl, { ...SEND, amount: 2n });
    expect(next.nonce).toBe(first.nonce + 1);
    expect(w.primary.sent).toHaveLength(0);
  });

  it("a malformed status answer changes nothing and keeps the nonce held", async () => {
    const w = world({ gateway: true });
    const { ctl, timers } = await w.boot();
    const first = await send(ctl, SEND);
    w.relay.statusBody = "not json";
    w.clock.t += STUCK_AFTER_MS - 1;

    await timers.fire(POLL);

    const row = rowOf(ctl, first.id);
    expect(row.private?.status).toBe("offered");
    expect(row.error).toBeUndefined();
    expect(row.stuck).toBeUndefined();
    const next = await send(ctl, { ...SEND, amount: 2n });
    expect(next.nonce).toBe(first.nonce + 1);
    expect(w.primary.sent).toHaveLength(0);
  });

  it("a status-read timeout changes nothing and keeps the nonce held", async () => {
    const w = world({ gateway: true });
    const { ctl, timers } = await w.boot();
    const first = await send(ctl, SEND);
    w.relay.statusHang = true;
    w.clock.t += STUCK_AFTER_MS - 1;

    const polling = timers.fire(POLL);
    await flush();
    await flush();
    await flush();
    await flush();
    await flush();
    expect(timers.armed(PRIVATE_STATUS_TIMEOUT_MS)).toBe(1);
    await timers.fire(PRIVATE_STATUS_TIMEOUT_MS);
    await polling;
    await flush();

    const row = rowOf(ctl, first.id);
    expect(row.private?.status).toBe("offered");
    expect(row.error).toBeUndefined();
    expect(row.stuck).toBeUndefined();
    const next = await send(ctl, { ...SEND, amount: 2n });
    expect(next.nonce).toBe(first.nonce + 1);
    expect(w.primary.sent).toHaveLength(0);
  });

  it("perpetual pending is stuck at thirty minutes while holding the nonce", async () => {
    const w = world({ gateway: true });
    const { ctl, timers } = await w.boot();
    const first = await send(ctl, SEND);
    w.clock.t += STUCK_AFTER_MS + 1;

    await timers.fire(POLL);

    expect(rowOf(ctl, first.id).stuck).toBe(true);
    const next = await send(ctl, { ...SEND, amount: 2n });
    expect(next.nonce).toBe(first.nonce + 1);
    expect(w.primary.sent).toHaveLength(0);
  });

  it("a late receipt confirms an expired row despite the relay's failed answer", async () => {
    const w = world({ gateway: true });
    const { ctl, timers } = await w.boot();
    const tx = await send(ctl, SEND);
    w.relay.status = "failed";
    await timers.fire(POLL);
    expect(rowOf(ctl, tx.id).private?.status).toBe("expired");

    w.primary.receipts.set(hashOf(tx), RECEIPT);
    w.primary.latest = tx.nonce + 1;
    await timers.fire(FINALITY);

    expect(rowOf(ctl, tx.id).state).toBe("confirmed");
    expect(w.primary.sent).toHaveLength(0);
  });

  it("after the late receipt the next prepare builds at the following nonce", async () => {
    const w = world({ gateway: true });
    const { ctl, timers } = await w.boot();
    const tx = await send(ctl, SEND);
    w.relay.status = "failed";
    await timers.fire(POLL);
    w.primary.receipts.set(hashOf(tx), RECEIPT);
    w.primary.latest = tx.nonce + 1;
    w.primary.pending = tx.nonce + 1;
    await timers.fire(FINALITY);
    expect(rowOf(ctl, tx.id).state).toBe("confirmed");

    const next = await send(ctl, { ...SEND, amount: 2n });
    expect(next.nonce).toBe(tx.nonce + 1);
    expect(w.primary.sent).toHaveLength(0);
  });

  it("503 is undelivered: approval throws, the nonce is free, and the row stays watched", async () => {
    const w = world({ gateway: true });
    const { ctl } = await w.boot();
    w.relay.send = "http503";

    await expect(send(ctl, SEND)).rejects.toBeInstanceOf(PrivateBroadcastUndeliveredError);

    const [row] = Object.values(ctl.getState().txs);
    expect(row?.private).toStrictEqual({ status: "undelivered" });
    expect(row?.stuck).toBe(true);
    expect(row?.error).toBe(PRIVATE_UNDELIVERED_NOTE);
    w.relay.send = "accept";
    const next = await send(ctl, { ...SEND, amount: 2n });
    expect(next.nonce).toBe(row?.nonce);
    expect(w.primary.sent).toHaveLength(0);
  });

  it.each([
    [503, "unavailable"],
    [429, "rate-limited"],
    [413, "too-costly"],
    [413, "invalid-request"],
  ] as const)(
    "the gateway's typed HTTP %s %s refusal is undelivered and frees the nonce",
    async (status, error) => {
      const w = world({ gateway: true });
      const { ctl } = await w.boot();
      w.relay.sendResponse = () => Response.json({ error }, { status });

      await expect(send(ctl, SEND)).rejects.toBeInstanceOf(PrivateBroadcastUndeliveredError);

      const [row] = Object.values(ctl.getState().txs);
      expect(row?.private).toStrictEqual({ status: "undelivered" });
      w.relay.sendResponse = undefined;
      const next = await send(ctl, { ...SEND, amount: 2n });
      expect(next.nonce).toBe(row?.nonce);
      expect(w.primary.sent).toHaveLength(0);
    },
  );

  it.each([
    [
      "an HTML 503",
      () =>
        new Response("<html>error code: 1102</html>", {
          status: 503,
          headers: { "content-type": "text/html" },
        }),
    ],
    [
      "a 503 outcome-unknown body",
      () => Response.json({ error: "outcome-unknown" }, { status: 503 }),
    ],
    [
      "a 503 JSON-RPC error body",
      () =>
        Response.json(
          { jsonrpc: "2.0", id: 1, error: { code: -32000, message: "x" } },
          { status: 503 },
        ),
    ],
    ["an empty 429", () => new Response(null, { status: 429 })],
    ["a plain-text 413", () => new Response("too large", { status: 413 })],
    ["a 503 internal body", () => Response.json({ error: "internal" }, { status: 503 })],
  ] as const)(
    "a bare intermediary refusal (%s) stays offered and holds the nonce",
    async (_label, response) => {
      const w = world({ gateway: true });
      const { ctl } = await w.boot();
      w.relay.sendResponse = response;

      const first = await send(ctl, SEND);

      expect(first.state).toBe("submitted");
      expect(rowOf(ctl, first.id).private).toStrictEqual({ status: "offered" });
      expect(w.relay.sent).toHaveLength(1);
      const next = await send(ctl, { ...SEND, amount: 2n });
      expect(next.nonce).toBe(first.nonce + 1);
      expect(w.relay.sent).toHaveLength(2);
      expect(w.primary.sent).toHaveLength(0);
    },
  );

  it("502 is offered without a relay and status asks every relay", async () => {
    const w = world({ gateway: true });
    const { ctl, timers } = await w.boot();
    w.relay.send = "http502";

    const tx = await send(ctl, SEND);

    expect(rowOf(ctl, tx.id).private).toStrictEqual({ status: "offered" });
    await timers.fire(POLL);
    expect(w.relay.statuses[0]?.relay).toBeUndefined();
    expect(w.primary.sent).toHaveLength(0);
  });

  it("nonce-too-low fails durably while already-known is accepted", async () => {
    const low = world({ gateway: true });
    const lb = await low.boot();
    low.relay.send = "nonce-low";
    await expect(send(lb.ctl, SEND)).rejects.toThrow(/nonce too low/);
    const [failed] = Object.values(lb.ctl.getState().txs);
    expect(failed?.state).toBe("failed");
    expect(failed?.raw).toBeUndefined();

    const known = world({ gateway: true });
    const kb = await known.boot();
    known.relay.send = "already-known";
    const tx = await send(kb.ctl, SEND);
    expect(rowOf(kb.ctl, tx.id).private).toStrictEqual({ status: "offered", relay: "flashbots" });
  });

  it("a native max send resolves the balance and hits only the private relay", async () => {
    const w = world({ gateway: true });
    w.primary.balance = 1_000_000n;
    w.independent.balance = 1_000_000n;
    const { ctl } = await w.boot();

    const tx = await send(ctl, { ...SEND, amount: "max" });

    expect(tx.state).toBe("submitted");
    expect(rowOf(ctl, tx.id).private?.status).toBe("offered");
    expect(w.relay.sent).toHaveLength(1);
    expect(w.primary.sent).toHaveLength(0);
    const [request] = w.signed;
    if (request?.kind !== "evm.transaction" || request.tx.type !== "eip1559") {
      throw new Error("expected an eip1559 transaction");
    }
    const fee = BigInt(request.tx.gas) * BigInt(request.tx.maxFeePerGas);
    expect(BigInt(request.tx.value ?? "0x0") + fee).toBe(1_000_000n);
  });

  it("replacements default private and hit the private relay, not the public node", async () => {
    const w = world({ gateway: true });
    const { ctl } = await w.boot();
    const original = await send(ctl, SEND);
    const relaySends = w.relay.sent.length;

    const replacement = await replaceVia(ctl, original.id, "speed-up", VERIFY);

    expect(rowOf(ctl, replacement.id).private?.status).toBe("offered");
    expect(w.relay.sent).toHaveLength(relaySends + 1);
    expect(w.primary.sent).toHaveLength(0);
  });

  it("a private speed-up with a custom fee signs that fee and hits only the relay", async () => {
    const w = world({ gateway: true });
    const { ctl } = await w.boot();
    const original = await send(ctl, SEND);
    const relaySends = w.relay.sent.length;
    const fee = { maxFeePerGas: 100n, maxPriorityFeePerGas: 10n };

    const replacement = await replaceVia(ctl, original.id, "speed-up", VERIFY, {
      fee,
      broadcast: "private",
    });

    expect(rowOf(ctl, replacement.id).private?.status).toBe("offered");
    expect(w.relay.sent).toHaveLength(relaySends + 1);
    expect(w.primary.sent).toHaveLength(0);
    const [, request] = w.signed;
    if (request?.kind !== "evm.transaction" || request.tx.type !== "eip1559") {
      throw new Error("expected an eip1559 transaction");
    }
    expect(BigInt(request.tx.maxFeePerGas)).toBe(fee.maxFeePerGas);
    expect(BigInt(request.tx.maxPriorityFeePerGas)).toBe(fee.maxPriorityFeePerGas);
  });

  it("a cancel defaults private while an explicit public cancel uses the public node", async () => {
    const w = world({ gateway: true });
    const { ctl } = await w.boot();
    const forCancel = await send(ctl, SEND);
    const cancelled = await replaceVia(ctl, forCancel.id, "cancel", VERIFY);
    expect(rowOf(ctl, cancelled.id).private?.status).toBe("offered");
    expect(w.primary.sent).toHaveLength(0);

    const forPublic = await send(ctl, { ...SEND, amount: 2n });
    const pub = await replaceVia(ctl, forPublic.id, "cancel", VERIFY, { broadcast: "public" });
    expect(rowOf(ctl, pub.id).private).toBeUndefined();
    expect(w.primary.sent).toHaveLength(1);
  });

  it("a private cancel pair expires both rows and frees the nonce", async () => {
    const w = world({ gateway: true });
    const { ctl, timers } = await w.boot();
    const original = await send(ctl, SEND);
    const cancel = await replaceVia(ctl, original.id, "cancel", VERIFY);
    const originalHash = hashOf(original);
    const cancelHash = hashOf(cancel);
    w.relay.statusFor = (hash) =>
      hash === originalHash ? "cancelled" : hash === cancelHash ? "unknown" : "unknown";
    w.clock.t += PRIVATE_EXPIRY_MS + 1;

    await timers.fire(POLL);
    await flush();

    expect(rowOf(ctl, original.id).private?.status).toBe("expired");
    expect(rowOf(ctl, cancel.id).private?.status).toBe("expired");
    const next = await send(ctl, { ...SEND, amount: 2n });
    expect(next.nonce).toBe(original.nonce);
    expect(w.primary.sent).toHaveLength(0);
  });

  it("a private replacement is refused when the gateway no longer advertises private", async () => {
    const w = world({ gateway: true });
    const first = await w.boot();
    const tx = await send(first.ctl, SEND);
    first.ctl.lock();
    w.advertisePrivate(false);
    const second = await w.boot();

    await expect(replaceVia(second.ctl, tx.id, "speed-up", VERIFY)).rejects.toBeInstanceOf(
      PrivateBroadcastUnavailableError,
    );
    expect(w.primary.sent).toHaveLength(0);
  });

  it("refuses private sends without a relay, without private service, or off mainnet", async () => {
    const no = world();
    const nb = await no.boot();
    await expect(send(nb.ctl, SEND)).rejects.toBeInstanceOf(PrivateBroadcastUnavailableError);

    const un = world({ gateway: true, private: false });
    const ub = await un.boot();
    await expect(send(ub.ctl, SEND)).rejects.toBeInstanceOf(PrivateBroadcastUnavailableError);

    const w = world({ gateway: true });
    const { ctl } = await w.boot();
    await expect(send(ctl, { ...SEND, network: "eip155:8453" })).rejects.toThrow(
      /Ethereum mainnet only/,
    );
  });

  it("private broadcast is refused on Solana and Bitcoin sends", async () => {
    const w = world({ gateway: true });
    const { ctl } = await w.boot();

    await expect(
      ctl.prepareSend(
        {
          ...PREPARE_SEND,
          network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
          broadcast: "private",
        },
        "req-solana",
      ),
    ).rejects.toThrow(/Ethereum mainnet only/);
    await expect(
      ctl.prepareSend(
        {
          ...PREPARE_SEND,
          network: "bip122:000000000019d6689c085ae165831e93",
          broadcast: "private",
        },
        "req-bitcoin",
      ),
    ).rejects.toThrow(/Ethereum mainnet only/);
  });

  it("a broadcast channel is refused on typed-data signing", async () => {
    const w = world({ gateway: true });
    const { ctl } = await w.boot();
    const requests = await requestsFor(ctl);

    await expect(
      requests.prepare({
        method: "evm-sign",
        account: ACCOUNT,
        network: "eip155:1",
        request: {
          kind: "evm.typed-data",
          network: "eip155:1",
          account: ACCOUNT,
          typedData: "{}",
        },
        broadcast: "private",
      }),
    ).rejects.toThrow(/only valid on a transaction/);
  });

  it("defaultBroadcast applies on mainnet only and an explicit public choice wins", async () => {
    const w = world({ gateway: true });
    const { ctl } = await w.boot(() => "private");
    const requests = await requestsFor(ctl);

    const mainnet = await requests.prepare({ method: "send", ...PREPARE_SEND });
    expect(mainnet.broadcast).toBe("private");
    const arbitrum = await requests.prepare({
      method: "send",
      ...PREPARE_SEND,
      network: "eip155:42161",
    });
    expect(arbitrum.broadcast).toBe("public");
    const explicit = await requests.prepare({
      method: "send",
      ...PREPARE_SEND,
      broadcast: "public",
    });
    expect(explicit.broadcast).toBe("public");
    expect(w.primary.sent).toHaveLength(0);
  });

  it("a persisted signed private row recovers offered, re-holds its nonce, and polls the relay", async () => {
    const w = world({ gateway: true });
    const first = await w.boot();
    const tx = await send(first.ctl, SEND);
    const persisted = await persistedTxSure(w.backing, tx.id);
    writePersistedTx(w.backing, tx.id, { ...persisted, state: "signed" });
    first.ctl.lock();

    const second = await w.boot();

    const row = rowOf(second.ctl, tx.id);
    expect(row.state).toBe("submitted");
    expect(row.private?.status).toBe("offered");
    const next = await send(second.ctl, { ...SEND, amount: 2n });
    expect(next.nonce).toBe(tx.nonce + 1);
    await second.timers.fire(POLL);
    expect(w.relay.statuses.length).toBeGreaterThan(0);
    expect(w.primary.sent).toHaveLength(0);
  });

  it("a restart while the relay send is in flight recovers the signed row and its nonce", async () => {
    const w = world({ gateway: true });
    const first = await w.boot();
    w.armSendGate();
    const sending = send(first.ctl, SEND);
    void sending.catch(() => undefined);
    await until(() => w.relay.sent.length === 1, "the relay send");
    const [inflight] = Object.values(first.ctl.getState().txs);
    expect(inflight?.state).toBe("signed");
    expect(inflight?.private?.status).toBe("offered");

    first.ctl.lock();
    const second = await w.boot();

    const recovered = rowOf(second.ctl, inflight?.id ?? "");
    expect(recovered.state).toBe("submitted");
    expect(recovered.private?.status).toBe("offered");
    w.releaseSendGate();
    await sending;
    const next = await send(second.ctl, { ...SEND, amount: 2n });
    expect(next.nonce).toBe(inflight?.nonce === undefined ? -1 : inflight.nonce + 1);
    expect(w.primary.sent).toHaveLength(0);
  });

  it("a malformed persisted private record decodes expired and is never publicly rebroadcast", async () => {
    const w = world({ gateway: true });
    const first = await w.boot();
    const tx = await send(first.ctl, SEND);
    const persisted = await persistedTxSure(w.backing, tx.id);
    writePersistedTx(w.backing, tx.id, { ...persisted, private: "hostile" });
    first.ctl.lock();

    const second = await w.boot();

    expect(rowOf(second.ctl, tx.id).private).toStrictEqual({ status: "expired" });
    w.clock.t += STUCK_AFTER_MS + PRIVATE_EXPIRY_MS;
    await polls(second.timers, 3);
    expect(w.primary.sent).toHaveLength(0);
    expect(rowOf(second.ctl, tx.id).state).toBe("submitted");
  });

  it("restart re-holds an offered row while an expired row holds nothing", async () => {
    const w = world({ gateway: true });
    const first = await w.boot();
    const tx = await send(first.ctl, SEND);
    first.ctl.lock();

    const second = await w.boot();
    const next = await send(second.ctl, { ...SEND, amount: 2n });
    expect(next.nonce).toBe(tx.nonce + 1);

    w.relay.status = "failed";
    await second.timers.fire(POLL);
    expect(rowOf(second.ctl, tx.id).private?.status).toBe("expired");
    second.ctl.lock();

    const third = await w.boot();
    const thirdNext = await send(third.ctl, { ...SEND, amount: 3n });
    expect(thirdNext.nonce).toBe(tx.nonce);
    expect(w.primary.sent).toHaveLength(0);
  });

  it("time alone never makes a private row terminal", async () => {
    const w = world({ gateway: true });
    const { ctl, timers } = await w.boot();
    const tx = await send(ctl, SEND);
    w.clock.t += STUCK_AFTER_MS + PRIVATE_EXPIRY_MS + 86_400_000;

    await polls(timers, 3);

    const row = rowOf(ctl, tx.id);
    expect(row.state).toBe("submitted");
    expect(row.private?.status).toBe("offered");
    expect(row.stuck).toBe(true);
    expect(w.primary.sent).toHaveLength(0);
  });
});
