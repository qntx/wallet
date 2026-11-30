import { describe, expect, it } from "vite-plus/test";

import { freshModel, stubUpstream } from "./gateway-capacity/upstream.ts";

describe("gateway capacity upstream stub", () => {
  it("serves Solana JSON-RPC through the drpc solana path", async () => {
    const stub = stubUpstream(freshModel(), new Map([["https://lb.drpc.live/solana", "drpc"]]), "");
    const res = await stub.fetch("https://lb.drpc.live/solana", {
      method: "POST",
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getLatestBlockhash",
        params: [],
      }),
    });
    const body = (await res.json()) as { result?: { value?: { blockhash?: unknown } } };
    expect(res.status).toBe(200);
    expect(body.result?.value?.blockhash).toBeTypeOf("string");
  });
});
