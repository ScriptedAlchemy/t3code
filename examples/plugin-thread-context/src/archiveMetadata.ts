import { defineFeatureScreenOperation } from "@t3tools/plugin-api/feature";
import {
  defineFeatureScreenCommand,
  type FeatureDomainDeclaration,
} from "@t3tools/plugin-api/feature-domain";
import type { FeatureProjectCollectionDeclaration } from "@t3tools/plugin-api/feature-project-storage";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";

export const archiveIdentity = {
  pluginId: "t3/archive-fixture",
  releaseId: "archive-v1",
  hostApiVersion: "1",
} as const;

/** One read fills every screen, for the whole environment: no project or thread is named. */
export const readArchive = defineFeatureScreenOperation({
  localId: "read-archive",
  version: "1",
  scope: "environment",
});

export const addNote = defineFeatureScreenCommand({
  localId: "add-note",
  version: "1",
  scope: "environment",
});

/** Cannot be undone, so the host asks first on every surface. */
export const deleteNote = defineFeatureScreenCommand({
  localId: "delete-note",
  version: "1",
  scope: "environment",
  confirm: {
    title: "Delete this note?",
    message: "It is removed for everyone who uses this environment.",
    button: "Delete note",
    destructive: true,
  },
});

/** Notes added here belong to the environment, beside the ones the plugin ships with. */
export const savedNotes = {
  localId: "saved-notes",
  schemaVersion: 1,
  minimumReaderVersion: 1,
  migrations: [],
} as const satisfies FeatureProjectCollectionDeclaration;

export const archiveDomain = {
  localId: "archive",
  stateVersion: 1,
  commands: [
    { localId: addNote.localId, version: addNote.version, scope: addNote.scope },
    {
      localId: deleteNote.localId,
      version: deleteNote.version,
      scope: deleteNote.scope,
      confirm: deleteNote.confirm,
    },
  ],
  events: [],
  tasks: [],
} as const satisfies FeatureDomainDeclaration;

export function archiveRelease(entry: string) {
  return {
    format: 29,
    ...archiveIdentity,
    ...featureHostCompatibility,
    operations: [
      {
        localId: readArchive.localId,
        version: readArchive.version,
        scope: readArchive.scope,
        access: readArchive.access,
      },
    ],
    domains: [archiveDomain],
    projectStorage: [savedNotes],
    screens: [
      {
        localId: "search",
        title: "Search the archive",
        description: "Finds text in this environment's old notes",
        operationId: readArchive.localId,
      },
      {
        localId: "note",
        title: "Archived note",
        operationId: readArchive.localId,
        linkOnly: true,
      },
      {
        localId: "add",
        title: "Add a note",
        description: "Saves a note in this environment's archive",
        operationId: readArchive.localId,
      },
    ],
    tools: [
      {
        localId: "archive",
        title: "Search archived notes",
        description: "Search this environment's archived notes, or read one of them.",
        access: "read",
        operationId: readArchive.localId,
      },
      {
        localId: "add-note",
        title: "Add an archived note",
        description:
          'Save a note in this environment\'s archive. Pass screenId "add" and parameters title and text.',
        access: "command",
        effects: "host",
        domainId: archiveDomain.localId,
        commandId: addNote.localId,
        commandVersion: addNote.version,
      },
      {
        localId: "delete-note",
        title: "Delete an archived note",
        description:
          'Delete a note that was added to this environment\'s archive. Pass screenId "note" and parameter id.',
        access: "command",
        effects: "host",
        domainId: archiveDomain.localId,
        commandId: deleteNote.localId,
        commandVersion: deleteNote.version,
      },
    ],
    contributions: [],
    artifacts: { node: { entry, expose: "./feature" } },
  } as const satisfies FeaturePluginRelease;
}
