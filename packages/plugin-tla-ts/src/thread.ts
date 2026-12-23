import * as NodeWorkerThreads from "node:worker_threads";

import { check, compile, parseConfig } from "tla";

import { MAX_MODEL_BYTES, MAX_STEPS, STEP, type ModelResult, type Source } from "./model.ts";

const LABEL = /^[A-Za-z_$][\w$.]{0,63}$/;
const label = (value: string | undefined, fallback: string) =>
  value !== undefined && LABEL.test(value) ? value : fallback;
const decoder = new TextDecoder();

async function verify({ name, revision, bytes }: Source): Promise<ModelResult> {
  if (bytes.length > MAX_MODEL_BYTES) {
    return { name, revision, status: "invalid", reason: "too-large" };
  }
  const stopped = (states: number, depth: number) =>
    ({ name, revision, status: "inconclusive", reason: "error", states, depth }) as const;
  let compiled;
  try {
    compiled = await compile({
      source: decoder.decode(bytes),
      fileName: name,
      files: new Map(),
    });
  } catch (cause) {
    // Only a position in the model shows that the model is at fault rather than the host.
    const position = new RegExp(`^${name.replaceAll(".", "\\.")}:(\\d+):`).exec(
      cause instanceof Error ? cause.message : "",
    );
    return position
      ? { name, revision, status: "invalid", reason: "compile", line: Number(position[1]) }
      : stopped(0, 0);
  }
  const { config } = compiled;
  const result = await check({
    ...compiled,
    workers: 1,
    maxSetSize: 5000,
    maxStoredValues: 100_000,
    maxHeapObjects: 10_000,
    onPrint: () => {},
  }).catch(() => undefined);
  if (!result) return stopped(0, 0);
  const { status, violation, distinctStates: states, depth } = result;
  if (status === "success") {
    const { invariants, properties, postconditions, checkDeadlock } = parseConfig(config);
    const checks = invariants.length + properties.length + postconditions.length;
    const reason = states === 0 ? "no-states" : checks === 0 && !checkDeadlock && "no-properties";
    return reason
      ? { name, revision, status: "inconclusive", reason, states, depth }
      : { name, revision, status: "checked", states, depth };
  }
  if (status === "error" || (violation === undefined && status !== "deadlock")) {
    return stopped(states, depth);
  }
  // The first trace step is the initial state, which no action produced.
  const steps = (violation?.trace ?? []).slice(1).map((step) => {
    const withArguments = step.label?.replace(/ line \d+, col \d+ .*$/s, "");
    return withArguments !== undefined && STEP.test(withArguments)
      ? withArguments
      : label(step.action, "step");
  });
  return {
    name,
    revision,
    status: "violation",
    kind: status,
    property: label(violation?.name, status),
    steps: steps.slice(0, MAX_STEPS),
    omittedSteps: Math.max(0, steps.length - MAX_STEPS),
    states,
    depth,
  };
}

const port = NodeWorkerThreads.parentPort;
port?.on("message", async (source: Source) => port.postMessage(await verify(source)));
