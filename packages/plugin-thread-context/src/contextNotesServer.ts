import {
  FeatureContextInvocation,
  type FeatureContextImplementation,
  type FeatureContextItem,
  type FeatureContextRequest,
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

import {
  ContextNotesState,
  contextNotesDeclaration,
  contextNotesDomain,
  contextNotesIdentity,
  writeContextNote,
} from "./contextNotesMetadata.ts";

const decodeState = Schema.decodeUnknownEffect(ContextNotesState);

const domain: FeatureDomainImplementation = {
  declaration: contextNotesDomain,
  state: ContextNotesState,
  initialState: { text: "Prefer small changes that keep existing behavior." },
  commands: [
    implementFeatureDomainCommand(writeContextNote, ({ command }) =>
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

const notes: FeatureContextImplementation = {
  declaration: contextNotesDeclaration,
  collect: Effect.fn("ContextNotesFixture.collect")(function* () {
    const invocation = yield* FeatureContextInvocation;
    const snapshot = yield* invocation.readDomainSnapshot(contextNotesDomain.localId);
    const state = yield* decodeState(snapshot.state);
    return state.text === null
      ? []
      : [
          {
            localId: "note",
            sourceId: "project-note",
            sourceRevision: String(snapshot.revision),
            text: `Project note: ${state.text}`,
          },
        ];
  }),
  revalidate: Effect.fn("ContextNotesFixture.revalidate")(function* (
    _request: FeatureContextRequest,
    items: ReadonlyArray<FeatureContextItem>,
  ) {
    const invocation = yield* FeatureContextInvocation;
    const snapshot = yield* invocation.readDomainSnapshot(contextNotesDomain.localId);
    const state = yield* decodeState(snapshot.state);
    return items.every(
      (item) =>
        state.text !== null &&
        item.localId === "note" &&
        item.sourceId === "project-note" &&
        item.sourceRevision === String(snapshot.revision) &&
        item.text === `Project note: ${state.text}`,
    );
  }),
};

export const featurePlugin = {
  ...contextNotesIdentity,
  target: "node",
  domains: [domain],
  contexts: [notes],
  activate: Effect.succeed([]),
} satisfies ServerFeaturePlugin;

export const runtimeIdentity = {
  FeatureContextInvocation,
  effectGen: Effect.gen,
  contextService: Context.Service,
  inspectDeliveryHistory: Effect.fn("ContextNotesFixture.inspectDeliveryHistory")(function* (
    sourceId: string,
  ) {
    const invocation = yield* FeatureContextInvocation;
    return {
      nativeSession: yield* invocation.readNativeSession,
      page: yield* invocation.queryDeliveries({ source: { sourceId }, limit: 1 }),
      observations: yield* invocation.readDeliveryObservations({ limit: 100 }),
    };
  }),
};
