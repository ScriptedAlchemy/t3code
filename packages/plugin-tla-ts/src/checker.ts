import * as NodeProcess from "node:process";
import * as NodeWorkerThreads from "node:worker_threads";

import { canonicalizeJson } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";

import {
  MAX_MODEL_BYTES,
  MAX_MODELS,
  MODEL_DIRECTORY,
  MODEL_FILE,
  ModelResult,
  isVerdict,
  type Source,
  type TlaReport,
  type TlaSnapshot,
} from "./model.ts";

/** Only the checkouts that asked most recently have their models checked and their results kept. */
const MAX_CHECKOUTS = 64;
const CACHED_RESULTS = MAX_CHECKOUTS * MAX_MODELS;
/** How long a reply waits for running checks, so a quick one still reaches the turn that asked. */
const GRACE = "300 millis";
/** Lets later models run after one that cannot finish within the host's two-minute silence limit. */
const CHECK_LIMIT_MS = 45_000;
/** Stands in for the content of a model that cannot be read, which still needs a revision. */
const UNREADABLE = "unreadable";
const StoredResults = Schema.fromJsonString(
  Schema.Struct({ checker: Schema.String, results: Schema.Array(ModelResult) }),
);
const decodeStored = Schema.decodeUnknownEffect(StoredResults);
const encodeStored = Schema.encodeEffect(StoredResults);
const encoder = new TextEncoder();

