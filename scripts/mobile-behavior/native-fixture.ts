// oxlint-disable effecttsgo/node-builtin-import -- Observes the owned Node child's IPC events, which Effect ChildProcess does not expose.
import type * as NodeChildProcess from "node:child_process";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import { DeviceError } from "./device.ts";

interface FixtureReady {
  readonly type: "ready";
  readonly port: number;
  readonly pid: number;
}

/** Attach in the same synchronous acquisition as spawn, before the owning fiber can yield. */
export function observeNativeFixtureStartup(
  child: NodeChildProcess.ChildProcess,
  record: (stage: string) => void = () => {},
) {
  // Node emits IPC events outside Effect fibers; the deferred retains an early ready/exit result.
  const result = Deferred.makeUnsafe<FixtureReady, DeviceError>();
  let stage = "spawn requested";
  const update = (next: string) => {
    stage = next;
    record(stage);
  };
  const fail = (message: string) =>
    Deferred.doneUnsafe(result, Effect.fail(new DeviceError({ message })));
  const spawned = () => update("process spawned");
  const message = (value: unknown) => {
    if (typeof value !== "object" || value === null) return;
    const reply = value as { type?: string; port?: number; pid?: number };
    if (reply.type === "started" && reply.pid === child.pid) update("child initialized");
    if (reply.type !== "ready") return;
    if (
      reply.pid !== child.pid ||
      reply.pid === undefined ||
      typeof reply.port !== "number" ||
      !Number.isSafeInteger(reply.port) ||
      reply.port <= 0 ||
      reply.port > 65535
    ) {
      fail(`The native fixture sent invalid readiness for owned PID ${child.pid}.`);
      return;
    }
    update(`listening on port ${reply.port}`);
    Deferred.doneUnsafe(
      result,
      Effect.succeed({ type: "ready", port: reply.port, pid: reply.pid }),
    );
  };
  const exited = (code: number | null, signal: NodeJS.Signals | null) => {
    update(`exited (code ${code}, signal ${signal})`);
    fail(`The native fixture PID ${child.pid} ${stage} before ready.`);
  };
  const failed = (cause: Error) => {
    update(`process error: ${cause.message}`);
    fail(`The native fixture PID ${child.pid} failed before ready: ${cause.message}`);
  };
  child.once("spawn", spawned);
  child.on("message", message);
  child.once("exit", exited);
  child.once("error", failed);
  record(stage);
  if (child.exitCode !== null || child.signalCode !== null)
    exited(child.exitCode, child.signalCode);

  return {
    ready: Deferred.await(result).pipe(
      Effect.timeoutOrElse({
        // Cold native runners initialize a new Node process after two independent bundle builds.
        // This budget is separate from the already-running fixture's 15-second phase switch.
        duration: "60 seconds",
        orElse: () => {
          const previous = stage;
          update(`startup deadline exceeded after ${previous}`);
          return Effect.fail(
            new DeviceError({
              message: `The native fixture PID ${child.pid} did not become ready within 60 seconds (last stage: ${previous}). See remote-server.log.`,
            }),
          );
        },
      }),
    ),
    dispose() {
      child.off("spawn", spawned);
      child.off("message", message);
      child.off("exit", exited);
      child.off("error", failed);
    },
  };
}
