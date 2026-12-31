import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import * as AbiFunction from "ox/AbiFunction";
import { describe, expect, it } from "vite-plus/test";

import { ACROSS_SPOKEPOOLS, ACROSS_WRAPPED_NATIVE, decodeAcross } from "../src/evm/across.ts";
import { decodeEvm } from "../src/evm/decode.ts";
import type { EvmTransaction } from "../src/index.ts";

const vectors = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "../../../vectors/chains/evm-across.json"), "utf8"),
) as {
  name: string;
  network: string;
  vectors: Array<{
    name: string;
    signer: string;
    tx: { to: string; value: string; data: string };
    expect: {
      summary: string;
      verifiability: string;
      outflows: unknown[];
      minimumReceived: unknown[];
      bridge: unknown;
    };
  }>;
};

const txReq = (tx: EvmTransaction, network: string) => ({
  kind: "evm.transaction" as const,
  network,
  account: { kind: "hd" as const, walletId: "w", groupIndex: 0, template: "evm" },
  tx,
});

const [dep, dv3] = vectors.vectors;

describe("across decode", () => {
  it.each(vectors.vectors.map((v) => [v.name, v] as const))(
    "%s decodes to the expected intent",
    (_name, v) => {
      const intent = decodeEvm(txReq(v.tx as unknown as EvmTransaction, vectors.network), v.signer);
      expect(intent.summary).toBe(v.expect.summary);
      expect(intent.verifiability).toBe(v.expect.verifiability);
      expect(intent.outflows).toStrictEqual(v.expect.outflows);
      expect(intent.minimumReceived).toStrictEqual(v.expect.minimumReceived);
      expect(intent.bridge).toStrictEqual(v.expect.bridge);
    },
  );

  const mutate = (tx: { to: string; value: string; data: string }, data: string) => ({
    ...tx,
    data,
  });

  it("a deposit carrying a message is not recognised", () => {
    const data = `${dep!.tx.data.slice(0, -2)}01`; // non-empty message length tail won't match
    const intent = decodeEvm(
      txReq(mutate(dep!.tx, data) as unknown as EvmTransaction, "eip155:1"),
      dep!.signer,
    );
    expect(intent.summary).not.toBe("bridge");
  });

  it("a non-EVM bytes32 recipient is not recognised", () => {
    // Swap the left-padded recipient for one with nonzero high bytes.
    const data = dep!.tx.data.replace(
      "00000000000000000000000074a67657afabb38fdc033d1f06c5cae11449ccda",
      "00000000000000000000000174a67657afabb38fdc033d1f06c5cae11449ccda",
    );
    const intent = decodeEvm(
      txReq(mutate(dep!.tx, data) as unknown as EvmTransaction, "eip155:1"),
      dep!.signer,
    );
    expect(intent.summary).not.toBe("bridge");
  });

  it("a call to another chain's SpokePool is not recognised", () => {
    const tx = { ...dep!.tx, to: "0x6f26Bf09B1C792e3228e5467807a900A503c0281" };
    const intent = decodeEvm(txReq(tx as unknown as EvmTransaction, "eip155:1"), dep!.signer);
    expect(intent.summary).not.toBe("bridge");
  });

  it("a call to the SpokePool on a non-registered chain is not recognised", () => {
    const intent = decodeEvm(txReq(dep!.tx as unknown as EvmTransaction, "eip155:5"), dep!.signer);
    expect(intent.summary).not.toBe("bridge");
  });

  it("non-canonical calldata is not recognised", () => {
    // Flip one byte inside an argument word — the args no longer re-encode to the same prefix.
    const data = `${dep!.tx.data.slice(0, -20)}ff${dep!.tx.data.slice(-18)}`;
    const intent = decodeEvm(
      txReq(mutate(dep!.tx, data) as unknown as EvmTransaction, "eip155:1"),
      dep!.signer,
    );
    expect(intent.summary).not.toBe("bridge");
  });

  it("an ERC-20 deposit that also carries native value is not recognised", () => {
    const tx = { ...dep!.tx, value: "0x1" };
    const intent = decodeEvm(txReq(tx as unknown as EvmTransaction, "eip155:1"), dep!.signer);
    expect(intent.summary).not.toBe("bridge");
  });

  it("a native deposit whose value differs from inputAmount is not recognised", () => {
    const tx = { ...dv3!.tx, value: `0x${(BigInt(dv3!.tx.value) + 1n).toString(16)}` };
    const intent = decodeEvm(txReq(tx as unknown as EvmTransaction, "eip155:1"), dv3!.signer);
    expect(intent.summary).not.toBe("bridge");
  });

  it("the v3 vector decodes the depositor as recipient too", () => {
    const intent = decodeEvm(txReq(dv3!.tx as unknown as EvmTransaction, "eip155:1"), dv3!.signer);
    expect(intent.bridge).toStrictEqual(dv3!.expect.bridge);
  });

  it("decodes Base Sepolia SpokePool deposits and rejects unknown wrapped native tokens", () => {
    const baseSepoliaPool = "0x82B564983aE7274c86695917BBf8C99ECb6F0F8F";
    const baseSepoliaWeth = "0x4200000000000000000000000000000000000006";
    const sepoliaWeth = "0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14";
    const depositor = "0xCfaE4ADe5Ae06D1730520809c8c3DB9f6c7Fe7E1";
    const relayer = "0xFD03AbCAdaF3F930fA4E37Eb2f6ea3A44a41b7F0";
    const pad32 = (addr: string): `0x${string}` => `0x${addr.slice(2).padStart(64, "0")}`;
    const depositFn = AbiFunction.from(
      "function deposit(bytes32 depositor, bytes32 recipient, bytes32 inputToken, bytes32 outputToken, uint256 inputAmount, uint256 outputAmount, uint256 destinationChainId, bytes32 exclusiveRelayer, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityParameter, bytes message)",
    );
    const data = AbiFunction.encodeData(depositFn, [
      pad32(depositor),
      pad32(depositor),
      pad32(baseSepoliaWeth),
      pad32(sepoliaWeth),
      10_000n,
      9900n,
      11155111n,
      pad32(relayer),
      100,
      3700,
      0,
      "0x",
    ]);
    expect(ACROSS_SPOKEPOOLS[84532]).toBe(baseSepoliaPool);
    expect(ACROSS_WRAPPED_NATIVE[84532]).toBe(baseSepoliaWeth);
    expect(decodeAcross(84532, { to: baseSepoliaPool, data, value: 10_000n })).toMatchObject({
      outflows: [{ to: baseSepoliaPool, amount: { asset: "native", amount: "10000" } }],
      minimumReceived: [{ to: depositor, amount: { asset: sepoliaWeth, amount: "9900" } }],
      bridge: {
        destinationNetwork: "eip155:11155111",
        fillDeadline: 3700,
        refundTo: depositor,
      },
    });
    const unknownToken = "0x000000000000000000000000000000000000dEaD";
    const badData = AbiFunction.encodeData(depositFn, [
      pad32(depositor),
      pad32(depositor),
      pad32(unknownToken),
      pad32(sepoliaWeth),
      10_000n,
      9900n,
      11155111n,
      pad32(relayer),
      100,
      3700,
      0,
      "0x",
    ]);
    expect(
      decodeAcross(84532, { to: baseSepoliaPool, data: badData, value: 10_000n }),
    ).toBeUndefined();
  });
});
