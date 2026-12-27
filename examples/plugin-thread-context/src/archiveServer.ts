import type { PluginScreenParameters, PluginScreenView } from "@t3tools/plugin-api/feature";
import {
  implementFeatureOperation,
  type ServerFeaturePlugin,
} from "@t3tools/plugin-api/feature-server";
import { FeatureServiceInvocation } from "@t3tools/plugin-api/feature-services";
import * as Effect from "effect/Effect";

import { archiveIdentity, readArchive } from "./archiveMetadata.ts";

const PAGE = 400;
const notes = [
  { id: "deploy", title: "Deploy checklist", draft: false, text: "Check the deploy window. " },
  { id: "cache", title: "Cache sizing", draft: false, text: "Deploy a larger cache first. " },
  { id: "idea", title: "Unfinished idea", draft: true, text: "Maybe deploy twice a day. " },
].map((note) => ({ ...note, text: note.text.repeat(30).trim() }));

const text = (parameters: PluginScreenParameters, id: string) => {
  const value = parameters[id];
  return typeof value === "string" ? value : "";
};

function search(parameters: PluginScreenParameters): PluginScreenView {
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

const read = Effect.fn("Archive.read")(function* ({
  screenId,
  parameters,
}: typeof readArchive.input.Type) {
  const { scope } = yield* FeatureServiceInvocation;
  if (scope.type !== "environment")
    return yield* Effect.fail({ message: "The archive belongs to the environment." });
  if (screenId === "search") return search(parameters);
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
    ],
  } satisfies PluginScreenView;
});

export const featurePlugin = {
  ...archiveIdentity,
  target: "node",
  activate: Effect.succeed([implementFeatureOperation(readArchive, read)]),
} satisfies ServerFeaturePlugin;
