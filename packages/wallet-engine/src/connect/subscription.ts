import { sameGroup } from "./controller.ts";
import type {
  AccountGroup,
  ConnectionController,
  ConnectionSession,
  ConnectionState,
} from "./controller.ts";

type Sessions = Readonly<Record<string, ConnectionSession>>;

export const byOrigin = (
  sessions: Sessions,
  include?: (session: ConnectionSession) => boolean,
): Map<string, ConnectionSession> => {
  const all = Object.values(sessions);
  return new Map(
    (include === undefined ? all : all.filter(include)).map((s) => [s.origin.origin, s]),
  );
};

const scopeFingerprint = (
  session: ConnectionSession,
  selectedGroup: AccountGroup | undefined,
  prefix: string,
  extra?: (session: ConnectionSession) => string,
): string => {
  if (!sameGroup(session.group, selectedGroup)) {
    return "";
  }
  const accounts = Object.entries(session.scopes)
    .filter(([network]) => network.startsWith(prefix))
    .flatMap(([, scope]) => scope.accounts.map((a) => a.slice(a.lastIndexOf(":") + 1)))
    .join(",");
  return accounts === "" || extra === undefined ? accounts : `${accounts}@${extra(session)}`;
};

/**
 * The origins whose `prefix` scope accounts (or optional `extra` discriminator) changed between two
 * snapshots, each with the session after the write (`undefined` when gone).
 */
export function diffScopeSessions(
  before: ConnectionState,
  after: ConnectionState,
  prefix: string,
  extra?: (session: ConnectionSession) => string,
): ReadonlyArray<{ origin: string; session: ConnectionSession | undefined }> {
  const events: Array<{ origin: string; session: ConnectionSession | undefined }> = [];
  const prev = byOrigin(before.sessions);
  const next = byOrigin(after.sessions);
  for (const [origin, session] of prev) {
    const now = next.get(origin);
    const was = scopeFingerprint(session, before.selectedGroup, prefix, extra);
    const is = now === undefined ? "" : scopeFingerprint(now, after.selectedGroup, prefix, extra);
    if (was !== is) {
      events.push({ origin, session: now });
    }
  }
  for (const [origin, session] of next) {
    if (!prev.has(origin) && scopeFingerprint(session, after.selectedGroup, prefix, extra) !== "") {
      events.push({ origin, session });
    }
  }
  return events;
}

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
            const sent = byOrigin(state.sessions);
            const live = byOrigin(current.sessions);
            this.emit(
              resolved.filter(
                ({ origin }) => sent.get(origin)?.scopes === live.get(origin)?.scopes,
              ),
            );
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
