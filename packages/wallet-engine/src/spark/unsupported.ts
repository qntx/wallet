/**
 * The `engine.spark` facade of a Spark-less engine: the same members, a constant empty state, and
 * every method refusing with `SparkControllerError("unsupported")`. It never opens, reads or writes
 * anything Spark persisted — a later engine with the module finds the data untouched.
 */
import { createStore } from "zustand/vanilla";

import type { WalletEngine } from "../engine.ts";
import type { SparkControllerState } from "./controller.ts";
import { SparkControllerError } from "./errors.ts";

/** Synchronous refusal — the shape of the controller's synchronous members. */
const unsupported = (): never => {
  throw new SparkControllerError("unsupported", "Spark is not enabled on this engine");
};

/** Rejected-promise refusal — the shape of the controller's async members. */
// oxlint-disable-next-line typescript/require-await -- the refusal is the whole body; there is nothing to await
const unsupportedAsync = async (): Promise<never> => {
  throw new SparkControllerError("unsupported", "Spark is not enabled on this engine");
};

export const unsupportedSpark = (): WalletEngine["spark"] => {
  /* The facade's store: a constant `{ accounts: {} }`, read-only like every controller store. One
     per facade — no module-level shared mutable store. */
  const emptyStore = createStore<SparkControllerState>(() =>
    Object.freeze({ accounts: Object.freeze({}) }),
  );
  return {
    getState: () => emptyStore.getState(),
    store: emptyStore,
    history: unsupportedAsync,
    accountBalance: unsupported,
    archivePayment: unsupported,
    receiveAddress: unsupportedAsync,
    createInvoice: unsupportedAsync,
    depositAddress: unsupportedAsync,
    claimDeposit: unsupportedAsync,
    quoteDepositRefund: unsupportedAsync,
    quoteExitSweep: unsupportedAsync,
    planUnilateralExit: unsupportedAsync,
    paymentStatus: unsupportedAsync,
    quoteExit: unsupportedAsync,
    registerLightningAddress: unsupportedAsync,
    unregisterLightningAddress: unsupportedAsync,
  };
};
