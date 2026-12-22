// oxlint-disable effecttsgo/node-builtin-import -- TLA-ts must load before Effect does, so this test stays outside the Effect runtime.
import * as NodeFS from "node:fs";
import { check, compile } from "tla";
import { expect, it } from "vite-plus/test";

const read = (name: string) =>
  NodeFS.readFileSync(
    new URL(`../../../apps/server/src/orchestration-v2/${name}`, import.meta.url),
    "utf8",
  );
const model = read("wakeDelivery.tla.ts");
const rules = read("wakeDelivery.ts");

const verify = async (source: string) => {
  const compiled = await compile({
    source: model,
    fileName: "wakeDelivery.tla.ts",
    files: new Map([["wakeDelivery.ts", source]]),
  });
  const { status, violation, distinctStates } = await check({
    ...compiled,
    workers: 1,
    onPrint: () => {},
  });
  return {
    status,
    property: violation?.name,
    steps: violation?.trace.slice(1).map((step) => step.action),
    explored: distinctStates > 50,
  };
};

it("releases a replaced session whatever the orchestrator does with its wake", async () => {
  expect(await verify(rules)).toMatchObject({ status: "success", explored: true });
});

it.each([
  { removed: 'delivery === "text" || ', steps: ["finishWork", "dispatchWake", "endRun"] },
  { removed: "run.endedUnstarted || ", steps: ["finishWork", "dispatchWake", "endRun"] },
  { removed: " || run.session !== source", steps: ["finishWork", "dispatchWake", "endRun"] },
])("fails once the shipped rule loses `$removed`", async ({ removed, steps }) => {
  expect(rules).toContain(removed);
  expect(await verify(rules.replace(removed, ""))).toMatchObject({
    property: "sourceIsReleased",
    steps: expect.arrayContaining(steps),
  });
});
