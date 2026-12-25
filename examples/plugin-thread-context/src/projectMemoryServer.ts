import { ThreadId } from "@t3tools/contracts";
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

const context: FeatureContextImplementation = {
  declaration: memoryContext,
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
