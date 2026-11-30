#!/usr/bin/env bun
/// <reference types="node" />
// oxlint-disable eslint/no-await-in-loop -- funder cleanup is deliberately sequential
// Prints the dedicated regtest funder account-0 balance as one number after claiming pending
// returns. The mnemonic is never logged; below the minimum the faucet instructions carry only the
// public spark address.
import { encodeSparkAddress } from "@qntx/spark";

import { esploraRawTx, funderClient, regtestSeed } from "../tests/spark-hosted-support.ts";

const MIN_BALANCE_SATS = 50_000;

// Diagnostic helpers report on console.log; this script's stdout contract is the balance line only.
console.log = (...data: unknown[]) => {
  console.error(...data);
};

const seed = regtestSeed();
const funder = await funderClient(seed, 0);
const reportFailure = (label: string, error: unknown): void => {
  console.error(`${label} failed:`, error instanceof Error ? error.message : error);
};

const balance = await (async (): Promise<number> => {
  try {
    for (let account = 1; account <= 7; account += 1) {
      let returning: Awaited<ReturnType<typeof funderClient>> | undefined;
      try {
        returning = await funderClient(seed, account);
        try {
          await returning.client.transfers.claimPending();
          const accountBalance = await returning.client.balance();
          if (accountBalance > 0) {
            await returning.client.transfers.send({
              receiver: funder.identity,
              amountSats: accountBalance,
            });
          }
          console.error(`returned ${accountBalance} sats from funder account ${account}`);
        } catch (error) {
          reportFailure(`return funder account ${account}`, error);
        }
      } catch (error) {
        reportFailure(`open funder account ${account}`, error);
      } finally {
        returning?.client.close();
        returning?.signer.dispose();
      }
    }

    let utxos: Awaited<ReturnType<typeof funder.client.deposits.staticUtxos>> = [];
    try {
      utxos = await funder.client.deposits.staticUtxos();
    } catch (error) {
      reportFailure("list returned static deposits", error);
    }
    for (const utxo of utxos) {
      try {
        const claim = await funder.client.deposits.claimStatic({
          txid: utxo.txid,
          vout: utxo.vout,
          maxFeeSats: 5000,
          rawTx: await esploraRawTx(utxo.txid),
        });
        console.error(
          `claimed returned static deposit ${utxo.txid}:${utxo.vout} ` +
            `credit ${claim.creditAmountSats} fee ${claim.feeSats}`,
        );
      } catch (error) {
        reportFailure(`claim returned static deposit ${utxo.txid}:${utxo.vout}`, error);
      }
    }

    try {
      await funder.client.transfers.claimPending();
    } catch (error) {
      reportFailure("claim funder account 0", error);
    }
    return await funder.client.balance();
  } finally {
    funder.client.close();
    funder.signer.dispose();
  }
})();

const address = encodeSparkAddress({ network: "regtest", identityPublicKey: funder.identity });
process.stdout.write(`${balance}\n`);
if (balance < MIN_BALANCE_SATS) {
  console.error(
    `hosted balance ${balance} sats is below ${MIN_BALANCE_SATS} — top up via ` +
      `https://app.lightspark.com/regtest-faucet (account 0 address: ${address})`,
  );
  process.exit(1);
}
