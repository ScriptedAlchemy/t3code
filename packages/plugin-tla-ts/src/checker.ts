import { check, compile, parseConfig } from "tla";
import { canonicalizeJson } from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import {
  MAX_MODEL_BYTES,
  MAX_MODELS,
  MAX_STEPS,
  MODEL_DIRECTORY,
  MODEL_FILE,
  type ModelResult,
  type TlaReport,
  type TlaSnapshot,
} from "./model.ts";

// TLA-ts can reuse its prepared runtime only before Effect adds its fiber global to the Node realm.
await compile({ source: "", fileName: "initialize.tla.ts", files: new Map() });

interface Source {
  readonly name: string;
  readonly revision: string;
  readonly bytes: Uint8Array;
}

const CACHED_RESULTS = 8;
const LABEL = /^[A-Za-z_$][\w$.]{0,63}$/;
const label = (value: string | undefined, fallback: string) =>
  value !== undefined && LABEL.test(value) ? value : fallback;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const verify = Effect.fn("TlaChecker.verify")(function* ({ name, revision, bytes }: Source) {
  if (bytes.length > MAX_MODEL_BYTES) {
    return { name, revision, status: "invalid", reason: "too-large" } satisfies ModelResult;
  }
  const compiled = yield* Effect.tryPromise({
    try: () => compile({ source: decoder.decode(bytes), fileName: name, files: new Map() }),
    catch: (cause) => (cause instanceof Error ? cause.message : ""),
  }).pipe(Effect.result);
  if (compiled._tag === "Failure") {
    const position = new RegExp(`^${name.replaceAll(".", "\\.")}:(\\d+):`).exec(compiled.failure);
    return {
      name,
      revision,
      status: "invalid",
      reason: "compile",
      ...(position && { line: Number(position[1]) }),
    } satisfies ModelResult;
  }
  const result = yield* Effect.tryPromise({
    try: () =>
      check({
        ...compiled.success,
        workers: 1,
        maxSetSize: 5000,
        maxStoredValues: 100_000,
        maxHeapObjects: 10_000,
        onPrint: () => {},
      }),
    catch: () => "check-failed" as const,
  }).pipe(Effect.option);
  if (Option.isNone(result)) {
    return {
      name,
      revision,
      status: "inconclusive",
      reason: "error",
      states: 0,
      depth: 0,
    } as const;
  }
  const { status, violation, distinctStates: states, depth } = result.value;
  if (status === "success") {
    const config = parseConfig(compiled.success.config);
    const checks =
      config.invariants.length + config.properties.length + config.postconditions.length;
    const reason =
      states === 0 ? "no-states" : checks === 0 && !config.checkDeadlock && "no-properties";
    return reason
      ? ({ name, revision, status: "inconclusive", reason, states, depth } as const)
      : ({ name, revision, status: "checked", states, depth } as const);
  }
  if (status === "error" || (violation === undefined && status !== "deadlock")) {
    return { name, revision, status: "inconclusive", reason: "error", states, depth } as const;
  }
  // The first trace step is the initial state, which no action produced.
  const steps = (violation?.trace ?? []).slice(1).map((step) => label(step.action, "step"));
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
  } as const;
});

export const makeChecker = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const sha256 = (bytes: Uint8Array) => digest.digestHex(Digest.sha256, bytes);
  const cache = new Map<string, ModelResult>();

  const readModel = Effect.fn("TlaChecker.readModel")(
    function* (file: string) {
      const handle = yield* fs.open(file, { flag: "r", noFollow: true });
      if ((yield* handle.stat).type !== "File") return undefined;
      const buffer = new Uint8Array(MAX_MODEL_BYTES + 1);
      let length = 0;
      while (length < buffer.length) {
        const count = yield* handle.read(buffer.subarray(length));
        if (count === 0) break;
        length += count;
      }
      return buffer.subarray(0, length);
    },
    Effect.scoped,
    Effect.orElseSucceed(() => undefined),
  );

  const scan = Effect.fn("TlaChecker.scan")(function* (root: string) {
    const directory = path.join(root, MODEL_DIRECTORY);
    const info = yield* fs.lstat(directory).pipe(Effect.option);
    const entries =
      Option.isSome(info) && info.value.type === "Directory"
        ? yield* fs.readDirectoryEntries(directory).pipe(Effect.orElseSucceed(() => []))
        : [];
    const names = entries
      .filter((entry) => entry.type === "File" && MODEL_FILE.test(entry.name))
      .map((entry) => entry.name)
      .toSorted();
    const sources: Source[] = [];
    for (const name of names.slice(0, MAX_MODELS)) {
      const bytes = yield* readModel(path.join(directory, name));
      if (bytes) sources.push({ name, bytes, revision: yield* sha256(bytes) });
    }
    const omitted = Math.max(0, names.length - MAX_MODELS);
    const listing = sources.map(({ name, revision }) => [name, revision]);
    const revision = yield* sha256(encoder.encode(canonicalizeJson([omitted, listing])));
    return { sources, omitted, revision };
  });

  const checkSource = Effect.fn("TlaChecker.checkSource")(function* (source: Source) {
    const cached = cache.get(source.revision);
    const result = cached ? { ...cached, name: source.name } : yield* verify(source);
    cache.delete(source.revision);
    cache.set(source.revision, result);
    for (const stale of cache.keys()) {
      if (cache.size <= CACHED_RESULTS) break;
      cache.delete(stale);
    }
    return result;
  });

  return {
    check: Effect.fn("TlaChecker.check")(function* (root: string) {
      const { sources, omitted, revision } = yield* scan(root);
      const models = yield* Effect.forEach(sources, checkSource);
      return { revision, models, omitted } satisfies TlaReport;
    }),
    revalidate: Effect.fn("TlaChecker.revalidate")(function* (root: string) {
      const { sources, omitted, revision } = yield* scan(root);
      const models = sources.map(({ name, revision }) => ({ name, revision }));
      return { revision, models, omitted } satisfies TlaSnapshot;
    }),
  };
});
