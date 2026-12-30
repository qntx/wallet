import { EngineStoreError } from "../errors.ts";
import { checkName, sameBytes } from "./guard.ts";
import type { EngineCollection, EngineStore, PublicStore } from "./port.ts";

/** In-memory EngineStore: the Node/test implementation — same contract, no durability. */
export function createMemoryEngineStore(backing?: {
  readonly collections?: Map<string, Map<string, Uint8Array>>;
}): EngineStore {
  const collections = backing?.collections ?? new Map<string, Map<string, Uint8Array>>();
  let closed = false;
  const guard = (): void => {
    if (closed) {
      throw new EngineStoreError("closed", "engine store is closed");
    }
  };
  return {
    collection(name: string): EngineCollection {
      checkName("collection", name);
      let table = collections.get(name);
      if (table === undefined) {
        table = new Map();
        collections.set(name, table);
      }
      return {
        get: async (key) => {
          guard();
          checkName("key", key);
          const value = table.get(key);
          return value === undefined ? undefined : new Uint8Array(value);
        },
        put: async (key, bytes) => {
          guard();
          checkName("key", key);
          table.set(key, new Uint8Array(bytes));
        },
        compareExchange: async (key, expected, next) => {
          guard();
          checkName("key", key);
          if (!sameBytes(table.get(key), expected)) {
            return false;
          }
          if (next === undefined) {
            table.delete(key);
          } else {
            table.set(key, new Uint8Array(next));
          }
          return true;
        },
        delete: async (key) => {
          guard();
          checkName("key", key);
          table.delete(key);
        },
        list: async () => {
          guard();
          return [...table.keys()];
        },
      };
    },
    close: async () => {
      closed = true;
      if (backing?.collections === undefined) {
        collections.clear();
      }
    },
  };
}

/** In-memory PublicStore: the Node/test implementation — same contract, no durability. */
export function createMemoryPublicStore(backing?: {
  readonly values?: Map<string, Uint8Array>;
}): PublicStore {
  const values = backing?.values ?? new Map<string, Uint8Array>();
  return {
    get: async (key) => {
      checkName("key", key);
      const value = values.get(key);
      return value === undefined ? undefined : new Uint8Array(value);
    },
    put: async (key, bytes) => {
      checkName("key", key);
      values.set(key, new Uint8Array(bytes));
      await Promise.resolve();
    },
  };
}
