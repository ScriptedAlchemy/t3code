import { expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import { DeviceError } from "./device.ts";
import { stopMetro } from "./session.ts";

const mockKillFailure = (failure: Error) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      vi.spyOn(process, "kill").mockImplementation(() => {
        throw failure;
      }),
    ),
    (spy) => Effect.sync(() => spy.mockRestore()),
  );

it.effect("preserves the startup failure when the owned Metro group has already exited", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const kill = yield* mockKillFailure(
        Object.assign(new Error("kill ESRCH"), { code: "ESRCH" }),
      );
      const primary = new DeviceError({ message: "Metro did not answer." });
      const failure = yield* Effect.scoped(
        Effect.acquireRelease(Effect.succeed(4242), stopMetro).pipe(
          Effect.andThen(Effect.fail(primary)),
        ),
      ).pipe(Effect.flip);

      expect(failure).toBe(primary);
      yield* stopMetro(undefined);
      expect(kill).toHaveBeenCalledExactlyOnceWith(-4242, "SIGTERM");
    }),
  ),
);

it.effect.each(["EPERM", "EINVAL", null])("preserves unexpected Metro cleanup failure %s", (code) =>
  Effect.scoped(
    Effect.gen(function* () {
      const failure = Object.assign(
        new Error(code ?? "Unexpected signal failure"),
        code === null ? {} : { code },
      );
      yield* mockKillFailure(failure);
      const exit = yield* stopMetro(4242).pipe(Effect.exit);

      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure") expect(Cause.squash(exit.cause)).toBe(failure);
    }),
  ),
);
