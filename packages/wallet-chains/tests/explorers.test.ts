import { describe, expect, it } from "vite-plus/test";

import { NETWORK_EXPLORERS } from "../src/index.ts";
import { BUILT_IN_NETWORKS } from "../src/networks.ts";

const TEMPLATES = ["tx", "address", "token"] as const;

const missing = BUILT_IN_NETWORKS.filter(
  (n) => !n.testnet && NETWORK_EXPLORERS[n.id] === undefined,
).map((n) => n.id);

const ids = new Set(BUILT_IN_NETWORKS.map((n) => n.id));
const unknown = Object.keys(NETWORK_EXPLORERS).filter((key) => !ids.has(key));

const invalid = Object.entries(NETWORK_EXPLORERS).flatMap(([id, explorer]) =>
  TEMPLATES.map((key) => explorer[key])
    .filter((template): template is string => template !== undefined)
    .filter((template) => !template.startsWith("https://") || template.split("{id}").length !== 2)
    .map((template) => `${id}: ${template}`),
);

describe("NETWORK_EXPLORERS", () => {
  it("covers every non-testnet built-in network", () => {
    expect(missing).toStrictEqual([]);
  });

  it("keys only built-in network ids", () => {
    expect(unknown).toStrictEqual([]);
  });

  it("uses https templates with exactly one {id} placeholder", () => {
    expect(invalid).toStrictEqual([]);
  });
});
