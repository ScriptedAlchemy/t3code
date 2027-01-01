import { createPluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import { createPluginRuntimeHost } from "@t3tools/client-runtime/pluginRuntime/host";
import {
  pluginRuntimeDelivery,
  type PluginRuntimeInbound,
  type ScreenViewState,
} from "@t3tools/client-runtime/pluginRuntime/protocol";
import { screenViewMount } from "@t3tools/client-runtime/pluginRuntime/screenViewHost";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import { type FeatureClient, useFeatureClient } from "@t3tools/plugin-api/feature-client";
import type { ScreenViewProps } from "@t3tools/plugin-api/ui";
import type { ComposerUiRegistry, RegisteredScreenView } from "@t3tools/plugin-api/ui-registry";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "@rstest/core";
import { useEffect, useState, useSyncExternalStore } from "react";

import { render } from "../../test/render";
import { PluginRuntimeSurface } from "./PluginRuntimeSurface";

const release = { pluginId: "acme/world", releaseId: "1" };
const identity = { ...release, hostApiVersion: "1" };
const survey = defineFeatureOperation({
  localId: "survey",
  version: "1",
  scope: "project",
  access: "read",
  input: Schema.String,
  output: Schema.String,
  error: Schema.String,
});
const standing = (stay: number, projectId: string, threadId: string): ScreenViewState => ({
  scene: 1,
  environmentId: "env",
  place: { projectId, stay },
  hand: {
    at: "here",
    thread: { threadId, projectId },
    activity: {
      scope: { environmentId: "env", projectId, threadId },
      status: "live",
      sequence: 1,
      actors: [{ id: "x", label: threadId, environmentId: "env", sourceThreadId: threadId }],
      entries: [],
      truncated: false,
    },
    attach: null,
  },
  movingTo: null,
  projects: ["p", "q"].map((id) => ({ projectId: id, label: `Project ${id}` })),
  canReadFiles: true,
  feature: {
    owner: { environmentId: "env", projectId, threadId },
    config: { environment: { environmentId: "env" }, featurePlugins: [] },
    canRead: true,
    canReadFiles: true,
    canOperate: false,
  },
});

let mounts = 0;

function World({ environmentId, hand, place, ready, travel }: ScreenViewProps) {
  const client = useFeatureClient();
  const projects = useSyncExternalStore(travel.projects.subscribe, travel.projects.getSnapshot);
  const [answer, setAnswer] = useState("none");
  // The state of a mount, made once for each.
  const [first] = useState(() => (mounts++, { client, projectId: place.projectId }));
  useEffect(ready, [ready]);
  const read = (by: FeatureClient, projectId: string, input: string) =>
    void by
      .invoke(identity, survey, input, { scope: { type: "project", environmentId, projectId } })
      .then((result) => setAnswer(`${input}: ${result.ok ? result.value : result.code}`));
  const activity = hand.at === "here" ? hand.tools.activity.getSnapshot() : null;
  return (
    <div>
      <p>{`in ${place.projectId}, hand ${hand.at}, work of ${activity?.actors[0]?.label ?? "nobody"}`}</p>
      <p>{`answer ${answer}`}</p>
      <p>{projects.map(({ label }) => label).join(", ")}</p>
      <input aria-label="Note" />
      <button type="button" onClick={() => read(client, place.projectId, "held")}>
        Read
      </button>
      <button type="button" onClick={() => read(first.client, first.projectId, "late")}>
        Read with the first client
      </button>
      <button
        type="button"
        onClick={() => void travel.go("p").then(({ status }) => setAnswer(`go: ${status}`))}
      >
        Visit p
      </button>
    </div>
  );
}

const entry: RegisteredScreenView = {
  id: "acme/world/world",
  ...release,
  instanceId: 1,
  Component: World,
};
const registrations = { screenViews: [entry] };
const registry = {
  getSnapshot: () => registrations,
  subscribe: () => () => {},
  reportRenderFailure: () => {},
} as unknown as ComposerUiRegistry;

describe("screen view in the runtime page", () => {
  it("keeps one mount across a new place and thread, and runs no call of the old ones there", async () => {
    mounts = 0;
    const mount = screenViewMount({
      contributionId: entry.id,
      release,
      state: standing(1, "p", "a"),
    })!;
    const ran: unknown[] = [];
    let drawn = 0;
    let client: ReturnType<typeof createPluginRuntimeClient>;
    const host = createPluginRuntimeHost({
      mount,
      theme: "light",
      locale: "en",
      handlers: () => ({
        // Never settles, and ignores its abort.
        "feature.invoke": ({ input }) => (ran.push(input), new Promise(() => {})),
        "screenView.go": async ({ projectId }) => {
          ran.push(projectId);
          host.updateScreenView(standing(3, projectId, "a"));
          return { status: "completed" };
        },
      }),
      send: (message: PluginRuntimeInbound) => {
        const script = pluginRuntimeDelivery(message);
        client.receive(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!));
      },
      onState: () => {},
      onScreenViewReady: () => drawn++,
    });
    client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
    client.post({ _tag: "ready" });
    await using screen = await render(
      <PluginRuntimeSurface bridge={client} mount={mount} registry={registry} locale="en" />,
    );
    await expect.element(screen.getByText("in p, hand here, work of a")).toBeVisible();
    await expect.element(screen.getByText("Project p, Project q")).toBeVisible();
    await screen.getByRole("textbox", { name: "Note" }).fill("kept");
    await screen.getByRole("button", { name: "Read", exact: true }).click();
    await expect.poll(() => ran).toEqual(["held"]);

    host.updateScreenView(standing(2, "q", "b"));
    await expect.element(screen.getByText("in q, hand here, work of b")).toBeVisible();
    await expect.element(screen.getByText("answer held: cancelled")).toBeVisible();
    await screen.getByRole("button", { name: "Read with the first client" }).click();
    await expect.element(screen.getByText("answer late: cancelled")).toBeVisible();
    expect(ran).toEqual(["held"]);
    await expect.element(screen.getByRole("textbox", { name: "Note" })).toHaveValue("kept");

    await screen.getByRole("button", { name: "Visit p" }).click();
    await expect.element(screen.getByText("answer go: completed")).toBeVisible();
    await expect.element(screen.getByText("in p, hand here, work of a")).toBeVisible();
    expect({ mounts, drawn, ran }).toEqual({ mounts: 1, drawn: 1, ran: ["held", "p"] });
  });
});
