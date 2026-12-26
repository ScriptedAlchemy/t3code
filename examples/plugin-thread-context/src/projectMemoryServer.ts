import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  FeatureContextImplementation,
  FeatureContextRequest,
} from "@t3tools/plugin-api/feature-context";
import { FeatureProjectEvidence } from "@t3tools/plugin-api/feature-evidence";
import type { ServerFeaturePlugin } from "@t3tools/plugin-api/feature-server";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { memoryContext, memoryIdentity } from "./projectMemoryMetadata.ts";

export { runtimeIdentity } from "./contextServer.ts";

const decodeMessage = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ text: Schema.String })),
);

const cite = Effect.fn("ProjectMemory.cite")(function* ({ text }: FeatureContextRequest) {
  const cited = /cite:(\S+)/.exec(text)?.[1];
  if (cited === undefined) return [];
  const project = yield* FeatureProjectEvidence;
  const thread = yield* project.thread(ThreadId.make(cited));
  const { revision, items } = yield* thread.query({ kind: "message", limit: 1 });
  const [first] = items;
  if (first === undefined) return [];
  const record = yield* thread.readRecord({
    kind: "message",
    id: first.id,
    revision,
    offset: 0,
    limit: 8_192,
  });
  const message = yield* decodeMessage(record.json);
  return [
    {
      localId: memoryContext.localId,
      sourceId: `message/${first.id}`,
      sourceRevision: revision,
      text: `Earlier in this project: ${message.text}`,
    },
  ];
});

class NothingSaved extends Schema.TaggedError<NothingSaved>()("NothingSaved", {}) {}

const context: FeatureContextImplementation = {
  declaration: memoryContext,
  // One summary for every four requests, quoting how each began.
  summarizeHandoff: Effect.fn("ProjectMemory.summarizeHandoff")(function* ({ turn, items }) {
    if (turn.text.includes("forget")) return yield* new NothingSaved({});
    const project = yield* FeatureProjectEvidence;
    const requests = items.filter((item) => item.kind === "user_message");
    const summaries = [];
    for (let start = 0; start < requests.length; start += 4) {
      const [first, ...rest] = requests.slice(start, start + 4);
      if (first === undefined) break;
      const quotes = yield* Effect.forEach([first, ...rest], ({ threadId, messageId }) =>
        Effect.gen(function* () {
          if (messageId === null) return yield* new NothingSaved({});
          const thread = yield* project.thread(threadId);
          const { revision } = yield* thread.readWorkspace;
          const record = yield* thread.readRecord({
            kind: "message",
            id: messageId,
            revision,
            offset: 0,
            limit: 8_192,
          });
          return (yield* decodeMessage(record.json)).text.slice(0, 40).trim();
        }),
      );
      summaries.push({
        text: `The user asked: ${quotes.join("; ")}`,
        itemIds: [first.itemId, ...rest.map(({ itemId }) => itemId)] as const,
      });
    }
    return summaries;
  }),
  collect: cite,
  revalidate: Effect.fn("ProjectMemory.revalidate")(function* (request, items) {
    const current = yield* cite(request);
    return current[0]?.sourceRevision === items[0]?.sourceRevision;
  }),
};

export const featurePlugin = {
  ...memoryIdentity,
  target: "node",
  contexts: [context],
  activate: Effect.succeed([]),
} satisfies ServerFeaturePlugin;
