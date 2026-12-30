/**
 * `@qntx/wallet-engine/apps` — the apps composition core the main engine entry never loads: a host
 * that enables app trading imports this entry next to `createWalletEngine`, so hosts that do not
 * pay nothing. Platform-neutral like the rest of src: every I/O dependency (fetch, timers, clock)
 * is injected.
 *
 * `createApps` builds the `AppsController` (enablement state, terms acknowledgement, lifecycle on
 * the wallet's lock state) over the app definitions the host lists — providers come from per-app
 * sub-entries, so a host bundles only the apps it uses.
 *
 * Engine request adapters must forward `checkpoint` as well as the stamped origin and the
 * provider's synchronous review check to `RequestController.prepare`. A switch invalidates the
 * provider's preflight too. A refusal opens no prompt and cannot be overridden with blind signing.
 * In enablement flows, call `flow.assertActive()` before protected operations and pass the review
 * to `flow.assertActive(request)` in the synchronous check. Cancellation then rejects the approval
 * even if the adapter has not returned its id. Do not modify the input while approval is pending.
 */
export { createApps } from "./controller.ts";
export type { AppAuthorityRow, AppsController, CreateAppsOptions } from "./controller.ts";
export type { AppSocket } from "./socket.ts";
export type {
  AppApis,
  AppAuthority,
  AppContext,
  AppDefinition,
  AppDetail,
  AppError,
  AppFlow,
  AppGroup,
  AppGroupBase,
  AppGroupPatch,
  AppGroups,
  AppGroupState,
  AppId,
  AppInstance,
  AppNetworks,
  AppProvider,
  AppRequests,
  AppsEligibility,
  AppStates,
  AppsState,
  AppStatus,
  AppStorage,
  NoDetail,
} from "./types.ts";
