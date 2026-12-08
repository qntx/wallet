import * as z from "zod/mini";

import { approvals } from "../approvals.ts";
import { eligibility } from "../eligibility.ts";
import type { Endpoint } from "../endpoint.ts";
import { accepts } from "../endpoint.ts";
import { esploraGet, esploraPathAllowed } from "../esplora.ts";
import { health } from "../health.ts";
import { history } from "../history.ts";
import { networkById } from "../networks.ts";
import { nftAddressFits, nftCollection, nftFloor, nftItem, nftItems } from "../nfts.ts";
import { priceAssetFamily, priceFamily, priceHistory, prices } from "../prices.ts";
import { CLIENT_ID_HEADER, clientId } from "../primitives.ts";
import { privateSend, privateStatus } from "../private.ts";
import {
  PUSH_FAMILIES,
  pushCapabilities,
  pushSecret,
  pushSubscribe,
  pushUnsubscribe,
  pushWatch,
} from "../push.ts";
import { bridgeQuote, swapQuote, swapQuoteSolana } from "../quotes.ts";
import { riskScan } from "../risk-scan.ts";
import { phishingList } from "../risk.ts";
import { evmRpcRequest, rpc, solanaRpcRequest } from "../rpc.ts";
import { servedNetworks } from "../served.ts";
import { tokenList } from "../tokens.ts";
import { parseTronJson } from "../tron-json.ts";
import { tron, tronPathEntry } from "../tron.ts";
import { lidoYield } from "../yields.ts";

type AnyEndpoint = Endpoint<z.ZodMiniType, z.ZodMiniType>;

// oxlint-disable-next-line typescript/no-restricted-types -- object is exactly the non-primitive input this recursive mapped type handles
type DeepReadonly<T> = T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> } : T;

/** The scripted answer one contract endpoint returns for a validated request. */
export type Handler<E extends Endpoint<z.ZodMiniType, z.ZodMiniType>> = (request: {
  readonly params: Readonly<Record<string, string>>;
  readonly input: z.output<E["request"]>;
}) =>
  | z.input<E["response"]>
  | DeepReadonly<z.input<E["response"]>>
  | Promise<z.input<E["response"]> | DeepReadonly<z.input<E["response"]>>>;

/**
 * The responses a gateway fixture scripts. For tests only: it holds no keys and performs no network
 * I/O.
 */
export type GatewayFixtureScript = {
  /** GET /v1/networks; absent → serves nothing ({ networks: [], private: [] }). */
  readonly networks?: {
    readonly served: ReadonlyArray<string>;
    readonly private?: ReadonlyArray<string>;
  };
  /** POST /v1/rpc/:caip2 per call (single and batch): returns the JSON-RPC `result`. */
  readonly rpc?: (
    network: string,
    call: { readonly method: string; readonly params: ReadonlyArray<unknown> },
  ) => unknown;
  /**
   * GET|POST /v1/esplora/:caip2/* on esploraPathAllowed paths; a string answers text/plain,
   * anything else JSON.
   */
  readonly esplora?: (
    network: string,
    request: { readonly method: "GET" | "POST"; readonly path: string; readonly body?: string },
  ) => unknown;
  /** POST /v1/tron/:caip2/* on tronPathAllowed paths: the JSON answer. */
  readonly tron?: (network: string, path: string, body: unknown) => unknown;
  readonly eligibility?: Handler<typeof eligibility>;
  readonly privateSend?: Handler<typeof privateSend>;
  readonly privateStatus?: Handler<typeof privateStatus>;
  readonly history?: Handler<typeof history>;
  readonly approvals?: Handler<typeof approvals>;
  readonly nftItems?: Handler<typeof nftItems>;
  readonly nftItem?: Handler<typeof nftItem>;
  readonly nftCollection?: Handler<typeof nftCollection>;
  readonly nftFloor?: Handler<typeof nftFloor>;
  readonly swapQuote?: Handler<typeof swapQuote>;
  readonly swapQuoteSolana?: Handler<typeof swapQuoteSolana>;
  readonly bridgeQuote?: Handler<typeof bridgeQuote>;
  readonly lidoYield?: Handler<typeof lidoYield>;
  readonly phishingList?: Handler<typeof phishingList>;
  readonly riskScan?: Handler<typeof riskScan>;
  readonly pushCapabilities?: Handler<typeof pushCapabilities>;
  readonly pushSubscribe?: Handler<typeof pushSubscribe>;
  readonly pushUnsubscribe?: Handler<typeof pushUnsubscribe>;
  readonly pushWatch?: Handler<typeof pushWatch>;
  readonly tokenList?: Handler<typeof tokenList>;
  readonly prices?: Handler<typeof prices>;
  readonly priceHistory?: Handler<typeof priceHistory>;
};

