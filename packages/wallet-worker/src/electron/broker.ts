/**
 * The main-process broker: one live kernel utility per app, ports served only to the owning
 * webContents' top frame at exactly the configured origin. Every Electron object enters through the
 * structural types below — nothing here imports electron, so the whole state machine is
 * unit-testable in plain Node.
 *
 * Lifecycle: the first accepted webContents owns the kernel until `release` (destroyed, crashed, or
 * main-frame navigation); ownership survives lock/respawn. At most one kernel process is alive: a
 * respawn kills the running kernel and forks only after its exit, with newer requests replacing a
 * queued one. `lockAll` labels the exit "background" and gives the renderer 2000 ms to kill the
 * kernel itself; the exit that follows never additionally reports "crashed".
 */
import { int, obj, validate } from "@qntx/wallet/protocol";

import { exportTarget } from "../export.ts";
import { commandRules, isIdleMinutes } from "../shared.ts";
import { listenControl } from "./commands.ts";
import type { CommandHost, CommandChannel, ControlPort } from "./commands.ts";
import type { SafeStorageDevice } from "./device.ts";
import { complete, reveal } from "./reveal.ts";
import type { ExportHost, ReplyPort, SetTimer } from "./reveal.ts";

export type BrokerDeps = {
  readonly origin: string;
  readonly commands?: CommandHost;
  readonly device?: SafeStorageDevice;
  readonly channel: () => { port1: ControlPort; port2: unknown };
  readonly exports?: ExportHost;
  /** Absolute vault directory; main creates it before use. */
  readonly dir: string;
  readonly fork: () => KernelProcess;
  readonly hasSingleInstanceLock: () => boolean;
  readonly setTimer: SetTimer;
};

export type KernelProcess = {
  /** The init message plus the renderer's transferred port. */
  readonly postMessage: (message: unknown, transfer: ReadonlyArray<unknown>) => void;
  readonly kill: () => void;
  readonly onExit: (cb: () => void) => void;
};

export type SenderFrame = {
  readonly origin: string;
  // Electron types senderFrame null when the sender is gone — the external shape forces null.
  // oxlint-disable-next-line typescript/no-restricted-types -- WebFrameMain is null-typed, not undefined
  readonly top: SenderFrame | null;
  readonly send: (channel: string, message: unknown) => void;
};

export type Contents = {
  readonly id: number;
  readonly isDestroyed: () => boolean;
};

export type Broker = {
  /** Ipc "qntx-wallet:port" */
  readonly onPort: (
    contents: Contents,
    // oxlint-disable-next-line typescript/no-restricted-types -- IpcMainEvent.senderFrame is null-typed, not undefined
    frame: SenderFrame | null,
    message: unknown,
    ports: ReadonlyArray<unknown>,
  ) => void;
  readonly onCancel: (contents: Contents, frame: SenderFrame | undefined, message: unknown) => void;
  readonly probeDeviceFactor: (
    contents: Contents,
    // oxlint-disable-next-line typescript/no-restricted-types -- IpcMainEvent.senderFrame is null-typed, not undefined
    frame: SenderFrame | null,
    message: unknown,
  ) => Promise<boolean>;
  readonly onExport: (
    contents: Contents,
    frame: SenderFrame | undefined,
    message: unknown,
    reply: ReplyPort,
  ) => void;
  /** Ipc "qntx-wallet:kill" */
  readonly onKill: (contents: Contents, message: unknown) => void;
  /** WebContents destroyed / render-process-gone / main-frame navigation */
  readonly release: (contents: Contents) => void;
  /** Suspend, lock-screen, shutdown, or the app */
  readonly lockAll: () => void;
  /** Before-quit, dispose */
  readonly killAll: () => void;
};

const LOCK_KILL_MS = 2000;

type ExitReason = "crashed" | "background" | "unavailable";

