/// <reference types="node" />
import { describe, expect, it } from "vite-plus/test";

import {
  activeIgnoreIds,
  AUDITS,
  expiredIgnoreFindings,
  isValidIsoDate,
  todayUtc,
} from "./audit.ts";
import type { AuditTarget } from "./audit.ts";

describe("isValidIsoDate", () => {
  it("accepts real YYYY-MM-DD dates", () => {
    expect(isValidIsoDate("2026-12-31")).toBe(true);
    expect(isValidIsoDate("2027-01-02")).toBe(true);
    expect(isValidIsoDate("2028-02-29")).toBe(true);
  });

  it("rejects malformed or non-existent calendar dates", () => {
    expect(isValidIsoDate("")).toBe(false);
    expect(isValidIsoDate("2027-1-2")).toBe(false);
    expect(isValidIsoDate("2027-02-29")).toBe(false);
    expect(isValidIsoDate("2027-02-30")).toBe(false);
    expect(isValidIsoDate("2027-13-01")).toBe(false);
    expect(isValidIsoDate("2027-01-02T00:00:00Z")).toBe(false);
  });
});

describe("todayUtc", () => {
  it("formats the UTC calendar date as YYYY-MM-DD", () => {
    expect(todayUtc(new Date("2027-01-02T23:59:59.999Z"))).toBe("2027-01-02");
    expect(todayUtc(new Date("2027-01-03T00:00:00.000Z"))).toBe("2027-01-03");
  });
});

describe("expiredIgnoreFindings and activeIgnoreIds", () => {
  const sample: ReadonlyArray<AuditTarget> = [
    {
      dir: ".",
      ignore: [
        { id: "GHSA-perm-0000-0000", reason: "no upstream fix" },
        { id: "GHSA-temp-1111-1111", expires: "2027-01-02", reason: "cooldown until 2027-01-01" },
        { id: "GHSA-bad0-2222-2222", expires: "2027-02-30", reason: "bad date" },
      ],
    },
  ];

  it("keeps permanent and unexpired ignores active and flags malformed dates", () => {
    const findings = expiredIgnoreFindings(sample, "2026-12-31");
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain("GHSA-bad0-2222-2222");
    expect(findings[0]).toContain("bun.lock");
    expect(activeIgnoreIds(sample[0]!, "2026-12-31")).toStrictEqual([
      "GHSA-perm-0000-0000",
      "GHSA-temp-1111-1111",
    ]);
  });

  it("treats the expiry date as inclusive", () => {
    const target: AuditTarget = {
      dir: "apps/harness",
      ignore: [{ id: "GHSA-temp-1111-1111", expires: "2027-01-02", reason: "wait for cooldown" }],
    };
    expect(expiredIgnoreFindings([target], "2027-01-02")).toStrictEqual([]);
    expect(activeIgnoreIds(target, "2027-01-02")).toStrictEqual(["GHSA-temp-1111-1111"]);
  });

  it("reports and deactivates ignores once the expiry date passes", () => {
    const target: AuditTarget = {
      dir: "apps/harness",
      ignore: [{ id: "GHSA-temp-1111-1111", expires: "2027-01-02", reason: "wait for cooldown" }],
    };
    const findings = expiredIgnoreFindings([target], "2027-01-03");
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain("apps/harness/bun.lock");
    expect(findings[0]).toContain("GHSA-temp-1111-1111");
    expect(findings[0]).toContain("2027-01-02");
    expect(findings[0]).toContain("wait for cooldown");
    expect(activeIgnoreIds(target, "2027-01-03")).toStrictEqual([]);
  });

  it("fails closed when the evaluation date itself is invalid", () => {
    expect(expiredIgnoreFindings(sample, "invalid")).toHaveLength(1);
    expect(activeIgnoreIds(sample[0]!, "invalid")).toStrictEqual([]);
  });
});

describe("AUDITS", () => {
  it("has no expired entries on 2026-12-31 or 2027-01-02 and expires all five temporary ignores on 2027-01-03", () => {
    expect(expiredIgnoreFindings(AUDITS, "2026-12-31")).toStrictEqual([]);
    expect(expiredIgnoreFindings(AUDITS, "2027-01-02")).toStrictEqual([]);
    const expired = expiredIgnoreFindings(AUDITS, "2027-01-03");
    expect(expired).toHaveLength(5);
    expect(expired.some((line) => line.startsWith("bun.lock: GHSA-69rp-mmxg-f33g"))).toBe(true);
    expect(expired.some((line) => line.startsWith("bun.lock: GHSA-p9q2-3w37-w9wr"))).toBe(true);
    expect(
      expired.some((line) => line.startsWith("apps/harness/bun.lock: GHSA-69rp-mmxg-f33g")),
    ).toBe(true);
    expect(
      expired.some((line) => line.startsWith("apps/harness/bun.lock: GHSA-p9q2-3w37-w9wr")),
    ).toBe(true);
    expect(
      expired.some((line) => line.startsWith("apps/harness/bun.lock: GHSA-w4g8-mp59-hhc3")),
    ).toBe(true);
  });
});
