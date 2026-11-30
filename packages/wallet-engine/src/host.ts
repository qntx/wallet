/**
 * Host-facing type helpers: the read-only store surface, deep-readonly state, and the
 * controller-as-hosts-hold-it view. Leaf module — the engine and the facade builders both import
 * from here.
 */
import type { StoreApi } from "zustand/vanilla";

import type { Controller } from "./controller.ts";

/** A controller's store without `setState`: hosts read and subscribe, only the engine writes. */
export type ReadonlyStore<S> = Pick<StoreApi<S>, "getState" | "getInitialState" | "subscribe">;

/**
 * Read-only view all the way down: primitives and functions pass through, `Uint8Array` and the
 * other ArrayBuffer views stay as-is (they are runtime-frozen only as objects, and their contents
 * are engine inputs anyway — the runtime freeze cannot cover them), arrays become ReadonlyArray,
 * Map/Set their readonly twins, and every other object is mapped readonly recursively.
 */
export type DeepReadonly<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends
        | Uint8Array
        | Uint8ClampedArray
        | Int8Array
        | Int16Array
        | Int32Array
        | Uint16Array
        | Uint32Array
        | Float16Array
        | Float32Array
        | Float64Array
        | BigInt64Array
        | BigUint64Array
        | DataView
    ? T
    : T extends ReadonlyArray<infer E>
      ? ReadonlyArray<DeepReadonly<E>>
      : T extends ReadonlyMap<infer K, infer V>
        ? ReadonlyMap<DeepReadonly<K>, DeepReadonly<V>>
        : T extends ReadonlySet<infer E>
          ? ReadonlySet<DeepReadonly<E>>
          : T extends Record<PropertyKey, unknown>
            ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
            : T;

/**
 * A controller as hosts hold it: its state, deeply read-only, and the methods named in `K`.
 * Lifecycle and the wiring between controllers stay with the engine, and a method added to a
 * controller is not host API until it is listed here.
 */
export type HostController<
  C extends Controller<Record<string, unknown>>,
  K extends Exclude<keyof C, "store">,
> = Pick<C, Exclude<K, "getState">> & {
  readonly getState: () => DeepReadonly<ReturnType<C["getState"]>>;
  readonly store: ReadonlyStore<DeepReadonly<ReturnType<C["getState"]>>>;
};
