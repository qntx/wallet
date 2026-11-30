/**
 * Regenerates vectors/prompts/locales.json — the kernel prompt tables rendered exhaustively in
 * every PROMPT_LOCALES locale (probe renderings, the fixed prompts, and every chains corpus case
 * re-rendered through the same pipeline its kernel vector test uses). The kernel test
 * tests/prompt-locales-vectors.test.ts fails when this file is stale; regenerate with:
 *
 * Bun scripts/vectors/prompt-locales.ts
 */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { buildPromptLocaleVectors } from "../../packages/wallet-kernel/tests/prompt-locale-vectors.ts";

writeFileSync(
  resolve(import.meta.dirname, "../../vectors/prompts/locales.json"),
  buildPromptLocaleVectors(),
);
console.log("wrote vectors/prompts/locales.json");
