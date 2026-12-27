import type { ExternalHistoryMatch } from "@t3tools/contracts/externalHistory";
import type { HistoryQuery, HistorySearch } from "@t3tools/plugin-api/feature-server";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { makeLocalHistory, scopedTranscripts } from "./LocalHistory.ts";
import type { LocalHistoryStore } from "./LocalHistoryStore.ts";

const encodeReadCursor = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

// Store tests need well-formed read references without installing a remote or reproducing paging.
export const makePluginFixture = Effect.gen(function* () {
  const crypto = yield* Digest.Digest;
  const plugin: HistorySearch = {
    local: Effect.fn("HistoryFixture.local")(function* (input, transcripts) {
      const matches: ExternalHistoryMatch[] = [];
      for (const transcript of transcripts) {
        if (!(yield* transcript.mightMention)) continue;
        const thread = yield* transcript.load.pipe(Effect.orElseSucceed(() => undefined));
        if (!thread) continue;
        for (const item of thread.items) {
          if (!new RegExp(RegExp.escape(input.query), "iu").test(item.text)) continue;
          const digest = yield* crypto
            .digest(
              Digest.sha256,
              new TextEncoder().encode(`external-history-v2\n${item.role}\n${item.text}`),
            )
            .pipe(Effect.map(Hex.encode), Effect.orDie);
          const readCursor = yield* encodeReadCursor({
            v: 2,
            sourceId: input.sourceId,
            key: transcript.key,
            version: thread.version,
            itemId: item.id,
          }).pipe(Effect.orDie);
          matches.push({
            ref: { sourceId: input.sourceId, threadId: transcript.key, readCursor, digest },
            threadTitle: thread.title,
            itemId: item.id,
            role: item.role,
            excerpt: item.text,
            textOffset: 0,
            totalChars: item.text.length,
          });
        }
      }
      return {
        operation: "search" as const,
        matches,
        examinedItems: matches.length,
        nextCursor: null,
      };
    }),
    native: Effect.fn("HistoryFixture.native")(function* (_, reader) {
      const first = (yield* reader.list(false, null)).threads[0];
      if (first) yield* reader.items(first.nativeThreadId, null);
      return { operation: "search" as const, matches: [], examinedItems: 0, nextCursor: null };
    }),
  };
  return plugin;
});

export const makeHistoryFixture = Effect.gen(function* () {
  const history = yield* makeLocalHistory;
  const plugin = yield* makePluginFixture;
  const search = Effect.fn("HistoryFixture.search")(function* (
    store: LocalHistoryStore,
    input: HistoryQuery,
    owned: Parameters<typeof scopedTranscripts>[2] = () => Effect.succeed(new Set<string>()),
  ) {
    return yield* plugin.local(input, yield* scopedTranscripts(store, input, owned, () => true));
  });
  return { ...history, search };
});
