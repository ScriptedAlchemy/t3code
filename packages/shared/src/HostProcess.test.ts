import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import * as HostProcess from "./HostProcess.ts";

// Building the report while the SQLite workers run crashed the Windows server at startup.
it.effect("never builds a Node diagnostic report on Windows", () =>
  Effect.gen(function* () {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    const getReport = vi
      .spyOn(process.report, "getReport")
      .mockReturnValue({ header: { glibcVersionRuntime: "2.39" } });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        Object.defineProperty(process, "platform", platform);
        getReport.mockRestore();
      }),
    );
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });

    expect(yield* HostProcess.LinuxLibc).toBe("musl");
    expect(yield* HostProcess.GlibcVersion).toBeUndefined();
    expect(getReport).not.toHaveBeenCalled();
  }),
);
