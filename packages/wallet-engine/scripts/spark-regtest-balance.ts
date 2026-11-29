#!/usr/bin/env bun
/// <reference types="node" />
// Prints the dedicated regtest funder account-0 balance as one number after claiming pending
// returns. The mnemonic is never logged; below the minimum the faucet instructions carry only the
// public spark address.
import { encodeSparkAddress } from "@qntx/spark";

import { funderClient, regtestSeed } from "../tests/spark-hosted-support.ts";

const MIN_BALANCE_SATS = 50_000;

const funder = await funderClient(regtestSeed(), 0);
const balance = await funder.client.balance();
const address = encodeSparkAddress({ network: "regtest", identityPublicKey: funder.identity });
console.log(balance);
funder.client.close();
funder.signer.dispose();
if (balance < MIN_BALANCE_SATS) {
  console.error(
    `hosted balance ${balance} sats is below ${MIN_BALANCE_SATS} — top up via ` +
      `https://app.lightspark.com/regtest-faucet (account 0 address: ${address})`,
  );
  process.exit(1);
}
