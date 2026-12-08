import { describe, expect, it } from "vite-plus/test";

import { gatewayRiskScan } from "../src/requests/risk-scan-gateway.ts";
import { addServiceRisk, scanRisk } from "../src/requests/risk-scan.ts";
import type { RiskScanOutcome } from "../src/requests/risk-scan.ts";
import type { RiskFinding } from "../src/requests/risk.ts";

const subject = {
  kind: "evm" as const,
  from: "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045",
  to: "0x000000000000000000000000000000000000dEaD",
  value: "1",
  data: "0x",
};

const realTimer = (ms: number, fn: () => unknown) => {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
};

const scanWith = (answer: (input: unknown) => Promise<Response> | Response) => {
  const calls: unknown[] = [];
  const scanner = gatewayRiskScan({
    gateway: {
      url: "https://gateway.test/edge/",
      fetch: async (input) => {
        calls.push(input);
        return answer(input);
      },
    },
    setTimer: realTimer,
    withinBound: () => true,
  });
  const scan = async (
    network: string,
    input: Parameters<NonNullable<ReturnType<typeof scanner>>>[0],
  ) => {
    const selected = scanner(network);
    if (selected === undefined) {
      throw new Error("test scanner missing");
    }
    return selected(input);
  };
  return { scan, calls };
};

describe("scanRisk", () => {
  it("maps malicious and flagged to dangers, suspicious to a warning, deduped by code", () => {
    const outcome: RiskScanOutcome = {
      status: "checked",
      provider: "goplus",
      findings: [
        { code: "suspicious", classification: "a" },
        { code: "malicious", classification: "b" },
        { code: "flagged-address", classification: "c" },
        { code: "malicious", classification: "d" },
      ],
    };
    expect(scanRisk(outcome)).toStrictEqual([
      { code: "risk-service-malicious", level: "danger" },
      { code: "risk-service-flagged-address", level: "danger" },
      { code: "risk-service-suspicious", level: "warning" },
    ]);
  });

  it("a clean scan adds nothing", () => {
    expect(scanRisk({ status: "checked", provider: "goplus", findings: [] })).toStrictEqual([]);
  });

  it.each(["unavailable", "timeout", "malformed"] as const)(
    "a %s scan warns risk-unchecked",
    (reason) => {
      expect(scanRisk({ status: "unchecked", reason })).toStrictEqual([
        { code: "risk-unchecked", level: "warning" },
      ]);
    },
  );

  it("an unsupported subject adds no finding", () => {
    expect(scanRisk({ status: "unchecked", reason: "unsupported" })).toStrictEqual([]);
  });
});

describe("addServiceRisk", () => {
  it("appends service codes danger-first without touching the local order", () => {
    const local: RiskFinding[] = [
      { code: "first-recipient", level: "warning" },
      { code: "phishing-origin", level: "danger" },
    ];
    const merged = addServiceRisk(local, [
      { code: "risk-service-suspicious", level: "warning" },
      { code: "risk-service-malicious", level: "danger" },
    ]);
    expect(merged).toStrictEqual([
      { code: "first-recipient", level: "warning" },
      { code: "phishing-origin", level: "danger" },
      { code: "risk-service-malicious", level: "danger" },
      { code: "risk-service-suspicious", level: "warning" },
    ]);
  });

  it("keeps a service code already present and drops non-service entries", () => {
    const local: RiskFinding[] = [{ code: "risk-service-malicious", level: "danger" }];
    expect(
      addServiceRisk(local, [
        { code: "risk-service-malicious", level: "danger" },
        { code: "phishing-origin", level: "danger" },
      ]),
    ).toStrictEqual(local);
  });
});

describe("gatewayRiskScan", () => {
  it("posts the exact subject to the risk path and returns a checked outcome", async () => {
    const { scan, calls } = scanWith(() =>
      Response.json({
        provider: "goplus",
        findings: [{ code: "malicious", classification: "drainer", address: "0x0" }],
      }),
    );
    const outcome = await scan("eip155:1", subject);
    expect(String(calls[0])).toBe("https://gateway.test/edge/v1/risk/transaction/eip155:1");
    expect(outcome).toStrictEqual({
      status: "checked",
      provider: "goplus",
      findings: [{ code: "malicious", classification: "drainer", address: "0x0" }],
    });
  });

  it.each([
    ["unsupported", { error: "unsupported" }],
    ["unknown-network", { error: "unknown-network" }],
  ])("a 404 %s is unchecked unsupported", async (_label, body) => {
    const { scan } = scanWith(() => Response.json(body, { status: 404 }));
    await expect(scan("eip155:1", subject)).resolves.toStrictEqual({
      status: "unchecked",
      reason: "unsupported",
    });
  });

  it.each([
    ["a 503", () => new Response("down", { status: 503 })],
    [
      "a transport error",
      () => {
        throw new TypeError("reset");
      },
    ],
    ["a junk body at 200", () => new Response("<html>")],
    [
      "an oversized answer",
      () => new Response(" ", { headers: { "content-length": String(128 * 1024) } }),
    ],
    [
      "seventeen findings",
      () =>
        Response.json({
          provider: "goplus",
          findings: Array.from({ length: 17 }, () => ({ code: "malicious", classification: "x" })),
        }),
    ],
    [
      "an unknown finding code",
      () =>
        Response.json({ provider: "goplus", findings: [{ code: "evil", classification: "x" }] }),
    ],
  ])("reports %s without throwing", async (_label, answer) => {
    const { scan } = scanWith(answer);
    const outcome = await scan("eip155:1", subject);
    expect(outcome.status).toBe("unchecked");
  });

  it("junk at 200 is malformed, a 503 unavailable", async () => {
    const junk = scanWith(() => new Response("<html>"));
    await expect(junk.scan("eip155:1", subject)).resolves.toStrictEqual({
      status: "unchecked",
      reason: "malformed",
    });
    const down = scanWith(() => new Response("down", { status: 503 }));
    await expect(down.scan("eip155:1", subject)).resolves.toStrictEqual({
      status: "unchecked",
      reason: "unavailable",
    });
  });

  it("an answer over the timeout is a timeout", async () => {
    // The timer seam is the engine's: fire it early so the test does not wait five real seconds.
    const fastTimer = (_ms: number, fn: () => unknown) => {
      const t = setTimeout(fn, 10);
      return () => clearTimeout(t);
    };
    const slow = gatewayRiskScan({
      gateway: {
        url: "https://gateway.test",
        // oxlint-disable-next-line typescript/promise-function-async -- hangs by design
        fetch: () => new Promise<Response>(() => {}),
      },
      setTimer: fastTimer,
      withinBound: () => true,
    });
    await expect(slow("eip155:1")?.(subject)).resolves.toStrictEqual({
      status: "unchecked",
      reason: "timeout",
    });
  });

  it("unsafe classification text is emptied, not dropped", async () => {
    const { scan } = scanWith(() =>
      Response.json({
        provider: "goplus",
        findings: [{ code: "suspicious", classification: "evil‍​ text" }],
      }),
    );
    const outcome = await scan("eip155:1", subject);
    expect(outcome).toStrictEqual({
      status: "checked",
      provider: "goplus",
      findings: [{ code: "suspicious", classification: "" }],
    });
  });
});