type ErrorCode = "invalid-request" | "unknown-network" | "not-found" | "unsupported" | "internal";

const json = (body: unknown, status = 200): Response =>
  Response.json(body, {
    status,
    headers: { "content-type": "application/json", "x-gateway-fixture": "1" },
  });

const error = (status: number, code: ErrorCode): Response => json({ error: code }, status);

type Compiled = {
  readonly template: string;
  readonly methods: ReadonlySet<string>;
  readonly regex: RegExp;
  readonly params: ReadonlyArray<string>;
};

const compile = (template: string, methods: ReadonlyArray<string>): Compiled => {
  const params: string[] = [];
  const source = template
    .split("/")
    .map((part) => {
      if (part === "*") {
        params.push("*");
        return "(.*)";
      }
      if (part.startsWith(":")) {
        params.push(part.slice(1));
        return "([^/]+)";
      }
      return part.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
    })
    .join("/");
  return { template, methods: new Set(methods), regex: new RegExp(`^${source}$`), params };
};

const match = (route: Compiled, path: string): Readonly<Record<string, string>> | undefined => {
  const found = route.regex.exec(path);
  if (found === null) {
    return undefined;
  }
  return Object.fromEntries(route.params.map((name, index) => [name, found[index + 1] ?? ""]));
};

type EndpointKey = Exclude<
  {
    readonly [K in keyof GatewayFixtureScript]: K extends "networks" | "rpc" | "esplora" | "tron"
      ? never
      : K;
  }[keyof GatewayFixtureScript],
  undefined
>;

type EndpointRoute = {
  readonly key: EndpointKey;
  readonly endpoint: AnyEndpoint;
  readonly families?: ReadonlyArray<string>;
  readonly privateRelay?: boolean;
};

const endpointRoute = (
  key: EndpointKey,
  endpoint: AnyEndpoint,
  families?: ReadonlyArray<string>,
  privateRelay = false,
): EndpointRoute => ({
  key,
  endpoint,
  ...(families === undefined ? {} : { families }),
  privateRelay,
});

const ENDPOINT_ROUTES: ReadonlyArray<EndpointRoute> = [
  endpointRoute("eligibility", eligibility),
  endpointRoute("privateSend", privateSend, ["evm"], true),
  endpointRoute("privateStatus", privateStatus, ["evm"], true),
  endpointRoute("history", history, ["evm"]),
  endpointRoute("approvals", approvals, ["evm"]),
  endpointRoute("nftItems", nftItems, ["evm", "solana"]),
  endpointRoute("nftItem", nftItem, ["evm", "solana"]),
  endpointRoute("nftCollection", nftCollection, ["evm", "solana"]),
  endpointRoute("nftFloor", nftFloor, ["evm", "solana"]),
  endpointRoute("swapQuote", swapQuote),
  endpointRoute("swapQuoteSolana", swapQuoteSolana),
  endpointRoute("bridgeQuote", bridgeQuote),
  endpointRoute("lidoYield", lidoYield),
  endpointRoute("phishingList", phishingList),
  endpointRoute("riskScan", riskScan, ["evm", "solana"]),
  endpointRoute("pushCapabilities", pushCapabilities),
  endpointRoute("pushSubscribe", pushSubscribe),
  endpointRoute("pushUnsubscribe", pushUnsubscribe),
  endpointRoute("pushWatch", pushWatch),
  endpointRoute("tokenList", tokenList, ["evm", "solana"]),
  endpointRoute("prices", prices),
  endpointRoute("priceHistory", priceHistory),
];

