import type { NostrKeyRef } from "@qntx/wallet";
import { int, literal, obj, str, union } from "@qntx/wallet/protocol";
import type { Validator } from "@qntx/wallet/protocol";

/** Public identifiers only. The unlocked kernel resolves the confirmation text. */
export type ExportTarget =
  | { readonly kind: "phrase"; readonly walletId: string }
  | { readonly kind: "key"; readonly ref: NostrKeyRef }
  | { readonly kind: "receiveQuiz"; readonly walletId: string };

const walletId = str(16, /^[0-9a-f]{16}$/);
export const exportTarget: Validator<ExportTarget> = union(
  obj({ kind: literal("phrase"), walletId }),
  obj({
    kind: literal("key"),
    ref: obj({ kind: literal("derived"), walletId, index: int(0, 0x7ffffffe) }),
  }),
  obj({ kind: literal("receiveQuiz"), walletId }),
);