function isPortRequest(
  message: unknown,
): message is { readonly id: number; readonly idleMinutes: 5 | 15 | 60 } {
  if (typeof message !== "object" || message === null || Array.isArray(message)) {
    return false;
  }
  if (Object.getPrototypeOf(message) !== Object.prototype) {
    return false;
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- narrowed to a plain object above
  const request = message as Record<string, unknown>;
  return (
    Object.keys(request).sort().join(",") === "id,idleMinutes" &&
    typeof request["id"] === "number" &&
    Number.isSafeInteger(request["id"]) &&
    request["id"] >= 0 &&
    isIdleMinutes(request["idleMinutes"])
  );
}

function isKillMessage(message: unknown): message is { readonly id: number } {
  if (typeof message !== "object" || message === null || Array.isArray(message)) {
    return false;
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- checked for object shape above
  const kill = message as Record<string, unknown>;
  return typeof kill["id"] === "number" && Number.isSafeInteger(kill["id"]);
}

function closePort(port: unknown): void {
  if (
    typeof port === "object" &&
    port !== null &&
    "close" in port &&
    typeof port.close === "function"
  ) {
    // oxlint-disable-next-line typescript/no-unsafe-call -- narrowed to a function above
    port.close();
  }
}

function snapshot({ policy, locale }: CommandHost) {
  const { confirm, allowDataKey, methods } = policy;
  if (typeof confirm !== "function" || typeof allowDataKey !== "function") {
    throw new TypeError("invalid command policy callbacks");
  }
  return { confirm, allowDataKey, rules: commandRules({ locale, methods }) };
}

export function createBroker(deps: BrokerDeps): Broker {
  const host = deps.commands === undefined ? undefined : snapshot(deps.commands);
  let commands: CommandChannel | undefined;
  let owner: Contents | undefined;
  let ownerFrame: SenderFrame | undefined;
  /** The live kernel and the spawn id it serves, or undefined. */
  let live: { readonly id: number; readonly child: KernelProcess; killed: boolean } | undefined;
  /** The fork waiting for the live kernel's exit; a newer request replaces it. */
  let queued:
    | { readonly id: number; readonly idleMinutes: 5 | 15 | 60; readonly port: unknown }
    | undefined;
  /** The lockAll kill timer's cancel, while armed. */
  let cancelLockKill: (() => void) | undefined;
  /** True between lockAll's background exit and the kernel's exit — no crashed is owed. */
  let locking = false;
  let abortExport: (() => void) | undefined;

  const stopConsent = (): void => {
    commands?.cancel();
    commands?.close();
    commands = undefined;
    abortExport?.();
  };

  const sendExit = (frame: SenderFrame, id: number, reason: ExitReason): void => {
    frame.send("qntx-wallet:exit", { id, reason });
  };

  const dropQueued = (reason: ExitReason | undefined): void => {
    const pending = queued;
    queued = undefined;
    if (pending !== undefined) {
      closePort(pending.port);
      if (
        reason !== undefined &&
        ownerFrame !== undefined &&
        owner !== undefined &&
        !owner.isDestroyed()
      ) {
        sendExit(ownerFrame, pending.id, reason);
      }
    }
  };

  const forkFor = (id: number, idleMinutes: 5 | 15 | 60, port: unknown): void => {
    const child = deps.fork();
    const kernel = { id, child, killed: false };
    live = kernel;
    child.onExit(() => {
      if (live !== kernel) {
        return;
      }
      stopConsent();
      live = undefined;
      cancelLockKill?.();
      cancelLockKill = undefined;
      const backgroundOnly = locking;
      locking = false;
      // A killed kernel owes no crash report when a lock already announced the exit; a crash
      // (or a renderer-less kill) reports crashed to the still-alive owner.
      if (
        !backgroundOnly &&
        owner !== undefined &&
        ownerFrame !== undefined &&
        !owner.isDestroyed()
      ) {
        sendExit(ownerFrame, kernel.id, "crashed");
      }
      const pending = queued;
      queued = undefined;
      if (pending !== undefined) {
        forkFor(pending.id, pending.idleMinutes, pending.port);
      }
    });
    const transfer = [port];
    if (host !== undefined || deps.device !== undefined) {
      const { port1, port2 } = deps.channel();
      transfer.push(port2);
      commands = listenControl(
        port1,
        host,
        () =>
          owner !== undefined && !owner.isDestroyed() && deps.hasSingleInstanceLock()
            ? owner.id
            : undefined,
        () => abortExport !== undefined,
        deps.setTimer,
        deps.device,
      );
    }
    child.postMessage(
      {
        t: "init",
        idleMinutes,
        dir: deps.dir,
        ...(deps.exports === undefined ? {} : { isolatedExports: true }),
        ...(host === undefined ? {} : { commands: host.rules }),
        ...(deps.device === undefined ? {} : { deviceFactor: "safeStorage" }),
      },
      transfer,
    );
  };

  const requestFork = (id: number, idleMinutes: 5 | 15 | 60, port: unknown): void => {
    if (live === undefined) {
      forkFor(id, idleMinutes, port);
      return;
    }
    // The previous kernel has not exited yet: kill it (once) and queue this request; a newer
    // request replaces the queued one, whose port is dropped and answered crashed.
    dropQueued("crashed");
    queued = { id, idleMinutes, port };
    if (!live.killed) {
      live.killed = true;
      live.child.kill();
    }
  };

  return {
    onPort(contents, frame, message, ports) {
      // A replied refusal never closes the port: the renderer closes it itself after consuming
      // the exit, so the close event can never beat the message. Only a refusal with nobody to
      // reply to drops the port here.
      const refuse = (id: number | undefined): void => {
        if (id !== undefined && frame !== null) {
          sendExit(frame, id, "unavailable");
          return;
        }
        for (const port of ports) {
          closePort(port);
        }
      };

      const valid = isPortRequest(message) && ports.length === 1;
      const id =
        typeof message === "object" &&
        message !== null &&
        "id" in message &&
        typeof message.id === "number"
          ? message.id
          : undefined;
      // Frame checks: the sender must be its own top frame at exactly the configured origin
      // (string equality — Node's URL parses custom schemes to "null").
      const frameOk = frame !== null && frame.top === frame && frame.origin === deps.origin;
      if (!valid || !frameOk) {
        refuse(id);
        return;
      }
      if (!deps.hasSingleInstanceLock() || (owner !== undefined && owner !== contents)) {
        refuse(message.id);
        return;
      }
      stopConsent();
      owner = contents;
      ownerFrame = frame;
      requestFork(message.id, message.idleMinutes, ports[0]);
    },

    async probeDeviceFactor(contents, frame, message) {
      const request = validate(obj({ id: int(0, Number.MAX_SAFE_INTEGER) }), message);
      const frameOk = frame !== null && frame.top === frame && frame.origin === deps.origin;
      if (
        request === undefined ||
        !frameOk ||
        contents.isDestroyed() ||
        deps.device === undefined ||
        !deps.hasSingleInstanceLock()
      ) {
        return false;
      }
      try {
        return await deps.device.available();
      } catch {
        return false;
      }
    },

    onCancel(contents, frame, message) {
      if (
        contents === owner &&
        frame !== undefined &&
        frame === ownerFrame &&
        isKillMessage(message) &&
        live?.id === message.id
      ) {
        commands?.cancel();
      }
    },

    onExport(contents, frame, message, reply) {
      const request = validate(
        obj({ id: int(0, Number.MAX_SAFE_INTEGER), target: exportTarget }),
        message,
      );
      if (request === undefined) {
        complete(reply, "invalid-input");
        return;
      }
      if (
        deps.exports === undefined ||
        contents !== owner ||
        contents.isDestroyed() ||
        frame === undefined ||
        frame !== ownerFrame ||
        frame.top !== frame ||
        frame.origin !== deps.origin ||
        live === undefined ||
        live.id !== request.id ||
        live.killed ||
        locking ||
        !deps.hasSingleInstanceLock()
      ) {
        complete(reply, "unavailable");
        return;
      }
      if (abortExport !== undefined || commands?.busy() === true) {
        complete(reply, "conflict");
        return;
      }
      abortExport = reveal(
        deps.exports,
        contents.id,
        live.child.postMessage,
        request.target,
        reply,
        deps.setTimer,
        () => {
          abortExport = undefined;
        },
      );
    },

    onKill(contents, message) {
      if (contents !== owner || live === undefined || !isKillMessage(message)) {
        return;
      }
      if (message.id !== live.id) {
        return;
      }
      stopConsent();
      if (!live.killed) {
        live.killed = true;
        live.child.kill();
      }
    },

    release(contents) {
      if (contents !== owner) {
        return;
      }
      stopConsent();
      owner = undefined;
      ownerFrame = undefined;
      dropQueued(undefined);
      cancelLockKill?.();
      cancelLockKill = undefined;
      locking = false;
      if (live !== undefined && !live.killed) {
        live.killed = true;
        live.child.kill();
      }
    },

    lockAll() {
      stopConsent();
      if (live === undefined || owner === undefined || ownerFrame === undefined) {
        return;
      }
      if (!owner.isDestroyed()) {
        sendExit(ownerFrame, live.id, "background");
      }
      locking = true;
      cancelLockKill?.();
      cancelLockKill = deps.setTimer(LOCK_KILL_MS, () => {
        cancelLockKill = undefined;
        if (live !== undefined && !live.killed) {
          live.killed = true;
          live.child.kill();
        }
      });
    },

    killAll() {
      stopConsent();
      dropQueued(undefined);
      cancelLockKill?.();
      cancelLockKill = undefined;
      if (live !== undefined) {
        locking = true; // exits after killAll owe nobody a report
        if (!live.killed) {
          live.killed = true;
          live.child.kill();
        }
      }
    },
  };
}