const SERVICE_ROUTES: ReadonlyArray<Compiled> = [
  compile(health.path, [health.method]),
  compile(servedNetworks.path, [servedNetworks.method]),
  ...ENDPOINT_ROUTES.map((route) => compile(route.endpoint.path, [route.endpoint.method])),
];

const RPC_ROUTE = compile(rpc.path, [rpc.method]);
const ESPLORA_ROUTE = compile(esploraGet.path, ["GET", "POST"]);
const TRON_ROUTE = compile(tron.path, [tron.method]);
const ROUTES: ReadonlyArray<Compiled> = [...SERVICE_ROUTES, RPC_ROUTE, ESPLORA_ROUTE, TRON_ROUTE];

const queryInput = (url: URL): Record<string, string> => {
  const input: Record<string, string> = {};
  for (const [key, value] of url.searchParams) {
    if (!(key in input)) {
      input[key] = value;
    }
  }
  return input;
};

const parseInput = async (
  request: Request,
  endpoint: AnyEndpoint,
  url: URL,
): Promise<{ readonly ok: true; readonly input: unknown } | { readonly ok: false }> => {
  if (endpoint.method === "GET") {
    const query = queryInput(url);
    const isUndefined = z.safeParse(endpoint.request, undefined).success;
    const input = isUndefined && Object.keys(query).length === 0 ? undefined : query;
    const parsed = z.safeParse(endpoint.request, input);
    return parsed.success ? { ok: true, input: parsed.data } : { ok: false };
  }
  if (z.safeParse(endpoint.request, undefined).success) {
    return { ok: true, input: undefined };
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return { ok: false };
  }
  const parsed = z.safeParse(endpoint.request, body);
  return parsed.success ? { ok: true, input: parsed.data } : { ok: false };
};

const callHandler = async (
  script: GatewayFixtureScript,
  key: EndpointKey,
  request: { readonly params: Readonly<Record<string, string>>; readonly input: unknown },
): Promise<{ readonly found: boolean; readonly answer?: unknown }> => {
  const handler: unknown = script[key];
  if (handler === undefined) {
    return { found: false };
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the route table selects the key, so the input has already satisfied that endpoint's schema
  const call = handler as (input: typeof request) => unknown;
  return { found: true, answer: await call(request) };
};

const jsonifiable = (value: unknown): unknown => {
  // TRON account schemas accept exact bigint integers in their input.
  if (typeof value === "bigint") {
    return Number.isSafeInteger(Number(value)) ? Number(value) : value;
  }
  if (Array.isArray(value)) {
    return value.map(jsonifiable);
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, jsonifiable(item)]));
  }
  return value;
};

const wildcardPath = (url: URL, prefixSegments: number): string =>
  `/${url.pathname.split("/").slice(prefixSegments).join("/")}`;

/** Validates the extra request rules a route applies beyond its schema. */
const routeInputValid = (
  key: EndpointKey,
  input: unknown,
  family: string | undefined,
  network: string,
): boolean => {
  if (key === "prices") {
    const parsed = z.safeParse(prices.request, input);
    if (!parsed.success || !accepts(priceFamily, family)) {
      return false;
    }
    return parsed.data.assets.every((asset) => priceAssetFamily(asset) === family);
  }
  if (key === "priceHistory") {
    const parsed = z.safeParse(priceHistory.request, input);
    return parsed.success && priceAssetFamily(parsed.data.asset) === family;
  }
  if (key === "riskScan") {
    const parsed = z.safeParse(riskScan.request, input);
    return parsed.success && parsed.data.kind === family;
  }
  if (key === "nftItems") {
    const parsed = z.safeParse(nftItems.request, input);
    if (!parsed.success) {
      return false;
    }
    const request = parsed.data;
    return (
      nftAddressFits(network, request.owner) &&
      // The Solana page-cursor shape is an upstream rule the contract does not export.
      (family !== "solana" ||
        request.cursor === undefined ||
        /^[1-9][0-9]{0,4}$/.test(request.cursor))
    );
  }
  if (key === "nftItem") {
    const parsed = z.safeParse(nftItem.request, input);
    if (!parsed.success) {
      return false;
    }
    const request = parsed.data;
    return (
      nftAddressFits(network, request.contract) &&
      (family === "solana" ? request.tokenId === undefined : request.tokenId !== undefined)
    );
  }
  if (key === "nftCollection" || key === "nftFloor") {
    const parsed = z.safeParse(nftCollection.request, input);
    if (!parsed.success) {
      return false;
    }
    return nftAddressFits(network, parsed.data.collection);
  }
  return true;
};

