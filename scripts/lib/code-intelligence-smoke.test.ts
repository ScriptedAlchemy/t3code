import * as NodeURL from "node:url";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { smokeCodeIntelligenceProcess } from "./code-intelligence-smoke.ts";

const serverEntry = NodeURL.fileURLToPath(new URL("../../apps/server/src/bin.ts", import.meta.url));

it.live("answers a code query through the server's analysis process", () =>
  smokeCodeIntelligenceProcess(process.execPath, [
    "--experimental-strip-types",
    "--liftoff-only",
    serverEntry,
  ]),
);

it.live("fails when the analysis process exits without answering", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      smokeCodeIntelligenceProcess(process.execPath, ["-e", "process.exit(3)"]),
    );
    assert.equal(error._tag, "CodeIntelligenceSmokeError");
    assert.include(error.detail, "exited with 3");
  }),
);

it.live.each([
  { changed: true, path: "src/other.ts", exitCode: 0, detail: "src/other.ts" },
  { changed: false, path: "src/a.ts", exitCode: 0, detail: "did not create a generation" },
  { changed: true, path: "src/a.ts", exitCode: 3, detail: "exited with 3" },
])("rejects an invalid smoke outcome ($detail)", ({ changed, path, exitCode, detail }) =>
  Effect.gen(function* () {
    const worker = `process.once("message", ({ type }) => {
      if (type === "build") {
        process.send({ built: { changed: ${changed} } }, () => process.exit(0));
      } else {
        process.send({ result: { nodes: [{ name: "caller", path: ${JSON.stringify(path)} }] } },
          () => process.exit(${exitCode}));
      }
    });`;
    const error = yield* Effect.flip(
      smokeCodeIntelligenceProcess(process.execPath, ["-e", worker, "--"]),
    );
    assert.equal(error._tag, "CodeIntelligenceSmokeError");
    assert.include(error.detail, detail);
  }),
);
