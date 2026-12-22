// oxlint-disable effecttsgo/node-builtin-import -- Federated Node adapters run without host process services.
import * as NodeChildProcess from "node:child_process";

export interface OwnedCommandOptions {
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly maxBuffer: number;
  readonly signal?: AbortSignal | undefined;
}

// Only this process holds the other end of the shell's stdin, and the system closes it however the
// process dies. The guard then kills the command, which a timer in the dead process cannot do.
const guard = `
[ -e "$1" ] || exit 127
exec 3<&0 </dev/null
"$@" 3<&- &
command=$!
( read -r _ <&3; kill -9 "$command" ) >/dev/null 2>&1 &
guard=$!
exec 3<&-
wait "$command"
status=$?
kill -9 "$guard" 2>/dev/null
exit "$status"
`;

/**
 * Runs a POSIX command that cannot outlive this process, even after SIGKILL. Resolves with its
 * stdout. Abort and timeout reject once the command is gone. A missing executable rejects with
 * code ENOENT.
 */
export function runOwnedCommand(
  executable: string,
  args: ReadonlyArray<string>,
  { env, timeoutMs, maxBuffer, signal }: OwnedCommandOptions,
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("Command aborted."));
    let stopped: string | undefined;
    let result: { readonly error: Error | null; readonly stdout: string } | undefined;
    const child = NodeChildProcess.execFile(
      "/bin/sh",
      ["-c", guard, "sh", executable, ...args],
      { env, maxBuffer, killSignal: "SIGKILL" },
      (error, stdout) => {
        result = { error, stdout };
      },
    );
    const stop = (reason: string) => {
      stopped ??= reason;
      child.stdin?.destroy();
    };
    const abort = () => stop("Command aborted.");
    // oxlint-disable-next-line effecttsgo/global-timers -- The caller is a plain Promise adapter.
    const timer = setTimeout(() => stop("Command timed out."), timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    child.once("close", () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (stopped !== undefined) return reject(new Error(stopped));
      if (result === undefined) return reject(new Error("Command failed."));
      if (result.error === null) return resolve(result.stdout);
      reject(
        "code" in result.error && result.error.code === 127
          ? Object.assign(new Error("Command not found."), { code: "ENOENT" })
          : result.error,
      );
    });
  });
}