/**
 * Creates an in-memory gateway speaking exactly the engine's wire contract. For tests only: it
 * holds no keys and performs no network I/O. Every request answers a Response carrying
 * `x-gateway-fixture: 1`, so a test can tell it reached the fixture; fixture code never throws
 * across the boundary.
 */
export function createGatewayFixture(
  script: GatewayFixtureScript,
): (request: Request) => Promise<Response> {
  const served = script.networks?.served ?? [];
  const privateNetworks = script.networks?.private ?? [];
  const servedSet = new Set(served);
  const privateSet = new Set(privateNetworks);

  const resolveNetwork = (
    caip2: string,
    families: ReadonlyArray<string>,
  ): ReturnType<typeof networkById> | undefined => {
    const info = networkById(caip2);
    return servedSet.has(caip2) && info !== undefined && families.includes(info.family)
      ? info
      : undefined;
  };

  const endpointResponse = async (
    route: EndpointRoute,
    params: Readonly<Record<string, string>>,
    request: Request,
    url: URL,
  ): Promise<Response> => {
    let family: string | undefined;
    if (route.families !== undefined) {
      const info = resolveNetwork(params["caip2"] ?? "", route.families);
      if (info === undefined) {
        return error(404, "unknown-network");
      }
      ({ family } = info);
    }
    if (route.key === "prices" || route.key === "priceHistory") {
      ({ family } = params);
      if (!accepts(priceFamily, family)) {
        return error(404, "not-found");
      }
    }
    if (
      route.key === "pushSubscribe" ||
      route.key === "pushUnsubscribe" ||
      route.key === "pushWatch"
    ) {
      ({ family } = params);
      if (!(PUSH_FAMILIES as ReadonlyArray<string>).includes(family ?? "")) {
        return error(404, "unsupported");
      }
    }
    const parsed = await parseInput(request, route.endpoint, url);
    if (!parsed.ok) {
      return error(400, "invalid-request");
    }
    if (route.privateRelay === true && !privateSet.has(params["caip2"] ?? "")) {
      return error(404, "unsupported");
    }
    if (route.key === "nftFloor" && family === "solana") {
      return error(404, "unsupported");
    }
    if (!routeInputValid(route.key, parsed.input, family, params["caip2"] ?? "")) {
      return error(400, "invalid-request");
    }
    if (
      route.key === "pushSubscribe" ||
      route.key === "pushUnsubscribe" ||
      route.key === "pushWatch"
    ) {
      const header = request.headers.get("authorization");
      const token = header !== null && header.startsWith("Bearer ") ? header.slice(7) : undefined;
      if (token === undefined || !accepts(pushSecret, token)) {
        return error(400, "invalid-request");
      }
    }
    const answer = await callHandler(script, route.key, { params, input: parsed.input });
    if (!answer.found) {
      return error(404, "unsupported");
    }
    const value = jsonifiable(answer.answer);
    if (!accepts(route.endpoint.response, value)) {
      return error(500, "internal");
    }
    if (route.key === "pushUnsubscribe") {
      return new Response(null, { status: 204, headers: { "x-gateway-fixture": "1" } });
    }
    const response = json(value);
    if (route.key === "privateSend") {
      response.headers.set("x-gateway-providers", "fixture-relay");
    }
    return response;
  };

  return async (request) => {
    try {
      const url = new URL(request.url);
      const path = url.pathname;
      if (path !== health.path && path.startsWith("/v1/")) {
        const id = request.headers.get(CLIENT_ID_HEADER);
        if (id === null || !accepts(clientId, id)) {
          return error(400, "invalid-request");
        }
      }
      if (path === health.path && request.method === "GET") {
        return json({ status: "ok" });
      }
      if (path === servedNetworks.path && request.method === "GET") {
        return json({ networks: [...served], private: [...privateNetworks] });
      }

      const matches = ROUTES.map((route) => ({ route, params: match(route, path) })).filter(
        (candidate) => candidate.params !== undefined,
      );
      const matched =
        matches.find((candidate) => candidate.route.methods.has(request.method)) ?? matches[0];
      if (matched?.params === undefined || !matched.route.methods.has(request.method)) {
        return error(404, "not-found");
      }
      const { route, params } = matched;

      if (route.template === rpc.path) {
        const info = resolveNetwork(params["caip2"] ?? "", ["evm", "solana"]);
        if (info === undefined) {
          return error(404, "unknown-network");
        }
        if (script.rpc === undefined) {
          return error(404, "unsupported");
        }
        let body: unknown;
        try {
          body = await request.json();
        } catch {
          return error(400, "invalid-request");
        }
        if (!accepts(rpc.request, body)) {
          return error(400, "invalid-request");
        }
        const familyRequest = info.family === "evm" ? evmRpcRequest : solanaRpcRequest;
        if (!accepts(familyRequest, body)) {
          return error(400, "invalid-request");
        }
        const calls = (Array.isArray(body) ? body : [body]) as ReadonlyArray<{
          readonly jsonrpc: "2.0";
          readonly id: string | number;
          readonly method: string;
          readonly params?: ReadonlyArray<unknown>;
        }>;
        const answers = await Promise.all(
          calls.map(async (call) => ({
            jsonrpc: "2.0",
            id: call.id,
            result: await script.rpc?.(params["caip2"] ?? "", {
              method: call.method,
              params: call.params ?? [],
            }),
          })),
        );
        const value = Array.isArray(body) ? answers : answers[0];
        return accepts(rpc.response, value) ? json(value) : error(500, "internal");
      }

      if (route.template === esploraGet.path) {
        const info = resolveNetwork(params["caip2"] ?? "", ["bitcoin"]);
        if (info === undefined) {
          return error(404, "unknown-network");
        }
        const method = request.method === "POST" ? "POST" : "GET";
        const esploraPath = wildcardPath(url, 4);
        if (!esploraPathAllowed(method, esploraPath)) {
          return error(400, "invalid-request");
        }
        if (script.esplora === undefined) {
          return error(404, "unsupported");
        }
        const body = method === "POST" ? await request.text() : undefined;
        const answer = await script.esplora(params["caip2"] ?? "", {
          method,
          path: esploraPath,
          ...(body === undefined ? {} : { body }),
        });
        if (typeof answer === "string") {
          return new Response(answer, {
            status: 200,
            headers: { "content-type": "text/plain", "x-gateway-fixture": "1" },
          });
        }
        return json(jsonifiable(answer));
      }

      if (route.template === tron.path) {
        const info = resolveNetwork(params["caip2"] ?? "", ["tron"]);
        if (info === undefined) {
          return error(404, "unknown-network");
        }
        const tronPath = wildcardPath(url, 4);
        const entry = tronPathEntry(tronPath);
        if (entry === undefined) {
          return error(400, "invalid-request");
        }
        if (script.tron === undefined) {
          return error(404, "unsupported");
        }
        let body: unknown;
        try {
          body = parseTronJson(await request.text());
        } catch {
          return error(400, "invalid-request");
        }
        if (!accepts(entry.request, body)) {
          return error(400, "invalid-request");
        }
        const answer = jsonifiable(await script.tron(params["caip2"] ?? "", tronPath, body));
        return accepts(entry.response, answer) ? json(answer) : error(500, "internal");
      }

      const endpointRouteFound = ENDPOINT_ROUTES.find(
        (candidate) =>
          candidate.endpoint.path === route.template &&
          candidate.endpoint.method === request.method,
      );
      if (endpointRouteFound === undefined) {
        return error(404, "not-found");
      }
      return await endpointResponse(endpointRouteFound, params, request, url);
    } catch {
      return error(500, "internal");
    }
  };
}
