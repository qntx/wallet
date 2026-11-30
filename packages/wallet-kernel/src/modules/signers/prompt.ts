/**
 * The one line a device signing prompt adds to `chainPrompt` (I2): what the device will display —
 * the full request for `clear`, blind signing for `blind` — so the user knows what to check on it.
 */
import type { DeviceDisplay, HardwareDevice } from "@qntx/wallet/protocol";

import type { PromptLocale } from "../../prompts.ts";
import { HARDWARE_DEVICE_NAME, PROMPT_TABLES } from "../../prompts.ts";

export function devicePromptLine(
  locale: PromptLocale,
  display: DeviceDisplay,
  device: HardwareDevice,
): string {
  return `${HARDWARE_DEVICE_NAME[device]}: ${PROMPT_TABLES[locale].device[display]}`;
}
