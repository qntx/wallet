import { sValidator } from "@hono/standard-validator";
import { Hono } from "hono";

import {
  SOLANA_MAINNET,
  bridgeQuote,
  bridgeQuoteRequest,
  swapQuote,
  swapQuoteRequest,
  swapQuoteSolana,
  swapQuoteSolanaRequest,
} from "@qntx/wallet-engine/gateway/contract";

import { GatewayHttpError } from "../middleware/errors.ts";
import type { RateLimitVariables } from "../middleware/rate-limit.ts";
import type { AcrossQuote } from "../providers/across.ts";
import { acrossQuote } from "../providers/across.ts";
import type { Forwarder } from "../providers/forward.ts";
import type { JupiterConfig, JupiterQuote } from "../providers/jupiter.ts";
import { jupiterQuote } from "../providers/jupiter.ts";
import type { ZeroExQuote, ZeroExConfig } from "../providers/zerox.ts";
import { zeroExQuote } from "../providers/zerox.ts";
import type { ResolvedProvider } from "../types.ts";

/**
 * `GET /v1/quotes/swap` — relays the swap quote through the configured upstream. Absent a `zeroEx`
 * option the service has no quote provider and answers `unavailable`.
 */
export function quotesRoutes(deps: {
  readonly forwarder: Forwarder;
  readonly zeroEx: ZeroExConfig | undefined;
  readonly jupiter: JupiterConfig | undefined;
  readonly providers: {
    readonly zerox: ResolvedProvider;
    readonly jupiter: ResolvedProvider;
    readonly across: ResolvedProvider;
  };
}): Hono<{ Variables: RateLimitVariables }> {
  return new Hono<{ Variables: RateLimitVariables }>()
    .get(
      swapQuote.path,
      sValidator("query", swapQuoteRequest, (result) => {
        if (!result.success) {
          throw new GatewayHttpError(400, "invalid-request");
        }
      }),
      async (c) => {
        if (deps.zeroEx === undefined) {
          throw new GatewayHttpError(503, "unavailable");
        }
        const {
          network,
          sellToken,
          buyToken,
          sellAmount,
          taker,
          slippageBps,
          swapFeeBps,
          swapFeeRecipient,
        } = c.req.valid("query");
        const chainId = Number(network.split(":")[1]);
        const result: ZeroExQuote = await zeroExQuote(
          deps.forwarder,
          deps.zeroEx,
          deps.providers.zerox,
          c.get("meter"),
          {
            chainId,
            sellToken,
            buyToken,
            sellAmount,
            taker,
            slippageBps,
            ...(swapFeeBps === undefined ? {} : { swapFeeBps }),
            ...(swapFeeRecipient === undefined ? {} : { swapFeeRecipient }),
          },
        );
        if ("badRequest" in result) {
          throw new GatewayHttpError(400, "invalid-request");
        }
        return c.json(result);
      },
    )
    .get(
      swapQuoteSolana.path,
      sValidator("query", swapQuoteSolanaRequest, (result) => {
        if (!result.success) {
          throw new GatewayHttpError(400, "invalid-request");
        }
      }),
      async (c) => {
        /* Jupiter serves keyless — the route is always available; a configured key only sets
           the upstream header. The live gateway stays mainnet-only. */
        const {
          network,
          inputMint,
          outputMint,
          amount,
          taker,
          slippageBps,
          platformFeeBps,
          feeAccount,
        } = c.req.valid("query");
        if (network !== SOLANA_MAINNET) {
          throw new GatewayHttpError(400, "invalid-request");
        }
        const result: JupiterQuote = await jupiterQuote(
          deps.forwarder,
          deps.jupiter,
          deps.providers.jupiter,
          c.get("meter"),
          {
            inputMint,
            outputMint,
            amount,
            taker,
            slippageBps,
            ...(platformFeeBps === undefined ? {} : { platformFeeBps }),
            ...(feeAccount === undefined ? {} : { feeAccount }),
          },
        );
        if ("badRequest" in result) {
          throw new GatewayHttpError(400, "invalid-request");
        }
        return c.json(result);
      },
    )
    .get(
      bridgeQuote.path,
      sValidator("query", bridgeQuoteRequest, (result) => {
        if (!result.success) {
          throw new GatewayHttpError(400, "invalid-request");
        }
      }),
      async (c) => {
        /* Across serves keyless — no provider option is needed. */
        const { network, destinationNetwork, inputToken, outputToken, amount } =
          c.req.valid("query");
        const result: AcrossQuote = await acrossQuote(
          deps.forwarder,
          deps.providers.across,
          c.get("meter"),
          {
            inputToken,
            outputToken,
            originChainId: network.slice(7),
            destinationChainId: destinationNetwork.slice(7),
            amount,
          },
        );
        if ("badRequest" in result) {
          throw new GatewayHttpError(400, "invalid-request");
        }
        return c.json(result);
      },
    );
}
