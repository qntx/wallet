/**
 * The `engine.spark` surface: the SparkController members a host may call. Leaf module — the
 * engine's type and the Spark-less facade both reference it without importing the other.
 */
import type { HostController } from "../host.ts";
import type { SparkController } from "./controller.ts";

export type SparkFacade = HostController<
  SparkController,
  | "history"
  | "accountBalance"
  | "archivePayment"
  | "receiveAddress"
  | "createInvoice"
  | "depositAddress"
  | "claimDeposit"
  | "quoteDepositRefund"
  | "quoteExitSweep"
  | "planUnilateralExit"
  | "paymentStatus"
  | "quoteExit"
  | "registerLightningAddress"
  | "unregisterLightningAddress"
>;
