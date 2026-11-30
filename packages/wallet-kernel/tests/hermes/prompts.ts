/**
 * Bare-Hermes smoke for locale negotiation: the expected unlock titles are computed on the bun side
 * at smoke-build time (scripts/hermes-smoke.ts, vite define) from the same tables, so this proves
 * the negotiation and every locale table render identically inside the bare runtime — no Intl, no
 * hardcoded strings. `corePromptFor` is the exact call the vault unlock path makes with the
 * platform keystore.
 */
import { corePromptFor } from "../../src/prompts.ts";

declare function print(msg: string): void;
declare function quit(code: number): void;

declare const __QNTX_PROMPT_TAGS: ReadonlyArray<string>;
declare const __QNTX_EXPECTED_UNLOCK_TITLES: Record<string, string>;

for (const tag of __QNTX_PROMPT_TAGS) {
  const prompt = corePromptFor({ locale: tag }, "unlock")();
  const expected = __QNTX_EXPECTED_UNLOCK_TITLES[tag];
  if (prompt.title !== expected) {
    print(
      `HERMES_PROMPTS_FAIL: ${tag} title ${JSON.stringify(prompt.title)} != ${JSON.stringify(expected)}`,
    );
    quit(1);
  }
}
print("HERMES_PROMPTS_OK");
