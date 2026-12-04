import { describe, expect, it } from "vite-plus/test";

import type { Ed25519Task } from "@qntx/wallet-chains";

import { taskPrice } from "../src/modules/card/backend.ts";
import { priceOf } from "../src/modules/card/budget.ts";

const edTask = (bytes: number): Ed25519Task => ({
  scheme: "ed25519",
  path: [0x8000002c, 0x800001f5, 0x80000000, 0x80000000],
  publicKey: new Uint8Array(32),
  message: new Uint8Array(bytes),
});

describe("card signing prices", () => {
  it("prices an ed25519 task as begin + (chunks − 1)·update + finish", () => {
    expect(taskPrice(edTask(0))).toBe(priceOf("ed25519-begin") + priceOf("ed25519-finish"));
    expect(taskPrice(edTask(172))).toBe(592 + 693);
    expect(taskPrice(edTask(173))).toBe(592 + 64 + 693);
    expect(taskPrice(edTask(409))).toBe(592 + 2 * 64 + 693);
  });
});
