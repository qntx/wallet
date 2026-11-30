/**
 * The system verification prompt for `spark.approve`, rendered from the kernel-decoded approval
 * summary (WD-065, G-SV). Receivers are shown as the full lowercase hex identity or owner public
 * key: the Spark address encoder lives in the network client, which the kernel does not bundle.
 */
import { bytesToHex } from "@noble/hashes/utils.js";

import type { SparkApprovalSummary } from "@qntx/wallet/protocol";

import type { SparkText } from "../../locales/table.ts";
import type { KeystorePrompt } from "../../platform.ts";
import { joinLines, PROMPT_TABLES } from "../../prompts.ts";
import type { PromptLocale } from "../../prompts.ts";

function lines(catalog: SparkText, summary: SparkApprovalSummary): string[] {
  if (summary.kind === "transfer") {
    return summary.receivers.map((receiver) =>
      catalog.send(receiver.amountSats, bytesToHex(receiver.identityPublicKey)),
    );
  }
  if (summary.kind === "lightning") {
    const hash = bytesToHex(summary.paymentHash);
    return [
      summary.invoiceAmountSats === undefined
        ? catalog.payOpen(hash)
        : catalog.pay(summary.invoiceAmountSats, hash),
      catalog.maxFee(summary.maxFeeSats),
    ];
  }
  if (summary.kind === "exit") {
    return [
      catalog.withdraw(summary.amountSats, summary.address),
      catalog.maxFee(summary.maxFeeSats),
    ];
  }
  if (summary.kind === "onchain") {
    return [catalog.send(summary.amountSats, summary.address), catalog.maxFee(summary.maxFeeSats)];
  }
  const token = bytesToHex(summary.tokenIdentifier);
  return summary.receivers.map((receiver) =>
    catalog.sendToken(receiver.amount, token, bytesToHex(receiver.ownerPublicKey)),
  );
}

export function sparkPrompt(locale: PromptLocale, summary: SparkApprovalSummary): KeystorePrompt {
  const catalog = PROMPT_TABLES[locale].spark;
  return { title: catalog.titles[summary.kind], description: joinLines(lines(catalog, summary)) };
}
