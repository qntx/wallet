/**
 * The utility-main wire protocol of the Electron device factor: the private channel's requests,
 * replies and ciphertext bound. Kept free of kernel imports — the emitted device types must not
 * chain into kernel sources, which the pack type rollup cannot emit.
 */
import { bytes, literal, obj, str, union } from "@qntx/wallet/protocol";
import type { Validator } from "@qntx/wallet/protocol";

import { commandId, commandScope } from "./shared.ts";

/** The factor-row ciphertext bound, applied at the private-channel edge before safeStorage. */
export const DEVICE_SEALED_MAX_BYTES = 512;

const deviceFactorId = str(32, /^[a-f0-9]{32}$/);
export type DeviceRequest =
  | {
      readonly id: number;
      readonly scope: number;
      readonly seal: { readonly factorId: string; readonly key: Uint8Array };
    }
  | {
      readonly id: number;
      readonly scope: number;
      readonly open: { readonly factorId: string; readonly sealed: Uint8Array };
    };
export const deviceRequest: Validator<DeviceRequest> = union(
  obj({
    id: commandId,
    scope: commandScope,
    seal: obj({ factorId: deviceFactorId, key: bytes(32) }),
  }),
  obj({
    id: commandId,
    scope: commandScope,
    open: obj({ factorId: deviceFactorId, sealed: bytes(1, DEVICE_SEALED_MAX_BYTES) }),
  }),
);

export type DeviceFailure = "unsupported" | "unavailable" | "factor-invalidated";
export type DeviceReply =
  | { readonly id: number; readonly scope: number; readonly sealed: Uint8Array }
  | { readonly id: number; readonly scope: number; readonly key: Uint8Array }
  | { readonly id: number; readonly scope: number; readonly failed: DeviceFailure };
export const deviceReply: Validator<DeviceReply> = union(
  obj({ id: commandId, scope: commandScope, sealed: bytes(1, DEVICE_SEALED_MAX_BYTES) }),
  obj({ id: commandId, scope: commandScope, key: bytes(32) }),
  obj({
    id: commandId,
    scope: commandScope,
    failed: union(literal("unsupported"), literal("unavailable"), literal("factor-invalidated")),
  }),
);

