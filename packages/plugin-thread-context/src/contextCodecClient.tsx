import { ComposerContextId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import {
  ComposerParts,
  defineComposerContextCodec,
  useComposerController,
  type UiPlugin,
} from "@t3tools/plugin-api/ui";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import { useState } from "react";
import { contextCodecIdentity } from "./contextCodecMetadata.ts";

const excerpt = defineComposerContextCodec({
  schemaVersion: 1,
  payload: Schema.Struct({
    text: Schema.String,
    sourceId: Schema.String,
    sourceRevision: Schema.String,
  }),
  prepare: (payload) => ({
    text: payload.text,
    sources: [{ sourceId: payload.sourceId, sourceRevision: payload.sourceRevision }],
  }),
});

function AttachContext() {
  const { snapshot, actions } = useComposerController();
  return (
    <ComposerParts.ActionButton
      disabled={!snapshot.canEdit}
      onClick={() =>
        actions.addContext({
          version: 1,
          kind: "plugin",
          contextId: ComposerContextId.make(SecureRandom.uuidV4Unsafe()),
          label: "Fixture build result",
          pluginId: contextCodecIdentity.pluginId,
          codecId: "excerpt",
          schemaVersion: 1,
          required: true,
          scopePolicy: "block",
          scope: {
            environmentId: EnvironmentId.make(snapshot.environmentId),
            projectId: snapshot.projectId === null ? null : ProjectId.make(snapshot.projectId),
            threadId: snapshot.threadId === null ? null : ThreadId.make(snapshot.threadId),
          },
          sources: [{ sourceId: "fixture-build", sourceRevision: "sha-1" }],
          payload: {
            text: "Frozen fixture build result",
            sourceId: "fixture-build",
            sourceRevision: "sha-1",
          },
        })
      }
    >
      Attach fixture context
    </ComposerParts.ActionButton>
  );
}

export const uiPlugin: UiPlugin = {
  ...contextCodecIdentity,
  target: "web",
  contributions: [
    { localId: "attach", kind: "toolbar", Component: AttachContext },
    { localId: "excerpt", kind: "composer.context.codec", codec: excerpt },
  ],
};

export const runtimeIdentity = {
  useState,
  useComposerController,
  ComposerParts,
  defineComposerContextCodec,
};