export const makeChecker = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const sha256 = (bytes: Uint8Array) => digest.digestHex(Digest.sha256, bytes);
  const threadFile = path.join(import.meta.dirname, `thread${path.extname(import.meta.filename)}`);
  const cache = new Map<string, ModelResult>();
  /** Models earlier workers gave up on, oldest first. They run last and in turn, so none starves another. */
  const slow = new Map<string, ModelResult>();
  /** The models each checkout needs a result for, as its latest request read them. */
  const wanted = new Map<string, ReadonlyArray<Source>>();
  const finished = yield* Queue.unbounded<void>();
  let progress = Deferred.makeUnsafe<void>();
  let thread: NodeWorkerThreads.Worker | undefined;
  let running: { readonly source: Source; readonly limit: NodeJS.Timeout } | undefined;
  let store: { readonly file: string; readonly checker: string } | undefined;

  const stopThread = () => {
    clearTimeout(running?.limit);
    running = undefined;
    const stopping = thread;
    thread = undefined;
    return stopping?.terminate();
  };

  const finish = (result: ModelResult) => {
    clearTimeout(running?.limit);
    running = undefined;
    cache.set(result.revision, result);
    slow.delete(result.revision);
    const kept = new Set([...wanted.values()].flat().map(({ revision }) => revision));
    for (const stale of cache.keys()) {
      if (cache.size <= CACHED_RESULTS) break;
      if (!kept.has(stale)) cache.delete(stale);
    }
    Queue.offerUnsafe(finished, undefined);
    advance();
  };

  const giveUp = (reason: "error" | "timeout") => {
    const source = running?.source;
    void stopThread();
    if (!source) return;
    const { name, revision } = source;
    finish({ name, revision, status: "inconclusive", reason, states: 0, depth: 0 });
  };

  const startThread = () => {
    const started = new NodeWorkerThreads.Worker(threadFile);
    const failed = () => {
      if (thread === started) giveUp("error");
    };
    started.on("message", (result: ModelResult) => {
      if (thread === started) finish(result);
    });
    started.on("error", failed);
    started.on("exit", failed);
    return started;
  };

  /** Keeps one check running while any checkout wants a result, and stops one nobody wants. */
  const advance = () => {
    const sources = [...wanted.values()].flat().filter(({ revision }) => !cache.has(revision));
    if (running) {
      const { revision } = running.source;
      if (sources.some((source) => source.revision === revision)) return;
      void stopThread();
    }
    const tried = [...slow.keys()];
    const [source] = sources.toSorted(
      (a, b) => tried.indexOf(a.revision) - tried.indexOf(b.revision),
    );
    if (!source) return;
    // oxlint-disable-next-line effecttsgo/global-timers -- Thread events drive this outside any fiber.
    running = { source, limit: setTimeout(() => giveUp("timeout"), CHECK_LIMIT_MS) };
    thread ??= startThread();
    thread.postMessage(source, []);
  };

  const restore = Effect.fn("TlaChecker.restore")(function* (directory: string) {
    const file = path.join(directory, "results.json");
    // The bundled thread holds the whole checker, so a new release or runtime never reuses older verdicts.
    const checker = `${process.version} ${yield* sha256(yield* fs.readFile(threadFile))}`;
    store = { file, checker };
    const stored = yield* fs.readFileString(file).pipe(Effect.flatMap(decodeStored));
    if (stored.checker !== checker) return;
    for (const result of stored.results) {
      if (isVerdict(result)) cache.set(result.revision, result);
      else slow.set(result.revision, result);
    }
  }, Effect.ignore());

  const save = Effect.fn("TlaChecker.save")(function* () {
    if (!store) return;
    const results = [...slow.values(), ...cache.values()]
      .filter(
        (result) =>
          isVerdict(result) || (result.status === "inconclusive" && result.reason === "timeout"),
      )
      .slice(-CACHED_RESULTS);
    const contents = yield* encodeStored({ checker: store.checker, results });
    yield* fs.writeFileString(`${store.file}.tmp`, contents, { mode: 0o600 });
    yield* fs.rename(`${store.file}.tmp`, store.file);
  }, Effect.ignore());

  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      wanted.clear();
      await stopThread();
    }),
  );
  yield* Queue.take(finished).pipe(
    Effect.andThen(save()),
    Effect.andThen(
      Effect.sync(() => {
        Deferred.doneUnsafe(progress, Effect.void);
        progress = Deferred.makeUnsafe<void>();
      }),
    ),
    Effect.forever,
    Effect.forkScoped,
  );

  const readModel = Effect.fn("TlaChecker.readModel")(
    function* (file: string) {
      // Windows has no such flag; the scan lists only regular files.
      const noFollow = NodeProcess.platform !== "win32";
      const handle = yield* fs.open(file, { flag: "r", noFollow });
      if ((yield* handle.stat).type !== "File") return undefined;
      const buffer = new Uint8Array(MAX_MODEL_BYTES + 1);
      let length = 0;
      while (length < buffer.length) {
        const count = yield* handle.read(buffer.subarray(length));
        if (count === 0) break;
        length += count;
      }
      return buffer.slice(0, length);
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
    const named = entries
      .filter((entry) => MODEL_FILE.test(entry.name))
      .toSorted((a, b) => (a.name < b.name ? -1 : 1));
    const files: { name: string; revision: string; bytes: Uint8Array | undefined }[] = [];
    for (const { name, type } of named.slice(0, MAX_MODELS)) {
      const bytes = type === "File" ? yield* readModel(path.join(directory, name)) : undefined;
      files.push({ name, bytes, revision: yield* sha256(bytes ?? encoder.encode(UNREADABLE)) });
    }
    const omitted = Math.max(0, named.length - MAX_MODELS);
    const listing = files.map(({ name, revision }) => [name, revision]);
    const revision = yield* sha256(encoder.encode(canonicalizeJson([omitted, listing])));
    return { files, omitted, revision };
  });

  return {
    /** Reuses the verdicts kept in `directory` and keeps new ones there. */
    restore,
    /** Reports what is known after at most `GRACE`. Unfinished models are `pending` and keep running. */
    check: Effect.fn("TlaChecker.check")(function* (root: string) {
      const { files, omitted, revision } = yield* scan(root);
      const sources = files.flatMap(({ bytes, ...file }) => (bytes ? [{ ...file, bytes }] : []));
      const unfinished = () => sources.filter((source) => !cache.has(source.revision));
      wanted.delete(root);
      wanted.set(root, sources);
      for (const stale of wanted.keys()) {
        if (wanted.size <= MAX_CHECKOUTS) break;
        wanted.delete(stale);
      }
      advance();
      yield* Effect.suspend(() => Deferred.await(progress)).pipe(
        Effect.repeat({ while: () => unfinished().length > 0 }),
        Effect.when(Effect.sync(() => unfinished().length > 0)),
        Effect.timeoutOption(GRACE),
      );
      const models = files.map(({ name, revision, bytes }): ModelResult => {
        if (!bytes) return { name, revision, status: "invalid", reason: "unreadable" };
        const result = cache.get(revision);
        return result ? { ...result, name } : { name, revision, status: "pending" };
      });
      return { revision, models, omitted } satisfies TlaReport;
    }),
    revalidate: Effect.fn("TlaChecker.revalidate")(function* (root: string) {
      const { files, omitted, revision } = yield* scan(root);
      const models = files.map(({ name, revision }) => ({ name, revision }));
      return { revision, models, omitted } satisfies TlaSnapshot;
    }),
  };
});
