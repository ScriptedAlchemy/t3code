import {
  ExternalHistoryError,
  type ExternalHistoryRequest,
  type ExternalHistoryResponse,
} from "@t3tools/contracts/externalHistory";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  makeThreadCache,
  type LocalHistoryStore,
  type LocalThreadRef,
} from "./LocalHistoryStore.ts";

const ReadCursor = Schema.Struct({
  v: Schema.Literal(2),
  sourceId: Schema.String,
  key: Schema.String,
  version: Schema.String,
  itemId: Schema.String,
});
const decodeReadCursor = Schema.decodeUnknownEffect(Schema.fromJsonString(ReadCursor));
const isTextBoundary = (text: string, offset: number): boolean =>
  offset === 0 ||
  offset === text.length ||
  !(
    text.charCodeAt(offset - 1) >= 0xd800 &&
    text.charCodeAt(offset - 1) <= 0xdbff &&
    text.charCodeAt(offset) >= 0xdc00 &&
    text.charCodeAt(offset) <= 0xdfff
  );

const boundedTextEnd = (text: string, start: number, maxChars: number): number => {
  const end = Math.min(text.length, start + maxChars);
  return isTextBoundary(text, end) ? end : end - 1;
};

const invalidCursor = () => new ExternalHistoryError({ reason: "invalid_cursor" });
const evidence = (item: { readonly role: string; readonly text: string }) =>
  `external-history-v2\n${item.role}\n${item.text}`;

type OwnedNativeIds = (
  nativeIds: ReadonlyArray<string>,
) => Effect.Effect<ReadonlySet<string>, ExternalHistoryError>;

export const makeLocalHistory = Effect.gen(function* () {
  const crypto = yield* Digest.Digest;
  const cache = yield* makeThreadCache;
  const digest = (text: string) =>
    crypto.digest(Digest.sha256, new TextEncoder().encode(text)).pipe(
      Effect.map(Hex.encode),
      Effect.mapError((cause) => new ExternalHistoryError({ reason: "unavailable", cause })),
    );
  const read = Effect.fn("ExternalHistory.readLocal")(function* (
    store: LocalHistoryStore,
    input: Extract<ExternalHistoryRequest, { operation: "read" }>,
  ) {
    const cursor = yield* decodeReadCursor(input.ref.readCursor).pipe(
      Effect.mapError(invalidCursor),
    );
    if (cursor.sourceId !== input.ref.sourceId || cursor.key !== input.ref.threadId)
      return yield* invalidCursor();
    const ref: LocalThreadRef = { key: cursor.key, version: cursor.version, updatedAt: 0 };
    const thread = yield* store.loadThread(ref);
    const item = thread.items.find((item) => item.id === cursor.itemId);
    if (
      thread.version !== cursor.version ||
      thread.origin === "t3" ||
      !item ||
      (yield* digest(evidence(item))) !== input.ref.digest
    )
      return yield* new ExternalHistoryError({ reason: "changed" });
    const start = input.textOffset ?? 0;
    if (start > item.text.length || !isTextBoundary(item.text, start))
      return yield* invalidCursor();
    const end = boundedTextEnd(item.text, start, input.maxChars ?? 12_000);
    return {
      operation: "read",
      ref: input.ref,
      threadTitle: thread.title,
      role: item.role,
      text: item.text.slice(start, end),
      textOffset: start,
      totalChars: item.text.length,
      nextTextOffset: end < item.text.length ? end : null,
    } satisfies ExternalHistoryResponse;
  });
  return { read, cache };
});

export const scopedTranscripts = Effect.fn("ExternalHistory.scopedTranscripts")(function* (
  store: LocalHistoryStore,
  input: Extract<ExternalHistoryRequest, { operation: "search" }>,
  ownedNativeIds: OwnedNativeIds,
  active: () => boolean,
) {
  const refs = yield* store.listThreads;
  const owned = store.nativeSessionId
    ? yield* ownedNativeIds(refs.flatMap((ref) => store.nativeSessionId?.(ref) ?? []))
    : new Set<string>();
  const transcripts = refs.flatMap((ref) => {
    const id = store.nativeSessionId?.(ref);
    if (id !== undefined && owned.has(id)) return [];
    return [
      {
        key: ref.key,
        mightMention: Effect.suspend(() =>
          active() && store.mightMention
            ? store.mightMention(ref, input.query)
            : Effect.succeed(true),
        ),
        load: Effect.gen(function* () {
          if (!active()) return yield* new ExternalHistoryError({ reason: "disabled" });
          const thread = yield* store.loadThread(ref);
          if (
            thread.origin === "t3" ||
            (input.filterCwd &&
              (thread.cwd === null ||
                normalizeProjectPathForComparison(thread.cwd) !==
                  normalizeProjectPathForComparison(input.filterCwd)))
          )
            return undefined;
          return { title: thread.title, version: thread.version, items: thread.items };
        }),
      },
    ];
  });

  return transcripts;
});
