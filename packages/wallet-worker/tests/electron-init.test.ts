import { describe, expect, it } from "vite-plus/test";

import { isElectronKernelInit } from "../src/shared.ts";

const VALID = { t: "init", idleMinutes: 15, dir: "/tmp/qntx-wallet" };

describe("isElectronKernelInit", () => {
  it("accepts the valid init for each idle choice", () => {
    for (const idleMinutes of [5, 15, 60] as const) {
      expect(isElectronKernelInit({ ...VALID, idleMinutes })).toBe(true);
    }
  });

  it.each([
    ["an extra key", { ...VALID, extra: true }],
    ["a missing dir", { t: "init", idleMinutes: 15 }],
    ["a missing idleMinutes", { t: "init", dir: "/tmp/qntx-wallet" }],
    ["a missing t", { idleMinutes: 15, dir: "/tmp/qntx-wallet" }],
    ["a wrong t", { ...VALID, t: "start" }],
    ["a bad idle", { ...VALID, idleMinutes: 30 }],
    ["a non-string dir", { ...VALID, dir: 42 }],
    ["an empty dir", { ...VALID, dir: "" }],
    ["an array", []],
    ["null", null],
    ["a string", "init"],
    ["a class instance", new (class {})()],
  ])("rejects %s", (_name, value) => {
    expect(isElectronKernelInit(value)).toBe(false);
  });
});
