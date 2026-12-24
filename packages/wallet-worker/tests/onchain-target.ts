import { concatBytes } from "@noble/hashes/utils.js";
import { Transaction } from "@scure/btc-signer";

import type { SigningTarget } from "@qntx/wallet/protocol";

export const onchainTarget = (
  script: Uint8Array,
  outputSats: number,
  inputSats: number,
): SigningTarget => {
  const tx = new Transaction({ allowUnknownOutputs: true });
  tx.addInput({ txid: new Uint8Array(32).fill(3), index: 0 });
  tx.addOutput({ script, amount: BigInt(outputSats) });
  return {
    transaction: tx.toBytes(),
    inputIndex: 0,
    prevouts: [
      {
        script: concatBytes(Uint8Array.of(0x51, 0x20), new Uint8Array(32).fill(5)),
        amount: inputSats,
      },
    ],
  };
};
