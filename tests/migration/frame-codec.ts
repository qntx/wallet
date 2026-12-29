// oxlint-disable eslint/no-unused-expressions -- compile-time migration examples reference API shapes without executing them
import * as native from "@qntx/wallet-native";
import { CborError, decodeFrame, encodeFrame, FRAME_MAX_BYTES } from "@qntx/wallet/host";
import type { CborErrorCode } from "@qntx/wallet/host";

/** The kernel channel frame codec moved out of `@qntx/wallet-native`. */
export function framesRoundTrip(value: Parameters<typeof encodeFrame>[0]): void {
  // oxlint-disable import/namespace -- demonstrates the removed 0.17.0 export
  // @ts-expect-error -- 0.17.0 exported the codec from @qntx/wallet-native
  native.encodeFrame;
  // oxlint-enable import/namespace
  const frame = encodeFrame(value);
  if (frame.byteLength > FRAME_MAX_BYTES) {
    throw new CborError("oversize" satisfies CborErrorCode, "unreachable: encode caps at 1 MiB");
  }
  decodeFrame(frame);
}
