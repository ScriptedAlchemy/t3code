import type { PluginScreenParameters, PluginScreenView } from "@t3tools/plugin-api/feature";
import {
  implementFeatureEnvironmentCommand,
  type FeatureDomainImplementation,
} from "@t3tools/plugin-api/feature-domain";
import { FeatureProjectStorage } from "@t3tools/plugin-api/feature-project-storage";
import {
  implementFeatureOperation,
  type ServerFeaturePlugin,
} from "@t3tools/plugin-api/feature-server";
import { FeatureServiceInvocation } from "@t3tools/plugin-api/feature-services";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  addNote,
  archiveDomain,
  archiveIdentity,
  deleteNote,
  readArchive,
  savedNotes,
} from "./archiveMetadata.ts";

const PAGE = 400;
const SavedNote = Schema.Struct({ title: Schema.String, text: Schema.String });
const decodeSaved = Schema.decodeUnknownEffect(SavedNote);
interface Note extends Schema.Schema.Type<typeof SavedNote> {
  readonly id: string;
  readonly draft: boolean;
  /** Added from a screen or by an agent, so it can be deleted. */
  readonly saved: boolean;
}
const shipped: ReadonlyArray<Note> = [
  { id: "deploy", title: "Deploy checklist", draft: false, text: "Check the deploy window. " },
  { id: "cache", title: "Cache sizing", draft: false, text: "Deploy a larger cache first. " },
  { id: "idea", title: "Unfinished idea", draft: true, text: "Maybe deploy twice a day. " },
].map((note) => ({ ...note, saved: false, text: note.text.repeat(30).trim() }));

/** The first 64 notes saved in this environment, after the ones the plugin ships with. */
const allNotes = Effect.fn("Archive.notes")(function* () {
  const { records } = yield* (yield* FeatureProjectStorage).list(savedNotes.localId, {});
  const saved = yield* Effect.forEach(records, ({ key, value }) =>
    decodeSaved(value).pipe(
      Effect.map((note) => ({ ...note, id: key, draft: false, saved: true })),
    ),
  );
  return [...shipped, ...saved];
});

const text = (parameters: PluginScreenParameters, id: string) => {
  const value = parameters[id];
  return typeof value === "string" ? value : "";
};

function search(notes: ReadonlyArray<Note>, parameters: PluginScreenParameters): PluginScreenView {
  const query = text(parameters, "query").trim();
  const drafts = parameters["drafts"] === true;
  const order = text(parameters, "order") === "title" ? "title" : "saved";
  const found = notes.filter(
    (note) =>
      query !== "" &&
      (drafts || !note.draft) &&
      `${note.title} ${note.text}`.toLowerCase().includes(query.toLowerCase()),
  );
  if (order === "title") found.sort((left, right) => left.title.localeCompare(right.title));
  return {
    sections: [
      {
        items: [
          {
            kind: "text-input",
            id: "query",
            label: "Text",
            placeholder: "Words to find",
            value: query,
          },
          { kind: "toggle", id: "drafts", label: "Include drafts", value: drafts },
          {
            kind: "choice",
            id: "order",
            label: "Order",
            value: order,
            options: [
              { value: "saved", label: "As saved" },
              { value: "title", label: "By title" },
            ],
          },
          { kind: "submit", label: "Search" },
        ],
      },
      ...(query === ""
        ? []
        : [
            {
              title: "Results",
              items:
                found.length === 0
                  ? [{ kind: "text" as const, text: `Nothing matches "${query}".` }]
                  : found.map((note) => ({
                      kind: "link" as const,
                      label: note.title,
                      detail: note.text.slice(0, 80),
                      screenId: "note",
                      parameters: { id: note.id },
                    })),
            },
          ]),
    ],
  };
}

const add: PluginScreenView = {
  sections: [
    {
      footer: "Everyone who uses this environment can read it.",
      items: [
        { kind: "text-input", id: "title", label: "Title", value: "" },
        { kind: "text-input", id: "text", label: "Text", value: "" },
        {
          kind: "command",
          label: "Add note",
          domainId: archiveDomain.localId,
          commandId: addNote.localId,
        },
      ],
    },
  ],
};

const read = Effect.fn("Archive.read")(function* ({
  screenId,
  parameters,
}: typeof readArchive.input.Type) {
  const { scope } = yield* FeatureServiceInvocation;
  if (scope.type !== "environment")
    return yield* Effect.fail({ message: "The archive belongs to the environment." });
  if (screenId === "add") return add;
  const notes = yield* allNotes().pipe(
    Effect.mapError(() => ({ message: "The archive can't be read right now." })),
  );
  if (screenId === "search") return search(notes, parameters);
  const note = notes.find(({ id }) => id === text(parameters, "id"));
  if (screenId !== "note" || !note)
    return yield* Effect.fail({ message: "This note is no longer in the archive." });
  const from = Math.max(0, Number.parseInt(text(parameters, "from"), 10) || 0);
  const next = from + PAGE;
  return {
    title: note.title,
    sections: [
      { items: [{ kind: "text", text: note.text.slice(from, next) || "End of the note." }] },
      ...(next < note.text.length
        ? [
            {
              items: [
                {
                  kind: "submit" as const,
                  label: "Next part",
                  parameters: { id: note.id, from: String(next) },
                },
              ],
            },
          ]
        : []),
      ...(note.saved
        ? [
            {
              items: [
                {
                  kind: "command" as const,
                  label: "Delete note",
                  subject: note.title,
                  domainId: archiveDomain.localId,
                  commandId: deleteNote.localId,
                  parameters: { id: note.id },
                },
              ],
            },
          ]
        : []),
    ],
  } satisfies PluginScreenView;
});

const domain: FeatureDomainImplementation = {
  declaration: archiveDomain,
  // Everything it saves is in the collection.
  state: Schema.Struct({}),
  initialState: {},
  commands: [
    implementFeatureEnvironmentCommand(
      addNote,
      ({ command: { parameters }, records, allocatedIds }) => {
        const title = text(parameters, "title").trim();
        const body = text(parameters, "text").trim();
        if (title === "" || body === "")
          return Result.fail({ message: "Enter a title and some text." });
        return Result.succeed({
          writes: [
            {
              collectionId: savedNotes.localId,
              mutationId: "add",
              expectedRevision: records![0]!.revision,
              changes: [{ type: "put", key: allocatedIds[0]!, value: { title, text: body } }],
            },
          ],
          result: { message: "Note added." },
        });
      },
      // Only for the collection's revision: the new note has a key of its own.
      { reads: () => [{ collectionId: savedNotes.localId, key: "new" }] },
    ),
    implementFeatureEnvironmentCommand(
      deleteNote,
      ({ records }) => {
        const stored = records?.[0];
        if (!stored?.record)
          return Result.fail({ message: "This note is no longer in the archive." });
        return Result.succeed({
          writes: [
            {
              collectionId: savedNotes.localId,
              mutationId: "delete",
              expectedRevision: stored.revision,
              changes: [{ type: "delete", key: stored.record.key }],
            },
          ],
          result: { message: "Note deleted.", close: true },
        });
      },
      {
        reads: ({ parameters }) => [
          { collectionId: savedNotes.localId, key: text(parameters, "id") || "none" },
        ],
      },
    ),
  ],
  events: [],
  tasks: [],
};

export const featurePlugin = {
  ...archiveIdentity,
  target: "node",
  domains: [domain],
  projectStorage: [{ declaration: savedNotes, schema: SavedNote, migrations: [] }],
  activate: Effect.succeed([implementFeatureOperation(readArchive, read)]),
} satisfies ServerFeaturePlugin;
