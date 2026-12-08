/**
 * The per-isolate memo is bounded and expiring: overflow evicts insertion order, expiry is strict
 * at the TTL boundary, and setting a key again refreshes both its position and its lifetime.
 */
import { describe, expect, it } from "vite-plus/test";

import { memo } from "../src/providers/memo.ts";

describe("memo", () => {
  it("evicts the oldest entry beyond its bound", () => {
    const m = memo<number>(3, 1000, () => 0);
    for (const key of ["a", "b", "c", "d"]) {
      m.set(key, key.length);
    }
    expect(m.get("a")).toBeUndefined();
    expect(m.get("b")).toBe(1);
    expect(m.get("c")).toBe(1);
    expect(m.get("d")).toBe(1);
  });

  it("expires an entry exactly at its ttl", () => {
    let clock = 100;
    const m = memo<number>(10, 1000, () => clock);
    m.set("a", 1);
    clock += 999;
    expect(m.get("a")).toBe(1);
    clock += 1;
    expect(m.get("a")).toBeUndefined();
  });

  it("re-setting a key refreshes its position and expiry", () => {
    let clock = 0;
    const m = memo<number>(2, 1000, () => clock);
    m.set("a", 1);
    m.set("b", 2);
    clock = 500;
    m.set("a", 3);
    m.set("c", 4);
    expect(m.get("b")).toBeUndefined();
    expect(m.get("a")).toBe(3);
    clock = 1499;
    expect(m.get("a")).toBe(3);
    clock = 1500;
    expect(m.get("a")).toBeUndefined();
  });
});
