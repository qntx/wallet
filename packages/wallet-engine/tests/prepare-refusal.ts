import { expect } from "vite-plus/test";

import { PrepareRefusedError } from "../src/errors.ts";
import type { PrepareRefusal } from "../src/errors.ts";

export const expectPrepareRefusal = async (
  prepared: Promise<unknown>,
  reason: PrepareRefusal,
): Promise<void> => {
  let error: unknown;
  try {
    await prepared;
  } catch (error_) {
    error = error_;
  }
  expect(error).toBeInstanceOf(PrepareRefusedError);
  if (!(error instanceof PrepareRefusedError)) {
    throw new TypeError("expected a PrepareRefusedError");
  }
  expect(error.reason).toBe(reason);
};
