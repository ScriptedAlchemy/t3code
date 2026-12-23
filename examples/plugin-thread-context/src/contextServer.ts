import {
  FeatureContextInvocation,
  type FeatureContextImplementation,
  type FeatureContextTransitionRequest,
} from "@t3tools/plugin-api/feature-context";
import {
  implementFeatureDomainCommand,
  type FeatureDomainImplementation,
} from "@t3tools/plugin-api/feature-domain";
import type { ServerFeaturePlugin } from "@t3tools/plugin-api/feature-server";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { type notes, SourceState, setSource } from "./contextSources.ts";

class MissingSource extends Schema.TaggedError<MissingSource>()("MissingSource", {}) {}

const decodeState = Schema.decodeUnknownEffect(SourceState);
export function createSource(source: typeof notes, label: string, initialText: string) {
  const domain: FeatureDomainImplementation = {
    declaration: source.domain,
    state: SourceState,
    initialState: { text: initialText },
    commands: [
      implementFeatureDomainCommand(setSource, ({ command }) =>
        Result.succeed({
          state: command,
          events: [],
          intents: [],
          jobs: [],
          result: { present: command.text !== null },
        }),
      ),
    ],
    events: [],
    tasks: [],
  };
  const read = Effect.gen(function* () {
    const invocation = yield* FeatureContextInvocation;
    const snapshot = yield* invocation.readDomainSnapshot(source.domain.localId);
    const { text } = yield* decodeState(snapshot.state);
    if (text === null) return undefined;
    return {
      localId: source.declaration.localId,
      sourceId: `project-${source.domain.localId}`,
      sourceRevision: String(snapshot.revision),
      text: `${label}: ${text}`,
    };
  });
  const context: FeatureContextImplementation = {
    declaration: source.declaration,
    collect: Effect.fn("ContextSource.collect")(function* () {
      const item = yield* read;
      if (item) return [item];
      if (source.declaration.policy === "required") return yield* new MissingSource({});
      return [];
    }),
    revalidate: Effect.fn("ContextSource.revalidate")(function* (_request, items) {
      const current = yield* read;
      const [item] = items;
      return (
        current !== undefined &&
        items.length === 1 &&
        item?.localId === current.localId &&
        item.sourceId === current.sourceId &&
        item.sourceRevision === current.sourceRevision &&
        item.text === current.text
      );
    }),
    ...(source.declaration.sessionTransition && {
      // Carries the source into a fresh session; the read binds the proposal to this revision.
      transition: Effect.fn("ContextSource.transition")(function* ({
        coverage,
      }: FeatureContextTransitionRequest) {
        const item = yield* read;
        return item
          ? { action: "restart" as const, coverage, summary: item.text }
          : { action: "continue" as const };
      }),
    }),
  };
  return {
    ...source.identity,
    target: "node",
    domains: [domain],
    contexts: [context],
    activate: Effect.succeed([]),
  } satisfies ServerFeaturePlugin;
}

export const runtimeIdentity = {
  FeatureContextInvocation,
  effectGen: Effect.gen,
  contextService: Context.Service,
};
