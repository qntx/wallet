import { sameGroup } from "./controller.ts";
import type { ConnectionController, ConnectionSession, ConnectionState } from "./controller.ts";

type Sessions = Readonly<Record<string, ConnectionSession>>;

const grants = (sessions: Sessions) =>
  new Map(Object.values(sessions).map((s) => [s.origin.origin, s.scopes]));

/**
 * Fans events derived from session or active-group changes out to listeners. The store subscription
 * is created with the first listener and dropped with the last; `derive` may be async (its events
 * are then delivered once it settles).
 */
export class SessionEvents<E extends { readonly origin: string }> {
  private readonly listeners = new Set<(event: E) => void>();
  private unsubscribe: (() => void) | undefined;

  private readonly connections: Pick<ConnectionController, "getState" | "store">;
  private readonly derive: (
    before: ConnectionState,
    after: ConnectionState,
  ) => ReadonlyArray<E> | Promise<ReadonlyArray<E>>;

  constructor(
    connections: Pick<ConnectionController, "getState" | "store">,
    derive: (
      before: ConnectionState,
      after: ConnectionState,
    ) => ReadonlyArray<E> | Promise<ReadonlyArray<E>>,
  ) {
    this.connections = connections;
    this.derive = derive;
  }

  subscribe(listener: (event: E) => void): () => void {
    this.listeners.add(listener);
    if (this.unsubscribe === undefined) {
      let previous = this.connections.getState();
      this.unsubscribe = this.connections.store.subscribe((state) => {
        const before = previous;
        previous = state;
        if (
          !this.connections.getState().ready ||
          (before.sessions === state.sessions &&
            sameGroup(before.selectedGroup, state.selectedGroup))
        ) {
          return;
        }
        const events = this.derive(before, state);
        if (Array.isArray(events)) {
          this.emit(events);
        } else {
          void (async () => {
            const resolved = await events;
            const current = this.connections.getState();
            if (
              !current.ready ||
              resolved.length === 0 ||
              !sameGroup(state.selectedGroup, current.selectedGroup)
            ) {
              return;
            }
            // Account derivation can outlive the grant. Timestamp-only writes keep its scopes.
            const sent = grants(state.sessions);
            const live = grants(current.sessions);
            this.emit(resolved.filter(({ origin }) => sent.get(origin) === live.get(origin)));
          })();
        }
      });
    }
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        this.unsubscribe?.();
        this.unsubscribe = undefined;
      }
    };
  }

  private emit(events: ReadonlyArray<E>): void {
    for (const event of events) {
      for (const listener of this.listeners) {
        listener(event);
      }
    }
  }
}
